# Worker tools, settings and observation

## Tool composition and capability boundaries

### Worker toolkits compose Pi standard tools directly with exact active-name verification

Kind: contract

Why: `createWorkerToolkit` composes Pi's editing or readonly tools directly without a second schema or batch/cursor engine, adding `cadence_report` only for nonconversation editing, `changes` only for fixed-candidate review, and the private owner bridge only for coordinators. `sdk-worker-entry.ts` (bundled into `src/sdk-worker.mjs`) passes explicit allowlists (omitting them enables SDK defaults) and verifies active tool names match exactly before capture ingress.

Anchors: `src/worker-toolkit.ts#createWorkerToolkit`, `src/sdk-worker-entry.ts`, `test/worker-toolkit.test.mjs`

Source: internalized from engineering/worker-tools.md, 2026-11-22

### Readonly structured roles submit through a tool, never final-prose JSON

Kind: contract

Why: `createSubmissionTools` gives route planners `cadence_route` and diagnosis workers `cadence_recovery`: TypeBox parameters state the shape and bounds, the SDK validates calls before `execute` with field-named errors in-session, and `execute` closes self-consistency (cycles, duplicates, deviation/level pairing) then returns the payload in `details` (like `cadence_report`) with a short confirmation in `content`.
Structural `details` lets capture sanitize leaf strings before JSON encoding so quoted auth/token text never corrupts JSON delimiters; owner gates still run on decode, and missing submissions stay empty.

Anchors: `src/worker-toolkit.ts#createSubmissionTools`, `src/worker-toolkit.ts#createWorkerToolkit`, `test/worker-structure.test.mjs`, `test/worker-toolkit.test.mjs`

Source: this delivery, 2026-11-26

### Shell display output uses nonfatal UTF-8 replacement without bypassing bounds

Kind: contract

Why: `captureShell` decodes `bash`/`powershell` display output with streaming nonfatal `TextDecoder("utf-8")` so legacy encodings (e.g. GBK) and incomplete EOF bytes become `\uFFFD` rather than aborting commands or surfacing `ContractError("capacity")` / `event-projection-failed`.
Native exit codes, split-secret redaction, queue capacity and original settlement stay authoritative; strict UTF-8 remains for protocol streams.

Anchors: `src/worker-tools.ts#captureShell`, `test/worker-shell-encoding.test.mjs`, `test/worker-capture.test.ts`

Source: PR #6 adaptation, 2026-11-22

### Readonly search tools stay offline and bind relative operations to the first root

Kind: contract

Why: `createResearchTools` preserves Pi's `read`/`grep`/`find`/`ls` schemas and `.gitignore` behavior, binds relative paths to the first investigation root via `executionDirectory`, refuses known nonregular read targets (sockets, devices, pipes), and requires `PI_OFFLINE=1` so missing `rg`/`fd` binaries error without automatic downloads or shell fallback.

Anchors: `src/research-tools.ts#createResearchTools`, `src/worker-workspace.ts#executionDirectory`, `test/research-tools.test.mjs`, `test/research-tools-schema.test.mjs`

Source: internalized from engineering/worker-tools.md, 2026-11-22

### Fixed-revision review evidence streams Git under backpressure without arbitrary refs

Kind: contract

Why: `src/change-tools.ts` (`changes`) accepts only owner-supplied immutable base/candidate OIDs, literal checkout-relative paths and one-use nullable cursors (`CHANGE_LIMITS`).
It streams Git with replacements, external diff, textconv and pagers disabled, joins actual child closure on cancel/disposal, and never labels binary, invalid UTF-8 or unavailable objects as complete empty results.

Anchors: `src/change-tools.ts#CHANGE_LIMITS`, `src/git-environment.ts`, `test/change-tools.test.mjs`

Source: internalized from engineering/worker-tools.md, 2026-11-22

## Admission snapshots and original-operation settlement

### Admitted workers freeze one inert Pi settings snapshot for their whole lifetime

Kind: contract

Why: Proposal/admission observes persisted Pi settings and project trust readonly via `SettingsManager.fromStorage` and projects them into an inert snapshot (`WORKER_POLICY` disables cache warming and provider-internal retries).
`unattendedRuntime` adapts workflow snapshots by raising the retry floor (when enabled) and merging `runtime.tools.readonly` (`grep`, `find`, `ls`) into `runtime.tools.edit` while preserving explicit Pi `defaultTools` restrictions and leaving ordinary conversations on Pi defaults.
Later edits to `.pi/settings.json` invalidate pending proposals but never reconfigure admitted work, and child `SettingsManager.inMemory` never writes back to disk.

Anchors: `src/service/worker-settings.ts`, `src/worker-model.ts#WORKER_POLICY`, `src/worker-model.ts#unattendedRuntime`, `test/worker-settings.test.ts`

Source: internalized from engineering/worker-tools.md, 2026-11-22

### Standard file tools join actual async settlement on cancellation instead of early SDK abort

Kind: pitfall

Why: Installed SDK `read`, `find`, `ls`, `write` and `edit` tools can reject their abort observer before underlying I/O finishes, so the toolkit checks cancellation before admission, runs them without the early-reject signal, and reports cancellation only after actual settlement (explicitly allowing that an admitted write may have completed).
Pi's `grep`, shell and `changes` keep native child stop-and-join paths.

Anchors: `src/worker-toolkit.ts#createWorkerToolkit`, `test/research-tools-settlement.test.mjs`, `test/research-tools-process.test.mjs`

Source: internalized from engineering/worker-tools.md, 2026-11-22
