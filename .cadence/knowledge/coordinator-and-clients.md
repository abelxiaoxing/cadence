# Coordinator and Clients

## Dual-Surface Coordination

### Shared owner control state with optimistic revision checks

WebUI and Pi CLI share `conversation-workflows-v1/<sessionId>/state.json`.
Control writes require `expectedRevision` or `revision`; stale clients refresh rather than overwrite.
Only explicit `/cadence` can enable the observed revision, even if connection is deferred.
Reconnection is passive; unreadable control stays readonly.
Each Send advances only for its own acknowledged writes, including a single matching Research run link.
Both coordinators can use `read`/`grep`/`find`/`ls` subject to explicit `defaultTools` restrictions, delegating broad exploration to `cadence_research`.

Anchors: `src/service/conversation-workflow.ts#setMode`, `src/cadence-mode.ts#syncFromOwner`, `src/cadence-mode.ts#acknowledgeWrite`, `test/shared-conversation-control.test.ts`

### Slim coordinator protocol and per-send delivery idempotency

`cadence_deliver` exposes 6 core fields (`goal`, `spec`, `checks?`, `delivery?`, `installs?`, `limits?`) plus conditional `continueFrom?`, absorbs placeholders via `normalizeDeliverArguments`, auto-binds submitted `cadence_design` choices, and starts directly (`next:"discuss"` bars delivery).
`cadence_status({ runId? })` unifies CLI/WebUI (inlining continuation and Epic progress); `cadence_step({ runId, stepId, page?, transcript? })` reads 1-based pages; `cadence_knowledge({ investigation })` rechecks investigations while `buildCoordinatorContext` injects Git/dep state.
`deriveDeliveryRunId(sendId)` maps one Send to one `accepted.json`; branches isolate via `designOnBranch`.

Anchors: `src/coordinator-tools.ts#deliverParameters`, `src/coordinator-deliver-normalize.ts#normalizeDeliverArguments`, `src/coordinator-status.ts#stepToolInput`, `src/service/conversation-workflow.ts#designOnBranch`, `test/protocol-slim-regressions.test.ts`

### Conversational paused Epic amendment and single-click confirmation

`buildCoordinatorContext` injects the paused v2 Epic identity; `cadence_amend_epic` stages a draft only and excludes `cadence_deliver` on that Send.
Web and native require the complete changed values, command/install/limit impacts and seal warnings for the exact draft and base agreement before one explicit confirmation.
Replacing the draft invalidates previous controls even on the same Run; offline reads never grant approval.

Anchors: `src/coordinator-tools.ts#prepareAmendEpicArguments`, `web/src/components/workspace/workflow/AmendmentCard.tsx#AmendmentCard`, `src/native-workflow-history.ts#resolveAmendmentAction`, `test/web/epic-amendment.test.tsx`, `test/native-epic-amend.test.ts`

### A new Pi session is identified at the writer, not the first read

Pi applies `message_end` replacements to the original user object before appending it.
Witness its exclusive create and surviving entry; on an existing file verify the new entry after the pre-append EOF.
For every browser tool, match the worker's run, command and user to the marker on the bound file.
Without birth time the writer holds a pin across the owner's acknowledgement.
A temporary read gap cannot invalidate writer proof: research begun after the original returns can bind to the same delivery, but recovery never adopts research begun on a copy.

Anchors: `src/conversation-identity.ts#witnessFirstAppend`, `src/sdk-worker-entry.ts#writerDelivery`, `src/service/conversation-records.ts#deliveredMessage`, `src/cadence-mode.ts#boundSend`

### Native input and dialog guards

Native `/cadence` accepts multiline pasted goals directly and uses `AsyncLocalStorage` (`cadenceDispatch`) to distinguish Cadence's own command dispatches from foreign extensions.
High-impact terminal confirmation dialogs (cancel, model switch, owner recovery) keep a paste/settle `DialogGuard` so buffered newlines never confirm them accidentally.
Native `workflow-resume`/`workflow-rollback` confirm via `ui.confirm` and omit stale `run.epoch`, guarding targets by `breakerId`/`waveIndex` across restarts.
Pre-upgrade saved proposals decode strictly read-only as `archivedProposal` and never auto-execute.

Anchors: `src/cadence-mode.ts#DialogGuard`, `src/cadence-mode.ts#cadenceDispatch`, `src/native-workflow-history.ts#resolveBreakerAction`, `src/service/contracts/workbench.ts#archivedProposal`, `test/cadence-mode.test.ts`

## Design Submission

### Capture the answer revision before Send replaces the viewer

Only the local final-answer save receipt on the same view can trigger design Send, not a read.
WebUI saves answers via `cadence-design-edit` (anchored to `head`, keeping `submitted: false` if disconnected) and then submits via `cadence-send(intent:"design")`, which verifies revision, branch and answers before marking the batch submitted and admitting the turn.
Capture its revision before preparation retires that viewer; dispatch with this Send's returned ticket.
A blocked or definitely refused submission may be retried only by explicit action on the same still-current receipt.
Recheck the view and revision and issue a new command; unknown outcomes are observation-only.

Anchors: `web/src/components/workspace/chat/use-design-session.ts#editDesign`, `web/src/components/workspace/chat/use-design-auto-send.ts#retryDesign`, `web/src/app/use-send-handoff.ts#useSendHandoff`

### Design Send and recovered commands do not own the composer draft

Design Send takes no draft or images, even for identical text.
Put back appends only the refused design text.
A composer receipt clears only its captured `entry`; recovered commands own no entry, so their receipts unlock but never clear the draft.

Anchors: `web/src/components/workspace/chat/use-chat-session.ts#draftHidden`, `web/src/components/workspace/chat/use-chat-send.ts#send`, `web/src/components/workspace/chat/send-lifecycle.ts#saveDetachedRefusal`

## Activity and Agent Panel

### Background agent panel and Activity discovery

The native agent panel and browser Activity surfaces observe live and settled background work (`WORKFLOW_KINDS`) through service snapshots and `agent_settled` events rather than polling local files.
`ActivityDiscovery` aggregates workflow runs, research workers and recent recoveries across associated owners without starting dormant services during passive browsing.
Legacy task execution buttons remain retired; historical check and human-review evidence renders strictly readonly.

Anchors: `src/agent-panel-cadence.ts#WORKFLOW_KINDS`, `src/activity.ts#agent_settled`, `src/service/activity-discovery.ts#ActivityDiscovery`
