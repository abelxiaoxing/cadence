# Browser Status Bar and History

## Status Bar and History

### A ready status-bar connection is a dot and its latency; only a diagnosed problem opens a disclosure

Kind: contract

Why: `useLatency`'s server snapshot is `null`, so a ready item (phase chat or task, no cause or read error) shows the "Measuring latency" figure that `AppStatusBar` passes as `latencyPlaceholder` in the `role="group"` `div.workspace-connection`, named by `aria-label` ("Connection status: Connected") alone; every other phase is a `div` with text, and only a non-refused cause or read error opens `<details>`, whose one button is "Refresh" (`onRefresh`); stale-banner `connectionMarkup` accepts both forms and `expectReady` finds no `<summary>`, `<svg>`, `<button>`.

Anchors: `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/layout/StatusItem.tsx#ConnectionStatus`, `web/src/client/latency.ts#useLatency`, `test/web/stale-banner.test.tsx#expectReady`, `test/web/statusbar.test.tsx#commitConnection`

Source: this delivery, 2026-12

### An unauthenticated refusal returns to the password page once; a fresh return or forbidden one keeps the button

Kind: contract

Why: `signInAgain` (`rememberLoginReturn`) keeps the `/app` entry with its validated chat / branch hash or none, then `window.location.reload()` to the script-free password page; `restoreLoginReturn` (`main.tsx`) stamps `cadence:login-return-at` when it consumes that entry, so a return without a conversation is marked too. `WorkspaceConnection` returns once per refusal unless `loginReturnFresh` sees that stamp inside 60 s or the refusal is `forbidden`, which no key fixes; a refusal is never a disclosure: "Sign-in required", with "Sign in again" only when no return is due; unreadable storage disables the guard, never the return.

Anchors: `web/src/client/project-route.ts#restoreLoginReturn`, `web/src/client/project-route.ts#signInAgain`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `test/web/entry-recovery.test.tsx`

Source: this delivery, 2026-12

### The sidebar's conversation history appends older pages as a chain behind the polling first page

Kind: contract

Why: `useConversationHistory` keeps each older page as `{ after, page }`, read behind the cursor the page before it ended with (the first page's `next` for the first of them).
The first page polls every 2 s (the archived list never polls), and a walk reads one page at a time: `loadMore` appends one page, and `refresh` re-reads them all from the first while an append still owed stays owed.
Rows dedupe by id at their newest position, `hasMore` is the last page's `next`, and a failed read keeps the rows and sets `olderError` until the next `refresh`.

Anchors: `web/src/client/use-conversation-history.ts#useConversationHistory`, `test/web/conversation-history.test.tsx`

Source: this delivery, 2026-12

### A history page left behind by a moved first page is re-read in turn; a chain that ends early drops the pages after it

Kind: contract

Why: A page whose `after` no longer matches the cursor before it (`movedOn`) is re-read in turn by itself.
A Send lifts a session into the first page and leaves the first page's last session behind, between the head and the page appended behind the head's old end; only a re-read from the new end shows it.
A chain that ends early (`next` null) drops the pages after it.
The `!enabled` reset returns the previous arrays once empty, because a fresh `[]` for a state the effect lists re-runs it forever.

Anchors: `web/src/client/use-conversation-history.ts#movedOn`, `test/web/conversation-history.test.tsx`

Source: this delivery, 2026-12

### Expanding "Earlier" appends every unread history page; a cleared failure releases the asks again

Kind: contract

Why: `TaskSidebar` calls `loadMore` from an effect while "Earlier" is expanded by click or filter and pages remain, showing only "Loading older conversations…" while a page is read.
It also lists `loadingMore` (any walk, so it re-runs after a re-read) and `failed` (`error`): a failed read stops the asks until "Refresh" clears it; pages then load in turn until `next` is empty.
The notice "No listed conversation matches; pages not loaded are not searched." shows only when nothing matches and pages remain unread.
Only `ArchivedList` keeps an "Older conversations" button and a post-failure "Refresh".

Anchors: `web/src/components/workspace/TaskSidebar.tsx#earlierExpanded`, `web/src/components/workspace/ConversationRow.tsx#ArchivedList`, `web/src/app/AppSidebar.tsx#chatHistoryControls`, `test/web/conversation-history.test.tsx`

Source: this delivery, 2026-12
