/** In-memory activation and observation of the bundled Zern dark TUI theme.
 * Uses Pi's public getTheme/setTheme(Theme) API only; never writes settings.json. */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

export const CADENCE_THEME_NAME = "cadence";

export function isCadenceTheme(
  theme: Pick<Theme, "name"> | undefined,
): boolean {
  return theme?.name === CADENCE_THEME_NAME;
}

/** Activate the bundled `cadence` theme in memory for interactive TUI sessions.
 * Passes the Theme instance to `setTheme`, avoiding settings persistence. */
export function activateCadenceTheme(ctx: ExtensionContext): boolean {
  if (ctx.mode !== "tui" || !ctx.hasUI) return false;
  const ui = ctx.ui as Partial<ExtensionContext["ui"]> | undefined;
  if (!ui) return false;
  if (isCadenceTheme(ui.theme)) return true;
  if (typeof ui.getTheme === "function" && typeof ui.setTheme === "function") {
    try {
      const candidate = ui.getTheme(CADENCE_THEME_NAME);
      if (candidate) ui.setTheme(candidate);
    } catch {
      // Missing or unavailable theme falls back to the host's current theme.
    }
  }
  return isCadenceTheme(ui.theme);
}
