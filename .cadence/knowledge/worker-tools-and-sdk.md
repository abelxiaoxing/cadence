# Worker tools, settings and observation

## Tool composition and capability boundaries

### Register guarded definitions before Pi builds each tool loadout

`createWorkerToolkit` binds guards and stream accounting to tool definitions, never the transient agent state array.
`openWorkerSession` uses the official loader/runtime for editable Pi sessions, skipping Cadence's own no-op `src/index.ts` while keeping its skills.
Only editing and ordinary conversation load trusted extensions, Codemode, tool-search and MCP.
Across reports only protected paths and conflict scope change, never the session or tools.
`scopedFileOperations` checks roots/symlink ancestors before `lstat`, keeping `ENOENT` for Pi 1.11.
Shell and third-party code still require owner-side delta and identity checks.
Only an acknowledged final report can end an Engineer run without a separate prose answer.
Runtime disposal sends session shutdown before invalidation.

Anchors: `src/worker-session.ts#openWorkerSession`, `src/worker-toolkit.ts#createWorkerToolkit`, `src/sdk-worker-entry.ts`, `test/worker-toolkit.test.mjs`

### Bound tool pixels per request

Workers omit stale tool images before Pi clones context and budget again after hooks.
Native mode projects only while engaged.
Preserve transcript, IDs, user attachments and Pi blocking.

Anchors: `src/tool-image-budget.ts#projectToolImages`, `test/tool-image-budget.test.ts`

### Live service hosts pre-warm one stateless standby worker without weakening isolation

`WorkerStandbyPool` holds at most one credential-free, session-free `sdk-worker.mjs` waiting on stdin, tracked by `ProcessObserver`.
`runProcess` claims it only once spawned on exact script-stamp, `cwd` and canonical env match; adopted turns remain one-shot isolated children, and idle or stopping hosts close it cleanly.

Anchors: `src/subagent-process.ts#WorkerStandbyPool`, `src/service/host.ts#createServiceHost`, `src/sdk-worker-entry.ts`, `test/worker-standby.test.ts`

### A readonly planner submits only a DAG or blocker

Pi checks the schema; the owner checks the DAG and derives scope from `writes`.
Project gates are automatic; task probes are extra.
Carry current milestones, bounded prior landing paths and only the latest same-wave refusal, never transcripts.
`submission-end` must identify the current successful call for its purpose and follow a terminal owner acknowledgement, never a refusal or next assignment.
Validate the complete submission before discarding optional commentary: only a blocker needs a reason; a completion report may list changed executable test files for owner validation.
A report cannot waive owner verification.

Anchors: `src/worker-toolkit.ts#createRouteTool`, `src/service/workflow-controller.ts#decodeRoutePlan`, `src/service/workflow-report.ts#decodeAssignmentReport`, `test/worker-structure.test.mjs`, `test/worker-toolkit.test.mjs`

### Shell display output uses nonfatal UTF-8 replacement without bypassing bounds

`captureShell` decodes `bash`/`powershell` display output with streaming nonfatal `TextDecoder("utf-8")` so legacy encodings (e.g. GBK) and incomplete EOF bytes become `\uFFFD` rather than aborting commands or surfacing `ContractError("capacity")` / `event-projection-failed`.
Native exit codes, split-secret redaction, queue capacity and original settlement stay authoritative; strict UTF-8 remains for protocol streams.

Anchors: `src/worker-tools.ts#captureShell`, `test/worker-shell-encoding.test.mjs`, `test/worker-capture.test.ts`

### Readonly search tools stay offline and bind relative operations to the first root

`createResearchTools` preserves Pi's `read`/`grep`/`find`/`ls` schemas and `.gitignore` behavior, binds relative paths to the first investigation root via `executionDirectory`, refuses known nonregular read targets (sockets, devices, pipes), and requires `PI_OFFLINE=1` so missing `rg`/`fd` binaries error without automatic downloads or shell fallback.

Anchors: `src/research-tools.ts#createResearchTools`, `src/worker-workspace.ts#executionDirectory`, `test/research-tools.test.mjs`, `test/research-tools-schema.test.mjs`

## Admission snapshots and original-operation settlement

### Admitted workers freeze one inert Pi settings snapshot for their whole lifetime

Admission observes persisted Pi settings and project trust readonly via `SettingsManager.fromStorage` and projects them into an inert snapshot (`WORKER_POLICY` disables cache warming and provider-internal retries).
`unattendedRuntime` adapts workflow snapshots by raising the retry floor (when enabled) and merging `runtime.tools.readonly` (`grep`, `find`, `ls`) into `runtime.tools.edit` while preserving explicit Pi `defaultTools` restrictions and leaving ordinary conversations on Pi defaults.
Each admitted run pins its execution snapshot; the in-memory preferences of admitted work never write back to disk.
Resource discovery is separate: extensions and MCP are trusted host programs, not immutable copies.

Anchors: `src/service/worker-settings.ts`, `src/worker-model.ts#WORKER_POLICY`, `src/worker-model.ts#unattendedRuntime`, `test/worker-settings.test.ts`

### Observe a normal model request, not an Agent deadline

`turn_start` and Pi's session routing ID associate the next stream with a normal turn.
Only that request counts parsed provider events; only core `message_update` feeds public text and tool arguments into a bounded UTF-8 suffix window.
Thinking contributes phase and timing only.
Publish phase transitions immediately; retire the observer once at assistant end or the enclosing turn/run end, without inferring success.
Summary calls that just await `result()` do not own the window.
A first hit proves no fault: compare each subsequent byte with the same period until mismatch or block end.
Pi owns network defaults and response retries; HTTP status or a retry-end event cannot establish tool or task success.

Anchors: `src/sdk-worker-entry.ts`, `src/worker-model.ts#WorkerModelState`, `src/worker-generation.ts#GenerationWindow`, `test/worker-model.test.mjs`, `test/worker-transports.test.mjs`

### Only an in-memory Engineer can change generation strategy

With retries enabled, `GenerationWindow.sustained` may interrupt one ongoing repetitive tool draft, never text, tool execution or a summary.
Apply the policy only after consuming the entire delta; thresholds and the monotonic clock live beside the window.
The original stream must actually abort locally; a completed response, provider fault or parent cancellation wins.
Pi continues at most once via `agent_before_settle`, omitting only the exact failed message and adding a fixed runtime notice.
Exhaustion is an explicit generation stop, not provider blame or a fresh worker budget.

Anchors: `src/worker-recovery.ts#EngineerRecovery`, `src/worker-generation.ts#GenerationWindow`, `test/worker-recovery.test.ts`, `test/service-workflow.test.ts`

### Extensions follow the actual Pi lifecycle

Use the chosen agent directory and Pi project trust.
Bind extensions once so `session_start` and `session_shutdown` bracket the entire Engineer loop.
The `tool_result` hook covers dynamically registered tools as well as the initial definitions.
The SDK gives custom tool definitions priority over extension display overrides; nested execution events arrive via extension hooks, not agent subscribers.

Anchors: `src/worker-session.ts#openWorkerSession`, `src/worker-tools.ts#ToolIngress`, `test/worker-inputs.test.mjs`

### Standard file tools join actual async settlement on cancellation instead of early SDK abort

Installed SDK `read`, `find` and `ls` can reject their abort observer before underlying I/O finishes (unlike `write` and `edit`), so the toolkit checks cancellation before admission, runs them without the early-reject signal, and reports cancellation only after actual settlement (explicitly allowing that an admitted write may have completed).
Pi's `grep` and shell keep native child stop-and-join paths.

Anchors: `src/worker-toolkit.ts#createWorkerToolkit`, `test/research-tools-settlement.test.mjs`, `test/research-tools-process.test.mjs`
