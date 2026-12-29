import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { ActivityDiscoveryReader } from "../src/service/activity-discovery.ts";
import type { NativeActivity } from "../src/service/activity-files.ts";
import type { ActivityDiscovery } from "../src/service/contracts/activity.ts";
import {
  decodeGatewaySocketInput,
  GatewayStreamHub,
} from "../src/service/gateway-stream.ts";
import { selfMark } from "../src/service/liveness.ts";
import { WorkbenchStreamHub } from "../src/service/workbench-stream.ts";
import { decodeSocketOutput } from "../src/service-wire.ts";

class FakeSocket extends EventEmitter {
  bufferedAmount = 0;
  terminated = false;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.emit("close");
  }
}

const dirs: string[] = [];
const hubs: GatewayStreamHub[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function sampleActivity(
  epoch: string,
  observedAt: number,
  busy: boolean,
): ActivityDiscovery {
  return {
    kind: "activity-discovery",
    epoch,
    observedAt,
    completeness: "complete",
    unavailable: 0,
    projects: busy
      ? [
          {
            path: "/repo/a",
            activities: [
              {
                id: "cmd-1",
                source: "turn",
                sessionId: "00000000-0000-4000-8000-000000000001",
                cwd: "/repo/a",
                leaf: null,
                history: "shared",
                phase: "turn",
                freshness: "current",
                observedAt,
                epoch: "owner-1",
                instance: null,
                executionCwd: "/repo/a",
              },
            ],
          },
        ]
      : [],
  };
}

describe("GatewayStreamHub & ActivityDiscoveryReader.refresh()", () => {
  it("validates watch/ping inputs strictly", () => {
    const projectId = "a".repeat(64);
    expect(decodeGatewaySocketInput(JSON.stringify({ kind: "ping" }))).toEqual({
      kind: "ping",
    });
    expect(
      decodeGatewaySocketInput(JSON.stringify({ kind: "watch", projectId })),
    ).toEqual({ kind: "watch", projectId });
    expect(
      decodeGatewaySocketInput(
        JSON.stringify({ kind: "watch", projectId: null }),
      ),
    ).toEqual({ kind: "watch", projectId: null });
    expect(() =>
      decodeGatewaySocketInput(
        JSON.stringify({ kind: "watch", projectId: "short" }),
      ),
    ).toThrow();
    expect(() =>
      decodeGatewaySocketInput(JSON.stringify({ kind: "ping", extra: 1 })),
    ).toThrow();
  });

  it("delivers scoped project dirty frames, handles heartbeats, and evicts stale viewers on timeout or revoke", () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "cadence-gw-stream-"));
    dirs.push(dir);
    const relays = new Set<() => void>();
    const projectA = "a".repeat(64);
    const projectB = "b".repeat(64);
    let authOk = true;
    const markStale = vi.fn();
    const hub = new GatewayStreamHub({
      epoch: () => "gw-epoch-1",
      stateHome: dir,
      agentDir: dir,
      activity: {
        read: async () => sampleActivity("gw-epoch-1", Date.now(), false),
        refresh: async () => sampleActivity("gw-epoch-1", Date.now(), false),
        markStale,
      },
      assertCaller: () => {
        if (!authOk) throw new Error("unauthenticated");
      },
      assertHealthy: () => {},
      relays,
      watchDirs: false,
      heartbeatMs: 5000,
      staleMs: 15000,
    });
    hubs.push(hub);

    const sA = new FakeSocket();
    const sB = new FakeSocket();
    hub.attach(sA as unknown as WebSocket, {} as never);
    hub.attach(sB as unknown as WebSocket, {} as never);
    expect(hub.size).toBe(2);
    expect(relays.size).toBe(2);
    expect(JSON.parse(sA.sent[0])).toEqual({
      kind: "pong",
      epoch: "gw-epoch-1",
      watch: false,
    });

    sA.emit(
      "message",
      JSON.stringify({ kind: "watch", projectId: projectA }),
      false,
    );
    sB.emit(
      "message",
      JSON.stringify({ kind: "watch", projectId: projectB }),
      false,
    );

    // Project-only dirty targets only viewers watching that project.
    hub.notifyDirty(["project"], projectA);
    expect(
      sA.sent.some(
        (m) => m.includes('"gateway-dirty"') && m.includes(projectA),
      ),
    ).toBe(true);
    expect(sB.sent.some((m) => m.includes('"gateway-dirty"'))).toBe(false);

    // Activity dirty clears short discovery cache and wakes everyone.
    hub.notifyDirty(["activity"]);
    expect(markStale).toHaveBeenCalledTimes(1);
    expect(sB.sent.some((m) => m.includes('"activity"'))).toBe(true);

    // Keep sA alive with ping, let sB time out at 15s.
    vi.advanceTimersByTime(10000);
    sA.emit("message", JSON.stringify({ kind: "ping" }), false);
    vi.advanceTimersByTime(5000);
    expect(sB.terminated).toBe(true);
    expect(sA.terminated).toBe(false);
    expect(hub.size).toBe(1);

    // Revocation closes remaining viewers synchronously.
    authOk = false;
    hub.closeViewers();
    expect(sA.terminated).toBe(true);
    expect(hub.size).toBe(0);
    expect(relays.size).toBe(0);
  });

  it("ActivityDiscoveryReader.refresh() bypasses the 3s cache while retaining kept unknown entries", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "cadence-gw-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "cadence-gw-state-"));
    dirs.push(repoDir, stateDir);
    let now = 10_000;
    let nativeFail = false;
    let nativeCalls = 0;
    const instanceId = randomUUID();
    const realReader = new ActivityDiscoveryReader({
      stateHome: stateDir,
      agentDir: stateDir,
      epoch: randomUUID(),
      now: () => now,
      candidates: () => [],
      readOwner: async () => {
        throw new Error("unused");
      },
      probe: () => ({ state: "live", reboot: false }),
      resolve: (cwd) => ({ root: cwd, cwd }),
      native: () => {
        nativeCalls++;
        if (nativeFail) return { records: [], unavailable: 1 };
        return {
          unavailable: 0,
          records: [
            {
              schema: "cadence-pi-activity/1",
              instance: instanceId,
              activity: "turn-1",
              scope: "scope-1",
              sessionScope: "session-scope-1",
              sessionId: "00000000-0000-4000-8000-000000000001",
              cwd: repoDir,
              leaf: null,
              phase: "turn",
              startedAt: now,
              renewedAt: now,
              process: {
                pid: process.pid,
                host: hostname(),
                startedAt: 1,
              },
            },
          ],
        };
      },
      secrets: () => [],
    });

    const first = await realReader.read();
    expect(nativeCalls).toBe(1);
    expect(first.projects[0]?.activities[0]?.freshness).toBe("current");

    // Within 3s, read() hits cache; refresh() forces a fresh sweep while keeping `kept`.
    now += 500;
    await realReader.read();
    expect(nativeCalls).toBe(1);

    nativeFail = true;
    const second = await realReader.refresh();
    expect(nativeCalls).toBe(2);
    // Retained activity stays visible as freshness: "unknown" instead of vanishing!
    expect(second.completeness).toBe("partial");
    expect(second.projects[0]?.activities[0]?.freshness).toBe("unknown");
    realReader.close();
  });

  it("broadcasts real activity changes, not reversed native project and member completion order", async () => {
    vi.useFakeTimers();
    const repo = mkdtempSync(join(tmpdir(), "cadence-gw-repo-"));
    const state = mkdtempSync(join(tmpdir(), "cadence-gw-state-"));
    dirs.push(repo, state);
    const epoch = randomUUID();
    const records: NativeActivity[] = ["a", "b", "a"].map((name, i) => ({
      schema: "cadence-pi-activity/1",
      instance: randomUUID(),
      activity: randomUUID(),
      sessionId: randomUUID(),
      scope: "f".repeat(64),
      sessionScope: "e".repeat(64),
      process: selfMark(),
      cwd: join(repo, name, String(i)),
      leaf: null,
      startedAt: Date.now(),
      renewedAt: Date.now(),
    }));
    for (const { cwd } of records) mkdirSync(cwd, { recursive: true });
    let delayed = records[0].cwd;
    const activity = new ActivityDiscoveryReader({
      stateHome: state,
      agentDir: state,
      epoch,
      candidates: () => [],
      readOwner: vi.fn(),
      secrets: () => [],
      probe: () => ({ state: "live", reboot: false }),
      native: () => ({ records, unavailable: 0 }),
      resolve: async (cwd) => {
        if (cwd === delayed) await Promise.resolve();
        return { cwd, root: join(cwd, "..") };
      },
    });
    const hub = new GatewayStreamHub({
      stateHome: state,
      agentDir: state,
      epoch: () => epoch,
      activity,
      assertCaller: () => {},
      assertHealthy: () => {},
      relays: new Set(),
      watchDirs: false,
      idleSweepMs: 4000,
      activeSweepMs: 4000,
      staleMs: 30000,
    });
    hubs.push(hub);
    const socket = new FakeSocket();
    hub.attach(socket as unknown as WebSocket, {} as never);
    await vi.advanceTimersByTimeAsync(4000);
    const first = await activity.read();
    expect(first.projects.map((p) => p.path)).toEqual([
      join(repo, "a"),
      join(repo, "b"),
    ]);
    expect(first.projects[0].activities.map((a) => a.instance)).toEqual(
      [records[0].instance, records[2].instance].sort(),
    );
    delayed = records[2].cwd;
    await vi.advanceTimersByTimeAsync(4000);
    expect(socket.sent.filter((s) => s.includes("gateway-dirty"))).toEqual([]);
    records[0].leaf = "changed";
    await vi.advanceTimersByTimeAsync(4000);
    expect(socket.sent.filter((s) => s.includes("gateway-dirty"))).toHaveLength(
      1,
    );
    activity.close();
  });

  it("supports workflow-transcript dirty topic with runId/stepId and 150ms coalescing", () => {
    vi.useFakeTimers();
    const epoch = randomUUID();
    const runId = randomUUID();
    const hub = new WorkbenchStreamHub(
      () => epoch,
      () => "",
    );
    const events: unknown[] = [];
    hub.subscribe({ conversationId: null, leaf: null }, (event) =>
      events.push(event),
    );

    hub.scheduleDirty(`wf:${runId}:task:1:impl`, ["workflow-transcript"], {
      runId,
      stepId: "task:1:impl",
    });
    hub.scheduleDirty(`wf:${runId}:task:1:impl`, ["workflow-transcript"], {
      runId,
      stepId: "task:1:impl",
    });
    expect(events).toHaveLength(0);
    vi.advanceTimersByTime(150);
    expect(events).toHaveLength(1);
    expect(decodeSocketOutput(events[0])).toEqual({
      kind: "workbench-dirty",
      epoch,
      topics: ["workflow-transcript"],
      runId,
      stepId: "task:1:impl",
    });
    hub.close();
  });
});
