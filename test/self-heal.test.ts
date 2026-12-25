import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { HistoryFiles } from "../src/history/files.ts";
import { healHistory } from "../src/history/recovery.ts";
import { RetainedHistory } from "../src/history/retained.ts";
import { managementMain, openProjectDirectory } from "../src/service/cli.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { GatewayStore } from "../src/service/gateway-store.ts";
import * as liveness from "../src/service/liveness.ts";
import {
  bootId,
  hashMachineId,
  holderState,
  holderStatesAsync,
  machineId,
  machineRelation,
  parseLinuxMachineId,
  parseMacMachineUuid,
  parseWindowsBootId,
  parseWindowsFileTime,
  parseWindowsFileTimeBatch,
  parseWindowsMachineGuid,
  processStart,
  sameMachine,
  selfMark,
  windowsFileTimeToMs,
} from "../src/service/liveness.ts";
import {
  stopAssociatedProject,
  stopProjectFromTerminal,
} from "../src/service/owner-control.ts";
import {
  describeBlock,
  healAccount,
  prepareOwner,
  recoverTarget,
} from "../src/service/owner-recovery.ts";
import { encoded, hash } from "../src/service/private-files.ts";
import { ProcessLedger } from "../src/service/process-ledger.ts";
import { RecoveryLog } from "../src/service/recovery-log.ts";
import {
  grantFromBlocked,
  grantMap,
  healProject,
  healWorkbench,
  inspectProject,
  inspectRegistry,
  inspectWorkbench,
  RegistryHealer,
} from "../src/service/self-heal.ts";
import { statusDetails } from "../src/service/status-details.ts";

let child: string;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "self-heal-build-"));
  child = join(dir, "child.mjs");
  const built = spawnSync(
    "bun",
    [
      "build",
      "./test/helpers/self-heal-child.ts",
      "--target=node",
      "--packages=external",
      `--outfile=${child}`,
    ],
    { encoding: "utf8" },
  );
  expect(built.status, built.stderr).toBe(0);
});
const config = {
  schema: "cadence-service-owner-config/1",
  endpoint: "http://127.0.0.1:17423",
  policyIdentity: "a".repeat(64),
} as const;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "self-heal-"));
  const root = join(dir, "project"),
    state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  return { dir, root, state, c: new ServiceCoordination(root, state) };
}
/** Run a real process that leaves its state behind and exits without Stop. */
function crash(mode: string, root: string, state: string) {
  const result = spawnSync(process.execPath, [child, mode, root, state], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.status, result.stderr).toBe(77);
  return result.stdout;
}
/** A live idle child whose boot/start identity the caller can record. */
async function spawnIdle(): Promise<number> {
  const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  for (let n = 0; p.pid === undefined || !processStart(p.pid); n++) {
    if (n > 200) throw new Error("idle child did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return p.pid as number;
}
const events = (c: ServiceCoordination) => new RecoveryLog(c.files).events();

it("classifies holders by boot identity, PID absence and start identity", () => {
  expect(holderState(selfMark())).toEqual({ state: "live", reboot: false });
  const parent = { pid: process.ppid, host: hostname() };
  expect(
    holderState({
      ...parent,
      boot: bootId(),
      started: processStart(process.ppid),
    }).state,
  ).toBe("live");
  // A PID reused by another process is not the recorded holder.
  if (processStart(process.ppid))
    expect(holderState({ ...parent, started: "ticks:1" }).state).toBe("dead");
  if (bootId())
    expect(
      holderState({
        ...parent,
        boot: "00000000-0000-0000-0000-000000000000",
      }),
    ).toEqual({ state: "dead", reboot: true });
  expect(holderState({ pid: 2147483646, host: hostname() }).state).toBe("dead");
  expect(holderState({ pid: 1, host: `${hostname()}-elsewhere` }).state).toBe(
    "foreign",
  );
});

it("an owner that died without Stop is reclaimed and its project starts again", async () => {
  const { root, state, c } = fixture();
  crash("owner", root, state);
  expect(() => c.acquire(config)).toThrow();
  const healed = await healProject(c);
  expect(healed).toMatchObject({
    status: "healed",
    event: { scope: "project", path: c.store.root, cause: "crash" },
  });
  expect(healed.status === "healed" && healed.event.actions).toContain(
    "released-locks",
  );
  expect(existsSync(join(c.directory, "owner.lock"))).toBe(false);
  expect(existsSync(c.store.lockPath)).toBe(false);
  expect(c.registryView()?.value.entries).toEqual([]);
  // The registration and its history stay; only the dead owner's fences go.
  expect(
    JSON.parse(readFileSync(join(c.directory, "registration.json"), "utf8"))
      .phase,
  ).toBe("stopped");
  const lease = c.acquire(config);
  expect((await healHistory(lease, new RecoveryLog(c.files))).heal).toBe(
    "clean",
  );
  lease.release();
  expect(events(c)).toHaveLength(1);
  // Nothing left over: a second heal changes nothing.
  expect(await healProject(c)).toEqual({ kind: "heal", status: "clean" });
});

it("a reservation interrupted before its registration is reclaimed", async () => {
  const { root, state, c } = fixture();
  crash("partial", root, state);
  expect(c.registryView()?.value.entries).toHaveLength(1);
  expect(await healProject(c)).toMatchObject({ status: "healed" });
  expect(c.registryView()?.value.entries).toEqual([]);
  c.acquire(config).release();
});

it("a live owner is never reclaimed", async () => {
  const { c } = fixture();
  const lease = c.acquire(config);
  expect(await healProject(c, { responsive: async () => true })).toMatchObject({
    kind: "heal",
    status: "live",
  });
  // Running but silent, and not asked to stop it: the user decides.
  expect(await healProject(c, { responsive: async () => false })).toMatchObject(
    { status: "blocked", reason: "owner-unresponsive", pid: process.pid },
  );
  expect(existsSync(join(c.directory, "owner.lock"))).toBe(true);
  lease.release();
});

it("a dead short registry lock is released and a damaged registry rebuilt", async () => {
  const { root, state, c } = fixture();
  crash("registry-lock", root, state);
  expect(() => c.acquire(config)).toThrow("registry-locked");
  expect(await new RegistryHealer(c).heal()).toMatchObject({
    status: "healed",
    event: { scope: "registry", actions: ["released-locks"] },
  });
  const live = c.acquire(config);
  // Damaged bytes: the live owner's reservation is rebuilt from its own files.
  writeFileSync(join(c.registryDirectory, "roots.json"), "{", { mode: 0o600 });
  const rebuilt = await new RegistryHealer(c).heal();
  expect(rebuilt).toMatchObject({ status: "healed" });
  expect(rebuilt.status === "healed" && rebuilt.event.actions).toContain(
    "rebuilt-registry",
  );
  expect(c.registryView()?.value.entries.map((r) => r.epoch)).toEqual([
    live.registration.epoch,
  ]);
  const archive = rebuilt.status === "healed" ? rebuilt.event.archive : null;
  expect(archive).toBeTruthy();
  expect(
    readdirSync(
      join(c.files.namespace, "recovery-archive-v1", archive as string),
    ),
  ).toContain("service-registry-v1--roots.json");
  live.release();
});

it("a live registry lock released while we wait still heals stray state", async () => {
  const { c } = fixture();
  const lockPath = join(c.registryDirectory, "registry.lock");
  c.files.create(
    lockPath,
    encoded({
      schema: "cadence-service-registry-lock/1",
      token: randomUUID(),
      ...selfMark(),
    }),
  );
  const stray = join(c.registryDirectory, `pending-${randomUUID()}.json`);
  writeFileSync(stray, "{}", { mode: 0o600 });
  // The live holder finishes and releases the lock while the healer waits.
  setTimeout(() => rmSync(lockPath), 50);
  const healed = await new RegistryHealer(c).heal();
  expect(healed).toMatchObject({
    status: "healed",
    event: {
      scope: "registry",
      cause: "storage",
      actions: ["removed-temporaries"],
    },
  });
  expect(existsSync(stray)).toBe(false);
});

it("a rebuilt registry drops live registrations failing the registry invariants", async () => {
  const { dir, c } = fixture();
  const live = c.acquire(config);
  // A second project whose owner is alive but whose endpoint the registry
  // would refuse.
  const otherRoot = join(dir, "other");
  const otherDir = join(c.files.namespace, hash(otherRoot), "service-v1");
  mkdirSync(otherDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(otherDir, "registration.json"),
    encoded({
      schema: "cadence-service-registration/1",
      root: otherRoot,
      stateHome: c.stateHome,
      configIdentity: "a".repeat(64),
      endpoint: "http://example.com:8080",
      epoch: randomUUID(),
      pid: process.pid,
      host: hostname(),
      ownerToken: randomUUID(),
      checkoutToken: randomUUID(),
      phase: "idle",
    }),
    { mode: 0o600 },
  );
  // Damaged registry: the rebuild keeps the valid reservation only.
  writeFileSync(join(c.registryDirectory, "roots.json"), "{", {
    mode: 0o600,
  });
  const rebuilt = await new RegistryHealer(c).heal();
  expect(rebuilt).toMatchObject({ status: "healed" });
  expect(rebuilt.status === "healed" && rebuilt.event.actions).toContain(
    "rebuilt-registry",
  );
  expect(c.registryView()?.value.entries.map((r) => r.root)).toEqual([
    c.store.root,
  ]);
  live.release();
});

it("a project decision cannot authorize taking over the registry lock", async () => {
  const { c } = fixture();
  c.files.create(
    join(c.registryDirectory, "registry.lock"),
    encoded({
      schema: "cadence-service-registry-lock/1",
      token: randomUUID(),
      pid: 1,
      host: `${hostname()}-elsewhere`,
    }),
  );
  expect(await new RegistryHealer(c).heal()).toMatchObject({
    status: "blocked",
    reason: "foreign-host",
    pid: 1,
  });
  const regInspected = await inspectRegistry(c);
  if (regInspected.status !== "blocked") throw new Error("expected blocked");
  const regGrant = grantFromBlocked(regInspected.primary);
  if (!regGrant) throw new Error("expected grant");
  // Even passing a registry grant to healProject never heals the registry lock:
  // registry confirmation is strictly scoped to RegistryHealer.
  expect(await healProject(c, { grants: grantMap([regGrant]) })).toMatchObject({
    status: "blocked",
    reason: "foreign-host",
  });
  expect(existsSync(join(c.registryDirectory, "registry.lock"))).toBe(true);
  const ask = vi.fn(async () => true);
  expect(await prepareOwner(c, ask)).toBeUndefined();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(existsSync(join(c.registryDirectory, "registry.lock"))).toBe(false);
});

it("leftover workers of a dead owner are stopped by exact identity", async () => {
  const { root, state, c } = fixture();
  const out = crash("owner-worker", root, state);
  const worker = JSON.parse(out.trim()).worker as number;
  const alive = () => {
    try {
      process.kill(worker, 0);
      return true;
    } catch {
      return false;
    }
  };
  expect(alive()).toBe(true);
  const inspected = await inspectProject(c);
  expect(inspected).toMatchObject({
    kind: "inspect",
    status: "reclaimable",
    workers: 1,
  });
  expect(alive()).toBe(true);
  const healed = await healProject(c);
  expect(healed).toMatchObject({
    status: "healed",
    event: { workers: 1 },
  });
  expect(healed.status === "healed" && healed.event.actions).toContain(
    "stopped-workers",
  );
  expect(alive()).toBe(false);
  expect(
    new ProcessLedger(c.files).inspect(
      JSON.parse(readFileSync(join(c.directory, "registration.json"), "utf8"))
        .epoch,
    ),
  ).toEqual({ kind: "absent" });
});

it("a stopped owner is named in the final event after the heal re-runs", async () => {
  const { root, state, c } = fixture();
  crash("owner", root, state);
  // The crashed owner's records now name a live, silent child of ours (consistent identity).
  const child = await spawnIdle();
  const crashedReg = JSON.parse(
    readFileSync(join(c.directory, "registration.json"), "utf8"),
  );
  const crashedCheckout = JSON.parse(readFileSync(c.store.lockPath, "utf8"));
  rmSync(join(c.directory, "owner.lock"));
  c.files.create(
    join(c.directory, "owner.lock"),
    encoded({
      schema: "cadence-service-owner-lock/1",
      epoch: crashedReg.epoch,
      token: crashedReg.ownerToken,
      pid: child,
      host: hostname(),
      machine: machineId(),
      boot: bootId(),
      started: processStart(child),
    }),
  );
  writeFileSync(
    join(c.directory, "registration.json"),
    encoded({
      ...crashedReg,
      pid: child,
      host: hostname(),
      machine: machineId(),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    c.store.lockPath,
    JSON.stringify({
      ...crashedCheckout,
      pid: child,
      host: hostname(),
      machine: machineId(),
      boot: bootId(),
      started: processStart(child),
    }),
    { mode: 0o600 },
  );
  const regView = c.registryView();
  if (regView) {
    writeFileSync(
      join(c.registryDirectory, "roots.json"),
      encoded({
        ...regView.value,
        entries: regView.value.entries.map((entry) =>
          entry.root === c.store.root
            ? { ...entry, pid: child, host: hostname(), machine: machineId() }
            : entry,
        ),
      }),
      { mode: 0o600 },
    );
  }
  // A second live, silent child holds a delivery resource of another epoch.
  const other = await spawnIdle();
  const repo = join(c.store.root, ".git");
  const repoKey = hash(repo);
  const extraEpoch = randomUUID();
  const row = JSON.stringify({
    schema: "cadence-delivery-resource/1",
    kind: "mutation",
    resource: repo,
    root: c.store.root,
    epoch: extraEpoch,
    run: randomUUID(),
    token: randomUUID(),
    identity: null,
    holder: {
      pid: other,
      host: hostname(),
      boot: bootId(),
      started: processStart(other),
    },
  });
  const ownersDir = join(
    c.files.namespace,
    "delivery-resources-v1",
    "owners",
    hash(c.store.root),
    extraEpoch,
  );
  const mutationDir = join(
    c.files.namespace,
    "delivery-resources-v1",
    "mutation",
  );
  mkdirSync(ownersDir, { recursive: true, mode: 0o700 });
  mkdirSync(mutationDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(ownersDir, `mutation-${repoKey}.json`), row, {
    mode: 0o600,
  });
  writeFileSync(join(mutationDir, `${repoKey}.json`), row, { mode: 0o600 });
  const prompts: string[] = [];
  const healed = await recoverTarget(
    root,
    () => inspectProject(c, { responsive: async () => false }),
    (options) => healProject(c, { ...options, responsive: async () => false }),
    async (question) => {
      prompts.push(question);
      return true;
    },
  );
  expect(prompts).toEqual([
    expect.stringContaining(`PID ${child}`),
    expect.stringContaining(`PID ${other}`),
  ]);
  expect(healed).toMatchObject({ status: "healed" });
  expect(healed.status === "healed" && healed.event.actions).toContain(
    "stopped-owner",
  );
  expect(
    (() => {
      try {
        process.kill(child, 0);
        return false;
      } catch {
        return true;
      }
    })(),
  ).toBe(true);
});

it("a torn history tail is continued by an automatic bridge", async () => {
  const { root, state, c } = fixture();
  crash("tail", root, state);
  await healProject(c);
  const lease = c.acquire(config);
  expect(new RetainedHistory(lease).quarantined).toBe(true);
  const result = await healHistory(lease, new RecoveryLog(c.files));
  expect(result.heal).toBe("continued-history");
  expect(new RetainedHistory(lease).quarantined).toBe(false);
  // The torn bytes stay where they were; the bridge starts a new segment.
  expect(readFileSync(HistoryFiles.open(c)!.segmentPath(1), "utf8")).toBe(
    '{"torn":',
  );
  lease.release();
});

it("unreadable history is archived and started afresh", async () => {
  const { c } = fixture();
  const lease = c.acquire(config);
  const files = HistoryFiles.initialize(lease);
  writeFileSync(files.segmentPath(1), "not json\n", { mode: 0o600 });
  appendFileSync(files.segmentPath(1), "still not json\n");
  const result = await healHistory(lease, new RecoveryLog(c.files));
  expect(result.heal).toBe("archived-history");
  expect(result.archive).toBeTruthy();
  expect(new RetainedHistory(lease).quarantined).toBe(false);
  expect(
    readdirSync(
      join(c.files.namespace, "recovery-archive-v1", result.archive as string),
    ),
  ).toEqual(["history-v2"]);
  lease.release();
});

it("schema-invalid history format (ContractError invalid) is archived and started afresh", async () => {
  const { c } = fixture();
  const lease = c.acquire(config);
  const files = HistoryFiles.initialize(lease);
  writeFileSync(
    join(files.directory, "format.json"),
    JSON.stringify({
      schema: "cadence-history-store/999",
      storeId: randomUUID(),
      workspaceId: randomUUID(),
      rootIdentity: "0".repeat(64),
    }),
    { mode: 0o600 },
  );
  const result = await healHistory(lease, new RecoveryLog(c.files));
  expect(result.heal).toBe("archived-history");
  expect(result.archive).toBeTruthy();
  expect(new RetainedHistory(lease).quarantined).toBe(false);
  lease.release();
});

it("half-written selection metadata is archived so the project starts afresh", async () => {
  const { root, state, c } = fixture();
  crash("owner", root, state);
  writeFileSync(join(c.directory, "config.json"), "{", { mode: 0o600 });
  const healed = await healProject(c);
  expect(healed.status === "healed" && healed.event.actions).toContain(
    "archived-state",
  );
  expect(existsSync(c.directory)).toBe(false);
  c.acquire(config).release();
});

it("interrupted temporaries are set aside", async () => {
  const { c } = fixture();
  c.acquire(config).release();
  const stray = join(c.directory, `pending-${randomUUID()}.json`);
  writeFileSync(stray, "{}", { mode: 0o600 });
  const healed = await healProject(c);
  expect(healed.status === "healed" && healed.event).toMatchObject({
    cause: "storage",
    actions: ["removed-temporaries"],
  });
  expect(existsSync(stray)).toBe(false);
  c.acquire(config).release();
});

it("interrupted temporaries inside conversation-commands and archive directories are set aside", async () => {
  const { c } = fixture();
  c.acquire(config).release();
  const sessionsDir = join(c.directory, "conversation-commands-v1", "sessions");
  const archiveDir = join(c.directory, "conversations-v1", "archive");
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const straySession = join(sessionsDir, `pending-${randomUUID()}.json`);
  const strayArchive = join(archiveDir, `pending-${randomUUID()}.json`);
  writeFileSync(straySession, "{}", { mode: 0o600 });
  writeFileSync(strayArchive, "{}", { mode: 0o600 });
  const healed = await healProject(c);
  expect(healed.status === "healed" && healed.event).toMatchObject({
    cause: "storage",
    actions: ["removed-temporaries"],
  });
  expect(existsSync(straySession)).toBe(false);
  expect(existsSync(strayArchive)).toBe(false);
  c.acquire(config).release();
});

it("a project whose directory was deleted no longer blocks the account", async () => {
  const { root, state, c } = fixture();
  crash("owner", root, state);
  const stored = c.store.root;
  rmSync(root, { recursive: true });
  const account = new ServiceCoordination(null, state);
  const result = await healAccount(account);
  expect(result.projects).toMatchObject([
    { status: "healed", event: { path: stored } },
  ]);
  expect(account.registryView()?.value.entries).toEqual([]);
});

it("a workbench that died without Stop is reclaimed", async () => {
  const { dir, state } = fixture();
  crash("workbench", dir, state);
  const store = new GatewayStore(join(dir, "server.env"), state);
  expect(store.inspect().status).toBe("quarantined");
  expect(await healWorkbench(store)).toMatchObject({
    status: "healed",
    event: { scope: "workbench", actions: ["released-locks"] },
  });
  expect(store.inspect().status).toBe("stopped");
  expect(existsSync(store.path("gateway.lock"))).toBe(false);
});

it("verbose status is readonly and startup silently heals without asking", async () => {
  const { root, state, c } = fixture();
  crash("owner", root, state);
  const before = readFileSync(join(c.directory, "registration.json"));
  const agentDir = join(state, "..", "agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "auth.json"), "{}");
  const options = {
    stateHome: state,
    serverConfig: join(state, "none.env"),
    agentDir,
  };
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const inspected = await statusDetails(options);
    expect(inspected.checks.map((c) => c.status)).toEqual([
      "clean",
      "reclaimable",
    ]);
    expect(readFileSync(join(c.directory, "registration.json"))).toEqual(
      before,
    );
    const ask = vi.fn(async () => false);
    write.mockClear();
    expect(await prepareOwner(c, ask)).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(c.inspect().status).toBe("stopped");
    expect((await statusDetails(options)).recent).toContainEqual(
      expect.objectContaining({ scope: "project", path: c.store.root }),
    );
    expect(inspected.pi).toEqual([
      {
        agentDir,
        targets: [`project ${c.store.root}`, "new projects"],
        status: "ok",
      },
    ]);
  } finally {
    write.mockRestore();
  }
});

it("the recovery log merges one recovery's steps and expires old archives", () => {
  const { c } = fixture();
  const log = new RecoveryLog(c.files);
  log.record({
    scope: "project",
    path: "/p",
    cause: "reboot",
    actions: ["released-locks"],
    workers: 0,
    archive: null,
  });
  log.record({
    scope: "project",
    path: "/p",
    cause: "storage",
    actions: ["continued-history"],
    workers: 0,
    archive: null,
  });
  expect(log.events()).toMatchObject([
    { cause: "reboot", actions: ["released-locks", "continued-history"] },
  ]);
  const old = join(
    log.archiveDirectory,
    `${Date.now() - 40 * 24 * 60 * 60 * 1000}-${randomUUID()}`,
  );
  mkdirSync(old, { recursive: true, mode: 0o700 });
  log.prune();
  expect(existsSync(old)).toBe(false);
});

it("orphaned dead delivery resources under a stopped project are healed; live or foreign ones stay blocked", async () => {
  const { c } = fixture();
  const lease = c.acquire(config);
  const deadEpoch = lease.registration.epoch;
  lease.release();
  expect(
    JSON.parse(readFileSync(join(c.directory, "registration.json"), "utf8"))
      .phase,
  ).toBe("stopped");

  const repo = join(c.store.root, ".git");
  const repoKey = hash(repo);
  const ownersDir = join(
    c.files.namespace,
    "delivery-resources-v1",
    "owners",
    hash(c.store.root),
    deadEpoch,
  );
  const mutationDir = join(
    c.files.namespace,
    "delivery-resources-v1",
    "mutation",
  );
  mkdirSync(ownersDir, { recursive: true, mode: 0o700 });
  mkdirSync(mutationDir, { recursive: true, mode: 0o700 });
  const writeRow = (
    holder: {
      pid: number;
      host: string;
      boot?: string | null;
      started?: string | null;
    },
    epoch = deadEpoch,
  ) => {
    const row = JSON.stringify({
      schema: "cadence-delivery-resource/1",
      kind: "mutation",
      resource: repo,
      root: c.store.root,
      epoch,
      run: randomUUID(),
      token: randomUUID(),
      identity: null,
      holder: {
        pid: holder.pid,
        host: holder.host,
        boot: holder.boot ?? null,
        started: holder.started ?? null,
      },
    });
    const dir = join(
      c.files.namespace,
      "delivery-resources-v1",
      "owners",
      hash(c.store.root),
      epoch,
    );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `mutation-${repoKey}.json`), row, { mode: 0o600 });
    writeFileSync(join(mutationDir, `${repoKey}.json`), row, { mode: 0o600 });
  };

  // Live holder is NEVER reclaimed: returns live when responsive/unprobed, blocked when unresponsive.
  writeRow(selfMark());
  expect(await healProject(c)).toMatchObject({ kind: "heal", status: "live" });
  expect(await healProject(c, { responsive: async () => false })).toMatchObject(
    {
      status: "blocked",
      reason: "owner-unresponsive",
      pid: process.pid,
    },
  );

  // Corrupt index (kind mismatch) with a LIVE shared lock MUST stay blocked without takeOver.
  const badRow = JSON.stringify({
    schema: "cadence-delivery-resource/1",
    kind: "workspace",
    resource: repo,
    root: c.store.root,
    epoch: deadEpoch,
    run: randomUUID(),
    token: randomUUID(),
    identity: null,
    holder: { pid: 2147483646, host: hostname(), boot: null, started: null },
  });
  writeFileSync(join(ownersDir, `mutation-${repoKey}.json`), badRow, {
    mode: 0o600,
  });
  expect(await healProject(c)).toMatchObject({
    status: "blocked",
    reason: "holder-unknown",
  });
  expect(existsSync(join(mutationDir, `${repoKey}.json`))).toBe(true);

  // Foreign-host holder is NEVER reclaimed automatically.
  writeRow({
    pid: 1,
    host: `${hostname()}-elsewhere`,
    boot: null,
    started: null,
  });
  expect(await healProject(c)).toMatchObject({
    status: "blocked",
    reason: "foreign-host",
    pid: 1,
  });

  // Provably dead holder IS discovered and healed even though registration is stopped.
  writeRow({ pid: 2147483646, host: hostname(), boot: null, started: null });
  expect(await inspectProject(c)).toMatchObject({
    kind: "inspect",
    status: "reclaimable",
    cause: "crash",
  });
  const healed = await healProject(c);
  expect(healed).toMatchObject({
    status: "healed",
    event: {
      scope: "project",
      path: c.store.root,
      actions: ["released-locks"],
    },
  });
  expect(existsSync(join(mutationDir, `${repoKey}.json`))).toBe(false);
  expect(existsSync(ownersDir)).toBe(false);
  expect(await healProject(c)).toEqual({ kind: "heal", status: "clean" });
});

it("parses OS machine identities and Windows boot/process start identities accurately", () => {
  expect(parseLinuxMachineId("0123456789abcdef0123456789abcdef\n")).toBe(
    hashMachineId("0123456789abcdef0123456789abcdef"),
  );
  expect(parseLinuxMachineId("00000000000000000000000000000000\n")).toBeNull();
  expect(parseLinuxMachineId("not-hex\n")).toBeNull();

  const macOut = [
    "+-o Root  <class IORegistryEntry>",
    '  "IOPlatformUUID" = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF"',
  ].join("\n");
  expect(parseMacMachineUuid(macOut)).toBe(
    hashMachineId("a1b2c3d4-e5f6-4789-abcd-0123456789ef"),
  );
  expect(parseMacMachineUuid("")).toBeNull();

  const winGuidOut = [
    "",
    "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography",
    "    MachineGuid    REG_SZ    12345678-9ABC-DEF0-1234-56789ABCDEF0",
    "",
  ].join("\r\n");
  expect(parseWindowsMachineGuid(winGuidOut)).toBe(
    hashMachineId("12345678-9abc-def0-1234-56789abcdef0"),
  );
  expect(
    parseWindowsMachineGuid("ERROR: The system was unable to find"),
  ).toBeNull();

  const winBootOut = [
    "",
    "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters",
    "    BootId    REG_DWORD    0x2b",
    "",
  ].join("\r\n");
  expect(parseWindowsBootId(winBootOut)).toBe("win-boot:43");
  expect(parseWindowsBootId("    BootId    REG_DWORD    17\r\n")).toBe(
    "win-boot:17",
  );
  expect(parseWindowsBootId("    BootId    REG_SZ    bad\r\n")).toBeNull();

  // 2026-01-01T00:00:00.000Z in Windows FILETIME (100ns ticks since 1601-01-01).
  const ft = "134116992000000000";
  const ft2 = "134116992010000000";
  expect(parseWindowsFileTime(`  ${ft}\r\n`)).toBe(`winft:${ft}`);
  expect(windowsFileTimeToMs(`winft:${ft}`)).toBe(Date.UTC(2026, 0, 1));
  expect(parseWindowsFileTime("100000000000000000")).toBeNull();
  expect(parseWindowsFileTime("not-a-number")).toBeNull();
  expect(
    parseWindowsFileTimeBatch(
      `101:${ft}\r\nbad-line\r\n0:${ft}\r\n202: ${ft2}\r\n303:invalid\r\n`,
    ),
  ).toEqual(
    new Map([
      [101, `winft:${ft}`],
      [202, `winft:${ft2}`],
    ]),
  );

  // Three-state machineRelation: unreadable local machineId is "unknown", never "foreign".
  const idA = hashMachineId("machine-a");
  const idB = hashMachineId("machine-b");
  expect(
    machineRelation(
      { host: "abel", machine: idA },
      { host: "zhaoyangyueplus14", machine: idA },
    ),
  ).toBe("same");
  expect(
    machineRelation(
      { host: "same-name", machine: idA },
      { host: "same-name", machine: idB },
    ),
  ).toBe("foreign");
  expect(
    machineRelation(
      { host: "same-name", machine: idA },
      { host: "same-name", machine: null },
    ),
  ).toBe("unknown");
  expect(
    sameMachine(
      { host: "same-name", machine: idA },
      { host: "same-name", machine: null },
    ),
  ).toBe(false);
  expect(
    holderState(
      { pid: process.pid, host: hostname(), machine: idA, started: "s" },
      undefined,
      { machine: null, host: hostname() },
    ),
  ).toEqual({ state: "unknown", reboot: false });
  expect(
    machineRelation({ host: "same-name" }, { host: "same-name", machine: idA }),
  ).toBe("same");
  expect(
    machineRelation(
      { host: "abel" },
      { host: "zhaoyangyueplus14", machine: idA },
    ),
  ).toBe("foreign");
});

it("recovers dead locks after a hostname rename when machine identity matches, and keeps legacy foreign hosts blocked with host details", async () => {
  const { dir, root, state, c } = fixture();
  const currentMachine = machineId();
  if (currentMachine) {
    // Different machine ID with the same hostname is still foreign.
    expect(
      holderState({
        pid: process.pid,
        host: hostname(),
        machine: hashMachineId("another-machine"),
      }).state,
    ).toBe("foreign");

    // Workbench crashed before the computer was renamed: machine matches, PID absent -> auto-healed.
    const store = new GatewayStore(join(dir, "renamed.env"), state);
    const input = {
      kind: "workbench" as const,
      serverConfig: store.serverConfig,
      stateHome: store.stateHome,
      agentDir: join(dir, "agent"),
      policy: {
        schema: "cadence-service-http/1" as const,
        host: "127.0.0.1" as const,
        port: 18787,
        proxy: null,
      },
    };
    const acquired = store.acquire("http://127.0.0.1:18787", "tok", input);
    expect(acquired.registration.machine).toBe(currentMachine);
    // Simulate a prior process on this same machine before a hostname rename.
    const oldHost = `${hostname()}-before-rename`;
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: 2147483646,
        host: oldHost,
        machine: currentMachine,
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({
        ...acquired.registration,
        pid: 2147483646,
        host: oldHost,
        machine: currentMachine,
        phase: "alive",
      }),
      { mode: 0o600 },
    );
    expect(await healWorkbench(store)).toMatchObject({
      status: "healed",
      event: {
        scope: "workbench",
        cause: "crash",
        actions: ["released-locks"],
      },
    });
    expect(store.inspect().status).toBe("stopped");
    expect(existsSync(store.path("gateway.lock"))).toBe(false);

    // Project owner crashed before a hostname rename: machine matches -> auto-healed.
    const lease = c.acquire(config);
    expect(lease.registration.machine).toBe(currentMachine);
    writeFileSync(
      join(c.directory, "owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch: lease.registration.epoch,
        token: lease.registration.ownerToken,
        pid: 2147483646,
        host: oldHost,
        machine: currentMachine,
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(c.directory, "registration.json"),
      encoded({
        ...lease.registration,
        pid: 2147483646,
        host: oldHost,
        machine: currentMachine,
        phase: "idle",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      c.store.lockPath,
      JSON.stringify({
        schema: "cadence-assistant-lock/1",
        token: lease.checkout.token,
        runId: lease.checkout.runId,
        pid: 2147483646,
        host: oldHost,
        root: c.store.root,
        machine: currentMachine,
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(c.registryDirectory, "roots.json"),
      encoded({
        schema: "cadence-service-registry/1",
        entries: [
          {
            root: lease.registration.root,
            stateHome: lease.registration.stateHome,
            configIdentity: lease.registration.configIdentity,
            endpoint: lease.registration.endpoint,
            epoch: lease.registration.epoch,
            pid: 2147483646,
            host: oldHost,
            machine: currentMachine,
            ownerToken: lease.registration.ownerToken,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(await healProject(c)).toMatchObject({
      status: "healed",
      event: { scope: "project", path: c.store.root, cause: "crash" },
    });
    expect(c.registryView()?.value.entries).toEqual([]);
  }

  // Legacy workbench lock without `machine` and mismatched host stays blocked (fail-closed)
  // and surfaces recorded host + rename guidance.
  const legacyStore = new GatewayStore(join(dir, "legacy.env"), state);
  const legacyInput = {
    kind: "workbench" as const,
    serverConfig: legacyStore.serverConfig,
    stateHome: legacyStore.stateHome,
    agentDir: join(dir, "agent"),
    policy: {
      schema: "cadence-service-http/1" as const,
      host: "127.0.0.1" as const,
      port: 18788,
      proxy: null,
    },
  };
  const legacyReg = legacyStore.acquire(
    "http://127.0.0.1:18788",
    "tok",
    legacyInput,
  ).registration;
  const legacyHost = `${hostname()}-legacy-other`;
  writeFileSync(
    legacyStore.path("gateway.lock"),
    encoded({
      epoch: randomUUID(),
      pid: 22912,
      host: legacyHost,
      boot: null,
      started: null,
    }),
    { mode: 0o600 },
  );
  const { machine: _dropMachine, ...withoutMachine } = legacyReg;
  writeFileSync(
    legacyStore.path("gateway.json"),
    encoded({
      ...withoutMachine,
      pid: 22912,
      host: legacyHost,
      phase: "alive",
    }),
    { mode: 0o600 },
  );
  const blocked = await healWorkbench(legacyStore);
  expect(blocked).toEqual({
    kind: "heal",
    status: "blocked",
    reason: "foreign-host",
    pid: 22912,
    host: legacyHost,
  });
  if (blocked.status === "blocked") {
    const text = describeBlock(blocked, "the workbench");
    expect(text).toContain(legacyHost);
    expect(text).toContain(hostname());
    expect(text).toContain("PID 22912");
    expect(text).toContain("renamed");
    expect(text).toContain("interactive terminal");
  }
  void root;
});

it("unreadable local machine identity probes responsive live owners and never allows taking them over", async () => {
  const { dir, state } = fixture();
  const store = new GatewayStore(join(dir, "machine-err.env"), state);
  store.acquire("http://127.0.0.1:18789", "tok", {
    kind: "workbench",
    serverConfig: store.serverConfig,
    stateHome: store.stateHome,
    agentDir: join(dir, "agent"),
    policy: {
      schema: "cadence-service-http/1",
      host: "127.0.0.1",
      port: 18789,
      proxy: null,
    },
  });
  const original = liveness.holderState;
  const spy = vi
    .spyOn(liveness, "holderState")
    .mockImplementation((mark, at) =>
      original(mark, at, { machine: null, host: hostname() }),
    );
  const probe = vi.fn(async () => true);
  try {
    // Live responsive owner is probed and reported live (never foreign-host).
    expect(await healWorkbench(store, { responsive: probe })).toMatchObject({
      kind: "heal",
      status: "live",
    });
    expect(probe).toHaveBeenCalledTimes(1);
    // Even with a scoped grant, a responsive unknown owner is never taken over.
    const wbBlocked = await inspectWorkbench(store, {
      responsive: async () => false,
    });
    if (wbBlocked.status !== "blocked") throw new Error("expected blocked");
    const wbGrant = grantFromBlocked(wbBlocked.primary);
    if (!wbGrant) throw new Error("expected grant");
    expect(
      await healWorkbench(store, {
        responsive: probe,
        grants: grantMap([wbGrant]),
        expectedSnapshotDigest: wbBlocked.snapshotDigest,
      }),
    ).toMatchObject({ kind: "heal", status: "live" });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(existsSync(store.path("gateway.lock"))).toBe(true);
    // When it does NOT respond, it reports holder-unknown (never foreign-host).
    expect(
      await healWorkbench(store, { responsive: async () => false }),
    ).toMatchObject({
      kind: "heal",
      status: "blocked",
      reason: "holder-unknown",
      pid: process.pid,
    });
  } finally {
    spy.mockRestore();
  }
});

it("legacy locks without started on fast PID reuse report holder-unknown and take over without killing the process", async () => {
  const { dir, state, c } = fixture();
  const idle = await spawnIdle();
  const isAlive = () => {
    try {
      process.kill(idle, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    // Workbench legacy lock without `started`, pointing at a live unrelated PID within REUSE_SLACK_MS.
    const store = new GatewayStore(join(dir, "legacy-reuse.env"), state);
    const reg = store.acquire("http://127.0.0.1:18790", "tok", {
      kind: "workbench",
      serverConfig: store.serverConfig,
      stateHome: store.stateHome,
      agentDir: join(dir, "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port: 18790,
        proxy: null,
      },
    }).registration;
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: idle,
        host: hostname(),
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({ ...reg, pid: idle, host: hostname(), phase: "alive" }),
      { mode: 0o600 },
    );
    // Unresponsive legacy lock without `started` must NOT trap recovery in owner-unresponsive.
    const wbInspected = await inspectWorkbench(store, {
      responsive: async () => false,
    });
    expect(wbInspected).toMatchObject({
      kind: "inspect",
      status: "blocked",
      reason: "holder-unknown",
      pid: idle,
    });
    if (wbInspected.status !== "blocked") throw new Error("expected blocked");
    const wbGrant = grantFromBlocked(wbInspected.primary);
    if (!wbGrant) throw new Error("expected grant");
    // Confirmed takeover heals the lock without touching the unverified process.
    expect(
      await healWorkbench(store, {
        responsive: async () => false,
        grants: grantMap([wbGrant]),
        expectedSnapshotDigest: wbInspected.snapshotDigest,
      }),
    ).toMatchObject({
      status: "healed",
      event: { scope: "workbench", actions: ["released-locks"] },
    });
    expect(existsSync(store.path("gateway.lock"))).toBe(false);
    expect(isAlive()).toBe(true);

    // Same for project owner legacy lock without `started`.
    const lease = c.acquire(config);
    writeFileSync(
      join(c.directory, "owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch: lease.registration.epoch,
        token: lease.registration.ownerToken,
        pid: idle,
        host: hostname(),
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(c.directory, "registration.json"),
      encoded({
        ...lease.registration,
        pid: idle,
        host: hostname(),
        phase: "idle",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      c.store.lockPath,
      JSON.stringify({
        schema: "cadence-assistant-lock/1",
        token: lease.checkout.token,
        runId: lease.checkout.runId,
        pid: idle,
        host: hostname(),
        root: c.store.root,
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(c.registryDirectory, "roots.json"),
      encoded({
        schema: "cadence-service-registry/1",
        entries: [
          {
            root: lease.registration.root,
            stateHome: lease.registration.stateHome,
            configIdentity: lease.registration.configIdentity,
            endpoint: lease.registration.endpoint,
            epoch: lease.registration.epoch,
            pid: idle,
            host: hostname(),
            ownerToken: lease.registration.ownerToken,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const projInspected = await inspectProject(c, {
      responsive: async () => false,
    });
    expect(projInspected).toMatchObject({
      kind: "inspect",
      status: "blocked",
      reason: "holder-unknown",
      pid: idle,
    });
    if (projInspected.status !== "blocked") throw new Error("expected blocked");
    const projGrant = grantFromBlocked(projInspected.primary);
    if (!projGrant) throw new Error("expected grant");
    expect(
      await healProject(c, {
        responsive: async () => false,
        grants: grantMap([projGrant]),
        expectedSnapshotDigest: projInspected.snapshotDigest,
      }),
    ).toMatchObject({
      status: "healed",
      event: { scope: "project", actions: ["released-locks"] },
    });
    expect(isAlive()).toBe(true);
  } finally {
    try {
      process.kill(idle, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

it("holderStatesAsync classifies batches cleanly without altering holder semantics", async () => {
  expect(await holderStatesAsync([])).toEqual([]);
  const result = await holderStatesAsync([
    { mark: selfMark() },
    { mark: { pid: 2147483646, host: hostname() } },
    { mark: { pid: 1, host: `${hostname()}-elsewhere` } },
  ]);
  expect(result).toEqual([
    { state: "live", reboot: false },
    { state: "dead", reboot: false },
    { state: "foreign", reboot: false },
  ]);
});

it("legacy registry.lock with fast PID reuse blocks as holder-unknown, allows confirmed takeover without signaling the PID, and protects exact-started or replaced locks", async () => {
  const { dir, state, c } = fixture();
  const idle = await spawnIdle();
  const isAlive = () => {
    try {
      process.kill(idle, 0);
      return true;
    } catch {
      return false;
    }
  };
  const lockPath = join(c.registryDirectory, "registry.lock");
  const writeLegacyLock = (pid: number, offsetMs = -2000) => {
    c.files.directory(c.registryDirectory, true);
    writeFileSync(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: randomUUID(),
        pid,
        host: hostname(),
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    const when = (Date.now() + offsetMs) / 1000;
    utimesSync(lockPath, when, when);
  };
  const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const previousExit = process.exitCode;
  try {
    // 1. Legacy registry.lock with fast PID reuse within REUSE_SLACK_MS (2s).
    writeLegacyLock(idle, -2000);
    // 2. Readonly status does not modify state and accurately reports holder-unknown.
    const readonlyReport = await statusDetails({
      stateHome: state,
      serverConfig: join(dir, "unused.env"),
    });
    expect(readonlyReport.status).toBe("attention");
    expect(readonlyReport.checks[0]).toMatchObject({
      target: "Project registry",
      status: "blocked",
      reason: "holder-unknown",
      pid: idle,
    });
    expect(existsSync(lockPath)).toBe(true);

    // 3. Unconfirmed heal refuses to reclaim and keeps registry.lock.
    expect(await new RegistryHealer(c).heal({ liveWaitMs: 25 })).toMatchObject({
      kind: "heal",
      status: "blocked",
      reason: "holder-unknown",
      pid: idle,
    });
    expect(existsSync(lockPath)).toBe(true);

    // 4. One inline confirmation releases only this lock, never signals its PID.
    const ask = vi.fn(async () => true);
    expect((await healAccount(c, ask)).registry.status).toBe("healed");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(isAlive()).toBe(true);

    // 5. Exact-started live holder remains protected as live even with a matching snapshot grant.
    const self = selfMark();
    const exactToken = randomUUID();
    writeFileSync(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: exactToken,
        pid: self.pid,
        host: self.host,
        machine: self.machine,
        boot: self.boot,
        started: self.started,
      }),
      { mode: 0o600 },
    );
    expect(await new RegistryHealer(c).heal({ liveWaitMs: 25 })).toMatchObject({
      kind: "heal",
      status: "live",
    });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe(exactToken);
    rmSync(lockPath);

    // 6. Lock replaced during the short wait is never reclaimed, even with a scoped grant.
    writeLegacyLock(idle, -2000);
    const legacyInspected = await inspectRegistry(c, { liveWaitMs: 25 });
    if (legacyInspected.status !== "blocked")
      throw new Error("expected blocked");
    const legacyGrant = grantFromBlocked(legacyInspected.primary);
    if (!legacyGrant) throw new Error("expected grant");
    const replacementToken = randomUUID();
    const healing = new RegistryHealer(c).heal({
      grants: grantMap([legacyGrant]),
      liveWaitMs: 80,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    rmSync(lockPath);
    writeFileSync(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: replacementToken,
        pid: self.pid,
        host: self.host,
        machine: self.machine,
        boot: self.boot,
        started: self.started,
      }),
      { mode: 0o600 },
    );
    expect(await healing).toMatchObject({
      kind: "heal",
      status: "blocked",
      reason: "holder-changed",
    });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe(
      replacementToken,
    );
    rmSync(lockPath);

    // 7. Provably dead legacy registry.lock continues to auto-heal without confirmation.
    writeLegacyLock(2147483646, -2000);
    expect(await new RegistryHealer(c).heal()).toMatchObject({
      status: "healed",
      event: { scope: "registry", actions: ["released-locks"] },
    });
    expect(existsSync(lockPath)).toBe(false);
    expect(isAlive()).toBe(true);
  } finally {
    process.exitCode = previousExit;
    errSpy.mockRestore();
    try {
      process.kill(idle, "SIGKILL");
    } catch {
      /* already gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["registry", "project", "workbench"])(
  "inline startup confirmation is bound to the original %s lock, not a replacement",
  async (target) => {
    const { dir, state, c } = fixture();
    const serverConfig = join(dir, "test.env");
    let path: string;
    if (target === "registry") {
      c.acquire(config).release();
      path = join(c.registryDirectory, "registry.lock");
      c.files.create(
        path,
        encoded({
          schema: "cadence-service-registry-lock/1",
          token: randomUUID(),
          pid: 123,
          host: "foreign-registry",
        }),
      );
    } else if (target === "workbench") {
      const store = new GatewayStore(serverConfig, state);
      const { registration } = store.acquire("http://127.0.0.1:15564", "tok", {
        kind: "workbench",
        serverConfig,
        stateHome: state,
        agentDir: join(dir, "agent"),
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port: 15564,
          proxy: null,
        },
      });
      writeFileSync(
        store.path("gateway.json"),
        encoded({
          ...registration,
          host: `${hostname()}-other`,
          machine: null,
        }),
        { mode: 0o600 },
      );
      path = store.path("gateway.lock");
    } else {
      const lease = c.acquire(config);
      writeFileSync(
        c.path("registration.json"),
        encoded({
          ...lease.registration,
          host: `${hostname()}-other`,
          machine: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        c.store.lockPath,
        JSON.stringify({
          ...lease.checkout,
          host: `${hostname()}-other`,
          machine: null,
        }),
        { mode: 0o600 },
      );
      const view = c.registryView();
      if (view) {
        writeFileSync(
          join(c.registryDirectory, "roots.json"),
          encoded({
            ...view.value,
            entries: view.value.entries.map((row) =>
              row.root === c.store.root
                ? { ...row, host: `${hostname()}-other`, machine: null }
                : row,
            ),
          }),
          { mode: 0o600 },
        );
      }
      path = c.path("owner.lock");
    }
    const original = {
      ...JSON.parse(readFileSync(path, "utf8")),
      host: `${hostname()}-other`,
      machine: null,
    };
    writeFileSync(path, encoded(original));
    const replacement = encoded({
      ...original,
      ...(target === "workbench"
        ? { epoch: randomUUID() }
        : { token: randomUUID() }),
    });
    const previousExit = process.exitCode;
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const confirm = vi.fn(async () => {
      writeFileSync(path, replacement);
      return true;
    });
    try {
      const result = await prepareOwner(
        target === "workbench" ? new GatewayStore(serverConfig, state) : c,
        confirm,
      );
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(readFileSync(path, "utf8")).toBe(replacement);
      expect(result).toMatchObject({
        status: "blocked",
        reason: "holder-changed",
      });
    } finally {
      err.mockRestore();
      process.exitCode = previousExit;
    }
  },
);

it("status never sweeps a dead registry for a missing project and retired commands have no aliases", async () => {
  const { root, state, c, dir } = fixture();
  const path = join(c.registryDirectory, "registry.lock");
  const bytes = encoded({
    schema: "cadence-service-registry-lock/1",
    token: randomUUID(),
    pid: 2147483646,
    host: hostname(),
  });
  c.files.create(path, bytes);
  const host = new URL("./never-start.mjs", import.meta.url);
  const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const previous = process.exitCode;
  try {
    for (const args of [
      ["status", "--workspace", join(dir, "gone")],
      ["status", "--workspace", root, "--verbose"],
      ["workbench", "status", "--verbose"],
      ["doctor", "--fix", "--yes"],
      ["recover", "resolve"],
      ["diagnose"],
      ["workbench", "recover", "inspect"],
      ["workbench", "doctor"],
      ["workbench", "diagnose"],
      ["status", "--fix"],
    ]) {
      process.exitCode = 0;
      err.mockClear();
      await managementMain([...args, "--state-home", state], host);
      if (!args.includes("status") || args.includes("--fix")) {
        expect(process.exitCode).toBe(1);
        expect(err.mock.calls.flat().join("")).toContain('"code":"invalid"');
      }
      expect(readFileSync(path, "utf8")).toBe(bytes);
      expect(events(c)).toEqual([]);
    }
    out.mockClear();
    await managementMain(["--help"], host);
    const help = out.mock.calls.flat().join("");
    expect(help).toContain("status [--verbose]");
    expect(help).not.toMatch(/doctor|diagnose|--yes|--fix|recover inspect/);
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previous;
  }
});

it("browser preparation cannot take over a foreign registry; the same project can ask locally", async () => {
  const { root, state, c, dir } = fixture();
  const path = join(c.registryDirectory, "registry.lock");
  const bytes = encoded({
    schema: "cadence-service-registry-lock/1",
    token: randomUUID(),
    pid: 22912,
    host: `${hostname()}-old`,
  });
  c.files.create(path, bytes);
  await expect(
    openProjectDirectory(
      root,
      state,
      join(dir, "agent"),
      new URL("./never-start.mjs", import.meta.url),
    ),
  ).rejects.toMatchObject({ code: "quarantine" });
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(await prepareOwner(c)).toMatchObject({
    target: "registry",
    reason: "foreign-host",
  });
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(await prepareOwner(c, async () => true)).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});

it("an approval expires if the workbench selection changes during the final owner probe", async () => {
  const { dir, state } = fixture();
  const serverConfig = join(dir, "workbench.env");
  const store = new GatewayStore(serverConfig, state);
  store.acquire("http://127.0.0.1:17423", "tok", {
    kind: "workbench",
    serverConfig,
    stateHome: state,
    agentDir: join(dir, "agent"),
    policy: {
      schema: "cadence-service-http/1",
      host: "127.0.0.1",
      port: 17423,
      proxy: null,
    },
  });
  const path = store.path("gateway.lock");
  const original = encoded({
    ...JSON.parse(readFileSync(path, "utf8")),
    host: `${hostname()}-other`,
    machine: null,
  });
  writeFileSync(path, original);
  writeFileSync(
    store.path("gateway.json"),
    encoded({
      ...JSON.parse(readFileSync(store.path("gateway.json"), "utf8")),
      host: `${hostname()}-other`,
      machine: null,
    }),
  );
  const ask = vi.fn(async () => true);
  const probe = vi.fn(async () => {
    writeFileSync(store.path("input.json"), "{}");
    return false;
  });
  expect(await prepareOwner(store, ask, "launch", probe)).toMatchObject({
    status: "blocked",
    reason: "holder-changed",
  });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(readFileSync(store.path("input.json"), "utf8")).toBe("{}");
});

/** Minimal authenticated loopback owner for fast in-process managementMain tests. */
async function startLoopbackProjectOwner(
  projectDir: string,
  stateHome: string,
  options: {
    cwd?: string;
    agentDir: string;
    acceptStop?: boolean;
  },
) {
  let lease: ReturnType<ServiceCoordination["acquire"]> | undefined;
  let stopCalls = 0;
  const server = createHttpServer((req, res) => {
    if (!lease) {
      res.statusCode = 503;
      res.end();
      return;
    }
    const c = lease.coordination;
    if (req.headers["x-cadence-local"] !== c.localAccess().capability) {
      res.statusCode = 401;
      res.end();
      return;
    }
    const epoch = lease.registration.epoch;
    if (req.url === "/local/v1/admin/status") {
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
      if (options.acceptStop === false) {
        res.statusCode = 503;
        res.end();
        return;
      }
      const held = lease;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ kind: "ok", value: { status: "accepted", epoch } }),
      );
      setImmediate(() => {
        try {
          held.release();
        } catch {
          /* already released */
        }
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const endpoint = `http://127.0.0.1:${port}`;
  const c = new ServiceCoordination(projectDir, stateHome);
  const hostConfig = {
    schema: "cadence-service-host/1" as const,
    http: {
      schema: "cadence-service-http/1" as const,
      host: "127.0.0.1" as const,
      port,
      proxy: null,
    },
    cwd: options.cwd ?? c.store.root,
    agentDir: options.agentDir,
    tokenSource: "generated" as const,
    tokenFile: null,
  };
  const ownerConfig = {
    schema: "cadence-service-owner-config/1" as const,
    endpoint,
    policyIdentity: hash(encoded(hostConfig)),
  };
  c.initialize(ownerConfig);
  writeFileSync(c.path("host-config.json"), encoded(hostConfig), {
    mode: 0o600,
  });
  lease = c.acquire(ownerConfig);
  return {
    c,
    lease,
    hostConfig,
    stopCalls: () => stopCalls,
    close: () =>
      new Promise<void>((resolve) => {
        try {
          lease?.release();
        } catch {
          /* already released */
        }
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[full.slice(root.length)] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  return out;
}

async function runCli(args: string[]) {
  const host = new URL("./never-start.mjs", import.meta.url);
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await managementMain([...args], host);
    return {
      code: process.exitCode ?? 0,
      stdout: out.join(""),
      stderr: err.join(""),
    };
  } finally {
    process.exitCode = prev;
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function unusedPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

it("direct CLI status and stop observe, stop, and confirm missing or moved project owners without recreating directories or touching unrelated parent repos", async () => {
  const { dir, state } = fixture();
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { mode: 0o700 });
  writeFileSync(join(agentDir, "auth.json"), "{}", { mode: 0o600 });
  const unusedEnv = join(dir, "unused.env");

  // 1. Standalone project moved -> status & status --verbose observe real alive owner readonly.
  const movedOrig = join(dir, "standalone-moved");
  const movedDest = join(dir, "standalone-moved-elsewhere");
  mkdirSync(movedOrig);
  const ownerMoved = await startLoopbackProjectOwner(movedOrig, state, {
    agentDir,
  });

  // 2. Standalone project deleted -> direct `cadence stop` stops exact owner, never fabricates second ack.
  const deletedDir = join(dir, "standalone-deleted");
  mkdirSync(deletedDir);
  const ownerDeleted = await startLoopbackProjectOwner(deletedDir, state, {
    agentDir,
  });

  // 3. Git parent repo with unrelated deleted subdir vs launch subdir.
  const gitParent = join(dir, "git-parent");
  const unrelatedSub = join(gitParent, "unrelated");
  mkdirSync(unrelatedSub, { recursive: true });
  expect(
    spawnSync("git", ["init", "-q", gitParent], { encoding: "utf8" }).status,
  ).toBe(0);
  const ownerParent = await startLoopbackProjectOwner(gitParent, state, {
    cwd: gitParent,
    agentDir,
  });

  const gitLaunch = join(dir, "git-launch");
  const launchSub = join(gitLaunch, "packages", "web");
  mkdirSync(launchSub, { recursive: true });
  expect(
    spawnSync("git", ["init", "-q", gitLaunch], { encoding: "utf8" }).status,
  ).toBe(0);
  const ownerLaunch = await startLoopbackProjectOwner(launchSub, state, {
    cwd: launchSub,
    agentDir,
  });

  const idlePid = await spawnIdle();
  try {
    renameSync(movedOrig, movedDest);
    const beforeState = snapshotTree(state);
    const stPlain = await runCli([
      "status",
      "--workspace",
      movedOrig,
      "--state-home",
      state,
      "--server-config",
      unusedEnv,
    ]);
    expect(stPlain.code).toBe(0);
    expect(JSON.parse(stPlain.stdout)).toMatchObject({
      status: "alive",
      epoch: ownerMoved.lease.registration.epoch,
      workspace: ownerMoved.c.store.root,
      workspaceMissing: true,
    });
    expect(existsSync(movedOrig)).toBe(false);

    const stVerbose = await runCli([
      "status",
      "--verbose",
      "--workspace",
      movedOrig,
      "--state-home",
      state,
      "--server-config",
      unusedEnv,
      "--agent-dir",
      agentDir,
    ]);
    expect(stVerbose.code).toBe(0);
    const verboseJson = JSON.parse(stVerbose.stdout);
    expect(verboseJson).toMatchObject({
      status: "alive",
      workspaceMissing: true,
      details: { status: "ok" },
    });
    expect(verboseJson.details.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: `Project ${ownerMoved.c.store.root} (directory no longer exists)`,
          status: "live",
        }),
      ]),
    );
    expect(snapshotTree(state)).toEqual(beforeState);
    expect(existsSync(movedOrig)).toBe(false);

    // Deleted standalone project stops cleanly via managementMain, then reports stopped and refuses duplicate ack.
    rmSync(deletedDir, { recursive: true });
    const stopRes = await runCli([
      "stop",
      "--workspace",
      deletedDir,
      "--state-home",
      state,
    ]);
    expect(stopRes.code).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({
      status: "stopped",
      epoch: ownerDeleted.lease.registration.epoch,
      workspace: ownerDeleted.c.store.root,
      workspaceMissing: true,
    });
    expect(ownerDeleted.stopCalls()).toBe(1);
    expect(existsSync(deletedDir)).toBe(false);

    const afterStopStatus = await runCli([
      "status",
      "--workspace",
      deletedDir,
      "--state-home",
      state,
    ]);
    expect(afterStopStatus.code).toBe(0);
    expect(JSON.parse(afterStopStatus.stdout)).toMatchObject({
      status: "stopped",
      epoch: ownerDeleted.lease.registration.epoch,
      workspace: ownerDeleted.c.store.root,
      workspaceMissing: true,
    });

    const secondStop = await runCli([
      "stop",
      "--workspace",
      deletedDir,
      "--state-home",
      state,
    ]);
    expect(secondStop.code).toBe(1);
    expect(JSON.parse(secondStop.stdout)).toEqual({
      status: "unconfirmed",
      workspaceMissing: true,
    });
    expect(ownerDeleted.stopCalls()).toBe(1);

    // Deleted unrelated Git subdir refuses with workspace-ambiguous; parent owner is untouched.
    rmSync(unrelatedSub, { recursive: true });
    const ambigStatus = await runCli([
      "status",
      "--workspace",
      unrelatedSub,
      "--state-home",
      state,
    ]);
    expect(ambigStatus.code).toBe(1);
    expect(JSON.parse(ambigStatus.stdout)).toMatchObject({
      status: "unavailable",
      workspaceMissing: true,
      diagnosis: { reason: "workspace-ambiguous" },
    });
    const ambigStop = await runCli([
      "stop",
      "--workspace",
      unrelatedSub,
      "--state-home",
      state,
    ]);
    expect(ambigStop.code).toBe(1);
    expect(JSON.parse(ambigStop.stdout)).toMatchObject({
      status: "unavailable",
      workspaceMissing: true,
      diagnosis: { reason: "workspace-ambiguous" },
    });
    expect(ownerParent.stopCalls()).toBe(0);
    expect(existsSync(unrelatedSub)).toBe(false);

    // Deleted Git launch subdir (host.cwd matches) stops its own checkout owner cleanly.
    rmSync(launchSub, { recursive: true });
    const subStop = await runCli([
      "stop",
      "--workspace",
      launchSub,
      "--state-home",
      state,
    ]);
    expect(subStop.code).toBe(0);
    expect(JSON.parse(subStop.stdout)).toMatchObject({
      status: "stopped",
      workspace: ownerLaunch.c.store.root,
      workspaceMissing: true,
    });
    expect(ownerLaunch.stopCalls()).toBe(1);
    expect(existsSync(launchSub)).toBe(false);

    // Missing directory with foreign-host / holder-unknown / owner-unresponsive:
    // non-interactive CLI refuses; interactive stopProjectFromTerminal confirms and settles safely.
    const makeMissingBlocked = async (
      name: string,
      mark: {
        pid: number;
        host: string;
        machine?: string | null;
        boot?: string | null;
        started?: string | null;
      },
    ) => {
      const p = join(dir, name);
      mkdirSync(p);
      const coord = new ServiceCoordination(p, state);
      const port = await unusedPort();
      const lease = coord.acquire({
        ...config,
        endpoint: `http://127.0.0.1:${port}`,
      });
      const ep = lease.registration.epoch;
      writeFileSync(
        coord.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch: ep,
          token: lease.registration.ownerToken,
          pid: mark.pid,
          host: mark.host,
          ...(mark.machine !== undefined ? { machine: mark.machine } : {}),
          boot: mark.boot ?? null,
          started: mark.started ?? null,
        }),
        { mode: 0o600 },
      );
      const { machine: _m, ...regBase } = lease.registration;
      writeFileSync(
        coord.path("registration.json"),
        encoded({
          ...regBase,
          pid: mark.pid,
          host: mark.host,
          ...(mark.machine !== undefined ? { machine: mark.machine } : {}),
          phase: "idle",
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        coord.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: lease.checkout.token,
          runId: lease.checkout.runId,
          pid: mark.pid,
          host: mark.host,
          ...(mark.machine !== undefined ? { machine: mark.machine } : {}),
          root: coord.store.root,
          boot: mark.boot ?? null,
          started: mark.started ?? null,
        }),
        { mode: 0o600 },
      );
      const view = coord.registryView();
      if (view) {
        writeFileSync(
          join(coord.registryDirectory, "roots.json"),
          encoded({
            ...view.value,
            entries: view.value.entries.map((row) =>
              row.root === coord.store.root
                ? {
                    ...row,
                    pid: mark.pid,
                    host: mark.host,
                    ...(mark.machine !== undefined
                      ? { machine: mark.machine }
                      : {}),
                  }
                : row,
            ),
          }),
          { mode: 0o600 },
        );
      }
      rmSync(p, { recursive: true });
      return { path: p, coord };
    };

    const foreignMissing = await makeMissingBlocked("missing-foreign", {
      pid: idlePid,
      host: `${hostname()}-other`,
      machine: null,
    });
    // Non-interactive CLI refuses without bypassing confirmation.
    const nonInteractive = await runCli([
      "stop",
      "--workspace",
      foreignMissing.path,
      "--state-home",
      state,
    ]);
    expect(nonInteractive.code).toBe(1);
    expect(JSON.parse(nonInteractive.stdout)).toMatchObject({
      status: "unavailable",
      workspaceMissing: true,
      diagnosis: { reason: "foreign-host", pid: idlePid },
    });
    // Declining confirmation preserves state.
    const errMute = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const silentProbe = async () => false;
    try {
      const declined = await stopProjectFromTerminal(
        foreignMissing.path,
        state,
        async () => false,
        {},
        silentProbe,
      );
      expect(declined).toMatchObject({
        status: "unavailable",
        workspaceMissing: true,
        diagnosis: { reason: "foreign-host" },
      });
      expect(existsSync(foreignMissing.coord.path("owner.lock"))).toBe(true);
      // Confirming takeover settles without signaling PID.
      const accepted = await stopProjectFromTerminal(
        foreignMissing.path,
        state,
        async () => true,
        {},
        silentProbe,
      );
      expect(accepted).toMatchObject({
        status: "stopped",
        workspaceMissing: true,
      });
      expect(existsSync(foreignMissing.coord.path("owner.lock"))).toBe(false);
      expect(() => process.kill(idlePid, 0)).not.toThrow();

      // holder-unknown on missing directory takes over without signaling PID.
      const unknownMissing = await makeMissingBlocked("missing-unknown", {
        pid: idlePid,
        host: hostname(),
        machine: machineId(),
        boot: null,
        started: null,
      });
      expect(
        await stopProjectFromTerminal(
          unknownMissing.path,
          state,
          async () => true,
          {},
          silentProbe,
        ),
      ).toMatchObject({ status: "stopped", workspaceMissing: true });
      expect(() => process.kill(idlePid, 0)).not.toThrow();

      // owner-unresponsive on missing directory stops exact verified PID after confirmation.
      const targetPid = await spawnIdle();
      const targetStarted = processStart(targetPid);
      const unresponsiveMissing = await makeMissingBlocked(
        "missing-unresponsive",
        {
          pid: targetPid,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: targetStarted,
        },
      );
      const askStop = vi.fn(async () => true);
      expect(
        await stopProjectFromTerminal(
          unresponsiveMissing.path,
          state,
          askStop,
          {},
          silentProbe,
        ),
      ).toMatchObject({ status: "stopped", workspaceMissing: true });
      expect(askStop).toHaveBeenCalledTimes(1);
      expect(() => process.kill(targetPid, 0)).toThrow();
    } finally {
      errMute.mockRestore();
    }
  } finally {
    try {
      process.kill(idlePid, "SIGKILL");
    } catch {
      /* gone */
    }
    await ownerMoved.close();
    await ownerDeleted.close();
    await ownerParent.close();
    await ownerLaunch.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stopAssociatedProject recovers across missing or corrupt local-capability, checkout.lock and registration.json, while blocking epoch conflicts and unprovable ownership", async () => {
  const { dir, state } = fixture();
  const idlePid = await spawnIdle();
  let nextPort = 27423;
  const makeConsistentBlocked = (
    name: string,
    mark: {
      pid: number;
      host: string;
      machine?: string | null;
      boot?: string | null;
      started?: string | null;
    },
  ) => {
    const p = join(dir, name);
    mkdirSync(p);
    const c = new ServiceCoordination(p, state);
    const lease = c.acquire({
      ...config,
      endpoint: `http://127.0.0.1:${nextPort++}`,
    });
    const epoch = lease.registration.epoch;
    writeFileSync(
      c.path("owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch,
        token: lease.registration.ownerToken,
        pid: mark.pid,
        host: mark.host,
        ...(mark.machine !== undefined ? { machine: mark.machine } : {}),
        boot: mark.boot ?? null,
        started: mark.started ?? null,
      }),
      { mode: 0o600 },
    );
    const { machine: _m, ...regBase } = lease.registration;
    writeFileSync(
      c.path("registration.json"),
      encoded({
        ...regBase,
        pid: mark.pid,
        host: mark.host,
        ...(mark.machine !== undefined ? { machine: mark.machine } : {}),
        phase: "idle",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      c.store.lockPath,
      JSON.stringify({
        schema: "cadence-assistant-lock/1",
        token: lease.checkout.token,
        runId: lease.checkout.runId,
        pid: mark.pid,
        host: mark.host,
        ...(mark.machine !== undefined ? { machine: mark.machine } : {}),
        root: c.store.root,
        boot: mark.boot ?? null,
        started: mark.started ?? null,
      }),
      { mode: 0o600 },
    );
    const view = c.registryView();
    if (view) {
      writeFileSync(
        join(c.registryDirectory, "roots.json"),
        encoded({
          ...view.value,
          entries: view.value.entries.map((row) =>
            row.root === c.store.root
              ? {
                  ...row,
                  pid: mark.pid,
                  host: mark.host,
                  ...(mark.machine !== undefined
                    ? { machine: mark.machine }
                    : {}),
                }
              : row,
          ),
        }),
        { mode: 0o600 },
      );
    }
    return { c, root: c.store.root, epoch };
  };

  try {
    // 1. Missing or corrupt local-capability.json, checkout.lock, registration.json:
    // strict inspect() loses epoch, yet lenient owner.lock proof still permits confirmed takeover without signaling PID.
    for (const file of [
      "local-capability.json",
      "checkout.lock",
      "registration.json",
    ] as const) {
      for (const mode of ["missing", "corrupt"] as const) {
        const { c, root, epoch } = makeConsistentBlocked(
          `partial-${file}-${mode}`,
          {
            pid: idlePid,
            host: `${hostname()}-other`,
            machine: null,
          },
        );
        const targetFile =
          file === "checkout.lock" ? c.store.lockPath : c.path(file);
        if (mode === "missing") rmSync(targetFile);
        else writeFileSync(targetFile, "{torn-json");
        // Confirm strict inspect() no longer yields epoch.
        expect(c.inspect()).toEqual({ status: "unavailable" });
        const ask = vi.fn(async () => true);
        const failure = await stopAssociatedProject(
          { id: hash(root), path: root, cwd: root, epoch },
          state,
          { ask, responsive: async () => false },
        );
        expect(failure).toBeUndefined();
        expect(ask).toHaveBeenCalledTimes(1);
        expect(existsSync(c.path("owner.lock"))).toBe(false);
        expect(() => process.kill(idlePid, 0)).not.toThrow();
      }
    }

    // 2. Partial metadata damage with unresponsive verified PID -> stops exact PID after confirmation.
    const victimPid = await spawnIdle();
    const {
      c: victimCoord,
      root: victimRoot,
      epoch: victimEpoch,
    } = makeConsistentBlocked("partial-unresponsive", {
      pid: victimPid,
      host: hostname(),
      machine: machineId(),
      boot: bootId(),
      started: processStart(victimPid),
    });
    rmSync(victimCoord.path("local-capability.json"));
    expect(victimCoord.inspect()).toEqual({ status: "unavailable" });
    const askStop = vi.fn(async () => true);
    expect(
      await stopAssociatedProject(
        {
          id: hash(victimRoot),
          path: victimRoot,
          cwd: victimRoot,
          epoch: victimEpoch,
        },
        state,
        { ask: askStop, responsive: async () => false },
      ),
    ).toBeUndefined();
    expect(askStop).toHaveBeenCalledTimes(1);
    expect(() => process.kill(victimPid, 0)).toThrow();

    // 3. Conflicting epochs across active records -> blocks without ever asking.
    const conflict = makeConsistentBlocked("epoch-conflict", {
      pid: idlePid,
      host: `${hostname()}-other`,
      machine: null,
    });
    const regJson = JSON.parse(
      readFileSync(conflict.c.path("registration.json"), "utf8"),
    );
    writeFileSync(
      conflict.c.path("registration.json"),
      encoded({ ...regJson, epoch: randomUUID() }),
      { mode: 0o600 },
    );
    const askConflict = vi.fn(async () => true);
    const conflictRes = await stopAssociatedProject(
      {
        id: hash(conflict.root),
        path: conflict.root,
        cwd: conflict.root,
        epoch: conflict.epoch,
      },
      state,
      { ask: askConflict, responsive: async () => false },
    );
    expect(conflictRes).toMatchObject({
      target: "project",
      project: conflict.root,
      status: "blocked",
    });
    expect(askConflict).not.toHaveBeenCalled();
    expect(existsSync(conflict.c.path("owner.lock"))).toBe(true);

    // 4. Unprovable ownership (only checkout.lock without any epoch-bearing record) -> refuses without asking.
    const unprovable = makeConsistentBlocked("no-epoch-proof", {
      pid: idlePid,
      host: `${hostname()}-other`,
      machine: null,
    });
    rmSync(unprovable.c.path("owner.lock"));
    rmSync(unprovable.c.path("registration.json"));
    rmSync(unprovable.c.path("local-capability.json"));
    const regView = unprovable.c.registryView();
    if (regView) {
      writeFileSync(
        join(unprovable.c.registryDirectory, "roots.json"),
        encoded({
          ...regView.value,
          entries: regView.value.entries.filter(
            (r) => r.root !== unprovable.root,
          ),
        }),
        { mode: 0o600 },
      );
    }
    const askUnprovable = vi.fn(async () => true);
    expect(
      await stopAssociatedProject(
        {
          id: hash(unprovable.root),
          path: unprovable.root,
          cwd: unprovable.root,
          epoch: unprovable.epoch,
        },
        state,
        { ask: askUnprovable, responsive: async () => false },
      ),
    ).toMatchObject({
      target: "project",
      project: unprovable.root,
      status: "blocked",
      reason: "foreign-host",
    });
    expect(askUnprovable).not.toHaveBeenCalled();
    expect(existsSync(unprovable.c.store.lockPath)).toBe(true);

    // 5. Proven successor epoch -> untouched, never asked.
    const successor = makeConsistentBlocked("proven-successor", {
      pid: idlePid,
      host: `${hostname()}-other`,
      machine: null,
    });
    rmSync(successor.c.path("local-capability.json"));
    const askSuccessor = vi.fn(async () => true);
    expect(
      await stopAssociatedProject(
        {
          id: hash(successor.root),
          path: successor.root,
          cwd: successor.root,
          epoch: randomUUID(),
        },
        state,
        { ask: askSuccessor, responsive: async () => false },
      ),
    ).toBeUndefined();
    expect(askSuccessor).not.toHaveBeenCalled();
    expect(existsSync(successor.c.path("owner.lock"))).toBe(true);

    // 6. Replacement during confirmation invalidates consent (holder-changed).
    const raced = makeConsistentBlocked("confirm-raced", {
      pid: idlePid,
      host: `${hostname()}-other`,
      machine: null,
    });
    rmSync(raced.c.path("local-capability.json"));
    const askRaced = vi.fn(async () => {
      const origLock = JSON.parse(
        readFileSync(raced.c.path("owner.lock"), "utf8"),
      );
      writeFileSync(
        raced.c.path("owner.lock"),
        encoded({ ...origLock, token: randomUUID() }),
        { mode: 0o600 },
      );
      return true;
    });
    expect(
      await stopAssociatedProject(
        {
          id: hash(raced.root),
          path: raced.root,
          cwd: raced.root,
          epoch: raced.epoch,
        },
        state,
        { ask: askRaced, responsive: async () => false },
      ),
    ).toMatchObject({
      target: "project",
      project: raced.root,
      status: "blocked",
      reason: "holder-changed",
    });
    expect(askRaced).toHaveBeenCalledTimes(1);
    expect(existsSync(raced.c.path("owner.lock"))).toBe(true);
  } finally {
    try {
      process.kill(idlePid, "SIGKILL");
    } catch {
      /* gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

it("explicit project open --agent-dir conflicts with persisted host-config while browser default reuses it", async () => {
  const { dir, root, state } = fixture();
  const savedAgent = join(dir, "agent-saved");
  const otherAgent = join(dir, "agent-other");
  for (const a of [savedAgent, otherAgent]) {
    mkdirSync(a, { mode: 0o700 });
    writeFileSync(join(a, "auth.json"), "{}", { mode: 0o600 });
  }
  const owner = await startLoopbackProjectOwner(root, state, {
    agentDir: savedAgent,
  });
  try {
    const before = readFileSync(owner.c.path("host-config.json"), "utf8");
    // Explicit mismatched --agent-dir on CLI `project open` refuses with conflict.
    const conflict = await runCli([
      "project",
      "open",
      root,
      "--agent-dir",
      otherAgent,
      "--state-home",
      state,
    ]);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain('"code":"conflict"');
    expect(readFileSync(owner.c.path("host-config.json"), "utf8")).toBe(before);

    // Omitting --agent-dir reuses the running project cleanly.
    const reused = await runCli([
      "project",
      "open",
      root,
      "--state-home",
      state,
    ]);
    expect(reused.code).toBe(0);
    expect(JSON.parse(reused.stdout)).toMatchObject({
      status: "alive",
      workspace: owner.c.store.root,
    });

    // Browser preparation passes the workbench's default agentDir only for new projects;
    // existing projects reuse their persisted selection without conflict.
    const browserRes = await openProjectDirectory(
      root,
      state,
      otherAgent,
      new URL("./never-start.mjs", import.meta.url),
    ).catch((e) => e);
    // Fake server has no token-link route, so it reaches privateLink (past selectStart) without conflict.
    expect(browserRes).not.toMatchObject({ code: "conflict" });
    expect(readFileSync(owner.c.path("host-config.json"), "utf8")).toBe(before);
  } finally {
    await owner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("verbose status reads each recorded root's exact host-config after Git re-homing and reports corrupt selection as attention", async () => {
  const { dir, state } = fixture();
  const parentDir = join(dir, "workspace-parent");
  const childDir = join(parentDir, "child-project");
  mkdirSync(childDir, { recursive: true });
  const agentParent = join(dir, "agent-parent");
  const agentChild = join(dir, "agent-child");
  const agentDefault = join(dir, "agent-default");
  for (const a of [agentParent, agentChild, agentDefault]) {
    mkdirSync(a, { mode: 0o700 });
    writeFileSync(join(a, "auth.json"), "{}", { mode: 0o600 });
  }
  // Persist parent's host-config (stopped), then start child before parentDir becomes a Git repo.
  const ownerParent = await startLoopbackProjectOwner(parentDir, state, {
    agentDir: agentParent,
  });
  await ownerParent.close();
  const ownerChild = await startLoopbackProjectOwner(childDir, state, {
    agentDir: agentChild,
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    // Re-home childDir inside a Git repo at parentDir.
    expect(
      spawnSync("git", ["init", "-q", parentDir], { encoding: "utf8" }).status,
    ).toBe(0);
    const before = snapshotTree(state);
    const report = await statusDetails({
      stateHome: state,
      serverConfig: join(dir, "unused.env"),
      agentDir: agentDefault,
    });
    expect(report.status).toBe("ok");
    const childPi = report.pi.find((p) =>
      p.targets.includes(`project ${ownerChild.c.store.root}`),
    );
    expect(childPi).toMatchObject({ agentDir: agentChild, status: "ok" });
    expect(snapshotTree(state)).toEqual(before);

    // Corrupt child's host-config.json: statusDetails reports attention instead of falling back.
    writeFileSync(
      ownerChild.c.path("host-config.json"),
      "{corrupt-host-config",
    );
    const corruptBefore = snapshotTree(state);
    const corruptReport = await statusDetails({
      stateHome: state,
      serverConfig: join(dir, "unused.env"),
      agentDir: agentDefault,
    });
    expect(corruptReport.status).toBe("attention");
    expect(corruptReport.pi).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentDir: null,
          status: "refused",
          error: "corrupt-selected",
          targets: [`project ${ownerChild.c.store.root}`],
        }),
      ]),
    );
    expect(snapshotTree(state)).toEqual(corruptBefore);
  } finally {
    errSpy.mockRestore();
    await ownerChild.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
