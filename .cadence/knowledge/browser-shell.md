# Browser Shell and Streaming

## Shell, Send and Streaming

### Directory selection, owner preparation and Send are separate operations

Switching directories does not send the draft.
`captureSend` freezes the command ID, conversation head and message before startup or model selection; continuing after a model choice must not capture them again.
`SEND_PREPARATION_MS` bounds waiting for the owner, not its lifetime: a lost preparation reply can leave startup unknown while the message is definitely unsent.
Only a current agreement can be approved or revalidated; a read-only snapshot never disables ordinary Send.

Anchors: `web/src/client/conversation-send.ts#captureSend`, `web/src/client/conversation-send.ts#waitForPreparation`, `web/src/components/workspace/chat/use-chat-workflow.ts#planApprovable`, `test/web/project-entry.test.tsx#a handed-off POST without a matching confirmation`

### Streaming renderId vs readId and semantic Markdown

Streaming ordinary conversations decouple stable rendering identity (`renderId`) from backend capture/Pi correlation (`readId`) so turns do not remount or jump when capture hands off to the settled Pi session JSONL.
`segmentStream` splits streaming Markdown with the real syntax parser so container blocks, code fences and reference links keep stable keys and exact source slices across streaming and settlement.
Scroll behavior follows explicit user intent rather than yanking readers back to the bottom.

Anchors: `web/src/rich/stream-markdown.ts#segmentStream`, `web/src/client/conversation-reader.ts`, `test/web/chat-timeline.test.tsx`

### Draft edits leave history alone

Folded pastes are display spans only: storage, approval and Send see the expanded text.

Reuse `turns` only for identical objects in order; a row version hints at height, not content.
Prepended rows register last: sample visibility and active question together in display order, but resolve jumps by current read ID.

Anchors: `web/src/components/workspace/chat/ChatTranscript.tsx#useTranscriptRows`, `web/src/transcript/use-lazy-window.ts#sweep`, `test/web/chat-interaction-work.test.tsx`

### Sending and displaying a send are separate lifetimes

A Send's own message stands in the transcript from its first frame with only a spinning reply slot; its text is tab-local, never stored, so a recovered Send never echoes.
Ordinary and Cadence Sends are equally quiet: the composer status row is only for what the user must do; routine progress and the receipt are visually hidden status text.
The echo yields in the frame the reader shows that command's own row; a Send that delivered nothing becomes the undelivered row; nothing is re-sent.
A branch switch can retire the right to follow a message without settling its request.

Anchors: `web/src/components/workspace/chat/send-lifecycle.ts#SendEcho`, `web/src/components/workspace/chat/send-lifecycle.ts#viewOwns`, `test/web/stale-banner.test.tsx`, `test/web/conversation-entry-presentation.test.tsx`

### An undelivered echo hides its draft until Put back

A refusal settling after unmount records only command id and code under the draft key, so the draft stays in session storage.
The echo and undelivered row hide the draft by identity (`SendOperation.entry`) until the receipt, not the echo, clears it.
Only a composer capture carries `entry`: the design card's `send(text, undefined, true)` override hides nothing, so its draft and images stay shown through the Send, and Put back there appends only the design text.
A hidden draft is inert: `shownDraft`/`shownImages` feed `useChatSend` (Send, steer, queue), Send control, mode button and image lock; the text leaves only via "Put back in the message box"; typing replaces it but keeps the row.

Anchors: `web/src/components/workspace/ChatWorkspace.tsx#draftHidden`, `web/src/components/workspace/chat/use-chat-send.ts#send`, `web/src/components/workspace/chat/send-lifecycle.ts#saveDetachedRefusal`

### Routine progress shows a ring; its word is visually hidden status text

Reply start, header badge, earlier-page and jump reads show an `aria-hidden` `working-spin` ring; the shell's frame before the transcript mounts and a slow transcript read show silhouettes only, the word just `.visually-hidden` in their `role="status"` element (the picker: `aria-label`/`title`); Send preparation and receipt are only a visually hidden announcement; the live workflow line shows phase · ring · age alone.
Nothing the user must act on or any server notice is hidden; assert with `words` (`seen`/`hidden`).

Anchors: `web/src/App.tsx#content`, `web/src/components/workspace/ChatTurnView.tsx#WorkingRow`, `web/src/components/workspace/WorkflowPanel.tsx#WorkflowLine`, `web/src/components/workspace/ChatWelcome.tsx#OrdinarySendFeedback`, `test/web/chat-timeline.test.tsx#words`

## Copy

### `zh.ts` is the typed copy contract: one owner per fact, one boundary sentence

`MessageKey` is `keyof typeof zh`, so a reworded or renamed key updates the English key, the Chinese value and every `t()` caller together; an orphan key fails `test/web/locale.test.tsx`.
Routine loading is a skeleton or ring whose word is only visually hidden; a control's state is a short `title`/`aria-label`; an inline status is one sentence; codes, IDs and snapshots sit in the existing `<details>` or tooltip.
Plan approval, restart/upgrade and an unknown Send keep one boundary sentence at the action point; a repeated fallback yields to its most specific surface, and plain labels (`Refresh`, `Thinking in progress`) replace internal words like "observe" on the normal path.

Anchors: `web/src/i18n/locale.tsx#MessageKey`, `web/src/i18n/zh.ts`, `test/web/locale.test.tsx`

### Activity, turn and read labels replaced the internal words on the normal path

The normal-path labels are `Status up to date` / `Status out of date` / `Unknown activity` (ActivityList, TaskSidebar, and the AppSidebar/ActivityList hint `Activity list may be incomplete; work not shown here may still be running.`), `Cadence turn` / `Cadence workflow` / `Terminal turn (read-only)`, and `Not read yet` (history rows, files breadcrumb).

Anchors: `web/src/components/workspace/ActivityList.tsx#ActivityRow`, `web/src/components/workspace/TaskSidebar.tsx`, `web/src/app/AppSidebar.tsx`, `web/src/components/workspace/ConversationRow.tsx`, `web/src/components/workspace/files/use-files-panel.ts`, `test/web/activity.test.tsx`

### Turn, transcript and toast labels state the visible fact in plain words

`Send outcome not yet confirmed:` (ChatTranscript), `Context fixed when the reply started:` (ChatTurnView, WorkflowPanel), `Media is not kept.` / `Other content is not kept.` (ChatTurnView), `Read the receipt again` in the cancel toasts beside the `Read receipt again` button (use-app-connection, ReceiptPanel), and `Copy full recorded content` on the transcript file-change card (FileChangeCard) are each the whole visible sentence; codes, IDs and guarantees stay in the existing `<details>` or tooltip.

Anchors: `web/src/components/workspace/chat/ChatTranscript.tsx`, `web/src/components/workspace/ChatTurnView.tsx`, `web/src/components/workspace/WorkflowPanel.tsx`, `web/src/app/use-app-connection.ts`, `web/src/components/actions/ReceiptPanel.tsx`, `web/src/components/workspace/FileChangeCard.tsx`

### Service-recorded notices change only in `zh.ts`; internal words stay in diagnostic details

The English text of service-recorded notices (for example the undelivered-row reasons in `src/service/conversation-records.ts`) is service-owned and is reworded only in its `zh.ts` values, so a key may still quote the service's words.
Internal words remain only inside diagnostic details: status-bar `<details>` codes such as `Workflow observation: {code}.`, the history, review and timeline readers, the workflow card's assignment and delivery rows (`own worktree`, `Task worktree`), and tool-call records.

Anchors: `src/service/conversation-records.ts`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/app/AppStatusBar.tsx`, `web/src/components/workspace/ChatSteps.tsx`, `web/src/components/workspace/WorkflowPanel.tsx`
