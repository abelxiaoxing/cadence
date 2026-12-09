# Resource Ceilings

## Agent Lifetime Policy

### No wall-clock Agent timeouts or repair-round quotas

Kind: contract

Why: Workers run to settlement, explicit Cancel/Stop, unrecoverable failure or owner shutdown; losing an observer is none of these.
In the browser research fixture, bind the delivered message's batch map separately from its delivery check and the bridge signal.
Assert that `join` receives the admitted ID before disconnect, stays pending until release, and that the tool returns the retained run without adding evidence to the detached Send.
Advancing fake time alone does not prove settlement.

Anchors: `src/worker-model.ts#WORKER_POLICY`, `src/service/conversation-workflow.ts#stillDelivered`, `test/agent-lifetime.test.mjs#bridge loss only detaches`

Source: this delivery, bridge-loss regression.

## Service and Workflow Bounds

### Workflow, coordinator and gateway ceilings

Kind: contract

Why: `WORKFLOW_LIMITS` bounds plan shape, context, history pages and roster replies, not the number of live runs.
A research run can bound its own parallel questions without limiting other conversations.
Coordinator memory has its own byte budget, and gateway preparation separately bounds concurrent cold starts on Send or revalidation.

Anchors: `src/service/contracts/workflow.ts#WORKFLOW_LIMITS`, `src/service/workflows/research.ts#this.maxParallel`, `src/coordinator-context.ts#COORDINATOR_CONTEXT_BYTES`, `src/service/gateway.ts#MAX_CONCURRENT_PREPARATIONS`

Source: owner research, coordinator context and gateway admission.

### Session walks, workflow results and storage floor

Shared Pi session scanning bounds file counts and byte walks via `USAGE_WALK`, and persisted workflow result projections enforce `WORKFLOW_RESULT_BYTES` so large command logs stay bounded in service storage and HTTP responses.
Before starting owners, preparing worktrees or packing artifacts, Cadence enforces the free-space floor and cookie/socket/buffer ceilings defined in `LIMITS`, failing explicitly rather than corrupting private state on a nearly full disk.

Anchors: `src/service/pi-sessions.ts#USAGE_WALK`, `src/service/workflow-result.ts#WORKFLOW_RESULT_BYTES`, `src/worker-public.ts#LIMITS`
