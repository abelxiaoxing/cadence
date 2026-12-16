# Capture, history and redaction

## Ordinary Pi session sharing and capture handoff

### Pi owns session files; Cadence reads them incrementally without rewriting or migrating

`pi-sessions.ts` folds JSONL files in 64 KiB chunks with an 8 MiB body LRU and tolerates torn trailing lines without imposing a total file-size cap; pre-Pi `conversations-v1` records are refused rather than migrated.
Branch context size walks back at most `USAGE_WALK` (256) entries and becomes unknown after compaction.

Anchors: `src/service/pi-sessions.ts#USAGE_WALK`, `src/service/conversation-records.ts`, `test/pi-sessions.test.ts`

### Live capture handoff and tool association bind exact private call identity, never display names

`cadence-browser-command/1` links finalized Pi messages via `captureMessageId` and independent executions via `captureResultCallId` so live previews never duplicate or drop turns across marker/final ordering.
Display names apply current `readSecrets()` redaction before Unicode-safe 128-byte JSON clipping, while association keeps unredacted private IDs/names locally; unexecuted declarations stay neutral (`unavailable`/`canceled`/`pending`) rather than inheriting parent error state.

Anchors: `src/service/conversation-records.ts#readSecrets`, `src/worker-capture.ts`, `test/conversation-records.test.ts`, `test/runtime-timeline.test.ts`

## Workflow records, capture publication and redaction

### Workflow transcripts publish on tool-update snapshots and preserve unknown parent settlement

`TurnCapture` publishes on tool start/update/end, message end, model retry/activity and worker failure.
Page only settled prefixes; a checkpoint flush is not closure.
Submission and final text never come from clipped previews.
Only the latest request snapshot is projected; no raw provider events or repeated bytes are added.
A request ending is not tool execution or a completed turn.
At delivery settlement, changed paths come from the delivered base/commit pair, not the running edit history (which includes reverted repairs).
If a parent step settles without `tool-end`, the reader projects the still-running transcript as `unknown` without rewriting retained bytes or fabricating tool results.

Anchors: `src/service/turn-capture.ts#TurnCapture`, `src/service/workflow-result.ts#WORKFLOW_RESULT_BYTES`, `test/workflow-runtime.test.ts`

### Redaction runs across split chunks before persistence and reapplies on every read

Capture and result projections sanitize known credentials, owner tokens and terminal controls across chunk boundaries and escaped literals (including decode-before-sanitize on structured JSON replies) before writing and reapply current `readSecrets()` on every read without mutating retained history.
Live activity metadata is cloned and re-sanitized on every read even when no new capture event arrived.

Anchors: `src/worker-redaction.ts`, `src/service/conversation-records.ts#readSecrets`, `test/worker-capture.test.ts`

### Historical material never authorizes a new action

Display old agreements with their original fields and delivery target, not the current automation policy.
A stored review step or verdict is a historical result, not a tool submission to process again.
Keep its recorded rejection distinct from a zero native exit and a waived failure distinct from a passing check.
Do not migrate user files on read, synthesize a grant, or rewrite historical reports and ledgers.

Anchors: `src/service/contracts/workflow.ts#readStoredPlan`, `src/service/workflow-report.ts#SUBMISSION_TOOLS`, `test/workflow-evidence.test.ts`, `test/web/current-plan-entry.test.tsx`

### Count launches by step ID, including checks that predate the first finding

Follow `report.json`'s `stepIndex` through archived pages and the tail.
In historical review ledgers `findingSources` lists sources cited by the sanitized verdict; `sources` and `triggerSteps` explain dispatch.
For current runs correlate verification step IDs with owner-held baseline and candidate receipts, not model messages.
Count distinct started step IDs, not references to the same observation.
Not-run is not passed; missing history is unknown.
Measure elapsed time from admission to settlement.

Anchors: `src/service/workflows/verifier.ts#verifyCandidate`, `src/service/workflows/store.ts#writePrivateReport`, `test/workflow-step-pages.test.ts`

## Retained history readers and format-3 proofs

### Cooperative read quantums apply only to client reads, never owner authority decisions

Client-facing history reads enforce cooperative 100 ms / 8 MiB quantums (retrying up to twice on wall-clock host stalls with no progress) and use format-3 AES-256-GCM cursors that validate source/key incarnations without granting mutation authority.
Owner-internal authority reads (current views, admission, publication, receipts) stay byte-bounded without wall-clock expiry so slow hosts never fail owner decisions.

Anchors: `src/history/files.ts#HistoryReadBudget`, `src/history/files.ts#retryStalled`, `src/history/retained.ts`, `test/service-history-projection.test.ts`
