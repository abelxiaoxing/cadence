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
