import { afterEach, expect, it, vi } from "vitest";
import {
  formatShortcutHint,
  isApplePlatform,
  isComposingEvent,
  isPostCompositionEnter,
} from "../../web/src/components/ui/keyboard";
import {
  chooseTheme,
  currentTheme,
  subscribeTheme,
} from "../../web/src/layout/theme";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("formats shortcut hints by platform without exposing Mod literals or leaking host UA", () => {
  vi.stubGlobal("navigator", {
    platform: "MacIntel",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  });
  expect(isApplePlatform()).toBe(true);
  expect(isApplePlatform("MacIntel")).toBe(true);
  expect(isApplePlatform("", "Mozilla/5.0 (iPhone)")).toBe(true);
  expect(isApplePlatform("")).toBe(false);
  expect(isApplePlatform("Linux x86_64")).toBe(false);
  expect(isApplePlatform("Win32")).toBe(false);

  expect(formatShortcutHint("Mod+B", true)).toBe("⌘B");
  expect(formatShortcutHint("Mod+Shift+B", true)).toBe("⇧⌘B");
  expect(formatShortcutHint("Mod+Shift+O", true)).toBe("⇧⌘O");
  expect(formatShortcutHint("Alt+N", true)).toBe("⌥N");

  expect(formatShortcutHint("Mod+B", false)).toBe("Ctrl+B");
  expect(formatShortcutHint("Mod+Shift+B", false)).toBe("Ctrl+Shift+B");
  expect(formatShortcutHint("Mod+Shift+O", false)).toBe("Ctrl+Shift+O");
  expect(formatShortcutHint("Alt+N", false)).toBe("Alt+N");

  vi.stubGlobal("navigator", undefined);
  expect(isApplePlatform()).toBe(false);
  expect(formatShortcutHint("Mod+B")).toBe("Ctrl+B");
});
it("notifies theme subscribers when chooseTheme updates the applied theme externally", () => {
  const dataset: Record<string, string | undefined> = {};
  vi.stubGlobal("document", {
    documentElement: { dataset },
    querySelector: () => null,
  });
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  const onChange = vi.fn();
  const stop = subscribeTheme(onChange);
  try {
    chooseTheme("dark");
    expect(currentTheme()).toBe("dark");
    expect(onChange).toHaveBeenCalledTimes(1);
    chooseTheme("light");
    expect(currentTheme()).toBe("light");
    expect(onChange).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});
it("detects IME composition across native and React keyboard events including keyCode 229", () => {
  expect(isComposingEvent({ isComposing: true })).toBe(true);
  expect(isComposingEvent({ keyCode: 229 })).toBe(true);
  expect(isComposingEvent({ nativeEvent: { isComposing: true } })).toBe(true);
  expect(isComposingEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
  expect(isComposingEvent({ isComposing: false, keyCode: 13 })).toBe(false);
  expect(
    isComposingEvent({ nativeEvent: { isComposing: false, keyCode: 27 } }),
  ).toBe(false);
});
it("isPostCompositionEnter matches only Safari post-composition Enter (keyCode 229 after compositionend)", () => {
  expect(
    isPostCompositionEnter({
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    }),
  ).toBe(true);
  expect(
    isPostCompositionEnter({
      key: "Enter",
      nativeEvent: { isComposing: false, keyCode: 229 },
    }),
  ).toBe(true);
  // Active composition must never be prevented so IME commit is untouched.
  expect(
    isPostCompositionEnter({
      key: "Enter",
      isComposing: true,
      keyCode: 229,
    }),
  ).toBe(false);
  expect(
    isPostCompositionEnter({
      key: "Enter",
      isComposing: false,
      keyCode: 13,
    }),
  ).toBe(false);
  expect(
    isPostCompositionEnter({
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    }),
  ).toBe(false);
});
