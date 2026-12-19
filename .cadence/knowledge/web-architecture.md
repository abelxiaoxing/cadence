# WebUI Architecture and Development Standards

## Module Boundaries and Decomposition

### Keep `App.tsx` a thin composition shell; place shell features under `web/src/app/`

`App.tsx` wires navigation, connection, rosters, shell slots and top-level dialogs, and must not accumulate feature state or document-level effects inline.
Extract orthogonal shell concerns into focused `web/src/app/` hooks or leaf components: keyboard shortcuts (`use-app-shortcuts.ts`), document title and background notifications (`AppNotifications.tsx`), command palette state (`use-app-palette.ts`), and cross-project cache/settlement sync (`use-app-cache-sync.ts`).
Keep each hook's return surface narrow so callers pass stable callbacks instead of broad mutable bags.

Anchors: `web/src/App.tsx#App`, `web/src/app/use-app-shortcuts.ts#useAppShortcuts`, `web/src/app/AppNotifications.tsx#AppNotificationAction`, `web/src/app/use-app-palette.ts#useAppPalette`, `web/src/app/use-app-cache-sync.ts#useAppCacheSync`

### Split complex workspace views along state, pure derivation and presentation seams

When a component or hook nears ~500-600 lines or mixes unrelated state lifetimes, split it under its domain folder (`chat/`, `composer/`, `files/`, `sidebar/`, `workflow/`, `actions/`) into pure helpers, hooks and sub-views.
Keep the entrypoint thin and re-export public symbols; for element-tree-probed views (`TaskSidebar`, `ModelPicker`), use pure render functions (`renderConversationSidebarRow`, `renderModelPickerList`) rather than wrapper components.
Avoid speculative wrappers or pass-through layers that own no boundary.

Anchors: `web/src/components/workspace/ChatWorkspace.tsx#ChatWorkspace`, `web/src/components/workspace/composer/use-composer-height.ts#useComposerHeight`, `web/src/components/workspace/sidebar/SidebarRows.tsx#renderConversationSidebarRow`, `web/src/components/actions/ModelPickerList.tsx#renderModelPickerList`

### Isolate pure derivations and keep business logic out of JSX

Move filtering, grouping, ordering, eligibility checks, height calculations and state projections into pure TypeScript modules without DOM or React dependencies whenever possible.
Pure modules allow fast unit tests without mounting React roots and keep JSX components focused on markup, accessibility semantics and event wiring.
Prefer colocated pure helpers (`app-capabilities.ts`, `derive-composer-state.ts`, `workspace-capabilities.ts`, `plan-approval-helpers.ts`, `plan-grant-fence.ts`, `model-picker-helpers.ts`) over inline IIFEs inside render bodies.

Anchors: `web/src/app/app-capabilities.ts#deriveAppShellCapabilities`, `web/src/components/workspace/chat/workspace-capabilities.ts#deriveWorkspaceModeAndSend`, `web/src/components/workspace/chat/plan-approval-helpers.ts#resolvePlanApprovalHintKey`, `web/src/components/workspace/chat/plan-grant-fence.ts#nextDeadlineFence`, `test/web/send-pipeline-and-fence.test.tsx`

## Render Isolation and Stability

### Keep local UI toggles inside leaf components to contain re-render blast radius

State that affects only one disclosure, popover, menu toggle or live clock must live in the smallest owning component rather than `App.tsx`, `ChatWorkspace.tsx` or `ChatTurnView.tsx`.
Examples include `AppNotificationAction` (notification opt-in toggle), `TurnRequestedFiles` (per-turn file list disclosure), `ModelPicker` (uncontrolled popover open/filter state) and `AppStatusBar` (latency clock).
Never hoist transient UI open/close state into a parent shell unless another sibling region genuinely observes it.

Anchors: `web/src/app/AppNotifications.tsx#AppNotificationAction`, `web/src/components/workspace/chat/TurnRequestedFiles.tsx#TurnRequestedFiles`, `web/src/components/actions/ModelPicker.tsx#ModelPicker`, `web/src/app/AppStatusBar.tsx#AppStatusBar`

### Preserve memo-slice identity across shell, sidebar and inspector boundaries

Components behind `memo` (`MemoAppSidebar`, `MemoAppInspector`, `ChatTurnView`, `FilePreviewText`) rely on referentially stable props to skip work during streaming and typing.
Use module-level frozen empty singletons (`EMPTY_RUNS`, `EMPTY_ACTIVE_RUNS`), narrow memoized view handles (`panelPreview`), ref-backed stable callbacks and tab-gated optional props (`branchView`, `seed`).
When adding a prop to a memoized slice, verify its identity does not churn on unrelated state transitions and cover new invariants in `memo-stability.test.tsx`.

Anchors: `web/src/app/use-app-connection.ts#EMPTY_ACTIVE_RUNS`, `web/src/app/use-legacy-task-connection.ts#EMPTY_RUNS`, `web/src/app/use-file-preview.ts#panelPreview`, `test/web/memo-stability.test.tsx`

## Safety, Styling and Maintenance Gates

### Keep fault boundaries, global layer tokens and stylesheet parity intact

Isolate independent UI regions (turns, file preview, workflow agents, inspector, legacy history) inside `SectionBoundary` so one render fault offers a scoped escape hatch without taking down the workspace.
Declare every global stacking index as a `--z-*` token in `optical-tokens.css` rather than ad-hoc high literals; keep intra-component stacking local (`-1`, `1..6`).
Validate stylesheet changes against both source checks (`theme.test.tsx`) and built bundle checks (`theme-shipped.test.tsx`) rather than trusting source CSS alone.

Anchors: `web/src/layout/SectionBoundary.tsx#SectionBoundary`, `web/src/optical-tokens.css#--z-file-preview`, `test/web/workspace-layout.test.tsx`, `test/web/theme-shipped.test.tsx`

### Enforce consent authority, typed copy and provenance hygiene on every WebUI change

Readonly caches, sidebar projections and search hits accelerate display only and must never grant Send, Stop, Approval or model changes; all state-changing actions stay bound to current authenticated context and explicit user controls.
Route all user-visible interface strings through `useT()` and `web/src/i18n/zh.ts`, removing obsolete keys together with their last caller so `locale.test.tsx` stays green.
After modifying tracked `web/src` files, refresh hashes with `node scripts/sync-provenance.mjs`, keep fixed build outputs audited in `src/service-assets.ts`, and verify with `bun run verify`.

Anchors: `web/src/i18n/zh.ts`, `test/web/locale.test.tsx`, `scripts/sync-provenance.mjs`, `src/service-assets.ts#assetMime`
