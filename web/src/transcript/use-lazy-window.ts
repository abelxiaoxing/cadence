/* Lazy-window wiring extracted from the pi-web-ui-adapted MessageList
 * (MIT (c) 2026 xing-shuyin): rows far outside the viewport render as
 * placeholders of their last measured height; native scroll anchoring keeps
 * the visible rows still while rows swap. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  applyPlan,
  getPlaceholderHeight,
  type HeightEntry,
  pickAlways,
  planWindow,
  type WinRect,
} from "./lazy-window";

export interface WindowRow {
  id: string;
  role: string;
  /** Changes whenever the row's content (and so its height) may change. */
  version: number;
}

interface LazyWindowOptions {
  /** Mount a jump target at its real height before scrolling to it. */
  pinned?: string | null;
  tailBudget?: number;
  /** Previously measured HeightEntry map from ConversationViewCache. */
  initialHeights?: ReadonlyMap<string, HeightEntry>;
  onContentResize?(): void;
  /** Sample the row at a viewport offset in the same pass, falling back to
   * the first row. */
  tracking?: { offset: number; onSample(id: string | null): void };
}

/** `rows` must keep its identity while unchanged; it re-plans the window. */
export function useLazyWindow(
  scrollRef: RefObject<HTMLElement | null>,
  rows: readonly WindowRow[],
  {
    pinned = null,
    tailBudget = 1800,
    initialHeights,
    onContentResize,
    tracking,
  }: LazyWindowOptions = {},
) {
  const observerRef = useRef<ResizeObserver | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const heightsRef = useRef(
      new Map<string, number>(
        initialHeights
          ? [...initialHeights.entries()].map(([id, entry]) => [id, entry.h])
          : [],
      ),
    ),
    heightMetaRef = useRef(new Map<string, HeightEntry>(initialHeights ?? []));
  const elsRef = useRef(new Map<string, HTMLDivElement>()),
    callbacksRef = useRef(
      new Map<string, (el: HTMLDivElement | null) => void>(),
    ),
    sweepRafRef = useRef<number | null>(null);
  const versions = useMemo(
    () => new Map(rows.map((row) => [row.id, row.version])),
    [rows],
  );
  // Stable observers and queued frames read the same current window inputs.
  const inputs = {
    rows,
    versions,
    pinned,
    tailBudget,
    hidden,
    tracking,
    onContentResize,
  };
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  const heightRevision = useRef(0);
  const recordMeasured = useCallback((id: string, h: number) => {
    const len = inputsRef.current.versions.get(id);
    if (len === undefined) return;
    const prior = heightMetaRef.current.get(id);
    if (prior?.h === h && prior.len === len) return;
    // First measurement precedes hiding (which itself changes `hidden`).
    // A later resize can revise an existing placeholder without a window change.
    if (prior) heightRevision.current++;
    heightMetaRef.current.set(id, { h, len });
    heightsRef.current.set(id, h);
  }, []);
  const sweep = useCallback(() => {
    const root = scrollRef.current;
    if (!root) return;
    const latest = inputsRef.current;
    const bounds = root.getBoundingClientRect();
    const items: WinRect[] = [];
    let line = latest.tracking ? bounds.top + latest.tracking.offset : null;
    let activeId: string | null = null;
    // Prepended history registers last, so follow display order, not Map order.
    for (const { id } of latest.rows) {
      const el = elsRef.current.get(id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      const { top, bottom } = rect;
      items.push({ id, top, bottom });
      if (line !== null) {
        if (activeId === null || top <= line) activeId = id;
        else line = null;
      }
      if (!latest.hidden.has(id)) recordMeasured(id, rect.height);
    }
    // The tail budget depends on actual heights, not just row identity.
    const always = pickAlways(
      latest.rows,
      heightsRef.current,
      latest.tailBudget,
    );
    // planWindow skips the protected rows entirely. If a shrinking tail
    // reaches a placeholder, let it enter the viewport before protecting it.
    for (const id of always) if (latest.hidden.has(id)) always.delete(id);
    if (latest.pinned !== null) always.add(latest.pinned);
    const plan = planWindow(
      items,
      { top: bounds.top - 1200, bottom: bounds.bottom + 1200 },
      always,
      latest.hidden,
      { top: bounds.top - 2400, bottom: bounds.bottom + 2400 },
    );
    // Rows leaving the window already have their measured (subpixel) height.
    setHidden((prev) => applyPlan(prev, plan));
    latest.tracking?.onSample(activeId);
  }, [recordMeasured, scrollRef]);
  const scheduleSweep = useCallback(() => {
    if (sweepRafRef.current !== null) return;
    const frame = requestAnimationFrame(() => {
      if (sweepRafRef.current !== frame) return;
      sweepRafRef.current = null;
      sweep();
    });
    sweepRafRef.current = frame;
  }, [sweep]);
  const cancelSweep = useCallback(() => {
    if (sweepRafRef.current === null) return;
    cancelAnimationFrame(sweepRafRef.current);
    sweepRafRef.current = null;
  }, []);
  useLayoutEffect(() => {
    // Apply the new layout now, superseding any queued scroll/resize sample.
    void pinned;
    void tailBudget;
    cancelSweep();
    if (!rows.length) {
      setHidden((prev) => (prev.size ? new Set() : prev));
      inputsRef.current.tracking?.onSample(null);
      return;
    }
    sweep();
  }, [cancelSweep, sweep, rows, pinned, tailBudget]);
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (observerRef.current !== observer) return;
      scheduleSweep();
      inputsRef.current.onContentResize?.();
    });
    observerRef.current = observer;
    if (scrollRef.current) observer.observe(scrollRef.current);
    for (const el of elsRef.current.values()) observer.observe(el);
    return () => {
      observerRef.current = null;
      observer.disconnect();
      cancelSweep();
    };
  }, [cancelSweep, scheduleSweep, scrollRef]);
  const register = useCallback((id: string) => {
    let cb = callbacksRef.current.get(id);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        const prior = elsRef.current.get(id);
        if (prior && prior !== el) observerRef.current?.unobserve(prior);
        if (el) {
          elsRef.current.set(id, el);
          observerRef.current?.observe(el);
        } else {
          elsRef.current.delete(id);
          callbacksRef.current.delete(id);
        }
      };
      callbacksRef.current.set(id, cb);
    }
    return cb;
  }, []);
  const getElement = useCallback((id: string) => elsRef.current.get(id), []);
  const revision = heightRevision.current;
  const placeholder = useMemo(() => {
    // Invalidate cached rows on the next render without scheduling a render
    // per measurement or changing the ref/measurement callbacks.
    void revision;
    return (id: string, version: number, estimate: number) =>
      getPlaceholderHeight(id, version, heightMetaRef.current, estimate);
  }, [revision]);
  const snapshotHeights = useCallback(
    (): ReadonlyMap<string, HeightEntry> => new Map(heightMetaRef.current),
    [],
  );
  return {
    hidden,
    scheduleSweep,
    recordMeasured,
    register,
    getElement,
    placeholder,
    snapshotHeights,
  };
}

/** Height changes are not user intent. Only a previously following reader may
 * move to the end; neither image loading nor opening details re-enables it. */
export function followResize(
  root: Pick<HTMLElement, "scrollHeight" | "scrollTop"> | null,
  following: boolean,
): void {
  if (root && following) root.scrollTop = root.scrollHeight;
}

/** A non-windowed transcript (the subagent view) observes its whole body.
 * Skips callbacks while `hidden` so a background parent view's 0px box never
 * overwrites its saved scroll offset. */
export function useFollowResize(
  scroll: RefObject<HTMLElement | null>,
  body: RefObject<HTMLElement | null>,
  following: RefObject<boolean>,
  hidden = false,
) {
  useEffect(() => {
    if (hidden) return;
    const observer = new ResizeObserver(() => {
      const el = scroll.current;
      if (!el || el.clientHeight === 0) return;
      followResize(el, following.current);
    });
    if (body.current) observer.observe(body.current);
    return () => observer.disconnect();
  }, [scroll, body, following, hidden]);
}

/** Active upward wheel, downward touch drag or upward keyboard navigation
 * releases bottom-follow immediately so high-frequency streaming never fights
 * the reader. Frozen when `hidden` is true. */
export function useActiveScrollRelease(
  scroll: RefObject<HTMLElement | null>,
  hidden: boolean,
  onRelease: () => void,
) {
  const releaseRef = useRef(onRelease);
  releaseRef.current = onRelease;
  useEffect(() => {
    const el = scroll.current;
    if (!el || hidden || typeof el.addEventListener !== "function") return;
    let touchY: number | null = null;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && el.scrollTop > 0) releaseRef.current();
    };
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (
        touchY !== null &&
        y !== undefined &&
        y - touchY > 8 &&
        el.scrollTop > 0
      ) {
        releaseRef.current();
        touchY = y;
      }
    };
    const onTouchEnd = () => {
      touchY = null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.key === "ArrowUp" ||
          event.key === "PageUp" ||
          event.key === "Home") &&
        el.scrollTop > 0
      )
        releaseRef.current();
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("keydown", onKeyDown, { passive: true });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("keydown", onKeyDown);
    };
  }, [scroll, hidden]);
}
