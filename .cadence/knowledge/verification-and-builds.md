# Verification and Builds

## Fast Gate and Temp Scope

### Sole verification gate and private disk TMPDIR

`bun run verify` is the sole integration and release gate.
It builds the gitignored runtime and Web outputs and runs typechecks, syntax checks, Biome/rumdl lint, Agent provenance pins, fast root and Web tests, and real npm-pack auditing concurrently (`Promise.all`).
For manual runs, point `TMPDIR`, `TEMP` and `TMP` at one `0700` session directory under `${XDG_CACHE_HOME:-$HOME/.cache}/cadence/tmp/` on the checkout's disk filesystem — outside every Git working copy and never a small tmpfs `/tmp` (`assertVerificationTemp`).
In bash, assign `TMPDIR` on one line before `export TMPDIR TEMP="$TMPDIR" TMP="$TMPDIR"` so `$TMPDIR` expands after assignment.

Anchors: `scripts/verify.mjs#Promise.all`, `scripts/verification-temp.mjs#assertVerificationTemp`, `scripts/build-web.mjs#explicit-private-disk-temp-required`

### RunEnvironment owns scratch for admitted deliveries

Kind: contract

Why: `RunEnvironment` lazily creates one random `0700` directory per workspace under `<stateHome>/cadence-tmp-v1/`, outside Git on the workspace's disk.
It sets `TMPDIR`, `TEMP` and `TMP` to that directory for workers, checks and Git commands.
After successful work and confirmed settlement it removes only its own identity-checked roots.
Failure, cancellation or uncertain closure retains them.
An unsuitable state home fails without fallback to `/tmp` or `$HOME`.

Anchors: `src/service/run-environment.ts#RUN_TEMP_DIRECTORY`, `test/run-environment.test.ts`, `test/workflow-lifecycle.test.ts`

Source: internalized from engineering/checks-review.md, 2026-11-22

### Node-only web builds vs Bun preload drift

`build:web` and `build:web:check` must execute under an official Node build that supports TypeScript type stripping, never under Bun's Vite runtime, because Bun preload alters emitted chunk bytes and breaks deterministic `web/dist` and `provenance/bundled-notices.json` verification.
`scripts/build-web.mjs` runs two isolated Vite builds in parallel (`first` and `second`, each with its own `HOME`, temp dir and Vite cache) and publishes `web/dist` only when both match byte-for-byte; KaTeX fonts ship WOFF2-only (20 faces).
Derived runtime executables (`src/operator-cli.mjs`, `src/native-build.ts`, `src/service-cli.mjs`, `src/service-host.mjs`, `src/model-preview.mjs`) and `web/dist` are gitignored and rebuilt via `bun run build` or `bun run verify`, never committed to Git.

Anchors: `scripts/build-web.mjs`, `package.json`

### Biome caps the diagnostics it prints behind the stylesheet specificity warnings

Kind: pitfall

Why: `biome check .` (the gate's `lint` step) reports some two dozen pre-existing `noDescendingSpecificity` warnings from the stylesheets and then truncates its list ("Diagnostics not shown"), so a failing excerpt can omit the error that matters; rerun with `--max-diagnostics`, and read one file's remaining formatter diff with the dry `node_modules/.bin/biome format <file>` rather than `check --write`.
Biome skips Markdown, so a docs-only edit is linted by `lint`'s other half: `node_modules/.bin/rumdl check <file>`.

Anchors: `scripts/verify.mjs#lint`, `package.json#lint`

Source: this delivery, 2026-12

### A Web-only edit typechecks through `web/tsconfig.json` without a build

Kind: practice

Why: `web/tsconfig.json` also includes `test/web/**/*.tsx`, which Vitest transforms without typechecking, and nothing under `web/src` or `test/web` imports the gitignored bundles, so `node scripts/tsc-check.mjs web -p web/tsconfig.json` (the gate's `web types` step) runs in a fresh worktree and catches test code that no longer matches the components' props.

Anchors: `web/tsconfig.json#include`, `scripts/tsc-check.mjs#tscArgs`, `scripts/verify.mjs#web types`

Source: this delivery, 2026-11-27

## Test Tagging and Fixtures

### Slow tag policy and no-fsync fast test harness

Tag a root test `// @module-tag slow` when it takes about 0.4 s or more (usually by spawning real owners, SDK workers, CLIs or crash children).
Default test commands and `bun run verify` exclude `slow` tests; run them only for targeted file-level diagnosis, never as an automatic follow-up to `verify`.
Fast root suites load `test/no-fsync.mjs` to avoid redundant disk sync latency without weakening contract assertions or enlarging test budgets.

Anchors: `test/no-fsync.mjs`, `test/service-package.test.ts`

### Independent comparison for an agreement that freezes test registrations

For this repository's Live audits, run `node <trusted-copy>/scripts/check-vitest-registrations.mjs <full-base-oid>` from the sealed candidate as an explicitly approved fast check, not a new universal release prerequisite.
It compares Git blobs for changed test files: existing literal `it`/`test` and suite registrations must remain (including positional timeouts, options and inline case tables), without new focus or slow-file exclusions.
It does not execute tests or prove helper semantics, assertion strength or dynamic case values; the real gate and independent diff review still apply.

Anchors: `scripts/check-vitest-registrations.mjs#auditVitestRegistrations`, `test/vitest-registration-audit.test.mjs`

### The registration audit reads committed trees only and treats a retitle as a removal

Kind: pitfall

Why: `auditVitestRegistrations` diffs `base..HEAD` via `git show`, so uncommitted test edits raise nothing; pre-flight with `changedRegistrations(path, before, after)` over `git show <base>:<path>` and the working file.
The key is parents, exact title, printed call expression and non-function options, so a retitled `it`/`describe` or changed inline `it.each` table is a removal: keep both and put the new contract or expectation in the body.

Anchors: `scripts/check-vitest-registrations.mjs#changedRegistrations`, `test/vitest-registration-audit.test.mjs#audits the explicit committed pair without executing candidate tests or consulting its dirty worktree`, `test/web/workflow.test.tsx#the subagent dock count leads with how many listed agents are still active`, `test/web/model-picker.test.tsx#%s explains the execution state instead of a model catalog error`

Source: this delivery, updated 2026-12

### Fixture hygiene

Subprocess tests must clear inherited `CADENCE_SUBAGENT_CHILD` when simulating top-level owners and honor system Git `safe.directory` configs rather than relying on checkout-local `.cache` paths.
Real systemd user-manager E2E (`test/service-maintenance-systemd.test.ts`) is opt-in via `CADENCE_SYSTEMD_E2E=1`; browser automation is removed.

Anchors: `test/service-maintenance-systemd.test.ts`
