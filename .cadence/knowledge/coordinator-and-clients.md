# Coordinator and Clients

## Dual-Surface Coordination

### The research handoff belongs to the Send on the original file and branch

Kind: contract

Why: At submission and publication the browser checks file identity and tool-result ancestry.
A user-authored recommendation may return to the published branch; an automatic final-answer Send requires the latest leaf.
Pi bookmarks the design Send's reply and the departure leaf together, outside the JSONL so a stale append cannot mask a browser continuation.
Submission, delivery and plan publication must match the bound file.

Anchors: `src/conversation-identity.ts#sessionFileSource`, `src/service/conversation-records.ts#onPublicationBranch`, `src/service/conversation-records.ts#designPublication`, `src/service/conversations.ts#control.explicitRecommendation`, `src/cadence-mode.ts#designCheckpoint`

Source: `test/workbench-cadence-control.test.ts`, `test/cadence-mode.test.ts`.

### Only the first bound plan publication consumes the handoff

Kind: contract

Why: Queueing and canceled navigation leave the delivered message intact; a refused publication keeps its research available for retry.
An ordinary browser plan parks unused research in `retainedDesign`, separate from the actionable plan.
A recommendation resumes it only on its publication branch; elsewhere the admitted turn discusses the ordinary proposal.
Both surfaces use static-first prompts and 32 KiB of coordinator memory for display.
Neither retained runs nor status bind evidence; status stays compact unless asked for the proposal.

Anchors: `src/service/conversation-workflow.ts#const { investigations: _consumed, ...card }`, `src/service/conversations.ts#control.offPublicationBranch`, `src/cadence-mode.ts#clearDesignInvestigations(confirmed)`

Source: `test/workbench-cadence-control.test.ts`, `test/cadence-mode.test.ts`.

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

## Design Submission and Plan Disclosure

### Capture the answer revision before Send replaces the viewer

Kind: contract

Why: Only the local final-answer save receipt on the same view can trigger design Send, not a read.
Capture its revision before preparation retires that viewer; dispatch with this Send's returned ticket.
Unlike routine composer progress, the design card's wait for the plan stays visible.

Anchors: `web/src/components/workspace/chat/use-chat-workflow.ts#editDesign`, `web/src/components/workspace/chat/use-chat-send.ts#designRequest.current()`, `web/src/app/use-app-connection.ts#preparation("send")`

Source: this delivery, `test/web/conversation-entry-presentation.test.tsx`.

### Design Send and recovered commands do not own the composer draft

Kind: contract

Why: Design Send takes no draft or images, even for identical text.
Put back appends only the refused design text.
A composer receipt clears only its captured `entry`; recovered commands own no entry, so their receipts unlock but never clear the draft.

Anchors: `web/src/components/workspace/ChatWorkspace.tsx#draftHidden`, `web/src/components/workspace/chat/use-chat-send.ts#send`, `web/src/components/workspace/chat/send-lifecycle.ts#saveDetachedRefusal`

Source: `test/web/stale-banner.test.tsx`, stored command cases; `test/web/conversation-entry-presentation.test.tsx`, design-card Send cases.

### Certify the settled design turn, not a plan tool call

Kind: contract

Why: With or without research, staging requires the submitting branch to contain the card's verified publication.
Spending the research leaves that publication intact for later answer revisions.
At successful, unmixed settlement the owner matches the answer revision, command, original Pi file and current leaf.
A withdrawn or confirmed not-delivered input adds no Pi turn; a null user entry alone does not prove non-delivery.
The final plan-tool receipt must match the staged proposal ID and digest.
A failed replacement cannot fall back to an earlier plan.
Before hashing, the owner binds each outcome to its saved answers; ordinary rows omit `forQuestions` or pass `[]`, never IDs.

Anchors: `src/service/conversations.ts#finishDesign`, `src/service/conversation-workflow.ts#outcome.planReceipt`

Source: `test/conversation-input.test.ts`, `test/workbench-cadence-control.test.ts`.

### Showing the design result does not renew its approval binding

Kind: contract

Why: Only a certified result skips automatic plan disclosure; `retiredProposal` stays read-only.
Grant and consent recheck the original file, leaf and settled byte hash; inode and length do not prove content.
Without a durable file generation, only the owner holding the settled result's file pin can do so.
A stale binding cannot authorize a run.
Revalidation preserves the source proposal and plan bytes, not consent: a new target branch can change the digest, and the user must approve the new binding.

Anchors: `src/service/conversation-workflow.ts#approvalContext`, `web/src/components/workspace/chat/plan-disclosure.ts#designProposal`, `web/src/components/workspace/chat/use-chat-workflow.ts#inlineProposal`

Source: `test/conversation-input.test.ts#a ready design and its grant require the same settled file`, `test/web/current-plan-entry.test.tsx`.

### Publication evidence is not approval evidence

Kind: contract

Why: Independent plan and chat reads can miss a turn's entry or settlement.
For ordinary plans the first successful GET after a reader or attachment gap is a baseline, not evidence of a new publication.
A local Send's exact handoff and accepted command can identify its turn without a live frame.
Displaying a proposal neither grants approval nor transfers it from an older draft.

Anchors: `web/src/components/workspace/chat/plan-disclosure.ts#planDisplay`, `web/src/client/workflow-entry.ts#approveWorkflow`

Source: `test/web/current-plan-entry.test.tsx`, `test/web/conversation-entry-presentation.test.tsx`.

Source: re-verified this delivery, 2026-12

## Activity and Agent Panel

### Background agent panel and Activity discovery

The native agent panel and browser Activity surfaces observe live and settled background work (`WORKFLOW_KINDS`) through service snapshots and `agent_settled` events rather than polling local files.
`ActivityDiscovery` aggregates workflow runs, research workers and recent recoveries across associated owners without starting dormant services during passive browsing.
Legacy task execution buttons remain retired; historical check and human-review evidence renders strictly readonly.

Anchors: `src/agent-panel-cadence.ts#WORKFLOW_KINDS`, `src/activity.ts#agent_settled`, `src/service/activity-discovery.ts#ActivityDiscovery`
