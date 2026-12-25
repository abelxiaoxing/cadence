import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { runDir } from "../test/cleanup-temp.ts";

// The run owns one temp subtree; the globalSetup teardown removes it.
const tempRoot = runDir();
const home = join(tempRoot, "home");
const localAppData = join(home, "AppData", "Local");
const appData = join(home, "AppData", "Roaming");
const xdgState = join(home, ".local", "state");
const xdgConfig = join(home, ".config");
const xdgCache = join(home, ".cache");
for (const dir of [home, localAppData, appData, xdgState, xdgConfig, xdgCache])
  mkdirSync(dir, { recursive: true, mode: 0o700 });

export default defineConfig({
  cacheDir: join(tempRoot, "vite-cache"),
  test: {
    include: ["test/web/**/*.test.tsx"],
    environment: "node",
    maxWorkers: 2,
    globalSetup: join(import.meta.dirname, "../test/cleanup-temp.ts"),
    env: {
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: localAppData,
      APPDATA: appData,
      XDG_STATE_HOME: xdgState,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      TMPDIR: tempRoot,
      TEMP: tempRoot,
      TMP: tempRoot,
    },
  },
  oxc: { jsx: { runtime: "automatic" } },
});
