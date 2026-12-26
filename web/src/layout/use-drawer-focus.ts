import { type RefObject, useEffect } from "react";
import { isComposingEvent } from "../components/ui/keyboard";
import type { DrawerSide } from "./swipe-drawer";

function focusableNodes(panel: HTMLElement | null): HTMLElement[] {
  return Array.from(
    panel?.querySelectorAll<HTMLElement>(
      'button:not(:disabled),input,textarea,select,a[href],[tabindex="0"]',
    ) ?? [],
  ).filter((el) => el.getClientRects().length > 0);
}

/** Shared Tab-cycle and Escape focus containment for drawers and sheets. */
export function attachFocusTrap(
  panel: HTMLElement | null,
  close: () => void,
  restoreTarget?: HTMLElement | null,
): () => void {
  const previous = restoreTarget ?? document.activeElement;
  // Focus while a drawer is still translating must not scroll the layout
  // horizontally to its off-screen starting position.
  (focusableNodes(panel)[0] ?? panel)?.focus({ preventScroll: true });
  const key = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isComposingEvent(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Tab") {
      const nodes = focusableNodes(panel),
        first = nodes[0],
        last = nodes[nodes.length - 1];
      if (!first) {
        e.preventDefault();
        return;
      }
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    }
  };
  panel?.addEventListener("keydown", key);
  return () => {
    panel?.removeEventListener("keydown", key);
    if (
      typeof HTMLElement !== "undefined" &&
      previous instanceof HTMLElement &&
      previous.isConnected
    )
      previous.focus({ preventScroll: true });
  };
}

/** Focus containment and restoration supplement the adapted swipe-only reference. */
export function useDrawerFocus(
  container: RefObject<HTMLElement | null>,
  side: DrawerSide | null,
  mobile: boolean,
  close: () => void,
) {
  useEffect(() => {
    if (!mobile || !side) return;
    const panel =
      container.current?.querySelector<HTMLElement>(`.drawer-${side}`) ?? null;
    // After restart/model absence the inspector can contain only disabled
    // controls; attachFocusTrap falls back to the panel target so Escape/Tab
    // stay inside this drawer rather than behind the inert overlay.
    return attachFocusTrap(panel, close);
  }, [container, side, mobile, close]);
}
