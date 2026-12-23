# Browser Shell and Streaming

## Shell, Send and Streaming

### Directory selection, owner preparation and Send are separate operations

Directory switches never send drafts.
`captureSend` pins command ID, head and message once, before startup or model choice.
`SEND_PREPARATION_MS` bounds waiting, not owner lifetime: a lost preparation reply leaves startup unknown but the message unsent.
Snapshots never disable ordinary Send, and the transcript stays interactive.

Anchors: `web/src/client/conversation-send.ts#captureSend`, `web/src/client/conversation-send.ts#waitForPreparation`, `web/src/components/workspace/chat/use-chat-workflow.ts#useChatWorkflow`, `test/web/project-entry.test.tsx#a handed-off POST without a matching confirmation`

### Streaming renderId vs readId and semantic Markdown

Keep `renderId` stable across capture to Pi JSONL handoff; `readId` tracks the backend.
`segmentStream` parses Markdown to preserve keys and source slices for containers, fences and references through settlement.
Follow user scroll intent.

Anchors: `web/src/rich/stream-markdown.ts#segmentStream`, `web/src/client/conversation-reader.ts`, `test/web/chat-timeline.test.tsx`

### Draft edits and streamed text leave history alone

Fold for display only; store, approve and send full text.
Count Unicode characters once per paste body, not per marker move.
Fixed height uses native overflow; only an auto-sized textarea above its minimum resets to measure shrinkage.
Keep ordered run IDs stable across body updates so workflow watches, agent reports, history and file rows react only to relevant changes.

Anchors: `web/src/composer/pasted-text.ts#pasteBody`, `web/src/components/workspace/ChatComposer.tsx`, `web/src/client/conversation-reader.ts`, `test/web/chat-interaction-work.test.tsx`

### Transcript and rail identity

Reuse `turns` only for identical objects in order; a row version hints at height, not content.
Prepended rows register last: sample visibility and active question together in display order, but resolve jumps by current read ID.
Keep the dense rail mounted by question ID; move only current and busy markers in layout effects, independently of sampled bars.

Anchors: `web/src/components/workspace/chat/ChatTranscript.tsx#useTranscriptRows`, `web/src/transcript/use-lazy-window.ts#sweep`, `web/src/components/workspace/QuestionRail.tsx#QuestionList`, `test/web/chat-interaction-work.test.tsx`

### Sending and displaying a send are separate lifetimes

Show a tab-local echo with a spinning reply slot immediately; never persist or recover the echo.
For ordinary and Cadence Sends, reserve visible composer status for required actions.
Replace the echo in the same frame as its command's own row, or show an undelivered row without resending.
Branch switches can end following without settling the request.

Anchors: `web/src/components/workspace/chat/send-lifecycle.ts#SendEcho`, `web/src/components/workspace/chat/send-lifecycle.ts#viewOwns`, `test/web/stale-banner.test.tsx`, `test/web/conversation-entry-presentation.test.tsx`

### An undelivered echo hides its draft until Put back

After unmount, save only refusal code and command ID under the draft key; session storage keeps the draft.
Echo and undelivered rows hide a composer's `SendOperation.entry` by identity until the receipt clears it.
Design overrides have no entry, leave drafts and images visible and put back only the design text.
Use `shownDraft`/`shownImages` for Send, steer, queue, mode and image lock: only Put back restores hidden text; typing replaces it but keeps the row.

Anchors: `web/src/components/workspace/ChatWorkspace.tsx#draftHidden`, `web/src/components/workspace/chat/use-chat-send.ts#send`, `web/src/components/workspace/chat/send-lifecycle.ts#saveDetachedRefusal`

### Folding is not submission

Keep the hidden editor mounted.
Tab storage tracks only the folded question ID per chat/batch until submission.
Explicit Review expands.

Anchors: `web/src/components/workspace/DesignCard.tsx#foldedAt`

### Routine progress shows a ring; its word is visually hidden status text

Use `aria-hidden` `working-spin` (`.quiet-loading`) for reply start, header, history/file/model/image/step reads and picker connecting/preparing; silhouettes before mount and on slow transcript reads.
Keep routine progress, non-repeating phase, body-free thinking (`parts === 0`), Send prep and receipt `.visually-hidden` (picker: `aria-label`/`title`); live workflow shows phase · ring · age.
Never hide actions, repeating warnings or notices; assert with `words` (`seen`/`hidden`).

Anchors: `web/src/App.tsx#content`, `web/src/components/workspace/ChatTurnView.tsx#WorkingRow`, `web/src/components/workspace/WorkflowPanel.tsx#WorkflowLine`, `web/src/components/workspace/ChatWelcome.tsx#OrdinarySendFeedback`, `test/web/chat-timeline.test.tsx#words`

## Copy

### `zh.ts` is the typed copy contract: one owner per fact, one boundary sentence

`MessageKey` is `keyof typeof zh`, so a reworded or renamed key updates the English key, the Chinese value and every `t()` caller together; an orphan key fails `test/web/locale.test.tsx`.
Routine loading is a skeleton or ring whose word is only visually hidden; a control's state is a short `title`/`aria-label`; an inline status is one sentence; codes, IDs and snapshots sit in the existing `<details>` or tooltip.
Service restart/upgrade, role changes and an unknown Send keep one boundary sentence at the action point; a repeated fallback yields to its most specific surface, and plain labels (`Refresh`, `Thinking in progress`) replace internal words like "observe" on the normal path.

Anchors: `web/src/i18n/locale.tsx#MessageKey`, `web/src/i18n/zh.ts`, `test/web/locale.test.tsx`

### Activity, turn and read labels replaced the internal words on the normal path

Normal-path labels are `Status up to date` / `Status out of date` / `Unknown activity` (ActivityList, TaskSidebar, AppSidebar hint `Activity list may be incomplete; work not shown here may still be running.`) and `Cadence turn` / `Cadence workflow` / `Terminal turn (read-only)`; history omits stale-read filler and files breadcrumb falls back to `Files`.

Anchors: `web/src/components/workspace/ActivityList.tsx#ActivityRow`, `web/src/components/workspace/TaskSidebar.tsx`, `web/src/app/AppSidebar.tsx`, `web/src/components/workspace/ConversationRow.tsx`, `web/src/components/workspace/files/use-file-listing.ts`, `test/web/activity.test.tsx`

### Turn, transcript and toast labels state the visible fact in plain words

`Send outcome not yet confirmed:` (ChatTranscript), `Context fixed when the reply started:` (ChatTurnView, WorkflowPanel), `Media is not kept.` / `Other content is not kept.` (ChatTurnView), `Read the receipt again` in the cancel toasts beside the `Read receipt again` button (use-app-connection, ReceiptPanel), and `Copy full recorded content` on the transcript file-change card (FileChangeCard) are each the whole visible sentence; codes, IDs and guarantees stay in the existing `<details>` or tooltip.

Anchors: `web/src/components/workspace/chat/ChatTranscript.tsx`, `web/src/components/workspace/ChatTurnView.tsx`, `web/src/components/workspace/WorkflowPanel.tsx`, `web/src/app/use-app-connection.ts`, `web/src/components/actions/ReceiptPanel.tsx`, `web/src/components/workspace/FileChangeCard.tsx`

### Service-recorded notices change only in `zh.ts`; internal words stay in diagnostic details

The English text of service-recorded notices (for example the undelivered-row reasons in `src/service/conversation-records.ts`) is service-owned and is reworded only in its `zh.ts` values, so a key may still quote the service's words.
Internal words remain only inside diagnostic details: status-bar `<details>` codes such as `Workflow observation: {code}.`, the history, review and timeline readers, the workflow card's assignment and delivery rows (`own worktree`, `Task worktree`), and tool-call records.

Anchors: `src/service/conversation-records.ts`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/app/AppStatusBar.tsx`, `web/src/components/workspace/ChatSteps.tsx`, `web/src/components/workspace/WorkflowPanel.tsx`
