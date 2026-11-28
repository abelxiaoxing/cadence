// Fast unit tests for gateway preparation concurrency (4B), failure eviction (C1),
// and live-holder registry backoff. Controlled openProjectDirectory; no spawned hosts.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HistoryFiles } from "../src/history/files.ts";
import { decodeProjectEntry } from "../src/service/contracts/gateway.ts";
import {
  ServiceCoordination,
  waitForRegistry,
} from "../src/service/coordination.ts";
import { createGateway } from "../src/service/gateway.ts";
import { selfMark } from "../src/service/liveness.ts";
import { encoded, hash } from "../src/service/private-files.ts";
import { ContractError } from "../src/service-contract.ts";
import { deferred, request } from "./helpers/service-http-fixture.ts";
import { sourceBuild } from "./helpers/source-build.ts";

type OpenProjectHandler = (
  workspace: string,
  stateHome: string,
  agentDir: string,
  hostUrl: URL,
) => Promise<{ path: string; link: string }>;

const openProjectMock = vi.hoisted(() => ({
  fn: undefined as OpenProjectHandler | undefined,
}));

vi.mock("../src/service/maintenance.ts", async (original) => ({
  ...(await original<typeof import("../src/service/maintenance.ts")>()),
  supervisingUnit: () => undefined,
}));

vi.mock("../src/service/cli.ts", async (original) => {
  const actual = await original<typeof import("../src/service/cli.ts")>();
  return {
    ...actual,
    openProjectDirectory: (
      workspace: string,
      stateHome: string,
      agentDir: string,
      hostUrl: URL,
    ) => {
      if (!openProjectMock.fn)
        return actual.openProjectDirectory(
          workspace,
          stateHome,
          agentDir,
          hostUrl,
        );
      return openProjectMock.fn(workspace, stateHome, agentDir, hostUrl);
    },
  };
});

afterEach(() => {
  openProjectMock.fn = undefined;
});

/** The package's fixed public closure plus exactly 20 KaTeX faces. The
 * worktree carries no web/dist build output, so each gateway fixture writes
 * a self-consistent minimal build the real loadWebAssets accepts. */
const WEB_ASSETS = [
  "index.html",
  "assets/start.js",
  "assets/app.webmanifest",
  "assets/icon.svg",
  "assets/icon-192.png",
  "assets/icon-512.png",
  "assets/icon-maskable-512.png",
  "assets/apple-touch-icon.png",
  "assets/cadence.js",
  "assets/cadence.css",
  "assets/react.js",
  "assets/rolldown-runtime.js",
  "assets/markdown.js",
  "assets/highlight-extra.js",
  "assets/timeline-client.js",
  "assets/vis-timeline.js",
  "assets/vis-timeline.css",
  "assets/KaTeX_AMS-Regular.woff2",
  "assets/KaTeX_Caligraphic-Bold.woff2",
  "assets/KaTeX_Caligraphic-Regular.woff2",
  "assets/KaTeX_Fraktur-Bold.woff2",
  "assets/KaTeX_Fraktur-Regular.woff2",
  "assets/KaTeX_Main-Bold.woff2",
  "assets/KaTeX_Main-BoldItalic.woff2",
  "assets/KaTeX_Main-Italic.woff2",
  "assets/KaTeX_Main-Regular.woff2",
  "assets/KaTeX_Math-BoldItalic.woff2",
  "assets/KaTeX_Math-Italic.woff2",
  "assets/KaTeX_SansSerif-Bold.woff2",
  "assets/KaTeX_SansSerif-Italic.woff2",
  "assets/KaTeX_SansSerif-Regular.woff2",
  "assets/KaTeX_Script-Regular.woff2",
  "assets/KaTeX_Size1-Regular.woff2",
  "assets/KaTeX_Size2-Regular.woff2",
  "assets/KaTeX_Size3-Regular.woff2",
  "assets/KaTeX_Size4-Regular.woff2",
  "assets/KaTeX_Typewriter-Regular.woff2",
];
function writeWebAssets(directory: string, contractHash: string): void {
  const sourceHash = createHash("sha256")
    .update("fixture-source")
    .digest("hex");
  const buildId = createHash("sha256")
    .update(JSON.stringify({ sourceHash, contractHash }))
    .digest("hex");
  for (const name of WEB_ASSETS) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `fixture-${name}\n`, { mode: 0o600 });
  }
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      schema: "cadence-web-assets/1",
      sourceHash,
      contractHash,
      buildId,
      assets: WEB_ASSETS.map((name) => ({
        name,
        bytes: Buffer.byteLength(`fixture-${name}\n`),
        sha256: createHash("sha256").update(`fixture-${name}\n`).digest("hex"),
        references: [],
      })),
    }),
    { mode: 0o600 },
  );
}

interface FakeOwner {
  c: ServiceCoordination;
  lease: ReturnType<ServiceCoordination["acquire"]>;
  server: Server;
  endpoint: string;
  epoch: string;
  stopCalls: { count: number };
  close(): Promise<void>;
}

async function startFakeOwner(
  projectPath: string,
  stateHome: string,
): Promise<FakeOwner> {
  const c = new ServiceCoordination(projectPath, stateHome);
  let capability = "";
  let epoch = "";
  const stopCalls = { count: 0 };
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (
      req.url === "/local/v1/admin/status" &&
      req.headers["x-cadence-local"] === capability
    ) {
      // Report the lease phase so Stop join observes a real stopping owner.
      const phase = lease.registration.phase;
      res.end(
        JSON.stringify({
          kind: "ok",
          value: { status: phase === "idle" ? "alive" : phase, epoch },
        }),
      );
      return;
    }
    if (
      req.url === "/local/v1/admin/stop" &&
      req.headers["x-cadence-local"] === capability
    ) {
      stopCalls.count++;
      res.end(
        JSON.stringify({ kind: "ok", value: { status: "accepted", epoch } }),
      );
      setImmediate(() => {
        try {
          c.release(lease);
        } catch {
          /* already released */
        }
      });
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("owner address");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const lease = c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint,
    policyIdentity: hash(`fake-owner-${projectPath}`),
  });
  HistoryFiles.initialize(lease);
  ({ capability, epoch } = c.localAccess());
  return {
    c,
    lease,
    server,
    endpoint,
    epoch,
    stopCalls,
    async close() {
      try {
        c.release(lease);
      } catch {
        /* already released */
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startGateway(dir: string, stateHome: string, agentDir: string) {
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const address = reserve.address();
  if (!address || typeof address === "string") throw Error("gateway address");
  const port = address.port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  const serverConfig = join(dir, "server.env");
  writeFileSync(
    serverConfig,
    `CADENCE_PORT=${port}\nCADENCE_TOKEN=fixture-gateway-token\n`,
    { mode: 0o600 },
  );
  const web = join(dir, "web");
  writeWebAssets(web, sourceBuild.contractHash);
  const gateway = await createGateway(
    {
      kind: "workbench",
      serverConfig,
      stateHome,
      agentDir,
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    },
    new URL("../src/service-host.mjs", import.meta.url),
    { contractHash: sourceBuild.contractHash, webDirectory: web },
  );
  const entered = await request(
    gateway.endpoint,
    "/?token=fixture-gateway-token",
  );
  const cookie = String(entered.headers["set-cookie"]?.[0]).split(";")[0];
  const headers = { Cookie: cookie };
  const entry = JSON.parse(
    (await request(gateway.endpoint, "/workbench/v1", { headers })).text,
  ) as { epoch: string; csrf: string };
  const post = (route: string, body: object) =>
    request(gateway.endpoint, `/workbench/v1/${route}`, {
      method: "POST",
      headers: {
        ...headers,
        Origin: gateway.endpoint,
        "Content-Type": "application/json",
        "X-Cadence-CSRF": entry.csrf,
      },
      body: JSON.stringify({ epoch: entry.epoch, ...body }),
    });
  const select = async (path: string) => {
    const res = await post("select", { path });
    expect(res.status, res.text).toBe(200);
    return decodeProjectEntry(JSON.parse(res.text).project);
  };
  return { gateway, entry, post, select };
}

it("waitForRegistry backs off while a live holder owns registry.lock, never breaks a live lock, and fails fast on a dead lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wait-registry-"));
  const root = join(dir, "project"),
    state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const c = new ServiceCoordination(root, state);
  const lockPath = join(c.registryDirectory, "registry.lock");
  c.files.directory(c.registryDirectory, true);
  try {
    // 1. Live holder releases after 40ms -> succeeds cleanly.
    const liveMark = selfMark();
    const liveLock = c.files.create(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: randomUUID(),
        pid: process.pid,
        host: hostname(),
        boot: liveMark.boot,
        started: liveMark.started,
      }),
    );
    let attempts = 0;
    setTimeout(() => c.files.remove(lockPath, liveLock), 40);
    const result = await waitForRegistry(
      c,
      () => {
        attempts++;
        return c.acquire({
          schema: "cadence-service-owner-config/1",
          endpoint: "http://127.0.0.1:17499",
          policyIdentity: "a".repeat(64),
        });
      },
      { timeoutMs: 1000, intervalMs: 10 },
    );
    expect(attempts).toBeGreaterThan(1);
    result.release();

    // 2. Persistent live lock times out without removing registry.lock.
    const stuckLock = c.files.create(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: randomUUID(),
        pid: process.pid,
        host: hostname(),
        boot: liveMark.boot,
        started: liveMark.started,
      }),
    );
    await expect(
      waitForRegistry(
        c,
        () => {
          throw new ContractError("registry-locked");
        },
        { timeoutMs: 60, intervalMs: 10 },
      ),
    ).rejects.toMatchObject({ code: "registry-locked" });
    expect(existsSync(lockPath)).toBe(true);
    c.files.remove(lockPath, stuckLock);

    // 3. Dead PID lock fails fast without waiting the timeout.
    const deadLock = c.files.create(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: randomUUID(),
        pid: 2147483646,
        host: hostname(),
        boot: liveMark.boot,
        started: "ticks:1",
      }),
    );
    let deadAttempts = 0;
    const startedAt = performance.now();
    await expect(
      waitForRegistry(
        c,
        () => {
          deadAttempts++;
          throw new ContractError("registry-locked");
        },
        { timeoutMs: 1000, intervalMs: 25 },
      ),
    ).rejects.toMatchObject({ code: "registry-locked" });
    expect(deadAttempts).toBe(1);
    expect(performance.now() - startedAt).toBeLessThan(200);
    c.files.remove(lockPath, deadLock);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("C1: evicts settled preparation failures past the 64-entry FIFO cap without capacity DoS and never replays failed commandIds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-c1-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    projectDir = join(dir, "project");
  for (const p of [stateHome, agentDir, projectDir])
    mkdirSync(p, { mode: 0o700 });
  const owners: FakeOwner[] = [];
  let calls = 0;
  let shouldFail = true;
  openProjectMock.fn = async (workspace, sh) => {
    calls++;
    if (shouldFail) throw new ContractError("unavailable");
    const owner = await startFakeOwner(workspace, sh);
    owners.push(owner);
    return { path: owner.c.store.root, link: `${owner.endpoint}/?token=ok` };
  };
  const { gateway, post, select } = await startGateway(
    dir,
    stateHome,
    agentDir,
  );
  try {
    const project = await select(projectDir);
    const failedIds: string[] = [];
    // Exceed the 64-entry settled-failure FIFO cap by 2 so indices 0..1 evict
    // while indices 2..65 remain bounded in memory and inFlight stays clear.
    for (let i = 0; i < 66; i++) {
      const commandId = randomUUID();
      failedIds.push(commandId);
      const res = await post("prepare-send", {
        projectId: project.id,
        commandId,
      });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.text)).toMatchObject({
        kind: "error",
        error: { code: "unavailable", effect: "uncertain" },
      });
    }
    expect(calls).toBe(66);

    // Retrying retained entries (oldest surviving index 2 and newest index 65)
    // returns the recorded failure without replay.
    for (const keptId of [failedIds[2], failedIds[65]]) {
      const keptRetry = await post("prepare-send", {
        projectId: project.id,
        commandId: keptId,
      });
      expect(keptRetry.status).toBe(400);
      expect(JSON.parse(keptRetry.text)).toMatchObject({
        kind: "error",
        error: { code: "unavailable", effect: "uncertain" },
      });
    }
    expect(calls).toBe(66);

    // Retrying evicted older entries (0 and 1) hits the disk intent receipt and
    // fails closed with receipt-inconclusive without replay.
    for (const evictedId of [failedIds[0], failedIds[1]]) {
      const evictedRetry = await post("prepare-send", {
        projectId: project.id,
        commandId: evictedId,
      });
      expect(evictedRetry.status).toBe(400);
      expect(JSON.parse(evictedRetry.text)).toMatchObject({
        kind: "error",
        error: { code: "receipt-inconclusive", effect: "uncertain" },
      });
    }
    expect(calls).toBe(66);

    // Subsequent valid preparation succeeds cleanly (no permanent capacity DoS).
    shouldFail = false;
    const ok = await post("prepare-send", {
      projectId: project.id,
      commandId: randomUUID(),
    });
    expect(ok.status, ok.text).toBe(200);
    expect(calls).toBe(67);
    expect(decodeProjectEntry(JSON.parse(ok.text).project).epoch).toBe(
      owners[0].epoch,
    );
  } finally {
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    for (const o of owners) await o.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("4B: prepares distinct projects concurrently up to 4 without cross-project blocking, and coalesces same-project concurrency onto the warm fast path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-4b-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent");
  mkdirSync(stateHome, { mode: 0o700 });
  mkdirSync(agentDir, { mode: 0o700 });
  const projectDirs = Array.from({ length: 5 }, (_, i) => {
    const p = join(dir, `proj-${i}`);
    mkdirSync(p, { mode: 0o700 });
    return p;
  });
  const owners: FakeOwner[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<void>>>();
  const started: string[] = [];
  const callsByProject = new Map<string, number>();

  openProjectMock.fn = async (workspace, sh) => {
    const root = new ServiceCoordination(workspace, sh).store.root;
    started.push(root);
    callsByProject.set(root, (callsByProject.get(root) ?? 0) + 1);
    const gate = gates.get(root);
    if (gate) await gate.promise;
    const owner = await startFakeOwner(workspace, sh);
    owners.push(owner);
    return { path: owner.c.store.root, link: `${owner.endpoint}/?token=ok` };
  };

  const { gateway, post, select } = await startGateway(
    dir,
    stateHome,
    agentDir,
  );
  try {
    const projects = await Promise.all(projectDirs.map((p) => select(p)));
    // Hold project 0 in-flight.
    const gate0 = deferred();
    gates.set(projects[0].path, gate0);

    const req0 = post("prepare-send", {
      projectId: projects[0].id,
      commandId: randomUUID(),
    });
    await vi.waitFor(() => expect(started).toContain(projects[0].path));

    // While project 0 is blocked, project 1 prepares and completes immediately.
    const req1 = await post("prepare-send", {
      projectId: projects[1].id,
      commandId: randomUUID(),
    });
    expect(req1.status, req1.text).toBe(200);
    expect(
      decodeProjectEntry(JSON.parse(req1.text).project).epoch,
    ).toBeTruthy();

    // Two concurrent tabs on the SAME cold project 0: tab2 waits pre-admission,
    // then hits the warm fast path once tab1 finishes (zero extra openProjectDirectory,
    // zero extra commands/*.json file).
    const beforeFiles = new Set(readdirSync(gateway.store.path("commands")));
    const tab2Id = randomUUID();
    const tab2 = post("prepare-send", {
      projectId: projects[0].id,
      commandId: tab2Id,
    });

    // Hold projects 2, 3, 4 simultaneously -> total 4 in-flight (0, 2, 3, 4).
    const gate2 = deferred(),
      gate3 = deferred(),
      gate4 = deferred();
    gates.set(projects[2].path, gate2);
    gates.set(projects[3].path, gate3);
    gates.set(projects[4].path, gate4);
    const req2 = post("prepare-send", {
      projectId: projects[2].id,
      commandId: randomUUID(),
    });
    const req3 = post("prepare-send", {
      projectId: projects[3].id,
      commandId: randomUUID(),
    });
    const req4 = post("prepare-send", {
      projectId: projects[4].id,
      commandId: randomUUID(),
    });
    await vi.waitFor(() =>
      expect(
        [projects[0], projects[2], projects[3], projects[4]].every((p) =>
          started.includes(p.path),
        ),
      ).toBe(true),
    );

    // A 5th distinct cold project exceeds MAX_CONCURRENT_PREPARATIONS (4) with effect: "none".
    const proj5Dir = join(dir, "proj-5");
    mkdirSync(proj5Dir, { mode: 0o700 });
    const proj5 = await select(proj5Dir);
    const overflowId = randomUUID();
    const overflow = await post("prepare-send", {
      projectId: proj5.id,
      commandId: overflowId,
    });
    expect(overflow.status).toBe(400);
    expect(JSON.parse(overflow.text)).toMatchObject({
      kind: "error",
      error: { code: "capacity", effect: "none" },
    });
    expect(existsSync(gateway.store.path(`commands/${overflowId}.json`))).toBe(
      false,
    );

    // Release all held preparations.
    gate0.resolve();
    gate2.resolve();
    gate3.resolve();
    gate4.resolve();
    const [res0, resTab2, res2, res3, res4] = await Promise.all([
      req0,
      tab2,
      req2,
      req3,
      req4,
    ]);
    for (const r of [res0, resTab2, res2, res3, res4])
      expect(r.status, r.text).toBe(200);
    // Tab 2 received the exact same project & epoch as tab 1 without launching again
    // and without writing an intent file for tab2Id.
    expect(JSON.parse(resTab2.text)).toEqual(JSON.parse(res0.text));
    expect(callsByProject.get(projects[0].path)).toBe(1);
    expect(existsSync(gateway.store.path(`commands/${tab2Id}.json`))).toBe(
      false,
    );
    expect(beforeFiles.size).toBeGreaterThan(0);
  } finally {
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    for (const o of owners) await o.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("4B: gateway stop rejects queued same-project waiters pre-admission with effect: none while settling in-flight work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-stop-queue-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    projectDir = join(dir, "project");
  for (const p of [stateHome, agentDir, projectDir])
    mkdirSync(p, { mode: 0o700 });
  const owners: FakeOwner[] = [];
  const gate = deferred();
  const started = deferred();
  openProjectMock.fn = async (workspace, sh) => {
    started.resolve();
    await gate.promise;
    const owner = await startFakeOwner(workspace, sh);
    owners.push(owner);
    return { path: owner.c.store.root, link: `${owner.endpoint}/?token=ok` };
  };
  const { gateway, post, select } = await startGateway(
    dir,
    stateHome,
    agentDir,
  );
  try {
    const project = await select(projectDir);
    const first = post("prepare-send", {
      projectId: project.id,
      commandId: randomUUID(),
    });
    await started.promise;

    const queuedId = randomUUID();
    const queued = post("prepare-send", {
      projectId: project.id,
      commandId: queuedId,
    });
    // Give the queued request a tick to enter the per-project queue.
    await new Promise((r) => setTimeout(r, 30));

    // Stop gateway while first is in-flight and queued is waiting.
    gateway.stop();
    const queuedRes = await queued;
    expect(queuedRes.status).toBe(400);
    expect(JSON.parse(queuedRes.text)).toMatchObject({
      kind: "error",
      error: { code: "quarantine", effect: "none" },
    });
    expect(existsSync(gateway.store.path(`commands/${queuedId}.json`))).toBe(
      false,
    );

    // In-flight preparation still settles cleanly before stop finishes.
    gate.resolve();
    await first;
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
  } finally {
    gate.resolve();
    for (const o of owners) await o.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("Stop joins a stopping owner to its confirmed stop without re-issuing Stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-stop-stopping-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    projectDir = join(dir, "project");
  for (const p of [stateHome, agentDir, projectDir])
    mkdirSync(p, { mode: 0o700 });
  const owner = await startFakeOwner(projectDir, stateHome);
  const { gateway, select } = await startGateway(dir, stateHome, agentDir);
  try {
    const project = await select(projectDir);
    gateway.store.saveProject({ ...project, epoch: owner.epoch });
    // The owner is already stopping; it will not accept another Stop.
    owner.lease.phase("stopping");
    gateway.stop();
    // The join must wait for the owner's convergence, not skip it.
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopping"),
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(gateway.store.inspect().status).toBe("stopping");
    expect(owner.stopCalls.count).toBe(0);
    // Converge the owner; the join observes the confirmed stop.
    await owner.close();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    expect(owner.stopCalls.count).toBe(0);
  } finally {
    await owner.close();
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

it("Stop tolerates a transient live registry.lock while joining an alive owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-stop-lock-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    projectDir = join(dir, "project");
  for (const p of [stateHome, agentDir, projectDir])
    mkdirSync(p, { mode: 0o700 });
  const owner = await startFakeOwner(projectDir, stateHome);
  const { gateway, select } = await startGateway(dir, stateHome, agentDir);
  try {
    const project = await select(projectDir);
    gateway.store.saveProject({ ...project, epoch: owner.epoch });
    // A transient live registry lock during the join's status read.
    const c = owner.c;
    const lockPath = join(c.registryDirectory, "registry.lock");
    c.files.directory(c.registryDirectory, true);
    const liveMark = selfMark();
    const liveLock = c.files.create(
      lockPath,
      encoded({
        schema: "cadence-service-registry-lock/1",
        token: randomUUID(),
        pid: process.pid,
        host: hostname(),
        boot: liveMark.boot,
        started: liveMark.started,
      }),
    );
    setTimeout(() => c.files.remove(lockPath, liveLock), 40);
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    // The alive owner was still stopped via stopService, not skipped.
    expect(owner.stopCalls.count).toBe(1);
  } finally {
    await owner.close();
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

it("prepare re-observes the slot and reuses a warm owner launched while queued", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-prep-warm-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    projectDir = join(dir, "project");
  for (const p of [stateHome, agentDir, projectDir])
    mkdirSync(p, { mode: 0o700 });
  const owners: FakeOwner[] = [];
  let calls = 0;
  const gate = deferred();
  openProjectMock.fn = async (workspace, sh) => {
    calls++;
    await gate.promise;
    const owner = await startFakeOwner(workspace, sh);
    owners.push(owner);
    return { path: owner.c.store.root, link: `${owner.endpoint}/?token=ok` };
  };
  const { gateway, post, select } = await startGateway(
    dir,
    stateHome,
    agentDir,
  );
  try {
    const project = await select(projectDir);
    // First request holds the slot (openProjectMock.fn is gated).
    const first = post("prepare-send", {
      projectId: project.id,
      commandId: randomUUID(),
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    // Second request on the same project is queued pre-admission.
    const second = post("prepare-send", {
      projectId: project.id,
      commandId: randomUUID(),
    });
    await new Promise((r) => setTimeout(r, 30));
    // Release the gate; the first request completes (warm owner alive + associated).
    gate.resolve();
    const [res1, res2] = await Promise.all([first, second]);
    expect(res1.status, res1.text).toBe(200);
    expect(res2.status, res2.text).toBe(200);
    // The second request reused the warm owner (no second openProjectDirectory).
    expect(calls).toBe(1);
    expect(JSON.parse(res2.text)).toEqual(JSON.parse(res1.text));
  } finally {
    gate.resolve();
    for (const o of owners) await o.close();
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

it("prepare re-observes the slot and honours CADENCE_AUTOSTART=0 when the owner stops while queued", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-prep-autostart-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    projectDir = join(dir, "project");
  for (const p of [stateHome, agentDir, projectDir])
    mkdirSync(p, { mode: 0o700 });
  const owners: FakeOwner[] = [];
  let calls = 0;
  const gate = deferred();
  openProjectMock.fn = async (workspace, sh) => {
    calls++;
    const owner = await startFakeOwner(workspace, sh);
    owners.push(owner);
    await gate.promise; // Hold after launching the owner.
    return { path: owner.c.store.root, link: `${owner.endpoint}/?token=ok` };
  };
  const { gateway, post, select } = await startGateway(
    dir,
    stateHome,
    agentDir,
  );
  try {
    const project = await select(projectDir);
    // Holding request launches the owner and holds the slot (no autostart gate yet).
    const first = post("prepare-send", {
      projectId: project.id,
      commandId: randomUUID(),
    });
    await vi.waitFor(() => expect(owners.length).toBe(1));
    // Now enable the autostart gate (the owner is already alive).
    process.env.CADENCE_AUTOSTART = "0";
    // Second request: pre-slot sees the owner alive (allowed), queued.
    const second = post("prepare-send", {
      projectId: project.id,
      commandId: randomUUID(),
    });
    await new Promise((r) => setTimeout(r, 30));
    // Stop the owner while the second request is waiting.
    for (const o of owners) await o.close();
    // Release the gate; the first request completes (releasing the slot).
    gate.resolve();
    await first;
    const res2 = await second;
    expect(res2.status).toBe(400);
    expect(JSON.parse(res2.text)).toMatchObject({
      kind: "error",
      error: { code: "unsupported-context", effect: "none" },
    });
    // No second launch.
    expect(calls).toBe(1);
  } finally {
    gate.resolve();
    for (const o of owners) await o.close();
    delete process.env.CADENCE_AUTOSTART;
    gateway.stop();
    await vi.waitFor(() =>
      expect(gateway.store.inspect().status).toBe("stopped"),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});
