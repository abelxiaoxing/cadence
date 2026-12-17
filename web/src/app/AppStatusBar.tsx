/** Bottom status bar items: connection notice, context/cache usage, reply clock, active runs. */
import { FiMessageSquare } from "react-icons/fi";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import type { ActiveRuns } from "../../../src/service-contract.ts";
import { useLatency } from "../client/latency";
import type {
  ChatDiagnostics,
  ConversationActivity,
} from "../components/workspace/ChatWorkspace";
import { WorkspaceConnection } from "../components/workspace/WorkspaceNotice";
import { useT } from "../i18n/locale";
import { CacheStatus } from "../layout/CacheStatus";
import { ContextStatus } from "../layout/ContextStatus";
import { ReplyStatus, StatusItem } from "../layout/StatusItem";

export function AppStatusBar({
  chatKey,
  taskId,
  chatId,
  entryPending,
  entryError,
  project,
  projectReadiness: readiness,
  projectObserved,
  executionStopped,
  independent,
  observationFresh,
  connecting,
  projectError,
  viewerError,
  conversationAvailable,
  historyActionsUnavailable,
  chatIssues,
  projectsError,
  chatActivityError,
  workflowActivityError,
  historyError,
  retained,
  latency,
  onRefresh,
  activity,
  draftNamespace,
  activeRuns,
}: {
  chatKey: string;
  taskId: string | null;
  chatId: string | null;
  entryPending?: boolean;
  entryError?: string;
  project?: ProjectEntry;
  projectReadiness: string;
  projectObserved: boolean;
  executionStopped: boolean;
  independent: boolean;
  observationFresh: boolean;
  connecting: boolean;
  projectError?: string;
  viewerError?: string;
  conversationAvailable: boolean;
  historyActionsUnavailable: string;
  chatIssues?: ChatDiagnostics;
  projectsError?: string;
  chatActivityError?: string;
  workflowActivityError?: string;
  historyError?: string;
  retained: boolean;
  latency?: number | null;
  onRefresh(): void;
  activity?: ConversationActivity;
  draftNamespace: string | null;
  activeRuns: readonly Extract<
    ActiveRuns,
    { status: "complete" }
  >["runs"][number][];
}) {
  const { t } = useT();
  const measuredLatency = useLatency();
  const effectiveLatency = latency !== undefined ? latency : measuredLatency;

  return (
    <>
      <WorkspaceConnection
        key={`${chatKey}:${taskId ?? "chat"}`}
        phase={
          entryPending
            ? "updating"
            : executionStopped
              ? readiness === "not-started"
                ? "not-started"
                : "stopped"
              : independent
                ? "independent"
                : observationFresh
                  ? taskId
                    ? "task"
                    : "chat"
                  : connecting
                    ? "connecting"
                    : "updating"
        }
        entryError={entryError}
        projectStatus={project && readiness}
        projectError={projectError}
        viewerError={viewerError}
        historyActionsUnavailable={
          conversationAvailable ? historyActionsUnavailable : undefined
        }
        prepareOnly={chatIssues?.prepareOnly}
        readErrors={[
          ["Project directories: {code}.", projectsError],
          ["Conversation activity: {code}.", chatActivityError],
          ["Workflow activity: {code}.", workflowActivityError],
          ["Conversation context: {code}.", chatIssues?.context],
          ["Conversation read: {code}.", chatIssues?.head],
          ["Workflow observation: {code}.", chatIssues?.workflow],
          ["Recorded workflows: {code}.", chatIssues?.runs],
        ]}
        historyError={historyError}
        retained={retained}
        latency={effectiveLatency}
        latencyPlaceholder={t("Measuring latency")}
        onRefresh={onRefresh}
      />
      {activity && <ContextStatus usage={activity.context} />}
      {activity && <CacheStatus cache={activity.cache} />}
      {activity && activity.turns > 0 && (
        <StatusItem
          icon={<FiMessageSquare />}
          tip={t("Turns in this conversation: {count}", {
            count: activity.turns,
          })}
        >
          {activity.turns}
        </StatusItem>
      )}
      {/* A stopped or not-started service observes no execution: its footer
          states no reply it cannot read. */}
      {chatId &&
        !executionStopped &&
        !(
          conversationAvailable &&
          (!activity
            ? !!draftNamespace && (!project || projectObserved)
            : !!activity.reading)
        ) && <ReplyStatus clock={activity?.replyClock ?? "unavailable"} />}
      {activeRuns.length > 0 && (
        <StatusItem tone="warn">
          {t(
            !observationFresh
              ? "Last seen: {count} active runs"
              : activeRuns.length === 1
                ? "{count} active run"
                : "{count} active runs",
            { count: activeRuns.length },
          )}
        </StatusItem>
      )}
    </>
  );
}
