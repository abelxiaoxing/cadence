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
import { useHistoryDiscovery } from "../components/workspace/sidebar/use-history-discovery";
import {
  type CanCancelWorkflow,
  type CanRecoverWorkflow,
  cancelWorkflow,
  workflowRecoverable,
} from "../components/workspace/workflow/workflow-helpers";
import { useT } from "../i18n/locale";
import type { RosterSource } from "./use-app-connection";
import type { RosterNavigation } from "./use-app-navigation";
import { useCommittedCallback } from "./use-committed-callback";

export function useAppRosters({
  source,
  nav,
  project,
  observedDiscovery,
  initialChatsHead,
}: {
  source: RosterSource;
  nav: RosterNavigation;
  project?: ProjectEntry;
  observedDiscovery?: ActivityListProps;
  initialChatsHead?: ChatSummary[];
}) {
  const { t } = useT();
  const {
    client,
    access,
    stream,
    attachmentVersion,
    allocationSignal,
    observeChats,
    observeWorkflows,
    historyAllowed,
    rosterScope,
    wrongWorkspace,
    projectObserved,
    signInRequired,
    conversationAvailable,
    allocated,
    actionCurrent,
    modelEpoch,
    connectionReady,
    chatKey,
    readSelected,
    handoffs,
  } = source;

  const discovery = useHistoryDiscovery(
    observedDiscovery,
    !signInRequired && !wrongWorkspace,
  );
  const streamConnected = !!stream?.connected;
  const rawChats = useConversationHistory(
    client,
    conversationAvailable,
    false,
    stream,
    signInRequired ? undefined : initialChatsHead,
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
  const chatActivity = useWorkbench(
    client,
    observeChats ? { kind: "conversation-active" } : null,
    streamConnected ? 30000 : 1000,
    access,
    attachmentVersion,
    allocationSignal,
  );
  const activeChats =
    chatActivity.value?.kind === "conversation-active"
      ? chatActivity.value.entries
      : undefined;
  const workflowActivity = useWorkbench(
    client,
    // Unlike full history, the safety roster is useful as soon as this
    // viewer can reach the owner, including during a task resync.
    observeWorkflows ? { kind: "workflow-active" } : null,
    streamConnected ? 30000 : 2000,
    access,
    attachmentVersion,
    allocationSignal,
  );
  const chatActivityNudge = chatActivity.nudge;
  const workflowActivityNudge = workflowActivity.nudge;
  useEffect(() => {
    if (!stream || (!observeChats && !observeWorkflows)) return;
    return stream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      if (observeChats && event.topics.includes("conversation-active"))
        chatActivityNudge();
      if (observeWorkflows && event.topics.includes("workflow-active"))
        workflowActivityNudge();
    });
  }, [
    stream,
    observeChats,
    observeWorkflows,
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
    (!signInRequired && !!chats.entries?.length) ||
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
    client,
    !project && observeChats ? { kind: "projects" } : null,
    0,
    access,
    attachmentVersion,
    allocationSignal,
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
  const modelScope = `${project?.id ?? "direct"}:${source.modelEpoch ?? ""}`;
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
    source.rootLabel;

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
      (run.status === "queued" || run.status === "running") &&
      !(carriedIds?.has(run.id) ?? false),
    [allocated, carriedIds],
  );
  // Epic resume and per-wave rollback target persisted state on the live
  // connected owner, not an in-memory process from `run.epoch`, so they must
  // stay available after an owner/service restart while still disabling cleanly
  // whenever the project owner is offline, stopped, or disconnected.
  const canRecoverWorkflow = useCallback<CanRecoverWorkflow>(
    (run) =>
      (actionCurrent
        ? actionCurrent()
        : connectionReady &&
          !signInRequired &&
          !wrongWorkspace &&
          !handoffs &&
          allocated(modelEpoch)) &&
      workflowRecoverable(run) &&
      !(carriedIds?.has(run.id) ?? false),
    [
      actionCurrent,
      connectionReady,
      signInRequired,
      wrongWorkspace,
      handoffs,
      allocated,
      modelEpoch,
      carriedIds,
    ],
  );

  const workflowRefresh = workflowActivity.refresh;
  const [cancelError, setCancelError] = useState("");
  const onCancelWorkflow = useCallback(
    async (run: Parameters<CanCancelWorkflow>[0]) => {
      // The banner holds the last request's refusal: an accepted
      // request clears it, nothing else does.
      if (!canCancelWorkflow(run)) return;
      setCancelError(await cancelWorkflow(client, run, canCancelWorkflow));
      workflowRefresh();
    },
    [client, canCancelWorkflow, workflowRefresh],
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
      // A remounted workspace can report identical errors for the same chat.
      // Update its retry handle even when the diagnostics are unchanged.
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

  const refreshConnection = useCommittedCallback(() => {
    if (!source.refresh()) return;
    chatIssues?.retry();
    if (workflowActivity.error) workflowActivity.refresh();
    if (chatActivity.error) chatActivity.refresh();
    if (projects.error) projects.refresh();
  });

  const [summaryChanges, setSummaryChanges] = useState(0);
  const onConversationsChanged = useCommittedCallback((id: string) => {
    chats.refresh();
    // Rename/archive only invalidates the selected head; never project the
    // change into the current conversation before that read resolves.
    if (id === nav.chatId) setSummaryChanges((count) => count + 1);
  });
  const onChatChanged = useCommittedCallback(() => {
    chatActivity.refresh();
    chats.refresh();
  });

  const listedChatTitle = nav.chatId
    ? chats.entries?.find((entry) => entry.id === nav.chatId)?.title
    : undefined;
  const mobileTitle =
    nav.agentLabel !== undefined
      ? nav.agentLabel
      : nav.chatId
        ? (activity?.title ??
          listedChatTitle ??
          (activity?.empty || nav.freshChatId === nav.chatId
            ? t("New conversation")
            : t("Conversation")))
        : nav.historyTitle || "Cadence";
  const mobileStatusDot: "ok" | "busy" | "error" | "" = source.connectionFailed
    ? "error"
    : (activity && typeof activity.replyClock === "number") ||
        source.connectionBusy
      ? "busy"
      : source.connectionReady
        ? "ok"
        : "";

  return {
    discovery,
    chats,
    onConversationsChanged,
    chat: {
      observe: summaryChanges,
      onChanged: onChatChanged,
      onDiagnostics,
      fallbackModel,
      initialCwd,
      workingFolder,
      canCancelWorkflow,
      canRecoverWorkflow,
      activeWorkflowIds,
    },
    cancelError,
    chatActivity,
    workflowActivity,
    background,
    historyRoster,
    showSidebar,
    activeWorkflowIds,
    projects,
    initialCwd,
    activity,
    fileLocation,
    workingFolder,
    canCancelWorkflow,
    canRecoverWorkflow,
    onCancelWorkflow,
    chatIssues,
    refreshConnection,
    mobileTitle,
    mobileStatusDot,
  };
}
