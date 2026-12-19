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

### WorkbenchViewCache accelerates display without granting authority

`WorkbenchViewCache` lifts a 16-entry (8 MiB) LRU of pure turn data, scroll/height state, and `workspaceId`/sidebar hints into `Workbench`, scoped by `(epoch, projectId)` and cleared synchronously on epoch change or `ObservationAccess` refusal.
Hydrated readers rebind `detail`/`image` closures and emit `cached: true` (`observation: null`).
`App` renders cached chats readonly before `projectObserved` when `observedWorkspace` matches while `useChatReaders` stabilizes `reader`; visual shells use `hasDisplaySnapshot`, whereas Send, `projectSend`, `replyReading`, and selection authority strictly require `observed` (`!cached && summary !== undefined`).

Anchors: `web/src/client/conversation-cache.ts#WorkbenchViewCache`, `web/src/Workbench.tsx`, `web/src/components/workspace/chat/use-chat-observation.ts#useChatReaders`, `test/web/conversation-cache.test.tsx`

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

### Local fault boundaries and memo-stable shell slices

`SectionBoundary` isolates turn, preview, agent, inspector and legacy history faults with zero extra DOM wrapper while healthy, suppresses fallback when `hidden`, and reuses `.file-preview-layer` for preview escape recovery.
`MemoAppSidebar` and `MemoAppInspector` keep memo stability via frozen `EMPTY_RUNS`/`EMPTY_ACTIVE_RUNS`, narrow `panelPreview`, tab-gated `branchView`/`seed`, memoized `discovery`, and deduplicated `onAgents`/`onDiagnostics`.

Anchors: `web/src/layout/SectionBoundary.tsx#SectionBoundary`, `web/src/app/use-file-preview.ts#useFilePreview`, `test/web/section-boundary.test.tsx`, `test/web/memo-stability.test.tsx`

### Synchronous Send admission, ordered retire and pure plan fences

`useChatSend` separates synchronous `beginSend` admission (clearing `waitingSend` synchronously on resume and excluding design submits from `canPrepareOnly`) from `runSendPipeline`; branch switches retire synchronously in strict order (`sendState.retire()` before `wf.retire()` and `presence.retire()`).
`plan-grant-fence` derives deadline drift purely during render and latches on `useLayoutEffect`, checking both render-derived and committed drift across `invalidated()` and async `authorized()`.

Anchors: `web/src/components/workspace/chat/use-chat-send.ts#beginSend`, `web/src/components/workspace/chat/send-pipeline.ts#runSendPipeline`, `web/src/components/workspace/chat/plan-grant-fence.ts#nextDeadlineFence`, `test/web/send-pipeline-and-fence.test.tsx`

### Gateway dirty WS and workflow transcript coalescing

`GatewayStreamHub` serves `/workbench/v1/events` (`pong` + `gateway-dirty`), keeping zero timers with no viewers and calling `ActivityDiscoveryReader.refresh()` without clearing `kept`.
Gateway and owner WS clients probe bounded slow retries (`5s -> 15s -> 30s`) after a transient initial close, resting until visibility or refresh.
`WorkflowRunner` coalesces `workflow-transcript` dirty frames at 150ms for `RunScope`, `WorkflowAgentView` and `WorkflowCard` (30s backoff).

Anchors: `src/service/gateway-stream.ts#GatewayStreamHub`, `web/src/client/gateway-stream.ts#useGatewayStream`, `web/src/client/observer.ts#WorkspaceObserver`, `web/src/components/workspace/workflow/WorkflowCard.tsx`, `test/gateway-stream.test.ts`

### Streaming conversation search and BFS/fuzzy file lookup

`conversation-search` streams Pi JSONL via `fs/promises`, enforces `utf8Bytes(query) <= 200`, skips inline base64 images, redacts before matching, emits `ChatStep.id`-aligned `stepId`, and bounds concurrency (`LIMITS.searchReaders = 2`).
`searchUserFiles` uses BFS (`"substring"` for `FilesPanel`, Top-100 `"fuzzy"` for `@` and Command Palette).

Anchors: `src/service/conversation-search.ts#searchConversations`, `src/service/user-files.ts#searchUserFiles`, `web/src/components/workspace/CommandPalette.tsx#CommandPalette`, `web/src/rich/search-highlight.ts#applySearchHighlight`, `test/conversation-search.test.ts`

### Workspace reading: highlighting, ANSI, Brotli and Markdown export

`FilePreviewText` renders memoized 400-line chunks (`content-visibility: auto`) with 3-tier highlighting (`<= 400L/32KiB` sync SSR, `<= 4000L/128KiB` next-frame full highlight, larger opt-in).
`ToolStep`, `RetainedStepResult` and `FileChangeCard` progressively disclose >400-line outputs; `Markdown` drops unused `rehype-raw`/`rehype-sanitize`/`remark-breaks` and supports opt-in relative file links.
`prepareStaticAsset` pre-compresses `gzip` and Brotli (`quality = 5`) into a digest cache; `start.js` hydrates saved theme safely.

Anchors: `web/src/components/workspace/files/FilePreviewText.tsx`, `src/service/http.ts#prepareStaticAsset`, `web/src/start.js`, `test/web/assets.test.tsx`
