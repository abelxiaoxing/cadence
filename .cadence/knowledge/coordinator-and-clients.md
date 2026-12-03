# Coordinator and Clients

## Dual-Surface Coordination

### Unified coordinator memory with static-first layout

Native `/cadence` and browser conversations share one unified working memory built by `buildCoordinatorContext` under the 32 KiB `COORDINATOR_CONTEXT_BYTES` budget: static instructions and the project-knowledge summary come first for prompt-cache stability, followed by dynamic active-workflow state, current-plan binding and recent investigation citations.
When a plan is already current or `proposal: false` is passed, `cadence_status` stays lightweight without re-emitting stale proposals; `cadence_status({ proposal: true })` surfaces the active delivery proposal cleanly.

Anchors: `src/coordinator-context.ts#buildCoordinatorContext`, `src/coordinator-context.ts#COORDINATOR_CONTEXT_BYTES`

### Raw-terminal native consent vs browser approval binding

Native `/cadence` and `/cadence-history` retain raw-terminal guards; `commandTerminalInput` observes Pi's autocomplete provider so Enter completion updates the pending raw entry only in that same synchronous dispatch (preserving timestamp, exact args, paste and one-use guards).
Browser auth is never action consent (`ApprovalScope` binds exact plan, conversation and attachment).
Owner-held mode survives refresh; the bounded SDK coordinator cannot edit or self-approve and holds neither the checkout nor a landing turn while waiting for subagents.

Anchors: `src/cadence-mode.ts#registerCadenceMode`, `src/native-command-input.ts#commandTerminalInput`, `src/service/conversation-workflow.ts#BROWSER_COORDINATOR_INSTRUCTIONS`, `web/src/components/workspace/WorkflowPanel.tsx#ApprovalScope`, `test/native-command-completion.test.mjs`

## Browser Shell and Streaming

### Folder-first directory switching and pinned Send

The browser presents one folder-first conversation shell with lower-right directory switching and inline first-use setup rather than a separate workbench home.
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

Why: A branch switch can retire the right to follow a message without settling its HTTP request.
An accepted command may unlock a draft before its message appears; only changes attributable to that ordinary message are quiet.
A definite refusal arriving after unmount belongs to the original draft key and pending ID, not to the visible conversation.

Anchors: `web/src/components/workspace/chat/send-lifecycle.ts#independentChange`, `test/web/stale-banner.test.tsx`

### SSR of the status bar's connection summary carries the measuring-latency chip

`useLatency`'s `useSyncExternalStore` server snapshot is `null`, so a `renderToStaticMarkup` render of the status bar's `WorkspaceConnection` in a stable phase (not connecting/updating, no diagnosis) shows the "Measuring latency" chip inside the `<summary>`; the first real sample replaces it only in the client. `WorkspaceConnection` shows the measuring label only when its caller passes `latencyPlaceholder` (AppStatusBar does; FolderSetup does not) and the phase is stable, so the folder-setup view never renders the chip. stale-banner's summary assertions stay `toContain`/`not.toMatch` on labels and never exact-match the summary, because the placeholder sits in the same markup.

Anchors: `web/src/client/latency.ts#useLatency`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/app/AppStatusBar.tsx#AppStatusBar`, `test/web/stale-banner.test.tsx`

## Activity and Agent Panel

### Background agent panel and Activity discovery

The native agent panel and browser Activity surfaces observe live and settled background work (`WORKFLOW_KINDS`) through service snapshots and `agent_settled` events rather than polling local files.
`ActivityDiscovery` aggregates workflow runs, research workers and recent recoveries across associated owners without starting dormant services during passive browsing.
Legacy task execution buttons remain retired; historical check and human-review evidence renders strictly readonly.

Anchors: `src/agent-panel-cadence.ts#WORKFLOW_KINDS`, `src/activity.ts#agent_settled`, `src/service/activity-discovery.ts#ActivityDiscovery`
