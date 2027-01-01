import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HistoryLive } from "../src/history/live.ts";
import {
  HistoryProjection,
  type ReadEnvironment,
} from "../src/history/projection.ts";
import { HistoryReader } from "../src/history/reader.ts";
import type {
  CommitNotice,
  HistoryCommitSource,
} from "../src/history/retained.ts";
import {
  LIMITS,
  type LiveEvent,
  publicError,
} from "../src/service-contract.ts";
import {
  admitFixtureRun,
  historyFixture,
  ownerFact,
} from "./helpers/history-fixture.ts";

function environment(f: ReturnType<typeof historyFixture>): ReadEnvironment {
  return {
    session: () => ({
      protocol: 1,
      storeId: f.files.format.storeId,
      epoch: f.link.epoch,
      authority: "local",
      accessGeneration: 1,
      csrf: null,
      capabilities: { actions: false, manualChecks: false, history: true },
    }),
    workspace: () => ({
      rootLabel: "fixture",
      models: [],
      context: {
        status: "unavailable",
        workspaceId: f.files.format.workspaceId,
        taskId: null,
        error: publicError("unavailable"),
      },
    }),
    context: (taskId) => ({
      status: "available",
      version: { ...f.context, task: { ...f.context.task!, id: taskId } },
    }),
    checks: () => ({ revision: 1, selections: [] }),
    legacyTasks: () => [],
  };
}

function controllableSource(f: ReturnType<typeof historyFixture>) {
  const observers = new Set<(notice: CommitNotice) => void>();
  const source: HistoryCommitSource = {
    files: f.files,
    get committedSeq() {
      return f.writer.committedSeq;
    },
    subscribeCommitted(callback) {
      observers.add(callback);
      return () => {
        observers.delete(callback);
      };
    },
  };
  return {
    source,
    get observerCount() {
      return observers.size;
    },
    emit(notice: CommitNotice) {
      for (const observer of [...observers]) {
        try {
          observer(notice);
        } catch (error) {
          observers.delete(observer);
          throw error;
        }
      }
    },
  };
}

describe("HistoryLive watermark failure resilience", () => {
  it("handles watermark failure on gap commit without throwing, losing pending drain, or dropping subsequent commits", async () => {
    const f = historyFixture();
    await f.writer.commit(f.intent);
    await admitFixtureRun(f);

    const env = environment(f);
    const baseSession = env.session;
    let failSessionCalls = 0;
    env.session = () => {
      if (failSessionCalls > 0) {
        failSessionCalls--;
        throw new Error("transient session failure");
      }
      return baseSession();
    };

    const projection = new HistoryProjection(HistoryReader.open(f.c)!, env);
    const hub = controllableSource(f);
    const live = new HistoryLive(hub.source, projection);
    const runScope = { kind: "run" as const, id: f.link.runId };
    const v1Events: LiveEvent[] = [];
    const v2Events: LiveEvent[] = [];
    const stop1 = live.subscribe(runScope, (e) => v1Events.push(e));
    const stop2 = live.subscribe(runScope, (e) => v2Events.push(e));

    try {
      await projection.snapshot(runScope);
      await ownerFact(f, {
        kind: "gate",
        lane: "reader",
        state: "waiting",
        checkoutGeneration: 0,
      });

      // Fail only v1's watermark during the gap callback; v2 and drain should continue.
      failSessionCalls = 1;
      expect(() =>
        hub.emit({
          seq: f.writer.committedSeq,
          tasks: [f.link.taskId],
          runs: [f.link.runId],
          gap: true,
        }),
      ).not.toThrow();
      expect(hub.observerCount).toBe(1);

      await expect
        .poll(() => v2Events.some((e) => e.kind === "heartbeat"))
        .toBe(true);
      await expect
        .poll(() => v2Events.some((e) => e.kind === "update"))
        .toBe(true);
      expect(v1Events).toEqual([]);
      expect(live.replay(f.link.runId, "0")).not.toBeNull();

      // Subsequent commits still deliver updates to surviving and new viewers.
      const v3Events: LiveEvent[] = [];
      const stop3 = live.subscribe(runScope, (e) => v3Events.push(e));
      try {
        await projection.snapshot(runScope);
        v2Events.length = 0;
        await ownerFact(f, {
          kind: "gate",
          lane: "reader",
          state: "held",
          checkoutGeneration: 0,
        });
        hub.emit({
          seq: f.writer.committedSeq,
          tasks: [f.link.taskId],
          runs: [f.link.runId],
          gap: false,
        });
        await expect
          .poll(() => v2Events.filter((e) => e.kind === "update").length)
          .toBe(1);
        await expect
          .poll(() => v3Events.filter((e) => e.kind === "update").length)
          .toBe(1);
        expect(v1Events).toEqual([]);
      } finally {
        stop3();
      }
    } finally {
      stop1();
      stop2();
      live.close();
    }
  });

  it("handles watermark failure on pending overflow commit without throwing or breaking future updates", async () => {
    const f = historyFixture();
    await f.writer.commit(f.intent);
    await admitFixtureRun(f);

    const env = environment(f);
    const baseSession = env.session;
    let failSessionCalls = 0;
    env.session = () => {
      if (failSessionCalls > 0) {
        failSessionCalls--;
        throw new Error("overflow session failure");
      }
      return baseSession();
    };

    const projection = new HistoryProjection(HistoryReader.open(f.c)!, env);
    const hub = controllableSource(f);
    const live = new HistoryLive(hub.source, projection);
    const runScope = { kind: "run" as const, id: f.link.runId };
    const v1Events: LiveEvent[] = [];
    const v2Events: LiveEvent[] = [];
    const stop1 = live.subscribe(runScope, (e) => v1Events.push(e));
    const stop2 = live.subscribe(runScope, (e) => v2Events.push(e));

    try {
      await projection.snapshot(runScope);
      const overflowRuns = Array.from(
        { length: LIMITS.maxPageEntries + 1 },
        () => randomUUID(),
      );

      failSessionCalls = 1;
      expect(() =>
        hub.emit({
          seq: f.writer.committedSeq,
          tasks: [],
          runs: overflowRuns,
          gap: false,
        }),
      ).not.toThrow();
      expect(hub.observerCount).toBe(1);

      await expect
        .poll(() => v2Events.some((e) => e.kind === "heartbeat"))
        .toBe(true);
      expect(v1Events).toEqual([]);

      v2Events.length = 0;
      await ownerFact(f, {
        kind: "gate",
        lane: "reader",
        state: "waiting",
        checkoutGeneration: 0,
      });
      hub.emit({
        seq: f.writer.committedSeq,
        tasks: [f.link.taskId],
        runs: [f.link.runId],
        gap: false,
      });
      await expect
        .poll(() => v2Events.filter((e) => e.kind === "update").length)
        .toBe(1);
    } finally {
      stop1();
      stop2();
      live.close();
    }
  });

  it("isolates watermark failure on viewer queue overflow during drain without dropping other viewers", async () => {
    const f = historyFixture();
    await f.writer.commit(f.intent);
    await admitFixtureRun(f);

    const env = environment(f);
    const baseSession = env.session;
    let failOnCall = -1;
    let sessionCalls = 0;
    env.session = () => {
      sessionCalls++;
      if (sessionCalls === failOnCall) {
        throw new Error("queue overflow watermark failure");
      }
      return baseSession();
    };

    const projection = new HistoryProjection(HistoryReader.open(f.c)!, env);
    const hub = controllableSource(f);
    const live = new HistoryLive(hub.source, projection);
    const runScope = { kind: "run" as const, id: f.link.runId };

    let releaseGate!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const v1Events: LiveEvent[] = [];
    const v2Events: LiveEvent[] = [];
    const stop1 = live.subscribe(runScope, async (e) => {
      v1Events.push(e);
      if (!entered) {
        entered = true;
        await gate;
      }
    });
    const stop2 = live.subscribe(runScope, (e) => v2Events.push(e));

    try {
      await projection.snapshot(runScope);

      // Pause v1 inside pump() on its first heartbeat.
      hub.emit({
        seq: f.writer.committedSeq,
        tasks: [],
        runs: [],
        gap: true,
      });
      await expect.poll(() => entered).toBe(true);

      // Fill v1's queue to LIMITS.viewerMessages so the next update overflows it.
      for (let i = 0; i < LIMITS.viewerMessages; i++) {
        hub.emit({
          seq: f.writer.committedSeq,
          tasks: [],
          runs: [],
          gap: true,
        });
      }

      v2Events.length = 0;
      await ownerFact(f, {
        kind: "gate",
        lane: "reader",
        state: "waiting",
        checkoutGeneration: 0,
      });

      // snapshot(runScope) calls session() once via readEpoch();
      // fail the watermark call triggered when enqueue(v1, update) overflows v1's queue.
      let failedWatermark = false;
      env.session = () => {
        sessionCalls++;
        if (sessionCalls === failOnCall) {
          failedWatermark = true;
          throw new Error("queue overflow watermark failure");
        }
        return baseSession();
      };
      sessionCalls = 0;
      failOnCall = 2;
      hub.emit({
        seq: f.writer.committedSeq,
        tasks: [f.link.taskId],
        runs: [f.link.runId],
        gap: false,
      });

      await expect
        .poll(() => v2Events.some((e) => e.kind === "update"))
        .toBe(true);
      expect(failedWatermark).toBe(true);
    } finally {
      releaseGate();
      stop1();
      stop2();
      live.close();
    }
  });

  it("isolates watermark failure after snapshot error in drain so remaining scopes still deliver updates", async () => {
    const f = historyFixture();
    await f.writer.commit(f.intent);
    await admitFixtureRun(f);

    const env = environment(f);
    const baseSession = env.session;
    const baseContext = env.context;
    const failingTaskScope = { kind: "task" as const, id: randomUUID() };
    let sessionCalls = 0;
    let failOnCall = -1;
    let failedWatermark = false;
    env.context = (taskId) => {
      if (taskId === failingTaskScope.id) {
        throw new Error("failing task context");
      }
      return baseContext(taskId);
    };
    env.session = () => {
      sessionCalls++;
      if (sessionCalls === failOnCall) {
        failedWatermark = true;
        throw new Error("snapshot fallback watermark failure");
      }
      return baseSession();
    };

    const projection = new HistoryProjection(HistoryReader.open(f.c)!, env);
    const hub = controllableSource(f);
    const live = new HistoryLive(hub.source, projection);
    const runScope = { kind: "run" as const, id: f.link.runId };
    const v1Events: LiveEvent[] = [];
    const v2Events: LiveEvent[] = [];
    const stop1 = live.subscribe(failingTaskScope, (e) => v1Events.push(e));
    const stop2 = live.subscribe(runScope, (e) => v2Events.push(e));

    try {
      await projection.snapshot(runScope);
      await ownerFact(f, {
        kind: "gate",
        lane: "reader",
        state: "waiting",
        checkoutGeneration: 0,
      });

      // drain() processes task scopes before run scopes:
      // 1st session() call is readEpoch() in snapshot(failingTaskScope), which then throws in context();
      // 2nd session() call is the fallback watermark(failingTaskScope) in drain's catch block.
      sessionCalls = 0;
      failOnCall = 2;
      hub.emit({
        seq: f.writer.committedSeq,
        tasks: [failingTaskScope.id],
        runs: [f.link.runId],
        gap: false,
      });

      await expect
        .poll(() => v2Events.filter((e) => e.kind === "update").length)
        .toBe(1);
      expect(failedWatermark).toBe(true);
      expect(v1Events).toEqual([]);
      expect(live.replay(f.link.runId, "0")).not.toBeNull();
    } finally {
      stop1();
      stop2();
      live.close();
    }
  });
});
