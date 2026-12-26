/* Adapted from pi-web-ui web/src/theme.ts @ b627452c: a saved choice applied as
 * `data-theme` on the root element. MIT (c) 2026 xing-shuyin.
 * Cadence: both schemes are compiled into the one stylesheet as light-dark()
 * tokens, so there is no stylesheet swap or server read. */

const THEME_COLORS = {
  light: "#e5f0e7",
  dark: "#101114",
};
export type ThemeChoice = keyof typeof THEME_COLORS;
export const THEME_STORAGE_KEY = "cadence-theme";

function resolveTheme(value: string | null | undefined): ThemeChoice {
  return value === "light" ? "light" : "dark";
}

export function preferredTheme(): ThemeChoice {
  try {
    return resolveTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "dark";
  }
}

const themeListeners = new Set<() => void>();

/** Subscribe to theme changes applied via `applyTheme` or `chooseTheme`. */
export function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

export function applyTheme(choice: ThemeChoice): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = choice;
  const meta = document.querySelector?.<HTMLMetaElement>(
    'meta[name="theme-color"]',
  );
  if (meta) meta.content = THEME_COLORS[choice];
  for (const listener of themeListeners) listener();
}
/** What is applied now: it outlives blocked storage for as long as the page. */
export function currentTheme(): ThemeChoice {
  const applied =
    typeof document === "undefined"
      ? undefined
      : document.documentElement.dataset.theme;
  return resolveTheme(applied);
}
/** An explicit choice, applied at once and remembered only in this browser. */
export function chooseTheme(choice: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {}
  applyTheme(choice);
}
export const nextTheme = (choice: ThemeChoice): ThemeChoice =>
  choice === "dark" ? "light" : "dark";
