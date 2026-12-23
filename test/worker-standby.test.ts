// @module-tag slow
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  observeProcesses,
  runProcess,
  safeChildEnv,
  setStandbyPool,
  WorkerStandbyPool,
} from "../src/subagent-process.ts";

const dirs: string[] = [];
const pools: WorkerStandbyPool[] = [];

beforeEach(() => {
  for (const name of [
    "http_proxy",
    "https_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "all_proxy",
    "ALL_PROXY",
    "no_proxy",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ])
    vi.stubEnv(name, undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStandbyPool(undefined);
  observeProcesses(undefined);
  for (const pool of pools.splice(0)) await pool.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("WorkerStandbyPool", () => {
  it("claims an exact-match standby child once, rejects mismatched env/cwd, and accounts ProcessObserver cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-standby-"));
    dirs.push(root);
    const script = join(root, "standby-fixture.mjs");
    writeFileSync(
      script,
      [
        "const chunks = [];",
        "for await (const c of process.stdin) chunks.push(c);",
        "const body = Buffer.concat(chunks).toString('utf8');",
        "if (body.length === 0 && process.env.CADENCE_STANDBY_WORKER === '1') process.exit(0);",
        "process.stdout.write(JSON.stringify({ pid: process.pid, body }) + '\\n');",
      ].join("\n"),
    );

    const launched: number[] = [];
    const closed: number[] = [];
    observeProcesses({
      launched: (pid) => launched.push(pid),
      closed: (pid) => closed.push(pid),
    });

    const pool = new WorkerStandbyPool({ script, idleMs: 60_000 });
    pools.push(pool);
    pool.warm(root);
    await vi.waitFor(() => expect(pool.hasStandby).toBe(true));
    expect(launched).toHaveLength(1);
    const standbyPid = launched[0];

    // Mismatched cwd or env must not claim the standby child.
    expect(
      pool.claim({
        command: process.execPath,
        args: [script],
        cwd: join(root, "other"),
        env: safeChildEnv(),
      }),
    ).toBeUndefined();
    expect(
      pool.claim({
        command: process.execPath,
        args: [script],
        cwd: root,
        env: { ...safeChildEnv(), TMPDIR: join(root, "custom-tmp") },
      }),
    ).toBeUndefined();
    expect(pool.hasStandby).toBe(true);

    // Exact match claims the already-spawned child.
    const claimed = pool.claim({
      command: process.execPath,
      args: [script],
      cwd: root,
      env: safeChildEnv(),
    });
    expect(claimed?.pid).toBe(standbyPid);
    expect(pool.hasStandby).toBe(false);

    claimed?.stdin.end();
    await new Promise<void>((resolve) =>
      claimed?.once("close", () => resolve()),
    );
    // Claimed child close is owned by runProcess; pool itself must not double-record close.
    expect(closed).toEqual([]);

    // Unclaimed standby child cleanly exits on pool.close() and records closed once.
    pool.warm(root);
    await vi.waitFor(() => expect(pool.hasStandby).toBe(true));
    const idlePid = launched[1];
    await pool.close();
    expect(pool.hasStandby).toBe(false);
    expect(closed).toEqual([idlePid]);
  });

  it("runProcess adopts a matching standby child, handles onLifecycle failures cleanly, and settles failed spawns", async () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-standby-run-"));
    dirs.push(root);
    const script = join(root, "standby-echo.mjs");
    writeFileSync(
      script,
      [
        "const chunks = [];",
        "for await (const c of process.stdin) chunks.push(c);",
        "const body = Buffer.concat(chunks).toString('utf8');",
        "if (body.length === 0 && process.env.CADENCE_STANDBY_WORKER === '1') process.exit(0);",
        "process.stdout.write('adopted:' + process.pid + ':' + body);",
      ].join("\n"),
    );

    const launched: number[] = [];
    const closed: number[] = [];
    observeProcesses({
      launched: (pid) => launched.push(pid),
      closed: (pid) => closed.push(pid),
    });

    const pool = new WorkerStandbyPool({ script, idleMs: 60_000 });
    pools.push(pool);
    setStandbyPool(pool);
    pool.warm(root);
    await vi.waitFor(() => expect(pool.hasStandby).toBe(true));
    const standbyPid = launched[0];

    const result = await runProcess({
      command: process.execPath,
      args: [script],
      cwd: root,
      input: "hello",
      env: safeChildEnv(),
      protocol: true,
      signal: new AbortController().signal,
      onAuth: async () => ({ ok: true, apiKey: "k" }),
    });
    expect(launched).toEqual([standbyPid]);
    expect(closed).toEqual([standbyPid]);
    expect(result.closed).toBe(true);
    expect(result.exitCode).toBe(0);

    // An onLifecycle error on an adopted child stops and closes the child cleanly.
    pool.warm(root);
    await vi.waitFor(() => expect(pool.hasStandby).toBe(true));
    const secondPid = launched[1];
    const failed = await runProcess({
      command: process.execPath,
      args: [script],
      cwd: root,
      input: "hello",
      env: safeChildEnv(),
      protocol: true,
      signal: new AbortController().signal,
      onAuth: async () => ({ ok: true, apiKey: "k" }),
      onLifecycle: () => {
        throw new Error("lease-lost");
      },
    });
    expect(failed.outcome).toBe("failed");
    expect(failed.closed).toBe(true);
    expect(closed).toEqual([standbyPid, secondPid]);

    // A failed spawn (missing cwd) never hangs pool.close().
    const broken = new WorkerStandbyPool({ script, idleMs: 60_000 });
    pools.push(broken);
    broken.warm(join(root, "does-not-exist"));
    await expect(broken.close()).resolves.toBeUndefined();
  });
});
