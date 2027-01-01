/** One real owner, original lifetimes, current workflows, retained readers and authenticated clients. */
import { spawn } from "node:child_process";
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentDefinitions } from "../agent-registry.ts";
import { preferencesStore } from "../cadence-preferences.ts";
import type { HistoryReadBudget } from "../history/files.ts";
import { HistoryLive } from "../history/live.ts";
import { HistoryNavigation } from "../history/navigation.ts";
import { HistoryProjection } from "../history/projection.ts";
import { HistoryReader } from "../history/reader.ts";
import { healHistory } from "../history/recovery.ts";
import { RetainedHistory } from "../history/retained.ts";
import { loadWebAssets } from "../service-assets.ts";
import {
  ContractError,
  type ControlContext,
  canonicalJson,
  decodeHash,
  decodeId,
  publicError,
} from "../service-contract.ts";
import {
  observeProcesses,
  setStandbyPool,
  WorkerStandbyPool,
} from "../subagent-process.ts";
import { legacyTaskStore, type TaskStore } from "../task-store.ts";
import type { TaskRecord } from "../task-types.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { ownerDefaultInCheckout, safeDirectory } from "../workspace.ts";
import {
  AccessMaterial,
  HttpAuthentication,
  type TokenSource,
} from "./auth.ts";
import { AuthNetwork } from "./auth-network.ts";
import { CheckoutGate } from "./checkout-gate.ts";
import { ACTIVITY_LIST } from "./contracts/activity.ts";
import {
  healConversationCommands,
  preflightConversationSettlement,
} from "./conversation-records.ts";
import {
  type OwnerLease,
  ServiceCoordination,
  waitForRegistry,
} from "./coordination.ts";
import { ServiceHttpServer } from "./http.ts";
import { processStart, stopProcessGroup } from "./liveness.ts";
import { OwnerModelChoice } from "./model-choice.ts";
import { PiSourceRefusal } from "./model-config.ts";
import { OwnerModelContext } from "./model-context.ts";
import { ServiceOwner } from "./owner.ts";
import { encoded, hash } from "./private-files.ts";
import { ProcessLedger } from "./process-ledger.ts";
import { RecoveryLog } from "./recovery-log.ts";
import {
  decodeHostInput,
  type HostInput,
  hostEnvironment,
  onlyRoleConfigChanged,
  preflightPi,
  readHostConfig,
  reselectable,
  StartupRefusal,
  type StartupStage,
  workflowConfigPath,
} from "./runtime.ts";
import { healProject, RegistryHealer } from "./self-heal.ts";
import { readServerConfig } from "./server-config.ts";
import { cadenceFilePolicy } from "./user-files-http.ts";
import { Workbench } from "./workbench.ts";

/** A restarted owner waits this long for the process it replaces to exit. */
const SUCCESSOR_WAIT_MS = 60_000;
/** Runtime faults restart the owner at most this many times in a row. */
const SELF_RESTARTS = 3;
/** Original work gets this long to settle before a faulted owner restarts. */
const FAULT_SETTLE_MS = 30_000;
async function predecessorExited(): Promise<void> {
  const pid = Number(process.env.CADENCE_SUCCESSOR_OF);
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  const deadline = Date.now() + SUCCESSOR_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
/** Release what a dead predecessor left, before this owner registers. */
async function healBeforeStart(c: ServiceCoordination): Promise<void> {
  await predecessorExited();
  const registry = new RegistryHealer(c);
  await waitForRegistry(c, async () => {
    const lock = await registry.heal();
    if (lock.status === "blocked" || lock.status === "live")
      throw new ContractError("registry-locked");
  });
  await registry.sweep();
  const own = await healProject(c, { responsive: async () => true });
  if (own.status === "blocked") throw new ContractError("quarantine");
}

function legacy(
  store: TaskStore,
  budget: HistoryReadBudget,
  reader: HistoryReader,
): TaskRecord[] {
  if (!safeDirectory(store.tasks)) return [];
  // Only committed Create rows are indexed under the workspace ID. Exclude their
  // v1 summaries from the separate legacy inventory, without a whole-history cache.
  const navigation = new HistoryNavigation(reader.files);
  const created = new Set<string>();
  const snapshot = navigation.latest(budget);
  for (const batch of navigation.reverseBatches(
    reader.files.format.workspaceId,
    snapshot,
    budget,
  ))
    for (const row of batch.rows) {
      const value = row.value;
      if (
        value.kind === "admission" &&
        value.intent.createdTaskId &&
        value.intent.identity.kind === "action" &&
        value.intent.identity.action.kind === "create"
      ) {
        created.add(value.intent.createdTaskId);
        if (created.size > 1000) throw new ContractError("capacity");
      }
    }
  const dir = opendirSync(store.tasks),
    records: TaskRecord[] = [];
  let entries = 0;
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (++entries > 1000) throw new ContractError("capacity");
      decodeId(entry.name);
      if (created.has(entry.name)) continue;
      const path = join(store.tasks, entry.name, "task.json");
      const size = lstatSync(path).size;
      if (size > 128 * 1024) throw new ContractError("corrupt-selected");
      budget.reserve(size);
      const record = store.load(entry.name);
      if (!record) throw new ContractError("corrupt-selected");
      records.push(record);
    }
  } finally {
    dir.closeSync();
  }
  return records;
}
declare const __CADENCE_SERVICE_CONTRACT__: string;
export interface ServiceHost {
  /** Checkout ownership is independent of legacy tasks and history. */
  gate: CheckoutGate;
  workbench: Workbench | null;
  coordination: ServiceCoordination;
  owner: ServiceOwner;
  history: RetainedHistory;
  reader: HistoryReader;
  projection: HistoryProjection;
  live: HistoryLive;
  models: OwnerModelContext;
  choice: OwnerModelChoice;
  access: AccessMaterial;
  http: ServiceHttpServer;
  endpoint: string;
  /** Launch-frozen ordinary environment, never model/access material. */
  checkEnvironment: Readonly<NodeJS.ProcessEnv>;
}
/** A pre-bind refusal names its fixed stage; nothing is registered yet. */
function refuseAt<T>(stage: StartupStage, step: () => T): T {
  try {
    return step();
  } catch (error) {
    // Never inspect OS exception properties or expose paths/configuration bytes.
    throw new StartupRefusal(
      error instanceof ContractError ? error.code : "unavailable",
      stage,
    );
  }
}
/** What only the real host process may do with its own lifetime. In-process
 * fixtures pass nothing, so a fault never ends a test runner. */
export interface HostLifetime {
  /** End this process; the next start heals what it leaves. */
  exit(code: number): void;
  /** Start a replacement owner that first waits for this process to exit. */
  successor(input: HostInput): void;
}
/** The production lifetime, used by service-host-entry.ts. */
export const processLifetime: HostLifetime = {
  exit(code) {
    process.exit(code);
  },
  successor(input) {
    // A systemd unit restarts its own owner after the failed exit.
    if (process.env.CADENCE_SUPERVISED === "systemd") return;
    const previous = Number(process.env.CADENCE_RESTARTS ?? "0");
    // Only consecutive fast faults count toward the restart bound.
    const restarts = process.uptime() > 600 ? 0 : previous;
    if (!Number.isSafeInteger(restarts) || restarts >= SELF_RESTARTS) return;
    const child = spawn(
      process.execPath,
      [
        ...process.execArgv,
        fileURLToPath(new URL("./service-host.mjs", import.meta.url)),
      ],
      {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
        env: {
          ...process.env,
          CADENCE_SUCCESSOR_OF: String(process.pid),
          CADENCE_RESTARTS: String(restarts + 1),
        },
      },
    );
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify(input)}\n`);
    child.unref();
  },
};
/** Explicit management only; imported code itself has no SDK/filesystem effects. */
export async function createServiceHost(
  value: HostInput,
  sourceBuild?: {
    contractHash: string;
    deferRuntime?: true;
    webDirectory?: string;
  },
  lifetime?: HostLifetime,
): Promise<ServiceHost> {
  const embedded =
    typeof __CADENCE_SERVICE_CONTRACT__ === "undefined"
      ? null
      : __CADENCE_SERVICE_CONTRACT__;
  if (embedded && sourceBuild) throw new ContractError("unsupported-context");
  const contractHash = decodeHash(embedded ?? sourceBuild?.contractHash);
  // Validate the full package-relative closure BEFORE bind, including the Agent
  // profiles the current workflows load (only deferred by source tests).
  const web = refuseAt("package", () => {
    if (!sourceBuild?.deferRuntime) loadAgentDefinitions();
    return loadWebAssets(sourceBuild?.webDirectory);
  });
  const build = {
    contractHash,
    assets: {
      sourceHash: web.manifest.sourceHash,
      contractHash: web.manifest.contractHash,
      buildId: web.manifest.buildId,
    },
  };
  const input = decodeHostInput(value);
  const launch = hostEnvironment(process.env);
  const network = new AuthNetwork(); // capture BEFORE SDK imports
  const c = new ServiceCoordination(input.workspace, input.stateHome);
  // The saved default cwd remains metadata for unscoped callers. Its removal
  // cannot strand other conversations in this checkout; no default is rebased.
  if (!ownerDefaultInCheckout(c.store.root, input.config.cwd))
    throw new ContractError("conflict");
  await healBeforeStart(c);
  const old = readHostConfig(c);
  // Existing selected setup is all-or-refuse, never filled in by restart; only
  // the server configuration may explicitly reselect a stopped one's port and
  // token source, under the owner reservation below.
  const reselect = !!old && encoded(old) !== encoded(input.config);
  if (old && reselect && !reselectable(old, input.config))
    throw new ContractError("conflict");
  // Read once, before binding: a later edit applies at the next start and can
  // never fence or quarantine this owner. It must name the selected port.
  const configured =
    input.config.tokenSource === "config" && input.config.tokenFile
      ? readServerConfig(input.config.tokenFile).config
      : undefined;
  if (configured && configured.port !== input.config.http.port)
    throw new ContractError("conflict");
  if (input.config.http.proxy && configured && configured.token === null)
    throw new ContractError("invalid");
  const source: TokenSource =
    input.environmentToken !== null
      ? { environment: input.environmentToken }
      : configured && input.config.tokenFile
        ? { serverConfig: input.config.tokenFile, token: configured.token }
        : input.config.tokenFile
          ? { tokenFile: input.config.tokenFile }
          : {};
  AccessMaterial.validateSource(source);
  const reselectAccess =
    old && reselect && !onlyRoleConfigChanged(old, input.config);
  if (old) {
    if (reselectAccess)
      AccessMaterial.validateReselection(c.files, c.directory, source);
    else new AccessMaterial(c.files, c.directory, source);
    // History damage is healed after the lease below, never refused here.
  }
  // Selected Pi sources are refused before bind too: a configuration refusal
  // never registers an owner that would quarantine. load() rereads them later.
  const home = launch.HOME ?? launch.USERPROFILE ?? input.config.agentDir;
  preflightPi(input.config.agentDir, c.store.root, launch);
  // Genuine unconfirmed conversation closures also refuse before bind so they
  // never register-and-quarantine a new owner in a loop.
  refuseAt("service", () => preflightConversationSettlement(c));
  const http = new ServiceHttpServer({
    policy: input.config.http,
    assets: web.assets,
  });
  const endpoint = await http.listen(); // bind before metadata, credential runtime, or auth
  let lease: OwnerLease | undefined;
  let owner: ServiceOwner | undefined;
  let standby: WorkerStandbyPool | undefined;
  let stage: StartupStage = "service";
  try {
    const resolved = {
      ...input.config,
      http: { ...input.config.http, port: Number(new URL(endpoint).port) },
    };
    const activeLease = await waitForRegistry(c, () =>
      c.acquire(
        {
          schema: "cadence-service-owner-config/1",
          endpoint,
          policyIdentity: hash(encoded(resolved)),
        },
        endpoint,
        () => {
          c.files.create(c.path("host-config.json"), encoded(resolved));
          AccessMaterial.initialize(c.files, c.directory, source);
        },
        reselect && old
          ? (previous) => {
              if (previous.identity !== hash(encoded(old)))
                throw new ContractError("conflict");
              if (reselectAccess)
                AccessMaterial.reselect(c.files, c.directory, source);
              c.files.replace(
                c.path("host-config.json"),
                previous,
                encoded(resolved),
              );
            }
          : undefined,
      ),
    );
    lease = activeLease;
    let retained: RetainedHistory | undefined, live: HistoryLive | undefined;
    let workbench: Workbench | null = null;
    // Evidence for a successor: the workers this epoch launches.
    // Persistent ledger write failures quarantine the owner so untracked
    // workers can never hide behind an absent ledger file.
    const ledger = new ProcessLedger(c.files).open(
      activeLease.registration.epoch,
      () => owner?.quarantine(),
    );
    observeProcesses({
      launched: (pid) => ledger.add(pid),
      closed: (pid) => ledger.remove(pid),
    });
    const useStandby =
      !sourceBuild?.deferRuntime &&
      process.env.CADENCE_STANDBY_WORKER !== "0" &&
      (lifetime === processLifetime ||
        process.env.CADENCE_STANDBY_WORKER === "1");
    standby = useStandby ? new WorkerStandbyPool() : undefined;
    if (standby) setStandbyPool(standby);
    const closeStandby = async () => {
      const pool = standby;
      if (!pool) return;
      setStandbyPool(undefined, pool);
      await pool.close();
    };
    let ready = false,
      ending = false;
    /** After a fault (or an uncertain Stop) let original work settle, stop
     * this epoch's leftover workers and end the process; the replacement's
     * startup heal proves this owner gone and continues its history. */
    const endAfterFault = (restart: boolean) => {
      if (ending || !lifetime) return;
      ending = true;
      void (async () => {
        await closeStandby().catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          owner?.idle(),
          new Promise((resolve) => {
            timer = setTimeout(resolve, FAULT_SETTLE_MS);
          }),
        ]);
        clearTimeout(timer);
        // Only a worker whose start identity still matches is ours to stop.
        for (const worker of ledger.workers)
          if (worker.started && processStart(worker.pid) === worker.started)
            await stopProcessGroup(worker.pid).catch(() => false);
        // An accepted explicit Stop is final even if a late fault arrives after
        // the owner has settled: no successor, and never exit 75, which a
        // systemd unit would treat as a restart.
        const restarting = restart && !explicitStopRequested;
        if (restarting) {
          ledger.requestRestart();
          lifetime.successor({ ...input, config: resolved });
        }
        lifetime.exit(restarting ? 75 : 1);
      })();
    };
    owner = new ServiceOwner(activeLease, {
      faulted: () => {
        if (ready && !stopRequested && !explicitStopRequested)
          endAfterFault(true);
      },
      quiesce: () => http.quiesce(),
      flush: async () => {
        if (!retained) throw new ContractError("unavailable");
        await workbench?.flushPreferences();
        return retained.flush();
      },
      closeListener: async () => {
        workbench?.closeReads();
        live?.close();
        // Both originals are started/handled independently. No lock release until
        // the owned dispatcher, standby worker AND listener actually close.
        const results = await Promise.allSettled([
          network.close(),
          http.close(),
          closeStandby(),
        ]);
        if (results.some((r) => r.status === "rejected"))
          throw new ContractError("quarantine");
      },
    });
    const heldOwner = owner;
    const recoveryLog = new RecoveryLog(c.files);
    const history = await healHistory(activeLease, recoveryLog);
    if (
      history.heal === "continued-history" ||
      history.heal === "archived-history"
    )
      recoveryLog.record({
        scope: "project",
        path: c.store.root,
        cause: "storage",
        actions: [history.heal],
        workers: 0,
        archive: history.archive,
      });
    healConversationCommands(activeLease, recoveryLog);
    retained = new RetainedHistory(activeLease, {
      onOriginal: (original, safety) =>
        heldOwner.trackHistory(original, safety),
      onFence: () => heldOwner.quarantine(),
    });
    const heldHistory = retained;
    const reader = HistoryReader.open(c);
    if (!reader) throw new ContractError("unavailable");
    const access = new AccessMaterial(c.files, c.directory, source, () =>
      activeLease.assert(),
    );
    const native = c.localAccess();
    const auth = new HttpAuthentication(
      access,
      native.epoch,
      reader.files.format.workspaceId,
      native.capability,
    );
    const models = new OwnerModelContext({
      owner,
      network,
      home,
      agentDir: input.config.agentDir,
      cwd: c.store.root,
      environment: launch,
    });
    const roleConfig = workflowConfigPath(input.config);
    const preferences = preferencesStore(input.config.agentDir, roleConfig);
    const choice = new OwnerModelChoice({
      owner,
      models,
      access,
      remember: (value) => preferences?.save(value),
      recall: () => preferences?.read() ?? null,
    });
    const { PI_OFFLINE: _offline, ...ordinary } = launch;
    const checkEnvironment = Object.freeze(ordinary);
    const gate = new CheckoutGate(owner);
    if (!sourceBuild?.deferRuntime)
      owner.registerRuntime(() => gate.closeAdmission(), {
        assertQuiescent: () => gate.assertQuiescent(),
      });
    // One complete, current literal source for every owner-facing projection.
    // Access material is deliberately excluded from the ordinary launch env.
    const ownerLiterals = (workspace = false) => [
      ...access.redactionLiterals(),
      native.capability,
      ...network.literals,
      ...models.viewRedactionLiterals(workspace ? "installed" : "text"),
    ];
    const warmStandby = (cwd?: string) => {
      if (
        !standby ||
        !ready ||
        heldOwner.state !== "idle" ||
        explicitStopRequested ||
        heldOwner.acceptedPending > 0
      )
        return;
      standby.warm(cwd ?? input.config.cwd);
    };
    workbench = !sourceBuild?.deferRuntime
      ? new Workbench({
          coordination: c,
          owner,
          models,
          choice,
          gate,
          cwd: input.config.cwd,
          agentDir: input.config.agentDir,
          projectsEnabled: !input.config.http.proxy,
          roleConfig,
          checkEnvironment,
          hostUrl: new URL(
            sourceBuild ? "../service-host.mjs" : "./service-host.mjs",
            import.meta.url,
          ),
          secrets: ownerLiterals,
          ...(standby
            ? {
                onTurnSettled: (cwd) => {
                  // Defer past live.original settlement so acceptedPending has
                  // dropped to 0 before warming the next standby worker.
                  setImmediate(() => warmStandby(cwd));
                },
              }
            : {}),
        })
      : null;
    const unavailable = (taskId: string | null): ControlContext => ({
      status: "unavailable",
      workspaceId: reader.files.format.workspaceId,
      taskId,
      error: publicError(
        owner?.state === "idle" ? "unavailable" : "quarantine",
      ),
    });
    const projection = new HistoryProjection(reader, {
      session: () => {
        activeLease.assert();
        return {
          protocol: 1,
          storeId: reader.storeId,
          epoch: native.epoch,
          accessGeneration: access.generation,
          authority: "local",
          csrf: null,
          capabilities: {
            // A conversation may need its first action to restore or choose
            // its own model. The unscoped model slot is not a prerequisite.
            actions: ready && heldOwner.state === "idle" && !!workbench,
            manualChecks: false,
            history: true,
          },
        };
      },
      workspace: () => {
        const before = ownerLiterals(true);
        const view = {
          rootLabel: diagnosticText(sanitizeText(c.store.root, before), 4096),
          models: models.observe(),
          context: unavailable(null),
        };
        if (canonicalJson(before) !== canonicalJson(ownerLiterals(true)))
          throw new ContractError("stale");
        return view;
      },
      context: (id) => unavailable(id),
      checks: () => ({ revision: 1, selections: [] }),
      legacyTasks: (budget) => {
        const before = ownerLiterals();
        // The retained projector uses only the legacy goal; never expose an old
        // human-readable summary as an unsanitized private-credential channel.
        const records = legacy(legacyTaskStore(c), budget, reader).map(
          (record) => ({
            ...record,
            goal: sanitizeText(record.goal, before),
          }),
        );
        if (canonicalJson(before) !== canonicalJson(ownerLiterals()))
          throw new ContractError("stale");
        return records;
      },
    });
    live = new HistoryLive(retained, projection);
    let stopRequested = false;
    // Monotonic: once an explicit Stop is accepted, a late fault may never
    // start a successor self-restart. stopRequested alone resets in the stop
    // continuation's finally, which is exactly when the late-fault race opens.
    let explicitStopRequested = false;
    http.configure({
      auth,
      build,
      userFilesPolicy: cadenceFilePolicy({
        stateHome: c.stateHome,
        agentDir: input.config.agentDir,
        tokenFile: input.config.tokenFile ?? undefined,
        serverConfig: workflowConfigPath(input.config),
      }),
      adapters: {
        workbench: workbench ?? undefined,
        workbenchStream: workbench?.stream,
        attachments: workbench
          ? {
              detach: (id) => workbench.detach(id),
              revokeGrants: () => workbench.revokeGrants(),
            }
          : undefined,
        models: choice,
        modelChoice: workbench ? choice : undefined,
        current: {
          current: () => {
            throw new ContractError("unsupported-context");
          },
          currentChanges: () => {
            throw new ContractError("unsupported-context");
          },
          activeRuns: () => ({
            storeId: reader.storeId,
            workspaceId: reader.files.format.workspaceId,
            epoch: native.epoch,
            status: "complete",
            runs: [], // Retired task roster only; workflows have their own typed read.
          }),
        },
        projection,
        live,
        receipts: async (id) => {
          const found = await heldHistory.lookup(id);
          return found.status === "found"
            ? { status: "found" as const, receipt: found.record.receipt }
            : found.status === "absent"
              ? found
              : {
                  status: "inconclusive" as const,
                  error: publicError("receipt-inconclusive", "uncertain"),
                };
        },
      },
      management: {
        invoke: (operation) => {
          activeLease.assert();
          if (operation === "activity") {
            if (!workbench || !ready) throw new ContractError("unavailable");
            const activities = workbench.activity();
            return {
              kind: "owner-activity",
              complete:
                heldOwner.state === "idle" &&
                heldOwner.acceptedPending === activities.length &&
                activities.length <= ACTIVITY_LIST,
              readerScope: workbench.activityReaderScope(),
              epoch: native.epoch,
              build,
              activities: activities.slice(0, ACTIVITY_LIST),
            };
          }
          if (operation === "status")
            return {
              status:
                explicitStopRequested && heldOwner.state === "idle"
                  ? "stopping"
                  : heldOwner.state === "idle"
                    ? ready
                      ? "alive"
                      : "unavailable"
                    : heldOwner.state,
              epoch: native.epoch,
              // Accepted work its Stop would end; the WebUI names it before a restart.
              work: heldOwner.acceptedPending,
              actions:
                heldOwner.state === "idle" &&
                !!workbench &&
                ready &&
                !!choice.snapshot().selected,
              recording: heldHistory.quarantined ? "quarantined" : "available",
              pendingWrites: heldHistory.pendingWrites,
              pendingPreparations: models.pending,
              proxyAuth: network.mode,
              recovery: "automatic",
            };
          if (operation === "stop") {
            if (!stopRequested) {
              stopRequested = true;
              explicitStopRequested = true;
              setImmediate(() => {
                void heldOwner
                  .stop()
                  .then(() => heldOwner.settled())
                  .then(() => {
                    if (heldOwner.state === "stopped") {
                      observeProcesses(undefined);
                      ledger.close();
                    } else endAfterFault(false);
                  })
                  .finally(() => {
                    stopRequested = false;
                  });
              });
            }
            return { status: "accepted", epoch: native.epoch };
          }
          if (heldOwner.state !== "idle") throw new ContractError("quarantine");
          if (operation === "token-link")
            return {
              link: access.tokenLink(resolved.http.proxy?.origin ?? endpoint),
            };
          access.rotate();
          return { status: "rotated", generation: access.generation };
        },
      },
    });
    if (ledger.uncertain) {
      owner.quarantine();
      throw new ContractError("quarantine");
    }
    if (retained.quarantined) {
      owner.quarantine();
      throw new ContractError("quarantine");
    }
    stage = "pi-runtime";
    const loading = models.load();
    owner.trackAuth(loading); // original construction promise, no caller reporting race
    await loading;
    stage = "service";
    activeLease.assert();
    if (owner.state !== "idle") throw new ContractError("quarantine");
    ready = true;
    http.admit();
    if (standby) setImmediate(() => warmStandby());
    return {
      gate,
      workbench,
      coordination: c,
      owner,
      history: retained,
      reader,
      projection,
      live,
      models,
      choice,
      access,
      http,
      endpoint,
      checkEnvironment,
    };
  } catch (error) {
    if (standby) {
      setStandbyPool(undefined, standby);
      await standby.close().catch(() => {});
    }
    if (owner) {
      owner.quarantine();
      // A registered owner that failed to start leaves nothing it cannot
      // explain: end the process so the next start heals its registration.
      if (lifetime) setTimeout(() => lifetime.exit(1), 500);
      // Construction has settled; independently close any allocated route even
      // if installation failed. Keep its original promise and all owner fences.
      const closing = network.close();
      void closing.catch(() => {});
      try {
        owner.trackAuth(closing);
      } catch {
        /* late tracking retains the original */
      }
      // Release the bound listener, as in the non-owner branch, so a
      // retry in this process can rebind the fixed port.
      await http.close().catch(() => {});
    } else {
      if (lease) {
        try {
          lease.phase("quarantined");
        } catch {
          /* already fenced on disk */
        }
        if (lifetime) setTimeout(() => lifetime.exit(1), 500);
      }
      await http.close();
    }
    throw new StartupRefusal(
      error instanceof ContractError ? error.code : "unavailable",
      stage,
      !!(owner || lease),
      error instanceof PiSourceRefusal ? error.problem : undefined,
    );
  }
}
