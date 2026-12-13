import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { LoadedTurn } from "../../web/src/client/conversation-reader";
import { useChatScroll } from "../../web/src/components/workspace/chat/use-chat-scroll";

afterEach(() => vi.unstubAllGlobals());

function turn(ordinal: number): LoadedTurn {
  return {
    ordinal,
    renderId: `render:${ordinal}`,
    header: {
      id: `pi:${ordinal}`,
      entry: `end:${ordinal}`,
      at: ordinal,
      status: "completed",
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      steps: 0,
      stable: 0,
    },
    steps: [],
    detail: vi.fn(),
  };
}

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  const frames = new Map<number, FrameRequestCallback>();
  let ticket = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++ticket, callback);
    return ticket;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const frame = () =>
    act(() => {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    });
  const observed = new Set<Element>();
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe(element: Element) {
        observed.add(element);
      }
      unobserve(element: Element) {
        observed.delete(element);
      }
      disconnect() {
        observed.clear();
      }
    },
  );
  const turns = Array.from({ length: 300 }, (_, i) => turn(i));
  const reads = new Map<string, number>();
  const pane = {
    scrollTop: 0,
    clientHeight: 600,
    scrollHeight: turns.length * 200,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
    querySelectorAll: vi.fn(() => [...nodes.values()]),
  };
  function node(ordinal: number) {
    const lazyId = turns[ordinal].header.id;
    return {
      dataset: { lazyId },
      offsetHeight: 200,
      offsetWidth: 100,
      classList: { add: vi.fn(), remove: vi.fn() },
      scrollIntoView: vi.fn(),
      getBoundingClientRect(): { top: number; bottom: number; height: number } {
        reads.set(lazyId, (reads.get(lazyId) ?? 0) + 1);
        const top = ordinal * 200 - pane.scrollTop;
        const height = this.offsetHeight;
        return { top, bottom: top + height, height };
      },
    };
  }
  const nodes = new Map<string, ReturnType<typeof node>>();
  const conversation: Parameters<typeof useChatScroll>[0]["conversation"] = {
    observation: null,
    summary: null,
    leaf: null,
    pinned: false,
    branches: 1,
    runs: [],
    attempt: null,
    pending: [],
    undelivered: [],
    commands: [],
    count: turns.length,
    turns,
    earlier: false,
    loadingEarlier: false,
    loadEarlier: vi.fn(),
    error: "",
  };
  let view!: ReturnType<typeof useChatScroll>;
  function Probe() {
    view = useChatScroll({
      freshNew: false,
      focusRequest: 0,
      hidden: false,
      centerEntry: false,
      received: "",
      summary: null,
      conversation,
      approving: "",
      error: "",
      pending: "",
      echo: "",
    });
    return null;
  }
  const draw = () => act(() => root.render(<Probe />));
  const detach = (id: string) => {
    view.lazy.register(id)(null);
    nodes.delete(id);
  };
  const attach = (ordinal: number) => {
    const element = node(ordinal);
    const id = element.dataset.lazyId;
    nodes.set(id, element);
    view.lazy.register(id)(element as unknown as HTMLDivElement);
    return element;
  };
  draw();
  view.scroll.current = pane as unknown as HTMLDivElement;
  const rows = turns.map((_, ordinal) => attach(ordinal));
  const scroll = (ordinal: number) => {
    pane.scrollTop = ordinal * 200;
    view.handleScroll();
  };
  act(() => scroll(200));
  frame();
  frame();
  expect(view.away).toBe(true);
  expect(view.activeTurn).toBe("pi:200");
  expect(observed.has(rows[200] as unknown as Element)).toBe(true);
  reads.clear();
  pane.querySelectorAll.mockClear();
  return {
    get view() {
      return view;
    },
    conversation,
    rows,
    pane,
    reads,
    attach,
    detach,
    scroll,
    resize,
    draw,
    frame,
    jump: (id: string) => act(() => view.setJump({ id })),
    close: () => act(() => root.unmount()),
  };
}

it("one scroll frame shares row geometry between visibility and active turn", () => {
  const f = mount();
  try {
    expect(f.view.lazy.hidden.has("pi:120")).toBe(true);
    act(() => {
      for (const index of [180, 145, 123, 120]) f.scroll(index);
    });
    f.frame();
    expect(f.view.activeTurn).toBe("pi:120");
    expect(f.view.lazy.hidden.has("pi:120")).toBe(false);
    expect(f.view.lazy.hidden.has("pi:200")).toBe(true);
    f.frame();
    expect(f.reads.size).toBe(f.rows.length);
    const repeated = [...f.reads].filter(([, n]) => n > 1).length;
    f.reads.clear();
    f.rows[120].offsetHeight = 237;
    act(() => f.resize());
    f.frame();
    expect(f.reads.has("pi:120")).toBe(true);
    const version = f.view.rows[120].version;
    expect(f.view.lazy.placeholder("pi:120", version, 90)).toBe(237);
    f.reads.clear();
    f.rows[120].offsetHeight = 251;
    f.conversation.turns = [...f.conversation.turns];
    f.draw();
    f.frame();
    expect(f.reads.has("pi:120")).toBe(true);
    act(() => f.scroll(40));
    f.frame();
    expect(f.view.lazy.hidden.has("pi:120")).toBe(true);
    expect(f.view.lazy.placeholder("pi:120", version, 90)).toBe(251);
    expect(repeated, "duplicate row position reads in one scroll frame").toBe(
      0,
    );
  } finally {
    f.close();
  }
});

it("jump resolves the current registered row without enumerating message nodes", () => {
  const f = mount();
  const id = "pi:17";
  const original = f.rows[17];
  let queries = 0;
  try {
    f.jump(id);
    f.frame();
    expect(original.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(f.view.activeTurn).toBe(id);
    f.jump(id);
    f.frame();
    expect(original.classList.remove).toHaveBeenCalledWith("msg-flash");
    expect(original.classList.add).toHaveBeenCalledTimes(2);
    expect(original.classList.add).toHaveBeenCalledWith("msg-flash");
    queries = f.pane.querySelectorAll.mock.calls.length;
    f.jump(id);
    f.detach(id);
    const replacement = f.attach(17);
    f.frame();
    expect(original.scrollIntoView).toHaveBeenCalledTimes(2);
    expect(replacement.scrollIntoView).toHaveBeenCalledTimes(1);
    f.jump(id);
    f.detach(id);
    f.frame();
    expect(replacement.scrollIntoView).toHaveBeenCalledTimes(1);
    f.jump("pi:18");
  } finally {
    f.close();
  }
  f.frame();
  expect(f.rows[18].scrollIntoView).not.toHaveBeenCalled();
  expect(queries, "full message queries during registered jump").toBe(0);
});
