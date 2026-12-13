import {
  act,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AppShell } from "../../web/src/layout/AppShell";
import { ResizeHandle } from "../../web/src/layout/ResizeHandle";
import { usePanelLayout } from "../../web/src/layout/use-panel-layout";
import {
  DEFAULT_LAYOUT,
  LAYOUT_STORAGE_KEY,
  PANEL_MIN,
} from "../../web/src/layout/workspace-layout";

afterEach(() => vi.unstubAllGlobals());

type Side = "left" | "right";
type Input = ComponentProps<"input">;
const sides = ["left", "right"] as const;

function desktop() {
  const frames = new Map<number, FrameRequestCallback>();
  let seq = 0;
  const request = (callback: FrameRequestCallback) => {
    frames.set(++seq, callback);
    return seq;
  };
  const cancel = (id: number) => frames.delete(id);
  const host = Object.assign(new EventTarget(), {
    HTMLIFrameElement: class {},
    innerWidth: 1280,
    requestAnimationFrame: request,
    cancelAnimationFrame: cancel,
  });
  vi.stubGlobal("window", host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  const frame = () =>
    act(() => {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    });
  const down = (input: Input) =>
    act(() => {
      input.onPointerDown?.({
        clientX: 500,
        pointerId: 1,
        button: 0,
        preventDefault() {},
      } as React.PointerEvent<HTMLInputElement>);
    });
  const drag = (side: Side, delta: number, event = "pointermove") =>
    act(() => {
      host.dispatchEvent(
        Object.assign(new Event(event), {
          clientX: 500 + (side === "left" ? delta : -delta),
          pointerId: 1,
        }),
      );
    });
  return { root, frames, frame, down, drag };
}

it("desktop handles coalesce pointer moves and flush an early release", () => {
  const traces = sides.map((side) => {
    const { root, frames, frame, down, drag } = desktop();
    const widths: number[] = [];
    let input!: Input;
    function Probe() {
      const [width, setWidth] = useState(300);
      input = ResizeHandle({
        side,
        width,
        maximum: 410,
        onResize(next) {
          widths.push(next);
          setWidth(next);
        },
      }).props;
      return null;
    }
    act(() => root.render(<Probe />));
    const take = () => widths.splice(0);
    down(input);
    for (const delta of [15, 90, 200, 41]) drag(side, delta);
    const before = take();
    frame();
    const first = take();
    drag(side, 89);
    drag(side, 250);
    frame();
    const second = take();
    drag(side, 500); // Still clamped at 410.
    frame();
    const repeated = take();
    drag(side, -200);
    drag(side, -36);
    const pending = take();
    drag(side, -36, "pointerup");
    const release = take();
    expect(input.value).toBe(264);
    frame();
    expect(take()).toEqual([]);
    down(input);
    drag(side, 29);
    drag(side, 29, "pointercancel");
    expect(frames.size).toBe(0);
    take();
    drag(side, 70);
    frame();
    expect(take()).toEqual([]);
    down(input);
    drag(side, 20);
    take();
    act(() => root.unmount());
    expect(frames.size).toBe(0);
    drag(side, 30);
    drag(side, 30, "pointerup");
    frame();
    expect(take()).toEqual([]);
    return { side, before, first, second, repeated, pending, release };
  });
  expect(traces, "uncoalesced pointer width updates").toEqual(
    sides.map((side) => ({
      side,
      before: [],
      first: [341],
      second: [410],
      repeated: [],
      pending: [],
      release: [264],
    })),
  );
});

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

it("shell previews both panels live and persists only the final changed width once", () => {
  const { root, frame, frames, down, drag } = desktop();
  const expected = { ...DEFAULT_LAYOUT, inspector: true };
  let stored = JSON.stringify(expected);
  const writes: string[] = [];
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === LAYOUT_STORAGE_KEY ? stored : null),
    setItem(key: string, value: string) {
      if (key !== LAYOUT_STORAGE_KEY) return;
      stored = value;
      writes.push(value);
    },
  });
  const input = {} as Record<Side, Input>;
  let css!: Record<string, string>;
  // Keep both handles mounted across layout commits, including the interval
  // between a preview and the release of the original pointer listener.
  function Probe() {
    const panels = usePanelLayout();
    const tree = AppShell({
      panels,
      navigation: null,
      inspector: null,
      status: null,
      folder: null,
      content: null,
      onRefresh() {},
    });
    const all = elements(tree);
    const layout = all.find((el) => el.props.className === "layout");
    css = layout?.props.style as Record<string, string>;
    const handles = all.filter((el) => el.type === ResizeHandle);
    const props = (side: Side) =>
      handles.find((el) => el.props.side === side)?.props as ComponentProps<
        typeof ResizeHandle
      >;
    input.left = ResizeHandle(props("left")).props;
    input.right = ResizeHandle(props("right")).props;
    return null;
  }
  const check = (side: Side, width: number) => {
    expect(css[`--${side}-w`]).toBe(`${width}px`);
    expect(input[side]).toMatchObject({
      type: "range",
      value: width,
      "aria-valuenow": width,
      "aria-valuemin": PANEL_MIN,
      "aria-valuemax": input[side].max,
    });
  };
  const trace: Record<string, number>[] = [];
  const take = () => writes.splice(0).length;
  const open = () => act(() => root.render(<Probe />));
  try {
    open();
    for (const side of sides) {
      const start = expected[side];
      const max = Number(input[side].max);
      const other = side === "left" ? "right" : "left";
      expect(max).toBe(1280 - 560 - expected[other]);
      down(input[side]);
      drag(side, 20);
      drag(side, 999);
      frame();
      check(side, max);
      drag(side, -20);
      drag(side, -999);
      frame();
      check(side, PANEL_MIN);
      drag(side, 5);
      drag(side, 27);
      const previews = take();
      drag(side, 27, "pointerup");
      expected[side] = start + 27;
      check(side, expected[side]);
      frame();
      const release = take();
      expect(JSON.parse(stored)).toEqual(expected);
      down(input[side]);
      drag(side, -12);
      frame();
      check(side, start + 15);
      drag(side, -12);
      frame();
      const stable = take();
      drag(side, -12, "pointerup");
      expected[side] = start + 15;
      check(side, expected[side]);
      expect(JSON.parse(stored)).toEqual(expected);
      const settled = take();
      down(input[side]);
      drag(side, 0, "pointerup");
      down(input[side]);
      drag(side, -20);
      frame();
      drag(side, 0);
      drag(side, 0, "pointerup");
      frame();
      check(side, expected[side]);
      const unchanged = take();
      down(input[side]);
      drag(side, 7);
      drag(side, 7, "pointercancel");
      drag(side, 35);
      frame();
      const canceled = take();
      const drift = Number(input[side].value) - expected[side];
      trace.push({
        previews,
        release,
        stable,
        settled,
        unchanged,
        canceled,
        drift,
      });
      act(() => {
        input[side].onChange?.({
          target: { value: String(start + 10) },
        } as React.ChangeEvent<HTMLInputElement>);
      });
      expected[side] = start + 10;
      check(side, expected[side]);
      expect(take()).toBe(1);
      expect(JSON.parse(stored)).toEqual(expected);
      act(() => {
        input[side].onDoubleClick?.({} as React.MouseEvent<HTMLInputElement>);
      });
      expected[side] = start;
      check(side, start);
      expect(take()).toBe(1);
      expect(JSON.parse(stored)).toEqual(expected);
      down(input[side]);
      drag(side, 19);
      drag(side, 19, "pointerup");
      expected[side] += 19;
      expect(JSON.parse(stored)).toEqual(expected);
      expect(take()).toBe(1);
      act(() => root.render(null));
      open();
      for (const pane of sides) check(pane, expected[pane]);
    }
    down(input.left);
    drag("left", 40);
    act(() => root.render(null));
    expect(frames.size).toBe(0);
    frame();
    drag("left", 50, "pointerup");
    const result = { trace, unmounted: take() };
    expect(result, "panel preference writes during drag").toEqual({
      trace: sides.map(() => ({
        previews: 0,
        release: 1,
        stable: 0,
        settled: 1,
        unchanged: 0,
        canceled: 0,
        drift: 0,
      })),
      unmounted: 0,
    });
  } finally {
    act(() => root.unmount());
  }
});
