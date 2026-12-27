/* Adapted from pi-web-ui App.tsx/LeftPanel/RightPanel three-pane composition,
 * responsive drawers and action-dialog families. MIT (c) 2026 xing-shuyin.
 * Cadence uses only its existing portable service client. No browser executor. */
import { type ReactNode, useState } from "react";
import type { ProjectEntry } from "../../src/service/contracts/gateway.ts";
import type { ChatSummary } from "../../src/service/contracts/workbench.ts";
import { AppConversation } from "./app/AppConversation";
import { AppDialogs } from "./app/AppDialogs";
import { AppInspectorTabs, MemoAppInspector } from "./app/AppInspector";
import {
  useBackgroundNotifications,
  useDocumentTitle,
} from "./app/AppNotifications";
import { MemoAppSidebar } from "./app/AppSidebar";
import { AppStatusBar } from "./app/AppStatusBar";
import {
  deriveAppShellCapabilities,
  preloadProjectPicker,
  preloadServiceDialog,
} from "./app/app-capabilities";
import {
  LazyAppHistoryContent as AppHistoryContent,
  LazyAppToolbar as AppToolbar,
  LazyFilePreviewLayer as FilePreviewLayer,
  LazySearchBar as SearchBar,
  LazyWorkflowAgentView as WorkflowAgentView,
} from "./app/lazy-views";
import { useAppConnection } from "./app/use-app-connection";
import { useAppNavigation } from "./app/use-app-navigation";
import { useAppShortcuts } from "./app/use-app-shortcuts";
import { useGuardedNavigation } from "./app/use-guarded-navigation";
import { useModelSettings } from "./app/use-model-settings";
import { useProjectDisplay } from "./app/use-project-display";
import type { PrepareProject } from "./app/use-send-handoff";
import { useSidebarWorkflow } from "./app/use-sidebar-workflow";
import type { BrowserClient } from "./client/browser";
import type {
  ConversationViewCache,
  ProjectDisplaySnapshot,
} from "./client/conversation-cache";
import type { FolderDraft } from "./client/folder-draft";
import type { GatewayStreamClient } from "./client/gateway-stream";
import type { PreviewModels } from "./client/model-preview";
import type { ObservationAccess } from "./client/observer";
import { lastSegment } from "./client/user-files";
import { ReceiptPanel } from "./components/actions/ReceiptPanel";
import type { ActivityListProps } from "./components/workspace/ActivityList";
import { RoleEditor } from "./components/workspace/WorkflowRoleModels";
import { WorkingFolderButton } from "./components/workspace/WorkingFolderButton";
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
  projectCache: cachedViews,
  projectSnapshot: cachedProject,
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
  onPrepareExecution?: PrepareProject;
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
  const nav = useAppNavigation();
  const { selection, panels, inspector, dialogs, agent } = nav;
  const conn = useAppConnection({
    provided,
    project,
    projectAccess,
    entryObservation,
    gatewayStream,
    onPrepareExecution,
    selection,
    view: nav.view,
  });
  const { status, history, chat, stop } = conn;
  const {
    rosters,
    knownProjectEntries,
    knownProjectPaths,
    filesCwd,
    filesSyncSeq,
    preview,
    hasCachedChat,
    conversationCache,
    legacyWorkspaceId,
  } = useProjectDisplay({
    source: conn.rosterSource,
    nav: nav.roster,
    project,
    observedWorkspaceId: status.execution?.workspaceId ?? null,
    cachedProject,
    cachedViews,
    onProjectWorkspace,
    onProjectChats,
    observedDiscovery,
    projectEntries,
    entryCsrf,
    leaf: selection.activitySelection.leaf,
    filesTab: inspector.filesTab,
    closeDrawer: panels.closeDrawer,
  });

  const go = useGuardedNavigation({
    transitions: nav.transitions,
    closeDrawer: panels.closeDrawer,
    openAgent: agent.open,
    setProjectOpen: dialogs.setProjectOpen,
    chatId: selection.chatId,
    filesConversationId: nav.roster.filesConversationId,
    fileCwd: rosters.fileLocation?.cwd,
    workingFolder: rosters.workingFolder,
    initialCwd: rosters.initialCwd,
    activityEmpty: !!rosters.activity?.empty,
    previewPath: preview.path,
    requestClose: preview.requestClose,
    leaveGuardRef,
    onOpenProject,
    onChooseFolder,
  });
  const workflow = useSidebarWorkflow({
    signInRequired: status.signInRequired,
    client: conn.client,
    reader: conn.runReader,
    viewer: conn.ticket,
    workbenchStream: conn.stream,
    canCancelWorkflow: rosters.canCancelWorkflow,
    canRecoverWorkflow: rosters.canRecoverWorkflow,
    onOpenAgent: go.openSidebarAgent,
  });
  const agentBackLabel = selection.chatId
    ? t("Back to conversation")
    : t("Back to task");
  const caps = deriveAppShellCapabilities({
    hasProject: !!project,
    projectObserved: status.projectObserved,
    hasCachedChat,
    chatId: selection.chatId,
    draftNamespace: chat.draftNamespace,
    signInRequired: status.signInRequired,
    hasAgent: !!agent.current,
    conversationAvailable: status.conversationAvailable,
    hasActivity: !!rosters.activity,
    activityCenterEntry: rosters.activity?.centerEntry,
    activityTurns: rosters.activity?.turns,
    hasActiveRunsProjection: !!conn.activeRunsProjection,
    projectError: status.projectError,
    viewerError: status.viewerError,
    wrongWorkspace: status.wrongWorkspace,
    independent: status.independent,
    executionStopped: status.executionStopped,
    chatActivityKind: rosters.chatActivity.value?.kind,
    chatActivityError: rosters.chatActivity.error,
    chatActivityLoading: rosters.chatActivity.loading,
    hasBackgroundWorkflows: !!rosters.background,
    workflowActivityError: rosters.workflowActivity.error,
    workflowActivityLoading: rosters.workflowActivity.loading,
    actionsReady: status.actionsReady,
    hasPrepareSend: !!chat.prepareForSend,
    handoffs: status.preparing,
    hasWorkspace: !!conn.workspace,
    workspaceAttached: status.workspaceAttached,
    executionReadiness: status.readiness,
    executionStatus: status.execution?.status,
  });

  const [exportRequest, setExportRequest] = useState(0);

  useAppShortcuts({
    canFocusComposer: () =>
      !status.signInRequired &&
      !agent.current &&
      !preview.path &&
      !panels.overlay &&
      !dialogs.searchOpen &&
      !dialogs.exportOpen &&
      !dialogs.projectOpen,
    onTogglePanel: panels.toggle,
    onNewChat: status.signInRequired ? undefined : () => go.selectChat(),
  });

  const canOpenModelSettings =
    !status.signInRequired &&
    (status.actionsReady || Boolean(entryCsrf && previewModels));
  const modelSettings = useModelSettings({
    client: conn.client,
    actionsReady: status.actionsReady,
    canUseWorkbench:
      !status.signInRequired && Boolean(entryCsrf && previewModels),
    epoch: conn.workspace?.epoch ?? status.execution?.epoch ?? null,
  });
  const modelSettingsOpen = modelSettings.open && canOpenModelSettings;

  const projectLabel = project ? lastSegment(project.cwd) : "";
  const attention = rosters.activity?.attention;
  useDocumentTitle({
    signInRequired: status.signInRequired,
    hasError: Boolean(status.projectError || status.viewerError),
    attention,
    mobileStatusDot: rosters.mobileStatusDot,
    mobileTitle: rosters.mobileTitle,
    chatId: selection.chatId,
    projectLabel,
  });

  useBackgroundNotifications({
    signInRequired: status.signInRequired,
    attention,
    busy:
      typeof rosters.activity?.replyClock === "number" ||
      conn.activeRuns.length > 0,
    projectLabel,
  });

  return (
    <>
      <AppShell
        panels={panels}
        modalOpen={modelSettingsOpen}
        roleSettings={
          canOpenModelSettings && (
            <RoleEditor
              client={conn.client}
              onOpenSettings={modelSettings.openSettings}
            />
          )
        }
        mobileTitle={rosters.mobileTitle}
        mobileBack={agent.current ? go.backFromAgent : undefined}
        mobileStatusDot={rosters.mobileStatusDot}
        onOpenService={onOpenService}
        onPreloadService={onOpenService ? preloadServiceDialog : undefined}
        onNewChat={!status.signInRequired ? () => go.selectChat() : undefined}
        onExportMarkdown={
          caps.canExportChat ? () => setExportRequest((n) => n + 1) : undefined
        }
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
                onReference={go.referenceFile}
              />
            </SectionBoundary>
          ) : undefined
        }
        inspectorLabel={
          selection.scope && inspector.rightTab === "task"
            ? t("History details")
            : inspector.branchesTab
              ? t("Tree")
              : t("Files")
        }
        toolbar={
          selection.scope && (
            <AppToolbar
              scope={selection.scope}
              taskId={selection.taskId}
              selectedSnapshot={selection.selectedSnapshot}
              tab={nav.history.tab}
              detail={selection.detail}
              seed={history.seed}
              onSelectTab={(nextTab) => {
                if (go.beforeNavigate()) nav.history.selectTab(nextTab);
              }}
              onOpenExport={() => dialogs.setExportOpen(true)}
            />
          )
        }
        actions={
          selection.scope && (
            <SearchBar
              disabled={!history.searchSeed}
              onOpen={() => dialogs.setSearchOpen(true)}
            />
          )
        }
        notices={
          <>
            {notices}
            {rosters.cancelError && (
              <p className="banner-notice" role="alert">
                {rosters.cancelError}
              </p>
            )}
          </>
        }
        navigation={
          <SectionBoundary area="sidebar" resetKey={history.historyKey}>
            <MemoAppSidebar
              client={conn.client}
              projectId={project?.id}
              showSidebar={rosters.showSidebar}
              discovery={rosters.discovery}
              activeRuns={conn.activeRuns}
              activeRunsProjection={conn.activeRunsProjection}
              activeRunsLoading={caps.activeRunsLoading}
              attached={status.attached}
              canceling={stop.canceling}
              onCancel={stop.cancel}
              executionStopped={status.executionStopped}
              projectError={status.projectError}
              viewerError={status.viewerError}
              historyKey={history.historyKey}
              independent={status.independent}
              viewerHistoryWorkspace={history.viewerHistoryWorkspace}
              retainedHistory={history.retained.history}
              taskId={selection.taskId}
              scope={selection.scope}
              runs={history.runs}
              taskObservation={history.taskObservation}
              chats={rosters.chats}
              historyRosterChats={rosters.historyRoster.chats}
              chatActivityKnown={caps.chatActivityKnown}
              chatActivityLoading={caps.chatActivityLoading}
              chatId={selection.chatId}
              onSelectChat={go.selectChat}
              actionCurrent={conn.ticket.current}
              historyActionsUnavailable={status.historyActionsUnavailable}
              onConversationsChanged={rosters.onConversationsChanged}
              historyRosterWorkflows={rosters.historyRoster.workflows}
              workflowError={caps.workflowError}
              workflowLoading={caps.workflowLoading}
              {...workflow}
              canCancelWorkflow={rosters.canCancelWorkflow}
              onCancelWorkflow={rosters.onCancelWorkflow}
              onSelectTask={go.selectTask}
              onSelectScope={go.selectScope}
              signInRequired={status.signInRequired}
            />
          </SectionBoundary>
        }
        content={
          <>
            {!status.signInRequired && agent.current && (
              <SectionBoundary
                area="agent"
                resetKey={`${agent.current.runId}:${agent.current.stepId}`}
                onEscape={go.backFromAgent}
                escapeLabel={agentBackLabel}
              >
                <WorkflowAgentView
                  client={conn.client}
                  reader={conn.runReader}
                  viewer={conn.ticket}
                  workbenchStream={conn.stream}
                  agent={agent.current}
                  mobile={panels.mobile}
                  canCancelWorkflow={rosters.canCancelWorkflow}
                  backLabel={agentBackLabel}
                  onBack={go.backFromAgent}
                  onOpenAgent={agent.switchAgent}
                />
              </SectionBoundary>
            )}
            <AppConversation
              {...nav.chat}
              {...chat}
              {...rosters.chat}
              projectId={project?.id}
              selection={selection}
              capabilities={caps}
              mobile={panels.mobile}
              knownProjectPaths={knownProjectPaths}
              onOpenFolder={
                conn.workspace || project ? go.openFolderPicker : undefined
              }
              exportRequest={exportRequest}
              hidden={!!agent.current}
              onOpenAgent={agent.open}
              directoryNamespaces={directoryNamespaces}
              legacyWorkspaceId={legacyWorkspaceId}
              previewModels={status.signInRequired ? undefined : previewModels}
              conversationCache={conversationCache}
              initialDraft={initialDraft}
              onDraftApplied={onDraftApplied}
              settings={canOpenModelSettings ? modelSettings : undefined}
            />
            {!selection.chatId && !agent.current && (
              <SectionBoundary
                area="history"
                resetKey={`${history.historyKey}:${selection.scope?.id ?? ""}:${nav.history.tab}`}
              >
                <AppHistoryContent
                  historyClient={history.historyClient}
                  historyKey={history.historyKey}
                  chatId={selection.chatId}
                  agentOpen={!!agent.current}
                  scope={selection.scope}
                  taskId={selection.taskId}
                  taskTitle={nav.history.taskTitle}
                  scopeTitle={nav.history.scopeTitle}
                  snapshotSeq={history.snapshotSeq}
                  selectedSnapshot={selection.selectedSnapshot}
                  historyPlaceholder={history.historyPlaceholder}
                  seed={history.seed}
                  detail={selection.detail}
                  hit={nav.history.hit}
                  tab={nav.history.tab}
                  runs={history.runs}
                  hasTaskObservation={!!history.taskObservation}
                  onSelectTask={go.selectTask}
                  onSelectScope={go.selectScope}
                  onOpenSearch={() => dialogs.setSearchOpen(true)}
                />
              </SectionBoundary>
            )}
            {conn.workspace && stop.receipts.length > 0 && (
              <div className="receipt-dock">
                {stop.receipts.map((receipt) => (
                  <ReceiptPanel
                    key={receipt.commandId}
                    client={conn.client}
                    value={receipt}
                    onChange={stop.setReceipt}
                  />
                ))}
              </div>
            )}
          </>
        }
        inspectorTabs={
          <AppInspectorTabs
            chatId={selection.chatId}
            scope={selection.scope}
            rightTab={inspector.rightTab}
            filesTab={inspector.filesTab}
            branchesTab={inspector.branchesTab}
            seed={history.seed}
            onSelectTab={inspector.setRightTab}
          />
        }
        inspector={
          <SectionBoundary
            area="inspector"
            resetKey={`${inspector.rightTab}:${filesCwd}`}
          >
            <MemoAppInspector
              branchesTab={inspector.branchesTab}
              filesTab={inspector.filesTab}
              chatId={selection.chatId}
              branchView={
                inspector.branchesTab ? inspector.branchView : undefined
              }
              closeDrawer={panels.closeDrawer}
              fileLocation={rosters.fileLocation}
              workingFolder={rosters.workingFolder}
              homeFolder={homeFolder}
              entryCsrf={entryCsrf}
              observed={`${status.readiness}:${status.execution?.epoch ?? ""}:${inspector.filesTab ? filesSyncSeq : 0}`}
              preview={preview.panelPreview}
              onReferenceFile={go.referenceFile}
              seed={
                !inspector.filesTab && !inspector.branchesTab
                  ? history.seed
                  : null
              }
              historyKey={history.historyKey}
              taskId={selection.taskId}
              historyClient={history.historyClient}
              historyPlaceholder={history.historyPlaceholder}
            />
          </SectionBoundary>
        }
        status={
          <SectionBoundary area="status" resetKey={chat.chatKey}>
            <AppStatusBar
              chatKey={chat.chatKey}
              taskId={selection.taskId}
              chatId={selection.chatId}
              entryPending={entryObservation?.pending}
              entryError={status.entryError}
              project={project}
              projectReadiness={status.readiness}
              projectObserved={status.projectObserved}
              executionStopped={status.executionStopped}
              independent={status.independent}
              observationFresh={status.observationFresh}
              connecting={status.connecting}
              projectError={status.projectError}
              viewerError={status.viewerError}
              conversationAvailable={status.conversationAvailable}
              historyActionsUnavailable={status.historyActionsUnavailable}
              chatIssues={rosters.chatIssues}
              projectsError={rosters.projects.error}
              chatActivityError={rosters.chatActivity.error}
              workflowActivityError={rosters.workflowActivity.error}
              historyError={history.historyError}
              retained={caps.retainedConnection}
              onRefresh={rosters.refreshConnection}
              activity={rosters.activity}
              draftNamespace={chat.draftNamespace}
              activeRuns={conn.activeRuns}
            />
          </SectionBoundary>
        }
        folder={
          (conn.workspace || project) && (
            <WorkingFolderButton
              path={rosters.workingFolder}
              knownPaths={knownProjectPaths}
              onPreload={preloadProjectPicker}
              onClick={go.openFolderPicker}
            />
          )
        }
      />
      {(dialogs.projectOpen ||
        dialogs.searchOpen ||
        dialogs.exportOpen ||
        modelSettingsOpen) && (
        <AppDialogs
          dialogs={dialogs}
          client={conn.client}
          workspace={conn.workspace}
          actionsReady={status.actionsReady}
          historyKey={history.historyKey}
          historyClient={history.historyClient}
          scopeId={selection.scope?.id}
          searchSeed={history.searchSeed}
          onHit={nav.history.selectHit}
          modelSettings={modelSettings}
          canOpenModelSettings={canOpenModelSettings}
          entryCsrf={entryCsrf}
          previewModels={previewModels}
          projects={knownProjectEntries}
          homeFolder={homeFolder}
          workingFolder={rosters.workingFolder}
          onOpenProject={go.openProject}
          onBeforeNavigate={go.beforeNavigate}
        />
      )}
    </>
  );
}
