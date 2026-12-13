import { useCallback, useEffect, useRef, useState } from "react";
import type { DrawerSide } from "./swipe-drawer";
import {
  LAYOUT_STORAGE_KEY,
  type PanelPreferences,
  readPanelPreferences,
  workspaceLayout,
} from "./workspace-layout";

/** Shared by folder setup and selected conversations. Only explicit desktop
 * choices persist; viewport changes and phone drawers never write preferences. */
export function usePanelLayout() {
  const [preference, setPreference] = useState(() => {
    try {
      return readPanelPreferences(localStorage.getItem(LAYOUT_STORAGE_KEY));
    } catch {
      return readPanelPreferences(null);
    }
  });
  const [width, setWidth] = useState(() =>
    typeof window === "undefined" ? 1440 : (window.innerWidth ?? 1440),
  );
  const [drawer, setDrawer] = useState<DrawerSide | null>(null);
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  // A pointer listener can outlive a render or commit alongside another control.
  // Merge only explicit choices, never the shell's temporary display widths.
  const committed = useRef(preference);
  const change = useCallback(
    <K extends keyof PanelPreferences>(key: K, value: PanelPreferences[K]) => {
      if (committed.current[key] === value) return;
      const next = { ...committed.current, [key]: value };
      committed.current = next;
      setPreference(next);
      try {
        localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Display choices remain usable when storage is unavailable.
      }
    },
    [],
  );
  function preview(left = preference.left, right = preference.right) {
    const geometry = workspaceLayout(width, { ...preference, left, right });
    const overlay = geometry.mobile
      ? drawer
      : geometry.rightOverlay && preference.inspector
        ? "right"
        : null;
    return {
      ...geometry,
      overlay,
      className: `${preference.navigation ? "" : " navigation-hidden"}${preference.inspector ? "" : " inspector-hidden"}${geometry.rightOverlay ? " inspector-overlay" : ""}`,
    };
  }
  const geometry = preview();
  const closeDrawer = useCallback(() => {
    setDrawer(null);
    // Closing an overlay while navigating should not erase a docked preference.
    if (!geometry.mobile && geometry.rightOverlay) change("inspector", false);
  }, [geometry.mobile, geometry.rightOverlay, change]);
  return {
    ...geometry,
    preview,
    closeDrawer,
    setDrawer,
    navigation: preference.navigation,
    inspector: preference.inspector,
    toggle(side: DrawerSide) {
      if (geometry.mobile) setDrawer((value) => (value === side ? null : side));
      else if (side === "left")
        change("navigation", !committed.current.navigation);
      else change("inspector", !committed.current.inspector);
    },
    resize(side: DrawerSide, value: number) {
      if (!geometry.mobile && value !== geometry[side]) change(side, value);
    },
  };
}
