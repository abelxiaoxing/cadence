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
import type {
  ExecutionPreparation,
  ProjectEntry,
} from "../../../src/service/contracts/gateway.ts";
import type { ConversationLocation } from "../../../src/service/contracts/models.ts";
import {
  type ActiveRuns,
  canonicalJson,
  publicError,
} from "../../../src/service-contract.ts";
import { type BrowserClient, browserClient } from "../client/browser";
import type { PreparationProgress } from "../client/conversation-send";
import type { GatewayStreamClient } from "../client/gateway-stream";
import { refusedAccess } from "../client/observation-read";
import { ObservationAccess } from "../client/observer";
import { type CommandObservation, mergeObservation } from "../client/receipts";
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
import type { useAppNavigation } from "./use-app-navigation";
import { useLegacyTaskConnection } from "./use-legacy-task-connection";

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
  nav,
}: {
  provided?: BrowserClient;
  project?: ProjectEntry;
  projectAccess?: ObservationAccess;
  entryObservation?: { pending: boolean; error?: string; refresh(): void };
  gatewayStream?: GatewayStreamClient;
  onPrepareExecution?(
    purpose: ExecutionPreparation,
    signal: AbortSignal,
    location?: ConversationLocation,
    progress?: PreparationProgress,
  ): Promise<string>;
  nav: ReturnType<typeof useAppNavigation>;
}) {
  const { t } = useT();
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
    !nav.detached && observeExecution,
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
    !nav.detached &&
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
    !nav.detached &&
    !signInRequired &&
    !!(workspace.workspace || projectObserved);

  const {
    retained,
    viewerHistoryWorkspace,
    historyClient,
    historyKey,
    taskObservation,
    historyError,
    snapshotSeq,
    historyPlaceholder,
    seed,
    searchSeed,
    runs,
  } = useLegacyTaskConnection({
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

  const [receipts, setReceipts] = useState<CommandObservation[]>([]);
  const [canceling, setCanceling] = useState(() => new Set<string>());
  const { mounted, lifetime, navigation } = nav;
  const setReceipt = useCallback(
    (value: CommandObservation) => {
      if (!mounted.current) return;
      setReceipts((previous) => {
        const index = previous.findIndex(
          (item) => item.commandId === value.commandId,
        );
        if (index < 0) return [...previous, value];
        return previous.map((item, i) =>
          i === index ? mergeObservation(item, value) : item,
        );
      });
    },
    [mounted],
  );

  const viewIdentity = canonicalJson({
    taskId: nav.taskId,
    chatId: nav.chatId,
    leaf: nav.activitySelection.leaf ?? null,
    scope: nav.scope,
    selectedSnapshot: nav.selectedSnapshot ?? null,
    detached: nav.detached,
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
      ? taskObservation?.connection === "current"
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
    [mounted, lifetime, resultTicket, access],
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
  const [actions] = useState(() => ({ current: new ViewLifetime() }));
  const actionId = useViewTicket(actions.current, String(actionsReady), access);
  const ticket = useMemo<ViewerTicket>(
    () => ({
      allocation: renderedSignal,
      epoch: workspace.epoch,
      attached: allocated,
      current: () =>
        actionsReady &&
        actions.current.current(actionId) &&
        allocated(workspace.epoch),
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

  const latestRoster = useRef(roster);
  useLayoutEffect(() => {
    latestRoster.current = roster;
  }, [roster]);
  // Only the explicit operation that requested a new observation may receive
  // its committed action ticket. Older handlers retain their original signal.
  const claim = useRef<{
    epoch: string;
    previous?: AbortSignal;
    accept(ticket: ViewerTicket): void;
  }>(undefined);
  useLayoutEffect(() => {
    const request = claim.current;
    if (
      request &&
      request.epoch === ticket.epoch &&
      request.previous !== ticket.allocation &&
      ticket.current()
    )
      request.accept(ticket);
  }, [ticket]);

  const { reconnect, whenReady } = workspace;
  const prepared = useRef(execution.prepared);
  useLayoutEffect(() => {
    prepared.current = execution.prepared;
  }, [execution.prepared]);
  const prepareSend = useMemo(
    () =>
      onPrepareExecution && !signInRequired
        ? async (
            signal: AbortSignal,
            location?: ConversationLocation,
            progress?: PreparationProgress,
          ) => {
            access.check();
            if (
              signal.aborted ||
              !viewCurrent() ||
              !actions.current.current(actionId) ||
              renderedSignal?.aborted ||
              handoffs ||
              claim.current
            )
              throw new Error("stale");
            const selected = navigation.current;
            const markPrepared = prepared.current;
            const departed = () =>
              signal.aborted ||
              !mounted.current ||
              navigation.current !== selected;
            lifetime.depart();
            setHandoffs((count) => count + 1);
            try {
              const epoch = await onPrepareExecution(
                "send",
                signal,
                location,
                progress,
              );
              access.check();
              if (departed()) throw access.waitError(signal, "stale");
              markPrepared(epoch);
              const observation = reconnect();
              await whenReady(epoch, signal, observation);
              access.check();
              if (departed()) throw access.waitError(signal, "stale");
              // whenReady observes service data, not a React commit. Release
              // the handoff in finally and wait within the same caller deadline.
              return new Promise<ViewerTicket>((resolve, reject) => {
                const clear = () => {
                  claim.current = undefined;
                  signal.removeEventListener("abort", stop);
                  access.signal.removeEventListener("abort", stop);
                };
                const stop = () => {
                  clear();
                  reject(access.waitError(signal, "stale"));
                };
                signal.addEventListener("abort", stop, { once: true });
                access.signal.addEventListener("abort", stop, { once: true });
                claim.current = {
                  epoch,
                  previous: renderedSignal,
                  accept(next) {
                    clear();
                    resolve(next);
                  },
                };
              }).then(async (next) => {
                // Pin the committed allocation through the final observer check.
                if (departed() || !next.current())
                  throw access.waitError(signal, "stale");
                await whenReady(epoch, signal, observation);
                if (departed() || !next.current())
                  throw access.waitError(signal, "stale");
                return next;
              });
            } finally {
              setHandoffs((count) => count - 1);
            }
          }
        : undefined,
    [
      onPrepareExecution,
      signInRequired,
      access,
      viewCurrent,
      actions,
      actionId,
      renderedSignal,
      handoffs,
      navigation,
      mounted,
      lifetime,
      reconnect,
      whenReady,
    ],
  );

  const result = (value: CommandObservation) => {
    setReceipt(value);
    if (value.receipt && viewCurrent()) {
      actions.current.depart();
      workspace.refresh();
    }
  };
  const cancel = (runId: string) => {
    const original = activeRuns.find((run) => run.runId === runId);
    const latest = latestRoster.current;
    if (
      !original ||
      !allocated(original.epoch) ||
      latest?.status !== "complete" ||
      latest.epoch !== original.epoch ||
      !latest.runs.some(
        (run) =>
          run.runId === runId &&
          run.taskId === original.taskId &&
          run.operationId === original.operationId &&
          run.epoch === original.epoch,
      ) ||
      canceling.has(runId)
    )
      return;
    const commandId = crypto.randomUUID();
    const epoch = original.epoch;
    setCanceling((prev) => new Set(prev).add(runId));
    setReceipt({
      commandId,
      error: t("Stopping…"),
    });
    void api.client
      .cancel({ commandId, epoch, runId })
      .then((reply) => {
        if (reply.kind === "error")
          console.warn("[cadence] cancel failed:", reply.error);
        result(
          reply.kind === "ok"
            ? { commandId, receipt: reply.value }
            : {
                commandId,
                error: t("Cancel status unconfirmed."),
              },
        );
      })
      .catch(() => {
        console.warn("[cadence] cancel uncertain:", { commandId, runId });
        setReceipt({
          commandId,
          error: t("Cancel status unconfirmed."),
        });
      })
      .finally(() => {
        // This locks only the in-flight request, not the run's settlement. A
        // refusal/lost reply must not remove explicit safety stop authority.
        // Retain the receipt; another click is explicit, never an automatic retry.
        if (nav.mounted.current)
          setCanceling((previous) => {
            const next = new Set(previous);
            next.delete(runId);
            return next;
          });
      });
  };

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
    [mounted, navigation, chatLifetime, chatTicket, navTicket, access],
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

  return {
    api,
    access,
    entryError,
    entryRevoked,
    execution,
    independent,
    executionStopped,
    executionEpoch,
    observeExecution,
    workspace,
    handoffs,
    expectedWorkspace,
    wrongWorkspace,
    attached,
    projectError,
    viewerError,
    projectObserved,
    signInRequired,
    conversationAvailable,
    retained,
    viewerHistoryWorkspace,
    historyClient,
    historyKey,
    chatWorkspace,
    draftNamespace,
    taskObservation,
    runs,
    historyError,
    snapshotSeq,
    historyPlaceholder,
    seed,
    searchSeed,
    activeRuns,
    observationFresh,
    allocated,
    actionsReady,
    historyActionsUnavailable,
    actions,
    ticket,
    prepareSend,
    receipts,
    setReceipt,
    canceling,
    cancel,
    chatKey,
    readSelected,
    runReader,
    connecting,
    modelAvailability,
  };
}
