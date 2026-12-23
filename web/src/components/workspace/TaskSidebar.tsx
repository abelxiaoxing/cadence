/* Adapted from pi-web-ui LeftPanel.tsx project/current/history sections,
 * nested subagent rows, the filter box and time-grouped slim rows.
 * MIT (c) 2026 xing-shuyin. Navigation only observes the Cadence owner; no
 * session import, cwd mutation, replay or repair. A row's rename and archive
 * are explicit owner commands (`ConversationRow.tsx`). */
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FiArchive,
  FiChevronDown,
  FiChevronRight,
  FiSearch,
  FiX,
} from "react-icons/fi";
import type { Activity } from "../../../../src/service/contracts/activity.ts";
import type { ChatSummary } from "../../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../../src/service/contracts/workflow.ts";
import { refusedAccess } from "../../client/observation-read";
import { useConversationHistory } from "../../client/use-conversation-history";
import type { RetainedTaskHistory } from "../../client/use-retained-task-workspace";
import { useT } from "../../i18n/locale";
import type {
  ActiveRuns,
  RunProjection,
  Scope,
  ServiceClient,
  WorkspaceBootstrap,
} from "../../types";
import {
  ActivityList,
  type ActivityListProps,
  ActivityRow,
  activityKey,
  groupProjectActivity,
} from "./ActivityList";
import { ConversationActions } from "./ConversationActions";
import { ArchivedList, useConversationCommands } from "./ConversationRow";
import { renderChatHistoryGroups } from "./sidebar/ChatHistoryGroups";
import {
  renderConversationSidebarRow,
  renderWorkflowSidebarRow,
} from "./sidebar/SidebarRows";
import {
  ConversationTree,
  type OpenScope,
  useLegacyTaskSidebar,
} from "./sidebar/use-legacy-task-sidebar";
import { useSidebarProjection } from "./sidebar/use-sidebar-projection";
import type { CanCancelWorkflow } from "./WorkflowPanel";
import "./history-activity.css";

export { ConversationTree };

/** History keeps its last local session and unattributed work across incomplete reads.
 * Only this display projection is extended, never the gateway feed or a roster
 * that supplies actions. Its lifetime spans the sidebar's loading/loaded views. */
export function useHistoryDiscovery(
  discovery?: ActivityListProps,
  allowed = true,
) {
  const path = discovery?.project,
    value = discovery?.value,
    error = discovery?.error;
  const previous = useRef<{ path: string; epoch: string; reports: Activity[] }>(
    null,
  );
  const projection = useMemo(() => {
    if (
      !allowed ||
      !path ||
      !value ||
      refusedAccess(error) ||
      error === "stale"
    )
      return;
    const local = value.projects.find((p) => p.path === path);
    const activities = local?.activities ?? [];
    const incomplete = !!error || value.completeness !== "complete";
    const last = previous.current;
    const seen = new Set(activities.map((a) => activityKey(path, a)));
    const missing =
      incomplete && last?.path === path && last.epoch === value.epoch
        ? last.reports
            .filter((a) => !seen.has(activityKey(path, a)))
            .map((a) => ({ ...a, freshness: "stale" as const }))
        : [];
    const reports = [...activities, ...missing];
    const selected = { path, activities: reports };
    // Retain what both local surfaces can display. Incompatible terminals
    // remain discovery-only; the history grouping still excludes them.
    const groups = groupProjectActivity(selected, new Set(), "discovery");
    return {
      retained: error
        ? last?.path === path && last.epoch === value.epoch
          ? last
          : null
        : {
            path,
            epoch: value.epoch,
            reports: [...groups.sessions.values(), groups.unlinked].flat(),
          },
      value: missing.length
        ? {
            ...value,
            projects: local
              ? value.projects.map((p) => (p === local ? selected : p))
              : [...value.projects, selected],
          }
        : value,
    };
  }, [allowed, path, value, error]);
  useLayoutEffect(() => {
    previous.current = projection?.retained ?? null;
  }, [projection]);
  return useMemo(() => {
    if (!discovery || !path || !value) return discovery;
    if (refusedAccess(error)) return { ...discovery, value: undefined };
    // Changing observation identity retires the local prefix, not another
    // directory's independent (already freshness-bounded) discovery rows.
    return {
      ...discovery,
      value: projection?.value ?? {
        ...value,
        projects: value.projects.filter((p) => p.path !== path),
      },
    };
  }, [discovery, path, value, error, projection]);
}

export function TaskSidebar({
  client,
  workspace,
  retained,
  executionStopped = false,
  signInRequired = false,
  awaitingHistory = false,
  historyReadError,
  commandScope = "",
  taskId,
  scope,
  runs,
  snapshot,
  activeRuns,
  activeRunsFallback = [],
  activeRunsLoading = false,
  canCancel,
  canceling,
  onCancel,
  onTask,
  onScope,
  chats: listedChats,
  activeChats,
  chatActivityKnown = true,
  chatActivityLoading = false,
  chatHistoryPartial = false,
  chatHistoryMore,
  chatHistoryControls,
  conversationId,
  onConversation,
  onNewConversation,
  onSearchMessages,
  actionsUnavailable = "",
  actionCurrent = () => !actionsUnavailable,
  onConversationsChanged,
  workflows,
  workflowLinks = [],
  workflowError = false,
  workflowLoading = false,
  discovery,
  selectedWorkflow,
  onWorkflow,
  canCancelWorkflow,
  onCancelWorkflow,
}: {
  client: ServiceClient;
  workspace?: WorkspaceBootstrap;
  retained?: RetainedTaskHistory;
  executionStopped?: boolean;
  /** Access revoked (401/403): clear listed rows/actions immediately without unmounting shell. */
  signInRequired?: boolean;
  /** True while the project/history is still establishing before first history read. */
  awaitingHistory?: boolean;
  historyReadError?: string;
  /** Changes on epoch/access transitions so in-flight rename/archive/stop states reset cleanly. */
  commandScope?: string;
  taskId: string | null;
  scope: Scope | null;
  runs: readonly RunProjection[];
  snapshot?: string;
  activeRuns?: ActiveRuns;
  activeRunsFallback?: readonly Extract<
    ActiveRuns,
    { status: "complete" }
  >["runs"][number][];
  activeRunsLoading?: boolean;
  canCancel: boolean;
  canceling: Set<string>;
  onCancel: (runId: string) => void;
  onTask: (id: string, title?: string) => void;
  onScope: OpenScope;
  chats?: ChatSummary[];
  /** Independent of the displayed page, including archived/unwritten replies. */
  activeChats?: ChatSummary[];
  chatActivityKnown?: boolean;
  chatActivityLoading?: boolean;
  chatHistoryPartial?: boolean;
  /** The history's pages beyond the first: expanding Earlier (or typing a
   * filter) loads them in turn until none is left; a failed read (`error`)
   * holds the asks until Refresh clears it. */
  chatHistoryMore?: {
    hasMore: boolean;
    loading: boolean;
    error?: string;
    loadMore(): void;
  };
  chatHistoryControls?: ReactNode;
  conversationId?: string | null;
  onConversation?: (id: string) => void;
  onNewConversation?: () => void;
  onSearchMessages?: (seedQuery?: string) => void;
  /** Why rename and archive cannot be requested now (they need a live
   * authenticated execution owner); empty when they can. */
  actionsUnavailable?: string;
  actionCurrent?(): boolean;
  /** A rename or archive was accepted, or its outcome is unknown: the
   * conversation lists should be read again. */
  onConversationsChanged?: (id: string) => void;
  /** Active Cadence workflow runs; undefined until first observed. */
  workflows?: WorkflowRun[];
  workflowLinks?: { runId: string; conversationId: string }[];
  workflowError?: boolean;
  workflowLoading?: boolean;
  discovery?: ActivityListProps;
  selectedWorkflow?: string;
  onWorkflow?: (run: WorkflowRun, conversationId: string | null) => void;
  canCancelWorkflow?: CanCancelWorkflow;
  onCancelWorkflow?: (run: WorkflowRun) => Promise<void>;
}) {
  const { t, tx } = useT();
  // A filter over the history rows already listed; it reads nothing.
  const [filter, setFilter] = useState("");
  // The conversations the history leaves out, read only while they are shown.
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  // Older history beyond Today and Yesterday stays folded until expanded or filtered.
  const [earlierOpen, setEarlierOpen] = useState(false);
  const heading = useId();
  const archived = useConversationHistory(
    client,
    !signInRequired && !awaitingHistory && archivedOpen && historyOpen,
    true,
  );
  const refreshArchived = archived.refresh;
  const effectiveCommandScope = `${commandScope}:${signInRequired ? "denied" : "ok"}`;
  const commands = useConversationCommands(
    client,
    (id) => {
      refreshArchived();
      onConversationsChanged?.(id);
    },
    effectiveCommandScope,
  );

  const legacy = useLegacyTaskSidebar({
    client,
    workspace,
    retained,
    signInRequired,
    awaitingHistory,
    executionStopped,
    historyOpen,
    archivedOpen,
    filter,
    taskId,
    scope,
    runs,
    snapshot,
    activeRuns,
    activeRunsFallback,
    canCancel,
    canceling,
    onCancel,
    onTask,
    onScope,
  });

  const [stopping, setStopping] = useState<Set<string>>(() => new Set());
  const [stoppingScope, setStoppingScope] = useState(effectiveCommandScope);
  const stoppingGen = useRef(0);
  if (stoppingScope !== effectiveCommandScope) {
    stoppingGen.current++;
    setStoppingScope(effectiveCommandScope);
    if (stopping.size) setStopping(new Set());
  }

  const projection = useSidebarProjection({
    signInRequired,
    awaitingHistory,
    executionStopped,
    historyReadError,
    listedChats,
    archivedEntries: archived.entries,
    archivedError: archived.error,
    archivedHasMore: archived.hasMore,
    archivedOpen,
    activeChats,
    chatActivityKnown,
    chatActivityLoading,
    chatHistoryPartial,
    workflows,
    workflowLinks,
    workflowError,
    workflowLoading,
    activeRuns,
    activeRunsLoading,
    discovery,
    filter,
    legacy,
  });

  const handleStopWorkflow = onCancelWorkflow
    ? (run: WorkflowRun) => {
        if (stopping.has(run.id) || !canCancelWorkflow?.(run)) return;
        const ticket = stoppingGen.current;
        setStopping((value) => new Set(value).add(run.id));
        void onCancelWorkflow(run).finally(() => {
          if (stoppingGen.current !== ticket) return;
          setStopping((value) => {
            const next = new Set(value);
            next.delete(run.id);
            return next;
          });
        });
      }
    : undefined;

  const workflowRow = (run: WorkflowRun) =>
    renderWorkflowSidebarRow({
      t,
      run,
      conversationId: projection.links.get(run.id) ?? null,
      selectedWorkflow,
      stopping: stopping.has(run.id),
      canCancelWorkflow,
      onWorkflow,
      onStopWorkflow: handleStopWorkflow,
    });

  const reportRow = (a: Activity) =>
    projection.project &&
    discovery && (
      <ActivityRow
        key={activityKey(projection.project, a)}
        grouped
        path={projection.project}
        activity={a}
        opening={discovery.opening}
        onOpen={discovery.onOpen}
      />
    );

  const chatRow = (id: string, chat?: ChatSummary) =>
    renderConversationSidebarRow({
      t,
      tx,
      id,
      chat,
      conversationId,
      flows: projection.linked.get(id),
      reports: projection.discovered.get(id),
      pinned: projection.pinned.has(id),
      busyLive: projection.pinned.has(id) && projection.isPinnedLive(id),
      replying: projection.replying.has(id),
      project: projection.project,
      discovery,
      commands,
      actionsUnavailable,
      actionCurrent,
      selectedWorkflow,
      stoppingIds: stopping,
      canCancelWorkflow,
      onConversation,
      onWorkflow,
      onStopWorkflow: handleStopWorkflow,
    });

  const earlierExpanded = earlierOpen || filter.trim().length > 0;
  const historyMore =
    historyOpen && !archivedOpen ? chatHistoryMore : undefined;
  const hasMore = historyMore?.hasMore;
  const loadingMore = historyMore?.loading;
  const failed = !!historyMore?.error;
  const loadMore = historyMore?.loadMore;
  // Earlier stays folded until expanded or filtered; once it is, every page
  // it has not shown yet is read in turn, so a filter can reach all of it. A
  // failed read stops the asks (its statement has its own way back); when a
  // refresh clears it, the asks resume from where the list stopped.
  useEffect(() => {
    if (!earlierExpanded || !hasMore || loadingMore || failed) return;
    loadMore?.();
  }, [earlierExpanded, hasMore, loadingMore, failed, loadMore]);

  const {
    summaries,
    unlinked,
    represented,
    unlinkedReports,
    unlinkedCount,
    unlinkedCurrent,
    pinned,
    pastChats,
    shownPinned,
    shownChats,
    todayChats,
    yesterdayChats,
    earlierChats,
    countKnown,
    count,
    collapsedActive,
    collapsedLive,
    hasFilterable,
    degradedReasons,
  } = projection;
  return (
    <aside className="panel panel-left lp-panel">
      {legacy.runStripSlot}
      <ConversationActions
        disabled={signInRequired || awaitingHistory}
        onConversation={onNewConversation}
      />
      {/* One unified history section: running conversations stay pinned at the
          top of Today rather than floating above the history heading. */}
      <section className="lp-section grow" aria-labelledby={heading}>
        <div className="lp-section-body">
          <header className="lp-section-header">
            <button
              type="button"
              className="lp-section-heading"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen(!historyOpen)}
            >
              {historyOpen ? (
                <FiChevronDown aria-hidden="true" />
              ) : (
                <FiChevronRight aria-hidden="true" />
              )}
              <span className="lp-section-title" id={heading}>
                {t(
                  archivedOpen
                    ? "Archived conversations"
                    : "Conversation history",
                )}
              </span>
              {!historyOpen && collapsedActive > 0 && (
                <span
                  role="img"
                  className={`lp-live-pill${collapsedLive ? "" : " stale"}`}
                  title={
                    collapsedLive
                      ? t("{count} running", { count: collapsedActive })
                      : t("Status out of date")
                  }
                  aria-label={
                    collapsedLive
                      ? t("{count} running", { count: collapsedActive })
                      : t("Status out of date")
                  }
                >
                  <span
                    className={`status-dot ${collapsedLive ? "live" : "busy"}`}
                    aria-hidden="true"
                  />
                  {collapsedActive}
                </span>
              )}
              {count && <span className="lp-count">{count}</span>}
            </button>
            {onSearchMessages && (
              <button
                type="button"
                className="lp-section-action"
                disabled={signInRequired || awaitingHistory}
                title={t("Search all messages")}
                aria-label={t("Search all messages")}
                onClick={() => onSearchMessages()}
              >
                <FiSearch aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="lp-section-action"
              disabled={signInRequired || awaitingHistory}
              aria-pressed={archivedOpen}
              title={t(archivedOpen ? "Back to history" : "Show archived")}
              aria-label={t(archivedOpen ? "Back to history" : "Show archived")}
              onClick={() => {
                setHistoryOpen(true);
                setArchivedOpen(!archivedOpen);
              }}
            >
              <FiArchive aria-hidden="true" />
            </button>
          </header>
          {!signInRequired &&
            !awaitingHistory &&
            historyOpen &&
            archivedOpen && (
              <ArchivedList
                list={archived}
                onBack={() => setArchivedOpen(false)}
                row={(chat) => chatRow(chat.id, chat)}
              />
            )}
          <nav
            aria-label={t("Tasks")}
            className="task-list"
            hidden={!historyOpen || archivedOpen}
          >
            {degradedReasons.length > 0 && (
              <details className="lp-degraded">
                <summary>
                  <span className="status-dot busy" aria-hidden="true" />
                  <span>{t("Status out of date")}</span>
                  <FiChevronRight
                    className="lp-degraded-chevron"
                    aria-hidden="true"
                  />
                </summary>
                <div className="lp-degraded-body">
                  {degradedReasons.map((reason) => (
                    <p key={reason} className="panel-hint">
                      {reason}
                    </p>
                  ))}
                </div>
              </details>
            )}
            {signInRequired ? (
              <p className="panel-empty" role="status">
                {t("Sign-in required")}
              </p>
            ) : awaitingHistory ? (
              historyReadError ? (
                <p className="panel-empty" role="status">
                  {t(
                    "Conversation history could not be read; this is not an empty history.",
                  )}
                </p>
              ) : (
                <p className="quiet-loading" role="status">
                  <span className="working-spin" aria-hidden="true" />
                  <span className="visually-hidden">
                    {t("Reading conversation history…")}
                  </span>
                </p>
              )
            ) : (
              <>
                {hasFilterable && (
                  <label className="lp-filter">
                    <FiSearch aria-hidden="true" />
                    <input
                      type="search"
                      value={filter}
                      placeholder={t("Filter conversations…")}
                      aria-label={t("Filter conversations…")}
                      onChange={(event) => setFilter(event.target.value)}
                    />
                    {filter && (
                      <button
                        type="button"
                        className="lp-filter-clear"
                        title={t("Clear filter")}
                        aria-label={t("Clear filter")}
                        onClick={() => setFilter("")}
                      >
                        <FiX aria-hidden="true" />
                      </button>
                    )}
                  </label>
                )}
                {unlinkedCount > 0 && (
                  <details className="history-unlinked">
                    <summary>
                      <span
                        className={`status-dot ${unlinkedCurrent ? "live" : "busy"}`}
                        role="img"
                        aria-label={
                          unlinkedCurrent
                            ? t("Working")
                            : t("Status out of date")
                        }
                      />
                      {t("Unattributed work")} · {unlinkedCount}
                    </summary>
                    {unlinked.map(workflowRow)}
                    {unlinkedReports.map(reportRow)}
                  </details>
                )}
                {legacy.activeRunsSlot}
                {renderChatHistoryGroups({
                  t,
                  shownPinned,
                  todayChats,
                  yesterdayChats,
                  earlierChats,
                  earlierExpanded,
                  loadingMore,
                  summaries,
                  renderRow: chatRow,
                  onToggleEarlier: () => setEarlierOpen((open) => !open),
                })}
                {legacy.recordedTasksSlot}
                {shownPinned.length === 0 &&
                  shownChats.length === 0 &&
                  legacy.shownTasksCount === 0 &&
                  hasFilterable &&
                  // While a page is still being read its own line says so; the
                  // statement is for pages that remain unread and are not searched.
                  (!historyMore || (hasMore && !loadingMore)) && (
                    <p className="panel-hint" role="status">
                      {t(
                        "No listed conversation matches; pages not loaded are not searched.",
                      )}
                    </p>
                  )}
                {shownPinned.length === 0 &&
                  shownChats.length === 0 &&
                  legacy.shownTasksCount === 0 &&
                  hasFilterable &&
                  Boolean(filter.trim()) &&
                  Boolean(historyMore) &&
                  !hasMore &&
                  !loadingMore && (
                    <p className="panel-hint" role="status">
                      {t("No matching conversations.")}
                    </p>
                  )}
                {shownPinned.length === 0 &&
                  shownChats.length === 0 &&
                  legacy.shownTasksCount === 0 &&
                  hasFilterable &&
                  Boolean(filter.trim()) &&
                  onSearchMessages && (
                    <button
                      type="button"
                      className="ghost lp-filter-fulltext"
                      onClick={() => onSearchMessages(filter.trim())}
                    >
                      <FiSearch aria-hidden="true" />
                      <span>
                        {t("Search all messages for “{query}”", {
                          query: filter.trim(),
                        })}
                      </span>
                    </button>
                  )}
                {countKnown &&
                  legacy.tasksPageLoaded &&
                  legacy.historyCount === 0 &&
                  pastChats.length === 0 &&
                  !pinned.size &&
                  !unlinkedCount &&
                  !legacy.activeRunCount &&
                  !chatHistoryPartial && (
                    <p className="panel-hint">{t("No conversations yet.")}</p>
                  )}
                {chatHistoryControls}
                {legacy.pagerSlot}
              </>
            )}
          </nav>
          {legacy.orphanConversationsSlot}
        </div>
      </section>
      {!signInRequired && discovery && (
        <ActivityList
          {...discovery}
          represented={awaitingHistory ? undefined : represented}
          awaitingHistory={awaitingHistory}
        />
      )}
    </aside>
  );
}
