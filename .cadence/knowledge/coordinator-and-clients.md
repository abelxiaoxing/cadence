# Coordinator and Clients

## Dual-Surface Coordination

### Coordinator memory is for display; the Send owns the research handoff

Kind: contract

Why: Both surfaces use static-first prompts and 32 KiB memory.
Neither retained runs nor status bind evidence.
Queueing and canceled navigation leave the delivered message intact.
The browser checks file instance and tool-result ancestry at submission and publication.
Pi bookmarks the design Send's reply and the departure leaf together; submission, delivery and plan publication must match the bound file.
Keep bookmarks outside Pi's JSONL so a stale append cannot mask a browser continuation.
Refusal keeps the handoff; first bound publication consumes it.
Status stays compact unless asked for the proposal.

Anchors: `src/conversation-identity.ts#sessionFileSource`, `src/service/conversation-records.ts#onPublicationBranch`, `src/service/conversation-records.ts#designPublication`, `src/cadence-mode.ts#designCheckpoint`

Source: this delivery, browser and native design-submission tests.

### A new Pi session is identified at the writer, not the first read

Kind: pitfall

Why: Pi applies message_end replacements to the original user object before appending it.
Witness its exclusive create and surviving entry; on an existing file verify the new entry after the pre-append EOF.
For every browser tool, match the worker's run, command and user to the marker on the bound file.
Without birth time the writer holds a pin across the owner's acknowledgement.
A temporary read gap cannot invalidate writer proof: research begun after the original returns can bind to the same delivery, but recovery never adopts research begun on a copy.

Anchors: `src/conversation-identity.ts#witnessFirstAppend`, `src/sdk-worker-entry.ts#writerDelivery`, `src/service/conversation-records.ts#deliveredMessage`, `src/cadence-mode.ts#boundSend`

### Raw-terminal native consent vs browser approval binding

Kind: contract

Why: Native `/cadence` and `/cadence-history` recognize autocomplete only during Enter dispatch, retaining the timestamp, exact-args, paste and one-use guards.
Browser login is not consent: approval binds caller, head, conversation, revision, proposal ID, digest and an expiring grant.
Mode survives refresh; the coordinator cannot edit or self-approve and holds no checkout or landing turn while awaiting subagents.

Anchors: `src/native-command-input.ts#commandTerminalInput`, `src/service/conversation-workflow.ts#decide(`, `web/src/client/workflow-entry.ts#approveWorkflow`

Source: `test/native-command-completion.test.mjs`, `test/workbench-cadence-control.test.ts`.

### Publication evidence is not approval evidence

Kind: contract

Why: Independent plan and chat reads can skip a turn's entry or settlement.
The first GET after a reader or attachment gap is a baseline, while a local Send's exact handoff and accepted command can identify its turn without polling a live frame.
Presentation never grants or transfers approval from an older draft.

Anchors: `web/src/components/workspace/chat/plan-disclosure.ts#planDisplay`, `test/web/current-plan-entry.test.tsx`

Source: re-verified this delivery, 2026-12

## Activity and Agent Panel

### Background agent panel and Activity discovery

The native agent panel and browser Activity surfaces observe live and settled background work (`WORKFLOW_KINDS`) through service snapshots and `agent_settled` events rather than polling local files.
`ActivityDiscovery` aggregates workflow runs, research workers and recent recoveries across associated owners without starting dormant services during passive browsing.
Legacy task execution buttons remain retired; historical check and human-review evidence renders strictly readonly.

Anchors: `src/agent-panel-cadence.ts#WORKFLOW_KINDS`, `src/activity.ts#agent_settled`, `src/service/activity-discovery.ts#ActivityDiscovery`
