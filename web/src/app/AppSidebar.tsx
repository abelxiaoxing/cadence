/** Left navigation sidebar: persistent TaskSidebar shell. */
import { memo, type ReactNode, useCallback } from "react";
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
  selectedWorkflow,
  workflowDetails,
  onSelectWorkflow,
  canCancelWorkflow,
  onCancelWorkflow,
  onSelectTask,
  onSelectScope,
  signInRequired,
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
  selectedWorkflow?: string;
  workflowDetails?: ReactNode;
  onSelectWorkflow(run: WorkflowRun): void;
  canCancelWorkflow: CanCancelWorkflow;
  onCancelWorkflow(run: WorkflowRun): Promise<void>;
  onSelectTask(id: string, title?: string): void;
  onSelectScope(value: Scope, snapshot?: string, label?: string): void;
  signInRequired: boolean;
}) {
  const { t } = useT();
  const onNewConversation = useCallback(() => onSelectChat(), [onSelectChat]);

  return (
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
      onNewConversation={onNewConversation}
      onSearchMessages={onSearchMessages}
      actionCurrent={actionCurrent}
      actionsUnavailable={historyActionsUnavailable}
      onConversationsChanged={onConversationsChanged}
      workflows={historyRosterWorkflows?.runs}
      workflowLinks={historyRosterWorkflows?.links}
      workflowError={workflowError}
      workflowLoading={workflowLoading}
      selectedWorkflow={selectedWorkflow}
      workflowDetails={workflowDetails}
      onWorkflow={onSelectWorkflow}
      canCancelWorkflow={canCancelWorkflow}
      onCancelWorkflow={onCancelWorkflow}
      onTask={onSelectTask}
      onScope={onSelectScope}
    />
  );
}

export const MemoAppSidebar = memo(AppSidebar);
