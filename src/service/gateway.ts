/** One authenticated UI origin, no default project, no execution runtime on discovery.
 * Project traffic remains browser-authority traffic on the real owner; the gateway
 * never turns a browser command into a native-capability action. */

import { randomUUID } from "node:crypto";
import { opendirSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  request,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  CadencePreferences,
  decodeFavoriteModels,
} from "../cadence-preferences.ts";
import { HistoryFiles } from "../history/files.ts";
import { loadWebAssets, PUBLIC_PWA_PATHS } from "../service-assets.ts";
import {
  ContractError,
  canonicalJson,
  LIMITS,
  parseWireJson,
  publicError,
} from "../service-contract.ts";
import {
  assertRequestTarget,
  HISTORY_CSRF_HEADER,
  readRoute,
  retainedHistoryBody,
  WS_PATH,
} from "../service-wire.ts";
import { sanitizeData, sanitizeText } from "../worker-redaction.ts";
import { effectiveWorkspace } from "../workspace.ts";
import { ActivityDiscoveryReader } from "./activity-discovery.ts";
import {
  HttpAuthentication,
  isAppRequest,
  type RequestBoundary,
  requestBoundary,
} from "./auth.ts";
import { loginNextPath, loginRetryPath, readLoginForm } from "./auth-form.ts";
import { AUTH_PAGE_CSP, renderAuthPage } from "./auth-page.ts";
import {
  type AutostartSystem,
  hostSystem,
  serviceConfigPath,
} from "./autostart.ts";
import { nativeCall, openProjectDirectory, serviceStatus } from "./cli.ts";
import { localOrigin } from "./config.ts";
import { decodeOwnerActivity } from "./contracts/activity.ts";
import {
  closed,
  decodeHash,
  decodeId,
  nullable,
  oneOf,
  text,
} from "./contracts/core.ts";
import { decodeModelSelector, type ModelSelector } from "./contracts/domain.ts";
import {
  canUpgrade,
  decodeProjectEntry,
  decodeVersion,
  type ExecutionPreparation,
  MAINTENANCE_ACTIONS,
  MAINTENANCE_WORK_LIMIT,
  type MaintenanceJob,
  type MaintenanceWork,
  type MaintenanceWorkItem,
  type ServiceEntry,
} from "./contracts/gateway.ts";
import {
  type ConversationLocation,
  catalogOffers,
  decodeConversationLocation,
  type RoleMap,
  workflowRoles,
} from "./contracts/models.ts";
import {
  decodeWorkbenchCommand,
  decodeWorkbenchRead,
  decodeWorkbenchResult,
  PROJECT_ASSOCIATION_HEADER,
} from "./contracts/workbench.ts";
import { ConversationContextRecords } from "./conversation-contexts.ts";
import { ServiceCoordination, waitForRegistry } from "./coordination.ts";
import {
  GatewayConversations,
  unpreparedDirectory,
} from "./gateway-conversations.ts";
import {
  GatewayModelPreviewCache,
  readGatewayModels,
} from "./gateway-models.ts";
import {
  decodeGatewayInput,
  type GatewayInput,
  type GatewayProject,
  GatewayStore,
  waitForControlLock,
} from "./gateway-store.ts";
import { GATEWAY_WS_PATH, GatewayStreamHub } from "./gateway-stream.ts";
import {
  fixedHeaders,
  prepareStaticAsset,
  type StaticAssetKind,
  writeStaticAsset,
} from "./http.ts";
import {
  installation,
  packageCommands,
  type UpgradeRoute,
  upgradeRoute,
} from "./installation.ts";
import {
  installedVersion,
  jobRunningAsync,
  MaintenanceRecord,
  releaseForInstallation,
  sameServicePath,
  serviceUnitInfo,
  supervisingUnit,
} from "./maintenance.ts";
import {
  captureEnvironment,
  piSource,
  readPiRedactionLiterals,
} from "./model-config.ts";
import { ModelPreviewProcesses } from "./model-preview-process.ts";
import { ownerControl, runLiveGatewayProjectStops } from "./owner-control.ts";
import { encoded, hash, json } from "./private-files.ts";
import { type LiveLedger, ProcessLedger } from "./process-ledger.ts";
import { RecoveryLog } from "./recovery-log.ts";
import { readHostConfig, workflowConfigPath } from "./runtime.ts";
import { healWorkbench, RegistryHealer } from "./self-heal.ts";
import { readRoleSettings, readServerConfig } from "./server-config.ts";
import {
  cadenceFilePolicy,
  handleUserFilesHttp,
  USER_FILES_PREFIX,
  UserFilesLimiter,
} from "./user-files-http.ts";
import { WorkbenchFiles } from "./workbench-files.ts";

declare const __CADENCE_SERVICE_CONTRACT__: string;
interface Binding {
  project: GatewayProject & { epoch: string };
  endpoint: string;
  cookie: string;
  history?: { owner: string; browser: string };
  rejected?: boolean;
}
/** Bind the confirmation to an exact set of work, independent of phase and order. */
export function maintenanceWorkDigest(
  gatewayEpoch: string,
  work: readonly (readonly [
    project: string,
    ownerEpoch: string,
    kind: MaintenanceWorkItem["source"],
    id: string,
  ])[],
): string {
  const keys = work.map((identity) => canonicalJson(identity)).sort();
  return hash(canonicalJson([gatewayEpoch, keys]));
}
export async function createGateway(
  value: GatewayInput,
  hostUrl: URL,
  source?: { contractHash: string; webDirectory?: string },
) {
  const input = decodeGatewayInput(value),
    store = new GatewayStore(input.serverConfig, input.stateHome);
  const web = loadWebAssets(source?.webDirectory);
  const build = {
    contractHash:
      typeof __CADENCE_SERVICE_CONTRACT__ === "undefined"
        ? (source?.contractHash as string)
        : __CADENCE_SERVICE_CONTRACT__,
    assets: {
      sourceHash: web.manifest.sourceHash,
      contractHash: web.manifest.contractHash,
      buildId: web.manifest.buildId,
    },
  };
  const configured = readServerConfig(input.serverConfig).config;
  if (configured.port !== input.policy.port)
    throw new ContractError("conflict");
  // Remote HTTPS proxy exposure always requires an explicit non-empty token.
  if (input.policy.proxy && configured.token === null)
    throw new ContractError("invalid");
  // Reclaim what a dead predecessor left behind, before binding the port.
  const registryHeal = await new RegistryHealer(
    new ServiceCoordination(null, input.stateHome),
  ).heal();
  if (registryHeal.status === "blocked")
    throw new ContractError("registry-locked");
  const healed = await healWorkbench(store, { responsive: async () => true });
  if (healed.status === "blocked" || healed.status === "live")
    throw new ContractError("quarantine");
  const assets = new Map(
    web.assets.map((asset) => [asset.path, prepareStaticAsset(asset)]),
  );
  const MAX_CONCURRENT_PREPARATIONS = 4;
  const MAX_SETTLED_PREP_FAILURES = 64;
  const connections = new Set<Socket>(),
    relays = new Set<() => void>();
  const userFiles = new UserFilesLimiter();
  const userFilesPolicy = cadenceFilePolicy({
    stateHome: input.stateHome,
    agentDir: input.agentDir,
    serverConfig: input.serverConfig,
  });
  const shutdown = new AbortController();
  const inFlightPreparations = new Map<
    string,
    { identity: string; projectPath: string; result: Promise<GatewayProject> }
  >();
  const settledPrepFailures = new Map<
    string,
    { identity: string; error: unknown }
  >();
  const projectPrepQueues = new Map<
    string,
    {
      running: boolean;
      waiters: {
        resolve: () => void;
        reject: (error: unknown) => void;
      }[];
    }
  >();
  const retirements = new Set<Promise<void>>();
  const attachments = new Map<string, Binding>();
  const bindings = new Map<
    string,
    { epoch: string; result: Promise<Binding> }
  >();
  const conversations = new GatewayConversations(
    input.stateHome,
    input.agentDir,
    () => acquired.access.redactionLiterals(),
  );
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: LIMITS.wsClientFrameBytes,
  });
  let accepting = false,
    stopAccepted = false,
    stopping: Promise<void> | undefined;
  let auth: HttpAuthentication;
  let pending = 0;
  const server = createServer(
    {
      maxHeaderSize: LIMITS.headerBytes,
      headersTimeout: 10000,
      requestTimeout: 0,
      keepAliveTimeout: 5000,
    },
    (req, res) => {
      void handle(req, res);
    },
  );
  server.maxConnections = 256;
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => connections.delete(socket));
  });
  server.on("clientError", (_error, socket) =>
    socket.end(
      "HTTP/1.1 400 Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    ),
  );
  server.on("checkContinue", (_req, res) =>
    reply(res, 400, { kind: "error", error: publicError("invalid") }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.policy.port, input.policy.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  let endpoint = "";
  let acquired: ReturnType<GatewayStore["acquire"]>;
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new ContractError("unavailable");
    endpoint = localOrigin(input.policy, address.port);
    acquired = await waitForControlLock(store, () =>
      store.acquire(endpoint, configured.token, input),
    );
    auth = new HttpAuthentication(
      acquired.access,
      acquired.registration.epoch,
      acquired.registration.id,
      acquired.registration.capability,
    );
    acquired.access.onRevoke(() => {
      for (const close of relays) close();
      bindings.clear();
      conversations.close();
      const grouped = new Map<
        string,
        { projectId: string; epoch: string; ids: string[] }
      >();
      for (const [id, target] of attachments) {
        if (target.rejected) continue; // Owner rotation already retired its viewers.
        const projectId = target.project.id,
          epoch = target.project.epoch;
        const key = `${projectId}:${epoch}`;
        const group = grouped.get(key) ?? { projectId, epoch, ids: [] };
        group.ids.push(id);
        grouped.set(key, group);
      }
      attachments.clear();
      const original = (async () => {
        for (const { projectId: id, epoch, ids } of grouped.values()) {
          const project = store.projects().find((p) => p.id === id);
          if (!project) throw new ContractError("unavailable");
          const c = new ServiceCoordination(project.path, input.stateHome);
          if (c.inspect().status === "stopped") continue;
          if (
            (await waitForRegistry(c, () => c.localAccess())).epoch !== epoch
          ) {
            if ((await openBinding(id)).value.project.epoch !== epoch) continue;
            throw new ContractError("stale");
          }
          for (let offset = 0; offset < ids.length; offset += LIMITS.viewers) {
            const result = closed(
              await nativeCall(c, "detach-viewers", false, {
                attachments: ids.slice(offset, offset + LIMITS.viewers),
              }),
              ["status", "epoch"],
            );
            if (result.status !== "detached" || result.epoch !== epoch)
              throw new ContractError("unavailable");
          }
        }
      })();
      retirements.add(original);
      // Track in-flight retirements for Stop and concurrent rotations, then
      // release settled entries so a failed detachment cannot permanently
      // poison later rotations. No action/SDK cancellation here.
      const releaseRetirement = () => {
        retirements.delete(original);
      };
      void original.then(releaseRetirement, releaseRetirement);
    });
    accepting = true;
  } catch (error) {
    const listener = new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    const upgrades = new Promise<void>((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
    const closedSockets = [...connections].map(
      (socket) =>
        new Promise<void>((resolve) => {
          if (socket.closed) resolve();
          else {
            socket.once("close", () => resolve());
            socket.destroy();
          }
        }),
    );
    server.closeAllConnections?.();
    await Promise.allSettled([listener, upgrades, ...closedSockets]);
    throw error;
  }
  const activity = new ActivityDiscoveryReader({
    stateHome: input.stateHome,
    agentDir: input.agentDir,
    epoch: auth.epoch,
    readOwner: (c, signal) =>
      nativeCall(c, "activity", false, undefined, signal),
    secrets: () => acquired.access.redactionLiterals(),
  });
  acquired.access.onRevoke(() => activity.invalidate());
  const files = new WorkbenchFiles(
    homedir(),
    [store.files.namespace, input.agentDir],
    () => acquired.access.redactionLiterals(),
  );
  const assert = () => {
    store.assert();
    if (!accepting) throw new ContractError("quarantine");
  };
  const gatewayStream = new GatewayStreamHub({
    epoch: () => auth.epoch,
    stateHome: input.stateHome,
    agentDir: input.agentDir,
    activity,
    assertCaller: (caller) => auth.current(caller),
    assertHealthy: assert,
    relays,
  });
  acquired.access.onRevoke(() => gatewayStream.closeViewers());
  let previewLedger: LiveLedger | undefined;
  const modelPreviews = new ModelPreviewProcesses({
    worker: new URL("./model-preview.mjs", hostUrl),
    assertCurrent: () => store.assert(),
    launched: (pid) => {
      previewLedger ??= new ProcessLedger(store.files).open(auth.epoch, () => {
        try {
          store.phase("quarantined");
        } catch {
          /* fence already held */
        }
      });
      previewLedger.add(pid);
    },
    closed: (pid) => previewLedger?.remove(pid),
    unconfirmed: () => stop(),
  });
  const previewCache = new GatewayModelPreviewCache();
  acquired.access.onRevoke(() => {
    modelPreviews.invalidate();
    previewCache.clear();
  });
  const root = dirname(dirname(fileURLToPath(hostUrl))),
    version = installedVersion(root),
    record = new MaintenanceRecord(store);
  // Only the generated service this workbench runs under can be restarted here.
  const managed = (() => {
    const s = supervisingUnit(
      process.env,
      (selection) => hostSystem(root, ownerControl, selection),
      { serverConfig: input.serverConfig, stateHome: input.stateHome },
    );
    return s &&
      sameServicePath(serviceConfigPath(s), input.serverConfig, s.platform)
      ? s
      : undefined;
  })();
  const withAgentDir = (s: AutostartSystem): AutostartSystem =>
    s.env.PI_CODING_AGENT_DIR
      ? s
      : {
          ...s,
          env: { ...s.env, PI_CODING_AGENT_DIR: input.agentDir },
        };
  const packageSystem = withAgentDir(
    managed ?? hostSystem(root, ownerControl, {}),
  );
  const commands = packageCommands(packageSystem);
  let route: Promise<UpgradeRoute> | undefined,
    requesting = false;
  /** Read the actual owners Stop will join. Discovery's cached sidebar can
   * also include standalone Pi turns and omit owners; it cannot confirm Stop. */
  async function associatedWork(): Promise<MaintenanceWork> {
    if (inFlightPreparations.size > 0 || projectPrepQueues.size > 0)
      throw new ContractError("unavailable");
    const targets = () =>
      [
        ...new Map(
          store
            .associatedProjects()
            .map((p) => [canonicalJson([p.path, p.epoch]), p]),
        ).entries(),
      ].sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1));
    const selected = targets();
    const secrets = acquired.access.redactionLiterals();
    const work = await Promise.all(
      selected.map(async ([, p]) => {
        const c = new ServiceCoordination(p.path, input.stateHome);
        if (c.store.root !== p.path) throw new ContractError("stale");
        const observed = c.inspect();
        if (observed.status === "stopped" || observed.status === "absent")
          return [];
        const epoch = (await waitForRegistry(c, () => c.localAccess())).epoch;
        if (epoch !== p.epoch) return []; // Stop leaves a replaced owner alone.
        const summary = decodeOwnerActivity(await nativeCall(c, "activity"));
        if (
          !summary.complete ||
          summary.epoch !== epoch ||
          (await waitForRegistry(c, () => c.localAccess())).epoch !== epoch
        )
          throw new ContractError("unavailable");
        const project = sanitizeText(p.path, secrets).replace(
          /[\p{Cc}\p{Cf}]/gu,
          " ",
        );
        return summary.activities.map((item) => {
          if (item.epoch !== epoch || item.source === "terminal")
            throw new ContractError("unavailable");
          return {
            key: [p.path, epoch, item.source, item.id] as const,
            item: {
              project,
              id: item.id,
              source: item.source,
              sessionId: item.sessionId,
            } satisfies MaintenanceWorkItem,
          };
        });
      }),
    ).then((lists) => lists.flat());
    if (
      inFlightPreparations.size > 0 ||
      projectPrepQueues.size > 0 ||
      canonicalJson(targets().map(([key]) => key)) !==
        canonicalJson(selected.map(([key]) => key)) ||
      work.length > MAINTENANCE_WORK_LIMIT
    )
      throw new ContractError("unavailable");
    const confirmed = {
      digest: maintenanceWorkDigest(
        auth.epoch,
        work.map(({ key }) => key),
      ),
      items: work.map(({ item }) => item),
    };
    // Leave room for the service status and job in the same bounded reply.
    canonicalJson(confirmed, LIMITS.controlBytes - 4096);
    return confirmed;
  }
  async function assertConfirmedWork(digest: string): Promise<void> {
    if ((await associatedWork()).digest !== digest)
      throw new ContractError("stale");
  }
  async function latestJob(): Promise<MaintenanceJob | null> {
    const job = record.read();
    // Ended without reporting: killed, or stopped by its runtime bound.
    return job?.state === "running" &&
      managed &&
      !(await jobRunningAsync(managed, store))
      ? { ...job, state: "failed", reason: "interrupted" }
      : job;
  }
  async function serviceEntry(): Promise<ServiceEntry> {
    route ??= upgradeRoute(packageSystem, commands);
    return {
      kind: "service",
      version,
      unit: managed ? serviceUnitInfo(managed) : null,
      upgrade: await route,
      work: managed ? await associatedWork().catch(() => null) : null,
      job: await latestJob(),
    };
  }
  /** A request must name the exact state the browser confirmed. */
  async function requestJob(
    value: unknown,
    current: () => void,
  ): Promise<MaintenanceJob> {
    const o = closed(value, ["action", "from", "to", "work", "epoch"]);
    const action = oneOf(o.action, MAINTENANCE_ACTIONS),
      to = o.to === null ? null : decodeVersion(o.to),
      work = decodeHash(o.work);
    if ((action === "upgrade") !== (to !== null))
      throw new ContractError("invalid");
    if (decodeId(o.epoch) !== auth.epoch || decodeVersion(o.from) !== version)
      throw new ContractError("stale");
    if (!managed) throw new ContractError("unsupported-context");
    if (requesting) throw new ContractError("conflict");
    requesting = true;
    try {
      route = upgradeRoute(packageSystem, commands);
      if (action === "upgrade" && !canUpgrade(await route))
        throw new ContractError("unsupported-context");
      if (await jobRunningAsync(managed, store))
        throw new ContractError("conflict");
      await assertConfirmedWork(work);
      current();
      assert();
      const job: MaintenanceJob = {
        id: randomUUID(),
        action,
        from: version,
        to,
        state: "running",
        reason: null,
        version: null,
        at: Date.now(),
        endedAt: null,
      };
      record.launch(managed, job, work);
      return job;
    } finally {
      requesting = false;
    }
  }
  /** Selection updates only the authenticated workbench's directory reference.
   * It never reserves a checkout, heals state, initializes Pi or starts an owner. */
  function select(path: string, epoch: string): GatewayProject {
    assert();
    if (epoch !== auth.epoch) throw new ContractError("stale");
    const directory = files.directory(path);
    effectiveWorkspace(directory, input.stateHome);
    const c = new ServiceCoordination(directory, input.stateHome);
    const id =
      store.projects().find((project) => project.cwd === directory)?.id ??
      hash(`directory\0${directory}`);
    const previous = store
      .associatedProjects()
      .find((project) => project.id === id);
    const project = {
      id,
      path: c.store.root,
      cwd: directory,
      epoch: previous?.epoch ?? null,
    };
    store.saveProject(project);
    return project;
  }
  function cleanupProjectQueue(projectPath: string): void {
    const queue = projectPrepQueues.get(projectPath);
    if (queue && !queue.running && queue.waiters.length === 0)
      projectPrepQueues.delete(projectPath);
  }
  async function acquireProjectSlot(
    projectPath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) throw new ContractError("unavailable");
    let queue = projectPrepQueues.get(projectPath);
    if (!queue) {
      queue = { running: false, waiters: [] };
      projectPrepQueues.set(projectPath, queue);
    }
    const active = queue;
    if (!active.running) {
      active.running = true;
      return false;
    }
    // Sends that arrive while one preparation of this project runs wait their
    // turn, however many there are; each then takes the warm path.
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = active.waiters.indexOf(waiter);
        if (index !== -1) {
          active.waiters.splice(index, 1);
          cleanupProjectQueue(projectPath);
          reject(new ContractError("unavailable"));
        }
      };
      const waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      active.waiters.push(waiter);
    });
    return true;
  }
  function releaseProjectSlot(projectPath: string): void {
    const queue = projectPrepQueues.get(projectPath);
    if (!queue) return;
    const next = queue.waiters.shift();
    if (next) next.resolve();
    else {
      queue.running = false;
      projectPrepQueues.delete(projectPath);
    }
  }
  /** Wait for an already-admitted preparation of this project to finish so a
   * concurrent readonly poll does not flash 503 during owner startup. */
  async function awaitInFlightPreparation(
    projectPath: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const active = [...inFlightPreparations.values()].find(
      (prep) => prep.projectPath === projectPath,
    );
    if (!active) return false;
    if (signal.aborted) throw new ContractError("unavailable");
    await new Promise<void>((resolveWait, rejectWait) => {
      const onAbort = () => rejectWait(new ContractError("unavailable"));
      signal.addEventListener("abort", onAbort, { once: true });
      void active.result.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolveWait();
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          resolveWait();
        },
      );
    });
    return true;
  }
  /** Explicit Send or plan validation may prepare the selected owner. This
   * boundary cannot send, choose a model, grant approval or execute a plan. */
  async function prepareExecution(
    _purpose: ExecutionPreparation,
    projectId: string,
    id: string,
    epoch: string,
    current: () => void,
    markAdmitted: () => void,
    signal?: AbortSignal,
    location?: ConversationLocation,
  ): Promise<GatewayProject> {
    assert();
    if (epoch !== auth.epoch) throw new ContractError("stale");
    const selected = store
      .projects()
      .find((project) => project.id === projectId);
    if (!selected) throw new ContractError("unavailable");
    const context = location
      ? new ConversationContextRecords(
          new ServiceCoordination(selected.path, input.stateHome),
        ).read(location).context
      : null;
    if (context && context.cwd !== location?.cwd)
      throw new ContractError("stale");
    const directory = files.directory(context?.cwd ?? selected.cwd);
    effectiveWorkspace(directory, input.stateHome);
    const observed = new ServiceCoordination(directory, input.stateHome);
    if (observed.store.root !== selected.path) throw new ContractError("stale");
    const identity = canonicalJson({
      kind: "prepare-send",
      projectId,
      epoch,
      ...(location ? { location } : {}),
    });
    const intentPath = store.path(`commands/${id}.json`);
    const previous = (): Promise<GatewayProject> | undefined => {
      const pending = inFlightPreparations.get(id);
      if (pending) {
        if (pending.identity !== identity) throw new ContractError("conflict");
        markAdmitted();
        return pending.result;
      }
      const failed = settledPrepFailures.get(id);
      if (failed) {
        if (failed.identity !== identity) throw new ContractError("conflict");
        markAdmitted();
        return Promise.reject(failed.error);
      }
      const kept = store.files.read(intentPath);
      if (!kept) return undefined;
      if (kept.bytes.toString("utf8") !== identity)
        throw new ContractError("conflict");
      const settled = store.files.read(
        store.path(`commands/${id}.result.json`),
      );
      if (!settled) {
        markAdmitted();
        throw new ContractError("receipt-inconclusive");
      }
      return Promise.resolve(decodeProjectEntry(json(settled)));
    };
    const statusOf = () =>
      waitForRegistry(observed, async () => {
        const status = (await serviceStatus(observed)) as {
          status?: string;
          reason?: string;
          owner?: string;
        };
        if (status.reason === "registry-locked" && status.owner === "live")
          throw new ContractError("registry-locked");
        return status;
      });
    const warmMatch = async (running: {
      status?: string;
    }): Promise<GatewayProject | undefined> => {
      if (running.status !== "alive") return undefined;
      const access = await waitForRegistry(observed, () =>
        observed.localAccess(),
      );
      const project = { ...selected, epoch: access.epoch };
      if (
        store
          .associatedProjects()
          .some((p) => p.id === project.id && p.epoch === project.epoch)
      ) {
        const existing = bindings.get(project.id);
        if (existing && existing.epoch !== project.epoch)
          bindings.delete(project.id);
        return project;
      }
      return undefined;
    };
    const prior = previous();
    if (prior) return prior;
    const initialRunning = await statusOf();
    current();
    assert();
    const concurrent = previous();
    if (concurrent) return concurrent;
    const initialWarm = await warmMatch(initialRunning);
    if (initialWarm) return initialWarm;
    if (
      initialRunning.status !== "alive" &&
      process.env.CADENCE_AUTOSTART === "0"
    )
      throw new ContractError("unsupported-context");
    await acquireProjectSlot(selected.path, signal);
    let ownsSlot = true;
    try {
      current();
      assert();
      const afterQueue = previous();
      if (afterQueue) return afterQueue;
      // A concurrent preparation may have launched the owner while we queued;
      // the in-slot decision always uses a fresh observation, not the one
      // taken before the slot.
      const running = await statusOf();
      current();
      assert();
      const warm = await warmMatch(running);
      if (warm) return warm;
      if (running.status !== "alive" && process.env.CADENCE_AUTOSTART === "0")
        throw new ContractError("unsupported-context");
      if (inFlightPreparations.size >= MAX_CONCURRENT_PREPARATIONS)
        throw new ContractError("capacity");
      const commands = store.path("commands");
      if (store.files.directory(commands)) {
        const dir = opendirSync(commands);
        let count = 0;
        try {
          while (dir.readSync())
            if (++count >= 2048) throw new ContractError("capacity");
        } finally {
          dir.closeSync();
        }
      }
      current();
      assert();
      markAdmitted();
      store.files.create(intentPath, identity);
      // Register the original before the launch microtask; browser departure never
      // cancels this accepted operation, and Stop waits its safety publications.
      const result = Promise.resolve().then(async () => {
        const opened = await openProjectDirectory(
          directory,
          input.stateHome,
          input.agentDir,
          hostUrl,
          input.serverConfig,
        );
        const c = new ServiceCoordination(opened.path, input.stateHome),
          access = await waitForRegistry(c, () => c.localAccess());
        const project = {
          id: selected.id,
          path: c.store.root,
          cwd: selected.cwd,
          epoch: access.epoch,
        };
        store.saveProject(project);
        const existing = bindings.get(project.id);
        if (existing && existing.epoch !== project.epoch)
          bindings.delete(project.id);
        store.files.create(
          store.path(`commands/${id}.result.json`),
          encoded(project),
        );
        gatewayStream.notifyDirty(["project", "activity"], project.id);
        return project;
      });
      inFlightPreparations.set(id, {
        identity,
        projectPath: selected.path,
        result,
      });
      ownsSlot = false;
      void result.then(
        () => {
          inFlightPreparations.delete(id);
          releaseProjectSlot(selected.path);
        },
        (error) => {
          inFlightPreparations.delete(id);
          settledPrepFailures.set(id, { identity, error });
          while (settledPrepFailures.size > MAX_SETTLED_PREP_FAILURES) {
            const oldest = settledPrepFailures.keys().next().value;
            if (oldest !== undefined) settledPrepFailures.delete(oldest);
            else break;
          }
          releaseProjectSlot(selected.path);
        },
      );
      return result;
    } finally {
      if (ownsSlot) releaseProjectSlot(selected.path);
    }
  }
  function assertRoleSource(id: string) {
    const project = store.projects().find((p) => p.id === id);
    if (!project) throw new ContractError("stale");
    const config = readHostConfig(
      new ServiceCoordination(project.path, input.stateHome),
    );
    if (!config || workflowConfigPath(config) !== input.serverConfig)
      throw new ContractError("conflict");
  }
  function isAssociated(id: string): boolean {
    return store.associatedProjects().some((project) => project.id === id);
  }
  async function openBinding(
    id: string,
    allowBootstrap = true,
  ): Promise<{ original: Promise<Binding>; value: Binding }> {
    let project = store.projects().find((p) => p.id === id);
    if (!project) throw new ContractError("unavailable");
    const c = new ServiceCoordination(project.path, input.stateHome),
      local = await waitForRegistry(c, () => c.localAccess());
    if (c.store.root !== project.path) throw new ContractError("stale");
    if (local.epoch !== project.epoch) {
      // The same project's owner restarted (after recovering from a fault or
      // a crash): follow it instead of stranding this project's page.
      project = { ...project, epoch: local.epoch };
      // Merely reading a selected directory never adopts its owner's Stop
      // lifetime. Only Send preparation associates an exact epoch.
      if (isAssociated(id)) store.saveProject(project);
    }
    const previous = bindings.get(id);
    if (previous?.epoch === local.epoch)
      return { original: previous.result, value: await previous.result };
    if (!allowBootstrap) throw new ContractError("stale");
    const result = (async () => {
      const raw = closed(await nativeCall(c, "token-link", true), ["link"]),
        link = new URL(text(raw.link, 4096, true));
      // The local capability authenticates only this server-side bootstrap. It
      // is NEVER used to forward browser traffic or returned to the browser.
      const secret = link.searchParams.get("token");
      let cookie = "";
      if (secret) {
        cookie = await new Promise<string>((resolve, reject) => {
          const req = request(
            `${local.endpoint}/?token=${encodeURIComponent(secret)}`,
            { agent: false },
            (res) => {
              const header = res.headers["set-cookie"];
              res.resume();
              if (res.statusCode !== 303 || header?.length !== 1)
                reject(new ContractError("unavailable"));
              else resolve(header[0].split(";")[0]);
            },
          );
          req.setTimeout(2000, () => req.destroy(new Error()));
          req.on("error", () => reject(new ContractError("unavailable")));
          req.end();
        });
      } else if (link.origin !== local.endpoint) {
        throw new ContractError("unavailable");
      }
      if (
        (await waitForRegistry(c, () => c.localAccess())).epoch !==
        project.epoch
      )
        throw new ContractError("stale");
      return {
        project: { ...project, epoch: local.epoch },
        endpoint: local.endpoint,
        cookie,
      };
    })();
    const pending = { epoch: local.epoch, result };
    bindings.set(id, pending);
    // Share an in-flight bootstrap, not its failure for the owner's lifetime.
    // A later read may reconnect; it never prepares an owner or replays work.
    void result.catch(() => {
      if (bindings.get(id) === pending) bindings.delete(id);
    });
    return { original: result, value: await result };
  }
  /** Do not replay the request. Only its own binding can be retired; a late
   * refusal must not evict a successful new login at the same owner epoch. */
  function rejectBinding(b: Binding, original: Promise<Binding>) {
    b.rejected = true;
    if (bindings.get(b.project.id)?.result !== original) return;
    bindings.delete(b.project.id);
    // An explicit warm preparation may have rebound the same valid cookie
    // while viewers retained their allocation. Those viewers are now revoked too.
    for (const viewer of attachments.values()) {
      if (
        viewer.project.id === b.project.id &&
        viewer.project.epoch === b.project.epoch &&
        viewer.cookie === b.cookie
      )
        viewer.rejected = true;
    }
    gatewayStream.notifyDirty(["project", "activity"], b.project.id);
  }
  function stop(): void {
    if (stopping) return;
    accepting = false;
    shutdown.abort();
    gatewayStream.close();
    activity.close();
    const previewsClosed = modelPreviews.close();
    void previewsClosed.catch(() => {});
    for (const [projectPath, queue] of [...projectPrepQueues]) {
      const waiters = queue.waiters.splice(0);
      for (const waiter of waiters)
        waiter.reject(new ContractError("quarantine"));
      cleanupProjectQueue(projectPath);
    }
    stopping = (async () => {
      await waitForControlLock(store, () => store.phase("stopping"));
      // An accepted Send preparation settles first; its owner (if any) is stopped
      // below like every other associated owner.
      await Promise.allSettled(
        [...inFlightPreparations.values()].map((o) => o.result),
      );
      await Promise.allSettled([...retirements]);
      const targets = store.associatedProjects();
      // Persist the complete target list before sending any Stop POST, then
      // advance each project under control.lock. The entry still closes if a
      // project refuses, publishing both the summary and authoritative pointer.
      const joined = await runLiveGatewayProjectStops(
        store,
        auth.epoch,
        targets,
        input.stateHome,
        serviceStatus,
      );
      await previewsClosed;
      previewLedger?.close();
      conversations.close();
      await waitForControlLock(store, () =>
        store.release(
          joined.failure,
          joined.settlementRef,
          joined.failure ? undefined : (joined.record ?? undefined),
        ),
      );
      for (const close of relays) close();
      wss.close();
      server.close();
      for (const socket of connections) socket.end();
    })().catch(() => {
      // The workbench's own files changed under it. End the process: its
      // next start proves this one gone and recovers the registration.
      try {
        store.phase("quarantined");
      } catch {
        /* recovered at the next start */
      }
      server.close();
      for (const socket of connections) socket.destroy();
      // Preserve quarantine and the exact worker ledger for startup recovery.
      // A supervisor may restart this workbench; no admitted project is replayed.
      if (modelPreviews.uncertain) process.exit(75);
    });
  }
  async function body(req: IncomingMessage, maximum = 16384): Promise<unknown> {
    if (
      req.headers["content-type"] !== "application/json" ||
      req.headers["content-encoding"] ||
      req.headers["transfer-encoding"]
    )
      throw new ContractError("invalid");
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort();
      req.destroy();
    }, LIMITS.downloadIdleMs);
    const chunks: Buffer[] = [];
    let count = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if (abort.signal.aborted) throw new ContractError("unavailable");
        timer.refresh();
        count += chunk.length;
        if (count > maximum) throw new ContractError("oversize");
        chunks.push(chunk);
      }
      if (abort.signal.aborted) throw new ContractError("unavailable");
    } finally {
      clearTimeout(timer);
    }
    return parseWireJson(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      maximum,
    );
  }
  function reply(
    res: ServerResponse,
    code: number,
    value: unknown,
    maximum = LIMITS.controlBytes,
  ) {
    if (res.destroyed || res.writableEnded) return;
    fixedHeaders(res);
    res.statusCode = code;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(canonicalJson(value, maximum));
  }
  function target(raw: string): { id: string; tail: string } | null {
    const match = /^\/projects\/([a-f0-9]{64})(\/.*)$/.exec(raw);
    return match ? { id: decodeHash(match[1]), tail: match[2] } : null;
  }
  /** Native password-form login, isomorphic to the owner's POST /auth. */
  async function login(
    req: IncomingMessage,
    res: ServerResponse,
    boundary: RequestBoundary,
  ) {
    assert();
    if (!boundary.headers.has("origin")) throw new ContractError("forbidden");
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort();
      req.destroy();
    }, LIMITS.downloadIdleMs);
    const onData = () => timer.refresh();
    req.on("data", onData);
    let submitted: string;
    let next: string;
    try {
      ({ password: submitted, next } = await readLoginForm(req, abort.signal));
    } finally {
      clearTimeout(timer);
      req.off("data", onData);
    }
    assert();
    try {
      res.setHeader("Set-Cookie", auth.login(submitted, boundary));
      res.statusCode = 303;
      res.setHeader("Location", next);
      res.end();
    } catch (e) {
      const code = e instanceof ContractError ? e.code : "unavailable";
      if (code === "unauthenticated") {
        if (auth.carriesCookie(boundary.headers.get("cookie")))
          res.setHeader("Set-Cookie", auth.clearCookie(boundary.secure));
        res.statusCode = 303;
        res.setHeader("Location", loginRetryPath(next));
        res.end();
        return;
      }
      res.setHeader("Connection", "close");
      reply(res, code === "forbidden" ? 403 : 400, {
        kind: "error",
        error: publicError(code),
      });
    }
  }
  /** 401 with content negotiation and cookie expiry, isomorphic to the owner. */
  function unauthorized(
    res: ServerResponse,
    boundary: RequestBoundary,
    url: URL,
  ) {
    if (auth.carriesCookie(boundary.headers.get("cookie")))
      res.setHeader("Set-Cookie", auth.clearCookie(boundary.secure));
    if ((boundary.headers.get("accept") ?? "").includes("text/html")) {
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("Content-Security-Policy", AUTH_PAGE_CSP);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.statusCode = 401;
      res.end(
        renderAuthPage({
          authError: url.searchParams.has("auth_error"),
          nextPath: loginNextPath(url),
        }),
      );
    } else {
      res.setHeader("Connection", "close");
      reply(res, 401, { kind: "error", error: publicError("unauthenticated") });
    }
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    let effect = false;
    if (++pending > 64) {
      pending--;
      reply(res, 429, { kind: "error", error: publicError("capacity") });
      return;
    }
    fixedHeaders(res);
    let boundary: RequestBoundary | undefined;
    let url: URL | undefined;
    try {
      boundary = requestBoundary(req, input.policy, endpoint);
      const raw = req.url ?? "";
      assertRequestTarget(raw);
      url = new URL(raw, endpoint);
      if (raw === "/auth" && req.method === "POST") {
        await login(req, res, boundary);
        return;
      }
      if (raw === "/healthz" && req.method === "GET") {
        reply(res, 200, { status: "ok" });
        return;
      }
      if (req.method === "GET" && PUBLIC_PWA_PATHS.has(raw)) {
        const asset = assets.get(raw);
        if (!asset) throw new ContractError("invalid");
        writeStaticAsset(res, boundary, asset, "pwa");
        return;
      }
      store.assert();
      if (url.searchParams.has("token")) {
        if (
          req.method !== "GET" ||
          !raw.startsWith("/?token=") ||
          [...url.searchParams.keys()].length !== 1
        )
          throw new ContractError("invalid");
        res.setHeader(
          "Set-Cookie",
          auth.bootstrap(url.searchParams.get("token") ?? "", boundary),
        );
        res.statusCode = 303;
        res.setHeader("Location", "/app");
        res.end();
        return;
      }
      if (raw === "/" && req.method === "GET") {
        try {
          auth.authenticate(boundary, randomUUID(), false);
        } catch (e) {
          if (e instanceof ContractError && e.code === "unauthenticated")
            return unauthorized(res, boundary, url);
          throw e;
        }
        res.statusCode = 303;
        res.setHeader("Location", "/app");
        res.end();
        return;
      }
      if (raw.startsWith("/local/v1/admin/")) {
        const caller = auth.authenticate(
          boundary,
          randomUUID(),
          req.method === "POST",
        );
        if (caller.authority !== "local") throw new ContractError("forbidden");
        const operation = raw.slice("/local/v1/admin/".length);
        if (operation === "status" && req.method === "GET") {
          const inspected = store.inspect();
          reply(res, 200, {
            kind: "ok",
            value: {
              ...inspected,
              ...(stopAccepted && inspected.status === "alive"
                ? { status: "stopping" }
                : {}),
              projects: store.projects().length,
            },
          });
          return;
        }
        if (req.method !== "POST") throw new ContractError("invalid");
        const value = await body(req);
        if (operation === "token-link") {
          const o = closed(value, ["reveal"]);
          if (o.reveal !== true) throw new ContractError("forbidden");
          reply(res, 200, {
            kind: "ok",
            value: {
              link: acquired.access.tokenLink(
                input.policy.proxy?.origin ?? endpoint,
              ),
            },
          });
          return;
        }
        if (operation === "stop") {
          if (
            value &&
            typeof value === "object" &&
            Object.hasOwn(value, "confirmedWork")
          ) {
            const { confirmedWork } = closed(value, ["confirmedWork"]);
            await assertConfirmedWork(decodeHash(confirmedWork));
            auth.current(caller);
            assert();
          } else closed(value, []);
          stopAccepted = true;
          reply(res, 200, {
            kind: "ok",
            value: { status: "accepted", epoch: auth.epoch },
          });
          stop();
          return;
        }
        closed(value, []);
        if (operation === "token-rotate") {
          const generation = acquired.access.generation;
          try {
            acquired.access.rotate();
          } catch (error) {
            if (
              !acquired.access.available ||
              acquired.access.generation !== generation
            )
              effect = true;
            throw error;
          }
          effect = true;
          await Promise.all([...retirements]);
          reply(res, 200, {
            kind: "ok",
            value: { status: "rotated", epoch: auth.epoch },
          });
          return;
        }
        throw new ContractError("invalid");
      }
      assert();
      // Never accept an injected local header on the public multiplexing routes.
      if (boundary.headers.has("x-cadence-local"))
        throw new ContractError("forbidden");
      const project = target(raw);
      const caller = auth.authenticate(
        boundary,
        randomUUID(),
        !project && req.method === "POST",
      );
      if (project) {
        const route = readRoute(project.tail, req.method ?? "");
        if (!route) throw new ContractError("invalid");
        if (
          req.headers["content-encoding"] ||
          req.headers["transfer-encoding"] ||
          Number(req.headers["content-length"] ?? 0) > LIMITS.controlBytes
        )
          throw new ContractError("oversize");
        const attachment = boundary.headers.get("x-cadence-attachment");
        const historyCsrf = boundary.headers.get(HISTORY_CSRF_HEADER);
        if (
          historyCsrf !== undefined &&
          (route.source !== "body" ||
            !retainedHistoryBody(route.operation) ||
            attachment !== undefined ||
            boundary.headers.has("x-cadence-csrf"))
        )
          throw new ContractError("forbidden");
        // Retained conversation reads use the workbench's access cookie, not
        // an execution attachment. An old attachment can be gone after Stop;
        // it cannot prevent reading, nor grant any authority on this route.
        if (route.operation === "workbenchRead" && req.method === "GET") {
          const selected = store.projects().find((p) => p.id === project.id);
          if (!selected) throw new ContractError("unavailable");
          const read = decodeWorkbenchRead(
            parseWireJson(route.input ?? "null"),
          );
          if (read.kind === "workflow-role-settings")
            assertRoleSource(project.id);
          const abort = new AbortController();
          const cancel = () => abort.abort();
          const onClose = () => {
            if (!res.writableEnded) abort.abort();
          };
          relays.add(cancel);
          res.once("close", onClose);
          let retained: Awaited<ReturnType<typeof conversations.read>>;
          try {
            try {
              retained = await conversations.read(selected, read);
            } catch (error) {
              if (
                error instanceof ContractError &&
                error.code === "stale" &&
                (await awaitInFlightPreparation(selected.path, abort.signal))
              ) {
                retained = undefined;
              } else {
                throw error;
              }
            }
          } finally {
            relays.delete(cancel);
            res.off("close", onClose);
          }
          if (retained) {
            if (abort.signal.aborted) throw new ContractError("unavailable");
            auth.current(caller);
            assert();
            reply(
              res,
              200,
              {
                kind: "ok",
                value: decodeWorkbenchResult(retained),
              },
              LIMITS.pageBytes,
            );
            return;
          }
        }
        if (route.operation === "session" && !isAssociated(project.id))
          throw new ContractError("unavailable");
        if (
          (attachment &&
            (attachments.has(attachment)
              ? attachments.get(attachment)?.project.id !== project.id
              : route.operation !== "session")) ||
          (req.method === "POST" && !attachment && historyCsrf === undefined)
        )
          throw new ContractError("stale");
        if (
          route.operation === "session" &&
          (!attachment || !attachments.has(attachment)) &&
          attachments.size >= 2048
        ) {
          for (const [id, previous] of attachments)
            if (previous.rejected) attachments.delete(id);
          if (attachments.size >= 2048) throw new ContractError("capacity");
        }
        if (
          req.method === "POST" &&
          boundary.headers.get("origin") !== boundary.origin
        )
          throw new ContractError("forbidden");
        const attached = attachment ? attachments.get(attachment) : undefined;
        if (
          route.operation === "detach" &&
          attachment &&
          attached &&
          !attached.rejected
        ) {
          const selected = store.projects().find((p) => p.id === project.id);
          if (!selected) throw new ContractError("unavailable");
          const observed = new ServiceCoordination(
            selected.path,
            input.stateHome,
          ).inspect();
          if (
            observed.status === "stopped" &&
            observed.epoch === attached.project.epoch
          ) {
            auth.current(caller);
            assert();
            attachments.delete(attachment);
            reply(res, 200, { kind: "ok", value: null });
            return;
          }
        }
        let commandBody: string | undefined;
        if (route.operation === "workbenchCommand") {
          const command = decodeWorkbenchCommand(
            await body(req, LIMITS.controlBytes),
          );
          // Legacy direct-project navigation returns an independent token link
          // and does not register that owner here. Never proxy it: all gateway
          // owner preparation must use the workbench's explicit Send boundary.
          if (command.kind === "open-project")
            throw new ContractError("forbidden");
          // A previously associated or independently restarted project may
          // belong to a different named service. Keep history readable without
          // using or editing the wrong .env on a new workflow.
          if (
            [
              "cadence-send",
              "workflow-role-save",
              "cadence-preferences-save",
            ].includes(command.kind)
          )
            assertRoleSource(project.id);
          commandBody = canonicalJson(command, LIMITS.controlBytes);
        }
        // Reading a command body can suspend across either credential's revocation.
        // Check before even attempting a binding, not just before forwarding it.
        auth.current(caller);
        if (attached?.rejected) {
          if (attachment && route.operation === "detach")
            attachments.delete(attachment);
          // Project access, not the gateway login, was revoked. In particular
          // a retiring viewer must not bootstrap new credentials on detach.
          reply(res, 401, {
            kind: "error",
            error: publicError("unauthenticated"),
          });
          return;
        }
        let binding: { original: Promise<Binding>; value: Binding };
        try {
          binding = await openBinding(project.id, historyCsrf === undefined);
        } catch (error) {
          const selected = store.projects().find((p) => p.id === project.id);
          if (
            selected &&
            route.operation === "workbenchRead" &&
            req.method === "GET" &&
            error instanceof ContractError &&
            error.code === "unavailable"
          ) {
            const abort = new AbortController();
            const cancel = () => abort.abort();
            const onClose = () => {
              if (!res.writableEnded) abort.abort();
            };
            relays.add(cancel);
            res.once("close", onClose);
            let fallback: Awaited<ReturnType<typeof conversations.read>>;
            try {
              const waited = await awaitInFlightPreparation(
                selected.path,
                abort.signal,
              );
              if (!waited) throw error;
              auth.current(caller);
              assert();
              const refreshed = store
                .projects()
                .find((p) => p.id === project.id);
              const read = decodeWorkbenchRead(
                parseWireJson(route.input ?? "null"),
              );
              if (read.kind === "workflow-role-settings")
                assertRoleSource(project.id);
              fallback = refreshed
                ? await conversations.read(refreshed, read)
                : undefined;
            } finally {
              relays.delete(cancel);
              res.off("close", onClose);
            }
            if (fallback) {
              if (abort.signal.aborted) throw new ContractError("unavailable");
              auth.current(caller);
              assert();
              reply(
                res,
                200,
                {
                  kind: "ok",
                  value: decodeWorkbenchResult(fallback),
                },
                LIMITS.pageBytes,
              );
              return;
            }
            binding = await openBinding(project.id, historyCsrf === undefined);
          } else {
            throw error;
          }
        }
        const { original, value: b } = binding;
        auth.current(caller);
        assert();
        // Do not forward an old epoch's CSRF/attachment through a new owner's
        // cookie. The authenticated successor proves this viewer superseded,
        // not that any earlier message was unaccepted or canceled.
        if (bindings.get(project.id)?.result !== original)
          throw new ContractError("stale");
        if (
          attachment &&
          attached &&
          attached.project.epoch === b.project.epoch &&
          attached.cookie !== b.cookie
        ) {
          attached.rejected = true;
          reply(res, 401, {
            kind: "error",
            error: publicError("unauthenticated"),
          });
          return;
        }
        if (
          attachment &&
          attached &&
          attached.project.epoch !== b.project.epoch
        ) {
          attachments.delete(attachment);
          reply(
            res,
            route.operation === "detach" ? 200 : 409,
            route.operation === "detach"
              ? { kind: "ok", value: null }
              : {
                  kind: "error",
                  error: publicError(
                    "stale",
                    req.method === "POST" ? "uncertain" : "none",
                  ),
                },
          );
          return;
        }
        const headers: Record<string, string> = {
          ...(b.cookie ? { Cookie: b.cookie } : {}),
          Origin: b.endpoint,
        };
        if (historyCsrf !== undefined) {
          if (!b.history || b.history.browser !== historyCsrf)
            throw new ContractError("forbidden");
          headers[HISTORY_CSRF_HEADER] = b.history.owner;
        }
        for (const key of [
          "accept-encoding",
          "content-type",
          "content-length",
          "x-cadence-build",
          "x-cadence-attachment",
          "x-cadence-csrf",
        ]) {
          const value = boundary.headers.get(key);
          if (value !== undefined) headers[key] = value;
        }
        if (commandBody !== undefined)
          headers["content-length"] = String(Buffer.byteLength(commandBody));
        await new Promise<void>((resolve) => {
          const upstream = request(
            `${b.endpoint}${project.tail}`,
            { method: req.method, headers, agent: false },
            (incoming) => {
              try {
                auth.current(caller);
                if (incoming.statusCode === 401) {
                  // The owner explicitly expired the cookie used for this request.
                  const cookieName = b.cookie ? b.cookie.split("=", 1)[0] : "";
                  if (
                    cookieName &&
                    incoming.headers["set-cookie"]?.some((line) => {
                      const [cookie, ...attributes] = line.split(/;\s*/);
                      return (
                        cookie === `${cookieName}=` &&
                        attributes.includes("Max-Age=0")
                      );
                    })
                  )
                    rejectBinding(b, original);
                } else if (bindings.get(project.id)?.result !== original) {
                  throw new ContractError("stale");
                }
                if (
                  route.operation === "workspace" &&
                  incoming.statusCode === 200 &&
                  incoming.headers[HISTORY_CSRF_HEADER] !== undefined
                ) {
                  const owner = decodeId(incoming.headers[HISTORY_CSRF_HEADER]);
                  if (b.history?.owner !== owner)
                    b.history = { owner, browser: randomUUID() };
                  res.setHeader(HISTORY_CSRF_HEADER, b.history.browser);
                }
              } catch {
                close();
                return;
              }
              if (
                route.operation === "session" &&
                incoming.statusCode === 200
              ) {
                try {
                  attachments.set(
                    decodeId(incoming.headers["x-cadence-attachment"]),
                    b,
                  );
                } catch {
                  close();
                  return;
                }
              }
              if (
                route.operation === "detach" &&
                incoming.statusCode === 200 &&
                attachment &&
                attachments.get(attachment) === attached
              )
                attachments.delete(attachment);
              res.statusCode = incoming.statusCode ?? 502;
              for (const key of [
                "content-type",
                "content-encoding",
                "content-disposition",
                "vary",
                "x-cadence-attachment",
              ]) {
                const value = incoming.headers[key];
                if (value !== undefined) res.setHeader(key, value);
              }
              incoming.on("error", close);
              incoming.pipe(res);
              res.once("finish", done);
            },
          );
          function done() {
            relays.delete(close);
            res.off("close", close);
            res.off("finish", done);
            resolve();
          }
          function close() {
            upstream.destroy();
            res.destroy();
            done();
          }
          relays.add(close);
          res.once("close", close);
          upstream.setTimeout(LIMITS.downloadIdleMs, close);
          upstream.on("error", () => {
            if (!res.headersSent)
              reply(res, 502, {
                kind: "error",
                error: publicError(
                  "unavailable",
                  req.method === "POST" ? "uncertain" : "none",
                ),
              });
            else res.destroy();
            done();
          });
          if (commandBody === undefined) req.pipe(upstream);
          else upstream.end(commandBody);
        });
        return;
      }
      const observation = /^\/workbench\/v1\/projects\/([a-f0-9]{64})$/.exec(
        raw,
      );
      if (observation && req.method === "GET") {
        const project = store.projects().find((p) => p.id === observation[1]);
        if (!project) throw new ContractError("unavailable");
        const c = new ServiceCoordination(project.path, input.stateHome);
        if (c.store.root !== project.path) throw new ContractError("stale");
        const observed = await serviceStatus(c);
        auth.current(caller);
        assert();
        const status =
          observed && typeof observed === "object" && "status" in observed
            ? observed.status
            : "unavailable";
        const value = {
          kind: "project-observation",
          status:
            status === "alive"
              ? "running"
              : status === "stopped"
                ? "stopped"
                : unpreparedDirectory(c, project)
                  ? "not-started"
                  : "unavailable",
          epoch:
            observed && typeof observed === "object" && "epoch" in observed
              ? observed.epoch
              : null,
          workspaceId: HistoryFiles.open(c)?.format.workspaceId ?? null,
        };
        res.setHeader(
          PROJECT_ASSOCIATION_HEADER,
          isAssociated(project.id) ? "associated" : "unassociated",
        );
        reply(res, 200, value);
        return;
      }
      if (url.pathname === "/workbench/v1/models" && req.method === "GET") {
        let projectId: string | null = null;
        let refresh = false;
        const seen = new Set<string>();
        for (const [k, v] of url.searchParams.entries()) {
          if (seen.has(k)) throw new ContractError("invalid");
          seen.add(k);
          if (k === "project") projectId = v;
          else if (k === "refresh") {
            if (v !== "1") throw new ContractError("invalid");
            refresh = true;
          } else throw new ContractError("invalid");
        }
        const selected =
          projectId === null
            ? undefined
            : store.projects().find((p) => p.id === decodeHash(projectId));
        if (projectId !== null && !selected)
          throw new ContractError("unavailable");
        const catalog = await readGatewayModels(
          selected,
          input,
          acquired.access.redactionLiterals(),
          (source) => modelPreviews.read(source),
          previewCache,
          { bypassCache: refresh },
        );
        auth.current(caller);
        assert();
        reply(res, 200, catalog, LIMITS.catalogBytes);
        return;
      }
      if (raw === "/workbench/v1/settings" && req.method === "GET") {
        const prefs = CadencePreferences.forConfig(input.serverConfig);
        const current = prefs.readSettings();
        const roles: RoleMap<ModelSelector> = current.hasUnifiedRoles
          ? { ...current.roles }
          : { ...readRoleSettings(input.serverConfig), ...current.roles };
        const home = homedir();
        const env = captureEnvironment(process.env);
        const secrets = readPiRedactionLiterals(
          piSource(input.agentDir, home, home, env),
          env,
          acquired.access.redactionLiterals(),
        );
        const clean = (data: {
          roles: RoleMap<ModelSelector>;
          defaultModel: ModelSelector | null;
          favoriteModels: readonly string[];
        }) => {
          for (const choice of Object.values(data.roles)) {
            if (
              choice &&
              sanitizeData(choice, secrets) !== canonicalJson(choice)
            )
              throw new ContractError("forbidden");
          }
          if (
            data.defaultModel &&
            sanitizeData(data.defaultModel, secrets) !==
              canonicalJson(data.defaultModel)
          )
            throw new ContractError("forbidden");
          return {
            roles: data.roles,
            defaultModel: data.defaultModel,
            favoriteModels: data.favoriteModels.filter(
              (key) => sanitizeText(key, secrets) === key,
            ),
          };
        };
        const sanitized = clean({
          roles,
          defaultModel: current.model,
          favoriteModels: current.favoriteModels,
        });
        auth.current(caller);
        assert();
        reply(res, 200, {
          kind: "workbench-settings",
          epoch: auth.epoch,
          ...sanitized,
        });
        return;
      }
      if (raw === "/workbench/v1/settings" && req.method === "POST") {
        const payload = await body(req);
        const action = Object.getOwnPropertyDescriptor(
          payload ?? {},
          "action",
        )?.value;
        const prefs = CadencePreferences.forConfig(input.serverConfig);
        const home = homedir();
        const env = captureEnvironment(process.env);
        const secrets = readPiRedactionLiterals(
          piSource(input.agentDir, home, home, env),
          env,
          acquired.access.redactionLiterals(),
        );
        const verifySelector = async (choice: ModelSelector) => {
          if (sanitizeData(choice, secrets) !== canonicalJson(choice))
            throw new ContractError("forbidden");
          const preview = await readGatewayModels(
            undefined,
            input,
            secrets,
            (source) => modelPreviews.read(source),
            previewCache,
          );
          if (!catalogOffers(preview.entries, choice))
            throw new ContractError("unavailable");
        };
        let saved: ReturnType<CadencePreferences["readSettings"]>;
        if (action === "role") {
          const o = closed(payload, [
            "action",
            "epoch",
            "role",
            "expected",
            "choice",
          ]);
          if (decodeId(o.epoch) !== auth.epoch)
            throw new ContractError("stale");
          const role = oneOf(o.role, workflowRoles);
          const expected = nullable(o.expected, decodeModelSelector);
          const choice = nullable(o.choice, decodeModelSelector);
          if (choice) await verifySelector(choice);
          const seed = prefs.readSettings().hasUnifiedRoles
            ? undefined
            : readRoleSettings(input.serverConfig);
          auth.current(caller);
          assert();
          effect = true;
          saved = prefs.saveRole(role, expected, choice, seed);
        } else if (action === "preferences") {
          const o = closed(payload, [
            "action",
            "epoch",
            ...(Object.hasOwn(payload ?? {}, "defaultModel")
              ? ["defaultModel"]
              : []),
            ...(Object.hasOwn(payload ?? {}, "favoriteModels")
              ? ["favoriteModels"]
              : []),
          ]);
          if (decodeId(o.epoch) !== auth.epoch)
            throw new ContractError("stale");
          if (o.defaultModel === undefined && o.favoriteModels === undefined)
            throw new ContractError("invalid");
          const defaultModel =
            o.defaultModel === undefined
              ? undefined
              : nullable(o.defaultModel, decodeModelSelector);
          const favoriteModels =
            o.favoriteModels === undefined
              ? undefined
              : decodeFavoriteModels(o.favoriteModels);
          if (defaultModel) await verifySelector(defaultModel);
          if (favoriteModels?.some((key) => sanitizeText(key, secrets) !== key))
            throw new ContractError("forbidden");
          const seed = prefs.readSettings().hasUnifiedRoles
            ? undefined
            : readRoleSettings(input.serverConfig);
          auth.current(caller);
          assert();
          effect = true;
          saved = prefs.savePreferences(
            {
              ...(defaultModel !== undefined ? { defaultModel } : {}),
              ...(favoriteModels !== undefined ? { favoriteModels } : {}),
            },
            seed,
          );
        } else {
          throw new ContractError("invalid");
        }
        previewCache.clear();
        for (const choice of Object.values(saved.roles)) {
          if (choice && sanitizeData(choice, secrets) !== canonicalJson(choice))
            throw new ContractError("forbidden");
        }
        if (
          saved.model &&
          sanitizeData(saved.model, secrets) !== canonicalJson(saved.model)
        )
          throw new ContractError("forbidden");
        const cleanFavorites = saved.favoriteModels.filter(
          (key) => sanitizeText(key, secrets) === key,
        );
        reply(res, 200, {
          kind: "workbench-settings",
          epoch: auth.epoch,
          roles: saved.roles,
          defaultModel: saved.model,
          favoriteModels: cleanFavorites,
        });
        return;
      }
      if (raw === "/workbench/v1/activity" && req.method === "GET") {
        const value = await activity.read();
        auth.current(caller);
        assert();
        reply(res, 200, value);
        return;
      }
      if (raw === "/workbench/v1" && req.method === "GET") {
        reply(res, 200, {
          kind: "workbench",
          epoch: auth.epoch,
          csrf: auth.csrf,
          home: homedir(),
          projects: store.projects(),
          recoveries: new RecoveryLog(store.files).notices(),
          build,
        });
        return;
      }
      if (url.pathname.startsWith(USER_FILES_PREFIX)) {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        const onClose = () => {
          if (!res.writableEnded) abort.abort();
        };
        const idleTimer = setTimeout(() => {
          abort.abort();
          res.destroy();
        }, LIMITS.downloadIdleMs);
        const resetIdle = () => idleTimer.refresh();
        relays.add(cancel);
        res.once("close", onClose);
        try {
          await handleUserFilesHttp(req, res, url, {
            csrf: auth.csrf,
            assertCurrent: () => {
              auth.current(caller);
              assert();
            },
            resetIdle,
            signal: abort.signal,
            shutdownSignal: shutdown.signal,
            limiter: userFiles,
            policy: userFilesPolicy,
          });
        } finally {
          clearTimeout(idleTimer);
          relays.delete(cancel);
          res.off("close", onClose);
        }
        return;
      }
      if (
        url.pathname === "/workbench/v1/directories" &&
        req.method === "GET" &&
        [...url.searchParams.keys()].join() === "path"
      ) {
        reply(
          res,
          200,
          files.list(text(url.searchParams.get("path"), 4096, true), true),
        );
        return;
      }
      if (raw === "/workbench/v1/service" && req.method === "GET") {
        const service = await serviceEntry();
        auth.current(caller);
        assert();
        res.setHeader("X-Cadence-Web-Build", build.assets.buildId);
        reply(res, 200, service);
        return;
      }
      // Registry contact only on an explicit check, never in the background.
      if (raw === "/workbench/v1/service/release" && req.method === "GET") {
        const selected = await installation(packageSystem, commands);
        route = Promise.resolve(selected.route);
        const latest = await releaseForInstallation(selected, commands);
        if (!latest) throw new ContractError("unavailable");
        // Registry contact suspended the request; re-prove the session before
        // publishing the result.
        auth.current(caller);
        assert();
        reply(res, 200, { kind: "release", ...latest });
        return;
      }
      if (raw === "/workbench/v1/service" && req.method === "POST") {
        const value = await body(req);
        auth.current(caller);
        const job = await requestJob(value, () => auth.current(caller));
        reply(res, 200, { kind: "service-job", job });
        return;
      }
      if (raw === "/workbench/v1/select" && req.method === "POST") {
        const o = closed(await body(req), ["path", "epoch"]);
        const path = text(o.path, 4096, true),
          epoch = decodeId(o.epoch);
        auth.current(caller);
        effect = true;
        const selectedProject = select(path, epoch);
        gatewayStream.notifyDirty(["project"], selectedProject.id);
        reply(res, 200, { kind: "project", project: selectedProject });
        return;
      }
      const preparationPurpose =
        raw === "/workbench/v1/prepare-send" ? "send" : undefined;
      if (preparationPurpose && req.method === "POST") {
        const value = await body(req);
        const o = closed(value, [
          "commandId",
          "projectId",
          "epoch",
          ...(Object.hasOwn(value ?? {}, "location") ? ["location"] : []),
        ]);
        const id = decodeId(o.commandId),
          projectId = decodeHash(o.projectId),
          epoch = decodeId(o.epoch);
        const location =
          o.location === undefined
            ? undefined
            : decodeConversationLocation(o.location);
        auth.current(caller);
        const abort = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) abort.abort();
        };
        res.once("close", onClose);
        let project: GatewayProject;
        try {
          project = await prepareExecution(
            preparationPurpose,
            projectId,
            id,
            epoch,
            () => auth.current(caller),
            () => {
              effect = true;
            },
            abort.signal,
            location,
          );
        } finally {
          res.off("close", onClose);
        }
        auth.current(caller);
        reply(res, 200, { kind: "project", project });
        return;
      }
      const app = isAppRequest(url, true);
      const assetPath = app ? "/app" : raw;
      const asset = assets.get(assetPath);
      if (req.method !== "GET" || !asset) throw new ContractError("invalid");
      const kind: StaticAssetKind = app
        ? "app"
        : assetPath === "/assets/start.js"
          ? "start"
          : "versioned";
      writeStaticAsset(
        res,
        boundary,
        asset,
        kind,
        app ? build.assets.buildId : undefined,
      );
    } catch (error) {
      const code = error instanceof ContractError ? error.code : "unavailable";
      if (res.headersSent) res.destroy();
      else if (code === "unauthenticated" && boundary && url)
        unauthorized(res, boundary, url);
      else
        reply(
          res,
          code === "unauthenticated" ? 401 : code === "forbidden" ? 403 : 400,
          {
            kind: "error",
            error: publicError(code, effect ? "uncertain" : "none"),
          },
        );
    } finally {
      pending--;
    }
  }
  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      try {
        assert();
        const boundary = requestBoundary(req, input.policy, endpoint),
          raw = req.url ?? "";
        assertRequestTarget(raw);
        if (boundary.headers.has("x-cadence-local"))
          throw new ContractError("forbidden");
        const caller = auth.authenticate(boundary, randomUUID(), false, true);
        if (raw === GATEWAY_WS_PATH && req.method === "GET") {
          if (gatewayStream.isFull()) {
            socket.end(
              "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
            return;
          }
          auth.current(caller);
          assert();
          if (socket.destroyed || socket.writableEnded || !socket.readable) {
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, (client) => {
            if (socket.destroyed || socket.writableEnded || !socket.readable) {
              client.terminate();
              return;
            }
            gatewayStream.attach(client, caller);
          });
          return;
        }
        const t = target(raw);
        if (req.method !== "GET" || !t) throw new ContractError("invalid");
        const url = new URL(t.tail, endpoint),
          attachment = decodeId(url.searchParams.get("attachment"));
        if (
          attachments.get(attachment)?.project.id !== t.id ||
          t.tail !== `${WS_PATH}?attachment=${attachment}`
        )
          throw new ContractError("invalid");
        const attached = attachments.get(attachment);
        if (!attached || attached.rejected)
          throw new ContractError("unauthenticated");
        const { original, value: b } = await openBinding(t.id);
        if (
          bindings.get(t.id)?.result !== original ||
          attachments.get(attachment) !== attached ||
          attached.project.epoch !== b.project.epoch ||
          attached.cookie !== b.cookie
        )
          throw new ContractError("stale");
        auth.current(caller);
        assert();
        if (socket.destroyed || socket.writableEnded || !socket.readable) {
          // The client left while the binding was still being opened. A
          // TCP-FIN departure leaves the socket writeOnly (destroyed=false,
          // writableEnded=false, readable=false). Never dial the owner or
          // install a relay for a departed viewer.
          socket.destroy();
          return;
        }
        const upstream = new WebSocket(
          `${b.endpoint.replace("http:", "ws:")}${t.tail}`,
          {
            headers: {
              ...(b.cookie ? { Cookie: b.cookie } : {}),
              Origin: b.endpoint,
            },
            agent: false,
            maxPayload: LIMITS.controlBytes,
            handshakeTimeout: 5000,
            perMessageDeflate: false,
          },
        );
        const abort = () => {
          upstream.terminate();
          socket.destroy();
          relays.delete(abort);
        };
        relays.add(abort);
        socket.once("close", abort);
        upstream.once("unexpected-response", (_request, response) => {
          // Owner WS admission returns 401 only for failed authentication.
          if (response.statusCode === 401) rejectBinding(b, original);
          response.destroy();
          abort();
        });
        upstream.once("error", abort);
        upstream.once("close", abort);
        upstream.once("open", () => {
          try {
            auth.current(caller);
            assert();
          } catch {
            abort();
            return;
          }
          if (socket.destroyed || socket.writableEnded || !socket.readable) {
            abort();
            return;
          }
          wss.handleUpgrade(req, socket, head, (client) => {
            if (socket.destroyed || socket.writableEnded || !socket.readable) {
              abort();
              return;
            }
            const forward = (
              to: WebSocket,
              data: Buffer | Buffer[] | ArrayBuffer,
              binary: boolean,
            ) => {
              try {
                auth.current(caller);
                if (to.bufferedAmount > LIMITS.controlBytes) throw new Error();
                to.send(data, { binary });
              } catch {
                abort();
              }
            };
            client.on("message", (data, binary) =>
              forward(upstream, data, binary),
            );
            upstream.on("message", (data, binary) =>
              forward(client, data, binary),
            );
            client.on("error", abort);
            client.on("close", abort);
          });
        });
      } catch {
        socket.end(
          "HTTP/1.1 403 Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
      }
    })();
  });
  return {
    store,
    endpoint,
    epoch: acquired.registration.epoch,
    access: acquired.access,
    stop,
  };
}
