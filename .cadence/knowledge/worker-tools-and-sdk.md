# Worker tools, settings and observation

## Tool composition and capability boundaries

### Worker toolkits compose Pi standard tools directly with exact active-name verification

`createWorkerToolkit` composes Pi's editing or readonly tools directly without a second schema or batch/cursor engine, adding `cadence_report` only for nonconversation editing, `changes` only for fixed-candidate quality cleanup, and the private owner bridge only for coordinators. `sdk-worker-entry.ts` (bundled into `src/sdk-worker.mjs`) passes explicit allowlists (omitting them enables SDK defaults) and verifies active tool names match exactly before capture ingress.

Anchors: `src/worker-toolkit.ts#createWorkerToolkit`, `src/sdk-worker-entry.ts`, `test/worker-toolkit.test.mjs`

### Readonly structured roles submit through a tool, never final-prose JSON

The SDK validates tool schemas in-session; `execute` checks consistency (cycles, duplicates, recovery scope) and returns the payload in `details`, not final prose.
`cadence_route` bounds the whole input, then omits only the plan's top-level explanation from the route, preserving reading reasons; a blocked call requires a reason and cannot include tasks.
Capture sanitizes leaf strings before JSON encoding; the owner rejects a plan without integrated and per-assignment acceptance.

Anchors: `src/worker-toolkit.ts#createSubmissionTools`, `src/worker-toolkit.ts#createWorkerToolkit`, `test/worker-structure.test.mjs`, `test/worker-toolkit.test.mjs`

### Shell display output uses nonfatal UTF-8 replacement without bypassing bounds

`captureShell` decodes `bash`/`powershell` display output with streaming nonfatal `TextDecoder("utf-8")` so legacy encodings (e.g. GBK) and incomplete EOF bytes become `\uFFFD` rather than aborting commands or surfacing `ContractError("capacity")` / `event-projection-failed`.
Native exit codes, split-secret redaction, queue capacity and original settlement stay authoritative; strict UTF-8 remains for protocol streams.

Anchors: `src/worker-tools.ts#captureShell`, `test/worker-shell-encoding.test.mjs`, `test/worker-capture.test.ts`

### Readonly search tools stay offline and bind relative operations to the first root

`createResearchTools` preserves Pi's `read`/`grep`/`find`/`ls` schemas and `.gitignore` behavior, binds relative paths to the first investigation root via `executionDirectory`, refuses known nonregular read targets (sockets, devices, pipes), and requires `PI_OFFLINE=1` so missing `rg`/`fd` binaries error without automatic downloads or shell fallback.

Anchors: `src/research-tools.ts#createResearchTools`, `src/worker-workspace.ts#executionDirectory`, `test/research-tools.test.mjs`, `test/research-tools-schema.test.mjs`

### Fixed-revision quality cleanup streams Git under backpressure without arbitrary refs

`src/change-tools.ts` (`changes`) accepts only owner-supplied immutable base/candidate OIDs, literal checkout-relative paths and one-use nullable cursors (`CHANGE_LIMITS`).
It streams Git with replacements, external diff, textconv and pagers disabled, joins actual child closure on cancel/disposal, and never labels binary, invalid UTF-8 or unavailable objects as complete empty results.

Anchors: `src/change-tools.ts#CHANGE_LIMITS`, `src/git-environment.ts`, `test/change-tools.test.mjs`

## Admission snapshots and original-operation settlement

### Admitted workers freeze one inert Pi settings snapshot for their whole lifetime

Proposal/admission observes persisted Pi settings and project trust readonly via `SettingsManager.fromStorage` and projects them into an inert snapshot (`WORKER_POLICY` disables cache warming and provider-internal retries).
`unattendedRuntime` adapts workflow snapshots by raising the retry floor (when enabled) and merging `runtime.tools.readonly` (`grep`, `find`, `ls`) into `runtime.tools.edit` while preserving explicit Pi `defaultTools` restrictions and leaving ordinary conversations on Pi defaults.
Later edits to `.pi/settings.json` invalidate pending proposals but never reconfigure admitted work, and child `SettingsManager.inMemory` never writes back to disk.

Anchors: `src/service/worker-settings.ts`, `src/worker-model.ts#WORKER_POLICY`, `src/worker-model.ts#unattendedRuntime`, `test/worker-settings.test.ts`

### Standard file tools join actual async settlement on cancellation instead of early SDK abort

Installed SDK `read`, `find`, `ls`, `write` and `edit` tools can reject their abort observer before underlying I/O finishes, so the toolkit checks cancellation before admission, runs them without the early-reject signal, and reports cancellation only after actual settlement (explicitly allowing that an admitted write may have completed).
Pi's `grep`, shell and `changes` keep native child stop-and-join paths.

Anchors: `src/worker-toolkit.ts#createWorkerToolkit`, `test/research-tools-settlement.test.mjs`, `test/research-tools-process.test.mjs`
