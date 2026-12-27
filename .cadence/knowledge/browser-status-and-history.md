# Browser Status Bar and History

## Status Bar and History

### A ready or positively stopped connection is a dot and its latency; only a diagnosed problem opens a disclosure

Quiet (no refusal, cause or read error) in phase chat, task, stopped or not-started is a `role="group"` `div.workspace-connection` named by `aria-label` ("Connection status: Connected / Execution stopped / Execution not started"), so a no-visible-text assertion strips `aria-label="…"` first; the dot is `ok` for chat/task and plain for a stop, the figure the sample or visually hidden `Measuring latency`.
Pending phases (`connecting`/`updating`) show a `busy` dot with visually hidden text; any cause or read error opens `<details>` with one "Refresh" button.

Anchors: `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/layout/StatusItem.tsx#ConnectionStatus`, `test/web/stale-banner.test.tsx#expectReady`, `test/web/statusbar.test.tsx#commitConnection`

### Topbar, responsive chrome and notifications

`AppStatusBar` shows connection, usage, replies and runs in the desktop topbar (cache share informational) or mobile sheet; history keeps disclosure, filter, count and archive on one row.
Desktop `ChatComposer` adds folder, Git and cost; `ConversationTitle` projects the visible header into the topbar (inert on preview).
Mobile uses shell folder picking without Git polling; timed single workflows replace the displayed reply clock, and explanations stop at history tooltips, Send prep and `historyPlaceholder`.
The first eligible Send may ask notification permission once; only hidden authenticated pages notify on design choices or busy-to-idle transitions.

Anchors: `web/src/app/AppStatusBar.tsx`, `web/src/layout/StatusItem.tsx#ReplyStatus`, `web/src/app/use-legacy-task-connection.ts#historyPlaceholder`, `test/web/statusbar.test.tsx`

### Inline workflow telemetry, Epic panels and subagent views

`WorkflowLine` expands live/`paused` (`workflowLive`) and latest runs with `--deck-fill`, peek and `RunTimeline`; `WorkflowRecord` shows diagnostics, subagents open `WorkflowAgentView`.
`EpicWavePanel` (`workflow-rollback`) and `CircuitBreakerPanel` (`workflow-resume`) omit `run.epoch` and gate on `canRecoverWorkflow` (decoupled from `canCancelWorkflow` epoch) for post-restart recovery.

Anchors: `web/src/components/workspace/workflow/WorkflowLine.tsx#WorkflowLine`, `web/src/components/workspace/workflow/EpicWavePanel.tsx#EpicWavePanel`, `web/src/components/workspace/workflow/CircuitBreakerPanel.tsx#CircuitBreakerPanel`, `web/src/app/use-app-rosters.ts#canRecoverWorkflow`, `test/web/workflow.test.tsx`

### An unauthenticated refusal returns to the password page once; a fresh return or forbidden one keeps the button

`signInAgain` (`rememberLoginReturn`) keeps the `/app` entry with its validated chat / branch hash or none, then `window.location.reload()` to the script-free password page; `restoreLoginReturn` (`main.tsx`) stamps `cadence:login-return-at` when it consumes that entry, so a return without a conversation is marked too. `WorkspaceConnection` returns once per refusal unless `loginReturnFresh` sees that stamp inside 60 s or the refusal is `forbidden`, which no key fixes; a refusal is never a disclosure: "Sign-in required", with "Sign in again" only when no return is due; unreadable storage disables the guard, never the return.

Anchors: `web/src/client/project-route.ts#restoreLoginReturn`, `web/src/client/project-route.ts#signInAgain`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `test/web/entry-recovery.test.tsx`

### Activity expiry uses the last successful read, not the last render

A change only to discovery or row `observedAt` refreshes the retained clocks without publishing to the workbench.
Failures age rows from those clocks; changes to identity, freshness, completeness or error still publish.
Access refusal clears retained activity and stops the subscription.
`ActivityList` docks below history as collapsible `.activity-dock` with `shortestUniqueFolderLabel` + title cards.

Anchors: `web/src/client/activity.ts#observeActivity`, `web/src/client/activity.ts#staleActivity`, `web/src/components/workspace/ActivityList.tsx#ActivityList`, `test/web/activity-publication.test.tsx`, `test/web/activity.test.tsx`

### A healthy repeat selection closes the drawer without retiring the reader

Compare the displayed conversation and its actual pin (null follows latest) with the history target and URL, not just the original entry leaf.
The report must still belong to the current project, access and navigation ticket.
Returning from activity or an agent, changing branches, recovering a failed read and explicit refresh are not duplicate selections.

Anchors: `web/src/app/use-app-navigation.ts#selectChat`, `web/src/components/workspace/chat/use-chat-observation.ts#useChatPresence`, `web/src/app/use-app-connection.ts#readSelected`, `test/web/stale-banner.test.tsx#repeat history selection`

### Conversation history follows a chain of cursors

`useConversationHistory` polls the first page every 2 s except in archives.
Each older `{ after, page }` starts at the previous `next`; the last `next` determines `hasMore`.
Read serially: `loadMore` appends one page; `refresh` rereads from the head without losing a pending append.
Deduplicate rows by id at their newest position.
Client, enabled or archive changes reset rows and errors.

When a Send shifts a page boundary, compare cursor `id` and `updatedAt`, not object identity.
Retire any pending append, reread mismatched pages in order (`movedOn`), then resume appending.
Drop pages after a null `next`.
An older read failure preserves rows and sets `olderError`, pausing repair until `refresh` or reconnect/head recovery.

Anchors: `web/src/client/use-conversation-history.ts#useConversationHistory`, `web/src/client/use-conversation-history.ts#movedOn`, `test/web/conversation-history.test.tsx`

### Expanding "Earlier" appends every unread history page; a cleared failure releases the asks again

`TaskSidebar` calls `loadMore` from an effect while "Earlier" is expanded by click or filter and pages remain, showing a `.quiet-loading` spinner with visually hidden "Loading older conversations…" while reading.
It lists `loadingMore` and `failed` (`error`): a failure pauses asks until "Refresh" or reconnect/head recovery clears it; pages then load in turn until `next` is empty.
"No matching conversations." shows when nothing matches after filtering.
Only `ArchivedList` keeps an "Older conversations" button and a post-failure "Refresh".

Anchors: `web/src/components/workspace/TaskSidebar.tsx#earlierExpanded`, `web/src/components/workspace/ConversationRow.tsx#ArchivedList`, `web/src/app/AppSidebar.tsx#chatHistoryControls`, `test/web/conversation-history.test.tsx`

### History filtering groups by calendar day in one pass

Compute local midnight boundaries once per filter pass, not per item or for the lifetime of the component.
Append in source order to fresh group arrays; copying the growing group per item makes a same-day history quadratic.

Anchors: `web/src/navigation/time-groups.ts#groupByTime`, `test/web/history-grouping-work.test.tsx`

### Panel previews are not saved preferences

During a desktop drag the shell previews the latest pointer position once per frame.
Release flushes the final position even before a pending frame; cancellation discards the preview.
Only a changed release, keyboard adjustment or reset commits width.
Viewport constraints never overwrite a saved wider layout.

Anchors: `web/src/layout/ResizeHandle.tsx#onPointerDown`, `web/src/layout/AppShell.tsx#previewLeft`, `web/src/layout/use-panel-layout.ts#preview`, `test/web/panel-drag-work.test.tsx`

### Latest workflows share one scoped reader

The selected reader changes with access and navigation, not every render.
Release its last subscriber; clear denied data.
Older pages add only steps.
Cached runs never grant Stop or model changes.

Anchors: `web/src/client/workflow-observation.ts#RunScope`, `web/src/app/use-app-connection.ts#runReader`, `web/src/components/workspace/WorkflowAgentView.tsx#AgentView`
