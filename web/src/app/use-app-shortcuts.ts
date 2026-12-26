/** Global keyboard shortcuts for the workbench shell (explicitly never hijacks
 * browser Ctrl/Cmd+F or macOS Ctrl+B cursor movement). */
import { useEffect, useLayoutEffect, useRef } from "react";
import { isApplePlatform, isComposingEvent } from "../components/ui/keyboard";

export interface AppShortcutHandlers {
  canFocusComposer(): boolean;
  onTogglePanel(side: "left" | "right"): void;
  onNewChat?(): void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function hasOtherModal(): boolean {
  return Boolean(
    document.querySelector(
      'dialog[open], [role="dialog"][aria-modal="true"]:not([hidden])',
    ),
  );
}

export function useAppShortcuts(handlers: AppShortcutHandlers): void {
  const ref = useRef(handlers);
  useLayoutEffect(() => {
    ref.current = handlers;
  }, [handlers]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const isMac = isApplePlatform();
    const isMod = (event: KeyboardEvent) =>
      isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingEvent(event)) return;
      if (hasOtherModal()) return;
      const key = event.key.toLowerCase();
      if (isMod(event) && !event.altKey && key === "b") {
        event.preventDefault();
        ref.current.onTogglePanel(event.shiftKey ? "right" : "left");
        return;
      }
      if (
        (event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          key === "n") ||
        (isMod(event) && event.shiftKey && !event.altKey && key === "o")
      ) {
        if (!ref.current.onNewChat) return;
        event.preventDefault();
        ref.current.onNewChat();
        return;
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        ref.current.canFocusComposer() &&
        !isEditableTarget(event.target) &&
        !(typeof window !== "undefined" && window.getSelection()?.toString())
      ) {
        const textarea = document.querySelector<HTMLTextAreaElement>(
          ".chat-composer textarea:not(:disabled)",
        );
        if (textarea) {
          event.preventDefault();
          textarea.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
