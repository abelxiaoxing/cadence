/** Left navigation sidebar: awaiting-history fallback, TaskSidebar, and AgentDock. */
import { FiSquare } from "react-icons/fi";
import type { ChatSummary } from "../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../src/service/contracts/workflow.ts";
import type {
  ActiveRuns,
  RunProjection,
  WorkspaceBootstrap,
} from "../../../src/service-contract.ts";
import type { BrowserClient } from "../client/browser";
import type { useConversationHistory } from "../client/use-conversation-history";
import type { RetainedTaskHistory } from "../client/use-retained-task-workspace";
import {
  ActivityList,
  type ActivityListProps,
} from "../components/workspace/ActivityList";
import {
  AgentDock,
  type ConversationAgents,
  type WorkflowAgent,
} from "../components/workspace/AgentDock";
import { TaskSidebar } from "../components/workspace/TaskSidebar";
import type { CanCancelWorkflow } from "../components/workspace/WorkflowPanel";
import { useT } from "../i18n/locale";
import type { Scope } from "../types";

export function AppSidebar({
  client,
  showSidebar,
  discovery,
  activeRuns,
  activeRunsProjection,
  attached,
  canceling,
  onCancel,
  executionStopped,
  projectError,
  viewerError,
  historyKey,
  independent,
  viewerHistoryWorkspace,
  retainedHistory,
  taskId,
  scope,
  runs,
  taskObservation,
  chats,
  historyRosterChats,
  chatActivityKnown,
  chatId,
  onSelectChat,
  actionCurrent,
  historyActionsUnavailable,
  onConversationsChanged,
  historyRosterWorkflows,
  workflowError,
  agent,
  onSelectWorkflow,
  canCancelWorkflow,
  onCancelWorkflow,
  onSelectTask,
  onSelectScope,
  workspacePresent,
  signInRequired,
  chatAgents,
  workflowActivityError,
  hasBackgroundWorkflows,
  workspaceError,
  onOpenChatAgent,
}: {
  client: BrowserClient["client"];
  showSidebar: boolean;
  discovery?: ActivityListProps;
  activeRuns: readonly Extract<
    ActiveRuns,
    { status: "complete" }
  >["runs"][number][];
  activeRunsProjection?: ActiveRuns;
  attached: boolean;
  canceling: Set<string>;
  onCancel(runId: string): void;
  executionStopped: boolean;
  projectError?: string;
  viewerError?: string;
  historyKey: string;
  independent: boolean;
  viewerHistoryWorkspace?: WorkspaceBootstrap;
  retainedHistory?: RetainedTaskHistory;
  taskId: string | null;
  scope: Scope | null;
  runs: RunProjection[];
  taskObservation?: { snapshot: { committedSeq: string } };
  chats: ReturnType<typeof useConversationHistory>;
  historyRosterChats?: ChatSummary[];
  chatActivityKnown: boolean;
  chatId: string | null;
  onSelectChat(id?: string): void;
  actionCurrent(): boolean;
  historyActionsUnavailable: string;
  onConversationsChanged(id: string): void;
  historyRosterWorkflows?: {
    runs: WorkflowRun[];
    links?: { runId: string; conversationId: string }[];
  };
  workflowError: boolean;
  agent: WorkflowAgent | null;
  onSelectWorkflow(run: WorkflowRun, conversationId: string | null): void;
  canCancelWorkflow: CanCancelWorkflow;
  onCancelWorkflow(run: WorkflowRun): Promise<void>;
  onSelectTask(id: string, title?: string): void;
  onSelectScope(value: Scope, snapshot?: string, label?: string): void;
  workspacePresent: boolean;
  signInRequired: boolean;
  chatAgents?: ConversationAgents;
  workflowActivityError?: string;
  hasBackgroundWorkflows: boolean;
  workspaceError?: string;
  onOpenChatAgent(next: WorkflowAgent): void;
}) {
  const { t, tx } = useT();

  return (
    <>
      {!showSidebar && (
        <aside className="panel panel-left lp-panel">
          {discovery && <ActivityList {...discovery} awaitingHistory />}
          {activeRuns.length > 0 && (
            <section
              className="run-strip"
              aria-label={t("Execution and cancellation")}
            >
              {activeRuns.map((r) => (
                <div className="run-strip-row" key={r.runId}>
                  <span className="status-dot busy" aria-hidden="true" />
                  <span className="run-strip-label">
                    {tx(r.kind)} {r.runId} · {tx(r.stage)}
                  </span>
                  <button type="button" onClick={() => onSelectTask(r.taskId)}>
                    {t("Open active task")}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={!attached || canceling.has(r.runId)}
                    onClick={() => onCancel(r.runId)}
                  >
                    <FiSquare aria-hidden="true" />
                    {t("Cancel run — request stop")}
                  </button>
                </div>
              ))}
            </section>
          )}
          {!executionStopped && (projectError || viewerError) && (
            <p className="panel-hint">
              {t(
                "Activity observation is partial. Missing work is not known to have finished.",
              )}
            </p>
          )}
          <p className="panel-empty" role="status">
            {projectError || viewerError
              ? t(
                  "Conversation history could not be read. This is not an empty history.",
                )
              : t("Reading conversation history…")}
          </p>
        </aside>
      )}
      {showSidebar && (
        <TaskSidebar
          key={`${historyKey}:${independent ? (taskId ?? "chat") : ""}`}
          discovery={discovery}
          client={client}
          workspace={viewerHistoryWorkspace}
          retained={retainedHistory}
          executionStopped={executionStopped}
          taskId={taskId}
          scope={scope}
          runs={runs}
          snapshot={taskObservation?.snapshot.committedSeq}
          activeRuns={activeRunsProjection}
          canCancel={attached}
          canceling={canceling}
          onCancel={onCancel}
          chats={chats.value?.entries}
          activeChats={historyRosterChats}
          chatActivityKnown={chatActivityKnown}
          chatHistoryPartial={
            !chats.value ||
            !!chats.error ||
            chats.canPrevious ||
            !!chats.value.next
          }
          chatHistoryControls={
            <>
              {chats.error && <p role="alert">{chats.error}</p>}
              {chats.loading && (
                <p className="panel-hint">
                  {t("Reading conversation history…")}
                </p>
              )}
              {chats.canPrevious && (
                <button
                  type="button"
                  disabled={chats.loading}
                  onClick={chats.previous}
                >
                  {t("Newer conversations")}
                </button>
              )}
              {chats.value?.next && (
                <button
                  type="button"
                  disabled={chats.loading}
                  onClick={chats.next}
                >
                  {t("Older conversations")}
                </button>
              )}
              {chats.canPrevious && (
                <button type="button" onClick={chats.first}>
                  {t("Latest conversations")}
                </button>
              )}
              {chats.error && (
                <button type="button" onClick={chats.refresh}>
                  {t("Observe current state")}
                </button>
              )}
            </>
          }
          conversationId={chatId}
          onConversation={onSelectChat}
          onNewConversation={() => onSelectChat()}
          actionCurrent={actionCurrent}
          actionsUnavailable={historyActionsUnavailable}
          onConversationsChanged={onConversationsChanged}
          workflows={historyRosterWorkflows?.runs}
          workflowLinks={historyRosterWorkflows?.links}
          workflowError={workflowError}
          selectedWorkflow={agent?.runId}
          onWorkflow={onSelectWorkflow}
          canCancelWorkflow={canCancelWorkflow}
          onCancelWorkflow={onCancelWorkflow}
          onTask={onSelectTask}
          onScope={onSelectScope}
        />
      )}
      {workspacePresent &&
        !signInRequired &&
        (chatId ? (
          <AgentDock
            key={`chat:${chatId}`}
            kind="conversation"
            groups={chatAgents?.groups ?? []}
            unavailable={
              !hasBackgroundWorkflows ||
              !!workflowActivityError ||
              !chatAgents ||
              chatAgents.unavailable
            }
            selected={agent}
            onOpen={onOpenChatAgent}
          />
        ) : (
          taskId && (
            <AgentDock
              key={`task:${taskId}`}
              kind="task"
              runs={runs}
              unavailable={!taskObservation || !!workspaceError}
              onOpen={(child, label) =>
                onSelectScope(
                  { kind: "child", id: child },
                  taskObservation?.snapshot.committedSeq,
                  label,
                )
              }
            />
          )
        ))}
    </>
  );
}
