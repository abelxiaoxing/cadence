import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  useLazyWindow,
  type WindowRow,
} from "../../web/src/transcript/use-lazy-window";

afterEach(() => vi.unstubAllGlobals());

it("unchanged window rows do not rebuild their version index", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const builds = [10, 500].map((size) => {
    const root = createRoot(
      Object.assign(new EventTarget(), {
        nodeType: 1,
        tagName: "DIV",
        ownerDocument: new EventTarget(),
      }) as unknown as HTMLElement,
    );
    const scroll = {
      current: {
        getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
      } as HTMLElement,
    };
    const reads = Array<number>(size).fill(0);
    const row = (index: number, version: number): WindowRow => ({
      id: String(index),
      role: "assistant",
      get version() {
        reads[index]++;
        return version;
      },
    });
    const rows = Array.from({ length: size }, (_, i) => row(i, 1));
    let lazy!: ReturnType<typeof useLazyWindow>;
    let renders = 0;
    function Probe({ items }: { items: WindowRow[] }) {
      lazy = useLazyWindow(scroll, items);
      renders++;
      return null;
    }
    const draw = (items = rows) =>
      act(() => root.render(<Probe items={items} />));
    try {
      draw();
      expect(Math.min(...reads)).toBeGreaterThan(0);
      lazy.recordMeasured("0", 395);
      expect(lazy.placeholder("0", 1, 80)).toBe(395);
      reads.fill(0);
      const before = renders;
      for (let i = 0; i < 20; i++) draw();
      expect(renders - before).toBeGreaterThanOrEqual(20);
      const extra = reads.reduce((n, count) => n + count, 0) / size;
      draw([row(0, 2), ...rows.slice(1)]);
      expect(lazy.placeholder("0", 2, 80)).toBe(80);
      lazy.recordMeasured("0", 411);
      expect(lazy.placeholder("0", 2, 80)).toBe(411);
      expect(lazy.placeholder("0", 1, 80)).toBe(80);
      return { size, extra };
    } finally {
      act(() => root.unmount());
    }
  });
  expect(builds, "extra version index builds for stable rows").toEqual([
    { size: 10, extra: 0 },
    { size: 500, extra: 0 },
  ]);
});
