# Browser Streaming, Cache and Persistent Sidebar

## Live Push and Polling Backoff

### Ordinary workbench WS push stays decoupled from attachment grants

On ordinary attachments (`scope === null`), `WS_PATH` carries `watch`, `pong`, `workbench-dirty`, and bounded `conversation-live` tail-step snapshots.
`closeViewer` detaches the attachment only for task-scoped viewers or revoked auth; workbench-only drops clear `attachment.socket` only if identical and leave HTTP `transportStatus`, `actionsReady`, and Plan grants intact.
`WorkspaceObserver` exposes `streamConnected` and `sessionWatchActive` purely to back off polling to 30s (or 4s for history when `fs.watch` is inactive) and trigger quiet `nudge` refreshes on dirty topics.

Anchors: `src/service/http.ts#ServiceHttpServer`, `src/service/workbench-stream.ts#WorkbenchStreamHub`, `web/src/client/observer.ts#WorkspaceObserver`, `test/workbench-stream.test.ts`

### Live tail projection avoids disk rescans and preserves secondary redaction

`Conversations` refreshes `prepareLiveBase` only on structural frame boundaries, never per chunk, and pushes 40ms/80ms coalesced `projectLiveTail` frames via `projectChatStep`.
`OwnerModelContext.viewRedactionLiterals` caches literals by `lstatSync` file fingerprints of `authPath` and `modelsPath` while still merging live worker credentials.
Leaf or ordinal jumps and overflow fold cleanly to `workbench-dirty` for authoritative HTTP sync, and an on-demand non-persistent `fs.watch` on `sessionDir` propagates terminal writes while watchers are attached.

Anchors: `src/service/conversation-records.ts#ConversationRecords`, `src/service/pi-sessions.ts#projectChatStep`, `src/service/model-context.ts#OwnerModelContext`, `web/src/client/conversation-reader.ts#ConversationReader`

## Readonly Cache, Scroll and Persistent Sidebar

### ConversationViewCache accelerates display without granting authority

`ConversationViewCache` holds up to 8 recent conversations (4 MiB cap) of pure serializable turn data plus `scrollTop`, `stick`, and `HeightEntry` maps per mounted project `App`, clearing synchronously on `ObservationAccess` refusal.
Hydrated readers rebind their own `detail` and `image` closures and emit `cached: true` (`observation: null`).
Visual shells use `hasDisplaySnapshot` to skip reading skeletons, whereas Send, `projectSend`, `replyReading`, and selection authority strictly require `observed` (`!cached && summary !== undefined`).

Anchors: `web/src/client/conversation-cache.ts#ConversationViewCache`, `web/src/client/use-conversation.ts#useConversation`, `web/src/components/workspace/chat/use-chat-observation.ts#useChatReaders`, `test/web/conversation-cache.test.tsx`

### Unified persistent sidebar shell and quiet degradation

`AppSidebar` keeps one persistent `TaskSidebar` keyed by `projectId`, resetting `useConversationCommands` and workflow `stopping` on `commandScope` and clearing rows on `signInRequired`.
Genuine roster failures fold into one compact `.lp-degraded` disclosure without printing "Not read yet" in `lp-count`; `AgentDock` splits `loading`, `ready`, and `unavailable` and resets collapse on `scopeKey`.
In-flight rename/archive rows use an inline `.working-spin` (reserving `.session-note` for `unknown`), and hover actions overlay with `--row-mask-bg`.

Anchors: `web/src/app/AppSidebar.tsx#AppSidebar`, `web/src/components/workspace/TaskSidebar.tsx#TaskSidebar`, `web/src/components/workspace/AgentDock.tsx#AgentDock`, `web/src/components/workspace/ConversationRow.tsx#ConversationRow`

### Aligned echoes, hysteresis scroll, local Prism and drawer transitions

Send echoes render in an aligned `chat-turn-echo` / `msg-user msg-echo` shell while keeping empty echoes spinner-only.
Transcript scroll uses upward wheel/touch release with downward-only hysteresis and shrink guards.
`PrismStage` writes rim CSS variables directly onto its 3 glass hosts, `useLatency` lives in `AppStatusBar`, and drawers animate bidirectionally with `.panel-resizing` drag suppression inside `.layout { overflow-x: clip }`.

Anchors: `web/src/components/workspace/chat/ChatTranscript.tsx#ChatTranscript`, `web/src/components/workspace/chat/use-chat-scroll.ts#useChatScroll`, `web/src/optics/PrismStage.tsx#PrismStage`, `web/src/layout/AppShell.tsx#AppShell`
