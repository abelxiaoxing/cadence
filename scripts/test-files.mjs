/** Project adapter for the Owner's opt-in batch protocol. Each configuration
 * has its own PID-scoped Vite cache. Test stdout never doubles as a report. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import cleanupTempRun, { runDir } from "../test/cleanup-temp.ts";

function missingLocal(error) {
  const match =
    /Cannot find (?:module|package) ['"](\.\.?\/[^'"]+)['"] imported from ['"]?([^'"\n]+?)['"]?$/u.exec(
      error.message ?? "",
    );
  if (
    !match ||
    !["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(error.code)
  )
    return false;
  const importer = resolve(match[2]);
  const target = resolve(importer, "..", match[1]);
  return (
    [importer, target].every(
      (p) => !relative(process.cwd(), p).startsWith(".."),
    ) &&
    existsSync(importer) &&
    !existsSync(target)
  );
}
function witness(file, target) {
  const passed = Array.from(target.children.allTests("passed")).length;
  const failed = Array.from(target.children.allTests("failed")).length;
  const executed = passed + failed;
  const errors = [
    ...target.errors(),
    ...Array.from(target.children.allSuites()).flatMap((s) => s.errors()),
  ];
  const missing =
    !executed &&
    target.state() === "failed" &&
    errors.length > 0 &&
    errors.every(missingLocal);
  if (
    !missing &&
    (errors.length ||
      !executed ||
      target.state() !== (failed ? "failed" : "passed"))
  )
    throw Error(`Cannot attest test results for ${file}`);
  return {
    file,
    status: target.state(),
    executed,
    passed,
    failed,
    durationMs: Math.round(target.diagnostic().duration),
    ...(missing ? { failureKind: "missing-local-module" } : {}),
  };
}
async function group(config, files) {
  const { createVitest } = await import("vitest/node");
  const dir = runDir();
  mkdirSync(dir, { mode: 0o700 });
  const clean = cleanupTempRun();
  try {
    const vitest = await createVitest("test", { config, watch: false });
    try {
      await vitest.standalone();
      const names = new Map(
        files.map((file) => [resolve(file).split(sep).join("/"), file]),
      );
      const specs = Array.from(names.keys(), (id) => {
        const found = vitest.getModuleSpecifications(id);
        if (found.length !== 1)
          throw Error(`Expected one matching test module for ${id}`);
        return found[0];
      });
      const { testModules, unhandledErrors } =
        await vitest.runTestSpecifications(specs);
      if (unhandledErrors.length || testModules.length !== files.length)
        throw Error("Incomplete test collection or unhandled runner error");
      const rows = testModules.map((target) => {
        const file = names.get(target.moduleId);
        if (!file || !names.delete(target.moduleId))
          throw Error("Missing or duplicate test module");
        return witness(file, target);
      });
      if (
        process.exitCode &&
        !rows.some((row) => row.failed || row.failureKind)
      )
        throw Error("Unexpected Vitest failure");
      return rows;
    } finally {
      await vitest.close();
    }
  } finally {
    if (existsSync(dir)) clean();
  }
}
function batch(report, files) {
  const groups = new Map();
  for (const file of files) {
    const config = file.startsWith("test/web/")
      ? "web/vitest.config.ts"
      : "vitest.config.ts";
    if (!groups.has(config)) groups.set(config, []);
    groups.get(config).push(file);
  }
  const rows = [];
  for (const [config, inputs] of groups) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), "--group", config, "--", ...inputs],
      {
        stdio: ["ignore", "inherit", "inherit", "pipe"],
        maxBuffer: 256 * 1024,
      },
    );
    if (result.error || result.signal || result.status !== 0)
      throw Error(`Unable to complete ${config}`);
    rows.push(...JSON.parse(result.output[3].toString("utf8")));
  }
  writeFileSync(
    report,
    JSON.stringify({
      schema: "cadence-test-witness/1",
      nonce: basename(report, ".json"),
      files: rows,
    }),
    { flag: "wx", mode: 0o600 },
  );
  if (rows.some((r) => r.status === "failed")) process.exitCode = 1;
}
try {
  const [mode, path, separator, ...files] = process.argv.slice(2);
  if (
    !path ||
    separator !== "--" ||
    !files.length ||
    new Set(files).size !== files.length ||
    files.some(
      (f) =>
        !f ||
        f.startsWith("-") ||
        f !== relative(process.cwd(), resolve(f)).split(sep).join("/") ||
        f.startsWith("../"),
    )
  )
    throw Error("Expected --report <new report> -- <test files>");
  if (mode === "--group") {
    const rows = await group(path, files);
    if (
      process.exitCode &&
      (process.exitCode !== 1 || !rows.some((row) => row.status === "failed"))
    )
      throw Error("Vitest did not close normally");
    writeFileSync(3, JSON.stringify(rows));
    process.exitCode = 0;
  } else if (mode === "--report") batch(path, files);
  else throw Error("Expected --report");
} catch (error) {
  console.error(error);
  process.exitCode = 126;
}
