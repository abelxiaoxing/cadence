# Capture, history and redaction

## Ordinary Pi session sharing and capture handoff

### Pi owns session files; Cadence reads them incrementally without rewriting or migrating

`pi-sessions.ts` folds JSONL files in 64 KiB chunks with an 8 MiB body LRU and tolerates torn trailing lines without imposing a total file-size cap; pre-Pi `conversations-v1` records are refused rather than migrated.
Branch context size walks back at most `USAGE_WALK` (256) entries and becomes unknown after compaction.

Anchors: `src/service/pi-sessions.ts#USAGE_WALK`, `src/service/conversation-records.ts`, `test/pi-sessions.test.ts`

### Automatic session naming writes standard `session_info` and projects sanitized activity titles

Unnamed TUI sessions (`registerSessionAutoTitle`) and WebUI conversation workers (`createConversationAutoTitle` in `src/sdk-worker-entry.ts`) automatically generate a concise plain title using the session's own model with thinking off (or lowest `thinkingLevelMap` level), deferring low-signal greetings, bare `/cadence` and short attachment prompts, rejecting secret-bearing candidates, committing outside `message_end` windows, and never overwriting user-set names.
Native activity files and owner projections carry an optional sanitized `title` without scanning other projects' history.

Anchors: `src/session-title.ts#createConversationAutoTitle`, `src/session-auto-title.ts#registerSessionAutoTitle`, `src/sdk-worker-entry.ts`, `src/service/activity-discovery.ts`, `test/session-title.test.ts`

### Live capture handoff and tool association bind exact private call identity, never display names

`cadence-browser-command/1` links finalized Pi messages via `captureMessageId` and independent executions via `captureResultCallId` so live previews never duplicate or drop turns across marker/final ordering.
Display names apply current `readSecrets()` redaction before Unicode-safe 128-byte JSON clipping, while association keeps unredacted private IDs/names locally; unexecuted declarations stay neutral (`unavailable`/`canceled`/`pending`) rather than inheriting parent error state.

Anchors: `src/service/conversation-records.ts#readSecrets`, `src/worker-capture.ts`, `test/conversation-records.test.ts`, `test/runtime-timeline.test.ts`

## Workflow records, capture publication and redaction

### Workflow transcripts publish on tool-update snapshots and preserve unknown parent settlement

`TurnCapture` publishes on tool start/update/end, message end, model retry/activity and failure; page only settled prefixes and never take submissions from clipped previews.
`ConversationRecords` keeps only recent ended request snapshots by command and Pi user entry in memory; no Pi or closure record writes for telemetry.
Scope writes enforce both `WORKFLOW_LIMITS.scope` and `scopeBytes` before mutating `state.json`, failing cleanly without quarantining or truncating verification scope.
Settlement records bounded `boundChangedFiles` (`changedFiles`, `changedFilesTotal`); `report.json`/`report.md` also fall back to bounded summaries when full lists exceed `RECORD_BYTES`.
If a parent step settles without `tool-end`, the reader projects `unknown` without rewriting bytes.

Anchors: `src/service/turn-capture.ts#TurnCapture`, `src/service/workflow-result.ts#WORKFLOW_RESULT_BYTES`, `test/workflow-runtime.test.ts`

### Redaction runs across split chunks before persistence and reapplies on every read

Capture and result projections sanitize credentials, owner tokens and controls across chunk boundaries and escaped literals before writing, and reapply `readSecrets()` on every read without mutating history.
Delivery admission enforces full heuristic `sanitizeData` -> `forbidden` on executable/bound fields, while prose fields use `heuristics: false` (rejecting known `secrets`, controls, URL creds and sensitive keys, allowing benign prose like `token: string`).
All public workflow outputs (`admit` ack, `activeRuns`, `view`, `history`, `agreement`) share `sanitizeText`-backed projection (`diagnosticText` delegates to `sanitizeText`).

Anchors: `src/worker-redaction.ts`, `src/service/conversation-records.ts#readSecrets`, `test/worker-capture.test.ts`

### Pure readonly workflow cold-read and historical records

`WorkflowReader` serves `workflow`, `workflow-history`, `workflow-detail`, `workflow-transcript`, and `workflow-agreement` in hot (owner) and cold (stopped-owner `GatewayConversations`) paths without starting an owner, mutating disk, or hiding `unresponsive`.
`readAcceptedWorkflow` decodes historical `execute` and current `deliver` records read-only, projecting conversation attribution after early crashes; `WorkflowStore.recover` repairs missing `state.runs` links without re-inserting evicted runs.
Historical agreements, `archivedProposal`, and review verdicts stay strictly read-only.

Anchors: `src/service/workflows/reader.ts#WorkflowReader`, `src/service/workflows/reader.ts#readAcceptedWorkflow`, `src/service/gateway-conversations.ts#GatewayConversations`, `src/service/contracts/workflow.ts#readStoredPlan`, `test/workflow-reader.test.ts`

### Count launches by step ID, including checks that predate the first finding

Follow `report.json`'s `stepIndex` through archived pages and the tail.
In historical review ledgers `findingSources` lists sources cited by the sanitized verdict; `sources` and `triggerSteps` explain dispatch.
For current runs correlate verification step IDs with the acceptance digest and owner-held candidate receipts, not model messages.
Count distinct started step IDs, not references to the same observation.
Not-run is not passed; missing history is unknown.
Measure elapsed time from admission to settlement.

Anchors: `src/service/workflows/verifier.ts#verifyCandidate`, `src/service/workflows/store.ts#writePrivateReport`, `test/workflow-step-pages.test.ts`

### Marked generation is claimed before execution

Only Engineer hooks reserve a non-secret business key through owner IPC.
Exclusive creation of `generation/<digest>.json` per run precedes execution.
The original launch alone may replace unknown with observed success or failure.
A nested abort can skip `tool_result`; retire the ticket on an unexecuted error end, keeping unknown.
All states block replay.
Never treat a control reply as a report, memory checkpoint or proof of saving an asset.

Anchors: `src/worker-generation-claims.ts#GenerationClaims`, `src/service/workflows/engineer.ts#EngineerSession`, `test/generation-claims.test.mjs`

## Retained history readers and format-3 proofs

### Cooperative read quantums apply only to client reads, never owner authority decisions

Client-facing history reads enforce cooperative 100 ms / 8 MiB quantums (retrying up to twice on wall-clock host stalls with no progress) and use format-3 AES-256-GCM cursors that validate source/key incarnations without granting mutation authority.
Owner-internal authority reads (current views, admission, publication, receipts) stay byte-bounded without wall-clock expiry so slow hosts never fail owner decisions.

Anchors: `src/history/files.ts#HistoryReadBudget`, `src/history/files.ts#retryStalled`, `src/history/retained.ts`, `test/service-history-projection.test.ts`

### Startup settlement tolerates cross-version command metadata and archives damaged overlays

`ConversationRecords` reads only closure and `turnId` link metadata for settlement, listing and turn overlays so cross-version `accepted.json` model/command fields never block startup or session reads.
Genuine unconfirmed worker closures refuse before bind (`preflightConversationSettlement`); structurally damaged session indexes (`healConversationCommands`), stray `pending-*.json` temporaries under `conversation-commands-v1`/`conversations-v1`, and schema-invalid `history-v2` files (`healHistory`) are archived under `recovery-archive-v1` instead of register-quarantining in a loop.

Anchors: `src/service/conversation-records.ts#preflightConversationSettlement`, `src/service/conversation-records.ts#healConversationCommands`, `src/history/recovery.ts#healHistory`, `test/conversation-records.test.ts`, `test/service-host.test.ts`
