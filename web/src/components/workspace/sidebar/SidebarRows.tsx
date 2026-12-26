/** Pure row renderers for workflows and conversations inside `TaskSidebar`
 * (render functions rather than wrapper components so element-tree probes see
 * `ConversationRow` directly with zero extra wrapper fibers). */
import type { ReactNode } from "react";
import { FiChevronRight, FiSquare } from "react-icons/fi";
import type { Activity } from "../../../../../src/service/contracts/activity.ts";
import type { ChatSummary } from "../../../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import { unsettled } from "../../../client/conversation-reader";
import type { Translator } from "../../../i18n/locale";
import { activityKey } from "../../../navigation/project-activity";
import {
  type ActivityListProps,
  ActivityRow,
  SessionWorkDetails,
} from "../ActivityList";
import {
  ConversationRow,
  type useConversationCommands,
} from "../ConversationRow";
import type { CanCancelWorkflow } from "../WorkflowPanel";

export function renderWorkflowSidebarRow({
  t,
  run,
  selectedWorkflow,
  workflowDetails,
  stopping,
  canCancelWorkflow,
  onWorkflow,
  onStopWorkflow,
}: {
  t: Translator["t"];
  run: WorkflowRun;
  selectedWorkflow?: string;
  workflowDetails?: ReactNode;
  stopping: boolean;
  canCancelWorkflow?: CanCancelWorkflow;
  onWorkflow?(run: WorkflowRun): void;
  onStopWorkflow?(run: WorkflowRun): void;
}) {
  const identity = `${run.goal} · ${run.id}`;
  const expanded = selectedWorkflow === run.id;
  const stop = t("Cancel workflow — request stop");
  const stopUnavailable = stopping
    ? t("In progress…")
    : !canCancelWorkflow?.(run)
      ? t("Viewer access not confirmed")
      : undefined;
  return (
    <div key={run.id} className="history-run">
      <button
        type="button"
        className={`session-item${expanded ? " active" : ""}`}
        aria-expanded={expanded}
        onClick={() => onWorkflow?.(run)}
        title={`${expanded ? t("Hide workflow progress") : t("Show workflow progress")} · ${identity}`}
      >
        <span className="session-info">
          <span className="session-title">{run.goal}</span>
          <span className="session-sub">
            {t("Workflow")} · {run.id.slice(0, 8)}
          </span>
        </span>
        <FiChevronRight aria-hidden="true" />
      </button>
      {expanded && workflowDetails}
      {!expanded && onStopWorkflow && (
        <button
          type="button"
          className="conversation-stop"
          aria-label={`${stop} · ${identity}`}
          disabled={!!stopUnavailable}
          title={stopUnavailable}
          aria-description={stopUnavailable}
          onClick={() => onStopWorkflow(run)}
        >
          <FiSquare aria-hidden="true" />
          {stop}
        </button>
      )}
    </div>
  );
}

export function renderConversationSidebarRow({
  displayTitle,
  waiting,
  unread,
  favorite,
  onFavorite,
  t,
  tx,
  id,
  chat,
  conversationId,
  flows,
  reports,
  pinned,
  busyLive,
  replying,
  project,
  discovery,
  commands,
  actionsUnavailable,
  actionCurrent,
  selectedWorkflow,
  workflowDetails,
  stoppingIds,
  canCancelWorkflow,
  onConversation,
  onWorkflow,
  onStopWorkflow,
}: {
  t: Translator["t"];
  tx: Translator["tx"];
  id: string;
  chat?: ChatSummary;
  displayTitle?: string;
  waiting: boolean;
  unread: boolean;
  favorite: boolean;
  onFavorite?(): void;
  conversationId?: string | null;
  flows?: readonly WorkflowRun[];
  reports?: readonly Activity[];
  pinned: boolean;
  busyLive: boolean;
  replying: boolean;
  project?: string;
  discovery?: ActivityListProps;
  commands: ReturnType<typeof useConversationCommands>;
  actionsUnavailable: string;
  actionCurrent(): boolean;
  selectedWorkflow?: string;
  workflowDetails?: ReactNode;
  stoppingIds: ReadonlySet<string>;
  canCancelWorkflow?: CanCancelWorkflow;
  onConversation?(id: string): void;
  onWorkflow?(run: WorkflowRun): void;
  onStopWorkflow?(run: WorkflowRun): void;
}) {
  const workCount = (flows?.length ?? 0) + (reports?.length ?? 0);
  const details = reports
    ? !flows && reports.every((a) => a.source === "terminal")
      ? t("Terminal turn (read-only)")
      : t("Details")
    : t("Workflow progress");
  const status = chat?.status;
  const staleReply = unsettled(status) && !replying;
  const activityLabel = pinned
    ? busyLive
      ? t("Working")
      : t("Status out of date")
    : undefined;
  const activityState = pinned
    ? busyLive
      ? ("live" as const)
      : ("stale" as const)
    : undefined;
  const showActions = !!chat && !replying && !unsettled(status);
  const label = chat ?? {
    id,
    title:
      reports?.find((a) => a.title?.trim())?.title?.trim() ||
      t("Conversation {id}", { id }),
  };
  return (
    <div
      key={id}
      className={workCount ? "history-entry has-workflows" : "history-entry"}
    >
      <ConversationRow
        chat={label}
        displayTitle={displayTitle}
        waiting={waiting}
        unread={unread}
        favorite={favorite}
        onFavorite={onFavorite}
        selected={id === conversationId}
        activityLabel={activityLabel}
        activityState={activityState}
        state={
          staleReply
            ? ""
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
          {flows?.map((run) =>
            renderWorkflowSidebarRow({
              t,
              run,
              selectedWorkflow,
              workflowDetails,
              stopping: stoppingIds.has(run.id),
              canCancelWorkflow,
              onWorkflow,
              onStopWorkflow,
            }),
          )}
          {project &&
            discovery &&
            reports?.map((a) => (
              <ActivityRow
                key={activityKey(project, a)}
                grouped
                path={project}
                activity={a}
                opening={discovery.opening}
                onOpen={discovery.onOpen}
              />
            ))}
        </SessionWorkDetails>
      )}
    </div>
  );
}
