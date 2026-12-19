/** Global keyboard shortcuts for the workbench shell (explicitly never hijacks
 * browser Ctrl/Cmd+F or macOS Ctrl+B cursor movement). */
import { useEffect, useRef } from "react";

export interface AppShortcutHandlers {
  paletteOpen: boolean;
  canFocusComposer(): boolean;
  onTogglePalette(): void;
  onTogglePanel(side: "left" | "right"): void;
  onNewChat(): void;
  onFindInChat?(): void;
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
      'dialog[open], [role="dialog"][aria-modal="true"]:not([hidden]):not(.cmd-palette)',
    ),
  );
}

export function isComposingEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  const native = event.nativeEvent ?? event;
  return Boolean(native.isComposing || native.keyCode === 229);
}

/** True only for the post-composition Safari Enter keydown (`keyCode === 229`
 * after `compositionend`) that would otherwise submit a surrounding `<form>`.
 * Never matches while `isComposing` is true so active IME commit stays intact. */
export function isPostCompositionEnter(event: {
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  const native = event.nativeEvent ?? event;
  return event.key === "Enter" && !native.isComposing && native.keyCode === 229;
}

export function isApplePlatform(
  platform?: string,
  userAgent?: string,
): boolean {
  const useNavigator =
    platform === undefined &&
    userAgent === undefined &&
    typeof navigator !== "undefined";
  const source = useNavigator
    ? navigator.platform || navigator.userAgent
    : platform || userAgent || "";
  return /Mac|iPhone|iPad|iPod/i.test(source);
}

export function formatShortcutHint(
  shortcut: string,
  apple = isApplePlatform(),
): string {
  const parts = shortcut.split("+").filter(Boolean);
  if (!parts.length) return shortcut;
  if (!apple) {
    return parts
      .map((part) => (part.toLowerCase() === "mod" ? "Ctrl" : part))
      .join("+");
  }
  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  const keys: string[] = [];
  for (const part of parts) {
    switch (part.toLowerCase()) {
      case "ctrl":
      case "control":
        ctrl = true;
        break;
      case "alt":
      case "option":
        alt = true;
        break;
      case "shift":
        shift = true;
        break;
      case "mod":
      case "meta":
      case "cmd":
      case "command":
        meta = true;
        break;
      default:
        keys.push(part);
    }
  }
  return `${ctrl ? "⌃" : ""}${alt ? "⌥" : ""}${shift ? "⇧" : ""}${meta ? "⌘" : ""}${keys.join("")}`;
}

export function useAppShortcuts(handlers: AppShortcutHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const isMac = isApplePlatform();
    const isMod = (event: KeyboardEvent) =>
      isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingEvent(event)) return;
      if (hasOtherModal()) return;
      const key = event.key.toLowerCase();
      if (isMod(event) && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        ref.current.onTogglePalette();
        return;
      }
      if (ref.current.paletteOpen) return;
      if (isMod(event) && !event.altKey && key === "b") {
        event.preventDefault();
        ref.current.onTogglePanel(event.shiftKey ? "right" : "left");
        return;
      }
      if (
        isMod(event) &&
        event.shiftKey &&
        !event.altKey &&
        key === "f" &&
        ref.current.onFindInChat
      ) {
        event.preventDefault();
        ref.current.onFindInChat();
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
