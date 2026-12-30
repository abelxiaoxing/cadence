/** Explicit offline diagnosis, never a build, install or release prerequisite. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertVerificationTemp } from "./verification-temp.mjs";

const root = resolve(import.meta.dirname, "..");
assertVerificationTemp(root);
const home = mkdtempSync(join(tmpdir(), "cadence-stress-"));
// No host credentials, Git overrides, proxy, Pi installation or dotenv hooks.
const env = { PI_OFFLINE: "1", HOME: home, USERPROFILE: home };
for (const name of [
  "PATH",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "TMPDIR",
  "TMP",
  "TEMP",
])
  if (process.env[name]) env[name] = process.env[name];
for (const key of [
  "LOCALAPPDATA",
  "APPDATA",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
]) {
  env[key] = join(home, key);
  mkdirSync(env[key], { mode: 0o700 });
}
function run(file, ...args) {
  const child = spawnSync(file, args, { cwd: root, env, stdio: "inherit" });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw Error(`${args[0]} failed: ${child.signal ?? child.status}`);
}

try {
  run("bun", "scripts/build-service.mjs");
  // Fresh heaps: a previous control's high water mark is not the next sample's.
  for (const mode of ["raw", "projected"])
    run(process.execPath, "--expose-gc", "test/long-running.mjs", mode);
  const report = join(home, "results.json");
  run(
    process.execPath,
    "scripts/test-files.mjs",
    "--report",
    report,
    "--",
    "test/tool-image-budget.test.ts",
    "test/pi-sdk.test.ts",
    "test/worker-context.test.ts",
    "test/worker-model.test.mjs",
    "test/worker-recovery.test.ts",
    "test/worker-transports.test.mjs",
    "test/engineer-session.test.ts",
    "test/generation-claims.test.mjs",
    "test/visual-review.test.mjs",
    "test/visual-review-process.test.mjs",
    "test/asset-evidence.test.ts",
    "test/workflow-assignments.test.ts",
    "test/epic-multi-wave-e2e.test.ts",
    "test/epic-pause-now-fault-injection.test.ts",
    "test/epic-crash-recovery-rollback.test.ts",
    "test/merge-queue-delivery.test.ts",
    "test/shared-conversation-control.test.ts",
    "test/cadence-mode.test.ts",
    "test/web/model-retry.test.tsx",
    "test/web/epic-amendment.test.tsx",
  );
  const { files } = JSON.parse(readFileSync(report, "utf8"));
  console.log(
    `Offline regressions: ${files.reduce((n, file) => n + file.passed, 0)} passed in ${files.length} files`,
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
