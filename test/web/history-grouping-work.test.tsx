import { act, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatSummary } from "../../src/service/contracts/workbench.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { ConversationRow } from "../../web/src/components/workspace/ConversationRow";
import { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import * as calendar from "../../web/src/navigation/time-groups";
import { transport } from "./fixtures";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const now = new Date(2026, 2, 9, 12).getTime();
const sizes = [100, 1000];
const chat = (id: string, updatedAt = now): ChatSummary => ({
  id,
  title: `Note ${id}`,
  leaf: null,
  origin: "webui",
  status: "completed",
  updatedAt,
});
const batch = (size: number) =>
  Array.from({ length: size }, (_, i) => chat(`match-${i}`, now - i));

// Only the synchronous groupByTime call is instrumented. Count actual input
// element reads (including indexed access) and each marked element yielded by
// accumulated arrays, notably the implicit iterator in [...previous, item].
const group = calendar.groupByTime;
function meter(marked: Set<unknown>) {
  const work = { visits: 0, midnights: 0 };
  function measured<T>(
    items: readonly T[],
    at: (item: T) => number,
    clock?: number,
  ) {
    const input = new Proxy(items, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (marked.has(value)) work.visits++;
        return value;
      },
    });
    const iterator = Array.prototype[Symbol.iterator];
    const slice = Array.prototype.slice;
    const concat = Array.prototype.concat;
    const midnight = vi.spyOn(Date.prototype, "setHours");
    Array.prototype[Symbol.iterator] = function (this: unknown[]) {
      const it = iterator.call(this);
      if (this === input) return it;
      const next = it.next.bind(it);
      it.next = () => {
        const result = next();
        if (!result.done && marked.has(result.value)) work.visits++;
        return result;
      };
      return it;
    };
    function copies<F extends (...args: never[]) => unknown[]>(method: F): F {
      return new Proxy(method, {
        apply(fn, target, args) {
          const result: unknown[] = Reflect.apply(fn, target, args);
          for (let i = 0; i < result.length; i++)
            if (marked.has(result[i])) work.visits++;
          return result;
        },
      });
    }
    Array.prototype.slice = copies(slice);
    Array.prototype.concat = copies(concat);
    try {
      return group(input, at, clock);
    } finally {
      Array.prototype[Symbol.iterator] = iterator;
      Array.prototype.slice = slice;
      Array.prototype.concat = concat;
      work.midnights += midnight.mock.calls.length;
      midnight.mockRestore();
    }
  }
  return { measured, work };
}

function linear(
  work: { visits: number; midnights: number }[],
  message: string,
) {
  console.info(message, { 100: work[0], 1000: work[1] });
  for (const [i, size] of sizes.entries()) {
    expect(work[i].visits).toBeGreaterThanOrEqual(size);
    expect(work[i].visits, message).toBeLessThanOrEqual(4 * size);
    expect(work[i].midnights, message).toBe(1);
  }
  expect(work[1].visits, message).toBeLessThanOrEqual(11 * work[0].visits);
}

it("same-day grouping visits linear item volume at one hundred and one thousand rows", () => {
  const time = (item: ChatSummary) => item.updatedAt;
  const work = sizes.map((size) => {
    const rows = batch(size);
    const probe = meter(new Set(rows));
    const result = probe.measured(rows, time, now);
    expect(result.map((g) => g.key)).toEqual(["today"]);
    expect(result[0].items).toHaveLength(size);
    expect(result[0].items.every((item, i) => item === rows[i])).toBe(true);
    return probe.work;
  });
  const midnight = new Date(2026, 2, 9).getTime();
  const yesterday = new Date(2026, 2, 8).getTime();
  const times = [0, yesterday, yesterday - 1, midnight - 1, midnight, now + 1];
  const classify = (clock: number) =>
    group(times, (value) => value, clock).map(({ key, items }) => [key, items]);
  expect(classify(now)).toEqual([
    ["today", [midnight, now + 1]],
    ["yesterday", [yesterday, midnight - 1]],
    ["earlier", [0, yesterday - 1]],
  ]);
  expect(classify(new Date(2026, 2, 10).getTime())).toEqual([
    ["yesterday", [midnight, now + 1]],
    ["earlier", times.slice(0, 4)],
  ]);
  linear(work, "accumulated history group copy volume");
});

type Controls = {
  children?: ReactNode;
  className?: string;
  chat?: ChatSummary;
  selected?: boolean;
  favorite?: boolean;
  unread?: boolean;
  onFavorite?(): void;
  value?: string;
  onClick(): void;
  onChange(event: { target: { value: string } }): void;
};
function controls(tree: ReactNode, key: string): Controls[] {
  if (Array.isArray(tree)) return tree.flatMap((item) => controls(item, key));
  if (!isValidElement<Controls>(tree)) return [];
  const match =
    tree.type === key ||
    (key === "row" && tree.type === ConversationRow) ||
    tree.props.className?.split(" ").includes(key);
  return match ? [tree.props] : controls(tree.props.children, key);
}

it("only flags background completions and lists favorites once across day groups", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const client = new ServiceClient(transport());
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  let tree!: ReactNode;
  let selected = "first";
  const first = chat("first");
  const second = chat("second");
  let chats: ChatSummary[] = [first, { ...second, status: "running" }];
  let activeChats = [chats[1]];
  function Probe() {
    tree = TaskSidebar({
      client,
      taskId: null,
      scope: null,
      runs: [],
      canCancel: false,
      canceling: new Set(),
      onCancel() {},
      onTask() {},
      onScope() {},
      conversationId: selected,
      chats,
      activeChats,
    });
    return null;
  }
  const draw = (key = 0) => act(() => root.render(<Probe key={key} />));
  const rows = () => controls(tree, "row");
  try {
    draw();
    expect(rows().some((r) => r.unread)).toBe(false);
    activeChats = [];
    draw();
    expect(rows().some((r) => r.unread)).toBe(false);
    chats = [first, second];
    draw();
    expect(
      rows()
        .filter((r) => r.unread)
        .map((r) => r.chat),
    ).toEqual([second]);
    act(() => rows()[1].onFavorite?.());
    expect(rows().map((r) => r.chat)).toEqual([second, first]);
    selected = second.id;
    draw();
    selected = first.id;
    chats = [first, { ...second, updatedAt: 0 }];
    draw();
    expect(rows().some((r) => r.unread)).toBe(false);
    draw(1);
    expect(rows()[0].favorite).toBe(true);
    act(() => rows()[0].onFavorite?.());
    expect(rows().map((r) => r.chat)).toEqual([first]);
  } finally {
    act(() => root.unmount());
  }
});
it("sidebar filtering keeps every matching conversation with linear group traversal", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const client = new ServiceClient(transport());
  const work = sizes.map((size) => {
    const root = createRoot(
      Object.assign(new EventTarget(), {
        nodeType: 1,
        tagName: "DIV",
        ownerDocument: new EventTarget(),
      }) as unknown as HTMLElement,
    );
    const rows = batch(size);
    const selected = rows[17];
    const other = chat("outside");
    const old = chat("archaeology", 0);
    const more = { hasMore: true, loading: false, loadMore: vi.fn() };
    let chats = [other, ...rows, old];
    let tree!: ReactNode;
    function Probe() {
      tree = TaskSidebar({
        client,
        taskId: null,
        scope: null,
        runs: [],
        canCancel: false,
        canceling: new Set(),
        onCancel() {},
        onTask() {},
        onScope() {},
        conversationId: selected.id,
        chats,
        chatHistoryMore: more,
      });
      return null;
    }
    const draw = () => act(() => root.render(<Probe />));
    const listed = () => controls(tree, "row");
    const input = () => controls(tree, "input")[0];
    try {
      draw();
      expect(listed()).toHaveLength(size + 1);
      expect(more.loadMore).not.toHaveBeenCalled();
      const probe = meter(new Set(rows));
      const spy = vi
        .spyOn(calendar, "groupByTime")
        .mockImplementation(probe.measured);
      act(() => input().onChange({ target: { value: " MATCH- " } }));
      spy.mockRestore();
      expect(input().value).toBe(" MATCH- ");
      const shown = listed();
      expect(shown).toHaveLength(size);
      expect(shown.every(({ chat }, i) => chat === rows[i])).toBe(true);
      const chosen = shown.filter((r) => r.selected);
      expect(chosen.map((r) => r.chat)).toEqual([selected]);
      expect(more.loadMore).toHaveBeenCalledTimes(1);
      more.loading = true;
      draw();
      act(() => controls(tree, "lp-filter-clear")[0].onClick());
      expect(input().value).toBe("");
      expect(listed()[0].chat).toBe(other);
      more.loading = false;
      draw();
      act(() => controls(tree, "lp-time-toggle")[0].onClick());
      expect(listed().at(-1)?.chat).toBe(old);
      expect(more.loadMore).toHaveBeenCalledTimes(2);
      const next = chat("older-page", 0);
      chats = [...chats, next];
      more.hasMore = false;
      draw();
      expect(listed().at(-1)?.chat).toBe(next);
      expect(listed().filter((r) => r.selected)[0].chat).toBe(selected);
      return probe.work;
    } finally {
      act(() => root.unmount());
    }
  });
  linear(work, "sidebar filter copied accumulated groups");
});
