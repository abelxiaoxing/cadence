import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Activity,
  ActivityDiscovery,
} from "../../src/service/contracts/activity.ts";
import { observeActivity } from "../../web/src/client/activity";
import { useActivity } from "../../web/src/client/use-activity";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const epoch = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const replacement = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

type State = ReturnType<typeof useActivity>;
function source() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-01T12:00:00Z"));
  const row: Activity = {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    source: "terminal",
    sessionId: "pi-session",
    cwd: "/project",
    leaf: "abcdef12",
    history: "shared",
    phase: "turn",
    freshness: "current",
    observedAt: Date.now(),
    epoch: null,
    instance: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    executionCwd: null,
  };
  const feed = { epoch, error: "", partial: false };
  const read = vi.fn(async (): Promise<ActivityDiscovery> => {
    if (feed.error) throw Error(feed.error);
    const observedAt = Date.now();
    return {
      kind: "activity-discovery",
      epoch: feed.epoch,
      observedAt,
      completeness: feed.partial ? "partial" : "complete",
      unavailable: feed.partial ? 1 : 0,
      projects: [{ path: row.cwd, activities: [{ ...row, observedAt }] }],
    };
  });
  return { row, feed, read, changed: vi.fn(), published: [] as State[] };
}

async function exercise(
  f: ReturnType<typeof source>,
  tick: (ms: number) => PromiseLike<void>,
) {
  const { published, feed, read, changed, row } = f;
  const last = () => published[published.length - 1];
  const current = () => last().value?.projects[0]?.activities[0];
  expect(current()).toEqual(row);
  const initial = published.length;
  for (let i = 1; i <= 20; i++) {
    await tick(3000);
    expect(read).toHaveBeenCalledTimes(i + 1);
  }
  const extra = published.length - initial;
  // Fail immediately after the quiet streak. The last *read*, not the last
  // render, starts the two-minute retention window.
  const latest = Date.now();
  feed.error = "unavailable";
  await tick(3000);
  expect(last().error).toBe("unavailable");
  expect(current()?.freshness).toBe("unknown");
  expect(last().value?.completeness).toBe("partial");
  feed.error = "timeout";
  await tick(3000);
  expect(last().error).toBe("timeout");
  await tick(114000);
  expect(Date.now() - latest).toBe(120000);
  expect(current()?.freshness).toBe("unknown");
  await tick(3000);
  expect(last().value?.projects).toEqual([]);
  expect(last().error).toBe("timeout");
  feed.error = "";
  await tick(3000);
  expect(last().error).toBe("");
  expect(current()?.freshness).toBe("current");
  row.phase = "running";
  await tick(3000);
  expect(current()?.phase).toBe("running");
  row.instance = replacement;
  await tick(3000);
  expect(current()?.instance).toBe(replacement);
  row.freshness = "stale";
  await tick(3000);
  expect(current()?.freshness).toBe("stale");
  feed.partial = true;
  await tick(3000);
  expect(last().value).toMatchObject({
    completeness: "partial",
    unavailable: 1,
  });
  feed.epoch = replacement;
  await tick(6000);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(last().error).toBe("stale");
  expect(current()?.freshness).toBe("unknown");
  feed.epoch = epoch;
  await tick(3000);
  expect(last().error).toBe("");
  expect(current()?.freshness).toBe("stale");
  feed.error = "forbidden";
  await tick(3000);
  expect(changed).toHaveBeenLastCalledWith("forbidden");
  expect(last()).toEqual({ value: undefined, error: "forbidden" });
  const calls = read.mock.calls.length;
  await tick(6000);
  expect(read).toHaveBeenCalledTimes(calls);
  return extra;
}

it("activity timestamps advance expiry without publishing twenty redundant observations", async () => {
  const f = source();
  const close = observeActivity(
    epoch,
    (value, error) => f.published.push({ value, error }),
    f.changed,
    f.read,
  );
  const tick = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  try {
    await tick(0);
    expect(f.published).toHaveLength(1);
    const extra = await exercise(f, tick);
    expect(extra, "timestamp-only activity publications").toBe(0);
  } finally {
    close();
  }
});

it("workbench activity subscribers stay quiet across twenty timestamp ticks but see meaningful changes", async () => {
  const f = source();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal("fetch", async (path: string) => {
    if (path !== "/workbench/v1/activity") throw Error(path);
    try {
      return Response.json(await f.read());
    } catch (error) {
      if (f.feed.error === "forbidden")
        return new Response(null, { status: 403 });
      throw error;
    }
  });
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  function Probe() {
    const state = useActivity(epoch, f.changed);
    useLayoutEffect(() => {
      f.published.push(state);
    });
    return null;
  }
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    await act(async () => root.render(<Probe />));
    await tick(0);
    const extra = await exercise(f, tick);
    // Re-open a live subscription before closing, independently of refusal.
    f.feed.error = "";
    await act(async () => root.render(<Probe key="reopened" />));
    await tick(0);
    expect(f.published.at(-1)?.value?.epoch).toBe(epoch);
    await act(async () => root.render(null));
    const reads = f.read.mock.calls.length;
    const commits = f.published.length;
    await tick(9000);
    expect(f.read).toHaveBeenCalledTimes(reads);
    expect(f.published).toHaveLength(commits);
    expect(extra, "timestamp-only workbench updates").toBe(0);
  } finally {
    await act(async () => root.unmount());
  }
});
