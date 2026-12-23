/** Comprehensive lifecycle & recovery regression tests covering all 7 P0
 * issues, 6 technical refinements, 4 aligned product decisions, and 20
 * required real-chain/concurrency/crash scenarios.
 *
 * Uses strictly isolated temporary directories and test-owned loopback servers
 * / child processes; never touches real Cadence services or user state. */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AutostartSystem,
  configureAutostart,
  removeAutostart,
  stopAutostart,
  unitPath,
} from "../src/service/autostart.ts";
import { managementMain } from "../src/service/cli.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { GatewayStore } from "../src/service/gateway-store.ts";
import { configureLaunchAgent, plistPath } from "../src/service/launchd.ts";
import {
  bootId,
  machineId,
  type ProcessMark,
  processStart,
  selfMark,
  stopProcessGroup,
} from "../src/service/liveness.ts";
import { configureLoginRun, launcherPath } from "../src/service/login-run.ts";
import { upgradeService } from "../src/service/maintenance.ts";
import {
  createOwnerControl,
  prepareWorkbenchForStart,
  runLiveGatewayProjectStops,
  settleStoppedWorkbench,
  settleWorkbench,
  stopAssociatedProject,
  stopFromTerminal,
  stopProjectFromTerminal,
} from "../src/service/owner-control.ts";
import {
  prepareOwner,
  terminalConfirmation,
} from "../src/service/owner-recovery.ts";
import {
  type ControlTarget,
  serviceStatus,
  stopService,
} from "../src/service/owner-transport.ts";
import { encoded, hash } from "../src/service/private-files.ts";
import { LiveLedger, ProcessLedger } from "../src/service/process-ledger.ts";
import {
  grantFromBlocked,
  grantMap,
  healProject,
  healProjectAt,
  healWorkbench,
  inspectProjectAt,
  inspectProjectEpoch,
  inspectWorkbench,
  RegistryHealer,
} from "../src/service/self-heal.ts";
import {
  ensureServerConfig,
  serverConfigPath,
} from "../src/service/server-config.ts";
import {
  projectStatusReport,
  statusDetails,
  statusReport,
} from "../src/service/status-details.ts";
import {
  archiveSettlementHistory,
  createInitialStopSettlement,
  inspectOrphanSettlementFiles,
  readStopSettlementFile,
  STOP_SETTLEMENT_BYTES,
  type StopSettlementRecord,
  stopSettlementRelativePath,
} from "../src/service/stop-settlement.ts";
import {
  configureSystemService,
  stopSystemService,
} from "../src/service/system-service.ts";
import { publicError } from "../src/service-contract.ts";

const tempDirs: string[] = [];
const ownedChildren: ChildProcess[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  for (const child of ownedChildren.splice(0)) {
    try {
      if (child.pid && child.exitCode === null)
        process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        if (child.pid && child.exitCode === null) child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
    }
  }
  for (const srv of openServers.splice(0)) {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function spawnOwnedSleeper(): {
  pid: number;
  started: string;
  child: ChildProcess;
} {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 60000);"],
    {
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
  ownedChildren.push(child);
  if (!child.pid) throw new Error("failed to spawn sleeper");
  const started = processStart(child.pid);
  if (!started) throw new Error("could not observe sleeper start time");
  return { pid: child.pid, started, child };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(err instanceof Error && "code" in err && err.code === "ESRCH");
  }
}

function makeGatewayInput(
  serverConfig: string,
  stateHome: string,
  agentDir: string,
  port: number,
) {
  return {
    kind: "workbench" as const,
    serverConfig,
    stateHome,
    agentDir,
    policy: {
      schema: "cadence-service-http/1" as const,
      host: "127.0.0.1" as const,
      port,
      proxy: null,
    },
  };
}

/** Write a consistent foreign-host project owner state across all 4 files
 * (owner.lock, registration.json, checkout.lock, roots.json). */
async function writeConsistentForeignProject(
  projectDir: string,
  stateHome: string,
  host: string,
  pid = 44321,
) {
  mkdirSync(projectDir, { recursive: true });
  const c = new ServiceCoordination(projectDir, stateHome);
  const lease = c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: `http://127.0.0.1:${await unusedPort()}`,
    policyIdentity: hash(`foreign-${projectDir}-${host}`),
  });
  const epoch = lease.registration.epoch;
  writeFileSync(
    c.path("owner.lock"),
    encoded({
      schema: "cadence-service-owner-lock/1",
      epoch,
      token: lease.registration.ownerToken,
      pid,
      host,
      machine: null,
      boot: null,
      started: null,
    }),
    { mode: 0o600 },
  );
  const { machine: _drop, ...regBase } = lease.registration;
  writeFileSync(
    c.path("registration.json"),
    encoded({ ...regBase, pid, host, machine: null, phase: "idle" }),
    { mode: 0o600 },
  );
  writeFileSync(
    c.store.lockPath,
    JSON.stringify({
      schema: "cadence-assistant-lock/1",
      token: lease.checkout.token,
      runId: lease.checkout.runId,
      pid,
      host,
      machine: null,
      root: c.store.root,
      boot: null,
      started: null,
    }),
    { mode: 0o600 },
  );
  const rv = c.registryView();
  if (rv) {
    writeFileSync(
      join(c.registryDirectory, "roots.json"),
      encoded({
        ...rv.value,
        entries: rv.value.entries.map((row) =>
          row.root === c.store.root
            ? { ...row, pid, host, machine: null }
            : row,
        ),
      }),
      { mode: 0o600 },
    );
  }
  return { c, root: c.store.root, epoch, lease };
}

/** Write a synthetic shared delivery resource + owner index for an arbitrary epoch. */
function writeDeliveryResourceLock(
  c: ServiceCoordination,
  opts: {
    root: string;
    epoch: string;
    resource: string;
    holder: ProcessMark;
  },
) {
  const row = {
    schema: "cadence-delivery-resource/1" as const,
    kind: "mutation" as const,
    resource: opts.resource,
    root: opts.root,
    epoch: opts.epoch,
    run: randomUUID(),
    token: randomUUID(),
    identity: null,
    holder: opts.holder,
  };
  const base = join(c.files.namespace, "delivery-resources-v1");
  const idxPath = join(
    base,
    "owners",
    hash(opts.root),
    opts.epoch,
    `mutation-${hash(opts.resource)}.json`,
  );
  const sharedPath = join(base, "mutation", `${hash(opts.resource)}.json`);
  mkdirSync(dirname(idxPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(sharedPath), { recursive: true, mode: 0o700 });
  writeFileSync(idxPath, encoded(row), { mode: 0o600 });
  writeFileSync(sharedPath, encoded(row), { mode: 0o600 });
  return { idxPath, sharedPath, row };
}

type FakeOwnerMode =
  | "accept-stop"
  | "refuse-protocol"
  | "drop-after-release"
  | "drop-stay-alive"
  | "accept-never-close"
  | "bare-503";

async function startCustomProjectOwner(
  projectDir: string,
  stateHome: string,
  initialMode: FakeOwnerMode,
) {
  mkdirSync(projectDir, { recursive: true });
  let mode = initialMode;
  let stopCalls = 0;
  let c!: ServiceCoordination;
  let lease!: ReturnType<ServiceCoordination["acquire"]>;
  let closed = false;
  const server = createHttpServer(
    (req: IncomingMessage, res: ServerResponse) => {
      let cap: string;
      try {
        cap = c.localAccess().capability;
      } catch {
        res.statusCode = 503;
        res.end();
        return;
      }
      if (req.headers["x-cadence-local"] !== cap) {
        res.statusCode = 401;
        res.end();
        return;
      }
      const epoch = lease.registration.epoch;
      if (req.url === "/local/v1/admin/status" && req.method === "GET") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            kind: "ok",
            value: { status: "alive", epoch, actions: true },
          }),
        );
        return;
      }
      if (req.url === "/local/v1/admin/stop" && req.method === "POST") {
        stopCalls++;
        if (mode === "accept-stop") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "accepted", epoch },
            }),
          );
          setImmediate(() => {
            try {
              lease.release();
            } catch {
              /* already released */
            }
          });
          return;
        }
        if (mode === "refuse-protocol") {
          res.statusCode = 409;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              kind: "error",
              error: publicError("unavailable", "none"),
            }),
          );
          return;
        }
        if (mode === "drop-after-release") {
          try {
            lease.release();
          } catch {
            /* already released */
          }
          req.socket.destroy();
          return;
        }
        if (mode === "drop-stay-alive") {
          req.socket.destroy();
          return;
        }
        if (mode === "accept-never-close") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "accepted", epoch },
            }),
          );
          return;
        }
        if (mode === "bare-503") {
          res.statusCode = 503;
          res.end("Service Unavailable");
          return;
        }
      }
      res.statusCode = 404;
      res.end();
    },
  );
  openServers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  c = new ServiceCoordination(projectDir, stateHome);
  lease = c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: `http://127.0.0.1:${port}`,
    policyIdentity: hash(`custom-${projectDir}-${port}`),
  });
  return {
    c,
    root: c.store.root,
    epoch: lease.registration.epoch,
    lease,
    port,
    stopCalls: () => stopCalls,
    setMode: (next: FakeOwnerMode) => {
      mode = next;
    },
    releaseOnly: () => {
      try {
        lease.release();
      } catch {
        /* already released */
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        lease.release();
      } catch {
        /* already released */
      }
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function makeFakeAutostart(
  home: string,
  stateHome: string,
  opts: {
    platform: NodeJS.Platform;
    scope?: "user" | "system";
    activeText?: "active" | "inactive" | "failed";
    ask?: (q: string) => Promise<boolean>;
  },
): {
  s: AutostartSystem;
  calls: string[];
  unitDir: string;
  setActive: (v: "active" | "inactive" | "failed") => void;
} {
  const root = join(
    home,
    "prefix",
    "lib",
    "node_modules",
    "@abelxiaoxing",
    "cadence",
  );
  const agent = join(home, ".pi", "agent");
  const unitDir = join(home, "etc-systemd");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(agent, "auth.json"), "{}");
  for (const pkg of ["pi-coding-agent", "pi-ai"]) {
    const dir = join(root, "node_modules", "@earendil-works", pkg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
  }
  let activeText = opts.activeText ?? "inactive";
  const calls: string[] = [];
  const env: NodeJS.ProcessEnv =
    opts.platform === "win32"
      ? {
          LOCALAPPDATA: stateHome,
          PI_CODING_AGENT_DIR: agent,
          PATH: "/usr/bin",
        }
      : {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          XDG_DATA_HOME: join(home, ".local", "share"),
          XDG_CONFIG_HOME: join(home, ".config"),
          PI_CODING_AGENT_DIR: agent,
          PATH: "/usr/bin",
        };
  const control = createOwnerControl(stateHome, {
    ask: opts.ask,
    responsive: async () => false,
  });
  const s: AutostartSystem = {
    platform: opts.platform,
    scope: opts.scope ?? "user",
    unit: "cadence.service",
    ...(opts.scope === "system"
      ? { uid: 0, unitDirectory: unitDir }
      : { uid: 1000 }),
    home,
    node: process.execPath,
    root,
    env,
    cgroup: () => undefined,
    linger: () => true,
    enableLinger: () => true,
    systemctl(args) {
      calls.push(`systemctl ${args.join(" ")}`);
      if (args[0] === "show-environment")
        return { status: 0, stdout: "", stderr: "" };
      if (args[0] === "is-active") {
        return {
          status: activeText === "active" ? 0 : 3,
          stdout: `${activeText}\n`,
          stderr: "",
        };
      }
      if (args[0] === "is-enabled")
        return { status: 0, stdout: "enabled\n", stderr: "" };
      if (args[0] === "enable" || args[0] === "restart") {
        activeText = "active";
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "stop" || args[0] === "disable") {
        activeText = "inactive";
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    launchctl(args) {
      calls.push(`launchctl ${args.join(" ")}`);
      if (args[0] === "print") return { status: 113, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    reg(args) {
      calls.push(`reg ${args.join(" ")}`);
      if (args[0] === "query") return { status: 1, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    launch(path) {
      calls.push(`launch ${path}`);
      return true;
    },
    ...control,
  };
  return {
    s,
    calls,
    unitDir,
    setActive: (v) => {
      activeText = v;
    },
  };
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length + 1);
      if (entry.isDirectory()) {
        out[`dir:${rel}`] = "dir";
        walk(full);
      } else {
        const st = statSync(full);
        out[rel] = `${st.size}:${hash(readFileSync(full).toString("base64"))}`;
      }
    }
  };
  walk(root);
  return out;
}

describe("Lifecycle and recovery hardening (7 P0s + 6 refinements + 20 scenarios)", () => {
  it("1. Cross-process same-snapshot settlement contention serializes via control.lock without lost updates", async () => {
    const dir = makeTemp("hardening-cas-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const serverConfig = join(dir, "workbench.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const store = new GatewayStore(serverConfig, stateHome);
    const { registration } = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      makeGatewayInput(serverConfig, stateHome, agentDir, port),
    );
    const projA = join(dir, "proj-a");
    const projB = join(dir, "proj-b");
    mkdirSync(projA);
    mkdirSync(projB);
    const epochA = randomUUID();
    const epochB = randomUUID();
    store.release();
    const before = store.readWithSnapshot();
    if (!before) throw new Error("missing gateway snapshot");
    const initial = createInitialStopSettlement(registration.epoch, [
      { id: hash(projA), path: projA, epoch: epochA, ownerMark: null },
      { id: hash(projB), path: projB, epoch: epochB, ownerMark: null },
    ]);
    const attached = store.attachStoppedSettlement(
      registration.epoch,
      before.snapshot,
      initial,
    );
    if (!attached) throw new Error("failed to attach settlement");

    // Spawn two real independent OS child processes that BOTH receive the exact
    // same initial gateway/settlement snapshot at revision 0 and race to advance
    // index 0 vs index 1. Exactly one must win revision 0 -> 1, the loser must
    // return null (never clobbering the winner!).
    const workerScript = join(dir, "cas-worker.mjs");
    writeFileSync(
      workerScript,
      `
import { GatewayStore, waitForControlLock } from ${JSON.stringify(join(process.cwd(), "src/service/gateway-store.ts"))};
const cfg = JSON.parse(process.argv[2]);
const store = new GatewayStore(cfg.serverConfig, cfg.stateHome);
const res = await waitForControlLock(store, () =>
  store.advanceStoppedSettlementTarget(
    cfg.epoch,
    cfg.gwSnap,
    cfg.setSnap,
    0,
    cfg.index,
    (t) => ({ ...t, request: "not-sent", settlement: "settled", settlementVia: "already-stopped", block: null }),
  ),
);
process.stdout.write(JSON.stringify({ won: res !== null, revision: res?.record.revision ?? null }));
`,
    );
    const runChild = (index: number) =>
      new Promise<{ won: boolean; revision: number | null }>(
        (resolve, reject) => {
          const child = spawn(
            "bun",
            [
              workerScript,
              JSON.stringify({
                serverConfig,
                stateHome,
                epoch: registration.epoch,
                gwSnap: attached.gatewaySnapshot,
                setSnap: attached.settlementSnapshot,
                index,
              }),
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "",
            err = "";
          child.stdout.on("data", (d) => (out += String(d)));
          child.stderr.on("data", (d) => (err += String(d)));
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) reject(new Error(`worker exit ${code}: ${err}`));
            else resolve(JSON.parse(out));
          });
        },
      );

    const [r0, r1] = await Promise.all([runChild(0), runChild(1)]);
    expect([r0.won, r1.won].filter(Boolean)).toHaveLength(1);
    const winnerIndex = r0.won ? 0 : 1;
    const loserIndex = r0.won ? 1 : 0;

    // Verify revision 1 retained the winner's update and left the loser pending.
    const afterOne = store.readWithSnapshot();
    if (!afterOne?.value.stopSettlement) throw new Error("missing settlement");
    const readOne = readStopSettlementFile(
      store.files,
      store.directory,
      registration.epoch,
      afterOne.value.stopSettlement,
    );
    expect(readOne.kind).toBe("ok");
    if (readOne.kind !== "ok") return;
    expect(readOne.record.revision).toBe(1);
    expect(readOne.record.targets[winnerIndex].settlement).toBe("settled");
    expect(readOne.record.targets[loserIndex].settlement).toBe("pending");

    // Loser retries with fresh snapshot -> revision 2 has BOTH targets settled!
    const retry = store.advanceStoppedSettlementTarget(
      registration.epoch,
      afterOne.snapshot,
      readOne.snapshot,
      1,
      loserIndex,
      (t) => ({
        ...t,
        request: "not-sent",
        settlement: "settled",
        settlementVia: "already-stopped",
        block: null,
      }),
    );
    expect(retry?.record.revision).toBe(2);
    expect(retry?.record.targets.every((t) => t.settlement === "settled")).toBe(
      true,
    );

    // Dead control.lock left behind by a crashed process is self-healed on next write.
    writeFileSync(
      store.controlLockPath,
      encoded({
        schema: "cadence-workbench-control-lock/1",
        token: randomUUID(),
        pid: 2147483646,
        host: hostname(),
        machine: machineId(),
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    const cleared = store.clearStoppedSettlement(
      registration.epoch,
      retry!.gatewaySnapshot,
      retry!.settlementSnapshot,
      2,
    );
    expect(cleared).not.toBeNull();
    expect(existsSync(store.controlLockPath)).toBe(false);
  });

  it("2. Concurrent settlement update/clear vs GatewayStore.acquire contention", async () => {
    const dir = makeTemp("hardening-acquire-race-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const serverConfig = join(dir, "workbench.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const input = makeGatewayInput(serverConfig, stateHome, agentDir, port);
    const store = new GatewayStore(serverConfig, stateHome);
    const reg1 = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok1",
      input,
    ).registration;
    store.release();

    const projA = join(dir, "proj-a");
    mkdirSync(projA);
    const gwSnap = store.readWithSnapshot()!;
    const attached = store.attachStoppedSettlement(
      reg1.epoch,
      gwSnap.snapshot,
      createInitialStopSettlement(reg1.epoch, [
        { id: hash(projA), path: projA, epoch: randomUUID(), ownerMark: null },
      ]),
    )!;

    // While unsettled, acquire MUST throw quarantine.
    const nextStore = new GatewayStore(serverConfig, stateHome);
    expect(() =>
      nextStore.acquire(`http://127.0.0.1:${port}`, "tok2", input),
    ).toThrow(/quarantine/);

    // Advance target via monotonic dispatched -> accepted/settled; still pointer present -> acquire STILL throws quarantine.
    const disp = store.advanceStoppedSettlementTarget(
      reg1.epoch,
      attached.gatewaySnapshot,
      attached.settlementSnapshot,
      0,
      0,
      (t) => ({
        ...t,
        request: "dispatched",
        settlement: "blocked",
        settlementVia: null,
        block: { target: "project", reason: "stop-unconfirmed", pid: null },
      }),
    )!;
    const adv = store.advanceStoppedSettlementTarget(
      reg1.epoch,
      disp.gatewaySnapshot,
      disp.settlementSnapshot,
      1,
      0,
      (t) => ({
        ...t,
        request: "accepted",
        settlement: "settled",
        settlementVia: "confirmed-stop",
        block: null,
      }),
    )!;
    expect(() =>
      nextStore.acquire(`http://127.0.0.1:${port}`, "tok2", input),
    ).toThrow(/quarantine/);

    // Clear settlement -> acquire now succeeds and creates epoch 2.
    expect(
      store.clearStoppedSettlement(
        reg1.epoch,
        adv.gatewaySnapshot,
        adv.settlementSnapshot,
        2,
      ),
    ).not.toBeNull();
    const reg2 = nextStore.acquire(
      `http://127.0.0.1:${port}`,
      "tok2",
      input,
    ).registration;
    expect(reg2.epoch).not.toBe(reg1.epoch);

    // Late stale-snapshot settlement update or clear MUST fail and leave epoch 2 alive!
    expect(
      store.advanceStoppedSettlementTarget(
        reg1.epoch,
        attached.gatewaySnapshot,
        attached.settlementSnapshot,
        0,
        0,
        (t) => t,
      ),
    ).toBeNull();
    expect(
      store.clearStoppedSettlement(
        reg1.epoch,
        adv.gatewaySnapshot,
        adv.settlementSnapshot,
        1,
      ),
    ).toBeNull();
    expect(nextStore.inspect()).toEqual({ status: "alive", epoch: reg2.epoch });
    nextStore.release();
  });

  it("3. P0-2 Scenarios A/B/C + crashed workbench: mutation during confirmation aborts BEFORE reclaiming project locks", async () => {
    const dir = makeTemp("hardening-p0-2-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    const setupScenario = async (name: string) => {
      const serverConfig = join(dir, `${name}.env`);
      const port = await unusedPort();
      const input = makeGatewayInput(serverConfig, stateHome, agentDir, port);
      const store = new GatewayStore(serverConfig, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        input,
      ).registration;
      const foreign = await writeConsistentForeignProject(
        join(dir, `${name}-proj`),
        stateHome,
        "other-machine",
      );
      store.saveProject({
        id: hash(foreign.root),
        path: foreign.root,
        cwd: foreign.root,
        epoch: foreign.epoch,
      });
      return { serverConfig, port, input, store, reg, foreign };
    };

    // Scenario A: projects/<id>.json epoch mutated during ask()
    {
      const { store, reg, foreign } = await setupScenario("scen-a");
      store.release();
      const snap = store.readWithSnapshot()!;
      const initial = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(foreign.root),
          path: foreign.root,
          epoch: foreign.epoch,
          ownerMark: null,
        },
      ]);
      store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...initial,
        targets: initial.targets.map((t) => ({
          ...t,
          settlement: "blocked" as const,
          block: {
            target: "project" as const,
            reason: "foreign-host" as const,
            pid: 44321,
            host: "other-machine",
          },
        })),
      });
      const ask = vi.fn(async () => {
        // External mutation changes projects/<id>.json epoch while waiting for confirmation
        writeFileSync(
          store.path(`projects/${hash(foreign.root)}.json`),
          encoded({
            id: hash(foreign.root),
            path: foreign.root,
            cwd: foreign.root,
            epoch: randomUUID(),
          }),
          { mode: 0o600 },
        );
        return true;
      });
      const res = await settleStoppedWorkbench(
        store,
        reg.epoch,
        async () => false,
        ask,
        { mode: "subsequent-explicit" },
      );
      expect(res).toBe("unconfirmed");
      expect(ask).toHaveBeenCalledTimes(1);
      // Original project lock MUST still be intact (ZERO irreversible mutation!).
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
    }

    // Scenario B: new Gateway epoch starts during ask()
    {
      const { serverConfig, port, input, store, reg, foreign } =
        await setupScenario("scen-b");
      store.release();
      const snap = store.readWithSnapshot()!;
      const initial = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(foreign.root),
          path: foreign.root,
          epoch: foreign.epoch,
          ownerMark: null,
        },
      ]);
      const attached = store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...initial,
        targets: initial.targets.map((t) => ({
          ...t,
          settlement: "blocked" as const,
          block: {
            target: "project" as const,
            reason: "foreign-host" as const,
            pid: 44321,
            host: "other-machine",
          },
        })),
      })!;
      let nextStore: GatewayStore | undefined;
      let nextEpoch: string | undefined;
      const ask = vi.fn(async () => {
        // Simulate another process finishing settlement and starting new live Gateway
        const cur = store.readWithSnapshot()!;
        const { stopFailure: _f, stopSettlement: _s, ...clean } = cur.value;
        writeFileSync(store.path("gateway.json"), encoded(clean), {
          mode: 0o600,
        });
        rmSync(store.path(attached.ref.file), { force: true });
        nextStore = new GatewayStore(serverConfig, stateHome);
        nextEpoch = nextStore.acquire(
          `http://127.0.0.1:${port}`,
          "tok-new",
          input,
        ).registration.epoch;
        return true;
      });
      const res = await settleStoppedWorkbench(
        store,
        reg.epoch,
        async () => false,
        ask,
        { mode: "subsequent-explicit" },
      );
      expect(res).toBe("unconfirmed");
      expect(nextStore?.inspect()).toEqual({
        status: "alive",
        epoch: nextEpoch,
      });
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
      nextStore?.release();
    }

    // Scenario C: same Gateway epoch's settlement/stopFailure updated by another operation during ask()
    {
      const { store, reg, foreign } = await setupScenario("scen-c");
      store.release();
      const snap = store.readWithSnapshot()!;
      const otherProj = join(dir, "scen-c-zother");
      mkdirSync(otherProj);
      const initial = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(foreign.root),
          path: foreign.root,
          epoch: foreign.epoch,
          ownerMark: null,
        },
        {
          id: hash(otherProj),
          path: otherProj,
          epoch: randomUUID(),
          ownerMark: null,
        },
      ]);
      const foreignIdx = initial.targets.findIndex(
        (t) => t.path === foreign.root,
      );
      const otherIdx = initial.targets.findIndex((t) => t.path === otherProj);
      const attached = store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...initial,
        targets: initial.targets.map((t, idx) =>
          idx === foreignIdx
            ? {
                ...t,
                settlement: "blocked" as const,
                block: {
                  target: "project" as const,
                  reason: "foreign-host" as const,
                  pid: 44321,
                  host: "other-machine",
                },
              }
            : t,
        ),
      })!;
      const ask = vi.fn(async () => {
        // Concurrent operation advances otherIdx to a newer failure inside the SAME epoch
        const step1 = store.advanceStoppedSettlementTarget(
          reg.epoch,
          attached.gatewaySnapshot,
          attached.settlementSnapshot,
          0,
          otherIdx,
          (t) => ({
            ...t,
            request: "dispatched",
            settlement: "blocked",
            settlementVia: null,
            block: { target: "project", reason: "stop-unconfirmed", pid: null },
          }),
        )!;
        store.advanceStoppedSettlementTarget(
          reg.epoch,
          step1.gatewaySnapshot,
          step1.settlementSnapshot,
          1,
          otherIdx,
          (t) => ({
            ...t,
            request: "unknown",
            settlement: "blocked",
            settlementVia: null,
            block: { target: "project", reason: "stop-unconfirmed", pid: null },
          }),
        );
        return true;
      });
      const res = await settleStoppedWorkbench(
        store,
        reg.epoch,
        async () => false,
        ask,
        { mode: "subsequent-explicit" },
      );
      expect(res).toBe("unconfirmed");
      // Original lock untouched AND concurrent operation's revision 2 update preserved!
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
      const after = store.readWithSnapshot()!;
      const read = readStopSettlementFile(
        store.files,
        store.directory,
        reg.epoch,
        after.value.stopSettlement,
      );
      expect(read.kind).toBe("ok");
      if (read.kind === "ok") {
        expect(read.record.revision).toBe(2);
        expect(read.record.targets[otherIdx].request).toBe("unknown");
      }
    }

    // Scenario D: Crashed workbench replaced during ask() -> aborts before reclaiming lock
    {
      const { serverConfig, port, input, store, reg, foreign } =
        await setupScenario("scen-d");
      // Simulate crashed workbench
      writeFileSync(
        store.path("gateway.lock"),
        encoded({
          epoch: randomUUID(),
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        store.path("gateway.json"),
        encoded({
          ...reg,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          phase: "alive",
        }),
        { mode: 0o600 },
      );
      const ask = vi.fn(async () => {
        // Replace crashed gateway with a fresh live gateway while waiting for user
        rmSync(store.path("gateway.lock"), { force: true });
        rmSync(store.path("stop-settlement-v1"), {
          recursive: true,
          force: true,
        });
        writeFileSync(
          store.path("gateway.json"),
          encoded({ ...reg, phase: "stopped" }),
          { mode: 0o600 },
        );
        const replacement = new GatewayStore(serverConfig, stateHome);
        replacement.acquire(`http://127.0.0.1:${port}`, "tok-repl", input);
        return true;
      });
      const res = await settleWorkbench(
        store,
        async () => false,
        ask,
        undefined,
        false,
        "subsequent-explicit",
      );
      expect(res).toBe("unconfirmed");
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
    }
  });

  it("4. P0-3 & Decision 3 Scheme B: missing projects/ records and legacy A/B/C counterexample never clear stopFailure", async () => {
    const dir = makeTemp("hardening-p0-3-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    // 4a. P0-3 with authoritative stopSettlement: deleting projects/<id>.json does NOT clear failure!
    {
      const serverConfig = join(dir, "new-format.env");
      const port = await unusedPort();
      const store = new GatewayStore(serverConfig, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        makeGatewayInput(serverConfig, stateHome, agentDir, port),
      ).registration;
      const foreign = await writeConsistentForeignProject(
        join(dir, "p03-proj"),
        stateHome,
        "remote-laptop",
      );
      store.saveProject({
        id: hash(foreign.root),
        path: foreign.root,
        cwd: foreign.root,
        epoch: foreign.epoch,
      });
      store.release();
      const snap = store.readWithSnapshot()!;
      const init = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(foreign.root),
          path: foreign.root,
          epoch: foreign.epoch,
          ownerMark: null,
        },
      ]);
      store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...init,
        targets: init.targets.map((t) => ({
          ...t,
          settlement: "blocked" as const,
          block: {
            target: "project" as const,
            reason: "foreign-host" as const,
            pid: 44321,
            host: "remote-laptop",
          },
        })),
      });
      // Delete projects/<id>.json!
      rmSync(store.path("projects"), { recursive: true, force: true });

      // status -> blocked / foreign-host
      expect(store.inspect()).toMatchObject({
        status: "stopped",
        diagnosis: { reason: "foreign-host", project: foreign.root },
      });
      // Non-interactive stop -> MUST refuse, NEVER clear, project lock intact!
      const stopRes = await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(null, serverConfig);
      expect(stopRes).toMatchObject({
        status: "unconfirmed",
        gateway: "stopped",
        diagnosis: { reason: "foreign-host", project: foreign.root },
      });
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
      expect(store.inspect()).toMatchObject({
        status: "stopped",
        diagnosis: { reason: "foreign-host", project: foreign.root },
      });

      // Interactive stop WITH user confirmation uses authoritative settlement target and settles cleanly!
      const ask = vi.fn(async () => true);
      const confirmed = await createOwnerControl(stateHome, {
        ask,
        responsive: async () => false,
      }).stopOwner(null, serverConfig);
      expect(confirmed).toBe("stopped");
      expect(ask).toHaveBeenCalledTimes(1);
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(false);
      expect(store.inspect()).toEqual({ status: "stopped", epoch: reg.epoch });
    }

    // 4b. Decision 3 Scheme B — Legacy A/B/C counterexample:
    // A/B/C existed, A & B failed (`failedProjects: 2`), B's project record was lost leaving [A, C] (length 2 >= 2!).
    {
      const serverConfig = join(dir, "legacy-abc.env");
      const port = await unusedPort();
      const store = new GatewayStore(serverConfig, stateHome);
      store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        makeGatewayInput(serverConfig, stateHome, agentDir, port),
      );
      const pA = await writeConsistentForeignProject(
        join(dir, "leg-a"),
        stateHome,
        "other-a",
      );
      const pC = join(dir, "leg-c");
      mkdirSync(pC);
      store.saveProject({
        id: hash(pA.root),
        path: pA.root,
        cwd: pA.root,
        epoch: pA.epoch,
      });
      store.saveProject({
        id: hash(pC),
        path: pC,
        cwd: pC,
        epoch: randomUUID(),
      });
      // Release with ONLY legacy stopFailure (NO stopSettlement!), failedProjects: 2
      store.release({
        target: "project",
        project: pA.root,
        status: "blocked",
        reason: "foreign-host",
        pid: 44321,
        host: "other-a",
        failedProjects: 2,
      });

      // Even though A is present and associatedProjects().length === 2 >= failedProjects,
      // Scheme B MUST strictly refuse with associations-unreadable!
      expect(store.inspect()).toMatchObject({
        status: "stopped",
        diagnosis: { reason: "associations-unreadable" },
      });
      const stopRes = await createOwnerControl(stateHome, {
        ask: async () => true,
        responsive: async () => false,
      }).stopOwner(null, serverConfig);
      expect(stopRes).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "associations-unreadable" },
      });
      // Original lock and legacy stopFailure are preserved untouched!
      expect(existsSync(pA.c.path("owner.lock"))).toBe(true);
      expect(store.read()?.stopFailure?.failedProjects).toBe(2);
    }

    // 4c. Legacy single-project stopFailure whose projects/<id>.json was deleted -> associations-unreadable!
    {
      const serverConfig = join(dir, "legacy-single.env");
      const port = await unusedPort();
      const store = new GatewayStore(serverConfig, stateHome);
      store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        makeGatewayInput(serverConfig, stateHome, agentDir, port),
      );
      const pOnly = await writeConsistentForeignProject(
        join(dir, "leg-only"),
        stateHome,
        "other-only",
      );
      store.release({
        target: "project",
        project: pOnly.root,
        status: "blocked",
        reason: "foreign-host",
        pid: 44321,
        host: "other-only",
      });
      expect(store.inspect()).toMatchObject({
        status: "stopped",
        diagnosis: { reason: "associations-unreadable" },
      });
      expect(
        await createOwnerControl(stateHome, {
          ask: async () => true,
          responsive: async () => false,
        }).stopOwner(null, serverConfig),
      ).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "associations-unreadable" },
      });
      expect(existsSync(pOnly.c.path("owner.lock"))).toBe(true);
    }
  });

  it("5. Refinement 2: tampered ownerMark / invalid state combos / pre-clearance residual re-verification fail closed", async () => {
    const dir = makeTemp("hardening-ref2-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const serverConfig = join(dir, "wb.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      makeGatewayInput(serverConfig, stateHome, agentDir, port),
    ).registration;
    const foreign = await writeConsistentForeignProject(
      join(dir, "proj-tamper"),
      stateHome,
      "tamper-host",
    );
    store.saveProject({
      id: hash(foreign.root),
      path: foreign.root,
      cwd: foreign.root,
      epoch: foreign.epoch,
    });
    store.release();
    const snap = store.readWithSnapshot()!;
    const init = createInitialStopSettlement(reg.epoch, [
      {
        id: hash(foreign.root),
        path: foreign.root,
        epoch: foreign.epoch,
        ownerMark: {
          pid: 44321,
          host: "tamper-host",
          machine: null,
          boot: null,
          started: null,
        },
      },
    ]);
    const attached = store.attachStoppedSettlement(
      reg.epoch,
      snap.snapshot,
      init,
    )!;
    const settlePath = store.path(attached.ref.file);
    const validBytes = readFileSync(settlePath, "utf8");

    // 5a: Mutate ONLY ownerMark while keeping (id, path, epoch) identical -> targetsSha256 mismatch!
    const mutatedMark = JSON.parse(validBytes) as StopSettlementRecord;
    mutatedMark.targets[0].ownerMark = {
      pid: 2147483646,
      host: hostname(),
      machine: machineId(),
      boot: bootId(),
      started: null,
    };
    writeFileSync(settlePath, encoded(mutatedMark), { mode: 0o600 });
    expect(
      readStopSettlementFile(
        store.files,
        store.directory,
        reg.epoch,
        attached.ref,
      ).kind,
    ).toBe("corrupt");
    expect(store.inspect().diagnosis?.reason).toBe("associations-unreadable");

    // 5b: Invalid state combination (settled without settlementVia / confirmed-stop with not-sent)
    const invalidCombo = JSON.parse(validBytes) as StopSettlementRecord;
    invalidCombo.targets[0].request = "not-sent";
    invalidCombo.targets[0].settlement = "settled";
    invalidCombo.targets[0].settlementVia = "confirmed-stop";
    writeFileSync(settlePath, encoded(invalidCombo), { mode: 0o600 });
    expect(
      readStopSettlementFile(
        store.files,
        store.directory,
        reg.epoch,
        attached.ref,
      ).kind,
    ).toBe("corrupt");

    // 5c: Validly decoded tampered `settled` while project owner.lock is STILL active on disk!
    const forgedSettled = JSON.parse(validBytes) as StopSettlementRecord;
    forgedSettled.targets[0].request = "accepted";
    forgedSettled.targets[0].settlement = "settled";
    forgedSettled.targets[0].settlementVia = "confirmed-stop";
    forgedSettled.targets[0].block = null;
    writeFileSync(settlePath, encoded(forgedSettled), { mode: 0o600 });
    // Pre-clearance re-verification MUST catch the lingering owner.lock and refuse!
    const res = await settleStoppedWorkbench(
      store,
      reg.epoch,
      async () => false,
      async () => true,
      { mode: "subsequent-explicit" },
    );
    expect(res).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
    expect(store.read()?.stopSettlement).toBeDefined();
  });

  it("6. P0-4 & Decision 2: 1 lost ack, 2 lost acks, mixed confirmable+lost ack, subsequent explicit stop & direct CLI guard", async () => {
    const dir = makeTemp("hardening-p0-4-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    const startFakeGateway = async (
      name: string,
      projects: Array<{ id: string; path: string; cwd: string; epoch: string }>,
    ) => {
      const serverConfig = join(dir, `${name}.env`);
      const gwPort = await unusedPort();
      const store = new GatewayStore(serverConfig, stateHome);
      let gwStops = 0;
      const srv = createHttpServer((req, res) => {
        const access = store.localAccess();
        if (req.headers["x-cadence-local"] !== access.capability) {
          res.statusCode = 401;
          res.end();
          return;
        }
        if (req.url === "/local/v1/admin/status") {
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "alive", epoch: access.epoch },
            }),
          );
          return;
        }
        if (req.url === "/local/v1/admin/stop" && req.method === "POST") {
          gwStops++;
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "accepted", epoch: access.epoch },
            }),
          );
          void (async () => {
            const { failure, settlementRef } = await runLiveGatewayProjectStops(
              store,
              access.epoch,
              store.associatedProjects(),
              stateHome,
              undefined,
              async () => false,
            );
            store.release(failure, settlementRef);
          })();
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      openServers.push(srv);
      await new Promise<void>((r) => srv.listen(gwPort, "127.0.0.1", r));
      const reg = store.acquire(
        `http://127.0.0.1:${gwPort}`,
        "tok",
        makeGatewayInput(serverConfig, stateHome, agentDir, gwPort),
      ).registration;
      for (const p of projects) store.saveProject(p);
      return { serverConfig, store, reg, gwStops: () => gwStops };
    };

    // 6a & 6b: 2 projects BOTH release and drop connection (no HTTP ack!) ->
    // MUST stay unconfirmed (NEVER converted to stopped!), 1 Stop POST each, 0 prompts!
    const o1 = await startCustomProjectOwner(
      join(dir, "lost-1"),
      stateHome,
      "drop-after-release",
    );
    const o2 = await startCustomProjectOwner(
      join(dir, "lost-2"),
      stateHome,
      "drop-after-release",
    );
    const gw2 = await startFakeGateway("gw-two-lost", [
      { id: hash(o1.root), path: o1.root, cwd: o1.root, epoch: o1.epoch },
      { id: hash(o2.root), path: o2.root, cwd: o2.root, epoch: o2.epoch },
    ]);
    const ask2 = vi.fn(async () => true);
    const res2 = await stopFromTerminal(gw2.store, ask2);
    expect(gw2.gwStops()).toBe(1);
    expect(o1.stopCalls()).toBe(1);
    expect(o2.stopCalls()).toBe(1);
    expect(ask2).toHaveBeenCalledTimes(0);
    expect(res2).toMatchObject({
      status: "unconfirmed",
      gateway: "stopped",
      diagnosis: { reason: "stop-unconfirmed", failedProjects: 2 },
    });
    expect(gw2.store.inspect().diagnosis).toMatchObject({
      reason: "stop-unconfirmed",
      failedProjects: 2,
    });
    // Unattended startup MUST NOT auto-clear unknown outcomes even though projects stopped!
    const unattendedDiag = await prepareWorkbenchForStart(
      gw2.store,
      undefined,
      "managed",
      async () => false,
    );
    expect(unattendedDiag?.reason).toBe("stop-unconfirmed");

    // Subsequent explicit user Stop independently verifies both closed (registration phase=stopped)
    // and preserves historical `request: "unknown"` in stop-history-v1/ (NEVER rewritten to accepted)!
    const subRes = await createOwnerControl(stateHome, {
      responsive: async () => false,
    }).stopOwner(null, gw2.serverConfig);
    expect(subRes).toBe("stopped");
    expect(o1.stopCalls()).toBe(1);
    expect(o2.stopCalls()).toBe(1);
    const histFiles = readdirSync(gw2.store.path("stop-history-v1"));
    expect(histFiles.length).toBe(1);
    const hist = JSON.parse(
      readFileSync(gw2.store.path(`stop-history-v1/${histFiles[0]}`), "utf8"),
    ) as StopSettlementRecord;
    expect(hist.targets.map((t) => [t.request, t.settlementVia])).toEqual([
      ["unknown", "independently-verified"],
      ["unknown", "independently-verified"],
    ]);

    // 6c: Mixed confirmable (foreign-host) + lost-ack (still alive) ->
    // same-command continuation confirms foreign-host ONCE, NEVER resends Stop POST to lost-ack!
    const foreign = await writeConsistentForeignProject(
      join(dir, "mixed-foreign"),
      stateHome,
      "mixed-remote",
    );
    const aliveLost = await startCustomProjectOwner(
      join(dir, "mixed-lost-alive"),
      stateHome,
      "drop-stay-alive",
    );
    const gwMix = await startFakeGateway("gw-mixed", [
      {
        id: hash(foreign.root),
        path: foreign.root,
        cwd: foreign.root,
        epoch: foreign.epoch,
      },
      {
        id: hash(aliveLost.root),
        path: aliveLost.root,
        cwd: aliveLost.root,
        epoch: aliveLost.epoch,
      },
    ]);
    const askMix = vi.fn(async () => true);
    const resMix = await stopFromTerminal(gwMix.store, askMix);
    expect(askMix).toHaveBeenCalledTimes(1);
    expect(existsSync(foreign.c.path("owner.lock"))).toBe(false);
    expect(aliveLost.stopCalls()).toBe(1);
    expect(resMix).toMatchObject({
      status: "unconfirmed",
      gateway: "stopped",
      diagnosis: { project: aliveLost.root, reason: "stop-unconfirmed" },
    });

    // 6e: Direct non-interactive `stopOwner(aliveLost.root)` CANNOT bypass workbench unknown-outcome guard!
    const directBlocked = await createOwnerControl(stateHome, {
      responsive: async () => false,
    }).stopOwner(aliveLost.root);
    expect(directBlocked).toMatchObject({
      status: "unconfirmed",
      diagnosis: { project: aliveLost.root, reason: "stop-unconfirmed" },
    });
    expect(aliveLost.stopCalls()).toBe(1);

    // 6d: Subsequent explicit INTERACTIVE stop when aliveLost is still alive confirms ONCE and sends new Stop POST!
    aliveLost.setMode("accept-stop");
    const askReconfirm = vi.fn(async () => true);
    const resReconfirm = await createOwnerControl(stateHome, {
      ask: askReconfirm,
      responsive: async () => false,
    }).stopOwner(null, gwMix.serverConfig);
    expect(resReconfirm).toBe("stopped");
    expect(askReconfirm).toHaveBeenCalledTimes(1);
    expect(aliveLost.stopCalls()).toBe(2);

    // Bare `absent` (service-v1 deleted) WITHOUT dead ownerMark MUST NOT clear unknown outcome!
    const absentOwner = await startCustomProjectOwner(
      join(dir, "lost-absent"),
      stateHome,
      "drop-stay-alive",
    );
    const gwAbs = await startFakeGateway("gw-absent", [
      {
        id: hash(absentOwner.root),
        path: absentOwner.root,
        cwd: absentOwner.root,
        epoch: absentOwner.epoch,
      },
    ]);
    await stopFromTerminal(
      gwAbs.store,
      vi.fn(async () => false),
    );
    // Delete service-v1/, checkout.lock AND roots.json entry while owner process (process.pid) is still alive -> true bare absent!
    rmSync(dirname(absentOwner.c.path("owner.lock")), {
      recursive: true,
      force: true,
    });
    rmSync(absentOwner.c.store.lockPath, { force: true });
    const absRv = absentOwner.c.registryView();
    if (absRv) {
      writeFileSync(
        join(absentOwner.c.registryDirectory, "roots.json"),
        encoded({
          ...absRv.value,
          entries: absRv.value.entries.filter(
            (row) => row.root !== absentOwner.root,
          ),
        }),
        { mode: 0o600 },
      );
    }
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(null, gwAbs.serverConfig),
    ).toMatchObject({
      status: "unconfirmed",
      gateway: "stopped",
      diagnosis: { project: absentOwner.root, reason: "stop-unconfirmed" },
    });
  });

  it("7. Refinement 3: accurate stopService transport classification across all 8 protocol & failure modes", async () => {
    const epoch = randomUUID();
    const cap = "test-capability-token-0123456789";
    let handler: (req: IncomingMessage, res: ServerResponse) => void = (
      _req,
      res,
    ) => {
      res.statusCode = 500;
      res.end();
    };
    const srv = createHttpServer((req, res) => handler(req, res));
    openServers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    let inspectedStatus: { status: string; epoch: string } = {
      status: "unavailable",
      epoch,
    };
    const makeTarget = (p = port): ControlTarget => ({
      localAccess: () => ({
        endpoint: `http://127.0.0.1:${p}`,
        epoch,
        capability: cap,
      }),
      inspect: () => inspectedStatus,
    });

    // 1. Protocol error with effect: "none" -> stop-refused
    handler = (_req, res) => {
      res.statusCode = 409;
      res.end(
        JSON.stringify({
          kind: "error",
          error: publicError("unavailable", "none"),
        }),
      );
    };
    expect(await stopService(makeTarget(), undefined, epoch)).toEqual({
      status: "stop-refused",
      epoch,
    });

    // 2. Pre-connect ECONNREFUSED -> stop-refused
    const closedPort = await unusedPort();
    expect(await stopService(makeTarget(closedPort), undefined, epoch)).toEqual(
      {
        status: "stop-refused",
        epoch,
      },
    );

    // 3. Bare HTTP 503 (non-protocol) -> stop-ack-lost (NOT stop-refused!)
    handler = (_req, res) => {
      res.statusCode = 503;
      res.end("Service Unavailable");
    };
    expect(await stopService(makeTarget(), undefined, epoch)).toEqual({
      status: "stop-ack-lost",
      epoch,
    });

    // 4. Socket disconnect -> stop-ack-lost
    handler = (req) => req.socket.destroy();
    expect(await stopService(makeTarget(), undefined, epoch)).toEqual({
      status: "stop-ack-lost",
      epoch,
    });

    // 5. Request timeout -> stop-ack-lost
    handler = () => {
      /* never respond */
    };
    expect(
      await stopService(makeTarget(), undefined, epoch, {
        requestTimeoutMs: 60,
      }),
    ).toEqual({ status: "stop-ack-lost", epoch });

    // 6. Truncated/malformed JSON -> stop-ack-lost
    handler = (_req, res) => {
      res.statusCode = 200;
      res.end('{"kind":"ok","value":{"status":');
    };
    expect(await stopService(makeTarget(), undefined, epoch)).toEqual({
      status: "stop-ack-lost",
      epoch,
    });

    // 7. HTTP 200 accepted with WRONG epoch -> stop-ack-lost (NOT stale/settled!)
    handler = (_req, res) => {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          kind: "ok",
          value: { status: "accepted", epoch: randomUUID() },
        }),
      );
    };
    expect(await stopService(makeTarget(), undefined, epoch)).toEqual({
      status: "stop-ack-lost",
      epoch,
    });

    // 8. Authenticated accepted, but owner never closes within waitMs -> stop-accepted-pending
    handler = (_req, res) => {
      res.statusCode = 200;
      res.end(
        JSON.stringify({ kind: "ok", value: { status: "accepted", epoch } }),
      );
    };
    inspectedStatus = { status: "stopping", epoch };
    expect(
      await stopService(makeTarget(), undefined, epoch, { waitMs: 60 }),
    ).toEqual({ status: "stop-accepted-pending", epoch });
  });

  it("8. Refinement 4: ProcessLedger absent/empty/corrupt/wrong-epoch, LiveLedger write fault & same-machine reboot", async () => {
    const dir = makeTemp("hardening-ledger-");
    const stateHome = join(dir, "state");
    const projDir = join(dir, "proj");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(projDir);
    const c = new ServiceCoordination(projDir, stateHome);
    const ledger = new ProcessLedger(c.files);
    const epoch = randomUUID();

    // absent
    expect(ledger.inspect(epoch)).toMatchObject({ kind: "absent" });

    // empty valid ledger
    const live = new LiveLedger(ledger, epoch);
    live.add(2147483645);
    live.remove(2147483645);
    expect(ledger.inspect(epoch)).toMatchObject({
      kind: "ok",
      epoch,
      workers: [],
    });

    // corrupt JSON -> blocks recovery on same boot with workers-running
    writeFileSync(ledger.path(epoch), "{not-json", { mode: 0o600 });
    expect(ledger.inspect(epoch)).toMatchObject({ kind: "corrupt" });

    // wrong epoch inside file -> corrupt!
    writeFileSync(
      ledger.path(epoch),
      encoded({
        schema: "cadence-process-ledger/1",
        epoch: randomUUID(),
        host: hostname(),
        machine: machineId(),
        boot: bootId(),
        restart: false,
        workers: [],
      }),
      { mode: 0o600 },
    );
    expect(ledger.inspect(epoch)).toMatchObject({ kind: "corrupt" });

    // LiveLedger write failure triggers onFault, sets uncertain=true, and close() keeps file on disk!
    const faultEpoch = randomUUID();
    const faultCalls = vi.fn();
    const liveFault = new LiveLedger(ledger, faultEpoch, faultCalls);
    liveFault.add(2147483645);
    expect(existsSync(ledger.path(faultEpoch))).toBe(true);
    // Replace ledger directory with read-only permissions so next write fails
    const ledgerDir = dirname(ledger.path(faultEpoch));
    chmodSync(ledgerDir, 0o500);
    try {
      liveFault.add(12345);
      expect(liveFault.uncertain).toBe(true);
      expect(faultCalls).toHaveBeenCalledTimes(1);
    } finally {
      chmodSync(ledgerDir, 0o700);
    }
    liveFault.close();
    // Evidence MUST remain on disk when uncertain!
    expect(existsSync(ledger.path(faultEpoch))).toBe(true);

    // Same-machine reboot archives corrupt ledger and recovers cleanly
    const rebootProj = join(dir, "proj-reboot");
    mkdirSync(rebootProj);
    const rc = new ServiceCoordination(rebootProj, stateHome);
    const rLease = rc.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${await unusedPort()}`,
      policyIdentity: hash("reboot"),
    });
    const rEpoch = rLease.registration.epoch;
    writeFileSync(
      rc.path("owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch: rEpoch,
        token: rLease.registration.ownerToken,
        pid: 2147483645,
        host: hostname(),
        machine: machineId(),
        boot: "previous-boot-id",
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      rc.store.lockPath,
      JSON.stringify({
        schema: "cadence-assistant-lock/1",
        token: rLease.checkout.token,
        runId: rLease.checkout.runId,
        pid: 2147483645,
        host: hostname(),
        machine: machineId(),
        root: rc.store.root,
        boot: "previous-boot-id",
        started: null,
      }),
      { mode: 0o600 },
    );
    const rReg = {
      ...rLease.registration,
      pid: 2147483645,
      host: hostname(),
      machine: machineId(),
    };
    writeFileSync(rc.path("registration.json"), encoded(rReg), { mode: 0o600 });
    const rv = rc.registryView()!;
    writeFileSync(
      join(rc.registryDirectory, "roots.json"),
      encoded({
        ...rv.value,
        entries: rv.value.entries.map((row) =>
          row.root === rc.store.root ? { ...row, pid: 2147483645 } : row,
        ),
      }),
      { mode: 0o600 },
    );
    // Corrupt ledger from previous boot on the SAME machine -> safely archived on reboot!
    writeFileSync(ledger.path(rEpoch), "{corrupt-prior-boot", { mode: 0o600 });
    const healed = await healProjectAt(rc, rc.store.root, {
      responsive: async () => false,
    });
    expect(healed.status).toBe("healed");
    expect(existsSync(ledger.path(rEpoch))).toBe(false);
  });

  it("9. Refinement 4: foreign-host worker ledger with local PID never signals local process; stopProcessGroup guards PID reuse", async () => {
    const dir = makeTemp("hardening-foreign-worker-");
    const stateHome = join(dir, "state");
    const projDir = join(dir, "proj");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(projDir);
    const sleeper = spawnOwnedSleeper();
    const c = new ServiceCoordination(projDir, stateHome);
    const lease = c.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${await unusedPort()}`,
      policyIdentity: hash("fw"),
    });
    const epoch = lease.registration.epoch;
    lease.release();
    // Record sleeper.pid in a FOREIGN-HOST worker ledger for this epoch
    const ledger = new ProcessLedger(c.files);
    mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
    writeFileSync(
      ledger.path(epoch),
      encoded({
        schema: "cadence-process-ledger/1",
        epoch,
        host: "other-workstation",
        machine: null,
        boot: "other-boot",
        restart: false,
        workers: [{ pid: sleeper.pid, started: sleeper.started }],
      }),
      { mode: 0o600 },
    );

    const inspected = await inspectProjectAt(c, c.store.root, {
      expectedEpoch: epoch,
      responsive: async () => false,
    });
    expect(inspected.status).toBe("blocked");
    const healed = await healProjectAt(c, c.store.root, {
      expectedEpoch: epoch,
      responsive: async () => false,
    });
    expect(healed.status).toBe("blocked");
    // Local sleeper process MUST NOT have been signaled!
    expect(isPidAlive(sleeper.pid)).toBe(true);

    // stopProcessGroup with mismatched `started` (PID reuse!) MUST return true WITHOUT signaling sleeper!
    const reusedMark: ProcessMark = {
      pid: sleeper.pid,
      host: hostname(),
      machine: machineId(),
      boot: bootId(),
      started: `${sleeper.started}-reused-mismatch`,
    };
    expect(await stopProcessGroup(sleeper.pid, 300, reusedMark)).toBe(true);
    expect(isPidAlive(sleeper.pid)).toBe(true);
  });

  it("10. P0-6 & Decision 1: multi-delivery-epoch grouped by machine, zero partial side effects on decline, resource swap invalidates grant", async () => {
    const dir = makeTemp("hardening-p0-6-");
    const stateHome = join(dir, "state");
    const projDir = join(dir, "proj");
    mkdirSync(stateHome, { mode: 0o700 });
    const primary = await writeConsistentForeignProject(
      projDir,
      stateHome,
      "previous-machine",
      41001,
    );
    const ep1 = randomUUID();
    const ep2 = randomUUID();
    const ep3 = randomUUID();
    const lock1 = writeDeliveryResourceLock(primary.c, {
      root: primary.root,
      epoch: ep1,
      resource: "/tmp/repo-1",
      holder: {
        pid: 42001,
        host: "foreign-host-1",
        machine: null,
        boot: null,
        started: null,
      },
    });
    const lock2 = writeDeliveryResourceLock(primary.c, {
      root: primary.root,
      epoch: ep2,
      resource: "/tmp/repo-2",
      holder: {
        pid: 42002,
        host: "foreign-host-2",
        machine: null,
        boot: null,
        started: null,
      },
    });
    // Third extra epoch ALSO from foreign-host-1 -> grouped with ep1 into one prompt for foreign-host-1!
    const lock3 = writeDeliveryResourceLock(primary.c, {
      root: primary.root,
      epoch: ep3,
      resource: "/tmp/repo-3",
      holder: {
        pid: 42003,
        host: "foreign-host-1",
        machine: null,
        boot: null,
        started: null,
      },
    });

    const inspected = await inspectProjectAt(primary.c, primary.root, {
      responsive: async () => false,
    });
    expect(inspected.status).toBe("blocked");
    if (inspected.status !== "blocked") return;
    expect(inspected.holders).toHaveLength(4);

    // 1. Passing ONLY a single grant for `previous-machine` MUST fail with holder-changed and leave ALL locks untouched!
    const onlyPrimary = grantFromBlocked(inspected.primary);
    expect(onlyPrimary).not.toBeNull();
    const partialAttempt = await healProjectAt(primary.c, primary.root, {
      responsive: async () => false,
      grants: grantMap([onlyPrimary!]),
      expectedSnapshotDigest: inspected.snapshotDigest,
    });
    expect(partialAttempt).toMatchObject({
      status: "blocked",
      reason: "holder-changed",
    });
    expect(existsSync(primary.c.path("owner.lock"))).toBe(true);
    expect(existsSync(lock1.sharedPath)).toBe(true);
    expect(existsSync(lock2.sharedPath)).toBe(true);
    expect(existsSync(lock3.sharedPath)).toBe(true);

    // 2. Grouped prompts: 3 distinct machines -> 3 prompts (previous-machine, foreign-host-1 [2], foreign-host-2 [1]).
    // Declining the 3rd prompt leaves EVERYTHING untouched (zero side effects during confirmation!).
    const questions: string[] = [];
    const decline3rd = vi.fn(async (q: string) => {
      questions.push(q);
      return questions.length < 3;
    });
    expect(
      await prepareOwner(primary.c, decline3rd, "launch", async () => false),
    ).toMatchObject({ status: "blocked" });
    expect(questions).toHaveLength(3);
    expect(questions.some((q) => q.includes("previous-machine"))).toBe(true);
    expect(
      questions.some(
        (q) =>
          q.includes("foreign-host-1") && q.includes("2 recorded instances"),
      ),
    ).toBe(true);
    expect(questions.some((q) => q.includes("foreign-host-2"))).toBe(true);
    expect(existsSync(primary.c.path("owner.lock"))).toBe(true);
    expect(existsSync(lock1.sharedPath)).toBe(true);
    expect(existsSync(lock2.sharedPath)).toBe(true);
    expect(existsSync(lock3.sharedPath)).toBe(true);

    // 3. Swapping a shared delivery lock DURING confirmation invalidates grants -> holder-changed!
    const swapDuringAsk = vi.fn(async () => {
      writeFileSync(
        lock2.sharedPath,
        encoded({ ...lock2.row, token: randomUUID() }),
        { mode: 0o600 },
      );
      return true;
    });
    expect(
      await prepareOwner(primary.c, swapDuringAsk, "launch", async () => false),
    ).toMatchObject({ status: "blocked", reason: "holder-changed" });
    expect(existsSync(primary.c.path("owner.lock"))).toBe(true);
    expect(existsSync(lock1.sharedPath)).toBe(true);

    // 4. Confirming all 3 machines cleanly without races recovers all locks!
    writeFileSync(lock2.sharedPath, encoded(lock2.row), { mode: 0o600 });
    const approveAll = vi.fn(async () => true);
    expect(
      await prepareOwner(primary.c, approveAll, "launch", async () => false),
    ).toBeUndefined();
    expect(approveAll).toHaveBeenCalledTimes(3);
    expect(existsSync(primary.c.path("owner.lock"))).toBe(false);
    expect(existsSync(lock1.sharedPath)).toBe(false);
    expect(existsSync(lock2.sharedPath)).toBe(false);
    expect(existsSync(lock3.sharedPath)).toBe(false);
  });

  it("11. Refinement 5: all 9 stop-settlement crash breakpoints + bounded stop-history-v1 retention", async () => {
    const dir = makeTemp("hardening-crash-pts-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    // BP2 (orphan unsettled file without gateway.json pointer) & BP2-corrupt & healWorkbench protection
    {
      const serverConfig = join(dir, "bp2.env");
      const port = await unusedPort();
      const input = makeGatewayInput(serverConfig, stateHome, agentDir, port);
      const store = new GatewayStore(serverConfig, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        input,
      ).registration;
      const proj = join(dir, "bp2-proj");
      mkdirSync(proj);
      store.saveProject({
        id: hash(proj),
        path: proj,
        cwd: proj,
        epoch: randomUUID(),
      });
      store.release();
      const orphan = createInitialStopSettlement(reg.epoch, [
        { id: hash(proj), path: proj, epoch: randomUUID(), ownerMark: null },
      ]);
      const rel = stopSettlementRelativePath(reg.epoch);
      mkdirSync(dirname(store.path(rel)), { recursive: true, mode: 0o700 });
      writeFileSync(store.path(rel), encoded(orphan), { mode: 0o600 });
      // GatewayStore.inspect detects unsettled orphan even without gateway.json pointer!
      expect(store.inspect().diagnosis).toBeDefined();
      // GatewayStore.acquire refuses!
      expect(() =>
        new GatewayStore(serverConfig, stateHome).acquire(
          `http://127.0.0.1:${port}`,
          "tok2",
          input,
        ),
      ).toThrow(/quarantine/);
      // Corrupt orphan file refuses with associations-unreadable AND prevents healWorkbench archiving!
      writeFileSync(store.path(rel), "{corrupt", { mode: 0o600 });
      expect(store.inspect().diagnosis?.reason).toBe("associations-unreadable");
      writeFileSync(store.path("gateway.json"), "{corrupt-gw", { mode: 0o600 });
      const healedDamaged = await healWorkbench(store, {
        responsive: async () => false,
      });
      expect(healedDamaged).toMatchObject({
        status: "blocked",
        reason: "state-conflict",
      });
      expect(existsSync(store.path(rel))).toBe(true);
    }

    // BP4 (`dispatched` persisted before POST left -> treated as `unknown`, NEVER auto-resent!)
    {
      const serverConfig = join(dir, "bp4.env");
      const port = await unusedPort();
      const store = new GatewayStore(serverConfig, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        makeGatewayInput(serverConfig, stateHome, agentDir, port),
      ).registration;
      const live = await startCustomProjectOwner(
        join(dir, "bp4-proj"),
        stateHome,
        "accept-stop",
      );
      store.saveProject({
        id: hash(live.root),
        path: live.root,
        cwd: live.root,
        epoch: live.epoch,
      });
      store.release();
      const snap = store.readWithSnapshot()!;
      const init = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(live.root),
          path: live.root,
          epoch: live.epoch,
          ownerMark: null,
        },
      ]);
      store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...init,
        targets: init.targets.map((t) => ({
          ...t,
          request: "dispatched" as const,
          settlement: "blocked" as const,
          block: {
            target: "project" as const,
            reason: "stop-unconfirmed" as const,
            pid: null,
          },
        })),
      });
      const res = await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(null, serverConfig);
      expect(res).toMatchObject({ status: "unconfirmed" });
      // ZERO Stop POSTs resent after crash at BP4!
      expect(live.stopCalls()).toBe(0);
    }

    // BP7 (partial completion: A settled, B pending -> skips A, stops B) & BP8/BP9 (settled orphan cleanup)
    {
      const serverConfig = join(dir, "bp7.env");
      const port = await unusedPort();
      const store = new GatewayStore(serverConfig, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        makeGatewayInput(serverConfig, stateHome, agentDir, port),
      ).registration;
      const oA = await startCustomProjectOwner(
        join(dir, "bp7-a"),
        stateHome,
        "accept-stop",
      );
      const oB = await startCustomProjectOwner(
        join(dir, "bp7-b"),
        stateHome,
        "accept-stop",
      );
      oA.releaseOnly();
      store.saveProject({
        id: hash(oA.root),
        path: oA.root,
        cwd: oA.root,
        epoch: oA.epoch,
      });
      store.saveProject({
        id: hash(oB.root),
        path: oB.root,
        cwd: oB.root,
        epoch: oB.epoch,
      });
      store.release();
      const snap = store.readWithSnapshot()!;
      const init = createInitialStopSettlement(reg.epoch, [
        { id: hash(oA.root), path: oA.root, epoch: oA.epoch, ownerMark: null },
        { id: hash(oB.root), path: oB.root, epoch: oB.epoch, ownerMark: null },
      ]);
      store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...init,
        targets: [
          {
            ...init.targets[0],
            request: "accepted" as const,
            settlement: "settled" as const,
            settlementVia: "confirmed-stop" as const,
            block: null,
          },
          init.targets[1],
        ],
      });
      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(null, serverConfig),
      ).toBe("stopped");
      expect(oA.stopCalls()).toBe(0);
      expect(oB.stopCalls()).toBe(1);

      // BP9: gateway pointer already cleared, settled orphan file left behind -> clean inspect + pruned on stop
      const rel = stopSettlementRelativePath(reg.epoch);
      mkdirSync(dirname(store.path(rel)), { recursive: true, mode: 0o700 });
      writeFileSync(
        store.path(rel),
        encoded({
          ...init,
          targets: init.targets.map((t) => ({
            ...t,
            request: "accepted",
            settlement: "settled",
            settlementVia: "confirmed-stop",
            block: null,
          })),
        }),
        { mode: 0o600 },
      );
      expect(
        inspectOrphanSettlementFiles(store.files, store.directory, reg.epoch)
          .status,
      ).toBe("clean");
      expect(store.inspect()).toEqual({ status: "stopped", epoch: reg.epoch });
      expect(
        await settleStoppedWorkbench(
          store,
          reg.epoch,
          async () => false,
          undefined,
          { mode: "subsequent-explicit" },
        ),
      ).toBe("stopped");
      expect(existsSync(store.path(rel))).toBe(false);

      // Bounded stop-history-v1 retention: 25 archives stay capped at <= 20!
      for (let i = 0; i < 25; i++) {
        const ep = randomUUID();
        const rec = createInitialStopSettlement(ep, [
          {
            id: hash(oA.root),
            path: oA.root,
            epoch: oA.epoch,
            ownerMark: null,
          },
        ]);
        archiveSettlementHistory(store.files, store.directory, {
          ...rec,
          targets: [
            {
              ...rec.targets[0],
              request: "unknown",
              settlement: "settled",
              settlementVia: "independently-verified",
              block: null,
            },
          ],
        });
      }
      expect(
        readdirSync(store.path("stop-history-v1")).length,
      ).toBeLessThanOrEqual(20);
    }
  });

  it("12. Refinement 6: honest partial execution preserves settled A, blocks changed B, keeps pending C", async () => {
    const dir = makeTemp("hardening-partial-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const serverConfig = join(dir, "partial.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      makeGatewayInput(serverConfig, stateHome, agentDir, port),
    ).registration;
    const oA = await startCustomProjectOwner(
      join(dir, "a"),
      stateHome,
      "accept-stop",
    );
    const fB = await writeConsistentForeignProject(
      join(dir, "b"),
      stateHome,
      "box-b",
    );
    const oC = await startCustomProjectOwner(
      join(dir, "c"),
      stateHome,
      "accept-stop",
    );
    store.saveProject({
      id: hash(oA.root),
      path: oA.root,
      cwd: oA.root,
      epoch: oA.epoch,
    });
    store.saveProject({
      id: hash(fB.root),
      path: fB.root,
      cwd: fB.root,
      epoch: fB.epoch,
    });
    store.saveProject({
      id: hash(oC.root),
      path: oC.root,
      cwd: oC.root,
      epoch: oC.epoch,
    });
    store.release();

    const snap = store.readWithSnapshot()!;
    const init = createInitialStopSettlement(reg.epoch, [
      { id: hash(oA.root), path: oA.root, epoch: oA.epoch, ownerMark: null },
      { id: hash(fB.root), path: fB.root, epoch: fB.epoch, ownerMark: null },
      { id: hash(oC.root), path: oC.root, epoch: oC.epoch, ownerMark: null },
    ]);
    store.attachStoppedSettlement(reg.epoch, snap.snapshot, init);

    const ask = vi.fn(async () => {
      // During confirmation for B, mutate B's association epoch -> B hits holder-changed!
      writeFileSync(
        store.path(`projects/${hash(fB.root)}.json`),
        encoded({
          id: hash(fB.root),
          path: fB.root,
          cwd: fB.root,
          epoch: randomUUID(),
        }),
        { mode: 0o600 },
      );
      return true;
    });
    const res = await settleStoppedWorkbench(
      store,
      reg.epoch,
      async () => false,
      ask,
      { mode: "subsequent-explicit" },
    );
    expect(res).toBe("unconfirmed");
    expect(oA.stopCalls()).toBe(1);
    expect(existsSync(fB.c.path("owner.lock"))).toBe(true);
    expect(oC.stopCalls()).toBe(0);

    const after = store.readWithSnapshot()!;
    const read = readStopSettlementFile(
      store.files,
      store.directory,
      reg.epoch,
      after.value.stopSettlement,
    );
    expect(read.kind).toBe("ok");
    if (read.kind === "ok") {
      expect(read.record.targets[0].settlement).toBe("settled");
      expect(read.record.targets[0].settlementVia).toBe("confirmed-stop");
      expect(read.record.targets[1].settlement).toBe("pending");
      expect(read.record.targets[2].settlement).toBe("pending");
    }
  });

  it("13. P0-1: Linux user & system inactive/failed units refuse stop/restart/install/uninstall while stopSettlement unresolved; target-first preflight protects healthy old service", async () => {
    for (const scope of ["user", "system"] as const) {
      const dir = makeTemp(`hardening-linux-${scope}-`);
      const stateHome = join(dir, "state");
      mkdirSync(stateHome, { mode: 0o700 });
      const { s, setActive } = makeFakeAutostart(dir, stateHome, {
        platform: "linux",
        scope,
        activeText: "inactive",
      });
      const cfg = serverConfigPath(dir);
      ensureServerConfig(dir, { port: await unusedPort() });

      // Install clean workbench unit first
      const installed =
        scope === "user"
          ? await configureAutostart(s, "install")
          : await configureSystemService(s, "install");
      expect(installed.status).toBe("started");
      const unitFile = unitPath(s);
      const originalUnitBytes = readFileSync(unitFile, "utf8");

      // Create stopped gateway with unresolved stopSettlement for a foreign-host project
      const store = new GatewayStore(cfg, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${await unusedPort()}`,
        "tok",
        makeGatewayInput(
          cfg,
          stateHome,
          join(dir, ".pi", "agent"),
          await unusedPort(),
        ),
      ).registration;
      const foreign = await writeConsistentForeignProject(
        join(dir, "unsettled-proj"),
        stateHome,
        "other-linux",
      );
      store.saveProject({
        id: hash(foreign.root),
        path: foreign.root,
        cwd: foreign.root,
        epoch: foreign.epoch,
      });
      store.release();
      const snap = store.readWithSnapshot()!;
      const init = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(foreign.root),
          path: foreign.root,
          epoch: foreign.epoch,
          ownerMark: null,
        },
      ]);
      store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...init,
        targets: init.targets.map((t) => ({
          ...t,
          settlement: "blocked" as const,
          block: {
            target: "project" as const,
            reason: "foreign-host" as const,
            pid: 44321,
            host: "other-linux",
          },
        })),
      });

      // Test BOTH inactive AND failed systemd states across stop, restart, install, uninstall!
      for (const unitState of ["inactive", "failed"] as const) {
        setActive(unitState);
        const stopRes =
          scope === "user"
            ? await stopAutostart(s)
            : await stopSystemService(s, false);
        const restartRes =
          scope === "user"
            ? await configureAutostart(s, "restart")
            : await configureSystemService(s, "restart");
        const installRes =
          scope === "user"
            ? await configureAutostart(s, "install")
            : await configureSystemService(s, "install");
        const uninstallRes =
          scope === "user"
            ? await removeAutostart(s)
            : await stopSystemService(s, true);

        for (const r of [stopRes, restartRes, installRes, uninstallRes]) {
          expect(r.status).toBe("unconfirmed");
          expect(r.diagnosis).toMatchObject({
            reason: "foreign-host",
            project: foreign.root,
          });
        }
        // Upgrade on inactive/failed unit with unsettled stopSettlement ALSO refuses before install!
        writeFileSync(
          join(s.root, "package.json"),
          JSON.stringify({ name: "@abelxiaoxing/cadence", version: "1.0.0" }),
        );
        const installCalls: string[] = [];
        const upgradeRes = await upgradeService(s, "2.0.0", {
          commands: {
            bun: async () => ({ status: 1, stdout: "" }),
            npm: async (args) => {
              if (args[0] === "root")
                return {
                  status: 0,
                  stdout: `${join(dir, "prefix", "lib", "node_modules")}\n`,
                };
              if (args[0] === "view")
                return { status: 0, stdout: JSON.stringify("2.0.0") };
              if (args[0] === "cache") return { status: 0, stdout: "" };
              if (args[0] === "install") {
                installCalls.push(args.join(" "));
                return { status: 0, stdout: "" };
              }
              return { status: 1, stdout: "" };
            },
          },
          stop: () =>
            scope === "user" ? stopAutostart(s) : stopSystemService(s, false),
          restart: async () => true,
        });
        expect(upgradeRes).toMatchObject({
          status: "unconfirmed",
          reason: "stop-unconfirmed",
          diagnosis: { reason: "foreign-host", project: foreign.root },
        });
        expect(installCalls).toEqual([]);

        // Unit file, project lock, and stopSettlement ALL untouched!
        expect(readFileSync(unitFile, "utf8")).toBe(originalUnitBytes);
        expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
        expect(store.read()?.stopSettlement).toBeDefined();
      }
    }

    // Rollback on an inactive unit whose newly installed version left an unsettled stopSettlement
    // MUST refuse before downgrading back to the previous version!
    {
      const dir = makeTemp("hardening-rollback-");
      const stateHome = join(dir, "state");
      mkdirSync(stateHome, { mode: 0o700 });
      const { s, setActive } = makeFakeAutostart(dir, stateHome, {
        platform: "linux",
        scope: "user",
        activeText: "inactive",
      });
      const cfg = serverConfigPath(dir);
      ensureServerConfig(dir, { port: await unusedPort() });
      expect((await configureAutostart(s, "install")).status).toBe("started");
      writeFileSync(
        join(s.root, "package.json"),
        JSON.stringify({ name: "@abelxiaoxing/cadence", version: "1.0.0" }),
      );
      const foreign = await writeConsistentForeignProject(
        join(dir, "rb-foreign"),
        stateHome,
        "rb-host",
      );
      const installVersions: string[] = [];
      let stopCount = 0;
      setActive("inactive");
      const rbRes = await upgradeService(s, "2.0.0", {
        commands: {
          bun: async () => ({ status: 1, stdout: "" }),
          npm: async (args) => {
            if (args[0] === "root")
              return {
                status: 0,
                stdout: `${join(dir, "prefix", "lib", "node_modules")}\n`,
              };
            if (args[0] === "view")
              return { status: 0, stdout: JSON.stringify("2.0.0") };
            if (args[0] === "cache") return { status: 0, stdout: "" };
            if (args[0] === "install") {
              const target = args.at(-1) ?? "";
              const ver = target.split("@").at(-1) ?? "";
              installVersions.push(ver);
              writeFileSync(
                join(s.root, "package.json"),
                JSON.stringify({ name: "@abelxiaoxing/cadence", version: ver }),
              );
              return { status: 0, stdout: "" };
            }
            return { status: 1, stdout: "" };
          },
        },
        stop: async () => {
          stopCount++;
          return stopAutostart(s);
        },
        restart: async () => {
          // New 2.0.0 instance crashes/stops leaving an unsettled stopSettlement!
          setActive("inactive");
          const st = new GatewayStore(cfg, stateHome);
          const reg = st.acquire(
            `http://127.0.0.1:${await unusedPort()}`,
            "tok",
            makeGatewayInput(
              cfg,
              stateHome,
              join(dir, ".pi", "agent"),
              await unusedPort(),
            ),
          ).registration;
          st.saveProject({
            id: hash(foreign.root),
            path: foreign.root,
            cwd: foreign.root,
            epoch: foreign.epoch,
          });
          st.release();
          const snap = st.readWithSnapshot()!;
          const init = createInitialStopSettlement(reg.epoch, [
            {
              id: hash(foreign.root),
              path: foreign.root,
              epoch: foreign.epoch,
              ownerMark: null,
            },
          ]);
          st.attachStoppedSettlement(reg.epoch, snap.snapshot, {
            ...init,
            targets: init.targets.map((t) => ({
              ...t,
              settlement: "blocked" as const,
              block: {
                target: "project" as const,
                reason: "foreign-host" as const,
                pid: 44321,
                host: "rb-host",
              },
            })),
          });
          return false; // not ready -> triggers pre-rollback stop!
        },
      });
      expect(stopCount).toBe(2);
      expect(rbRes).toMatchObject({
        status: "unconfirmed",
        reason: "stop-unconfirmed",
        diagnosis: { reason: "foreign-host", project: foreign.root },
      });
      // Rollback NEVER installed 1.0.0 over the unsettled 2.0.0!
      expect(installVersions).toEqual(["2.0.0"]);
    }

    // Target-first preflight: switching from active Project A to conflicting Project B
    // MUST refuse BEFORE stopping Project A (Project A receives 0 Stop POSTs)!
    {
      const dir = makeTemp("hardening-target-first-");
      const stateHome = join(dir, "state");
      mkdirSync(stateHome, { mode: 0o700 });
      const { s, setActive } = makeFakeAutostart(dir, stateHome, {
        platform: "linux",
        scope: "system",
        activeText: "inactive",
      });
      const projA = await startCustomProjectOwner(
        join(dir, "proj-a"),
        stateHome,
        "accept-stop",
      );
      const projBDir = join(dir, "proj-b");
      mkdirSync(projBDir);
      // Put a state-conflict on Project B (owner.lock epoch != registration.json epoch)
      const cB = new ServiceCoordination(projBDir, stateHome);
      const lB = cB.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("b-conflict"),
      });
      writeFileSync(
        cB.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch: randomUUID(),
          token: lB.registration.ownerToken,
          pid: 45123,
          host: "other-host",
          machine: null,
          boot: null,
          started: null,
        }),
        { mode: 0o600 },
      );

      // Write generated system unit pointing to projA (active)
      const cfg = serverConfigPath(dir);
      ensureServerConfig(dir, { port: await unusedPort() });
      const unitFile = unitPath(s);
      mkdirSync(dirname(unitFile), { recursive: true });
      writeFileSync(
        unitFile,
        `# Generated by @abelxiaoxing/cadence\n[Service]\nUser=root\nWorkingDirectory=${projA.root}\nEnvironment="HOME=${dir}"\nEnvironment="XDG_STATE_HOME=${stateHome}"\nExecStart=/usr/bin/node /cli start --workspace ${projA.root} --server-config ${cfg}\n`,
      );
      setActive("active");

      const switchRes = await configureSystemService(s, "install", projBDir);
      expect(switchRes).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "state-conflict" },
      });
      // Healthy old service Project A was NEVER stopped!
      expect(projA.stopCalls()).toBe(0);
    }

    // Detached live owner behind inactive Linux system unit MUST NOT be stopped!
    {
      const dir = makeTemp("hardening-detached-");
      const stateHome = join(dir, "state");
      mkdirSync(stateHome, { mode: 0o700 });
      const { s, setActive } = makeFakeAutostart(dir, stateHome, {
        platform: "linux",
        scope: "system",
        activeText: "inactive",
      });
      const detached = await startCustomProjectOwner(
        join(dir, "detached-proj"),
        stateHome,
        "accept-stop",
      );
      const cfg = serverConfigPath(dir);
      ensureServerConfig(dir, { port: await unusedPort() });
      const unitFile = unitPath(s);
      mkdirSync(dirname(unitFile), { recursive: true });
      writeFileSync(
        unitFile,
        `# Generated by @abelxiaoxing/cadence\n[Service]\nUser=root\nWorkingDirectory=${detached.root}\nEnvironment="HOME=${dir}"\nEnvironment="XDG_STATE_HOME=${stateHome}"\nExecStart=/usr/bin/node /cli start --workspace ${detached.root} --server-config ${cfg}\n`,
      );
      setActive("inactive");
      const stopRes = await stopSystemService(s, false);
      expect(stopRes.status).toBe("project-running");
      expect(detached.stopCalls()).toBe(0);
    }
  });

  it("14. P0-1: macOS & Windows first install refuse unsettled CLI-stopped workbench, then succeed after interactive confirmation", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      const dir = makeTemp(`hardening-first-${platform}-`);
      const stateHome =
        platform === "win32"
          ? join(dir, "AppData", "Local")
          : join(dir, "state");
      mkdirSync(stateHome, { recursive: true, mode: 0o700 });
      const cfg = serverConfigPath(dir);
      ensureServerConfig(dir, { port: await unusedPort() });
      const store = new GatewayStore(cfg, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${await unusedPort()}`,
        "tok",
        makeGatewayInput(
          cfg,
          stateHome,
          join(dir, ".pi", "agent"),
          await unusedPort(),
        ),
      ).registration;
      const foreign = await writeConsistentForeignProject(
        join(dir, "cli-stopped-proj"),
        stateHome,
        "old-host",
      );
      store.saveProject({
        id: hash(foreign.root),
        path: foreign.root,
        cwd: foreign.root,
        epoch: foreign.epoch,
      });
      store.release();
      const snap = store.readWithSnapshot()!;
      const init = createInitialStopSettlement(reg.epoch, [
        {
          id: hash(foreign.root),
          path: foreign.root,
          epoch: foreign.epoch,
          ownerMark: null,
        },
      ]);
      store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
        ...init,
        targets: init.targets.map((t) => ({
          ...t,
          settlement: "blocked" as const,
          block: {
            target: "project" as const,
            reason: "foreign-host" as const,
            pid: 44321,
            host: "old-host",
          },
        })),
      });

      // Non-interactive first install refuses without writing plist/launcher!
      const nonInteractive = makeFakeAutostart(dir, stateHome, { platform });
      const refused =
        platform === "darwin"
          ? await configureLaunchAgent(nonInteractive.s, "install")
          : await configureLoginRun(nonInteractive.s, "install");
      expect(refused).toMatchObject({
        status: "unconfirmed",
        diagnosis: { reason: "foreign-host", project: foreign.root },
      });
      expect(
        existsSync(
          platform === "darwin"
            ? plistPath(nonInteractive.s)
            : launcherPath(nonInteractive.s),
        ),
      ).toBe(false);

      // Interactive confirmation settles and completes install in the same call!
      const ask = vi.fn(async () => true);
      const interactive = makeFakeAutostart(dir, stateHome, { platform, ask });
      const ok =
        platform === "darwin"
          ? await configureLaunchAgent(interactive.s, "install")
          : await configureLoginRun(interactive.s, "install");
      expect(ok.status).toBe("started");
      expect(ask).toHaveBeenCalledTimes(1);
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(false);
    }
  });

  it("15. Direct prepareWorkbenchForStart & GatewayStore.acquire refuse unresolved stopSettlement / stopFailure", async () => {
    const dir = makeTemp("hardening-start-guard-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const cfg = join(dir, "wb.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const input = makeGatewayInput(cfg, stateHome, agentDir, port);
    const store = new GatewayStore(cfg, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      input,
    ).registration;
    const foreign = await writeConsistentForeignProject(
      join(dir, "start-block-proj"),
      stateHome,
      "prev-box",
    );
    store.saveProject({
      id: hash(foreign.root),
      path: foreign.root,
      cwd: foreign.root,
      epoch: foreign.epoch,
    });
    store.release();
    const snap = store.readWithSnapshot()!;
    const init = createInitialStopSettlement(reg.epoch, [
      {
        id: hash(foreign.root),
        path: foreign.root,
        epoch: foreign.epoch,
        ownerMark: null,
      },
    ]);
    store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
      ...init,
      targets: init.targets.map((t) => ({
        ...t,
        settlement: "blocked" as const,
        block: {
          target: "project" as const,
          reason: "foreign-host" as const,
          pid: 44321,
          host: "prev-box",
        },
      })),
    });

    expect(() =>
      new GatewayStore(cfg, stateHome).acquire(
        `http://127.0.0.1:${port}`,
        "tok2",
        input,
      ),
    ).toThrow(/quarantine/);
    expect(
      await prepareWorkbenchForStart(
        store,
        undefined,
        "managed",
        async () => false,
      ),
    ).toMatchObject({ reason: "foreign-host", project: foreign.root });
    expect(
      await prepareWorkbenchForStart(
        store,
        undefined,
        "launch",
        async () => false,
      ),
    ).toMatchObject({ reason: "foreign-host", project: foreign.root });

    // Confirming interactively during direct `launch` resolves it and clears the gate!
    const ask = vi.fn(async () => true);
    expect(
      await prepareWorkbenchForStart(store, ask, "launch", async () => false),
    ).toBeUndefined();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(existsSync(foreign.c.path("owner.lock"))).toBe(false);
    const next = new GatewayStore(cfg, stateHome);
    next.acquire(`http://127.0.0.1:${port}`, "tok2", input);
    next.release();
  });

  it("16. P0-7: dead/stopped/successor-moved project with surviving old-epoch worker or delivery lock executes real shutdown and cleanup", async () => {
    const dir = makeTemp("hardening-p0-7-");
    const stateHome = join(dir, "state");
    mkdirSync(stateHome, { mode: 0o700 });

    // 16a: Dead project owner + real surviving worker -> inspect says reclaimable,
    // stopAssociatedProject MUST kill the real worker and remove owner.lock!
    {
      const projDir = join(dir, "dead-with-worker");
      mkdirSync(projDir);
      const c = new ServiceCoordination(projDir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("dead-worker"),
      });
      const epoch = lease.registration.epoch;
      // Mark owner dead (unused PID on this machine/boot)
      writeFileSync(
        c.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch,
          token: lease.registration.ownerToken,
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        c.path("registration.json"),
        encoded({
          ...lease.registration,
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        c.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: lease.checkout.token,
          runId: lease.checkout.runId,
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
          root: c.store.root,
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      const rv = c.registryView()!;
      writeFileSync(
        join(c.registryDirectory, "roots.json"),
        encoded({
          ...rv.value,
          entries: rv.value.entries.map((row) =>
            row.root === c.store.root ? { ...row, pid: 2147483645 } : row,
          ),
        }),
        { mode: 0o600 },
      );
      const worker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(c.files);
      mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
      writeFileSync(
        ledger.path(epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: worker.pid, started: worker.started }],
        }),
        { mode: 0o600 },
      );

      // Readonly inspect predicts reclaimable with 1 worker (and does NOT kill it!)
      const inspected = await inspectProjectAt(c, c.store.root, {
        expectedEpoch: epoch,
        responsive: async () => false,
      });
      expect(inspected).toMatchObject({
        status: "reclaimable",
        cause: "crash",
        workers: 1,
      });
      expect(isPidAlive(worker.pid)).toBe(true);

      // Actual stopAssociatedProject MUST kill the real worker and reclaim owner.lock!
      const failure = await stopAssociatedProject(
        {
          id: hash(c.store.root),
          path: c.store.root,
          cwd: c.store.root,
          epoch,
        },
        stateHome,
        { responsive: async () => false },
      );
      expect(failure).toBeUndefined();
      expect(isPidAlive(worker.pid)).toBe(false);
      expect(existsSync(c.path("owner.lock"))).toBe(false);
      expect(existsSync(ledger.path(epoch))).toBe(false);
    }

    // 16b: Project moved to a LIVE successor epoch B, while old epoch A STILL has
    // a real surviving worker + old delivery lock -> cleans A without touching B!
    {
      const projDir = join(dir, "successor-with-old-residuals");
      const successor = await startCustomProjectOwner(
        projDir,
        stateHome,
        "accept-stop",
      );
      const oldEpoch = randomUUID();
      const oldWorker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(successor.c.files);
      mkdirSync(dirname(ledger.path(oldEpoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        ledger.path(oldEpoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch: oldEpoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: oldWorker.pid, started: oldWorker.started }],
        }),
        { mode: 0o600 },
      );
      const oldDelivery = writeDeliveryResourceLock(successor.c, {
        root: successor.root,
        epoch: oldEpoch,
        resource: "/tmp/old-repo-lock",
        holder: {
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        },
      });

      const failure = await stopAssociatedProject(
        {
          id: hash(successor.root),
          path: successor.root,
          cwd: successor.root,
          epoch: oldEpoch,
        },
        stateHome,
        { responsive: async () => false },
      );
      expect(failure).toBeUndefined();
      // Old epoch worker stopped and old delivery lock cleaned, successor untouched!
      expect(isPidAlive(oldWorker.pid)).toBe(false);
      expect(existsSync(oldDelivery.sharedPath)).toBe(false);
      expect(successor.stopCalls()).toBe(0);
      expect(successor.c.localAccess().epoch).toBe(successor.epoch);
    }

    // 16c: Corrupt worker ledger for old epoch refuses settlement with workers-running!
    {
      const projDir = join(dir, "corrupt-ledger-old");
      mkdirSync(projDir);
      const c = new ServiceCoordination(projDir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("corrupt-old"),
      });
      const epoch = lease.registration.epoch;
      lease.release();
      const ledger = new ProcessLedger(c.files);
      mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
      writeFileSync(ledger.path(epoch), "{corrupt-ledger", { mode: 0o600 });
      const failure = await stopAssociatedProject(
        {
          id: hash(c.store.root),
          path: c.store.root,
          cwd: c.store.root,
          epoch,
        },
        stateHome,
        { responsive: async () => false },
      );
      expect(failure).toMatchObject({ reason: "workers-running" });
    }
  });

  it("17. status & status --verbose remain strictly readonly: zero disk writes, zero owner starts, zero worker signals", async () => {
    const dir = makeTemp("hardening-status-ro-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const cfg = join(dir, "wb.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const store = new GatewayStore(cfg, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      makeGatewayInput(cfg, stateHome, agentDir, port),
    ).registration;
    const foreign = await writeConsistentForeignProject(
      join(dir, "ro-foreign"),
      stateHome,
      "ro-remote",
    );
    store.saveProject({
      id: hash(foreign.root),
      path: foreign.root,
      cwd: foreign.root,
      epoch: foreign.epoch,
    });
    store.release();
    const snap = store.readWithSnapshot()!;
    const init = createInitialStopSettlement(reg.epoch, [
      {
        id: hash(foreign.root),
        path: foreign.root,
        epoch: foreign.epoch,
        ownerMark: null,
      },
    ]);
    store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
      ...init,
      targets: init.targets.map((t) => ({
        ...t,
        settlement: "blocked" as const,
        block: {
          target: "project" as const,
          reason: "foreign-host" as const,
          pid: 44321,
          host: "ro-remote",
        },
      })),
    });
    // Also set up a crashed dead project with a live worker -> status must NOT kill it!
    const deadDir = join(dir, "ro-dead-worker");
    mkdirSync(deadDir);
    const dc = new ServiceCoordination(deadDir, stateHome);
    const dl = dc.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${await unusedPort()}`,
      policyIdentity: hash("ro-dead"),
    });
    const sleeper = spawnOwnedSleeper();
    const ledger = new ProcessLedger(dc.files);
    mkdirSync(dirname(ledger.path(dl.registration.epoch)), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(
      ledger.path(dl.registration.epoch),
      encoded({
        schema: "cadence-process-ledger/1",
        epoch: dl.registration.epoch,
        host: hostname(),
        machine: machineId(),
        boot: bootId(),
        restart: false,
        workers: [{ pid: sleeper.pid, started: sleeper.started }],
      }),
      { mode: 0o600 },
    );

    const beforeTree = snapshotTree(stateHome);
    const plain = store.inspect();
    const verbose = await statusDetails({
      serverConfig: cfg,
      stateHome,
      agentDir,
    });
    await serviceStatus(store);
    await inspectWorkbench(store, { responsive: async () => false });
    await inspectProjectAt(dc, dc.store.root, {
      responsive: async () => false,
    });
    const afterTree = snapshotTree(stateHome);

    expect(afterTree).toEqual(beforeTree);
    expect(isPidAlive(sleeper.pid)).toBe(true);
    expect(plain.diagnosis?.reason).toBe("foreign-host");
    expect(verbose.status).toBe("attention");
    expect(verbose.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "Workbench",
          status: "blocked",
          reason: "foreign-host",
        }),
      ]),
    );
  });

  it("18. Scale & capacity: 128 deduplicated long-path associated targets fit under budget; 129 fails closed", async () => {
    const dir = makeTemp("hardening-128-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const cfg = join(dir, "wb.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const store = new GatewayStore(cfg, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      makeGatewayInput(cfg, stateHome, agentDir, port),
    ).registration;
    store.release();

    const longSegment = "segment-".repeat(25);
    const targets = Array.from({ length: 128 }, (_, i) => {
      const p = `/workspace/${longSegment}/project-${String(i).padStart(3, "0")}`;
      return {
        id: hash(p),
        path: p,
        epoch: randomUUID(),
        ownerMark: {
          pid: 10000 + i,
          host: "workstation.example.internal",
          machine: "machine-guid-0123456789abcdef0123456789abcdef",
          boot: "boot-id-0123456789abcdef0123456789abcdef",
          started: "2026-12-23T00:00:00.000Z",
        },
      };
    });
    // Include duplicates of the first 10 targets -> deduplicated cleanly to 128!
    const withDupes = [...targets, ...targets.slice(0, 10)];
    const record = createInitialStopSettlement(reg.epoch, withDupes);
    expect(record.targets).toHaveLength(128);
    const rawBytes = Buffer.byteLength(encoded(record), "utf8");
    expect(rawBytes).toBeLessThan(STOP_SETTLEMENT_BYTES);

    const snap = store.readWithSnapshot()!;
    const attached = store.attachStoppedSettlement(
      reg.epoch,
      snap.snapshot,
      record,
    );
    expect(attached).not.toBeNull();
    // gateway.json stays compact (well under 16 KiB)!
    expect(statSync(store.path("gateway.json")).size).toBeLessThan(16384);

    // 129 distinct targets MUST fail closed!
    const tooMany = [
      ...targets,
      {
        id: hash("/workspace/overflow-129"),
        path: "/workspace/overflow-129",
        epoch: randomUUID(),
        ownerMark: null,
      },
    ];
    expect(() => createInitialStopSettlement(reg.epoch, tooMany)).toThrow(
      /invalid/,
    );
  });

  it("19. P0-5: unified state-conflict across ALL entries + legitimate non-conflict crash-window and legacy controls", async () => {
    const dir = makeTemp("hardening-p0-5-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    const projDir = join(dir, "conflict-proj");
    mkdirSync(projDir);
    const c = new ServiceCoordination(projDir, stateHome);
    const lease = c.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${await unusedPort()}`,
      policyIdentity: hash("conflict-test"),
    });
    const epochA = randomUUID();
    const epochB = lease.registration.epoch;
    // owner.lock points to epoch A; registration.json points to epoch B (unprovable old-machine state)
    writeFileSync(
      c.path("owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch: epochA,
        token: lease.registration.ownerToken,
        pid: 46100,
        host: "old-machine",
        machine: null,
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    const { machine: _m, ...regBase } = lease.registration;
    writeFileSync(
      c.path("registration.json"),
      encoded({
        ...regBase,
        epoch: epochB,
        pid: 46100,
        host: "old-machine",
        machine: null,
        phase: "idle",
      }),
      { mode: 0o600 },
    );
    const originalLock = readFileSync(c.path("owner.lock"), "utf8");
    const askAlwaysYes = vi.fn(async () => true);

    // 1. inspectProjectEpoch
    expect(inspectProjectEpoch(c, c.store.root)).toMatchObject({
      kind: "conflict",
    });
    // 2. Direct prepareOwner ("launch")
    expect(
      await prepareOwner(c, askAlwaysYes, "launch", async () => false),
    ).toMatchObject({ status: "blocked", reason: "state-conflict" });
    // 3. Pi native prepareOwner ("native")
    expect(
      await prepareOwner(c, askAlwaysYes, "native", async () => false),
    ).toMatchObject({ status: "blocked", reason: "state-conflict" });
    // 4. Background healProject
    expect(
      await healProject(c, { responsive: async () => false }),
    ).toMatchObject({ status: "blocked", reason: "state-conflict" });
    // 5. Direct CLI stopOwner
    expect(
      await createOwnerControl(stateHome, {
        ask: askAlwaysYes,
        responsive: async () => false,
      }).stopOwner(projDir),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "state-conflict" },
    });
    // 6. Associated project stop
    expect(
      await stopAssociatedProject(
        {
          id: hash(c.store.root),
          path: c.store.root,
          cwd: c.store.root,
          epoch: epochB,
        },
        stateHome,
        { ask: askAlwaysYes, responsive: async () => false },
      ),
    ).toMatchObject({ reason: "state-conflict" });
    // 7. Service manager admission (Linux user)
    const mgr = makeFakeAutostart(dir, stateHome, {
      platform: "linux",
      scope: "user",
      ask: askAlwaysYes,
    });
    expect(await configureAutostart(mgr.s, "install", projDir)).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "state-conflict" },
    });
    // 8. Account RegistryHealer.sweep()
    await new RegistryHealer(c).sweep({ responsive: async () => false });
    // 9. status --verbose
    const details = await statusDetails({
      workspace: projDir,
      stateHome,
      agentDir,
    });
    expect(details.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "blocked",
          reason: "state-conflict",
        }),
      ]),
    );
    // Across ALL 9 entry points: ask NEVER called, owner.lock untouched!
    expect(askAlwaysYes).toHaveBeenCalledTimes(0);
    expect(readFileSync(c.path("owner.lock"), "utf8")).toBe(originalLock);

    // Control A: Legitimate acquire/release crash window (dead owner.lock epoch A +
    // older phase="stopped" registration.json epoch B) is NOT a conflict -> auto-heals!
    const winDir = join(dir, "crash-window");
    mkdirSync(winDir);
    const wc = new ServiceCoordination(winDir, stateHome);
    const wLease = wc.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${await unusedPort()}`,
      policyIdentity: hash("win"),
    });
    wLease.release();
    // Write a dead owner.lock for a newer interrupted acquire epoch while registration.json is stopped
    writeFileSync(
      wc.path("owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch: randomUUID(),
        token: randomUUID(),
        pid: 2147483645,
        host: hostname(),
        machine: machineId(),
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    expect(
      await healProject(wc, { responsive: async () => false }),
    ).toMatchObject({ status: "healed" });
    expect(existsSync(wc.path("owner.lock"))).toBe(false);

    // Control B: Legacy record missing optional machine/boot/started (consistent epoch/pid/host)
    // is confirmable foreign-host, NOT blocked as state-conflict!
    const legDir = join(dir, "legacy-consistent");
    const leg = await writeConsistentForeignProject(
      legDir,
      stateHome,
      "legacy-box",
      47001,
    );
    const askLeg = vi.fn(async () => true);
    expect(
      await prepareOwner(leg.c, askLeg, "launch", async () => false),
    ).toBeUndefined();
    expect(askLeg).toHaveBeenCalledTimes(1);
  });

  it("20. No duplicate Stop POST for accepted-pending requests across workbench retry and direct stop --workspace", async () => {
    const dir = makeTemp("hardening-no-dup-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const cfg = join(dir, "wb.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    const store = new GatewayStore(cfg, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      makeGatewayInput(cfg, stateHome, agentDir, port),
    ).registration;
    const slowOwner = await startCustomProjectOwner(
      join(dir, "slow-close"),
      stateHome,
      "accept-never-close",
    );
    store.saveProject({
      id: hash(slowOwner.root),
      path: slowOwner.root,
      cwd: slowOwner.root,
      epoch: slowOwner.epoch,
    });
    store.release();
    const snap = store.readWithSnapshot()!;
    const init = createInitialStopSettlement(reg.epoch, [
      {
        id: hash(slowOwner.root),
        path: slowOwner.root,
        epoch: slowOwner.epoch,
        ownerMark: selfMark(),
      },
    ]);
    // Persist as already `accepted` + `awaiting-close` (as recorded after a previous Stop accepted timeout)
    store.attachStoppedSettlement(reg.epoch, snap.snapshot, {
      ...init,
      targets: [
        {
          ...init.targets[0],
          request: "accepted" as const,
          settlement: "awaiting-close" as const,
          settlementVia: null,
          block: {
            target: "project" as const,
            reason: "stop-unconfirmed" as const,
            pid: null,
          },
        },
      ],
    });

    // Workbench retry MUST NOT resend Stop POST to slowOwner!
    const wbRetry = await createOwnerControl(stateHome, {
      ask: async () => true,
      responsive: async () => false,
    }).stopOwner(null, cfg);
    expect(wbRetry).toMatchObject({ status: "unconfirmed" });
    expect(slowOwner.stopCalls()).toBe(0);

    // Direct CLI `stopOwner(slowOwner.root)` sees pending accepted settlement and ALSO sends 0 Stop POSTs!
    // Release slowOwner right after 30ms so the direct wait finishes quickly!
    setTimeout(() => slowOwner.releaseOnly(), 30);
    const directRes = await createOwnerControl(stateHome, {
      responsive: async () => false,
    }).stopOwner(slowOwner.root);
    expect(directRes).toBe("stopped");
    expect(slowOwner.stopCalls()).toBe(0);

    // Now subsequent workbench Stop sees slowOwner cleanly closed, preserves `request: "accepted"`, and clears!
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(null, cfg),
    ).toBe("stopped");
    expect(slowOwner.stopCalls()).toBe(0);
    const histFiles = readdirSync(store.path("stop-history-v1"));
    expect(histFiles.length).toBe(1);
    const hist = JSON.parse(
      readFileSync(store.path(`stop-history-v1/${histFiles[0]}`), "utf8"),
    ) as StopSettlementRecord;
    expect(hist.targets[0].request).toBe("accepted");
    expect(hist.targets[0].settlementVia).toBe("independently-verified");
  });

  it("21. P0-A: unscoped start/heal/sweep, stopped workbench & direct live stop all inspect and clean residual workers", async () => {
    const dir = makeTemp("hardening-p0-a-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    // 1. Stopped project (no locks, phase="stopped") with 1 live local worker in process-ledger-v1:
    //    unscoped prepareOwner / healProject MUST inspect, kill the real worker, and delete the ledger!
    {
      const projDir = join(dir, "stopped-with-worker");
      mkdirSync(projDir);
      const c = new ServiceCoordination(projDir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("p0a-stopped-worker"),
      });
      const epoch = lease.registration.epoch;
      lease.release();
      const worker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(c.files);
      mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
      writeFileSync(
        ledger.path(epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: worker.pid, started: worker.started }],
        }),
        { mode: 0o600 },
      );

      // Unscoped inspectProjectAt (NO expectedEpoch!) MUST see reclaimable with 1 worker!
      expect(
        await inspectProjectAt(c, c.store.root, {
          responsive: async () => false,
        }),
      ).toMatchObject({ status: "reclaimable", workers: 1 });
      // Account-wide RegistryHealer.sweep() ALSO discovers & kills stopped-epoch workers!
      const sweepWorker = spawnOwnedSleeper();
      const sweepDir = join(dir, "stopped-sweep-worker");
      mkdirSync(sweepDir);
      const sc = new ServiceCoordination(sweepDir, stateHome);
      const sLease = sc.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("p0a-sweep-worker"),
      });
      const sEpoch = sLease.registration.epoch;
      sLease.release();
      writeFileSync(
        ledger.path(sEpoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch: sEpoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: sweepWorker.pid, started: sweepWorker.started }],
        }),
        { mode: 0o600 },
      );
      const swept = await new RegistryHealer(sc).sweep();
      expect(swept.some((r) => r.status === "healed")).toBe(true);
      expect(isPidAlive(sweepWorker.pid)).toBe(false);
      expect(existsSync(ledger.path(sEpoch))).toBe(false);

      // Re-create first project's worker to verify prepareOwner also cleans it directly!
      const worker2 = spawnOwnedSleeper();
      writeFileSync(
        ledger.path(epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: worker2.pid, started: worker2.started }],
        }),
        { mode: 0o600 },
      );
      // prepareOwner (direct start / project open / Pi path) kills the real worker and deletes ledger!
      expect(
        await prepareOwner(c, undefined, "launch", async () => false),
      ).toBeUndefined();
      expect(isPidAlive(worker.pid)).toBe(false);
      expect(isPidAlive(worker2.pid)).toBe(false);
      expect(existsSync(ledger.path(epoch))).toBe(false);
    }

    // 2. Stopped project with stale EMPTY ledger -> healProject cleans it up (never leaks forever!)
    {
      const projDir = join(dir, "stopped-empty-ledger");
      mkdirSync(projDir);
      const c = new ServiceCoordination(projDir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("p0a-empty-ledger"),
      });
      const epoch = lease.registration.epoch;
      lease.release();
      const ledger = new ProcessLedger(c.files);
      mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
      writeFileSync(
        ledger.path(epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [],
        }),
        { mode: 0o600 },
      );
      expect(
        await healProject(c, { responsive: async () => false }),
      ).toMatchObject({ status: "healed" });
      expect(existsSync(ledger.path(epoch))).toBe(false);
    }

    // 3. Stopped project with CORRUPT ledger -> prepareOwner & inactive Linux service refuse with workers-running!
    {
      const projDir = join(dir, "stopped-corrupt-ledger");
      mkdirSync(projDir);
      const c = new ServiceCoordination(projDir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("p0a-corrupt-ledger"),
      });
      const epoch = lease.registration.epoch;
      lease.release();
      const ledger = new ProcessLedger(c.files);
      mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
      writeFileSync(ledger.path(epoch), "{corrupt", { mode: 0o600 });

      expect(
        await prepareOwner(
          c,
          async () => true,
          "launch",
          async () => false,
        ),
      ).toMatchObject({ status: "blocked", reason: "workers-running" });

      const mgr = makeFakeAutostart(dir, stateHome, {
        platform: "linux",
        scope: "user",
        activeText: "inactive",
      });
      const cfg = serverConfigPath(dir);
      ensureServerConfig(dir, { port: await unusedPort() });
      const unitFile = unitPath(mgr.s);
      mkdirSync(dirname(unitFile), { recursive: true });
      writeFileSync(
        unitFile,
        `# Generated by @abelxiaoxing/cadence\n[Service]\nWorkingDirectory=${c.store.root}\nExecStart=/usr/bin/node /cli start --workspace ${c.store.root} --server-config ${cfg}\n`,
      );
      expect(await stopAutostart(mgr.s)).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "workers-running" },
      });
      expect(await removeAutostart(mgr.s)).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "workers-running" },
      });
      expect(existsSync(unitFile)).toBe(true);
    }

    // 4. Stopped Workbench (no gateway.lock, phase="stopped") with 1 live preview worker ->
    //    inspectWorkbench sees reclaimable; prepareWorkbenchForStart kills the real preview worker!
    {
      const cfg = join(dir, "wb-stopped-worker.env");
      const port = await unusedPort();
      const store = new GatewayStore(cfg, stateHome);
      const reg = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        makeGatewayInput(cfg, stateHome, agentDir, port),
      ).registration;
      store.release();
      const previewWorker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(store.files);
      mkdirSync(dirname(ledger.path(reg.epoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        ledger.path(reg.epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch: reg.epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: previewWorker.pid, started: previewWorker.started }],
        }),
        { mode: 0o600 },
      );

      expect(
        await inspectWorkbench(store, { responsive: async () => false }),
      ).toMatchObject({ status: "reclaimable", workers: 1 });
      expect(
        await prepareWorkbenchForStart(
          store,
          undefined,
          "managed",
          async () => false,
        ),
      ).toBeUndefined();
      expect(isPidAlive(previewWorker.pid)).toBe(false);
      expect(existsSync(ledger.path(reg.epoch))).toBe(false);
    }

    // 5. Live project Owner accepts Stop and writes phase="stopped", while 1 real worker
    //    stays alive in ledger -> direct stopOwner & CLI stop MUST kill worker before returning "stopped"!
    {
      const projDir = join(dir, "live-stop-leftover-worker");
      const owner = await startCustomProjectOwner(
        projDir,
        stateHome,
        "accept-stop",
      );
      const worker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(owner.c.files);
      mkdirSync(dirname(ledger.path(owner.epoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        ledger.path(owner.epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch: owner.epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: worker.pid, started: worker.started }],
        }),
        { mode: 0o600 },
      );

      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(owner.root),
      ).toBe("stopped");
      expect(isPidAlive(worker.pid)).toBe(false);
      expect(existsSync(ledger.path(owner.epoch))).toBe(false);
    }

    // 6. Live project Owner accepts Stop and releases lease, while its ledger is CORRUPT ->
    //    direct stop MUST refuse with workers-running instead of reporting "stopped"!
    {
      const projDir = join(dir, "live-stop-corrupt-ledger");
      const owner = await startCustomProjectOwner(
        projDir,
        stateHome,
        "accept-stop",
      );
      const ledger = new ProcessLedger(owner.c.files);
      mkdirSync(dirname(ledger.path(owner.epoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(ledger.path(owner.epoch), "{corrupt-live", { mode: 0o600 });
      const errMute = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      let res: unknown;
      try {
        res = await stopProjectFromTerminal(
          owner.root,
          stateHome,
          undefined,
          {},
          async () => false,
        );
      } finally {
        errMute.mockRestore();
      }
      expect(res).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "workers-running" },
      });
      expect(existsSync(ledger.path(owner.epoch))).toBe(true);
    }
  });

  it("22. P0-B: takeover never skips local same-boot workers or corrupt ledgers; delivery grant is decoupled; prompt is truthful", async () => {
    const dir = makeTemp("hardening-p0-b-");
    const stateHome = join(dir, "state");
    mkdirSync(stateHome, { mode: 0o700 });

    // Scenario 1: foreign-host primary lock + local same-boot live worker in ledger ->
    // prompt MUST disclose stopping local worker (NOT "without signaling any process"),
    // and confirming ACTUALLY kills the real local worker before releasing locks!
    {
      const foreign = await writeConsistentForeignProject(
        join(dir, "foreign-with-local-worker"),
        stateHome,
        "renamed-host",
        48101,
      );
      const worker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(foreign.c.files);
      mkdirSync(dirname(ledger.path(foreign.epoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        ledger.path(foreign.epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch: foreign.epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: worker.pid, started: worker.started }],
        }),
        { mode: 0o600 },
      );

      const prompts: string[] = [];
      const ask = vi.fn(async (q: string) => {
        prompts.push(q);
        return true;
      });
      expect(
        await prepareOwner(foreign.c, ask, "launch", async () => false),
      ).toBeUndefined();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(prompts[0]).toContain("local");
      expect(prompts[0]).toContain("stop");
      expect(prompts[0]).not.toContain("without signaling any process");
      // Real local worker WAS stopped and locks/ledger cleaned!
      expect(isPidAlive(worker.pid)).toBe(false);
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(false);
      expect(existsSync(ledger.path(foreign.epoch))).toBe(false);
    }

    // Scenario 2: dead local owner + live local worker + mismatched shared delivery lock ->
    // delivery grant is decoupled from owner take-over, prompt discloses stopping local worker,
    // and confirming ACTUALLY kills the real local worker!
    {
      const projDir = join(dir, "dead-owner-delivery-worker");
      mkdirSync(projDir);
      const c = new ServiceCoordination(projDir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("p0b-delivery"),
      });
      const epoch = lease.registration.epoch;
      // Dead local owner (unused PID on this machine/boot)
      writeFileSync(
        c.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch,
          token: lease.registration.ownerToken,
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        c.path("registration.json"),
        encoded({
          ...lease.registration,
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        c.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: lease.checkout.token,
          runId: lease.checkout.runId,
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
          root: c.store.root,
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      const rv = c.registryView()!;
      writeFileSync(
        join(c.registryDirectory, "roots.json"),
        encoded({
          ...rv.value,
          entries: rv.value.entries.map((row) =>
            row.root === c.store.root ? { ...row, pid: 2147483645 } : row,
          ),
        }),
        { mode: 0o600 },
      );
      // Mismatched shared delivery lock triggers `deliveryRequiresGrant` (holder-unknown)
      const delivery = writeDeliveryResourceLock(c, {
        root: c.store.root,
        epoch,
        resource: "/tmp/p0b-shared-repo",
        holder: {
          pid: 2147483645,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        },
      });
      // Replace shared lock bytes with corrupt JSON so `deliveryRequiresGrant` requires confirmation
      writeFileSync(delivery.sharedPath, "{corrupt-shared", { mode: 0o600 });

      const worker = spawnOwnedSleeper();
      const ledger = new ProcessLedger(c.files);
      mkdirSync(dirname(ledger.path(epoch)), { recursive: true, mode: 0o700 });
      writeFileSync(
        ledger.path(epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          restart: false,
          workers: [{ pid: worker.pid, started: worker.started }],
        }),
        { mode: 0o600 },
      );

      const prompts: string[] = [];
      const ask = vi.fn(async (q: string) => {
        prompts.push(q);
        return true;
      });
      expect(
        await prepareOwner(c, ask, "launch", async () => false),
      ).toBeUndefined();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(prompts[0]).toContain("local background worker");
      expect(prompts[0]).not.toContain("without signaling");
      // Real local worker WAS killed, shared lock & owner lock & ledger removed!
      expect(isPidAlive(worker.pid)).toBe(false);
      expect(existsSync(delivery.sharedPath)).toBe(false);
      expect(existsSync(c.path("owner.lock"))).toBe(false);
      expect(existsSync(ledger.path(epoch))).toBe(false);
    }

    // Scenario 3: foreign-host primary lock + CORRUPT ledger -> hard block `workers-running`, 0 prompts!
    {
      const foreign = await writeConsistentForeignProject(
        join(dir, "foreign-corrupt-ledger"),
        stateHome,
        "other-box",
        48202,
      );
      const ledger = new ProcessLedger(foreign.c.files);
      mkdirSync(dirname(ledger.path(foreign.epoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(ledger.path(foreign.epoch), "{corrupt", { mode: 0o600 });
      const ask = vi.fn(async () => true);
      expect(
        await prepareOwner(foreign.c, ask, "launch", async () => false),
      ).toMatchObject({ status: "blocked", reason: "workers-running" });
      expect(ask).toHaveBeenCalledTimes(0);
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(true);
      expect(existsSync(ledger.path(foreign.epoch))).toBe(true);
    }

    // Scenario 4: foreign-host primary lock + genuinely foreign-host worker ledger (with local PID) ->
    // prompt discloses foreign worker records + "without signaling any process", archives ledger, NEVER signals local PID!
    {
      const foreign = await writeConsistentForeignProject(
        join(dir, "foreign-with-foreign-worker"),
        stateHome,
        "remote-ws",
        48303,
      );
      const localDecoy = spawnOwnedSleeper();
      const ledger = new ProcessLedger(foreign.c.files);
      mkdirSync(dirname(ledger.path(foreign.epoch)), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        ledger.path(foreign.epoch),
        encoded({
          schema: "cadence-process-ledger/1",
          epoch: foreign.epoch,
          host: "remote-ws",
          machine: null,
          boot: "remote-boot",
          restart: false,
          workers: [{ pid: localDecoy.pid, started: localDecoy.started }],
        }),
        { mode: 0o600 },
      );
      const prompts: string[] = [];
      const ask = vi.fn(async (q: string) => {
        prompts.push(q);
        return true;
      });
      expect(
        await prepareOwner(foreign.c, ask, "launch", async () => false),
      ).toBeUndefined();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(prompts[0]).toContain("recorded background worker");
      expect(prompts[0]).toContain("without signaling any process");
      expect(isPidAlive(localDecoy.pid)).toBe(true);
      expect(existsSync(foreign.c.path("owner.lock"))).toBe(false);
    }
  });

  it("23. P0-C: deleted/corrupted stop-settlement blocks direct stop --workspace, and cross-workbench stop never resends unknown Stop POST", async () => {
    const dir = makeTemp("hardening-p0-c-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    const owner = await startCustomProjectOwner(
      join(dir, "shared-proj"),
      stateHome,
      "drop-stay-alive",
    );

    // Workbench 1 stops `owner` -> ack lost -> 1 Stop POST, WB1 records request: "unknown"
    const cfg1 = join(dir, "wb1.env");
    const port1 = await unusedPort();
    const store1 = new GatewayStore(cfg1, stateHome);
    const reg1 = store1.acquire(
      `http://127.0.0.1:${port1}`,
      "tok1",
      makeGatewayInput(cfg1, stateHome, agentDir, port1),
    ).registration;
    store1.saveProject({
      id: hash(owner.root),
      path: owner.root,
      cwd: owner.root,
      epoch: owner.epoch,
    });
    const joined1 = await runLiveGatewayProjectStops(
      store1,
      reg1.epoch,
      store1.associatedProjects(),
      stateHome,
      undefined,
      async () => false,
    );
    store1.release(joined1.failure, joined1.settlementRef);
    expect(owner.stopCalls()).toBe(1);
    const settlePath1 = store1.path(stopSettlementRelativePath(reg1.epoch));
    const originalSettleBytes = readFileSync(settlePath1, "utf8");

    // 1. Cross-workbench sequential Stop (WB2 in same stateHome, ZERO file corruption!):
    //    WB2 MUST see WB1's pending `unknown` Stop and send ZERO extra Stop POSTs!
    const cfg2 = join(dir, "wb2.env");
    const port2 = await unusedPort();
    const store2 = new GatewayStore(cfg2, stateHome);
    const reg2 = store2.acquire(
      `http://127.0.0.1:${port2}`,
      "tok2",
      makeGatewayInput(cfg2, stateHome, agentDir, port2),
    ).registration;
    store2.saveProject({
      id: hash(owner.root),
      path: owner.root,
      cwd: owner.root,
      epoch: owner.epoch,
    });
    const joined2 = await runLiveGatewayProjectStops(
      store2,
      reg2.epoch,
      store2.associatedProjects(),
      stateHome,
      undefined,
      async () => false,
    );
    store2.release(joined2.failure, joined2.settlementRef);
    expect(joined2.failure?.reason).toBe("stop-unconfirmed");
    // Owner STILL received only 1 Stop POST total (NOT 2)!
    expect(owner.stopCalls()).toBe(1);

    // 2. Delete WB1's stop-settlement file -> direct non-interactive `stop --workspace`
    //    MUST fail closed with `associations-unreadable` + non-empty stderr + ZERO new Stop POST!
    rmSync(settlePath1, { force: true });
    let stderrDeleted = "";
    const errSpy1 = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        stderrDeleted += String(chunk);
        return true;
      });
    let resDeleted: unknown;
    try {
      resDeleted = await stopProjectFromTerminal(
        owner.root,
        stateHome,
        undefined,
        {},
        async () => false,
      );
    } finally {
      errSpy1.mockRestore();
    }
    expect(resDeleted).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(stderrDeleted.length).toBeGreaterThan(0);
    expect(owner.stopCalls()).toBe(1);

    // 3. Corrupt WB1's stop-settlement file -> still fail closed with ZERO new Stop POST!
    writeFileSync(settlePath1, "{corrupt-settlement", { mode: 0o600 });
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(owner.stopCalls()).toBe(1);

    // 4. Delete BOTH WB1's projects/ dir AND stop-settlement file -> still fail closed!
    rmSync(store1.path("projects"), { recursive: true, force: true });
    rmSync(settlePath1, { force: true });
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(owner.stopCalls()).toBe(1);

    // Restore file so cleanup stays clean
    writeFileSync(settlePath1, originalSettleBytes, { mode: 0o600 });
  });

  it("24. P1-D: non-TTY prepareWorkbenchForStart(terminalConfirmation) and --foreground workbench start stay strictly unattended", async () => {
    const dir = makeTemp("hardening-p1-d-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    const cfg = join(dir, "wb.env");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });
    const port = await unusedPort();
    writeFileSync(
      cfg,
      `CADENCE_PORT=${port}\nCADENCE_TOKEN=p1d-token-0123456789abcdef\n`,
      { mode: 0o600 },
    );
    const store = new GatewayStore(cfg, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "p1d-token-0123456789abcdef",
      makeGatewayInput(cfg, stateHome, agentDir, port),
    ).registration;
    // Project lost Stop ack and then released cleanly to phase="stopped"
    const owner = await startCustomProjectOwner(
      join(dir, "lost-then-stopped"),
      stateHome,
      "drop-after-release",
    );
    store.saveProject({
      id: hash(owner.root),
      path: owner.root,
      cwd: owner.root,
      epoch: owner.epoch,
    });
    const joined = await runLiveGatewayProjectStops(
      store,
      reg.epoch,
      store.associatedProjects(),
      stateHome,
      undefined,
      async () => false,
    );
    store.release(joined.failure, joined.settlementRef);
    const settlePath = store.path(stopSettlementRelativePath(reg.epoch));
    expect(existsSync(settlePath)).toBe(true);

    // 1. managed unattended mode refuses & retains settlement
    expect(
      await prepareWorkbenchForStart(
        store,
        undefined,
        "managed",
        async () => false,
      ),
    ).toMatchObject({ reason: "stop-unconfirmed" });
    expect(existsSync(settlePath)).toBe(true);

    // 2. Passing `terminalConfirmation` function reference in a non-TTY environment
    //    MUST NOT be mistaken for an interactive user operation!
    expect(
      await prepareWorkbenchForStart(
        store,
        terminalConfirmation,
        "launch",
        async () => false,
      ),
    ).toMatchObject({ reason: "stop-unconfirmed" });
    expect(existsSync(settlePath)).toBe(true);

    // 3. Full CLI `workbench start --foreground` (as invoked by systemd/launchd)
    //    MUST refuse and retain the settlement file!
    const prevExit = process.exitCode;
    let out = "";
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out += String(c);
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      process.exitCode = 0;
      await managementMain(
        [
          "workbench",
          "start",
          "--foreground",
          "--server-config",
          cfg,
          "--state-home",
          stateHome,
          "--agent-dir",
          agentDir,
        ],
        new URL("../src/service-host.mjs", import.meta.url),
      );
      expect(process.exitCode).not.toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        status: "refused",
        error: "quarantine",
      });
    } finally {
      process.exitCode = prevExit;
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
    expect(existsSync(settlePath)).toBe(true);
  });

  it("25. P2-E: non-epoch machine/boot conflict with live reachable HTTP owner yields consistent state-conflict across all status and stop paths", async () => {
    const dir = makeTemp("hardening-p2-e-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    // Start a real live, HTTP-reachable project owner
    const owner = await startCustomProjectOwner(
      join(dir, "live-machine-conflict"),
      stateHome,
      "accept-stop",
    );
    // Keep epoch/token/pid/host IDENTICAL, mutate ONLY `machine` in owner.lock -> conflict!
    const lockPath = owner.c.path("owner.lock");
    const lockData = JSON.parse(readFileSync(lockPath, "utf8"));
    writeFileSync(
      lockPath,
      encoded({ ...lockData, machine: "conflicting-machine-hash" }),
      { mode: 0o600 },
    );

    // 1. serviceStatus MUST NOT return alive!
    expect(await serviceStatus(owner.c)).toEqual({ status: "unavailable" });

    // 2. Plain status AND verbose status BOTH report top-level unavailable + state-conflict + exit 1!
    for (const verbose of [false, true]) {
      const prevExit = process.exitCode;
      const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        process.exitCode = 0;
        const rep = (await projectStatusReport(owner.root, verbose, {
          workspace: owner.root,
          stateHome,
          agentDir,
        })) as Record<string, unknown>;
        expect(process.exitCode).toBe(1);
        expect(rep.status).toBe("unavailable");
        expect(rep.diagnosis).toMatchObject({
          status: "blocked",
          reason: "state-conflict",
        });
        if (verbose) {
          expect((rep.details as { status: string }).status).toBe("attention");
        }
      } finally {
        process.exitCode = prevExit;
        errSpy.mockRestore();
      }
    }

    // 3. Direct stopOwner AND Workbench associated stop BOTH report state-conflict with ZERO Stop POSTs!
    expect(
      await createOwnerControl(stateHome, {
        ask: async () => true,
        responsive: async () => true,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "state-conflict" },
    });
    expect(
      await stopAssociatedProject(
        {
          id: hash(owner.root),
          path: owner.root,
          cwd: owner.root,
          epoch: owner.epoch,
        },
        stateHome,
        { ask: async () => true, responsive: async () => true },
      ),
    ).toMatchObject({ reason: "state-conflict" });
    expect(owner.stopCalls()).toBe(0);

    // 4. Same check for contradicting `boot` between owner.lock and checkout.lock!
    writeFileSync(
      lockPath,
      encoded({ ...lockData, boot: "conflicting-boot-id" }),
      { mode: 0o600 },
    );
    expect(await serviceStatus(owner.c)).toEqual({ status: "unavailable" });
    expect(
      await createOwnerControl(stateHome, {
        ask: async () => true,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "state-conflict" },
    });
    expect(owner.stopCalls()).toBe(0);

    // 5. Workbench non-epoch `machine` conflict between gateway.lock & active gateway.json
    const wbCfg = join(dir, "wb-conflict.env");
    const wbPort = await unusedPort();
    const wbStore = new GatewayStore(wbCfg, stateHome);
    wbStore.acquire(
      `http://127.0.0.1:${wbPort}`,
      "tok",
      makeGatewayInput(wbCfg, stateHome, agentDir, wbPort),
    );
    const gwLockPath = wbStore.path("gateway.lock");
    const gwLock = JSON.parse(readFileSync(gwLockPath, "utf8"));
    writeFileSync(
      gwLockPath,
      encoded({ ...gwLock, machine: "conflicting-wb-machine" }),
      { mode: 0o600 },
    );
    expect(wbStore.inspect().status).toBe("unavailable");
    const prevExit = process.exitCode;
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      process.exitCode = 0;
      const rep = (await statusReport(wbStore, false, {
        serverConfig: wbCfg,
        stateHome,
        agentDir,
      })) as Record<string, unknown>;
      expect(process.exitCode).toBe(1);
      expect(rep.status).toBe("unavailable");
      expect(rep.diagnosis).toMatchObject({ reason: "state-conflict" });
    } finally {
      process.exitCode = prevExit;
      errSpy.mockRestore();
    }
  });

  it("26. P0-C (real project.id format): mid-stop phase='stopping' crash (no stopFailure) and orphan corrupt settlement block direct stop --workspace", async () => {
    const dir = makeTemp("hardening-p0-c-realid-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    const owner = await startCustomProjectOwner(
      join(dir, "realid-proj"),
      stateHome,
      "drop-stay-alive",
    );
    // Use a subdirectory cwd AND the EXACT real project ID formula from gateway.ts:
    // `hash("directory\0" + directory)` (NOT `hash(root)`!).
    const subDir = join(owner.root, "packages", "app");
    mkdirSync(subDir, { recursive: true });
    const realProjectId = hash(`directory\0${subDir}`);
    expect(realProjectId).not.toBe(hash(owner.root));

    const cfg = join(dir, "wb-stopping-crash.env");
    const port = await unusedPort();
    const store = new GatewayStore(cfg, stateHome);
    const reg = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok-stopping",
      makeGatewayInput(cfg, stateHome, agentDir, port),
    ).registration;
    store.saveProject({
      id: realProjectId,
      path: owner.root,
      cwd: subDir,
      epoch: owner.epoch,
    });

    // Run live gateway project stops -> sends 1 Stop POST (dropped -> unknown),
    // sets gateway.json to phase: "stopping" with `stopSettlement` pointer, and
    // DO NOT call store.release() -> simulates Crash Points 3–7 with NO `stopFailure`!
    const joined = await runLiveGatewayProjectStops(
      store,
      reg.epoch,
      store.associatedProjects(),
      stateHome,
      undefined,
      async () => false,
    );
    expect(joined.failure?.reason).toBe("stop-unconfirmed");
    expect(owner.stopCalls()).toBe(1);
    const gwNow = store.read();
    expect(gwNow?.phase).toBe("stopping");
    expect(gwNow?.stopSettlement).toBeDefined();
    expect(gwNow?.stopFailure).toBeUndefined();

    const settlePath = store.path(stopSettlementRelativePath(reg.epoch));
    const originalSettleBytes = readFileSync(settlePath, "utf8");

    // 1. Control: intact settlement file while gateway is phase="stopping" -> blocked, 0 extra POSTs!
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unconfirmed",
      diagnosis: { reason: "stop-unconfirmed" },
    });
    expect(owner.stopCalls()).toBe(1);

    // 2. Corrupt settlement file while gateway is phase="stopping" (NO stopFailure!) ->
    //    MUST find `realProjectId` by scanning projects/ and block with `associations-unreadable` + non-empty stderr!
    writeFileSync(settlePath, "{corrupt-mid-stop", { mode: 0o600 });
    let errCorrupt = "";
    const spyCorrupt = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((c) => {
        errCorrupt += String(c);
        return true;
      });
    let resCorrupt: unknown;
    try {
      resCorrupt = await stopProjectFromTerminal(
        owner.root,
        stateHome,
        undefined,
        {},
        async () => false,
      );
    } finally {
      spyCorrupt.mockRestore();
    }
    expect(resCorrupt).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(errCorrupt.trim().length).toBeGreaterThan(0);
    expect(owner.stopCalls()).toBe(1);

    // 3. Delete settlement file while gateway is phase="stopping" (NO stopFailure!) ->
    //    MUST still block with `associations-unreadable` + 0 extra Stop POSTs!
    rmSync(settlePath, { force: true });
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(owner.stopCalls()).toBe(1);

    // 4. Orphan corrupt settlement file (NO gateway.json stopSettlement pointer, NO stopFailure) ->
    //    MUST still block with `associations-unreadable` + 0 extra Stop POSTs!
    const gwSnap = store.readWithSnapshot()!;
    const { stopSettlement: _dropRef, ...gwWithoutRef } = gwSnap.value;
    writeFileSync(store.path("gateway.json"), encoded(gwWithoutRef), {
      mode: 0o600,
    });
    writeFileSync(settlePath, "{corrupt-orphan", { mode: 0o600 });
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(owner.root),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
    expect(owner.stopCalls()).toBe(1);

    // 5. Control: transient `pending-<uuid>.json` temp files in projects/ and
    //    stop-settlement-v1/ (created during atomic PrivateFiles.replace) do NOT
    //    falsely poison an unrelated project!
    const pendingProjTmp = store.path(`projects/pending-${randomUUID()}.json`);
    const pendingSettleTmp = store.path(
      `stop-settlement-v1/pending-${randomUUID()}.json`,
    );
    writeFileSync(pendingProjTmp, '{"in":"flight"}', { mode: 0o600 });
    writeFileSync(pendingSettleTmp, '{"in":"flight"}', { mode: 0o600 });
    const unrelated = await startCustomProjectOwner(
      join(dir, "unrelated-proj"),
      stateHome,
      "accept-stop",
    );
    expect(
      await createOwnerControl(stateHome, {
        responsive: async () => false,
      }).stopOwner(unrelated.root),
    ).toBe("stopped");
    expect(unrelated.stopCalls()).toBe(1);
    rmSync(pendingProjTmp, { force: true });
    rmSync(pendingSettleTmp, { force: true });

    // Restore valid settlement bytes before cleanup
    writeFileSync(settlePath, originalSettleBytes, { mode: 0o600 });
  });

  it("27. P0-C (legacy stopFailure reasons): pre-dispatch foreign-host does not block direct/peer stop and clears cleanly; single stop-unconfirmed reports stop-unconfirmed (not associations-unreadable)", async () => {
    const dir = makeTemp("hardening-p0-c-legacy-");
    const stateHome = join(dir, "state");
    const agentDir = join(dir, "agent");
    mkdirSync(stateHome, { mode: 0o700 });
    mkdirSync(agentDir, { mode: 0o700 });

    // 1. Stopped WB1 has legacy single-project `stopFailure` with `reason: "foreign-host"` (NO stopSettlement).
    //    Project P is an active live HTTP owner -> direct stop --workspace MUST succeed (1 Stop POST),
    //    and subsequent WB1 stop MUST clear its old stopFailure cleanly!
    {
      const owner = await startCustomProjectOwner(
        join(dir, "legacy-foreign-proj"),
        stateHome,
        "accept-stop",
      );
      const realId = hash(`directory\0${owner.root}`);
      const cfg1 = join(dir, "wb-legacy-foreign.env");
      const port1 = await unusedPort();
      const store1 = new GatewayStore(cfg1, stateHome);
      const reg1 = store1.acquire(
        `http://127.0.0.1:${port1}`,
        "tok-lf",
        makeGatewayInput(cfg1, stateHome, agentDir, port1),
      ).registration;
      store1.saveProject({
        id: realId,
        path: owner.root,
        cwd: owner.root,
        epoch: owner.epoch,
      });
      store1.release({
        target: "project",
        project: owner.root,
        status: "blocked",
        reason: "foreign-host",
        pid: 44321,
        host: "old-laptop",
      });

      // Direct non-interactive stop --workspace succeeds and sends 1 Stop POST!
      const directRes = await stopProjectFromTerminal(
        owner.root,
        stateHome,
        undefined,
        {},
        async () => false,
      );
      expect(directRes).toEqual({ status: "stopped", epoch: owner.epoch });
      expect(owner.stopCalls()).toBe(1);

      // Subsequent WB1 stop sees P cleanly stopped and clears WB1's legacy stopFailure!
      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(null, cfg1),
      ).toBe("stopped");
      expect(store1.inspect()).toEqual({
        status: "stopped",
        epoch: reg1.epoch,
      });
    }

    // 2. Peer Workbench WB2 stopping project P while WB1 has legacy `foreign-host` (not-sent)
    //    MUST proceed cleanly and stop P (NOT blocked as associations-unreadable)!
    {
      const owner = await startCustomProjectOwner(
        join(dir, "peer-wb-proj"),
        stateHome,
        "accept-stop",
      );
      const realId = hash(`directory\0${owner.root}`);
      const cfg1 = join(dir, "wb1-peer.env");
      const p1 = await unusedPort();
      const st1 = new GatewayStore(cfg1, stateHome);
      st1.acquire(
        `http://127.0.0.1:${p1}`,
        "tok1",
        makeGatewayInput(cfg1, stateHome, agentDir, p1),
      );
      st1.saveProject({
        id: realId,
        path: owner.root,
        cwd: owner.root,
        epoch: owner.epoch,
      });
      st1.release({
        target: "project",
        project: owner.root,
        status: "blocked",
        reason: "foreign-host",
        pid: 44321,
        host: "old-laptop",
      });

      const cfg2 = join(dir, "wb2-peer.env");
      const p2 = await unusedPort();
      const st2 = new GatewayStore(cfg2, stateHome);
      const reg2 = st2.acquire(
        `http://127.0.0.1:${p2}`,
        "tok2",
        makeGatewayInput(cfg2, stateHome, agentDir, p2),
      ).registration;
      st2.saveProject({
        id: realId,
        path: owner.root,
        cwd: owner.root,
        epoch: owner.epoch,
      });
      const joined2 = await runLiveGatewayProjectStops(
        st2,
        reg2.epoch,
        st2.associatedProjects(),
        stateHome,
        undefined,
        async () => false,
      );
      st2.release(joined2.failure, joined2.settlementRef);
      expect(joined2.failure).toBeUndefined();
      expect(owner.stopCalls()).toBe(1);
    }

    // 3. Legacy single-project `stop-unconfirmed` (files intact, real project.id):
    //    reports `stop-unconfirmed` (NOT false `associations-unreadable`!) and sends 0 Stop POSTs;
    //    if `projects/` is then deleted -> turns into `associations-unreadable` (still 0 Stop POSTs)!
    //    AND if project moves to a new successor epoch, WB1's old epoch does NOT block stopping the successor!
    {
      const owner = await startCustomProjectOwner(
        join(dir, "legacy-unconfirmed-proj"),
        stateHome,
        "accept-stop",
      );
      const realId = hash(`directory\0${owner.root}`);
      const cfg = join(dir, "wb-legacy-unc.env");
      const port = await unusedPort();
      const store = new GatewayStore(cfg, stateHome);
      store.acquire(
        `http://127.0.0.1:${port}`,
        "tok-lu",
        makeGatewayInput(cfg, stateHome, agentDir, port),
      );
      store.saveProject({
        id: realId,
        path: owner.root,
        cwd: owner.root,
        epoch: owner.epoch,
      });
      store.release({
        target: "project",
        project: owner.root,
        status: "blocked",
        reason: "stop-unconfirmed",
        pid: null,
      });

      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(owner.root),
      ).toMatchObject({
        status: "unconfirmed",
        diagnosis: { reason: "stop-unconfirmed", project: owner.root },
      });
      expect(owner.stopCalls()).toBe(0);

      // Delete projects/ -> now genuinely missing evidence -> `associations-unreadable`, still 0 Stop POSTs!
      const savedProjBytes = readFileSync(
        store.path(`projects/${realId}.json`),
        "utf8",
      );
      rmSync(store.path("projects"), { recursive: true, force: true });
      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(owner.root),
      ).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "associations-unreadable" },
      });
      expect(owner.stopCalls()).toBe(0);

      // Restore projects/ with an OLDER epoch (simulating owner is now a fresh successor epoch) ->
      // stopping the live successor MUST succeed cleanly!
      mkdirSync(store.path("projects"), { recursive: true, mode: 0o700 });
      writeFileSync(
        store.path(`projects/${realId}.json`),
        encoded({
          ...JSON.parse(savedProjBytes),
          epoch: randomUUID(),
        }),
        { mode: 0o600 },
      );
      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(owner.root),
      ).toBe("stopped");
      expect(owner.stopCalls()).toBe(1);
    }

    // 4. Legacy multi-project `stopFailure` (`failedProjects: 2`, even when first reason is `foreign-host`) ->
    //    strictly fails closed as `associations-unreadable` (Decision 3 Scheme B), 0 Stop POSTs!
    {
      const owner = await startCustomProjectOwner(
        join(dir, "legacy-multi-proj"),
        stateHome,
        "accept-stop",
      );
      const realId = hash(`directory\0${owner.root}`);
      const cfg = join(dir, "wb-legacy-multi.env");
      const port = await unusedPort();
      const store = new GatewayStore(cfg, stateHome);
      store.acquire(
        `http://127.0.0.1:${port}`,
        "tok-lm",
        makeGatewayInput(cfg, stateHome, agentDir, port),
      );
      store.saveProject({
        id: realId,
        path: owner.root,
        cwd: owner.root,
        epoch: owner.epoch,
      });
      store.release({
        target: "project",
        project: owner.root,
        status: "blocked",
        reason: "foreign-host",
        pid: 44321,
        host: "old-box",
        failedProjects: 2,
      });
      expect(
        await createOwnerControl(stateHome, {
          responsive: async () => false,
        }).stopOwner(owner.root),
      ).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "associations-unreadable" },
      });
      expect(owner.stopCalls()).toBe(0);
    }
  });
});
