/* Adapted from pi-web-ui App/RightPanel sash controls; Cadence owns the shared
 * center-space budget and the pointer/keyboard width bounds.
 * MIT (c) 2026 xing-shuyin. Pointer and keyboard change display geometry only. */
import { useLayoutEffect, useRef } from "react";
import { useT } from "../i18n/locale";
import { DEFAULT_LAYOUT, PANEL_MIN, panelWidth } from "./workspace-layout";

export function ResizeHandle({
  side,
  width,
  onResize,
  onPreview,
  maximum,
  disabled = false,
}: {
  side: "left" | "right";
  width: number;
  maximum: number;
  disabled?: boolean;
  onResize: (w: number) => void;
  /** When provided, frames are temporary and only a changed release commits. */
  onPreview?: (w: number | undefined) => void;
}) {
  const { t } = useT();
  const dispose = useRef<(() => void) | undefined>(undefined);
  const latest = useRef({ maximum, onResize, onPreview });
  useLayoutEffect(() => {
    latest.current = { maximum, onResize, onPreview };
    if (disabled) dispose.current?.();
  }, [disabled, maximum, onResize, onPreview]);
  useLayoutEffect(() => () => dispose.current?.(), []);

  function resize(value: number) {
    if (disabled || !Number.isFinite(value)) return;
    dispose.current?.();
    const next = panelWidth(value, maximum);
    if (next !== width) onResize(next);
  }

  return (
    <input
      type="range"
      min={PANEL_MIN}
      max={maximum}
      step={1}
      value={width}
      disabled={disabled}
      onChange={(e) => resize(Number(e.target.value))}
      className="resize-handle"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={t(side === "left" ? "Resize left pane" : "Resize right pane")}
      aria-valuemin={PANEL_MIN}
      aria-valuemax={maximum}
      aria-valuenow={width}
      onDoubleClick={() => resize(DEFAULT_LAYOUT[side])}
      onPointerDown={(e) => {
        e.preventDefault();
        dispose.current?.();
        if (disabled || !Number.isFinite(e.clientX)) return;
        const { clientX: start, pointerId } = e;
        const direction = side === "left" ? 1 : -1;
        let position = start;
        let shown = width;
        let frame: number | undefined;
        // Keep the press origin fixed even as previews change the range value.
        const target = () =>
          position === start
            ? width
            : panelWidth(
                width + direction * (position - start),
                latest.current.maximum,
              );
        const apply = (commit: boolean) => {
          const next = target();
          const { onPreview, onResize } = latest.current;
          if (commit && onPreview && next !== width) {
            onResize(next);
          } else if (next !== shown) {
            shown = next;
            if (onPreview) onPreview(next === width ? undefined : next);
            else onResize(next);
          }
        };
        const preview = () => {
          frame = undefined;
          apply(false);
        };
        const move = (event: PointerEvent) => {
          if (event.pointerId !== pointerId || !Number.isFinite(event.clientX))
            return;
          position = event.clientX;
          if (frame === undefined && target() !== shown)
            frame = window.requestAnimationFrame(preview);
        };
        const stop = () => {
          if (frame !== undefined) window.cancelAnimationFrame(frame);
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", finish);
          dispose.current = undefined;
        };
        const cancel = () => {
          stop();
          if (shown !== width) latest.current.onPreview?.(undefined);
        };
        const finish = (event: PointerEvent) => {
          if (event.pointerId !== pointerId) return;
          if (event.type === "pointercancel") return cancel();
          stop();
          if (Number.isFinite(event.clientX)) position = event.clientX;
          apply(true);
        };
        dispose.current = cancel;
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
      }}
    />
  );
}
