# Resource Ceilings

## Agent Lifetime Policy

### No wall-clock Agent timeouts or repair-round quotas

Workers run to settlement, explicit Cancel/Stop, unrecoverable failure or owner shutdown; losing an observer is none of these.
In the browser research fixture, bind the delivered message's batch map separately from its delivery check and the bridge signal.
Assert that `join` receives the admitted ID before disconnect, stays pending until release, and that the tool returns the retained run without adding evidence to the detached Send.
Advancing fake time alone does not prove settlement.

Anchors: `src/worker-model.ts#WORKER_POLICY`, `src/service/conversation-workflow.ts#stillDelivered`, `test/agent-lifetime.test.mjs#bridge loss only detaches`

## Service and Workflow Bounds

### Workflow, coordinator and gateway ceilings

`WORKFLOW_LIMITS` bounds plan shape (320 KiB `WorkflowPlan`, 192 KiB raw Markdown spec, 32 KiB global spec, up to 64 waves), context, history pages and roster replies, not live run count.
Large agreements paginate via `workflow-agreement` (192 KiB/page); `epic.json` holds lightweight wave summaries and 32 command receipts, while `waves/<hash>.json` holds wave details (`workflow-wave`).
Research bounds its own parallel questions; coordinator memory and gateway cold starts enforce separate ceilings.

Anchors: `src/service/contracts/workflow.ts#WORKFLOW_LIMITS`, `src/service/contracts/epic.ts#EPIC_MAX_WAVES`, `src/service/workflows/reader.ts#WorkflowReader`, `src/coordinator-context.ts#COORDINATOR_CONTEXT_BYTES`

### Workflow projections preserve the admitted assignment

Only in-memory workflow workers restore the missing assignment and latest owner feedback at a Pi compaction boundary, before image filters and context hooks.
Keep the system prompt stable; never turn checkpoint data into system authority.
The final stream projection reuses Pi estimates and only folds identical historical tool text under pressure, retaining the current batch, error status, IDs and changed versions.
Tool and error status partition the anchors: interleaved identical text cannot displace an earlier match.
Neither the Pi session nor its summarization history is rewritten.

Anchors: `src/worker-context.ts#WorkerContext`, `src/worker-model.ts#startActivity`, `src/sdk-worker-entry.ts#suppliedPrompt`, `test/worker-context.test.ts`, `test/worker-model.test.mjs`

### Long conversation inputs are not control documents

One Unicode-scalar budget covers Send, Cadence, steer and queue.
A large encoded body uses ordered surrogate-safe parts bound to the caller, command, context and digest; staging is not admission.
The owner redacts before storing the private body beside its acceptance record.
Initial prompts use the verified private pipe alongside images, live inputs use private IPC and undelivered text uses verified read parts.
Neither assignment budgets nor synthetic design-card previews track the user-input ceiling.

Anchors: `src/worker-public.ts#messageText`, `src/service/conversation-text.ts#ConversationText`, `src/service/conversations.ts#recordAcceptance`, `src/worker-inputs.ts#verifiedMessage`, `test/conversation-input.test.ts`, `test/web/conversation-send.test.tsx`

### Session walks, workflow results and storage floor

Shared Pi session scanning bounds file counts and byte walks via `USAGE_WALK`, and persisted workflow result projections enforce `WORKFLOW_RESULT_BYTES` so large command logs stay bounded in service storage and HTTP responses.
Before starting owners, preparing worktrees or packing artifacts, Cadence enforces the free-space floor and cookie/socket/buffer ceilings defined in `LIMITS`, failing explicitly rather than corrupting private state on a nearly full disk.

Anchors: `src/service/pi-sessions.ts#USAGE_WALK`, `src/service/workflow-result.ts#WORKFLOW_RESULT_BYTES`, `src/worker-public.ts#LIMITS`
