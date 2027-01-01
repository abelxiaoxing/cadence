// Cadence's per-file witness. Vitest CLI filters also match unrelated suffixes.
import { existsSync, mkdirSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import cleanupTempRun, { runDir } from "../test/cleanup-temp.ts";

export function selectConfig(file, cwd = process.cwd()) {
  if (!file) return "vitest.config.ts";
  const rel = relative(cwd, resolve(cwd, file)).split(sep).join("/");
  return rel.startsWith("test/web/")
    ? "web/vitest.config.ts"
    : "vitest.config.ts";
}

async function run(file, config) {
  if (!file || process.argv.length !== 3)
    throw new Error("Expected one test file");
  const { createVitest } = await import("vitest/node");
  // Claim only our own run directory. An early return before globalSetup
  // (for example, no matching file) would otherwise miss its teardown.
  const directory = runDir();
  mkdirSync(directory, { mode: 0o700 });
  const cleanup = cleanupTempRun();
  try {
    const vitest = await createVitest("test", { config, watch: false });
    try {
      // Initialize reporters and discover files without importing the tests.
      await vitest.standalone();
      const cwd = process.cwd();
      const id = resolve(cwd, relative(cwd, resolve(cwd, file)))
        .split(sep)
        .join("/");
      const specs = vitest.getModuleSpecifications(id);
      if (specs.length !== 1)
        throw new Error(`Expected one matching module, found ${specs.length}`);
      const { testModules } = await vitest.runTestSpecifications(specs);
      const [target] = testModules;
      if (testModules.length !== 1 || target.moduleId !== id)
        throw new Error("Missing or unexpected test module");
      if (target.state() === "failed") process.exitCode = 1;
      else if (target.state() !== "passed")
        throw new Error(`Test module ${target.state()}`);
    } finally {
      await vitest.close();
    }
  } finally {
    if (existsSync(directory)) cleanup();
  }
}

if (
  process.argv[1] &&
  relative(resolve(process.argv[1]), fileURLToPath(import.meta.url)) === ""
) {
  const file = process.argv[2] ?? "";
  const config = selectConfig(file);
  try {
    await run(file, config);
  } catch (error) {
    console.error(`Cannot run ${file} with ${config}:`, error);
    process.exitCode = 126;
  }
}
