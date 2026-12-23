// The conversation history's pages: the first keeps polling, older pages are
// appended on demand and re-read by refresh, and the sidebar asks for them when
// Earlier is expanded or filtered. Controlled reads under real React roots.
import {
  act,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChatSummary,
  WorkbenchRead,
} from "../../src/service/contracts/workbench.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import { AppSidebar } from "../../web/src/app/AppSidebar";
import { deriveAppShellCapabilities } from "../../web/src/app/app-capabilities";
import { EMPTY_ACTIVE_RUNS } from "../../web/src/app/use-app-connection";
import { useAppRosters } from "../../web/src/app/use-app-rosters";
import {
  ObservationAccess,
  type WorkbenchStreamClient,
} from "../../web/src/client/observer";
import { useConversationHistory } from "../../web/src/client/use-conversation-history";
import { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { id, transport } from "./fixtures";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const DAY = new Date(2026, 10, 10, 12).getTime();
const no = () => {};
const chat = (title: string, updatedAt = DAY): ChatSummary => ({
  id: id(),
  title,
  leaf: null,
  status: "completed",
  updatedAt,
  origin: "webui",
});
type Raw = Record<string, unknown>;
/** A conversations source keyed by the session id its page is read after
 * ("" for the first page); a function is called for each read. */
function history(pages: Raw) {
  const requests: WorkbenchRead[] = [];
  const read = vi.fn((request: WorkbenchRead) => {
    requests.push(request);
    const key =
      request.kind === "conversations" && request.after ? request.after.id : "";
    const reply = pages[key] ?? {
      kind: "error",
      error: publicError("unavailable"),
    };
    return typeof reply === "function" ? reply() : reply;
  });
  return {
    client: new ServiceClient(transport({ workbenchRead: read })),
    read,
    requests,
    older: () =>
      requests.filter(
        (request) => request.kind === "conversations" && request.after,
      ),
  };
}
const page = (entries: ChatSummary[], next: ChatSummary | null = null) => ({
  kind: "ok",
  value: {
    kind: "conversations",
    entries,
    next: next && { id: next.id, updatedAt: next.updatedAt },
  },
});
const titles = (entries?: ChatSummary[]) =>
  (entries ?? []).map((entry) => entry.title);
/** A page as the server cuts it: `next` is the page's last session when
 * more follow it, nothing when the page is the last. */
const cut = (entries: ChatSummary[], more = false) =>
  page(entries, more ? (entries.at(-1) ?? null) : null);
/** The session each older read was read after. */
const behind = (requests: WorkbenchRead[]) =>
  requests.map((request) =>
    request.kind === "conversations" ? request.after?.id : undefined,
  );
/** One hook or component under a real root. `render` commits and lets the
 * reads it starts land; `tick` moves the fake clock through them. */
function mount<P extends object, T>(body: (props: P) => T) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      hidden: false,
      documentElement: {},
      title: "",
    }),
  );
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  let tree!: T;
  const Probe = (props: P) => {
    tree = body(props);
    return null;
  };
  const render = async (props: P) => {
    await act(async () => {
      root.render(<Probe {...props} />);
      await vi.advanceTimersByTimeAsync(0);
    });
    return tree;
  };
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const close = () => act(async () => root.unmount());
  return { render, tick, close, get: () => tree };
}
const mounted = () =>
  mount((props: { client: ServiceClient; on: boolean }) =>
    useConversationHistory(props.client, props.on),
  );
/** A rendered element tree searched for its elements of one kind. */
function elements<P>(
  node: ReactNode,
  test: (el: ReactElement<{ className?: string }>) => boolean,
): P[] {
  if (Array.isArray(node))
    return node.flatMap((item) => elements<P>(item, test));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [
    ...(test(node as ReactElement<{ className?: string }>)
      ? [node.props as P]
      : []),
    ...elements<P>(node.props.children, test),
  ];
}
const button =
  (className: string) => (el: ReactElement<{ className?: string }>) =>
    el.type === "button" &&
    (el.props.className ?? "").split(" ").includes(className);

it("the first page polls every two seconds, paused while the page is hidden, and an older page is read once when asked for", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second"),
    c = chat("Third", DAY - 1000),
    d = chat("Fourth", DAY - 2000);
  const source = history({
    "": page([a, b], c),
    [c.id]: page([c], d),
    [d.id]: page([d]),
  });
  const view = mounted();
  await view.render({ client: source.client, on: true });
  const hook = () => view.get();
  expect(titles(hook().entries)).toEqual(["First", "Second"]);
  expect(hook().hasMore).toBe(true);
  expect(hook().loading).toBe(false);
  expect(hook().loadingMore).toBe(false);
  expect(hook().error).toBeUndefined();
  // Only the first page is read until more is asked for.
  await view.tick(6000);
  expect(source.requests).toHaveLength(4);
  expect(source.older()).toHaveLength(0);
  // Hidden: the read in flight finishes and nothing is scheduled.
  Object.assign(globalThis.document, { hidden: true });
  await view.tick(2000);
  expect(source.requests).toHaveLength(5);
  await view.tick(10_000);
  expect(source.requests).toHaveLength(5);
  Object.assign(globalThis.document, { hidden: false });
  globalThis.document.dispatchEvent(new Event("visibilitychange"));
  expect(source.requests).toHaveLength(6);
  await view.tick(2000);
  expect(source.requests).toHaveLength(7);
  // An older page: one static read, appended behind the first, never re-read
  // by the first page's timer.
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual(["First", "Second", "Third"]);
  expect(hook().hasMore).toBe(true);
  expect(
    source.older().map((r) => r.kind === "conversations" && r.after?.id),
  ).toEqual([c.id]);
  await view.tick(4000);
  expect(source.older()).toHaveLength(1);
  // The last page closes the list; further asks read nothing.
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual([
    "First",
    "Second",
    "Third",
    "Fourth",
  ]);
  expect(hook().hasMore).toBe(false);
  act(() => hook().loadMore());
  await view.tick(0);
  expect(source.older()).toHaveLength(2);
  await view.close();
});

it("a slow append survives title-only polls but a new cursor retires the old chain in order", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second"),
    c = chat("Third"),
    d = chat("Fourth");
  let head = cut([a], true);
  let slow!: (reply: unknown) => void;
  let late!: (reply: unknown) => void;
  const pages: Raw = {
    "": () => head,
    [a.id]: new Promise((resolve) => {
      slow = resolve;
    }),
    [b.id]: new Promise((resolve) => {
      late = resolve;
    }),
  };
  const source = history(pages);
  const read = vi.spyOn(source.client, "workbenchRead");
  const view = mounted();
  try {
    await view.render({ client: source.client, on: true });
    act(() => view.get().loadMore());
    for (const title of ["Renamed", "Again", "Once more"]) {
      head = cut([{ ...a, title }], true);
      await view.tick(2000);
      expect(titles(view.get().entries)).toEqual([title]);
      expect(view.get().loadingMore).toBe(true);
    }
    const signals = read.mock.calls
      .filter(([r]) => r.kind === "conversations" && r.after)
      .map(([, signal]) => signal);
    const work = {
      requests: signals.length,
      cancelled: signals.filter((signal) => signal?.aborted).length,
    };
    console.info("slow older page across three title-only polls", work);
    slow(cut([b], true));
    await view.tick(0);
    expect(titles(view.get().entries)).toEqual(["Once more", "Second"]);
    act(() => view.get().loadMore());
    const stale = read.mock.lastCall?.[1];
    expect(stale?.aborted).toBe(false);
    const boundary = { ...a, updatedAt: a.updatedAt + 1 };
    head = cut([boundary], true);
    pages[a.id] = cut([c], true);
    pages[c.id] = cut([d]);
    const before = source.older().length;
    await view.tick(2000);
    expect(stale?.aborted).toBe(true);
    late(cut([chat("Stale")]));
    await view.tick(0);
    expect(behind(source.older().slice(before))).toEqual([a.id, c.id]);
    expect(source.older()[before]).toMatchObject({
      after: { updatedAt: boundary.updatedAt },
    });
    expect(titles(view.get().entries)).toEqual(["First", "Third", "Fourth"]);
    expect(view.get().hasMore).toBe(false);
    expect(work).toEqual({ requests: 1, cancelled: 0 });
  } finally {
    await view.close();
  }
});

it("a failed rebase stays failed through three head polls until explicit refresh", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second"),
    c = chat("Third");
  let head = cut([a, b], true);
  // Settle at most one failure at a time: a broken tight retry loop must be
  // observable without hanging the test or spawning unbounded requests.
  const pending: ((reply: unknown) => void)[] = [];
  const pages: Raw = {
    "": () => head,
    [b.id]: cut([c]),
    [a.id]: () => new Promise((resolve) => pending.push(resolve)),
  };
  const source = history(pages);
  const view = mounted();
  try {
    await view.render({ client: source.client, on: true });
    act(() => view.get().loadMore());
    await view.tick(0);
    const before = source.older().length;
    head = cut([a], true);
    await view.tick(2000);
    expect(pending).toHaveLength(1);
    const pollStart = source.requests.length;
    for (let i = 0; i < 3; i++) {
      pending.shift()?.({ kind: "error", error: publicError("unavailable") });
      await view.tick(0);
      await view.tick(2000);
      expect(titles(view.get().entries)).toEqual(["First", "Third"]);
      expect(view.get().error).toBe("unavailable");
    }
    const work = {
      older: source.older().length - before,
      heads: behind(source.requests.slice(pollStart)).filter((id) => !id)
        .length,
      loading: view.get().loadingMore,
    };
    console.info("persistent older-page failure", work);
    pages[a.id] = cut([b, c]);
    act(() => view.get().refresh());
    await view.tick(0);
    expect(titles(view.get().entries)).toEqual(["First", "Second", "Third"]);
    expect(view.get().error).toBeUndefined();
    expect(work).toEqual({ older: 1, heads: 3, loading: false });
  } finally {
    await view.close();
  }
});

it("appends dedupe by session, show one read at a time and do nothing while one is pending or none is left", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second"),
    c = chat("Third", DAY - 1000),
    d = chat("Last", DAY - 3000);
  let release!: (reply: unknown) => void;
  const source = history({
    "": page([a, b], c),
    // An overlap with the first page, where the first page moved on.
    [c.id]: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    [d.id]: page([d, a, c]),
  });
  const view = mounted();
  await view.render({ client: source.client, on: true });
  const hook = () => view.get();
  act(() => hook().loadMore());
  act(() => hook().loadMore());
  expect(hook().loadingMore).toBe(true);
  expect(hook().hasMore).toBe(true);
  await view.tick(0);
  // A second ask while one is pending is not a second read.
  expect(source.older()).toHaveLength(1);
  release(page([b, c], d));
  await view.tick(0);
  expect(hook().loadingMore).toBe(false);
  // Each session once, at its newest position, in page order.
  expect(titles(hook().entries)).toEqual(["First", "Second", "Third"]);
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual(["First", "Second", "Third", "Last"]);
  expect(hook().hasMore).toBe(false);
  await view.close();
});

it("a Send moves a session up into the first page and its last one out of it: the pages behind are read again in turn from the first page's new end, so the session left behind still shows", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second", DAY - 500),
    c = chat("Third", DAY - 1000),
    d = chat("Fourth", DAY - 1500),
    e = chat("Fifth", DAY - 2000),
    f = chat("Sixth", DAY - 2500);
  let head: unknown = cut([a, b], true);
  const pages: Raw = {
    "": () => head,
    [b.id]: cut([c, d], true),
    [d.id]: cut([e, f]),
  };
  const source = history(pages);
  const view = mounted();
  await view.render({ client: source.client, on: true });
  const hook = () => view.get();
  act(() => hook().loadMore());
  await view.tick(0);
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual([
    "First",
    "Second",
    "Third",
    "Fourth",
    "Fifth",
    "Sixth",
  ]);
  expect(hook().hasMore).toBe(false);
  const before = source.older().length;
  // A Send in the last session: it leads the first page at its next read, which
  // leaves its last session to the pages behind. Those were read behind the
  // first page's old end, so each is read again behind the cursor before it.
  head = cut([{ ...f, updatedAt: DAY + 1000 }, a], true);
  pages[a.id] = cut([b, c], true);
  pages[c.id] = cut([d, e]);
  await view.tick(2000);
  expect(behind(source.older().slice(before))).toEqual([a.id, c.id]);
  expect(titles(hook().entries)).toEqual([
    "Sixth",
    "First",
    "Second",
    "Third",
    "Fourth",
    "Fifth",
  ]);
  expect(hook().hasMore).toBe(false);
  expect(hook().loadingMore).toBe(false);
  expect(hook().error).toBeUndefined();
  // A new session does the same; a page the new end leaves unread is still
  // there to be asked for, and asking appends it behind the re-read ones.
  head = cut([chat("New", DAY + 2000), { ...f, updatedAt: DAY + 1000 }], true);
  pages[f.id] = cut([a, b], true);
  pages[b.id] = cut([c, d], true);
  pages[d.id] = cut([e]);
  await view.tick(2000);
  expect(behind(source.older().slice(before + 2))).toEqual([f.id, b.id]);
  expect(titles(hook().entries)).toEqual([
    "New",
    "Sixth",
    "First",
    "Second",
    "Third",
    "Fourth",
  ]);
  expect(hook().hasMore).toBe(true);
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual([
    "New",
    "Sixth",
    "First",
    "Second",
    "Third",
    "Fourth",
    "Fifth",
  ]);
  expect(hook().hasMore).toBe(false);
  await view.close();
});

it("refresh reads the first page again and then every loaded page in order, so a renamed or archived session shows as recorded; a failed re-read keeps the rows", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second"),
    c = chat("Third", DAY - 1000),
    d = chat("Fourth", DAY - 2000);
  let first: unknown = page([a, b], c),
    middle: unknown = page([c], d),
    last: unknown = page([d]);
  const source = history({
    "": () => first,
    [c.id]: () => middle,
    [d.id]: () => last,
  });
  const view = mounted();
  await view.render({ client: source.client, on: true });
  const hook = () => view.get();
  act(() => hook().loadMore());
  await view.tick(0);
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual([
    "First",
    "Second",
    "Third",
    "Fourth",
  ]);
  const before = source.requests.length;
  // A rename and an archive are recorded; only a read says so.
  middle = page([{ ...c, title: "Renamed" }], d);
  last = page([]);
  act(() => hook().refresh());
  await view.tick(0);
  expect(
    source.requests
      .slice(before)
      .map((r) => (r.kind === "conversations" ? (r.after?.id ?? null) : null)),
  ).toEqual([null, c.id, d.id]);
  expect(titles(hook().entries)).toEqual(["First", "Second", "Renamed"]);
  expect(hook().error).toBeUndefined();
  expect(hook().hasMore).toBe(false);
  // A re-read that fails keeps what was shown and says so; the first page
  // keeps its own timer and the rows are not re-requested until asked.
  middle = { kind: "error", error: publicError("unavailable") };
  act(() => hook().refresh());
  await view.tick(0);
  expect(hook().error).toBe("unavailable");
  expect(titles(hook().entries)).toEqual(["First", "Second", "Renamed"]);
  const failedAt = source.older().length;
  await view.tick(4000);
  expect(source.older()).toHaveLength(failedAt);
  middle = page([{ ...c, title: "Read again" }], null);
  act(() => hook().refresh());
  await view.tick(0);
  expect(hook().error).toBeUndefined();
  expect(titles(hook().entries)).toEqual(["First", "Second", "Read again"]);
  await view.close();
});

it("a failed older page keeps the rows and stops asking until refresh; an idle scope drops what it appended", async () => {
  vi.useFakeTimers();
  const a = chat("First"),
    b = chat("Second", DAY - 500),
    c = chat("Third", DAY - 1000),
    d = chat("Fourth", DAY - 2000);
  let last = page([d]) as unknown;
  const source = history({
    "": () => page([a, b], c),
    [c.id]: page([c], d),
    [d.id]: () => last,
  });
  const view = mounted();
  await view.render({ client: source.client, on: true });
  const hook = () => view.get();
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual(["First", "Second", "Third"]);
  last = { kind: "error", error: publicError("unavailable") };
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual(["First", "Second", "Third"]);
  expect(hook().error).toBe("unavailable");
  expect(hook().hasMore).toBe(true);
  expect(hook().loadingMore).toBe(false);
  // Not a retry loop: the rows stay and the statement has its own way back.
  act(() => hook().loadMore());
  await view.tick(6000);
  expect(source.older()).toHaveLength(2);
  last = page([d]);
  act(() => hook().refresh());
  await view.tick(0);
  expect(hook().error).toBeUndefined();
  expect(titles(hook().entries)).toEqual(["First", "Second", "Third"]);
  act(() => hook().loadMore());
  await view.tick(0);
  expect(titles(hook().entries)).toEqual([
    "First",
    "Second",
    "Third",
    "Fourth",
  ]);
  // Disabled: idle, nothing appended is shown, and enabling starts over from
  // the first page.
  const reads = source.requests.length;
  await view.render({ client: source.client, on: false });
  expect(hook().entries).toBeUndefined();
  expect(hook().hasMore).toBe(false);
  await view.tick(6000);
  expect(source.requests).toHaveLength(reads);
  await view.render({ client: source.client, on: true });
  await view.tick(0);
  expect(titles(hook().entries)).toEqual(["First", "Second"]);
  expect(hook().hasMore).toBe(true);
  await view.close();
});

it("expanding Earlier or typing a filter asks for the pages not shown yet, one at a time, with one line while one is read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  const today = chat("Today note"),
    earlier = chat("Legacy audit", new Date(2026, 10, 1, 9).getTime());
  const loadMore = vi.fn();
  const more: {
    hasMore: boolean;
    loading: boolean;
    error?: string;
    loadMore(): void;
  } = { hasMore: true, loading: false, loadMore };
  const client = new ServiceClient(transport());
  const view = mount((props: { chats: ChatSummary[]; more: typeof more }) =>
    TaskSidebar({
      client,
      taskId: null,
      scope: null,
      runs: [],
      canCancel: false,
      canceling: new Set(),
      onCancel: no,
      onTask: no,
      onScope: no,
      chats: props.chats,
      chatHistoryMore: props.more,
      activeRuns: {
        status: "complete",
        runs: [],
        epoch: id(),
        workspaceId: id(),
        storeId: id(),
      },
    }),
  );
  const props = { chats: [today, earlier], more };
  type Button = { className?: string; onClick?(): void; children?: ReactNode };
  type Input = { type?: string; onChange?(event: unknown): void };
  const toggle = (tree: ReactNode) =>
    elements<Button>(tree, button("lp-time-toggle"))[0];
  const search = (tree: ReactNode) =>
    elements<Input>(tree, (el) => el.type === "input")[0];
  const setMore = async (next: typeof more) => {
    props.more = next;
    return view.render(props);
  };
  // A press or a keystroke, as the browser delivers it.
  const fire = async (event?: () => void) => {
    await act(async () => {
      event?.();
    });
    return view.get();
  };
  // Folded and unfiltered: nothing is asked for.
  let tree = await view.render(props);
  expect(loadMore).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(tree)).not.toContain("Legacy audit");
  expect(renderToStaticMarkup(tree)).not.toContain(
    "Loading older conversations…",
  );
  // Expanding Earlier asks for the next page; while it is read the group
  // carries one line, and no further page is requested until it lands.
  tree = await fire(() => toggle(tree)?.onClick?.());
  expect(loadMore).toHaveBeenCalledTimes(1);
  expect(renderToStaticMarkup(tree)).toContain("Legacy audit");
  expect(renderToStaticMarkup(tree)).not.toContain(
    "Loading older conversations…",
  );
  tree = await setMore({ hasMore: true, loading: true, loadMore });
  const busy = renderToStaticMarkup(tree);
  expect(busy).toContain(
    '<p class="quiet-loading" role="status"><span class="working-spin" aria-hidden="true"></span><span class="visually-hidden">Loading older conversations…</span></p>',
  );
  expect(busy.match(/Loading older conversations…/g)).toHaveLength(1);
  expect(loadMore).toHaveBeenCalledTimes(1);
  // Each page that lands with more behind it asks for the next, until none.
  tree = await setMore({ hasMore: true, loading: false, loadMore });
  expect(loadMore).toHaveBeenCalledTimes(2);
  tree = await setMore({ hasMore: false, loading: false, loadMore });
  expect(loadMore).toHaveBeenCalledTimes(2);
  expect(renderToStaticMarkup(tree)).not.toContain(
    "Loading older conversations…",
  );
  // Folded again, pages not shown are not asked for until a filter opens it.
  tree = await fire(() => toggle(tree)?.onClick?.());
  tree = await setMore({ hasMore: true, loading: false, loadMore });
  expect(loadMore).toHaveBeenCalledTimes(2);
  // The filter's statement is for pages not searched: it waits while a page
  // is read and leaves once every page was searched.
  await fire(() => search(tree)?.onChange?.({ target: { value: "zzz" } }));
  expect(loadMore).toHaveBeenCalledTimes(3);
  tree = await setMore({ hasMore: true, loading: true, loadMore });
  const searching = renderToStaticMarkup(tree);
  expect(searching).toContain("Loading older conversations…");
  expect(searching).not.toContain("pages not loaded are not searched");
  expect(searching).toContain('aria-expanded="true"');
  tree = await setMore({ hasMore: true, loading: false, loadMore });
  expect(loadMore).toHaveBeenCalledTimes(4);
  expect(renderToStaticMarkup(tree)).toContain(
    "No listed conversation matches; pages not loaded are not searched.",
  );
  tree = await setMore({ hasMore: false, loading: false, loadMore });
  expect(renderToStaticMarkup(tree)).not.toContain(
    "pages not loaded are not searched.",
  );
  // A failed read holds the asks while Earlier stays expanded, and clearing
  // it (Refresh) releases them without another click.
  tree = await setMore({
    hasMore: true,
    loading: false,
    error: "unavailable",
    loadMore,
  });
  expect(loadMore).toHaveBeenCalledTimes(4);
  tree = await setMore({ hasMore: true, loading: false, loadMore });
  expect(loadMore).toHaveBeenCalledTimes(5);
  await view.close();
});

/** The sidebar's props as App passes them; `chats` is the history hook's
 * own result. */
const sidebarProps = (
  client: ServiceClient,
  chats: ReturnType<typeof useConversationHistory>,
) => ({
  client,
  showSidebar: true,
  activeRuns: [],
  activeRunsProjection: {
    status: "complete" as const,
    runs: [],
    epoch: id(),
    workspaceId: id(),
    storeId: id(),
  },
  attached: false,
  canceling: new Set<string>(),
  onCancel: no,
  executionStopped: false,
  historyKey: "project",
  independent: false,
  taskId: null,
  scope: null,
  runs: [],
  chats,
  chatActivityKnown: true,
  chatId: null,
  onSelectChat: no,
  actionCurrent: () => true,
  historyActionsUnavailable: "",
  onConversationsChanged: no,
  workflowError: false,
  agent: null,
  onSelectWorkflow: no,
  canCancelWorkflow: () => false,
  onCancelWorkflow: async () => {},
  onSelectTask: no,
  onSelectScope: no,
  workspacePresent: false,
  signInRequired: false,
  hasBackgroundWorkflows: false,
  onOpenChatAgent: no,
});
const sidebar = (
  client: ServiceClient,
  chats: ReturnType<typeof useConversationHistory>,
) => (
  <LocaleProvider initial="en">
    <AppSidebar {...sidebarProps(client, chats)} />
  </LocaleProvider>
);

it("with Earlier expanded, a failed older page holds the asks; Refresh clears it and the pages left load by themselves", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  const today = chat("Today note");
  const legacy = chat("Legacy audit", new Date(2026, 10, 1, 9).getTime());
  const olderChat = chat("Older audit", new Date(2026, 10, 1, 8).getTime());
  let olderPage: unknown = {
    kind: "error",
    error: publicError("unavailable"),
  };
  const source = history({
    "": page([today, legacy], legacy),
    [legacy.id]: () => olderPage,
  });
  let tree!: ReactNode;
  const view = mount((props: { client: ServiceClient }) => {
    // Both called in place: AppSidebar's wiring is the real one, and the
    // TaskSidebar it returns keeps its state and effects in this probe, where
    // a click on its tree reaches them.
    const out = AppSidebar(
      sidebarProps(props.client, useConversationHistory(props.client, true)),
    );
    tree = (
      <LocaleProvider initial="en">
        {Children.map(out.props.children, (child) =>
          isValidElement<Parameters<typeof TaskSidebar>[0]>(child) &&
          child.type === TaskSidebar
            ? TaskSidebar(child.props)
            : child,
        )}
      </LocaleProvider>
    );
    return tree;
  });
  await view.render({ client: source.client });
  const html = () => renderToStaticMarkup(tree);
  type Button = { className?: string; onClick?(): void; children?: ReactNode };
  const press = async (props: Button | undefined) => {
    await act(async () => {
      props?.onClick?.();
    });
  };
  const labelled = (text: string) =>
    elements<Button>(
      tree,
      (el) => el.type === "button" && (el.props as Button).children === text,
    )[0];
  // Expanded: the next page is asked for at once; its failure is said with
  // its way back, and nothing is asked again while it stands.
  await press(elements<Button>(tree, button("lp-time-toggle"))[0]);
  await view.tick(0);
  expect(source.older()).toHaveLength(1);
  expect(html()).toContain('role="alert"');
  expect(html()).not.toContain("Older audit");
  await view.tick(6000);
  expect(source.older()).toHaveLength(1);
  // Refresh reads the first page again and clears the failure;
  // with Earlier still expanded and a page left, the sidebar asks for it by
  // itself, behind the first page as re-read.
  olderPage = page([olderChat]);
  await press(labelled("Refresh"));
  await view.tick(0);
  await view.tick(0);
  expect(behind(source.older())).toEqual([legacy.id, legacy.id]);
  expect(html()).not.toContain('role="alert"');
  expect(html()).not.toContain(">Refresh</button>");
  expect(html()).toContain("Older audit");
  await view.tick(6000);
  expect(source.older()).toHaveLength(2);
  await view.close();
});

it("the sidebar history offers no paging buttons: a failed read keeps its statement and retry, and only an unread page marks the count partial", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  const listed = chat("Kept session");
  const base = {
    entries: [listed] as ChatSummary[] | undefined,
    error: undefined as string | undefined,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMore: no,
    refresh: no,
    nudge: no,
  };
  const draw = (chats: typeof base) =>
    renderToStaticMarkup(sidebar(new ServiceClient(transport()), chats));
  const ready = draw(base);
  expect(ready).toContain("Kept session");
  expect(ready).not.toMatch(
    /Newer conversations|Latest conversations|Older conversations/,
  );
  expect(ready).not.toContain(">Refresh</button>");
  // An unread page is the only thing that makes the shown count partial.
  expect(ready.match(/class="lp-count">[^<]*</)?.[0]).toBe(
    'class="lp-count">1<',
  );
  const unread = draw({ ...base, hasMore: true });
  expect(unread.match(/class="lp-count">[^<]*</)?.[0]).toBe(
    'class="lp-count">1+<',
  );
  expect(unread).not.toContain(">Refresh</button>");
  const failed = draw({
    ...base,
    entries: [listed],
    error: "unavailable",
  });
  expect(failed).toContain("Kept session");
  expect(failed).toContain('role="alert"');
  expect(failed).toContain("unavailable");
  expect(failed.match(/>Refresh<\/button>/g)).toHaveLength(1);
  const reading = draw({
    ...base,
    entries: undefined,
    loading: true,
  });
  expect(reading).toContain("Reading conversation history…");
  expect(reading).not.toContain(">Refresh</button>");
  for (const html of [unread, failed, reading])
    expect(html).not.toMatch(
      /Newer conversations|Latest conversations|Older conversations/,
    );
});

it("localizes sidebar history errors inside the styled error banner instead of raw error codes", () => {
  const no = () => {};
  const listed = { ...chat(id(), 2), title: "Kept session" };
  const zhHtml = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <AppSidebar
        client={new ServiceClient(transport())}
        showSidebar
        activeRuns={[]}
        activeRunsProjection={{
          status: "complete",
          storeId: id(),
          workspaceId: id(),
          epoch: id(),
          runs: [],
        }}
        attached
        canceling={new Set()}
        onCancel={no}
        executionStopped={false}
        historyKey="k"
        independent={false}
        taskId={null}
        scope={null}
        runs={[]}
        chats={{
          entries: [listed],
          error: "unavailable",
          loading: false,
          loadingMore: false,
          hasMore: false,
          loadMore: no,
          refresh: no,
        }}
        chatActivityKnown
        chatId={null}
        onSelectChat={no}
        actionCurrent={() => true}
        historyActionsUnavailable=""
        onConversationsChanged={no}
        workflowError={false}
        agent={null}
        onSelectWorkflow={no}
        canCancelWorkflow={() => false}
        onCancelWorkflow={async () => {}}
        onSelectTask={no}
        onSelectScope={no}
        workspacePresent
        signInRequired={false}
        hasBackgroundWorkflows
        onOpenChatAgent={no}
      />
    </LocaleProvider>,
  );
  expect(zhHtml).toContain('class="lp-history-error"');
  expect(zhHtml).toContain("服务暂时不可用（unavailable）。");
  expect(zhHtml).toContain('class="ghost lp-history-refresh"');
  expect(zhHtml).toContain(">刷新</button>");
});

it("treats error-free owner handoff or initial attachment as loading rather than flashing stale sidebar status", () => {
  const base = {
    hasProject: true,
    projectObserved: true,
    hasCachedChat: false,
    chatId: "chat-1",
    draftNamespace: "checkout:/project",
    signInRequired: false,
    hasAgent: false,
    conversationAvailable: true,
    hasActivity: true,
    hasActiveRunsProjection: false,
    wrongWorkspace: false,
    independent: false,
    executionStopped: false,
    chatActivityLoading: false,
    hasBackgroundWorkflows: false,
    workflowActivityLoading: false,
    actionsReady: false,
    hasPrepareSend: true,
    handoffs: false,
    hasWorkspace: false,
    workspaceAttached: false,
    executionReadiness: "running",
    executionStatus: "running",
  };
  // During initial attachment / Send handoff with no errors, activity rosters stay loading.
  const connecting = deriveAppShellCapabilities(base);
  expect(connecting.activeRunsLoading).toBe(true);
  expect(connecting.chatActivityLoading).toBe(true);
  expect(connecting.workflowLoading).toBe(true);

  const handingOff = deriveAppShellCapabilities({
    ...base,
    hasWorkspace: true,
    workspaceAttached: true,
    handoffs: true,
  });
  expect(handingOff.chatActivityLoading).toBe(true);
  expect(handingOff.workflowLoading).toBe(true);

  // Any actual error or unassociated independent owner immediately stops loading and discloses degraded status.
  const failed = deriveAppShellCapabilities({
    ...base,
    viewerError: "unavailable",
  });
  expect(failed.activeRunsLoading).toBe(false);
  expect(failed.chatActivityLoading).toBe(false);
  expect(failed.workflowLoading).toBe(false);

  const independent = deriveAppShellCapabilities({
    ...base,
    independent: true,
  });
  expect(independent.activeRunsLoading).toBe(false);
  expect(independent.chatActivityLoading).toBe(false);
  expect(independent.workflowLoading).toBe(false);
});

it("recovers transient history head and older-page errors when the stream reconnects or the head recovers", async () => {
  vi.useFakeTimers();
  const a = chat("Newest", DAY);
  const b = chat("Older", DAY - 1000);
  let headFails = false;
  let olderFails = true;
  const source = history({
    "": () =>
      headFails
        ? { kind: "error", error: publicError("unavailable") }
        : cut([a], true),
    [a.id]: () =>
      olderFails
        ? { kind: "error", error: publicError("unavailable") }
        : cut([b]),
  });
  const makeStream = (connected: boolean): WorkbenchStreamClient => ({
    connected,
    sessionWatchActive: false,
    onEvent: () => no,
    watch: () => no,
  });
  const hook = mount((props: { stream: WorkbenchStreamClient }) =>
    useConversationHistory(source.client, true, false, props.stream),
  );
  try {
    await hook.render({ stream: makeStream(false) });
    expect(titles(hook.get().entries)).toEqual(["Newest"]);
    // Trigger an older-page failure while disconnected.
    await act(async () => {
      hook.get().loadMore();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.get().error).toBe("unavailable");
    // Stream reconnection clears the stale olderError without requiring a manual Refresh.
    olderFails = false;
    await hook.render({ stream: makeStream(true) });
    expect(hook.get().error).toBeUndefined();
    await act(async () => {
      hook.get().loadMore();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(titles(hook.get().entries)).toEqual(["Newest", "Older"]);

    // A transient head error is immediately nudged once the stream reconnects.
    headFails = true;
    await hook.render({ stream: makeStream(false) });
    await hook.tick(2000);
    expect(hook.get().error).toBe("unavailable");
    headFails = false;
    await hook.render({ stream: makeStream(true) });
    await hook.tick(0);
    expect(hook.get().error).toBeUndefined();
    expect(titles(hook.get().entries)).toEqual(["Newest", "Older"]);
  } finally {
    await hook.close();
  }
});

it("suppresses transient unavailable history errors during active Send handoffs and nudges once settled", async () => {
  vi.useFakeTimers();
  const a = chat("Kept during handoff", DAY);
  let failHead = false;
  let headCalls = 0;
  const client = new ServiceClient({
    ...transport(),
    workbenchRead: vi.fn(async (req: WorkbenchRead) => {
      if (req.kind === "conversations") {
        headCalls++;
        if (failHead)
          return { kind: "error" as const, error: publicError("unavailable") };
        return cut([a]) as ReturnType<
          typeof transport
        >["workbenchRead"] extends (...args: never[]) => Promise<infer R>
          ? R
          : never;
      }
      return { kind: "error" as const, error: publicError("unavailable") };
    }),
  });
  const access = new ObservationAccess();
  const baseConn = {
    api: { client },
    access,
    entryRevoked: false,
    execution: {
      readiness: "running",
      value: { epoch: "e1", workspaceId: "ws1", status: "running" },
      refresh: vi.fn(),
    },
    independent: false,
    executionStopped: false,
    executionEpoch: "e1",
    observeExecution: false,
    workspace: {
      attached: false,
      workspace: undefined,
      stream: undefined,
      attachmentVersion: 1,
      allocationSignal: new AbortController().signal,
      epoch: "e1",
      refresh: vi.fn(),
    },
    expectedWorkspace: "ws1",
    wrongWorkspace: false,
    projectError: undefined,
    viewerError: undefined,
    projectObserved: true,
    signInRequired: false,
    conversationAvailable: true,
    retained: { refresh: vi.fn() },
    chatWorkspace: { current: "ws1" },
    activeRuns: EMPTY_ACTIVE_RUNS,
    observationFresh: true,
    allocated: () => true,
    actions: { current: { depart: vi.fn() } },
    chatKey: "p1:chat-1",
    readSelected: () => true,
    connecting: false,
  };
  const nav = {
    detached: false,
    chatId: "chat-1",
    freshChatId: null,
    newConversationCwd: "/project",
    reported: undefined,
    currentChatLocation: undefined,
    agent: null,
    scope: null,
    taskTitle: "",
    scopeTitle: "",
    setError: vi.fn(),
  } as unknown as Parameters<typeof useAppRosters>[0]["nav"];

  let rosters!: ReturnType<typeof useAppRosters>;
  function Probe({ handoffs }: { handoffs: number }) {
    rosters = useAppRosters({
      conn: {
        ...baseConn,
        handoffs,
      } as unknown as Parameters<typeof useAppRosters>[0]["conn"],
      nav,
    });
    return null;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      hidden: false,
      documentElement: {},
      title: "",
    }),
  );
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe handoffs={0} />
        </LocaleProvider>,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(titles(rosters.chats.entries)).toEqual(["Kept during handoff"]);
    expect(rosters.chats.error).toBeUndefined();

    // Handoff begins and a poll hits a transient 503 unavailable: kept rows stay clean.
    failHead = true;
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe handoffs={1} />
        </LocaleProvider>,
      );
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(titles(rosters.chats.entries)).toEqual(["Kept during handoff"]);
    expect(rosters.chats.error).toBeUndefined();

    // Once the handoff settles, useAppRosters nudges an immediate refresh.
    const callsBeforeSettle = headCalls;
    failHead = false;
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe handoffs={0} />
        </LocaleProvider>,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(headCalls).toBeGreaterThan(callsBeforeSettle);
    expect(rosters.chats.error).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});
