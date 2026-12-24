// The single development/release gate: builds derived outputs cleanly and runs
// independent fast checks concurrently as soon as their prerequisites settle.
// Any failure fails verification; there is no additional release lane.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { tscArgs } from "./tsc-check.mjs";
import { assertVerificationTemp } from "./verification-temp.mjs";

const root = path.resolve(import.meta.dirname, "..");
if (process.argv.length !== 2) {
  console.error("Usage: bun run verify (no options)");
  process.exit(1);
}
assertVerificationTemp(root);
const windows = process.platform === "win32";
const node = process.execPath;
const binDir = path.join(root, "node_modules", ".bin");
const bin = (name) => {
  if (!windows) return path.join(binDir, name);
  const cmd = path.join(binDir, `${name}.cmd`);
  return existsSync(cmd) ? cmd : path.join(binDir, `${name}.exe`);
};
// Keep incremental build info in the verified private TMPDIR, never inside checkouts.
const tsc = (state, ...args) => [bin("tsc"), ...tscArgs(root, state, args)];
const vitest = (...args) => [bin("vitest"), "run", ...args];
const counts = /^\s*(Test Files|Tests)\s/;
// Files tagged `slow` as a whole are left out rather than imported and skipped.
const slowFiles = readdirSync(path.join(root, "test"), { recursive: true })
  .filter((name) => /\.test\.(ts|mjs)$/.test(name))
  .filter((name) =>
    readFileSync(path.join(root, "test", name), "utf8").startsWith(
      "// @module-tag slow\n",
    ),
  )
  .flatMap((name) => ["--exclude", `test/${name.split(path.sep).join("/")}`]);

function command([file, ...args]) {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(file, args, {
      cwd: root,
      env: { ...process.env, FORCE_COLOR: "0" },
      shell: windows && file.endsWith(".cmd"),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ ok: false, output: `${error}` }));
    child.on("close", (code, signal) =>
      resolve({
        ok: code === 0,
        output:
          code === 0 ? output : `${output}\n(exit ${code ?? signal})`.trim(),
      }),
    );
  });
}

async function stage({ name, run, parallel = false, counts }) {
  const started = performance.now();
  let output = "";
  let ok = true;
  if (parallel) {
    const results = await Promise.all(run.map(command));
    output = results
      .map((r) => r.output.trimEnd())
      .filter(Boolean)
      .join("\n");
    ok = results.every((r) => r.ok);
  } else {
    for (const step of run) {
      const result = await command(step);
      output += result.output;
      ok = result.ok;
      if (!ok) break;
    }
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const lines = output.split("\n");
  if (ok) {
    const summary = counts ? lines.filter((line) => counts.test(line)) : [];
    console.log(`✓ ${name} ${seconds}s`);
    for (const line of summary) console.log(`    ${line.trim()}`);
  } else {
    console.log(`✗ ${name} ${seconds}s\n${output.trimEnd()}\n`);
  }
  return ok;
}

async function after(deps, spec) {
  const ready = await Promise.all(deps);
  if (!ready.every(Boolean)) {
    console.log(`⊘ ${spec.name} skipped (prerequisite build failed)`);
    return false;
  }
  return stage(spec);
}

const started = performance.now();
// Tier 0: builds (writing only gitignored derived outputs) + build-independent checks.
const bundles = stage({
  name: "bundles",
  parallel: true,
  run: [
    ["bun", "scripts/build-operator.mjs"],
    ["bun", "scripts/build-service.mjs"],
  ],
});
const webBuild = stage({
  name: "web build",
  run: [[node, "scripts/build-web.mjs"]],
});
const gate = [
  bundles,
  webBuild,
  stage({
    name: "web types",
    run: [
      tsc("web", "-p", "web/tsconfig.json"),
      tsc("web-config", "-p", "web/tsconfig.config.json"),
    ],
  }),
  stage({
    name: "lint",
    run: [
      // Keep blocking diagnostics visible even with many suggestions.
      [bin("biome"), "check", "--diagnostic-level=error", "."],
      [bin("rumdl"), "check", "."],
    ],
  }),
  stage({ name: "agents", run: [[node, "scripts/check-agents.mjs"]] }),
  after([bundles], { name: "types", run: [tsc("root", "--noEmit")] }),
  after([bundles], {
    name: "syntax",
    run: [[node, "scripts/check-syntax.mjs"]],
  }),
  after([webBuild], {
    name: "web unit",
    run: [vitest("--config", "web/vitest.config.ts")],
    counts,
  }),
  // Without the slow tests the unit files are short; two cores stay free for
  // the concurrent stages.
  after([bundles, webBuild], {
    name: "unit",
    run: [
      vitest(
        "--tags-filter=!slow",
        `--maxWorkers=${Math.max(1, availableParallelism() - 2)}`,
        ...slowFiles,
      ),
    ],
    counts,
  }),
  after([bundles, webBuild], {
    name: "pack",
    run: [[node, "scripts/pack-check.mjs"]],
  }),
];
const ok = (await Promise.all(gate)).every(Boolean);
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(`${ok ? "verify passed" : "verify FAILED"} in ${seconds}s`);
process.exit(ok ? 0 : 1);
