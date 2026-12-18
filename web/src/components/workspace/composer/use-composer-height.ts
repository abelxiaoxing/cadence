/** Composer textarea height bounds, responsive sizing, remembered manual height,
 * and pointer drag-handle lifecycle. */
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { DRAWER_BREAKPOINT } from "../../../layout/workspace-layout";

/** The text area's own height bounds, in CSS pixels. A manual height at the
 * lower bound means automatic again. */
export const COMPOSER_MIN_HEIGHT = 64;
export const COMPOSER_MAX_HEIGHT = 320;
export const COMPOSER_MOBILE_MIN_HEIGHT = 34;
export const COMPOSER_MOBILE_MAX_HEIGHT = 132;
export const COMPOSER_HEIGHT_KEY = "cadence:composer-height";
export const COMPOSER_HEIGHT_STEP = 16;

/** A remembered manual height, or null for a text area that grows with its
 * text. A display preference: this browser only. */
export function readComposerHeight(saved: string | null): number | null {
  const value = Number(saved);
  return saved !== null &&
    Number.isFinite(value) &&
    value > COMPOSER_MIN_HEIGHT + 4
    ? Math.min(Math.round(value), COMPOSER_MAX_HEIGHT)
    : null;
}

/** Never more than about two fifths of a short window. */
export const composerHeightCap = (viewport: number): number =>
  viewport > 0
    ? Math.max(160, Math.min(COMPOSER_MAX_HEIGHT, Math.floor(viewport * 0.42)))
    : COMPOSER_MAX_HEIGHT;

/** Mobile keeps a compact single-line entry capped so messages stay visible above the soft keyboard. */
export const composerMobileHeightCap = (viewport: number): number =>
  viewport > 0
    ? Math.max(
        88,
        Math.min(COMPOSER_MOBILE_MAX_HEIGHT, Math.floor(viewport * 0.28)),
      )
    : COMPOSER_MOBILE_MAX_HEIGHT;

export const composerMinHeight = (viewportWidth: number): number =>
  viewportWidth > 0 && viewportWidth <= DRAWER_BREAKPOINT
    ? COMPOSER_MOBILE_MIN_HEIGHT
    : COMPOSER_MIN_HEIGHT;

const isMobileViewport = () =>
  typeof window !== "undefined" &&
  window.innerWidth > 0 &&
  window.innerWidth <= DRAWER_BREAKPOINT;

export const isTouchOnlyKeyboard = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse) and (hover: none)").matches;

const viewportHeight = () => {
  if (typeof window === "undefined") return 0;
  const vv = window.visualViewport?.height;
  return Number.isFinite(vv) && vv && vv > 0
    ? Math.round(vv)
    : window.innerHeight;
};

const heightCap = () => composerHeightCap(viewportHeight());

export function useComposerHeight({
  form,
  inputRef,
  value,
  onResized,
}: {
  form: RefObject<HTMLFormElement | null>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onResized?(): void;
}) {
  const [manual, setManual] = useState<number | null>(() => {
    try {
      return readComposerHeight(localStorage.getItem(COMPOSER_HEIGHT_KEY));
    } catch {
      return null;
    }
  });
  const [height, setHeight] = useState(COMPOSER_MIN_HEIGHT);
  // The form's width (text wraps differently) and the window's height (cap).
  const [frame, setFrame] = useState("");

  useLayoutEffect(() => {
    void value;
    void frame;
    const ta = inputRef.current;
    if (!ta) return;
    const compact = isMobileViewport();
    const minHeight = composerMinHeight(window.innerWidth);
    const cap = compact
      ? composerMobileHeightCap(viewportHeight())
      : heightCap();
    const { style } = ta;
    let next: number;
    let overflow = "auto";
    if (!compact && manual !== null) {
      // Native overflow shows a scrollbar only when the fixed box needs it.
      next = Math.min(manual, cap);
    } else {
      // scrollHeight includes the box itself. At the floor that is exactly
      // what we want; only a taller box can mask a shrink after a deletion.
      if (style.height && style.height !== `${minHeight}px`)
        style.height = "auto";
      const natural = ta.scrollHeight;
      next = Math.min(Math.max(natural, minHeight), cap);
      if (natural <= next) overflow = "hidden";
    }
    if (style.height !== `${next}px`) {
      style.height = `${next}px`;
      setHeight(next);
    }
    if (style.overflowY !== overflow) style.overflowY = overflow;
  }, [value, manual, frame, inputRef]);

  const resized = useRef(onResized);
  resized.current = onResized;
  useEffect(() => {
    const el = form.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let last = el.offsetHeight;
    const measure = () => {
      setFrame(
        `${el.clientWidth}:${viewportHeight()}:${isMobileViewport() ? "m" : "d"}`,
      );
      if (el.offsetHeight === last) return;
      last = el.offsetHeight;
      resized.current?.();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const vv = typeof window === "undefined" ? null : window.visualViewport;
    window.addEventListener("resize", measure);
    vv?.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      vv?.removeEventListener("resize", measure);
    };
  }, [form]);

  const chooseHeight = (nextHeight: number | null, remember: boolean) => {
    const next =
      nextHeight === null || nextHeight <= COMPOSER_MIN_HEIGHT + 4
        ? null
        : Math.min(Math.round(nextHeight), COMPOSER_MAX_HEIGHT);
    setManual(next);
    if (!remember) return;
    try {
      if (next === null) localStorage.removeItem(COMPOSER_HEIGHT_KEY);
      else localStorage.setItem(COMPOSER_HEIGHT_KEY, String(next));
    } catch {
      // The height still applies when storage is unavailable.
    }
  };

  const dragging = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => dragging.current?.(), []);

  const onResizePointerDown = (event: ReactPointerEvent<HTMLInputElement>) => {
    event.preventDefault();
    event.currentTarget.focus();
    dragging.current?.();
    const startY = event.clientY;
    const start = inputRef.current?.getBoundingClientRect().height ?? height;
    let next: number | null = null;
    const move = (moved: PointerEvent) => {
      next = Math.min(
        heightCap(),
        Math.max(COMPOSER_MIN_HEIGHT, start + (startY - moved.clientY)),
      );
      chooseHeight(next, false);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      dragging.current = undefined;
      // A press without a drag changes nothing.
      if (next !== null) chooseHeight(next, true);
    };
    dragging.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
  };

  return { manual, height, chooseHeight, onResizePointerDown };
}
