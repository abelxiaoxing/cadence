/* Adapted from pi-web-ui App.tsx/LeftPanel/RightPanel three-pane composition,
 * responsive drawers and action-dialog families. MIT (c) 2026 xing-shuyin.
 * Cadence uses only its existing portable service client. No browser executor. */
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FiBell, FiBellOff } from "react-icons/fi";
import type {
  ExecutionPreparation,
  ProjectEntry,
} from "../../src/service/contracts/gateway.ts";
import type { ConversationLocation } from "../../src/service/contracts/models.ts";
import type {
  ChatSearchHit,
  ChatSummary,
} from "../../src/service/contracts/workbench.ts";
import { AppHistoryContent } from "./app/AppHistoryContent";
import { AppInspectorTabs, MemoAppInspector } from "./app/AppInspector";
import { MemoAppSidebar } from "./app/AppSidebar";
import { AppStatusBar } from "./app/AppStatusBar";
import { AppToolbar } from "./app/AppToolbar";
import { useAppConnection } from "./app/use-app-connection";
import { useAppNavigation } from "./app/use-app-navigation";
import { useAppRosters } from "./app/use-app-rosters";
import { useFilePreview } from "./app/use-file-preview";
import type { BrowserClient } from "./client/browser";
import {
  ConversationViewCache,
  type ProjectDisplaySnapshot,
} from "./client/conversation-cache";
import type { PreparationProgress } from "./client/conversation-send";
import type { FolderDraft } from "./client/folder-draft";
import type { GatewayStreamClient } from "./client/gateway-stream";
import type { PreviewModels } from "./client/model-preview";
import type { ObservationAccess } from "./client/observer";
import { lastSegment } from "./client/user-files";
import { ReceiptPanel } from "./components/actions/ReceiptPanel";
import { ExportDialog } from "./components/history/ExportDialog";
import { GlobalSearchModal } from "./components/history/GlobalSearchModal";
import { SearchBar } from "./components/history/SearchBar";
import type { ActivityListProps } from "./components/workspace/ActivityList";
import { ChatWorkspace } from "./components/workspace/ChatWorkspace";
import {
  CommandPalette,
  type PaletteAction,
  type PaletteTab,
} from "./components/workspace/CommandPalette";
import type { PendingSearchJump } from "./components/workspace/chat/types";
import {
  registerFilePreviewLink,
  resolvePreviewTarget,
} from "./components/workspace/file-preview-context";
import { FilePreviewLayer } from "./components/workspace/files/FilePreviewLayer";
import { ProjectPicker } from "./components/workspace/ProjectPicker";
import { WorkflowAgentView } from "./components/workspace/WorkflowAgentView";
import { RoleEditor } from "./components/workspace/WorkflowRoleModels";
import { WorkingFolderButton } from "./components/workspace/WorkingFolderButton";
import { historyUrl } from "./history/history-url";
import { useT } from "./i18n/locale";
import { AppShell } from "./layout/AppShell";
import { SectionBoundary } from "./layout/SectionBoundary";
import { chooseTheme, currentTheme, nextTheme } from "./layout/theme";

export function App({
  api: provided,
  onOpenProject,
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
  homeFolder?: string;
  entryCsrf?: string;
  projectEntries?: { path: string; current: boolean }[];
  /** Result of an explicit workbench action. */
  notices?: ReactNode;
  discovery?: ActivityListProps;
  /** The workbench's service restart and upgrade; absent on a direct owner. */
  onOpenService?(): void;
}) {
  const { t, locale, setLocale } = useT();
  const [palette, setPalette] = useState<{ open: boolean; tab: PaletteTab }>({
    open: false,
    tab: "all",
  });
  const [chatSearchRequest, setChatSearchRequest] = useState(0);
  const [chatExportRequest, setChatExportRequest] = useState(0);
  const [notifyEnabled, setNotifyEnabled] = useState(() => {
    try {
      return localStorage.getItem("cadence-notifications") === "1";
    } catch {
      return false;
    }
  });
  const activeNotificationsRef = useRef(new Set<Notification>());
  const [pendingSearchJump, setPendingSearchJump] =
    useState<PendingSearchJump>();
  const searchJumpTicketRef = useRef(0);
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
  // Project-scoped readonly display LRU cache (lifted to Workbench for instant
  // cross-project switching; falls back to local cache on standalone direct owners).
  // Cleared synchronously on access revocation (401/403) or sign-in required.
  const localCache = useMemo(() => new ConversationViewCache(), []);
  const conversationCache = projectCache ?? localCache;
  if (conn.signInRequired && conversationCache.size > 0)
    conversationCache.clear();
  useEffect(
    () => conn.access.subscribe(() => conversationCache.clear()),
    [conn.access, conversationCache],
  );
  // Record readonly per-project workspaceId and sidebar head snapshots once observed.
  const projectId = project?.id;
  const observedWorkspaceId = conn.execution.value?.workspaceId ?? null;
  useEffect(() => {
    if (projectId && conn.projectObserved && !conn.signInRequired)
      onProjectWorkspace?.(projectId, observedWorkspaceId);
  }, [
    projectId,
    conn.projectObserved,
    conn.signInRequired,
    observedWorkspaceId,
    onProjectWorkspace,
  ]);
  const liveChatEntries = rosters.chats.entries;
  useEffect(() => {
    if (
      projectId &&
      conn.conversationAvailable &&
      !conn.signInRequired &&
      !rosters.chats.loading &&
      liveChatEntries
    )
      onProjectChats?.(projectId, liveChatEntries.slice(0, 50));
  }, [
    projectId,
    conn.conversationAvailable,
    conn.signInRequired,
    rosters.chats.loading,
    liveChatEntries,
    onProjectChats,
  ]);
  // Quietly refresh FilesPanel and check open FilePreview only on turn or
  // workflow settlement edges (never on 150ms streaming ticks).
  const [filesSyncSeq, setFilesSyncSeq] = useState(0);
  const isChatBusy = typeof rosters.activity?.replyClock === "number";
  const activeWfIds = rosters.activeWorkflowIds;
  const prevBusyRef = useRef<{ chat: boolean; wfIds: readonly string[] }>({
    chat: isChatBusy,
    wfIds: activeWfIds,
  });
  useEffect(() => {
    const prev = prevBusyRef.current;
    const chatSettled = prev.chat && !isChatBusy;
    const wfSettled = prev.wfIds.some((id) => !activeWfIds.includes(id));
    prevBusyRef.current = { chat: isChatBusy, wfIds: activeWfIds };
    if (!chatSettled && !wfSettled) return;
    if (previewRef.current.path !== null) previewRef.current.checkDiskChanged();
    if (navRef.current.filesTab) setFilesSyncSeq((count) => count + 1);
  }, [isChatBusy, activeWfIds]);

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

  const selectChat = useCallback((selected?: string) => {
    const n = navRef.current;
    const r = rostersRef.current;
    n.selectChat(selected, {
      workingFolder: r.workingFolder,
      initialCwd: r.initialCwd,
      activityEmpty: !!r.activity?.empty,
    });
  }, []);
  const openFolderPicker = useCallback(() => {
    navRef.current.openFolderPicker(rostersRef.current.workingFolder);
  }, []);
  const onConversationsChanged = useCallback((id: string) => {
    // The lists and the open conversation's head say what is
    // recorded; nothing here is changed ahead of those reads.
    rostersRef.current.chats.refresh();
    const n = navRef.current;
    if (id === n.chatId) n.setSummaryChanges((count) => count + 1);
  }, []);
  const onSelectWorkflow = useCallback(
    (run: { id: string; goal: string }, conversationId: string | null) => {
      const n = navRef.current;
      if (conversationId) selectChat(conversationId);
      n.setAgent({ runId: run.id, stepId: null, label: run.goal });
      n.closeDrawer();
    },
    [selectChat],
  );
  const onOpenChatAgent = useCallback(
    (next: { runId: string; stepId: string | null; label: string }) => {
      if (connRef.current.readSelected()) {
        const n = navRef.current;
        n.setAgent(next);
        n.closeDrawer();
      }
    },
    [],
  );
  const onSelectTask = useCallback((id: string, title?: string) => {
    navRef.current.selectTask(id, title);
  }, []);
  const onSelectScope = useCallback(
    (
      value: Parameters<typeof nav.selectScope>[0],
      snapshot?: string,
      label?: string,
    ) => {
      navRef.current.selectScope(value, snapshot, label);
    },
    [],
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
    rostersRef.current.chats.refresh();
    const c = connRef.current;
    c.actions.current.depart();
    c.workspace.refresh();
  }, []);
  const onReferenceFile = useCallback(
    (path: string) => {
      const n = navRef.current;
      const r = rostersRef.current;
      // A reference sends the reader back to the composer: the preview
      // closes first, unless its unsaved edits still need a decision.
      if (!previewRef.current.requestClose()) return;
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
    [selectChat],
  );

  const hasCachedChat = Boolean(
    project &&
      !conn.signInRequired &&
      nav.chatId &&
      projectSnapshot?.observedWorkspace &&
      conversationCache.has(nav.chatId, nav.activitySelection.leaf ?? null),
  );
  const readyForChatMount =
    !!nav.chatId &&
    !!conn.draftNamespace &&
    (!project || conn.projectObserved || hasCachedChat);

  useEffect(() => {
    if (!filesCwd) return registerFilePreviewLink(null);
    return registerFilePreviewLink({
      baseCwd: filesCwd,
      open(rawPath: string, turnCwd?: string) {
        const target = resolvePreviewTarget(rawPath, filesCwd, turnCwd);
        if (!target) return;
        previewRef.current.openFilePreview(target, "chat");
        navRef.current.closeDrawer();
      },
    });
  }, [filesCwd]);

  const openMessageSearch = useCallback(() => {
    setPalette({ open: true, tab: "messages" });
  }, []);
  const onSelectMessageHit = useCallback(
    (hit: ChatSearchHit, query: string) => {
      const ticket = ++searchJumpTicketRef.current;
      setPendingSearchJump({
        conversationId: hit.conversationId,
        hit,
        query,
        ticket,
      });
      selectChat(hit.conversationId);
      navRef.current.closeDrawer();
    },
    [selectChat],
  );
  const onSearchJumpConsumed = useCallback((ticket: number) => {
    setPendingSearchJump((prev) =>
      prev?.ticket === ticket ? undefined : prev,
    );
  }, []);
  // Global keyboard shortcuts (explicitly never hijacks browser Ctrl/Cmd+F or
  // macOS Ctrl+B cursor movement).
  const paletteOpenRef = useRef(palette.open);
  paletteOpenRef.current = palette.open;
  useEffect(() => {
    if (typeof document === "undefined") return;
    const isMac =
      typeof navigator !== "undefined" &&
      /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    const isMod = (event: KeyboardEvent) =>
      isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const isEditable = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
      );
    };
    const hasOtherModal = (): boolean =>
      Boolean(
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]:not([hidden]):not(.cmd-palette)',
        ),
      );
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (hasOtherModal()) return;
      const key = event.key.toLowerCase();
      if (isMod(event) && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        setPalette((prev) =>
          prev.open ? { open: false, tab: "all" } : { open: true, tab: "all" },
        );
        return;
      }
      if (paletteOpenRef.current) return;
      if (isMod(event) && !event.altKey && key === "b") {
        event.preventDefault();
        navRef.current.panels.toggle(event.shiftKey ? "right" : "left");
        return;
      }
      if (
        (event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          key === "n") ||
        (isMod(event) && event.shiftKey && !event.altKey && key === "o")
      ) {
        event.preventDefault();
        selectChat();
        return;
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !previewRef.current.path &&
        !navRef.current.panels.overlay &&
        !navRef.current.searchOpen &&
        !navRef.current.exportOpen &&
        navRef.current.projectOpen === null &&
        !isEditable(event.target) &&
        !(typeof window !== "undefined" && window.getSelection()?.toString())
      ) {
        const textarea = document.querySelector<HTMLTextAreaElement>(
          ".chat-composer textarea:not(:disabled)",
        );
        if (textarea) {
          event.preventDefault();
          textarea.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectChat]);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const items: PaletteAction[] = [
      {
        id: "new-chat",
        label: t("New conversation"),
        hint: "Alt+N",
        run: () => selectChat(),
      },
      {
        id: "search-messages",
        label: t("Search all messages"),
        run: () => setPalette({ open: true, tab: "messages" }),
      },
      {
        id: "toggle-left",
        label: t("Toggle conversation navigation"),
        hint: "Mod+B",
        run: () => navRef.current.panels.toggle("left"),
      },
      {
        id: "toggle-right",
        label: t("Toggle workspace panels"),
        hint: "Mod+Shift+B",
        run: () => navRef.current.panels.toggle("right"),
      },
      {
        id: "theme",
        label: t("Switch theme"),
        run: () => chooseTheme(nextTheme(currentTheme())),
      },
      {
        id: "locale",
        label: locale === "zh" ? "Switch to English" : "切换到中文",
        run: () => setLocale(locale === "zh" ? "en" : "zh"),
      },
      {
        id: "refresh",
        label: t("Refresh status"),
        run: () => rostersRef.current.refreshConnection(),
      },
    ];
    if (nav.chatId) {
      items.unshift(
        {
          id: "find-in-chat",
          label: t("Find in this conversation"),
          run: () => setChatSearchRequest((n) => n + 1),
        },
        {
          id: "export-markdown",
          label: t("Export conversation as Markdown"),
          run: () => setChatExportRequest((n) => n + 1),
        },
      );
    }
    if (conn.workspace.workspace || project) {
      items.push({
        id: "choose-folder",
        label: t("Choose folder"),
        run: openFolderPicker,
      });
    }
    return items;
  }, [
    t,
    locale,
    setLocale,
    selectChat,
    openFolderPicker,
    nav.chatId,
    conn.workspace.workspace,
    project,
  ]);

  // Dynamic tab title: project + conversation + glanceable attention/running state.
  // Falls back to "Cadence task workspace" when idle without a selected view.
  const projectLabel = project ? lastSegment(project.cwd) : "";
  const attention = rosters.activity?.attention;
  useEffect(() => {
    if (typeof document === "undefined") return;
    const prefix = conn.signInRequired
      ? `[${t("Sign-in required")}] `
      : conn.projectError || conn.viewerError
        ? `[${t("Error")}] `
        : attention === "plan"
          ? `[${t("Plan ready")}] `
          : attention === "design"
            ? `[${t("Choices")}] `
            : rosters.mobileStatusDot === "busy"
              ? "● "
              : "";
    const subject = nav.chatId
      ? projectLabel
        ? `${rosters.mobileTitle} · ${projectLabel}`
        : rosters.mobileTitle
      : projectLabel || "";
    const nextTitle = subject
      ? `${prefix}${subject} — Cadence`
      : `${prefix}${t("Cadence task workspace")}`;
    document.title = nextTitle;
  }, [
    t,
    conn.signInRequired,
    conn.projectError,
    conn.viewerError,
    attention,
    rosters.mobileStatusDot,
    rosters.mobileTitle,
    nav.chatId,
    projectLabel,
  ]);

  // Close any open desktop notifications immediately on 401/403 revocation.
  useEffect(() => {
    if (!conn.signInRequired) return;
    for (const note of activeNotificationsRef.current) {
      try {
        note.close();
      } catch {
        /* Already closed. */
      }
    }
    activeNotificationsRef.current.clear();
  }, [conn.signInRequired]);

  // Optional background desktop notifications (generic redacted copy only).
  const prevNotifyStateRef = useRef<{
    attention?: "plan" | "design";
    busy: boolean;
  }>({ attention, busy: rosters.mobileStatusDot === "busy" });
  useEffect(() => {
    const prev = prevNotifyStateRef.current;
    const nowBusy = rosters.mobileStatusDot === "busy";
    prevNotifyStateRef.current = { attention, busy: nowBusy };
    if (
      !notifyEnabled ||
      conn.signInRequired ||
      typeof document === "undefined" ||
      !document.hidden ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    let body: string | null = null;
    if (attention === "plan" && prev.attention !== "plan")
      body = t("A plan is ready for your approval.");
    else if (attention === "design" && prev.attention !== "design")
      body = t("Design choices are waiting for your input.");
    else if (prev.busy && !nowBusy && !attention)
      body = t("Background task finished.");
    if (!body) return;
    try {
      const note = new Notification(
        projectLabel ? `Cadence · ${projectLabel}` : "Cadence",
        { body },
      );
      activeNotificationsRef.current.add(note);
      note.onclick = () => {
        window.focus();
        note.close();
      };
      note.onclose = () => {
        activeNotificationsRef.current.delete(note);
      };
    } catch {
      /* Notification delivery is optional. */
    }
  }, [
    notifyEnabled,
    conn.signInRequired,
    attention,
    rosters.mobileStatusDot,
    projectLabel,
    t,
  ]);

  const toggleNotifications = useCallback(() => {
    if (typeof Notification === "undefined") return;
    if (notifyEnabled) {
      setNotifyEnabled(false);
      try {
        localStorage.setItem("cadence-notifications", "0");
      } catch {}
      return;
    }
    const enable = () => {
      setNotifyEnabled(true);
      try {
        localStorage.setItem("cadence-notifications", "1");
      } catch {}
    };
    if (Notification.permission === "granted") {
      enable();
    } else if (Notification.permission !== "denied") {
      void Notification.requestPermission().then((perm) => {
        if (perm === "granted") enable();
      });
    }
  }, [notifyEnabled]);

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
        roleSettings={
          conn.actionsReady && <RoleEditor client={conn.api.client} />
        }
        moreActions={
          typeof Notification !== "undefined" ? (
            <button
              type="button"
              aria-pressed={notifyEnabled}
              aria-label={t("Desktop notifications")}
              onClick={toggleNotifications}
            >
              {notifyEnabled ? (
                <FiBell aria-hidden="true" />
              ) : (
                <FiBellOff aria-hidden="true" />
              )}
              <span className="more-menu-text">
                {t("Desktop notifications")}
                <small>
                  {t(
                    notifyEnabled
                      ? "Notify when a background tab needs attention."
                      : "Off. Enable to alert when background work needs you.",
                  )}
                </small>
              </span>
            </button>
          ) : undefined
        }
        mobileTitle={nav.agent?.label ?? rosters.mobileTitle}
        mobileBack={nav.agent ? nav.backFromAgent : undefined}
        mobileStatusDot={rosters.mobileStatusDot}
        onOpenService={onOpenService}
        onRefresh={rosters.refreshConnection}
        onDisconnect={nav.disconnect}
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
            activeRunsLoading={
              !conn.workspace.activeRuns &&
              !conn.projectError &&
              !conn.viewerError &&
              !conn.wrongWorkspace &&
              !conn.independent &&
              !conn.executionStopped
            }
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
            chatActivityKnown={
              rosters.chatActivity.value?.kind === "conversation-active" &&
              !rosters.chatActivity.error &&
              !conn.wrongWorkspace
            }
            chatActivityLoading={
              rosters.chatActivity.loading &&
              !rosters.chatActivity.error &&
              !conn.wrongWorkspace &&
              !conn.projectError &&
              !conn.viewerError
            }
            chatId={nav.chatId}
            onSelectChat={selectChat}
            onSearchMessages={openMessageSearch}
            actionCurrent={conn.ticket.current}
            historyActionsUnavailable={conn.historyActionsUnavailable}
            onConversationsChanged={onConversationsChanged}
            historyRosterWorkflows={rosters.historyRoster.workflows}
            workflowError={
              !rosters.background ||
              !!rosters.workflowActivity.error ||
              conn.wrongWorkspace
            }
            workflowLoading={
              rosters.workflowActivity.loading &&
              !rosters.workflowActivity.error &&
              !conn.wrongWorkspace &&
              !conn.projectError &&
              !conn.viewerError
            }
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
            {nav.chatId && !readyForChatMount && (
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
            {readyForChatMount && nav.chatId && conn.draftNamespace && (
              <ChatWorkspace
                key={`${project?.id ?? conn.draftNamespace}:${nav.chatId}:${nav.activitySelection.leaf ?? ""}`}
                client={conn.api.client}
                id={nav.chatId}
                mobile={nav.panels.mobile}
                workingFolder={rosters.workingFolder}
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
                searchRequest={chatSearchRequest}
                exportRequest={chatExportRequest}
                pendingSearchJump={pendingSearchJump}
                onSearchJumpConsumed={onSearchJumpConsumed}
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
                prepareForPlan={conn.preparePlan}
                actionsReady={
                  !project || conn.projectObserved ? conn.actionsReady : false
                }
                viewer={conn.ticket}
                access={conn.access}
                readSelected={conn.readSelected}
                runReader={conn.runReader}
                onDiagnostics={rosters.onDiagnostics}
                observe={nav.summaryChanges}
                available={conn.conversationAvailable}
                canInterrupt={conn.attached}
                canCancelWorkflow={rosters.canCancelWorkflow}
                enabled={
                  !project || conn.projectObserved
                    ? conn.prepareSend
                      ? conn.conversationAvailable && !conn.handoffs
                      : conn.actionsReady
                    : false
                }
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
                reference={nav.reference}
                onReferenceUsed={nav.clearReference}
              />
            )}
            <SectionBoundary
              area="history"
              hidden={!!nav.chatId || !!nav.agent}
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
            retained={
              !!conn.workspace.workspace ||
              (conn.execution.readiness === "stale" &&
                !!conn.execution.value &&
                conn.execution.value.status !== "unavailable")
            }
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
              onClick={openFolderPicker}
            />
          )
        }
      />
      {nav.projectOpen !== null && conn.workspace.workspace && (
        <ProjectPicker
          onOpen={onOpenProject}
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
      {palette.open && !conn.signInRequired && (
        <CommandPalette
          initialTab={palette.tab}
          client={conn.api.client}
          conversations={rosters.chats.entries ?? []}
          projects={
            projectEntries ??
            (rosters.projects.value?.kind === "projects"
              ? rosters.projects.value.entries
              : [])
          }
          filesCwd={filesCwd || undefined}
          actions={paletteActions}
          onSelectConversation={(id) => {
            selectChat(id);
            nav.closeDrawer();
          }}
          onSelectProject={
            onOpenProject
              ? (path) => {
                  nav.closeDrawer();
                  void onOpenProject(path);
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
          onSelectMessageHit={onSelectMessageHit}
          onClose={() => setPalette({ open: false, tab: "all" })}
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
