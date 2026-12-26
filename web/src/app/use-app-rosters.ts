/** Conversation/workflow activity rosters, directory selection, diagnostics, and mobile header state. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import type { ChatSummary } from "../../../src/service/contracts/workbench.ts";
import type { ModelSelector } from "../../../src/service-contract.ts";
import { useConversationHistory } from "../client/use-conversation-history";
import { useWorkbench } from "../client/use-workbench";
import type { ActivityListProps } from "../components/workspace/ActivityList";
import type { ChatDiagnostics } from "../components/workspace/ChatWorkspace";
import { useHistoryDiscovery } from "../components/workspace/TaskSidebar";
import {
  type CanCancelWorkflow,
  cancelWorkflow,
  workflowLive,
} from "../components/workspace/workflow/workflow-helpers";
import { useT } from "../i18n/locale";
import type { useAppConnection } from "./use-app-connection";
import type { useAppNavigation } from "./use-app-navigation";

export function useAppRosters({
  conn,
  nav,
  project,
  observedDiscovery,
  entryObservation,
  initialChatsHead,
}: {
  conn: ReturnType<typeof useAppConnection>;
  nav: ReturnType<typeof useAppNavigation>;
  project?: ProjectEntry;
  observedDiscovery?: ActivityListProps;
  entryObservation?: { pending: boolean; error?: string; refresh(): void };
  initialChatsHead?: ChatSummary[];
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
    handoffs,
  } = conn;

  const discovery = useHistoryDiscovery(
    observedDiscovery,
    !nav.detached && !signInRequired && !wrongWorkspace,
  );
  const stream = workspace.stream;
  const streamConnected = !!stream?.connected;
  const rawChats = useConversationHistory(
    api.client,
    conversationAvailable,
    false,
    stream,
    signInRequired || nav.detached ? undefined : initialChatsHead,
  );
  const rawChatsNudge = rawChats.nudge;
  const prevHandoffs = useRef(handoffs);
  useEffect(() => {
    const settled = prevHandoffs.current > 0 && handoffs === 0;
    prevHandoffs.current = handoffs;
    if (settled && rawChats.error) rawChatsNudge();
  }, [handoffs, rawChats.error, rawChatsNudge]);
  const chats = useMemo(
    () =>
      handoffs > 0 && rawChats.entries && rawChats.error === "unavailable"
        ? { ...rawChats, error: undefined }
        : rawChats,
    [handoffs, rawChats],
  );
  const observingRoster =
    workspace.attached &&
    workspace.workspace &&
    !nav.detached &&
    !signInRequired;
  const chatActivity = useWorkbench(
    api.client,
    observingRoster ? { kind: "conversation-active" } : null,
    streamConnected ? 30000 : 1000,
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
    streamConnected ? 30000 : 2000,
    access,
    workspace.attachmentVersion,
    workspace.allocationSignal,
  );
  const chatActivityNudge = chatActivity.nudge;
  const workflowActivityNudge = workflowActivity.nudge;
  useEffect(() => {
    if (
      !stream ||
      (!observingRoster && !(observeExecution && workspace.attached))
    )
      return;
    return stream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      if (observingRoster && event.topics.includes("conversation-active"))
        chatActivityNudge();
      if (
        observeExecution &&
        workspace.attached &&
        event.topics.includes("workflow-active")
      )
        workflowActivityNudge();
    });
  }, [
    stream,
    observingRoster,
    observeExecution,
    workspace.attached,
    chatActivityNudge,
    workflowActivityNudge,
  ]);
  // When gateway discovery observes terminal Pi activity changes for this
  // project, nudge the conversation list even if sessionDir fs.watch is absent.
  const projectPath = project?.path;
  const terminalSignature = useMemo(() => {
    if (!projectPath || !observedDiscovery?.value) return "";
    const local = observedDiscovery.value.projects.find(
      (p) => p.path === projectPath,
    );
    if (!local) return "";
    return local.activities
      .filter((a) => a.source === "terminal")
      .map((a) => `${a.instance}:${a.id}:${a.sessionId ?? ""}:${a.phase}`)
      .sort()
      .join("|");
  }, [projectPath, observedDiscovery?.value]);
  const prevTerminalSig = useRef<string | null>(null);
  const chatsNudge = chats.nudge;
  useEffect(() => {
    if (prevTerminalSig.current === null) {
      prevTerminalSig.current = terminalSignature;
      return;
    }
    if (prevTerminalSig.current !== terminalSignature) {
      prevTerminalSig.current = terminalSignature;
      if (conversationAvailable) chatsNudge();
    }
  }, [terminalSignature, conversationAvailable, chatsNudge]);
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
    ? (expectedWorkspace ?? (wrongWorkspace ? null : chatWorkspace))
    : chatWorkspace;
  const historyAllowed =
    !nav.detached && !signInRequired && !executionStopped && !independent;
  const projectId = project?.id;
  const historyRoster = useMemo(() => {
    const previous = lastRoster.current;
    const retained =
      historyAllowed &&
      previous.project === projectId &&
      previous.workspace === rosterScope
        ? previous
        : undefined;
    const live = historyAllowed && !wrongWorkspace;
    return {
      project: projectId,
      workspace: rosterScope,
      chats: live && activeChats ? activeChats : retained?.chats,
      workflows: live && background ? background : retained?.workflows,
    };
  }, [
    projectId,
    rosterScope,
    historyAllowed,
    wrongWorkspace,
    activeChats,
    background,
  ]);
  useLayoutEffect(() => {
    lastRoster.current = historyRoster;
  }, [historyRoster]);
  const showSidebar =
    conversationAvailable ||
    (!nav.detached && !signInRequired && !!chats.entries?.length) ||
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
  const retainedModel =
    lastModel.current?.scope === modelScope ? lastModel.current.model : null;
  const fallbackModel = conversationAvailable
    ? (activity?.model ?? retainedModel)
    : null;
  useLayoutEffect(() => {
    lastModel.current = fallbackModel
      ? { scope: modelScope, model: fallbackModel }
      : null;
  }, [modelScope, fallbackModel]);

  const fallbackFileLocation = useMemo(
    () =>
      initialCwd ? { id: nav.filesConversationId, cwd: initialCwd } : undefined,
    [nav.filesConversationId, initialCwd],
  );
  const fileLocation = nav.chatId
    ? nav.currentChatLocation
    : fallbackFileLocation;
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
  const carriedKey = carriedRuns?.map((last) => last.id).join("\0") ?? "";
  const carriedIds = useMemo(
    () => (carriedKey ? new Set(carriedKey.split("\0")) : null),
    [carriedKey],
  );
  const canCancelWorkflow = useCallback<CanCancelWorkflow>(
    (run) =>
      allocated(run.epoch) &&
      workflowLive(run) &&
      !(carriedIds?.has(run.id) ?? false),
    [allocated, carriedIds],
  );

  const workflowRefresh = workflowActivity.refresh;
  const setNavError = nav.setError;
  const onCancelWorkflow = useCallback(
    async (run: Parameters<CanCancelWorkflow>[0]) => {
      // The banner holds the last request's refusal: an accepted
      // request clears it, nothing else does.
      if (!canCancelWorkflow(run)) return;
      setNavError(await cancelWorkflow(api.client, run, canCancelWorkflow));
      workflowRefresh();
    },
    [api.client, canCancelWorkflow, setNavError, workflowRefresh],
  );

  const [report, setReport] = useState<{
    key: string;
    diagnostics: ChatDiagnostics;
  }>();
  const latestRetryRef = useRef<{ key: string; retry: () => void } | undefined>(
    undefined,
  );
  const onDiagnostics = useCallback(
    (diagnostics: ChatDiagnostics) => {
      if (!readSelected()) return;
      // Always refresh the active mounted workspace's retry handle before
      // value-deduping diagnostics so Disconnect -> Reconnect to the same
      // chatKey never keeps an unmounted workspace's stale retry closure.
      latestRetryRef.current = { key: chatKey, retry: diagnostics.retry };
      setReport((prev) =>
        prev?.key === chatKey &&
        prev.diagnostics.context === diagnostics.context &&
        prev.diagnostics.head === diagnostics.head &&
        prev.diagnostics.prepareOnly === diagnostics.prepareOnly &&
        prev.diagnostics.workflow === diagnostics.workflow &&
        prev.diagnostics.runs === diagnostics.runs
          ? prev
          : {
              key: chatKey,
              diagnostics: {
                ...diagnostics,
                retry: () => {
                  if (latestRetryRef.current?.key === chatKey) {
                    latestRetryRef.current.retry();
                  }
                },
              },
            },
      );
    },
    [chatKey, readSelected],
  );
  const chatIssues =
    report?.key === chatKey && conversationAvailable
      ? report.diagnostics
      : undefined;

  const refreshState = {
    readSelected,
    entryRevoked,
    actions,
    chatIssues,
    workflowActivity,
    chatActivity,
    projects,
    entryObservation,
    retained,
    observeExecution,
    workspace,
    execution,
  };
  const refreshStateRef = useRef(refreshState);
  useLayoutEffect(() => {
    refreshStateRef.current = refreshState;
  });
  const refreshConnection = useCallback(() => {
    const s = refreshStateRef.current;
    if (!s.readSelected() || s.entryRevoked) return;
    s.actions.current.depart();
    s.chatIssues?.retry();
    if (s.workflowActivity.error) s.workflowActivity.refresh();
    if (s.chatActivity.error) s.chatActivity.refresh();
    if (s.projects.error) s.projects.refresh();
    s.entryObservation?.refresh();
    s.retained.refresh();
    if (s.observeExecution) s.workspace.refresh();
    s.execution.refresh();
  }, []);

  const listedChatTitle = nav.chatId
    ? chats.entries?.find((entry) => entry.id === nav.chatId)?.title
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
    fallbackModel,
    fileLocation,
    workingFolder,
    canCancelWorkflow,
    onCancelWorkflow,
    onDiagnostics,
    chatIssues,
    refreshConnection,
    mobileTitle,
    mobileStatusDot,
  };
}
