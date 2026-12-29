import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatStep,
  ChatSummary,
  ChatTurnHeader,
  WorkbenchRead,
  WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import { publicError, type Reply } from "../../src/service-contract.ts";
import {
  ConversationViewCache,
  toCachedTurns,
  WorkbenchViewCache,
} from "../../web/src/client/conversation-cache";
import {
  ConversationReader,
  LIVE_MS,
  STREAM_RECONCILE_MS,
} from "../../web/src/client/conversation-reader";
import {
  attachRunStream,
  watchRun,
} from "../../web/src/client/workflow-observation";
import { deferred } from "../helpers/service-http-fixture.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const summary = (
  id: string,
  status: ChatSummary["status"] = "completed",
): ChatSummary => ({
  id,
  title: `Chat ${id}`,
  status,
  leaf: null,
  updatedAt: 1000,
  origin: "webui",
});

const header = (
  id: string,
  status: ChatSummary["status"] = "completed",
  steps = 2,
  stable = steps,
): ChatTurnHeader => ({
  id,
  status,
  notice: "",
  omitted: { thinking: false, media: false, other: false },
  steps,
  stable,
  entry: status === "completed" ? `entry:${id}` : null,
  parent: null,
  at: 1000,
});

const step = (
  id: string,
  role: ChatStep["role"],
  text: string,
  state?: ChatStep["state"],
): ChatStep => ({
  id,
  renderId: `pi:${id}`,
  role,
  text,
  clipped: false,
  name: role === "tool" ? "read" : "",
  target: role === "tool" ? "README.md" : "",
  error: false,
  parts: role === "tool" ? 1 : 0,
  ...(state ? { state } : {}),
});

describe("ConversationViewCache", () => {
  it("enforces bounded LRU entry count and byte ceiling, and clears synchronously", () => {
    const cache = new ConversationViewCache(2, 4096);
    const make = (id: string, body = "ok") => ({
      summary: summary(id),
      leaf: `leaf:${id}`,
      pinned: false,
      branches: 1,
      runs: [],
      count: 1,
      first: 0,
      turns: [
        {
          ordinal: 0,
          renderId: `t:${id}`,
          header: header(`t:${id}`),
          steps: [step("u", "user", "hi"), step("a", "assistant", body)],
        },
      ],
      scrollTop: 120,
      stick: false,
      measuredHeights: new Map([["t:" + id, { h: 240, len: 10 }]]),
    });
    cache.put("a", null, make("a"));
    cache.put("b", null, make("b"));
    // Touch "a" so "b" becomes LRU.
    expect(cache.get("a", null)?.scrollTop).toBe(120);
    cache.put("c", null, make("c"));
    expect(cache.size).toBe(2);
    expect(cache.get("b", null)).toBeUndefined();
    expect(cache.get("a", null)).toBeDefined();
    expect(cache.get("c", null)).toBeDefined();

    // Update scroll preserves full HeightEntry metadata.
    const nextHeights = new Map([["t:c", { h: 480, len: 42 }]]);
    cache.updateScroll("c", null, 333, false, nextHeights);
    expect(cache.get("c", null)?.scrollTop).toBe(333);
    expect(cache.get("c", null)?.measuredHeights.get("t:c")).toEqual({
      h: 480,
      len: 42,
    });

    // Oversized entries are never admitted; clear purges immediately.
    cache.put("huge", null, make("huge", "x".repeat(5000)));
    expect(cache.get("huge", null)).toBeUndefined();
    cache.put("metadata", null, {
      ...make("metadata"),
      runs: Array(100).fill("a".repeat(36)),
    });
    expect(cache.has("metadata", null)).toBe(false);
    expect(cache.has("c", null)).toBe(true);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get("a", null)).toBeUndefined();
  });

  it("rebinds detail/image closures on hydrated readers and keeps cached=true until authoritative sync", async () => {
    const detailReads: string[] = [];
    let releaseHead: ((value: Reply<WorkbenchResult>) => void) | undefined;
    const chatId = "conv-cache-1";
    const turnId = "turn-1";
    const s = summary(chatId);
    const h = header(turnId, "completed", 2, 2);
    const steps = [step("u1", "user", "hello"), step("t1", "tool", "")];

    const client = {
      async workbenchRead(
        request: WorkbenchRead,
      ): Promise<Reply<WorkbenchResult>> {
        if (request.kind === "conversation") {
          return await new Promise<Reply<WorkbenchResult>>((resolve) => {
            releaseHead = resolve;
          });
        }
        if (request.kind === "conversation-turn") {
          return {
            kind: "ok",
            value: {
              kind: "conversation-turn",
              conversationId: chatId,
              leaf: "leaf-1",
              ordinal: 0,
              start: 0,
              turn: h,
              steps,
            },
          };
        }
        if (request.kind === "conversation-step") {
          detailReads.push(`${request.turnId}:${request.step}:${request.part}`);
          return {
            kind: "ok",
            value: {
              kind: "conversation-step",
              conversationId: chatId,
              leaf: "leaf-1",
              turnId: request.turnId,
              step: request.step,
              part: request.part,
              item: {
                id: "t1",
                renderId: "pi:t1",
                role: "tool",
                text: "full output",
                args: '{"path":"README.md"}',
                name: "read",
                error: false,
              },
            },
          };
        }
        return { kind: "error", error: publicError("invalid") };
      },
    };

    // First reader loads and closes (aborting its own selection signal).
    const first = new ConversationReader(client, chatId, () => {});
    first.setActive(true, { epoch: "ep-1", attachmentVersion: 1 });
    releaseHead?.({
      kind: "ok",
      value: {
        kind: "conversation",
        summary: s,
        leaf: "leaf-1",
        branches: 1,
        runs: [],
        attempt: null,
        pending: [],
        undelivered: [],
        commands: [],
        turns: 1,
        continues: false,
      },
    });
    await vi.waitFor(() => expect(first.view().turns).toHaveLength(1));
    const cache = new ConversationViewCache(2, 4096);
    const snapshot = {
      summary: s,
      leaf: "leaf-1",
      pinned: false,
      branches: 1,
      runs: [],
      count: 1,
      first: 0,
      turns: toCachedTurns(first.view().turns),
      scrollTop: 0,
      stick: true,
      measuredHeights: new Map(),
    };
    cache.put(chatId, null, snapshot);
    // Reject an oversized replacement atomically. Reopening must still hydrate
    // the previous display, never the incoming status or an observation grant.
    cache.put(chatId, null, {
      ...snapshot,
      summary: { ...s, title: "x".repeat(4096), status: "running" },
    });
    expect(cache.get(chatId, null)?.summary).toEqual(s);
    first.close();

    // Old reader's closure is now aborted.
    await expect(
      first.view().turns[0].detail(1, 1, new AbortController().signal),
    ).rejects.toThrow("stale");

    // Second reader hydrates from cache: cached=true, observation=null,
    // and its rebound detail() closure succeeds even before head sync returns!
    const cachedEntry = cache.get(chatId, null);
    const second = new ConversationReader(client, chatId, () => {}, {
      initial: cachedEntry,
    });
    expect(second.view().cached).toBe(true);
    expect(second.view().observation).toBeNull();
    expect(second.view().turns).toHaveLength(1);

    const detail = await second
      .view()
      .turns[0].detail(1, 1, new AbortController().signal);
    expect(detail).toEqual({
      text: "full output",
      args: '{"path":"README.md"}',
    });
    expect(detailReads).toEqual([`${turnId}:1:0`]);

    // Authoritative head sync clears cached=false and attaches observation.
    const attachment = { epoch: "ep-1", attachmentVersion: 2 };
    second.setActive(true, attachment);
    releaseHead?.({
      kind: "ok",
      value: {
        kind: "conversation",
        summary: s,
        leaf: "leaf-1",
        branches: 1,
        runs: [],
        attempt: null,
        pending: [],
        undelivered: [],
        commands: [],
        turns: 1,
        continues: true,
      },
    });
    await vi.waitFor(() => expect(second.view().cached).toBeUndefined());
    expect(second.view().observation).toBe(attachment);
    second.close();
  });
});

describe("ConversationReader live stream acceleration", () => {
  it("applies bounded tail-step snapshots in place, preserves prefix step identity, backs off polling, and falls back on leaf mismatch", async () => {
    vi.useFakeTimers();
    const chatId = "conv-live-1";
    const turnId = "turn-live-1";
    let headCalls = 0;
    const client = {
      async workbenchRead(
        request: WorkbenchRead,
      ): Promise<Reply<WorkbenchResult>> {
        if (request.kind === "conversation") {
          headCalls++;
          return {
            kind: "ok",
            value: {
              kind: "conversation",
              summary: summary(chatId, "running"),
              leaf: "leaf-a",
              branches: 1,
              runs: [],
              attempt: null,
              pending: [],
              undelivered: [],
              commands: [],
              turns: 1,
              continues: true,
            },
          };
        }
        if (request.kind === "conversation-turn") {
          return {
            kind: "ok",
            value: {
              kind: "conversation-turn",
              conversationId: chatId,
              leaf: "leaf-a",
              ordinal: 0,
              start: 0,
              turn: header(turnId, "running", 2, 1),
              steps: [
                step("u1", "user", "stream me"),
                step("a1", "assistant", "hel", "streaming"),
              ],
            },
          };
        }
        return { kind: "error", error: publicError("invalid") };
      },
    };

    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const reader = new ConversationReader(client, chatId, () => {});
    reader.setStreamConnected(true);
    reader.setActive(true, { epoch: "ep-1", attachmentVersion: 1 });
    await flush();
    expect(reader.view().turns).toHaveLength(1);
    expect(headCalls).toBe(1);

    // While WS stream is connected, 1s live polling is backed off to 30s.
    await vi.advanceTimersByTimeAsync(LIVE_MS * 3);
    expect(headCalls).toBe(1);

    const originalUserStep = reader.view().turns[0].steps[0];
    reader.applyLive({
      kind: "conversation-live",
      epoch: "ep-1",
      conversationId: chatId,
      commandId: "cmd-1",
      leaf: "leaf-a",
      ordinal: 0,
      start: 1,
      header: header(turnId, "running", 2, 1),
      steps: [step("a1", "assistant", "hello world", "streaming")],
    });
    expect(reader.view().turns[0].steps[0]).toBe(originalUserStep);
    expect(reader.view().turns[0].steps[1].text).toBe("hello world");
    expect(headCalls).toBe(1);

    // A delayed unsequenced snapshot cannot erase the suffix or truncate
    // the displayed body of the same step while waiting for reconciliation.
    const streamed = reader.view().turns[0];
    for (const steps of [[], [step("a1", "assistant", "hel", "streaming")]]) {
      reader.applyLive({
        kind: "conversation-live",
        epoch: "ep-1",
        conversationId: chatId,
        commandId: "cmd-1",
        leaf: "leaf-a",
        ordinal: 0,
        start: 1,
        header: header(turnId, "running", 1 + steps.length, 1),
        steps,
      });
      expect(reader.view().turns[0]).toBe(streamed);
    }

    // Leaf or ordinal jump (e.g. steer written to JSONL) triggers authoritative sync.
    reader.applyLive({
      kind: "conversation-live",
      epoch: "ep-1",
      conversationId: chatId,
      commandId: "cmd-1",
      leaf: "leaf-b",
      ordinal: 1,
      start: 0,
      header: header("turn-live-2", "running", 1, 0),
      steps: [step("u2", "user", "steer")],
    });
    await flush();
    expect(headCalls).toBe(2);

    // Safety reconcile still fires at STREAM_RECONCILE_MS.
    await vi.advanceTimersByTimeAsync(STREAM_RECONCILE_MS);
    await flush();
    expect(headCalls).toBe(3);

    // Disconnecting stream while live resumes 1s polling immediately.
    reader.setStreamConnected(false);
    await flush();
    expect(headCalls).toBe(4);
    reader.close();
  });

  it("WorkbenchViewCache isolates project scopes, retains workspaceId hints, and clears synchronously", () => {
    const wb = new WorkbenchViewCache();
    const scopeA = wb.scoped("proj-a");
    const scopeB = wb.scoped("proj-b");
    const entry = {
      summary: summary("c1"),
      leaf: null,
      pinned: false,
      branches: 1,
      runs: [],
      count: 1,
      first: 0,
      turns: [],
      scrollTop: 120,
      stick: false,
      measuredHeights: new Map(),
    };
    scopeA.put("c1", null, entry);
    wb.setProjectWorkspace("proj-a", "ws-a");
    wb.setProjectChats("proj-a", [summary("c1")]);

    expect(scopeA.has("c1", null)).toBe(true);
    expect(scopeB.has("c1", null)).toBe(false);
    expect(wb.getProject("proj-a")?.observedWorkspace).toBe(true);
    expect(wb.getProject("proj-a")?.workspaceId).toBe("ws-a");
    expect(wb.getProject("proj-a")?.chatsHead).toHaveLength(1);

    scopeB.put("c1", null, { ...entry, scrollTop: 999 });
    wb.setProjectWorkspace("proj-a", "ws-a");
    expect(scopeA.get("c1", null)?.scrollTop).toBe(120);
    wb.setProjectWorkspace("proj-a", "ws-replacement");
    expect(scopeA.has("c1", null)).toBe(false);
    expect(wb.getProject("proj-a")?.chatsHead).toBeUndefined();
    expect(scopeB.get("c1", null)?.scrollTop).toBe(999);
    scopeA.put("c1", null, entry);

    // Clearing any scoped view clears the entire multi-project pool synchronously.
    scopeB.clear();
    expect(scopeA.has("c1", null)).toBe(false);
    expect(wb.getProject("proj-a")).toBeUndefined();
    expect(wb.size).toBe(0);
  });

  it("coalesces explicit refreshes arriving during a shared workflow read", async () => {
    vi.useFakeTimers();
    const first = deferred<Reply<WorkbenchResult>>();
    const workbenchRead = vi
      .fn<() => Promise<Reply<WorkbenchResult>>>()
      .mockResolvedValue({ kind: "error", error: publicError("unavailable") })
      .mockReturnValueOnce(first.promise);
    const reader = { workbenchRead };
    const a = watchRun(reader, "one", () => {});
    const b = watchRun(reader, "one", () => {});
    a.refresh();
    b.refresh();
    expect(workbenchRead).toHaveBeenCalledTimes(1);
    first.resolve({ kind: "error", error: publicError("invalid") });
    await vi.advanceTimersByTimeAsync(0);
    expect(workbenchRead).toHaveBeenCalledTimes(2);
    expect(a.snapshot()?.error).toBe("unavailable");
    a.release();
    b.release();
  });

  it.each([
    ["stale", true, false],
    ["stale", false, true],
    ["forbidden", true, true],
    ["unauthenticated", true, true],
  ] as const)(
    "%s with current reader %s: retires siblings = %s",
    async (code, current, retired) => {
      vi.useFakeTimers();
      const first = deferred<Reply<WorkbenchResult>>();
      const sibling = deferred<Reply<WorkbenchResult>>();
      const success: Reply<WorkbenchResult> = {
        kind: "ok",
        value: {
          kind: "workflow",
          commandId: null,
          response: {
            type: "run",
            run: {
              id: "two",
              epoch: "epoch",
              goal: "Keep visible",
              phase: "finished",
              status: "completed",
              steps: [],
              notice: "",
              humanReviewed: false,
              mergedCommit: null,
            },
          },
        },
      };
      const workbenchRead = vi
        .fn<
          (
            _: WorkbenchRead,
            signal?: AbortSignal,
          ) => Promise<Reply<WorkbenchResult>>
        >()
        .mockResolvedValue({ kind: "error", error: publicError("invalid") })
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(sibling.promise);
      const reader = { workbenchRead, isCurrent: () => current };
      const a = watchRun(reader, "one", () => {});
      const b = watchRun(reader, "two", () => {});
      first.resolve({ kind: "error", error: publicError(code) });
      await vi.advanceTimersByTimeAsync(0);
      expect(workbenchRead.mock.calls[1][1]?.aborted).toBe(retired);
      expect(b.snapshot()?.error).toBe(retired ? code : undefined);
      if (retired) b.refresh();
      sibling.resolve(success);
      await vi.advanceTimersByTimeAsync(0);
      if (!retired) expect(b.snapshot()?.run?.goal).toBe("Keep visible");
      else
        expect(b.snapshot()).toEqual({
          error: code === "stale" ? "invalid" : code,
        });
      expect(workbenchRead).toHaveBeenCalledTimes(
        retired && code === "stale" ? 3 : 2,
      );
      a.release();
      b.release();
    },
  );

  it("RunScope backs off to 30s when stream is connected and refreshes immediately on matching workflow-active dirty", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const reader = {
      async workbenchRead() {
        reads++;
        return {
          kind: "ok" as const,
          value: {
            kind: "workflow" as const,
            commandId: null,
            response: {
              type: "run" as const,
              run: {
                id: "run-1",
                epoch: "ep-1",
                goal: "Ship feature",
                phase: "implementation",
                status: "running",
                steps: [],
                notice: "",
              } as never,
            },
          },
        };
      },
    };
    const listeners = new Set<(event: never) => void>();
    const stream = {
      connected: true,
      sessionWatchActive: true,
      onEvent(fn: (event: never) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      watch: () => () => {},
    };
    attachRunStream(reader, stream);
    const sub = watchRun(reader, "run-1", () => {});
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    await flush();
    expect(reads).toBe(1);

    // 1s live polling is backed off while stream is connected.
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toBe(1);

    // Unrelated runId does not wake run-1.
    for (const fn of listeners)
      fn({
        kind: "workbench-dirty",
        epoch: "ep-1",
        topics: ["workflow-active"],
        runId: "run-other",
      } as never);
    await flush();
    expect(reads).toBe(1);

    // Matching runId wakes run-1 immediately.
    for (const fn of listeners)
      fn({
        kind: "workbench-dirty",
        epoch: "ep-1",
        topics: ["workflow-active"],
        runId: "run-1",
      } as never);
    await flush();
    expect(reads).toBe(2);

    sub.release();
  });
});
