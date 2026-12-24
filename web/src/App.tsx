/* Adapted from pi-web-ui App.tsx/LeftPanel/RightPanel three-pane composition,
 * responsive drawers and action-dialog families. MIT (c) 2026 xing-shuyin.
 * Cadence uses only its existing portable service client. No browser executor. */
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from "react";
import type {
  ExecutionPreparation,
  ProjectEntry,
} from "../../src/service/contracts/gateway.ts";
import type { ConversationLocation } from "../../src/service/contracts/models.ts";
import type { ChatSummary } from "../../src/service/contracts/workbench.ts";
import { AppInspectorTabs, MemoAppInspector } from "./app/AppInspector";
import {
  AppNotificationAction,
  useDocumentTitle,
} from "./app/AppNotifications";
import { MemoAppSidebar } from "./app/AppSidebar";
import { AppStatusBar } from "./app/AppStatusBar";
import {
  deriveAppShellCapabilities,
  preloadCommandPalette,
  preloadProjectPicker,
  preloadServiceDialog,
} from "./app/app-capabilities";
import {
  LazyAppHistoryContent as AppHistoryContent,
  LazyAppToolbar as AppToolbar,
  LazyCommandPalette as CommandPalette,
  LazyExportDialog as ExportDialog,
  LazyFilePreviewLayer as FilePreviewLayer,
  LazyGlobalSearchModal as GlobalSearchModal,
  LazyProjectPicker as ProjectPicker,
  LazySearchBar as SearchBar,
  LazyWorkflowAgentView as WorkflowAgentView,
} from "./app/lazy-views";
import { useAppCacheSync } from "./app/use-app-cache-sync";
import { useAppConnection } from "./app/use-app-connection";
import { useAppNavigation } from "./app/use-app-navigation";
import { useAppPalette } from "./app/use-app-palette";
import { useAppRosters } from "./app/use-app-rosters";
import { useAppShortcuts } from "./app/use-app-shortcuts";
import { useFilePreview } from "./app/use-file-preview";
import { useModelSettings } from "./app/use-model-settings";
import type { BrowserClient } from "./client/browser";
import type {
  ConversationViewCache,
  ProjectDisplaySnapshot,
} from "./client/conversation-cache";
import type { PreparationProgress } from "./client/conversation-send";
import type { FolderDraft } from "./client/folder-draft";
import type { GatewayStreamClient } from "./client/gateway-stream";
import type { PreviewModels } from "./client/model-preview";
import type { ObservationAccess } from "./client/observer";
import { lastSegment } from "./client/user-files";
import { ReceiptPanel } from "./components/actions/ReceiptPanel";
import type { ActivityListProps } from "./components/workspace/ActivityList";
import { ChatWorkspace } from "./components/workspace/ChatWorkspace";
import {
  ModelSettingsDialog,
  RoleEditor,
} from "./components/workspace/WorkflowRoleModels";
import { WorkingFolderButton } from "./components/workspace/WorkingFolderButton";
import { historyUrl } from "./history/history-url";
import { useT } from "./i18n/locale";
import { AppShell } from "./layout/AppShell";
import { SectionBoundary } from "./layout/SectionBoundary";

export function App({
  api: provided,
  onOpenProject,
  leaveGuardRef,
  entryObservation,
  projectAccess,
  gatewayStream,
  projectCache,
  projectSnapshot,
  onProjectWorkspace,
  onProjectChats,
  homeFolder,
  entryCsrf,
  projectEntries,
  notices,
  discovery: observedDiscovery,
  onOpenService,
  project,
  onChooseFolder,
  onPrepareExecution,
  directoryNamespaces,
  previewModels,
  initialDraft,
  onDraftApplied,
}: {
  api?: BrowserClient;
  projectAccess?: ObservationAccess;
  gatewayStream?: GatewayStreamClient;
  projectCache?: ConversationViewCache;
  projectSnapshot?: ProjectDisplaySnapshot;
  onProjectWorkspace?(projectId: string, workspaceId: string | null): void;
  onProjectChats?(projectId: string, entries: ChatSummary[]): void;
  entryObservation?: { pending: boolean; error?: string; refresh(): void };
  previewModels?: PreviewModels;
  initialDraft?: FolderDraft & { conversationId: string };
  onDraftApplied?(conversationId: string): void;
  project?: ProjectEntry;
  directoryNamespaces?: string[];
  onChooseFolder?(cwd?: string): void;
  onPrepareExecution?(
    purpose: ExecutionPreparation,
    signal: AbortSignal,
    location?: ConversationLocation,
    progress?: PreparationProgress,
  ): Promise<string>;
  onOpenProject?(path: string): Promise<void>;
  /** Registers App's preview-close guard so Workbench folder/activity switches
   * ask before discarding unsaved edits. */
  leaveGuardRef?: {
    current: ((options?: { closeIfClean?: boolean }) => boolean) | null;
  };
  homeFolder?: string;
  entryCsrf?: string;
  projectEntries?: { path: string; current: boolean }[];
  /** Result of an explicit workbench action. */
  notices?: ReactNode;
  discovery?: ActivityListProps;
  /** The workbench's service restart and upgrade; absent on a direct owner. */
  onOpenService?(): void;
}) {
  const { t } = useT();
  const nav = useAppNavigation(onChooseFolder);
  const conn = useAppConnection({
    provided,
    project,
    projectAccess,
    entryObservation,
    gatewayStream,
    onPrepareExecution,
    nav,
  });
  const rosters = useAppRosters({
    conn,
    nav,
    project,
    observedDiscovery,
    entryObservation,
    initialChatsHead: projectSnapshot?.chatsHead,
  });
  // One preview for the whole centre column, tied to the file panel's folder.
  const filesCwd = rosters.fileLocation?.cwd ?? rosters.workingFolder ?? "";
  const preview = useFilePreview({ baseCwd: filesCwd, csrf: entryCsrf });

  const { conversationCache, hasCachedChat, filesSyncSeq } = useAppCacheSync({
    project,
    projectCache,
    projectSnapshot,
    onProjectWorkspace,
    onProjectChats,
    access: conn.access,
    signInRequired: conn.signInRequired,
    projectObserved: conn.projectObserved,
    observedWorkspaceId: conn.execution.value?.workspaceId ?? null,
    conversationAvailable: conn.conversationAvailable,
    chatsLoading: rosters.chats.loading,
    liveChatEntries: rosters.chats.entries,
    chatId: nav.chatId,
    leaf: nav.activitySelection.leaf ?? null,
    isChatBusy: typeof rosters.activity?.replyClock === "number",
    activeWorkflowIds: rosters.activeWorkflowIds,
    filesCwd,
    filesTab: nav.filesTab,
    previewPath: preview.path,
    onCheckDiskChanged: preview.checkDiskChanged,
    onOpenFilePreview: preview.openFilePreview,
    onCloseDrawer: nav.closeDrawer,
  });

  const navRef = useRef(nav);
  navRef.current = nav;
  const connRef = useRef(conn);
  connRef.current = conn;
  const rostersRef = useRef(rosters);
  rostersRef.current = rosters;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const onDraftAppliedRef = useRef(onDraftApplied);
  onDraftAppliedRef.current = onDraftApplied;

  const closePreviewForNav = useCallback(
    (options?: { closeIfClean?: boolean }) => {
      const p = previewRef.current;
      if (!p.path) return true;
      if (
        p.requestClose({
          restoreFocus: false,
          closeIfClean: options?.closeIfClean,
        })
      )
        return true;
      // Close mobile drawers so the unsaved-changes confirmation bar is visible.
      navRef.current.closeDrawer();
      return false;
    },
    [],
  );

  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = closePreviewForNav;
    return () => {
      if (leaveGuardRef.current === closePreviewForNav)
        leaveGuardRef.current = null;
    };
  }, [leaveGuardRef, closePreviewForNav]);

  const selectChat = useCallback(
    (selected?: string) => {
      if (!closePreviewForNav()) return false;
      const n = navRef.current;
      const r = rostersRef.current;
      n.selectChat(selected, {
        workingFolder: r.workingFolder,
        initialCwd: r.initialCwd,
        activityEmpty: !!r.activity?.empty,
      });
      return true;
    },
    [closePreviewForNav],
  );
  const openFolderPicker = useCallback(() => {
    navRef.current.openFolderPicker(rostersRef.current.workingFolder);
  }, []);
  const openProjectGuarded = useCallback(
    async (path: string) => {
      if (!onOpenProject) return;
      const switching = path !== rostersRef.current.workingFolder;
      // Check dirty edits before the async request, without prematurely closing
      // a clean preview if opening the target project fails.
      if (switching && !closePreviewForNav({ closeIfClean: false })) {
        navRef.current.setProjectOpen(null);
        return;
      }
      await onOpenProject(path);
      if (switching) closePreviewForNav();
    },
    [onOpenProject, closePreviewForNav],
  );
  const onConversationsChanged = useCallback((id: string) => {
    // The lists and the open conversation's head say what is
    // recorded; nothing here is changed ahead of those reads.
    rostersRef.current.chats.refresh();
    const n = navRef.current;
    if (id === n.chatId) n.setSummaryChanges((count) => count + 1);
  }, []);
  const onSelectWorkflow = useCallback(
    (run: { id: string; goal: string }, conversationId: string | null) => {
      if (conversationId) {
        if (!selectChat(conversationId)) return;
      } else if (!closePreviewForNav()) {
        return;
      }
      const n = navRef.current;
      n.setAgent({ runId: run.id, stepId: null, label: run.goal });
      n.closeDrawer();
    },
    [selectChat, closePreviewForNav],
  );
  const onOpenChatAgent = useCallback(
    (next: { runId: string; stepId: string | null; label: string }) => {
      if (connRef.current.readSelected()) {
        if (!closePreviewForNav()) return;
        const n = navRef.current;
        n.setAgent(next);
        n.closeDrawer();
      }
    },
    [closePreviewForNav],
  );
  const onSelectTask = useCallback(
    (id: string, title?: string) => {
      if (!closePreviewForNav()) return;
      navRef.current.selectTask(id, title);
    },
    [closePreviewForNav],
  );
  const onSelectScope = useCallback(
    (
      value: Parameters<typeof nav.selectScope>[0],
      snapshot?: string,
      label?: string,
    ) => {
      if (!closePreviewForNav()) return;
      navRef.current.selectScope(value, snapshot, label);
    },
    [closePreviewForNav],
  );
  const onCancelRun = useCallback((runId: string) => {
    connRef.current.cancel(runId);
  }, []);
  const onChatDraftApplied = useCallback(() => {
    const chatId = navRef.current.chatId;
    if (chatId) onDraftAppliedRef.current?.(chatId);
  }, []);
  const onModelChanged = useCallback(() => {
    // Conversation model choices are scoped to ConversationContexts
    // and installed in-place via chooseModel's confirmed version;
    // never tear down the project/workspace observation on switch.
  }, []);
  const onChatChanged = useCallback(() => {
    rostersRef.current.chatActivity.refresh();
    rostersRef.current.chats.refresh();
  }, []);
  const onBackFromAgent = useCallback(() => {
    if (!closePreviewForNav()) return;
    navRef.current.backFromAgent();
  }, [closePreviewForNav]);
  const onDisconnect = useCallback(() => {
    if (!closePreviewForNav()) return;
    navRef.current.disconnect();
  }, [closePreviewForNav]);
  const onReferenceFile = useCallback(
    (path: string) => {
      const n = navRef.current;
      const r = rostersRef.current;
      // A reference sends the reader back to the composer: the preview
      // closes first, unless its unsaved edits still need a decision.
      if (!closePreviewForNav()) return;
      if (n.agent) n.setAgent(null);
      if (!n.chatId) selectChat(n.filesConversationId);
      const isAbs = path.startsWith("/") || /^[A-Za-z]:(?:[\\/]|$)/.test(path);
      // A reference opened from a legacy view may enter a conversation
      // in another subdirectory. Keep that reference's original base.
      const nextReference =
        !n.chatId && r.fileLocation && !isAbs
          ? `${r.fileLocation.cwd.replace(/[\\/]+$/, "")}${r.fileLocation.cwd.startsWith("/") ? "/" : "\\"}${path}`
          : path;
      n.setReference(nextReference);
      n.closeDrawer();
    },
    [selectChat, closePreviewForNav],
  );

  const caps = deriveAppShellCapabilities({
    hasProject: !!project,
    projectObserved: conn.projectObserved,
    hasCachedChat,
    chatId: nav.chatId,
    draftNamespace: conn.draftNamespace,
    signInRequired: conn.signInRequired,
    hasAgent: !!nav.agent,
    conversationAvailable: conn.conversationAvailable,
    hasActivity: !!rosters.activity,
    activityCenterEntry: rosters.activity?.centerEntry,
    activityTurns: rosters.activity?.turns,
    hasActiveRunsProjection: !!conn.workspace.activeRuns,
    projectError: conn.projectError,
    viewerError: conn.viewerError,
    wrongWorkspace: conn.wrongWorkspace,
    independent: conn.independent,
    executionStopped: conn.executionStopped,
    chatActivityKind: rosters.chatActivity.value?.kind,
    chatActivityError: rosters.chatActivity.error,
    chatActivityLoading: rosters.chatActivity.loading,
    hasBackgroundWorkflows: !!rosters.background,
    workflowActivityError: rosters.workflowActivity.error,
    workflowActivityLoading: rosters.workflowActivity.loading,
    actionsReady: conn.actionsReady,
    hasPrepareSend: !!conn.prepareSend,
    handoffs: !!conn.handoffs,
    hasWorkspace: !!conn.workspace.workspace,
    workspaceAttached: conn.workspace.attached,
    executionReadiness: conn.execution.readiness,
    executionStatus: conn.execution.value?.status,
  });

  const paletteState = useAppPalette({
    canSearchChat: caps.canSearchChat,
    canExportChat: caps.canExportChat,
    canChooseFolder: Boolean(conn.workspace.workspace || project),
    selectChat,
    openFolderPicker,
    onTogglePanel: (side) => navRef.current.panels.toggle(side),
    onRefresh: () => rostersRef.current.refreshConnection(),
    onCloseDrawer: () => navRef.current.closeDrawer(),
    onBeforeOpenChatSearch: closePreviewForNav,
  });

  useAppShortcuts({
    paletteOpen: paletteState.palette.open,
    canFocusComposer: () =>
      !previewRef.current.path &&
      !navRef.current.panels.overlay &&
      !navRef.current.searchOpen &&
      !navRef.current.exportOpen &&
      navRef.current.projectOpen === null,
    onTogglePalette: paletteState.togglePalette,
    onTogglePanel: (side) => navRef.current.panels.toggle(side),
    onNewChat: () => selectChat(),
    onFindInChat: caps.canSearchChat ? paletteState.openChatSearch : undefined,
  });

  const knownProjectEntries =
    projectEntries ??
    (rosters.projects.value?.kind === "projects"
      ? rosters.projects.value.entries
      : undefined);
  const knownProjectPaths = useMemo(
    () => knownProjectEntries?.map((entry) => entry.path) ?? [],
    [knownProjectEntries],
  );
  const activeConversationIds = useMemo(
    () =>
      rosters.historyRoster.chats
        ?.filter(
          (chat) => chat.status === "running" || chat.status === "starting",
        )
        .map((chat) => chat.id) ?? [],
    [rosters.historyRoster.chats],
  );

  const canOpenModelSettings =
    !conn.signInRequired &&
    (conn.actionsReady || Boolean(entryCsrf && previewModels));
  const modelSettings = useModelSettings({
    client: conn.api.client,
    actionsReady: conn.actionsReady,
    canUseWorkbench:
      !conn.signInRequired && Boolean(entryCsrf && previewModels),
    epoch:
      conn.workspace.workspace?.epoch ?? conn.execution.value?.epoch ?? null,
  });

  const projectLabel = project ? lastSegment(project.cwd) : "";
  const attention = rosters.activity?.attention;
  useDocumentTitle({
    signInRequired: conn.signInRequired,
    hasError: Boolean(conn.projectError || conn.viewerError),
    attention,
    mobileStatusDot: rosters.mobileStatusDot,
    mobileTitle: rosters.mobileTitle,
    chatId: nav.chatId,
    projectLabel,
  });

  if (nav.detached)
    return (
      <main className="entry">
        <span className="empty-logo" aria-hidden="true">
          C
        </span>
        <h1>{t("Detached")}</h1>
        <p>{t("Accepted work keeps running; nothing was cancelled.")}</p>
        {conn.receipts.map((value) => (
          <p key={value.commandId}>
            {t("Command to check after reconnecting:")}{" "}
            <code>{value.commandId}</code>
          </p>
        ))}
        <button
          type="button"
          className="primary"
          onClick={() => nav.setDetached(false)}
        >
          {t("Reconnect as a viewer")}
        </button>
      </main>
    );

  return (
    <>
      <AppShell
        panels={nav.panels}
        modalOpen={
          (paletteState.palette.open || modelSettings.open) &&
          !conn.signInRequired
        }
        roleSettings={
          canOpenModelSettings && (
            <RoleEditor
              client={conn.api.client}
              onOpenSettings={modelSettings.openSettings}
            />
          )
        }
        moreActions={
          <AppNotificationAction
            signInRequired={conn.signInRequired}
            attention={attention}
            busy={rosters.mobileStatusDot === "busy"}
            projectLabel={projectLabel}
          />
        }
        mobileTitle={nav.agent?.label ?? rosters.mobileTitle}
        mobileBack={nav.agent ? onBackFromAgent : undefined}
        mobileStatusDot={rosters.mobileStatusDot}
        onOpenService={onOpenService}
        onPreloadService={onOpenService ? preloadServiceDialog : undefined}
        onOpenPalette={
          !conn.signInRequired ? paletteState.openPalette : undefined
        }
        onNewChat={!conn.signInRequired ? () => selectChat() : undefined}
        onPreloadPalette={
          !conn.signInRequired ? preloadCommandPalette : undefined
        }
        onFindInChat={
          caps.canSearchChat ? paletteState.openChatSearch : undefined
        }
        onExportMarkdown={
          caps.canExportChat ? paletteState.exportChatMarkdown : undefined
        }
        onRefresh={rosters.refreshConnection}
        onDisconnect={onDisconnect}
        overlay={
          preview.path ? (
            <SectionBoundary
              area="preview"
              resetKey={preview.path}
              onEscape={preview.closePreview}
              escapeLabel={t("Close preview")}
            >
              <FilePreviewLayer
                path={preview.path}
                cwd={filesCwd}
                preview={preview}
                onReference={onReferenceFile}
              />
            </SectionBoundary>
          ) : undefined
        }
        inspectorLabel={
          nav.scope && nav.rightTab === "task"
            ? t("History details")
            : nav.branchesTab
              ? t("Tree")
              : t("Files")
        }
        toolbar={
          nav.scope && (
            <AppToolbar
              scope={nav.scope}
              taskId={nav.taskId}
              selectedSnapshot={nav.selectedSnapshot}
              tab={nav.tab}
              detail={nav.detail}
              seed={conn.seed}
              onSelectTab={(nextTab) => {
                if (!closePreviewForNav()) return;
                nav.setDetail(undefined);
                nav.setHit(undefined);
                nav.setTab(nextTab);
              }}
              onOpenExport={() => nav.setExportOpen(true)}
            />
          )
        }
        actions={
          nav.scope && (
            <SearchBar
              disabled={!conn.searchSeed}
              onOpen={() => nav.setSearchOpen(true)}
            />
          )
        }
        notices={
          <>
            {notices}
            {nav.error && (
              <p className="banner-notice" role="alert">
                {nav.error}
              </p>
            )}
          </>
        }
        navigation={
          <MemoAppSidebar
            client={conn.api.client}
            projectId={project?.id}
            showSidebar={rosters.showSidebar}
            discovery={rosters.discovery}
            activeRuns={conn.activeRuns}
            activeRunsProjection={conn.workspace.activeRuns}
            activeRunsLoading={caps.activeRunsLoading}
            attached={conn.attached}
            canceling={conn.canceling}
            onCancel={onCancelRun}
            executionStopped={conn.executionStopped}
            projectError={conn.projectError}
            viewerError={conn.viewerError}
            historyKey={conn.historyKey}
            independent={conn.independent}
            viewerHistoryWorkspace={conn.viewerHistoryWorkspace}
            retainedHistory={conn.retained.history}
            taskId={nav.taskId}
            scope={nav.scope}
            runs={conn.runs}
            taskObservation={conn.taskObservation}
            chats={rosters.chats}
            historyRosterChats={rosters.historyRoster.chats}
            chatActivityKnown={caps.chatActivityKnown}
            chatActivityLoading={caps.chatActivityLoading}
            chatId={nav.chatId}
            onSelectChat={selectChat}
            onSearchMessages={paletteState.openMessageSearch}
            actionCurrent={conn.ticket.current}
            historyActionsUnavailable={conn.historyActionsUnavailable}
            onConversationsChanged={onConversationsChanged}
            historyRosterWorkflows={rosters.historyRoster.workflows}
            workflowError={caps.workflowError}
            workflowLoading={caps.workflowLoading}
            agent={nav.agent}
            onSelectWorkflow={onSelectWorkflow}
            canCancelWorkflow={rosters.canCancelWorkflow}
            onCancelWorkflow={rosters.onCancelWorkflow}
            onSelectTask={onSelectTask}
            onSelectScope={onSelectScope}
            workspacePresent={!!conn.workspace.workspace}
            signInRequired={conn.signInRequired}
            chatAgents={rosters.chatAgents}
            workflowActivityError={rosters.workflowActivity.error}
            hasBackgroundWorkflows={!!rosters.background}
            workspaceError={conn.workspace.error}
            onOpenChatAgent={onOpenChatAgent}
          />
        }
        content={
          <>
            {nav.chatId && !caps.readyForChatMount && (
              // The shell's own read frame before the transcript mounts: only
              // the silhouettes are seen; the word is for readers of the page.
              <div className="chat-reading-shell" role="status">
                <div className="chat-reading-skeleton" aria-hidden="true">
                  <span className="chat-reading-bar user" />
                  <span className="chat-reading-bar reply long" />
                  <span className="chat-reading-bar reply short" />
                </div>
                <span className="visually-hidden">
                  {t("Reading this conversation…")}
                </span>
              </div>
            )}
            {!conn.signInRequired &&
              [nav.parentRun, nav.agent].map((agent) => {
                if (!agent) return null;
                const agentHidden = agent === nav.parentRun;
                const agentBackLabel = nav.parentRun
                  ? t("Back to workflow")
                  : nav.chatId
                    ? t("Back to conversation")
                    : nav.taskId
                      ? t("Back to task")
                      : t("Back");
                return (
                  <SectionBoundary
                    key={`${agent.runId}:${agent.stepId ?? ""}`}
                    area="agent"
                    hidden={agentHidden}
                    resetKey={`${agent.runId}:${agent.stepId ?? ""}`}
                    onEscape={nav.backFromAgent}
                    escapeLabel={agentBackLabel}
                  >
                    <WorkflowAgentView
                      client={conn.api.client}
                      reader={conn.runReader}
                      viewer={conn.ticket}
                      workbenchStream={conn.workspace.stream}
                      agent={agent}
                      hidden={agentHidden}
                      mobile={nav.panels.mobile}
                      canCancelWorkflow={rosters.canCancelWorkflow}
                      backLabel={agentBackLabel}
                      onBack={nav.backFromAgent}
                      onOpenAgent={nav.openChild}
                    />
                  </SectionBoundary>
                );
              })}
            {caps.readyForChatMount && nav.chatId && conn.draftNamespace && (
              <ChatWorkspace
                key={`${project?.id ?? conn.draftNamespace}:${nav.chatId}:${nav.activitySelection.leaf ?? ""}`}
                client={conn.api.client}
                id={nav.chatId}
                mobile={nav.panels.mobile}
                workingFolder={rosters.workingFolder}
                knownProjectPaths={knownProjectPaths}
                onOpenFolder={
                  conn.workspace.workspace || project
                    ? openFolderPicker
                    : undefined
                }
                freshNew={
                  !!nav.chatId &&
                  nav.freshChatId === nav.chatId &&
                  !nav.activitySelection.selected &&
                  !nav.activitySelection.leaf
                }
                focusRequest={nav.focusRequest}
                searchRequest={paletteState.chatSearchRequest}
                exportRequest={paletteState.chatExportRequest}
                pendingSearchJump={paletteState.pendingSearchJump}
                onSearchJumpConsumed={paletteState.onSearchJumpConsumed}
                activitySelected={nav.activitySelection.selected}
                initialLeaf={nav.activitySelection.leaf}
                initialCwd={rosters.initialCwd}
                onLocation={nav.setChatLocation}
                onActivity={nav.setReported}
                hidden={!!nav.agent}
                onOpenAgent={nav.setAgent}
                activeWorkflowIds={rosters.activeWorkflowIds}
                onAgents={rosters.onAgents}
                onBranches={nav.setBranchView}
                onOpenBranches={nav.openBranches}
                workspaceId={conn.draftNamespace}
                directoryNamespaces={directoryNamespaces}
                legacyWorkspaceId={
                  project
                    ? (conn.execution.value?.workspaceId ??
                      projectSnapshot?.workspaceId ??
                      undefined)
                    : undefined
                }
                prepareForSend={conn.prepareSend}
                actionsReady={caps.chatActionsReady}
                viewer={conn.ticket}
                access={conn.access}
                readSelected={conn.readSelected}
                runReader={conn.runReader}
                onDiagnostics={rosters.onDiagnostics}
                observe={nav.summaryChanges}
                available={conn.conversationAvailable}
                canInterrupt={conn.attached}
                canCancelWorkflow={rosters.canCancelWorkflow}
                enabled={caps.chatEnabled}
                modelAvailability={conn.modelAvailability}
                previewModels={conn.signInRequired ? undefined : previewModels}
                fallbackModel={rosters.fallbackModel}
                conversationCache={
                  conn.signInRequired ? undefined : conversationCache
                }
                workbenchStream={
                  conn.signInRequired ? undefined : conn.workspace.stream
                }
                initialDraft={
                  initialDraft?.conversationId === nav.chatId
                    ? initialDraft
                    : undefined
                }
                onDraftApplied={onChatDraftApplied}
                onModelChanged={onModelChanged}
                onChanged={onChatChanged}
                favoriteModels={
                  canOpenModelSettings
                    ? modelSettings.favoriteModels
                    : undefined
                }
                onOpenModelSettings={
                  canOpenModelSettings ? modelSettings.openSettings : undefined
                }
                reference={nav.reference}
                onReferenceUsed={nav.clearReference}
              />
            )}
            {!nav.chatId && !nav.agent && (
              <SectionBoundary
                area="history"
                resetKey={`${conn.historyKey}:${nav.scope?.id ?? ""}:${nav.tab}`}
              >
                <AppHistoryContent
                  historyClient={conn.historyClient}
                  historyKey={conn.historyKey}
                  chatId={nav.chatId}
                  agentOpen={!!nav.agent}
                  scope={nav.scope}
                  taskId={nav.taskId}
                  taskTitle={nav.taskTitle}
                  scopeTitle={nav.scopeTitle}
                  snapshotSeq={conn.snapshotSeq}
                  selectedSnapshot={nav.selectedSnapshot}
                  historyPlaceholder={conn.historyPlaceholder}
                  seed={conn.seed}
                  detail={nav.detail}
                  hit={nav.hit}
                  tab={nav.tab}
                  runs={conn.runs}
                  hasTaskObservation={!!conn.taskObservation}
                  onSelectTask={nav.selectTask}
                  onSelectScope={nav.selectScope}
                  onOpenSearch={() => nav.setSearchOpen(true)}
                />
              </SectionBoundary>
            )}
            {conn.workspace.workspace && conn.receipts.length > 0 && (
              <div className="receipt-dock">
                {conn.receipts.map((receipt) => (
                  <ReceiptPanel
                    key={receipt.commandId}
                    client={conn.api.client}
                    value={receipt}
                    onChange={conn.setReceipt}
                  />
                ))}
              </div>
            )}
          </>
        }
        inspectorTabs={
          <AppInspectorTabs
            chatId={nav.chatId}
            scope={nav.scope}
            rightTab={nav.rightTab}
            filesTab={nav.filesTab}
            branchesTab={nav.branchesTab}
            seed={conn.seed}
            onSelectTab={nav.setRightTab}
          />
        }
        inspector={
          <SectionBoundary
            area="inspector"
            resetKey={`${nav.rightTab}:${filesCwd}`}
          >
            <MemoAppInspector
              branchesTab={nav.branchesTab}
              filesTab={nav.filesTab}
              chatId={nav.chatId}
              branchView={nav.branchesTab ? nav.branchView : undefined}
              closeDrawer={nav.closeDrawer}
              fileLocation={rosters.fileLocation}
              workingFolder={rosters.workingFolder}
              homeFolder={homeFolder}
              entryCsrf={entryCsrf}
              observed={`${conn.execution.readiness}:${conn.execution.value?.epoch ?? ""}:${nav.filesTab ? filesSyncSeq : 0}`}
              preview={preview.panelPreview}
              onReferenceFile={onReferenceFile}
              seed={!nav.filesTab && !nav.branchesTab ? conn.seed : null}
              historyKey={conn.historyKey}
              taskId={nav.taskId}
              historyClient={conn.historyClient}
              historyPlaceholder={conn.historyPlaceholder}
            />
          </SectionBoundary>
        }
        status={
          <AppStatusBar
            chatKey={conn.chatKey}
            taskId={nav.taskId}
            chatId={nav.chatId}
            entryPending={entryObservation?.pending}
            entryError={conn.entryError}
            project={project}
            projectReadiness={conn.execution.readiness}
            projectObserved={conn.projectObserved}
            executionStopped={conn.executionStopped}
            independent={conn.independent}
            observationFresh={conn.observationFresh}
            connecting={conn.connecting}
            projectError={conn.projectError}
            viewerError={conn.viewerError}
            conversationAvailable={conn.conversationAvailable}
            historyActionsUnavailable={conn.historyActionsUnavailable}
            chatIssues={rosters.chatIssues}
            projectsError={rosters.projects.error}
            chatActivityError={rosters.chatActivity.error}
            workflowActivityError={rosters.workflowActivity.error}
            historyError={conn.historyError}
            retained={caps.retainedConnection}
            onRefresh={rosters.refreshConnection}
            activity={rosters.activity}
            draftNamespace={conn.draftNamespace}
            activeRuns={conn.activeRuns}
          />
        }
        folder={
          (conn.workspace.workspace || project) && (
            <WorkingFolderButton
              path={rosters.workingFolder}
              knownPaths={knownProjectPaths}
              onPreload={preloadProjectPicker}
              onClick={openFolderPicker}
            />
          )
        }
      />
      {nav.projectOpen !== null && conn.workspace.workspace && (
        <ProjectPicker
          onOpen={onOpenProject ? openProjectGuarded : undefined}
          projects={
            projectEntries ??
            (rosters.projects.value?.kind === "projects"
              ? rosters.projects.value.entries
              : [])
          }
          client={conn.api.client}
          current={rosters.workingFolder ?? conn.workspace.workspace.rootLabel}
          initial={nav.projectOpen || undefined}
          home={homeFolder}
          epoch={conn.workspace.workspace.epoch}
          onClose={() => nav.setProjectOpen(null)}
        />
      )}
      {nav.searchOpen && conn.searchSeed && (
        <GlobalSearchModal
          key={`${conn.historyKey}:${nav.scope?.id}`}
          client={conn.historyClient}
          seed={conn.searchSeed}
          onClose={() => nav.setSearchOpen(false)}
          onHit={(value) => {
            if (!closePreviewForNav()) return;
            nav.setHit(value);
            nav.setDetail(value.cursor);
            if (nav.taskId)
              history.replaceState(
                null,
                "",
                historyUrl(
                  nav.taskId,
                  value.cursor,
                  nav.scope
                    ? { scope: nav.scope, snapshotSeq: nav.selectedSnapshot }
                    : undefined,
                ),
              );
          }}
        />
      )}
      {modelSettings.open && canOpenModelSettings && (
        <ModelSettingsDialog
          client={conn.api.client}
          actionsReady={conn.actionsReady}
          csrf={entryCsrf}
          previewModels={previewModels}
          onClose={modelSettings.closeSettings}
          onSettingsChanged={modelSettings.refreshSettings}
        />
      )}
      {paletteState.palette.open && !conn.signInRequired && (
        <CommandPalette
          tab={paletteState.palette.tab}
          initialQuery={paletteState.paletteSeedQuery}
          onTabChange={paletteState.setPaletteTab}
          client={conn.api.client}
          conversations={rosters.chats.entries ?? []}
          currentConversationId={nav.chatId}
          activeConversationIds={activeConversationIds}
          projects={
            projectEntries ??
            (rosters.projects.value?.kind === "projects"
              ? rosters.projects.value.entries
              : [])
          }
          filesCwd={filesCwd || undefined}
          actions={paletteState.paletteActions}
          onSelectConversation={(id) => {
            selectChat(id);
            nav.closeDrawer();
          }}
          onSelectProject={
            onOpenProject
              ? (path) => {
                  nav.closeDrawer();
                  void openProjectGuarded(path);
                }
              : undefined
          }
          onOpenFile={
            filesCwd
              ? (path) => {
                  preview.openFilePreview(path, "chat");
                  nav.closeDrawer();
                }
              : undefined
          }
          onSelectMessageHit={paletteState.onSelectMessageHit}
          onClose={paletteState.closePalette}
        />
      )}
      {nav.exportOpen && conn.searchSeed && (
        <ExportDialog
          key={`${conn.historyKey}:${nav.scope?.id}`}
          request={{
            storeId: conn.searchSeed.storeId,
            scope: conn.searchSeed.scope,
            snapshotSeq: conn.searchSeed.snapshotSeq,
            format: "ndjson",
          }}
          onClose={() => nav.setExportOpen(false)}
        />
      )}
    </>
  );
}
