# Coordinator and Clients

## Dual-Surface Coordination

### Unified coordinator memory with static-first layout

Native `/cadence` and browser conversations share one working memory built by `buildCoordinatorContext` under the 32 KiB `COORDINATOR_CONTEXT_BYTES` budget: static instructions and the project-knowledge summary lead for prompt-cache stability, then dynamic active-workflow state, current-plan binding and recent investigation citations.
With a current plan or `proposal: false`, `cadence_status` stays lightweight and re-emits no stale proposal; `cadence_status({ proposal: true })` surfaces the active delivery proposal.

Anchors: `src/coordinator-context.ts#buildCoordinatorContext`, `src/coordinator-context.ts#COORDINATOR_CONTEXT_BYTES`

### Raw-terminal native consent vs browser approval binding

Native `/cadence` and `/cadence-history` keep raw-terminal guards; `commandTerminalInput` observes Pi's autocomplete provider so Enter completion updates the pending raw entry only in that synchronous dispatch (keeping timestamp, exact args, paste and one-use guards).
Browser auth is never action consent: `approveWorkflow` binds conversation, revision, proposal id, digest and an expiring grant; `decide` also checks caller and head.
Owner-held mode survives refresh; the bounded SDK coordinator cannot edit or self-approve and holds neither the checkout nor a landing turn while waiting for subagents.

Anchors: `src/cadence-mode.ts#registerCadenceMode`, `src/native-command-input.ts#commandTerminalInput`, `src/service/conversation-workflow.ts#BROWSER_COORDINATOR_INSTRUCTIONS`, `web/src/client/workflow-entry.ts#approveWorkflow`, `test/native-command-completion.test.mjs`

### Publication evidence is not approval evidence

Why: Independent plan and chat reads can skip a turn's entry or settlement.
The first GET after a reader or attachment gap is a baseline, while a local Send's exact handoff and accepted command can identify its turn without polling a live frame.
Presentation never grants or transfers approval from an older draft.

Anchors: `web/src/components/workspace/chat/plan-disclosure.ts#planDisplay`, `test/web/current-plan-entry.test.tsx`

## Activity and Agent Panel

### Background agent panel and Activity discovery

The native agent panel and browser Activity surfaces observe live and settled background work (`WORKFLOW_KINDS`) through service snapshots and `agent_settled` events rather than polling local files.
`ActivityDiscovery` aggregates workflow runs, research workers and recent recoveries across associated owners without starting dormant services during passive browsing.
Legacy task execution buttons remain retired; historical check and human-review evidence renders strictly readonly.

Anchors: `src/agent-panel-cadence.ts#WORKFLOW_KINDS`, `src/activity.ts#agent_settled`, `src/service/activity-discovery.ts#ActivityDiscovery`
