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
The same editor stays mounted across welcome, floating and compact states.
Only the transcript tail clears the measured island (including decisions); its height does not shrink the scrollport.
Reading mode follows the existing away state, never a timer.
Preserve drafts, attachments, composition and Stop, and never resume following merely because the island resized.

Anchors: `web/src/rich/stream-markdown.ts#segmentStream`, `web/src/client/conversation-reader.ts`, `test/web/chat-timeline.test.tsx`

### Draft edits and streamed text leave history alone

Fold for display only; store, approve and send full text.
Count Unicode characters once per paste body, not per marker move.
Fixed height uses native overflow; only an auto-sized textarea above its minimum resets to measure shrinkage.
Keep ordered run IDs stable across body updates so workflow watches, agent reports, history and file rows react only to relevant changes.
Inline workflow cards (`WorkflowLine`) expand live runs and the latest settled delivery by default, merging subagent telemetry, `--deck-fill` context bars, inline peek and interactive step inspection into one timeline without a separate bottom deck.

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

Anchors: `web/src/components/workspace/chat/use-chat-session.ts#draftHidden`, `web/src/components/workspace/chat/use-chat-send.ts#send`, `web/src/components/workspace/chat/send-lifecycle.ts#saveDetachedRefusal`

### Folding is not submission

Keep the hidden editor mounted.
Tab storage tracks only the folded question ID per chat/batch until submission.
A submitted batch appears only in its transcript slot until explicit Review opens the editor above the composer.
Closing review restores focus to the history entry without scrolling; unfinished choices and open or folded reviews keep the composer out of compact mode.

Anchors: `web/src/components/workspace/DesignCard.tsx#foldedAt`

### Routine progress shows a ring; its word is visually hidden status text

Use `aria-hidden` `working-spin` (`.quiet-loading`) for reply start, header, history/file/model/image/step reads and picker connecting/preparing; silhouettes before mount and on slow transcript reads.
Keep routine progress, non-repeating phase, body-free thinking (`parts === 0`), Send prep and receipt `.visually-hidden` (picker: `aria-label`/`title`); live workflow shows `<CadencePulse>` beside `phase · age`.
Never hide actions, repeating warnings or notices; assert with `words` (`seen`/`hidden`).

Anchors: `web/src/App.tsx#content`, `web/src/components/workspace/ChatTurnView.tsx#WorkingRow`, `web/src/components/workspace/WorkflowPanel.tsx#WorkflowLine`, `web/src/components/workspace/ChatWelcome.tsx#OrdinarySendFeedback`, `test/web/chat-timeline.test.tsx#words`

## Copy

### `zh.ts` is the typed copy contract: concise surface text, diagnostics in details

`MessageKey` is `keyof typeof zh`, so reworded keys update English, Chinese and callers together; orphan keys fail `locale.test.tsx`.
Routine loading uses a skeleton or ring with `.visually-hidden` text; surface errors stay brief without wire codes (logged to `console.warn` and kept in status `<details>`).
`describeError` maps every public `ErrorCode` to translated text, leaving free-form text untouched.
Disabled descriptions do not replace the composer's progress live region.
The Chat/Cadence toggle stages the next Send's mode without mutating owner state; explicit `cadence-exit` settles silently.
Design cards show `Discuss` / `Implement directly` as a compact header tag.

Anchors: `web/src/i18n/locale.tsx#MessageKey`, `web/src/i18n/zh.ts`, `web/src/components/workspace/CadenceModeButton.tsx`, `web/src/components/workspace/DesignCard.tsx`, `test/web/locale.test.tsx`

### Service-recorded notices and diagnostic details

Service-recorded notices (`src/service/conversation-controls.ts`, `src/service/conversation-records.ts`, `src/service/workflows/types.ts`) stay concise and are translated in `zh.ts`.
Internal diagnostic codes and structural labels remain inside the status-bar `<details>` (`WorkspaceNotice.tsx`, `AppStatusBar.tsx`), the workflow card's assignment/delivery rows, and tool-call inspection views.

Anchors: `src/service/conversation-records.ts`, `src/service/conversation-controls.ts`, `src/service/workflows/types.ts`, `web/src/components/workspace/WorkspaceNotice.tsx#WorkspaceConnection`, `web/src/app/AppStatusBar.tsx`, `web/src/components/workspace/WorkflowPanel.tsx`
