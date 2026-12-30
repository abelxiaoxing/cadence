/** Regression: a `settled` stop-settlement target is terminal.
 *
 * `assertValidTargetTransition` must reject moving a settled target back to
 * `awaiting-close` or `blocked`; otherwise `GatewayStore` persists the
 * regression and `summarizeStopSettlement` again reports a failure for a
 * target that had already settled. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayStore } from "../src/service/gateway-store.ts";
import { hash } from "../src/service/private-files.ts";
import {
  createInitialStopSettlement,
  readStopSettlementFile,
  summarizeStopSettlement,
} from "../src/service/stop-settlement.ts";

const tempDirs: string[] = [];

afterEach(() => {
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
    const server = createNetServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

/** Acquire a gateway, attach a one-target settlement, and drive the target
 * to `{ request: "accepted", settlement: "settled",
 * settlementVia: "confirmed-stop" }` (revision 2). */
async function setupSettledStore() {
  const dir = makeTemp("stop-settlement-settled-terminal-");
  const stateHome = join(dir, "state");
  const agentDir = join(dir, "agent");
  const serverConfig = join(dir, "workbench.env");
  const proj = join(dir, "proj");
  mkdirSync(stateHome, { mode: 0o700 });
  mkdirSync(agentDir, { mode: 0o700 });
  mkdirSync(proj);
  const port = await unusedPort();
  const store = new GatewayStore(serverConfig, stateHome);
  const { registration } = store.acquire(`http://127.0.0.1:${port}`, "tok", {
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
  });
  store.release();
  const before = store.readWithSnapshot();
  if (!before) throw new Error("missing gateway snapshot");
  const attached = store.attachStoppedSettlement(
    registration.epoch,
    before.snapshot,
    createInitialStopSettlement(registration.epoch, [
      { id: hash(proj), path: proj, epoch: randomUUID(), ownerMark: null },
    ]),
  );
  if (!attached) throw new Error("failed to attach settlement");

  const dispatched = store.advanceStoppedSettlementTarget(
    registration.epoch,
    attached.gatewaySnapshot,
    attached.settlementSnapshot,
    0,
    0,
    (target) => ({
      ...target,
      request: "dispatched",
      settlement: "blocked",
      settlementVia: null,
      block: {
        target: "project",
        reason: "stop-unconfirmed",
        pid: null,
      },
    }),
  );
  if (!dispatched) throw new Error("failed to advance to dispatched");

  const settled = store.advanceStoppedSettlementTarget(
    registration.epoch,
    dispatched.gatewaySnapshot,
    dispatched.settlementSnapshot,
    1,
    0,
    (target) => ({
      ...target,
      request: "accepted",
      settlement: "settled",
      settlementVia: "confirmed-stop",
      block: null,
    }),
  );
  if (!settled) throw new Error("failed to advance to settled");
  if (summarizeStopSettlement(settled.record) !== undefined)
    throw new Error("settled record must summarize as fully settled");
  return { store, epoch: registration.epoch, settled, proj };
}

function expectStillSettled(
  store: GatewayStore,
  epoch: string,
  expectedRevision: number,
) {
  const current = store.readWithSnapshot();
  if (!current?.value.stopSettlement)
    throw new Error("missing settlement reference");
  const read = readStopSettlementFile(
    store.files,
    store.directory,
    epoch,
    current.value.stopSettlement,
  );
  expect(read.kind).toBe("ok");
  if (read.kind !== "ok") return;
  expect(read.record.revision).toBe(expectedRevision);
  expect(read.record.targets[0]?.settlement).toBe("settled");
  expect(read.record.targets[0]?.settlementVia).toBe("confirmed-stop");
  expect(summarizeStopSettlement(read.record)).toBeUndefined();
}

describe("settled stop-settlement target is terminal", () => {
  it("rejects advancing a settled target back to awaiting-close", async () => {
    const { store, epoch, settled } = await setupSettledStore();

    const regressed = store.advanceStoppedSettlementTarget(
      epoch,
      settled.gatewaySnapshot,
      settled.settlementSnapshot,
      2,
      0,
      (target) => ({
        ...target,
        request: "accepted",
        settlement: "awaiting-close",
        settlementVia: null,
        block: null,
      }),
    );

    expect(regressed).toBeNull();
    expectStillSettled(store, epoch, 2);
  });

  it("rejects advancing a settled target back to blocked", async () => {
    const { store, epoch, settled } = await setupSettledStore();

    const regressed = store.advanceStoppedSettlementTarget(
      epoch,
      settled.gatewaySnapshot,
      settled.settlementSnapshot,
      2,
      0,
      (target) => ({
        ...target,
        request: "accepted",
        settlement: "blocked",
        settlementVia: null,
        block: {
          target: "project",
          reason: "workers-running",
          pid: null,
        },
      }),
    );

    expect(regressed).toBeNull();
    expectStillSettled(store, epoch, 2);
  });
});
