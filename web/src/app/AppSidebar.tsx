/** Left navigation sidebar: persistent TaskSidebar shell and AgentDock. */
import { memo } from "react";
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
import type { ActivityListProps } from "../components/workspace/ActivityList";
import {
  AgentDock,
  type ConversationAgents,
  type WorkflowAgent,
} from "../components/workspace/AgentDock";
import { TaskSidebar } from "../components/workspace/TaskSidebar";
import type { CanCancelWorkflow } from "../components/workspace/WorkflowPanel";
import { describeError, useT } from "../i18n/locale";
import type { Scope } from "../types";

export function AppSidebar({
  client,
  projectId,
  showSidebar,
  discovery,
  activeRuns,
  activeRunsProjection,
  activeRunsLoading = false,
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
  chatActivityLoading = false,
  chatId,
  onSelectChat,
  onSearchMessages,
  actionCurrent,
  historyActionsUnavailable,
  onConversationsChanged,
  historyRosterWorkflows,
  workflowError,
  workflowLoading = false,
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
  projectId?: string;
  showSidebar: boolean;
  discovery?: ActivityListProps;
  activeRuns: readonly Extract<
    ActiveRuns,
    { status: "complete" }
  >["runs"][number][];
  activeRunsProjection?: ActiveRuns;
  activeRunsLoading?: boolean;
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
  runs: readonly RunProjection[];
  taskObservation?: { snapshot: { committedSeq: string } };
  chats: Pick<
    ReturnType<typeof useConversationHistory>,
    | "entries"
    | "error"
    | "loading"
    | "loadingMore"
    | "hasMore"
    | "loadMore"
    | "refresh"
  >;
  historyRosterChats?: ChatSummary[];
  chatActivityKnown: boolean;
  chatActivityLoading?: boolean;
  chatId: string | null;
  onSelectChat(id?: string): void;
  onSearchMessages?(seedQuery?: string): void;
  actionCurrent(): boolean;
  historyActionsUnavailable: string;
  onConversationsChanged(id: string): void;
  historyRosterWorkflows?: {
    runs: WorkflowRun[];
    links?: { runId: string; conversationId: string }[];
  };
  workflowError: boolean;
  workflowLoading?: boolean;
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
  const { t } = useT();
  const chatDockStatus =
    workflowActivityError || chatAgents?.unavailable
      ? "unavailable"
      : !hasBackgroundWorkflows || !chatAgents
        ? "loading"
        : "ready";
  const taskDockStatus = workspaceError
    ? "unavailable"
    : !taskObservation
      ? "loading"
      : "ready";

  return (
    <>
      <TaskSidebar
        key={projectId ?? "direct"}
        commandScope={`${historyKey}:${independent ? (taskId ?? "chat") : ""}`}
        signInRequired={signInRequired}
        awaitingHistory={!showSidebar}
        historyReadError={projectError || viewerError}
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
        activeRunsFallback={activeRuns}
        activeRunsLoading={activeRunsLoading}
        canCancel={attached}
        canceling={canceling}
        onCancel={onCancel}
        chats={chats.entries}
        activeChats={historyRosterChats}
        chatActivityKnown={chatActivityKnown}
        chatActivityLoading={chatActivityLoading}
        chatHistoryPartial={!chats.entries || !!chats.error || chats.hasMore}
        chatHistoryMore={{
          hasMore: chats.hasMore,
          loading: chats.loadingMore,
          error: chats.error,
          loadMore: chats.loadMore,
        }}
        chatHistoryControls={
          <>
            {chats.loading && (
              <p className="quiet-loading" role="status">
                <span className="working-spin" aria-hidden="true" />
                <span className="visually-hidden">
                  {t("Reading conversation history…")}
                </span>
              </p>
            )}
            {chats.error && (
              <div className="lp-history-error">
                <p role="alert" className="lp-history-error-text">
                  {describeError(t, chats.error)}
                </p>
                <button
                  type="button"
                  className="ghost lp-history-refresh"
                  onClick={chats.refresh}
                >
                  {t("Refresh")}
                </button>
              </div>
            )}
          </>
        }
        conversationId={chatId}
        onConversation={onSelectChat}
        onNewConversation={() => onSelectChat()}
        onSearchMessages={onSearchMessages}
        actionCurrent={actionCurrent}
        actionsUnavailable={historyActionsUnavailable}
        onConversationsChanged={onConversationsChanged}
        workflows={historyRosterWorkflows?.runs}
        workflowLinks={historyRosterWorkflows?.links}
        workflowError={workflowError}
        workflowLoading={workflowLoading}
        selectedWorkflow={agent?.runId}
        onWorkflow={onSelectWorkflow}
        canCancelWorkflow={canCancelWorkflow}
        onCancelWorkflow={onCancelWorkflow}
        onTask={onSelectTask}
        onScope={onSelectScope}
      />
      {workspacePresent &&
        !signInRequired &&
        (chatId ? (
          <AgentDock
            scopeKey={`chat:${chatId}`}
            kind="conversation"
            groups={chatAgents?.groups ?? []}
            status={chatDockStatus}
            selected={agent}
            onOpen={onOpenChatAgent}
          />
        ) : (
          taskId && (
            <AgentDock
              scopeKey={`task:${taskId}`}
              kind="task"
              runs={runs}
              status={taskDockStatus}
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

export const MemoAppSidebar = memo(AppSidebar);
