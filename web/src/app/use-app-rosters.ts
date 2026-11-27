/** Conversation/workflow activity rosters, directory selection, diagnostics, and mobile header state. */
import { useCallback, useMemo, useRef, useState } from "react";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import type { ModelSelector } from "../../../src/service-contract.ts";
import { useLatency } from "../client/latency";
import { useConversationHistory } from "../client/use-conversation-history";
import { useWorkbench } from "../client/use-workbench";
import type { ActivityListProps } from "../components/workspace/ActivityList";
import type { ConversationAgents } from "../components/workspace/AgentDock";
import type { ChatDiagnostics } from "../components/workspace/ChatWorkspace";
import { useHistoryDiscovery } from "../components/workspace/TaskSidebar";
import {
  type CanCancelWorkflow,
  cancelWorkflow,
  workflowLive,
} from "../components/workspace/WorkflowPanel";
import { useT } from "../i18n/locale";
import type { useAppConnection } from "./use-app-connection";
import type { useAppNavigation } from "./use-app-navigation";

export function useAppRosters({
  conn,
  nav,
  project,
  observedDiscovery,
  entryObservation,
}: {
  conn: ReturnType<typeof useAppConnection>;
  nav: ReturnType<typeof useAppNavigation>;
  project?: ProjectEntry;
  observedDiscovery?: ActivityListProps;
  entryObservation?: { pending: boolean; error?: string; refresh(): void };
}) {
  const { t } = useT();
  const {
    api,
    access,
    entryRevoked,
    execution,
    independent,
    executionStopped,
    executionEpoch,
    observeExecution,
    workspace,
    expectedWorkspace,
    wrongWorkspace,
    projectError,
    viewerError,
    projectObserved,
    signInRequired,
    conversationAvailable,
    retained,
    chatWorkspace,
    activeRuns,
    observationFresh,
    allocated,
    actions,
    chatKey,
    readSelected,
    connecting,
  } = conn;

  const discovery = useHistoryDiscovery(
    observedDiscovery,
    !nav.detached && !signInRequired && !wrongWorkspace,
  );
  const chats = useConversationHistory(api.client, conversationAvailable);
  const observingRoster =
    workspace.attached &&
    workspace.workspace &&
    !nav.detached &&
    !signInRequired;
  const chatActivity = useWorkbench(
    api.client,
    observingRoster ? { kind: "conversation-active" } : null,
    1000,
    access,
    workspace.attachmentVersion,
    workspace.allocationSignal,
  );
  const activeChats =
    chatActivity.value?.kind === "conversation-active"
      ? chatActivity.value.entries
      : undefined;
  const workflowActivity = useWorkbench(
    api.client,
    // Unlike full history, the safety roster is useful as soon as this
    // viewer can reach the owner, including during a task resync.
    observeExecution && workspace.attached && !nav.detached && !signInRequired
      ? { kind: "workflow-active" }
      : null,
    2000,
    access,
    workspace.attachmentVersion,
    workspace.allocationSignal,
  );
  const background =
    workflowActivity.value?.kind === "workflow-active"
      ? workflowActivity.value
      : undefined;

  // A roster belongs to the project, not to one viewer allocation. Keep its
  // last observation for history display only while the replacement reads.
  // Fresh reads (including empty ones) replace the two rosters independently.
  const lastRoster = useRef<{
    project?: string;
    workspace?: string | null;
    chats?: typeof activeChats;
    workflows?: typeof background;
  }>({});
  const rosterScope = project
    ? (expectedWorkspace ?? (wrongWorkspace ? null : chatWorkspace.current))
    : chatWorkspace.current;
  const historyAllowed =
    !nav.detached && !signInRequired && !executionStopped && !independent;
  if (
    !historyAllowed ||
    lastRoster.current.project !== project?.id ||
    lastRoster.current.workspace !== rosterScope
  ) {
    lastRoster.current = { project: project?.id, workspace: rosterScope };
  }
  if (historyAllowed && !wrongWorkspace) {
    if (activeChats) lastRoster.current.chats = activeChats;
    if (background) lastRoster.current.workflows = background;
  }
  const historyRoster = lastRoster.current;
  const showSidebar =
    conversationAvailable ||
    !!historyRoster.chats?.length ||
    !!historyRoster.workflows?.runs.length;
  const activeWorkflowIds = useMemo(
    () =>
      background?.links
        ?.filter((link) => link.conversationId === nav.chatId)
        .map((link) => link.runId) ?? [],
    [background, nav.chatId],
  );

  const projects = useWorkbench(
    api.client,
    !project && observingRoster ? { kind: "projects" } : null,
    0,
    access,
    workspace.attachmentVersion,
    workspace.allocationSignal,
  );
  const initialCwd =
    nav.newConversationCwd ??
    project?.cwd ??
    (projects.value?.kind === "projects"
      ? projects.value.entries.find((entry) => entry.current)?.path
      : undefined);
  const activity =
    (!project || projectObserved) && nav.reported?.id === nav.chatId
      ? nav.reported
      : undefined;
  const modelScope = `${project?.id ?? "direct"}:${executionEpoch ?? workspace.epoch ?? ""}`;
  const lastModel = useRef<{ scope: string; model: ModelSelector } | null>(
    null,
  );
  if (!conversationAvailable || lastModel.current?.scope !== modelScope)
    lastModel.current = null;
  if (activity?.model && conversationAvailable)
    lastModel.current = { scope: modelScope, model: activity.model };
  const latency = useLatency();

  const fileLocation = nav.chatId
    ? nav.currentChatLocation
    : initialCwd
      ? { id: nav.filesConversationId, cwd: initialCwd }
      : undefined;
  const workingFolder =
    nav.currentChatLocation?.cwd ??
    initialCwd ??
    (projects.value?.kind === "projects"
      ? projects.value.entries.find((entry) => entry.current)?.path
      : undefined) ??
    workspace.workspace?.rootLabel;

  // Same-allocation poll errors do not revoke an otherwise valid safety
  // viewer. Rows carried across allocations, however, are not its roster.
  const carriedRuns = !background ? historyRoster.workflows?.runs : undefined;
  const canCancelWorkflow: CanCancelWorkflow = (run) =>
    allocated(run.epoch) &&
    workflowLive(run) &&
    !carriedRuns?.some((last) => last.id === run.id);

  const onCancelWorkflow = async (run: Parameters<CanCancelWorkflow>[0]) => {
    // The banner holds the last request's refusal: an accepted
    // request clears it, nothing else does.
    if (!canCancelWorkflow(run)) return;
    nav.setError(await cancelWorkflow(api.client, run, canCancelWorkflow));
    workflowActivity.refresh();
  };

  const [agentReport, setAgentReport] = useState<{
    key: string;
    agents: ConversationAgents;
  }>();
  const onAgents = useCallback(
    (agents: ConversationAgents) => {
      if (readSelected()) setAgentReport({ key: chatKey, agents });
    },
    [chatKey, readSelected],
  );
  const chatAgents =
    agentReport?.key === chatKey && conversationAvailable
      ? agentReport.agents
      : undefined;

  const [report, setReport] = useState<{
    key: string;
    diagnostics: ChatDiagnostics;
  }>();
  const onDiagnostics = useCallback(
    (diagnostics: ChatDiagnostics) => {
      if (readSelected()) setReport({ key: chatKey, diagnostics });
    },
    [chatKey, readSelected],
  );
  const chatIssues =
    report?.key === chatKey && conversationAvailable
      ? report.diagnostics
      : undefined;

  const refreshConnection = () => {
    if (!readSelected() || entryRevoked) return;
    actions.current.depart();
    chatIssues?.retry();
    if (workflowActivity.error) workflowActivity.refresh();
    if (chatActivity.error) chatActivity.refresh();
    if (projects.error) projects.refresh();
    entryObservation?.refresh();
    retained.refresh();
    if (observeExecution) workspace.refresh();
    execution.refresh();
  };

  const listedChatTitle = nav.chatId
    ? chats.value?.entries.find((entry) => entry.id === nav.chatId)?.title
    : undefined;
  const mobileTitle = nav.agent
    ? nav.agent.label
    : nav.chatId
      ? (activity?.title ??
        listedChatTitle ??
        (activity?.empty || nav.freshChatId === nav.chatId
          ? t("New conversation")
          : t("Conversation")))
      : nav.scope
        ? nav.taskTitle || nav.scopeTitle || "Cadence"
        : "Cadence";
  const mobileStatusDot: "ok" | "busy" | "error" | "" =
    signInRequired || projectError || viewerError
      ? "error"
      : (activity && typeof activity.replyClock === "number") ||
          activeRuns.length > 0 ||
          entryObservation?.pending ||
          connecting
        ? "busy"
        : observationFresh && !executionStopped && !independent
          ? "ok"
          : "";

  return {
    discovery,
    chats,
    chatActivity,
    workflowActivity,
    background,
    historyRoster,
    showSidebar,
    activeWorkflowIds,
    projects,
    initialCwd,
    activity,
    fallbackModel: lastModel.current?.model ?? null,
    latency,
    fileLocation,
    workingFolder,
    canCancelWorkflow,
    onCancelWorkflow,
    onAgents,
    chatAgents,
    onDiagnostics,
    chatIssues,
    refreshConnection,
    mobileTitle,
    mobileStatusDot,
  };
}
