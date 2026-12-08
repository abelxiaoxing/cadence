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

## Browser Shell and Streaming

### Folder-first directory switching and pinned Send

The browser presents one folder-first conversation shell with lower-right directory switching and inline first-use setup, not a separate workbench home.
Switching directories never sends a draft or alters admitted work; ordinary Send or explicit plan revalidation prepares and associates independent project owners behind one authenticated origin within `SEND_PREPARATION_MS`.
Each admitted run pins its conversation `cwd`, model preferences and `CURRENT_WORKFLOW_PLAN_VERSION` so later navigation detaches without cancelling active work.

Anchors: `web/src/components/workspace/chat/use-chat-workflow.ts#CURRENT_WORKFLOW_PLAN_VERSION`, `web/src/client/conversation-send.ts#SEND_PREPARATION_MS`

### Streaming renderId vs readId and semantic Markdown

Streaming ordinary conversations decouple stable rendering identity (`renderId`) from backend capture/Pi correlation (`readId`) so turns do not remount or jump when capture hands off to the settled Pi session JSONL.
`segmentStream` splits streaming Markdown with the real syntax parser so container blocks, code fences and reference links keep stable keys and exact source slices across streaming and settlement.
Scroll behavior follows explicit user intent rather than yanking readers back to the bottom.

Anchors: `web/src/rich/stream-markdown.ts#segmentStream`, `web/src/client/conversation-reader.ts`, `test/web/chat-timeline.test.tsx`

### Publication evidence is not approval evidence

Why: Independent plan and chat reads can skip a turn's entry or settlement.
The first GET after a reader or attachment gap is a baseline, while a local Send's exact handoff and accepted command can identify its turn without polling a live frame.
Presentation never grants or transfers approval from an older draft.

Anchors: `web/src/components/workspace/chat/plan-disclosure.ts#planDisplay`, `test/web/current-plan-entry.test.tsx`

### Sending and displaying a send are separate lifetimes

Kind: contract

Why: A Send's own message stands in the transcript from its first frame with only a spinning reply slot; its text is tab-local, never stored, so a recovered Send never echoes.
Ordinary and Cadence Sends are equally quiet: the composer status row is only for what the user must do; routine progress and the receipt are visually hidden status text.
The echo yields in the frame the reader shows that command's own row; a Send that delivered nothing becomes the undelivered row; nothing is re-sent.
A branch switch can retire the right to follow a message without settling its request.

Anchors: `web/src/components/workspace/chat/send-lifecycle.ts#SendEcho`, `web/src/components/workspace/chat/send-lifecycle.ts#viewOwns`, `test/web/stale-banner.test.tsx`, `test/web/conversation-entry-presentation.test.tsx`

### An undelivered echo hides its draft until Put back

Kind: contract

Why: A refusal settling after unmount records only command id and code under the draft key, so the draft stays in session storage.
The echo and undelivered row hide the draft by identity (`SendOperation.entry`) until the receipt, not the echo, clears it.
Only a composer capture carries `entry`: the design card's `send(text, undefined, true)` override hides nothing, so its draft and images stay shown through the Send, and Put back there appends only the design text.
A hidden draft is inert: `shownDraft`/`shownImages` feed `useChatSend` (Send, steer, queue), Send control, mode button and image lock; the text leaves only via "Put back"; typing replaces it but keeps the row.

Anchors: `web/src/components/workspace/ChatWorkspace.tsx#draftHidden`, `web/src/components/workspace/chat/use-chat-send.ts#send`, `web/src/components/workspace/chat/send-lifecycle.ts#saveDetachedRefusal`

Source: this delivery, 2026-12

### Routine progress shows a ring; its word is visually hidden status text

Kind: contract

Why: Reply start, header badge, earlier-page and jump reads show an `aria-hidden` `working-spin` ring; the shell's frame before the transcript mounts and a slow transcript read show silhouettes only, the word just `.visually-hidden` in their `role="status"` element (the picker: `aria-label`/`title`); Send preparation and receipt are only a visually hidden announcement; the live workflow line shows phase · ring · age alone.
Nothing the user must act on or any server notice is hidden; assert with `words` (`seen`/`hidden`).

Anchors: `web/src/App.tsx#content`, `web/src/components/workspace/ChatTurnView.tsx#WorkingRow`, `web/src/components/workspace/WorkflowPanel.tsx#WorkflowLine`, `web/src/components/workspace/ChatWelcome.tsx#OrdinarySendFeedback`, `test/web/chat-timeline.test.tsx#words`

Source: this delivery, 2026-12

### SSR of the status bar's connection summary carries the measuring-latency chip

`useLatency`'s `useSyncExternalStore` server snapshot is `null`, so `renderToStaticMarkup` of the status bar's `WorkspaceConnection` in a stable phase (not connecting/updating, no diagnosis) shows the "Measuring latency" chip inside the `<summary>`; only a real client sample replaces it. `WorkspaceConnection` shows it only when its caller passes `latencyPlaceholder` (AppStatusBar does; FolderSetup does not) and the phase is stable, so folder setup never renders the chip. stale-banner's summary assertions stay `toContain`/`not.toMatch` on labels, never exact-matching the summary, because the placeholder shares that markup.

Anchors: `web/src/client/latency.ts#useLatency`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/app/AppStatusBar.tsx#AppStatusBar`, `test/web/stale-banner.test.tsx`

## Activity and Agent Panel

### Background agent panel and Activity discovery

The native agent panel and browser Activity surfaces observe live and settled background work (`WORKFLOW_KINDS`) through service snapshots and `agent_settled` events rather than polling local files.
`ActivityDiscovery` aggregates workflow runs, research workers and recent recoveries across associated owners without starting dormant services during passive browsing.
Legacy task execution buttons remain retired; historical check and human-review evidence renders strictly readonly.

Anchors: `src/agent-panel-cadence.ts#WORKFLOW_KINDS`, `src/activity.ts#agent_settled`, `src/service/activity-discovery.ts#ActivityDiscovery`
