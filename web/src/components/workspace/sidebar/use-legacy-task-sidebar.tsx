/* Adapted from pi-web-ui LeftPanel.tsx nested run/subagent navigation rows.
 * MIT (c) 2026 xing-shuyin. Readonly legacy task history slots for TaskSidebar. */
import { type ReactNode, useState } from "react";
import {
  FiChevronDown,
  FiChevronRight,
  FiCpu,
  FiMessageSquare,
  FiSquare,
} from "react-icons/fi";
import type { RetainedTaskHistory } from "../../../client/use-retained-task-workspace";
import { usePage } from "../../../history/use-page";
import { useT } from "../../../i18n/locale";
import { buildNavigationRows } from "../../../navigation/assignment-rows";
import { matchesFilter } from "../../../navigation/time-groups";
import type {
  ActiveRuns,
  ListRequest,
  RunProjection,
  Scope,
  ServiceClient,
  WorkspaceBootstrap,
} from "../../../types";
import { PageControls } from "../../history/PageControls";

export type OpenScope = (
  scope: Scope,
  snapshot?: string,
  label?: string,
) => void;

export function ConversationTree({
  runs,
  scope,
  snapshot,
  onScope,
}: {
  runs: readonly RunProjection[];
  scope: Scope | null;
  snapshot?: string;
  onScope: OpenScope;
}) {
  const { t, tx } = useT();
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const rows = buildNavigationRows(
    runs.map((r) => ({
      id: r.childRunId ?? r.runId,
      parentId: r.childRunId ? r.runId : null,
      label: r.childRunId
        ? (r.assignmentId ?? t("Subagent"))
        : tx(r.admission.kind),
      active: r.lifecycle !== "settled",
      failed: r.outcome === "failed",
      unknown: r.outcome === "unknown",
    })),
    collapsed,
  );
  return (
    <nav className="conversation-tree" aria-label={t("Runs and assignments")}>
      {rows.map((row) => {
        const projection = runs.find(
          (r) => (r.childRunId ?? r.runId) === row.c.id,
        );
        const kind = projection?.childRunId ? "child" : "run";
        // Historical lifecycle is not the current active roster. Preserve the
        // recorded outcome (including canceled/partial/unknown), never infer PASS.
        const state = projection?.outcome ?? projection?.lifecycle ?? "unknown";
        const selected = scope?.kind === kind && scope.id === row.c.id;
        return (
          <div
            className="ep-row"
            key={row.c.id}
            style={{ paddingInlineStart: `${row.depth * 14}px` }}
          >
            {row.hasKids ? (
              <button
                type="button"
                className="ep-toggle"
                aria-label={t("Toggle assignments")}
                aria-expanded={!row.isCollapsed}
                onClick={() =>
                  setCollapsed((previous) => {
                    const next = new Set(previous);
                    if (next.has(row.c.id)) next.delete(row.c.id);
                    else next.add(row.c.id);
                    return next;
                  })
                }
              >
                {row.isCollapsed ? (
                  <FiChevronRight aria-hidden="true" />
                ) : (
                  <FiChevronDown aria-hidden="true" />
                )}
              </button>
            ) : (
              <span className="ep-toggle-spacer" aria-hidden="true" />
            )}
            <button
              type="button"
              className={`session-item${selected ? " active" : ""}`}
              aria-current={selected ? "true" : undefined}
              title={`${row.c.label} · ${row.c.id}`}
              onClick={() =>
                onScope({ kind, id: row.c.id }, snapshot, row.c.label)
              }
            >
              <span className="session-icon">
                {kind === "child" ? (
                  <FiCpu aria-hidden="true" />
                ) : (
                  <FiMessageSquare aria-hidden="true" />
                )}
              </span>
              <span className="session-info">
                <span className="session-title">{row.c.label}</span>
                {kind === "child" && (
                  <span className="session-sub">{t("Subagent")}</span>
                )}
                {row.isCollapsed && (
                  <span className="session-sub session-outcome">
                    {`${t("{count} descendants", { count: row.descendantCount })}${row.hasFailure ? t(" / failed child") : ""}${row.hasUnknown ? t(" / unknown child") : ""}`}
                  </span>
                )}
              </span>
              <span className={`ep-state ${state}`}>{tx(state)}</span>
            </button>
          </div>
        );
      })}
    </nav>
  );
}

function RetainedConversations({
  pager,
  scope,
  onScope,
  exclude,
}: {
  pager: ReturnType<typeof usePage>;
  exclude: string[];
  scope: Scope | null;
  onScope: OpenScope;
}) {
  const { t } = useT();
  const page = pager.page;
  return (
    <div className="retained-conversations">
      {page && !("kind" in page) && (
        <>
          <ConversationTree
            runs={page.records.flatMap((r) =>
              r.kind === "run" && !exclude.includes(r.projection.runId)
                ? [r.projection]
                : [],
            )}
            scope={scope}
            snapshot={page.request.snapshotSeq ?? undefined}
            onScope={onScope}
          />
          {page.records.length === 0 && (
            <p className="panel-hint">
              {t("No recorded conversations on this page.")}
            </p>
          )}
        </>
      )}
      <PageControls pager={pager} compact />
    </div>
  );
}

export function useLegacyTaskSidebar({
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
}: {
  client: ServiceClient;
  workspace?: WorkspaceBootstrap;
  retained?: RetainedTaskHistory;
  signInRequired: boolean;
  awaitingHistory: boolean;
  executionStopped: boolean;
  historyOpen: boolean;
  archivedOpen: boolean;
  filter: string;
  taskId: string | null;
  scope: Scope | null;
  runs: readonly RunProjection[];
  snapshot?: string;
  activeRuns?: ActiveRuns;
  activeRunsFallback: readonly Extract<
    ActiveRuns,
    { status: "complete" }
  >["runs"][number][];
  canCancel: boolean;
  canceling: Set<string>;
  onCancel: (runId: string) => void;
  onTask: (id: string, title?: string) => void;
  onScope: OpenScope;
}) {
  const { t, tx } = useT();
  const historyWorkspace =
    signInRequired || awaitingHistory
      ? undefined
      : (retained?.workspace ?? workspace);
  const historyClient = retained?.client ?? client;
  const request: ListRequest | null = historyWorkspace
    ? {
        reader: "tasks",
        storeId: historyWorkspace.storeId,
        scope: { kind: "workspace", id: historyWorkspace.workspaceId },
        snapshotSeq: retained?.workspace.committedSeq ?? null,
        after: null,
        limit: 50,
      }
    : null;
  const tasks = usePage(historyClient, request);
  // Keep the retained read/Back stack in one stable owner when the selected task
  // moves from the running group into history, or a section is folded.
  const conversationPager = usePage(
    historyClient,
    taskId && request && historyWorkspace
      ? {
          ...request,
          reader: "runs",
          scope: { kind: "task", id: taskId },
          snapshotSeq: snapshot ?? historyWorkspace.committedSeq,
        }
      : null,
  );
  const records =
    tasks.page && !("kind" in tasks.page)
      ? tasks.page.records.flatMap((r) => (r.kind === "task" ? [r] : []))
      : [];
  const active =
    !executionStopped && activeRuns?.status === "complete"
      ? activeRuns.runs
      : [];
  const history = records.filter(
    (r) => !active.some((a) => a.taskId === r.owner.taskId),
  );
  const shownTasks = history.filter((r) => matchesFilter(r.goal, filter));
  const page = tasks.page && !("kind" in tasks.page) ? tasks.page : undefined;
  const activeTaskCount = new Set(active.map((run) => run.taskId)).size;

  const conversations: ReactNode = taskId && (
    <section
      className="task-conversations"
      aria-label={t("Task conversations")}
    >
      <h3>{t("Task conversations")}</h3>
      <RetainedConversations
        key={taskId}
        pager={conversationPager}
        scope={scope}
        onScope={onScope}
        exclude={active.map((run) => run.runId)}
      />
    </section>
  );

  const runStripSlot: ReactNode =
    !signInRequired && awaitingHistory && activeRunsFallback.length > 0 ? (
      <section
        className="run-strip"
        aria-label={t("Execution and cancellation")}
      >
        {activeRunsFallback.map((r) => (
          <div className="run-strip-row" key={r.runId}>
            <span className="status-dot busy" aria-hidden="true" />
            <span className="run-strip-label">
              {tx(r.kind)} {r.runId} · {tx(r.stage)}
            </span>
            <button type="button" onClick={() => onTask(r.taskId)}>
              {t("Open active task")}
            </button>
            <button
              type="button"
              className="danger"
              disabled={!canCancel || canceling.has(r.runId)}
              onClick={() => onCancel(r.runId)}
            >
              <FiSquare aria-hidden="true" />
              {t("Cancel run — request stop")}
            </button>
          </div>
        ))}
      </section>
    ) : null;

  const activeRunsSlot: ReactNode = active.map((run) => {
    const title = records.find((r) => r.owner.taskId === run.taskId)?.goal;
    return (
      <div key={run.runId} className="conversation-group">
        <button
          type="button"
          className={`session-item${taskId === run.taskId && scope?.kind === "task" ? " active" : ""}`}
          onClick={() => onTask(run.taskId, title)}
          title={run.runId}
        >
          <span
            className="status-dot live"
            role="img"
            aria-label={t("Working")}
          />
          <span className="session-info">
            <span className="session-title">
              {title ?? t("Task {id}", { id: run.taskId.slice(0, 8) })}
            </span>
            <span className="session-sub">
              {tx(run.kind)} · {run.runId.slice(0, 8)}
            </span>
          </span>
        </button>
        <button
          type="button"
          className="conversation-stop"
          disabled={!canCancel || canceling.has(run.runId)}
          onClick={() => onCancel(run.runId)}
        >
          <FiSquare aria-hidden="true" />
          {t("Cancel run — request stop")}
        </button>
        {taskId === run.taskId && (
          <ConversationTree
            runs={runs.filter((r) => r.runId === run.runId)}
            scope={scope}
            onScope={onScope}
          />
        )}
      </div>
    );
  });

  const recordedTasksSlot: ReactNode = (
    <>
      {shownTasks.length > 0 && <h3 className="lp-time-label">{t("Tasks")}</h3>}
      {shownTasks.map((r) => (
        <div key={r.owner.taskId}>
          <button
            type="button"
            className={`session-item${r.owner.taskId === taskId && scope?.kind === "task" ? " active" : ""}`}
            aria-current={
              r.owner.taskId === taskId && scope?.kind === "task"
                ? "true"
                : undefined
            }
            title={r.goal}
            onClick={() => onTask(r.owner.taskId, r.goal)}
          >
            <span className="session-icon">
              <FiMessageSquare aria-hidden="true" />
            </span>
            <span className="session-info">
              <span className="session-title">{r.goal}</span>
              <span className="session-sub">
                {t("Task {id}", { id: r.owner.taskId.slice(0, 8) })}
              </span>
            </span>
          </button>
          {r.owner.taskId === taskId && conversations}
        </div>
      ))}
    </>
  );

  const pagerSlot: ReactNode = historyWorkspace ? (
    <PageControls pager={tasks} compact hideRefresh />
  ) : null;

  const orphanConversationsSlot: ReactNode =
    !signInRequired &&
    !awaitingHistory &&
    historyOpen &&
    !archivedOpen &&
    !shownTasks.some((r) => r.owner.taskId === taskId)
      ? conversations
      : null;

  return {
    historyCount: history.length,
    shownTasksCount: shownTasks.length,
    activeRunCount: active.length,
    activeTaskCount,
    tasksPageLoaded: !historyWorkspace || !!page,
    tasksCountKnown: !historyWorkspace || (!!page && !tasks.error),
    tasksPartial: tasks.canPrevious || !!page?.next,
    runStripSlot,
    activeRunsSlot,
    recordedTasksSlot,
    pagerSlot,
    orphanConversationsSlot,
  };
}
