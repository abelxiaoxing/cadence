# Browser Status Bar and History

## Status Bar and History

### A ready or positively stopped connection is a dot and its latency; only a diagnosed problem opens a disclosure

Quiet (no refusal, cause or read error) in phase chat, task, stopped or not-started is a `role="group"` `div.workspace-connection` named by `aria-label` ("Connection status: Connected / Execution stopped / Execution not started"), so a no-visible-text assertion strips `aria-label="…"` first; the dot is `ok` for chat/task and plain for a stop, the figure the sample or visually hidden `Measuring latency`.
Pending phases (`connecting`/`updating`) show a `busy` dot with visually hidden text; any cause or read error opens `<details>` with one "Refresh" button.

Anchors: `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/layout/StatusItem.tsx#ConnectionStatus`, `test/web/stale-banner.test.tsx#expectReady`, `test/web/statusbar.test.tsx#commitConnection`

### An idle footer renders nothing it need not: no stop statement, unreadable reply clock or valueless context/cache item

`AppStatusBar` keeps connection/latency, `ContextStatus` and `CacheStatus` (each returning `null` when empty), `ReplyStatus` while running and active runs; folder/Git/cost live in `ChatComposer`.
A timed single workflow replaces the numeric reply clock for display only; `replyClock` still drives conversation activity.
`ExecutionDeck` numbers subagents in recorded order, not by status, and mounts details above the bar only on request; only an explicit preview reads a child transcript.
A stop is explained only at its action points (history-row tooltip, "Preparing execution for this Send…", `historyPlaceholder`), keeping `Execution stopped` / `Execution not started` referenced.

Anchors: `web/src/app/AppStatusBar.tsx`, `web/src/layout/StatusItem.tsx#ReplyStatus`, `web/src/app/use-app-connection.ts#historyPlaceholder`, `test/web/statusbar.test.tsx`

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

### The sidebar's conversation history appends older pages as a chain behind the polling first page

`useConversationHistory` keeps each older page as `{ after, page }`, read behind the cursor the page before it ended with (the first page's `next` for the first of them).
The first page polls every 2 s (the archived list never polls), and a walk reads one page at a time: `loadMore` appends one page, and `refresh` re-reads them all from the first while an append still owed stays owed.
Rows dedupe by id at their newest position, `hasMore` is the last page's `next`, and a failed read keeps rows and sets `olderError` until `refresh` or reconnect/head recovery.

Anchors: `web/src/client/use-conversation-history.ts#useConversationHistory`, `test/web/conversation-history.test.tsx`

### A history page left behind by a moved first page is re-read in turn; a chain that ends early drops the pages after it

A page whose `after` no longer matches the cursor before it (`movedOn`) is re-read in turn by itself.
A Send lifts a session into the first page and leaves the first page's last session behind, between the head and the page appended behind the head's old end; only a re-read from the new end shows it.
A chain that ends early (`next` null) drops the pages after it.
Only the head cursor's `id` and `updatedAt` drive an older read, not the head object.
A changed boundary retires a pending append and repairs its prefix before continuing; an older-page failure blocks cursor repair until `refresh` or reconnect/head recovery.
Client, enabled or archive changes start a new list without the previous rows or error.

Anchors: `web/src/client/use-conversation-history.ts#movedOn`, `test/web/conversation-history.test.tsx`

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
