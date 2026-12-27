/** Project observation, viewer attachment, execution handoff, tickets, and safety cancellation. */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { abortScope } from "../../../src/abort-scope.ts";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import {
  type ActiveRuns,
  canonicalJson,
  publicError,
} from "../../../src/service-contract.ts";
import { type BrowserClient, browserClient } from "../client/browser";
import type { GatewayStreamClient } from "../client/gateway-stream";
import { refusedAccess } from "../client/observation-read";
import {
  ObservationAccess,
  type WorkbenchStreamClient,
} from "../client/observer";
import type { ModelAvailability } from "../client/use-model-catalog";
import { useProjectObservation } from "../client/use-project-observation";
import { useWorkspace } from "../client/use-workspace";
import { ViewLifetime } from "../client/view-lifetime";
import {
  attachRunStream,
  type RunReader,
} from "../client/workflow-observation";
import type { ViewerTicket } from "../components/workspace/ChatWorkspace";
import { accessRevoked } from "../components/workspace/WorkspaceNotice";
import { useT } from "../i18n/locale";
import type { ViewSelection } from "./use-app-navigation";
import { useLegacyTaskConnection } from "./use-legacy-task-connection";
import { useRunCancellation } from "./use-run-cancellation";
import { type PrepareProject, useSendHandoff } from "./use-send-handoff";

/** Roster reads and retry can neither prepare Send nor acquire an attachment. */
export interface RosterSource {
  client: BrowserClient["client"];
  access: ObservationAccess;
  stream?: WorkbenchStreamClient;
  allocationSignal?: AbortSignal;
  attachmentVersion: number;
  observeChats: boolean;
  observeWorkflows: boolean;
  historyAllowed: boolean;
  rosterScope: string | null;
  modelEpoch?: string;
  rootLabel?: string;
  wrongWorkspace: boolean;
  projectObserved: boolean;
  signInRequired: boolean;
  conversationAvailable: boolean;
  handoffs: number;
  chatKey: string;
  readSelected(): boolean;
  allocated(epoch?: string): boolean;
  actionCurrent?(): boolean;
  refresh(): boolean;
  connectionFailed: boolean;
  connectionBusy: boolean;
  connectionReady: boolean;
}

export const EMPTY_ACTIVE_RUNS: readonly Extract<
  ActiveRuns,
  { status: "complete" }
>["runs"][number][] = Object.freeze([]);

function useViewTicket(
  lifetime: ViewLifetime,
  identity: string,
  access: ObservationAccess,
) {
  const ticket = lifetime.ticket(identity, access);
  useLayoutEffect(() => lifetime.commit(ticket), [lifetime, ticket]);
  return ticket;
}

export function useAppConnection({
  provided,
  project,
  projectAccess,
  entryObservation,
  gatewayStream,
  onPrepareExecution,
  selection: nav,
  view: { lifetime, navigation },
}: {
  provided?: BrowserClient;
  project?: ProjectEntry;
  projectAccess?: ObservationAccess;
  entryObservation?: { pending: boolean; error?: string; refresh(): void };
  gatewayStream?: GatewayStreamClient;
  onPrepareExecution?: PrepareProject;
  selection: ViewSelection;
  view: { lifetime: ViewLifetime; navigation: { readonly current: number } };
}) {
  const { t } = useT();
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [api] = useState(() => provided ?? browserClient(project?.id));
  const [localAccess] = useState(() => new ObservationAccess());
  const access = projectAccess ?? localAccess;
  const refusal = useSyncExternalStore(
    access.subscribe,
    access.snapshot,
    access.snapshot,
  );
  const entryError =
    refusal?.source === "entry" ? refusal.code : entryObservation?.error;
  const entryRevoked = accessRevoked(entryError);
  const execution = useProjectObservation(
    entryRevoked ? undefined : project?.id,
    project?.epoch,
    access,
    gatewayStream,
  );
  const running = !!project && execution.readiness === "running";
  const independent = running && execution.association === "unassociated";
  const executionReady =
    !project ||
    (running &&
      execution.association === "associated" &&
      !!execution.value?.epoch);
  const executionStopped =
    !!project &&
    (execution.readiness === "stopped" ||
      execution.readiness === "not-started");

  // Preserve a previously eligible safety viewer across an inconclusive read,
  // not across a positive stop, lost association, or revoked access.
  const eligible = useRef<{
    access: ObservationAccess;
    projectId: string;
    selected: string | null;
    epoch: string | null;
  }>(null);
  const projectId = project?.id;
  const selectedEpoch = project?.epoch;
  const previous = eligible.current;
  let executionEpoch: string | null = null;
  if (project && !entryRevoked && !refusal && !accessRevoked(execution.error)) {
    if (executionReady) executionEpoch = execution.value?.epoch ?? null;
    else if (
      !running &&
      !executionStopped &&
      previous?.access === access &&
      previous.projectId === projectId &&
      previous.selected === selectedEpoch
    )
      executionEpoch = previous.epoch;
  }
  useLayoutEffect(() => {
    eligible.current =
      projectId && selectedEpoch !== undefined
        ? { access, projectId, selected: selectedEpoch, epoch: executionEpoch }
        : null;
  }, [access, projectId, selectedEpoch, executionEpoch]);
  const observeExecution =
    !entryRevoked && !refusal && (!project || executionEpoch !== null);

  const workspace = useWorkspace(
    api,
    nav.taskId ? { kind: "task", id: nav.taskId } : null,
    observeExecution,
    executionEpoch,
    access,
  );
  const [handoffs, setHandoffs] = useState(0);
  const expectedWorkspace = execution.value?.workspaceId;
  const wrongWorkspace =
    !!project &&
    workspace.epoch === executionEpoch &&
    !!expectedWorkspace &&
    [workspace.workspace, workspace.activeRuns].some(
      (read) => read && read.workspaceId !== expectedWorkspace,
    );
  const attached =
    !entryObservation?.pending &&
    !entryError &&
    observeExecution &&
    !handoffs &&
    !wrongWorkspace &&
    workspace.attached &&
    !accessRevoked(workspace.error) &&
    (!project || workspace.epoch === executionEpoch);
  const projectError =
    (refusal?.source === "project" ? refusal.code : undefined) ??
    execution.error ??
    (execution.value?.status === "unavailable"
      ? "unavailable"
      : running && !executionReady && !independent
        ? "Viewer access not confirmed"
        : undefined);
  // Resync invalidates freshness without diagnosing a failure. Keep the
  // viewer's explicit cause separate from the current-data gate below.
  const viewerError =
    (refusal?.source === "viewer" ? refusal.code : undefined) ??
    (observeExecution
      ? (workspace.error ?? (wrongWorkspace ? "stale" : undefined))
      : undefined);
  const initialViewer = useRef(true);
  const connecting =
    initialViewer.current &&
    !workspace.workspace &&
    !workspace.observation &&
    !projectError &&
    !viewerError &&
    !independent &&
    !executionStopped;
  useLayoutEffect(() => {
    if (!connecting) initialViewer.current = false;
  }, [connecting]);

  // A readiness refusal is not a conversation identity failure. Keep readonly
  // history and drafts reachable; only an explicit user action can prepare execution.
  const projectObserved = !!(
    project &&
    (execution.value || execution.error || refusal)
  );
  const signInRequired =
    !!refusal ||
    entryRevoked ||
    accessRevoked(projectError) ||
    accessRevoked(viewerError);
  const conversationAvailable =
    !signInRequired && !!(workspace.workspace || projectObserved);

  const history = useLegacyTaskConnection({
    api,
    project,
    access,
    nav,
    execution,
    workspace,
    independent,
    executionEpoch,
    observeExecution,
    wrongWorkspace,
    signInRequired,
    executionStopped,
    entryError,
    projectError,
    viewerError,
  });

  const lastWorkspace = useRef<string | null>(null);
  // On a direct owner the authenticated active roster already names the
  // workspace before the slower workspace read. Don't mount an editable
  // draft under a provisional namespace (or replace it when history arrives).
  const observedWorkspaceId =
    workspace.workspace?.workspaceId ??
    workspace.activeRuns?.workspaceId ??
    execution.value?.workspaceId;
  const chatWorkspace = observedWorkspaceId ?? lastWorkspace.current;
  useLayoutEffect(() => {
    lastWorkspace.current = chatWorkspace;
  }, [chatWorkspace]);
  const draftNamespace = project ? `checkout:${project.path}` : chatWorkspace;

  const viewIdentity = canonicalJson({
    taskId: nav.taskId,
    chatId: nav.chatId,
    leaf: nav.activitySelection.leaf ?? null,
    scope: nav.scope,
    selectedSnapshot: nav.selectedSnapshot ?? null,
    signInRequired,
    project: project?.id ?? null,
    selectedEpoch: project?.epoch ?? null,
    viewerEpoch: workspace.epoch ?? null,
    attached,
    attachment: workspace.attachmentVersion,
    workspaceContext: workspace.workspace?.context ?? null,
    observationError: workspace.error ?? null,
  });
  const resultTicket = useViewTicket(lifetime, viewIdentity, access);
  const renderedSignal = workspace.allocationSignal;
  const roster = workspace.activeRuns;
  const activeRuns =
    roster?.status === "complete" ? roster.runs : EMPTY_ACTIVE_RUNS;

  // A matching HTTP workspace is not a current task subscription. In
  // particular, render-time scope/epoch changes precede observer cleanup.
  const viewerFresh =
    attached &&
    workspace.readCurrent &&
    !!workspace.epoch &&
    workspace.workspace?.epoch === workspace.epoch &&
    !workspace.error &&
    workspace.transportStatus === "current" &&
    (nav.taskId
      ? history.taskObservation?.connection === "current"
      : !workspace.observation);
  const observationFresh = executionReady && viewerFresh;

  // Safety stop needs the exact rendered viewer and run, not a complete
  // history read or live task socket. Never let a retained button borrow the
  // mutable client's next attachment, even when the owner epoch is unchanged.
  const viewCurrent = useCallback(
    () =>
      mounted.current &&
      lifetime.current(resultTicket) &&
      !access.signal.aborted,
    [lifetime, resultTicket, access],
  );
  const allocated = useCallback(
    (epoch?: string) =>
      viewCurrent() &&
      renderedSignal?.aborted === false &&
      attached &&
      !!workspace.epoch &&
      workspace.epoch === epoch,
    [viewCurrent, renderedSignal, attached, workspace.epoch],
  );
  const actionsReady = observationFresh && workspace.actions;
  const historyActionsUnavailable = actionsReady
    ? ""
    : executionStopped
      ? t("Send a message to enable.")
      : t("Unavailable");
  const [actions] = useState(() => new ViewLifetime());
  const actionId = useViewTicket(actions, String(actionsReady), access);
  const ticket = useMemo<ViewerTicket>(
    () => ({
      allocation: renderedSignal,
      epoch: workspace.epoch,
      attached: allocated,
      current: () =>
        actionsReady && actions.current(actionId) && allocated(workspace.epoch),
    }),
    [
      renderedSignal,
      workspace.epoch,
      allocated,
      actionsReady,
      actions,
      actionId,
    ],
  );

  const refreshWorkspace = workspace.refresh;
  const refreshAfterCancel = useCallback(() => {
    actions.depart();
    refreshWorkspace();
  }, [actions, refreshWorkspace]);
  const stop = useRunCancellation({
    client: api.client,
    roster,
    mounted,
    allocated,
    viewCurrent,
    refresh: refreshAfterCancel,
  });
  const prepareSend = useSendHandoff({
    onPrepareExecution: signInRequired ? undefined : onPrepareExecution,
    access,
    ticket,
    viewCurrent,
    actions,
    actionId,
    navigation,
    mounted,
    lifetime,
    handoffs,
    setHandoffs,
    markPrepared: execution.prepared,
    reconnect: workspace.reconnect,
    whenReady: workspace.whenReady,
  });

  const chatKey = JSON.stringify([
    project?.id,
    nav.chatId,
    nav.activitySelection.leaf,
    project?.epoch,
    execution.value?.epoch ?? workspace.epoch,
  ]);
  const historyEligible = conversationAvailable && !wrongWorkspace;
  const [chatLifetime] = useState(() => new ViewLifetime());
  const chatTicket = useViewTicket(
    chatLifetime,
    `${historyEligible}:${chatKey}`,
    access,
  );
  const navTicket = navigation.current;
  const readSelected = useCallback(
    () =>
      mounted.current &&
      !access.signal.aborted &&
      navigation.current === navTicket &&
      chatLifetime.current(chatTicket),
    [navigation, chatLifetime, chatTicket, navTicket, access],
  );

  // One read capability for the current project, access and navigation. It is
  // independent of the write allocation, and never starts an execution owner.
  const runReader = useMemo<RunReader & { retire(): void }>(() => {
    const pending = new Set<AbortController>();
    const isCurrent = () => historyEligible && readSelected();
    return {
      isCurrent,
      retire() {
        for (const read of pending) read.abort();
      },
      async workbenchRead(request, signal) {
        if (!isCurrent()) return { kind: "error", error: publicError("stale") };
        const controller = new AbortController();
        pending.add(controller);
        const wait = abortScope([controller.signal, signal, access.signal]);
        try {
          const reply = await api.client.workbenchRead(request, wait.signal);
          if (!readSelected() || wait.signal.aborted)
            return { kind: "error", error: publicError("stale") };
          if (reply.kind === "error" && refusedAccess(reply.error.code))
            access.refuse("viewer", reply.error.code);
          return reply;
        } finally {
          wait.dispose();
          pending.delete(controller);
        }
      },
    };
  }, [access, api.client, readSelected, historyEligible]);
  useLayoutEffect(() => () => runReader.retire(), [runReader]);
  const runStream = signInRequired ? undefined : workspace.stream;
  useLayoutEffect(() => {
    attachRunStream(runReader, runStream);
  }, [runReader, runStream]);
  const modelEpoch = observationFresh ? workspace.epoch : undefined;
  const modelStatus = executionStopped
    ? execution.readiness === "not-started"
      ? "not-started"
      : "stopped"
    : !projectError && !viewerError && !independent
      ? "connecting"
      : "unavailable";
  const modelAvailability = useMemo<ModelAvailability>(
    () =>
      modelEpoch
        ? {
            status: "ready",
            epoch: modelEpoch,
            attachmentVersion: workspace.attachmentVersion,
          }
        : { status: modelStatus },
    [modelStatus, modelEpoch, workspace.attachmentVersion],
  );

  const observing = !signInRequired && workspace.attached;
  const rosterSource: RosterSource = {
    client: api.client,
    access,
    stream: workspace.stream,
    allocationSignal: renderedSignal,
    attachmentVersion: workspace.attachmentVersion,
    observeChats: observing && !!workspace.workspace,
    observeWorkflows: observing && observeExecution,
    historyAllowed: !signInRequired && !executionStopped && !independent,
    rosterScope: project
      ? (expectedWorkspace ?? (wrongWorkspace ? null : chatWorkspace))
      : chatWorkspace,
    modelEpoch: executionEpoch ?? workspace.epoch,
    rootLabel: workspace.workspace?.rootLabel,
    wrongWorkspace,
    projectObserved,
    signInRequired,
    conversationAvailable,
    handoffs,
    chatKey,
    readSelected,
    allocated,
    actionCurrent: ticket.current,
    refresh() {
      if (!readSelected() || entryRevoked) return false;
      actions.depart();
      entryObservation?.refresh();
      history.retained.refresh();
      if (observeExecution) refreshWorkspace();
      execution.refresh();
      return true;
    },
    connectionFailed: !!(signInRequired || projectError || viewerError),
    connectionBusy: !!(
      activeRuns.length ||
      entryObservation?.pending ||
      connecting
    ),
    connectionReady: observationFresh && !executionStopped && !independent,
  };

  return {
    client: api.client,
    ticket,
    runReader,
    stream: workspace.stream,
    workspace: workspace.workspace,
    activeRuns,
    activeRunsProjection: roster,
    history,
    rosterSource,
    stop,
    status: {
      entryError,
      readiness: execution.readiness,
      execution: execution.value,
      independent,
      executionStopped,
      wrongWorkspace,
      attached,
      workspaceAttached: workspace.attached,
      projectError,
      viewerError,
      projectObserved,
      signInRequired,
      conversationAvailable,
      observationFresh,
      actionsReady,
      historyActionsUnavailable,
      connecting,
      preparing: handoffs > 0,
    },
    chat: {
      chatKey,
      draftNamespace,
      client: api.client,
      access,
      viewer: ticket,
      readSelected,
      modelAvailability,
      runReader,
      prepareForSend: prepareSend,
      available: conversationAvailable,
      canInterrupt: attached,
      workbenchStream: runStream,
    },
  };
}
