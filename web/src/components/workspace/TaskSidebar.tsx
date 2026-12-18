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
  FiSquare,
  FiX,
} from "react-icons/fi";
import type { Activity } from "../../../../src/service/contracts/activity.ts";
import type { ChatSummary } from "../../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../../src/service/contracts/workflow.ts";
import { unsettled } from "../../client/conversation-reader";
import { refusedAccess } from "../../client/observation-read";
import { useConversationHistory } from "../../client/use-conversation-history";
import type { RetainedTaskHistory } from "../../client/use-retained-task-workspace";
import { useT } from "../../i18n/locale";
import { groupByTime, matchesFilter } from "../../navigation/time-groups";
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
  SessionWorkDetails,
} from "./ActivityList";
import { ConversationActions } from "./ConversationActions";
import {
  ArchivedList,
  ConversationRow,
  useConversationCommands,
} from "./ConversationRow";
import { renderChatHistoryGroups } from "./sidebar/ChatHistoryGroups";
import {
  ConversationTree,
  type OpenScope,
  useLegacyTaskSidebar,
} from "./sidebar/use-legacy-task-sidebar";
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
  onSearchMessages?: () => void;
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
  // Page order and last-write time change during work. Pin by session identity,
  // not by phase/mtime or by which of several associated runs was seen last.
  const chats = signInRequired || awaitingHistory ? [] : (listedChats ?? []);
  const summaries = new Map(
    [...chats, ...(archived.entries ?? []), ...(activeChats ?? [])].map(
      (chat) => [chat.id, chat],
    ),
  );
  // The owner keeps a reply on its roster through cleanup, even after its
  // result is recorded. Consult page hints only before the first roster read.
  const liveChats =
    executionStopped || signInRequired || awaitingHistory
      ? []
      : (activeChats ??
        [...summaries.values()].filter(
          (chat) => chat.live || unsettled(chat.status),
        ));
  const replying = new Set(liveChats.map((chat) => chat.id));
  const links = new Map(
    workflowLinks.map((link) => [link.runId, link.conversationId]),
  );
  const linked = new Map<string, WorkflowRun[]>();
  const unlinked: WorkflowRun[] = [];
  const roster =
    executionStopped || signInRequired || awaitingHistory
      ? []
      : (workflows ?? []);
  for (const run of [...roster].sort((a, b) => a.id.localeCompare(b.id))) {
    const parent = links.get(run.id);
    if (parent) {
      const group = linked.get(parent) ?? [];
      group.push(run);
      linked.set(parent, group);
    } else unlinked.push(run);
  }
  const project = discovery?.project;
  const represented = new Set<string>();
  if (project) {
    for (const run of roster)
      represented.add(
        activityKey(project, {
          source: "workflow",
          id: run.id,
          epoch: run.epoch,
        }),
      );
    for (const chat of liveChats)
      if (chat.live)
        represented.add(
          activityKey(project, {
            source: "turn",
            id: chat.live.commandId,
            epoch: chat.live.epoch,
          }),
        );
  }
  const { sessions: discovered, unlinked: unlinkedReports } =
    groupProjectActivity(
      discovery?.value?.projects.find((p) => p.path === project),
      represented,
    );
  const unlinkedCount = unlinked.length + unlinkedReports.length;
  const unlinkedCurrent =
    (unlinked.length > 0 && !workflowError) ||
    (!discovery?.error &&
      unlinkedReports.some((a) => a.freshness === "current"));
  const pinned = new Set([...replying, ...linked.keys(), ...discovered.keys()]);
  // Stable first-observed tie-breaker for concurrent work that carries no
  // immutable start timestamp (e.g. terminal-only reports or older owners).
  const pinnedOrder = useRef<{ seq: number; seen: Map<string, number> }>({
    seq: 0,
    seen: new Map(),
  });
  const pinnedSignature = [...pinned].sort().join(",");
  useLayoutEffect(() => {
    const current = new Set(pinnedSignature ? pinnedSignature.split(",") : []);
    const { seen } = pinnedOrder.current;
    for (const id of [...seen.keys()]) {
      if (!current.has(id)) seen.delete(id);
    }
    for (const id of current) {
      if (!seen.has(id)) seen.set(id, ++pinnedOrder.current.seq);
    }
  }, [pinnedSignature]);
  const activeStartedAt = (id: string) => {
    let latest = summaries.get(id)?.live?.startedAt ?? 0;
    for (const run of linked.get(id) ?? []) {
      const at = run.diagnostics?.acceptedAt ?? 0;
      if (at > latest) latest = at;
    }
    return latest;
  };
  const orderedPinned = [...pinned].sort((a, b) => {
    const diff = activeStartedAt(b) - activeStartedAt(a);
    if (diff !== 0) return diff;
    const seenDiff =
      (pinnedOrder.current.seen.get(b) ?? 0) -
      (pinnedOrder.current.seen.get(a) ?? 0);
    if (seenDiff !== 0) return seenDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const isPinnedLive = (id: string) => {
    const flows = linked.get(id);
    const reports = discovered.get(id);
    return (
      (replying.has(id) && chatActivityKnown) ||
      (!!flows && !workflowError) ||
      (!discovery?.error && !!reports?.some((a) => a.freshness === "current"))
    );
  };
  const pastChats = chats.filter((chat) => !pinned.has(chat.id));
  const activityKnown =
    executionStopped ||
    (chatActivityKnown && !workflowError && activeRuns?.status === "complete");
  const workflowRow = (run: WorkflowRun) => {
    const identity = `${run.goal} · ${run.id}`;
    const stop = t("Cancel workflow — request stop");
    const stopUnavailable = stopping.has(run.id)
      ? t("In progress…")
      : !canCancelWorkflow?.(run)
        ? t("Viewer access not confirmed")
        : undefined;
    return (
      <div key={run.id} className="history-run">
        <button
          type="button"
          className={`session-item${selectedWorkflow === run.id ? " active" : ""}`}
          aria-current={selectedWorkflow === run.id ? "true" : undefined}
          onClick={() => onWorkflow?.(run, links.get(run.id) ?? null)}
          title={`${t("Open workflow details")} · ${identity}`}
        >
          <span className="session-info">
            <span className="session-title">{run.goal}</span>
            <span className="session-sub">
              {t("Workflow")} · {run.id.slice(0, 8)}
            </span>
          </span>
          <FiChevronRight aria-hidden="true" />
        </button>
        {onCancelWorkflow && (
          <button
            type="button"
            className="conversation-stop"
            aria-label={`${stop} · ${identity}`}
            disabled={!!stopUnavailable}
            title={stopUnavailable}
            aria-description={stopUnavailable}
            onClick={() => {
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
            }}
          >
            <FiSquare aria-hidden="true" />
            {stop}
          </button>
        )}
      </div>
    );
  };
  const reportRow = (a: Activity) =>
    project &&
    discovery && (
      <ActivityRow
        key={activityKey(project, a)}
        grouped
        path={project}
        activity={a}
        opening={discovery.opening}
        onOpen={discovery.onOpen}
      />
    );
  const chatRow = (id: string, chat?: ChatSummary) => {
    const flows = linked.get(id);
    const reports = discovered.get(id);
    const workCount = (flows?.length ?? 0) + (reports?.length ?? 0);
    const details = reports
      ? !flows && reports.every((a) => a.source === "terminal")
        ? t("Terminal turn (read-only)")
        : t("Details")
      : t("Open workflow details");
    const busy = pinned.has(id);
    const status = chat?.status;
    const staleReply = unsettled(status) && !replying.has(id);
    const busyLive = busy && isPinnedLive(id);
    const activityLabel = busy
      ? busyLive
        ? t("Working")
        : t("Status out of date")
      : undefined;
    const activityState = busy
      ? busyLive
        ? ("live" as const)
        : ("stale" as const)
      : undefined;
    const showActions = !!chat && !replying.has(id) && !unsettled(status);
    const label = chat ?? {
      id,
      title: t("Conversation {id}", { id }),
    };
    return (
      <div
        key={id}
        className={workCount ? "history-entry has-workflows" : "history-entry"}
      >
        <ConversationRow
          chat={label}
          selected={id === conversationId}
          activityLabel={activityLabel}
          activityState={activityState}
          state={
            staleReply
              ? t("Not read yet")
              : status && status !== "completed" && !unsettled(status)
                ? tx(status)
                : ""
          }
          tone={staleReply ? "unknown" : status}
          onOpen={() => {
            if (!chat && reports && project && discovery) {
              if (!discovery.opening) discovery.onOpen(project, reports[0]);
            } else onConversation?.(id);
          }}
          row={commands.states.get(id)}
          unavailable={actionsUnavailable}
          onArchive={
            showActions
              ? (value) => {
                  if (actionCurrent()) commands.archive(id, value);
                }
              : undefined
          }
          onRename={
            showActions && !chat?.archived
              ? (name) => {
                  if (actionCurrent()) commands.rename(id, name);
                }
              : undefined
          }
        />
        {workCount > 0 && (
          <SessionWorkDetails
            label={details}
            title={label.title}
            count={workCount}
          >
            {flows?.map(workflowRow)}
            {reports?.map(reportRow)}
          </SessionWorkDetails>
        )}
      </div>
    );
  };
  const shownPinned = orderedPinned.filter((id) => {
    const title = summaries.get(id)?.title ?? t("Conversation {id}", { id });
    return matchesFilter(title, filter);
  });
  const shownChats = pastChats.filter((chat) =>
    matchesFilter(chat.title, filter),
  );
  const timeGroups = groupByTime(shownChats, (chat) => chat.updatedAt);
  const todayChats = timeGroups.find((g) => g.key === "today")?.items ?? [];
  const yesterdayChats =
    timeGroups.find((g) => g.key === "yesterday")?.items ?? [];
  const earlierChats = timeGroups.find((g) => g.key === "earlier")?.items ?? [];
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
  const countKnown =
    activityKnown &&
    (!discovery ||
      (!discovery.error && discovery.value?.completeness === "complete")) &&
    (archivedOpen
      ? !!archived.entries && !archived.error
      : !!listedChats && legacy.tasksCountKnown);
  const total = archivedOpen
    ? (archived.entries ?? []).length
    : pastChats.length + legacy.historyCount + legacy.activeTaskCount;
  const partial = archivedOpen
    ? archived.hasMore || legacy.tasksPartial || chatHistoryPartial
    : legacy.tasksPartial || chatHistoryPartial;
  const count = countKnown
    ? `${(archivedOpen ? 0 : pinned.size) + total}${partial ? "+" : ""}`
    : "";
  const collapsedActive = pinned.size + unlinkedCount + legacy.activeRunCount;
  const collapsedLive =
    orderedPinned.some(isPinnedLive) ||
    unlinkedCurrent ||
    legacy.activeRunCount > 0;
  const hasFilterable =
    !signInRequired &&
    !awaitingHistory &&
    (pinned.size > 0 || pastChats.length > 0 || legacy.historyCount > 0);
  const degradedReasons = signInRequired
    ? []
    : awaitingHistory
      ? !executionStopped && historyReadError
        ? [
            t(
              "Activity list may be incomplete; work not shown here may still be running.",
            ),
          ]
        : []
      : [
          !executionStopped &&
            !activeRunsLoading &&
            activeRuns?.status !== "complete" &&
            t("Active runs unavailable; missing work may still be running."),
          !executionStopped &&
            !workflowLoading &&
            workflowError &&
            t("Workflow activity unavailable; work may still be running."),
          !executionStopped &&
            !chatActivityLoading &&
            !chatActivityKnown &&
            t("Conversation activity unavailable."),
        ].filter((item): item is string => typeof item === "string");
  return (
    <aside className="panel panel-left lp-panel">
      {!signInRequired && discovery && (
        <ActivityList
          {...discovery}
          represented={awaitingHistory ? undefined : represented}
          awaitingHistory={awaitingHistory}
        />
      )}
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
                onClick={onSearchMessages}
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
              <p className="panel-empty" role="status">
                {historyReadError
                  ? t(
                      "Conversation history could not be read; this is not an empty history.",
                    )
                  : t("Reading conversation history…")}
              </p>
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
    </aside>
  );
}
