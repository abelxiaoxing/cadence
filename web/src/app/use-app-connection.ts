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
  canonicalJson,
  compareSequence,
  publicError,
} from "../../../src/service-contract.ts";
import { type BrowserClient, browserClient } from "../client/browser";
import type { PreparationProgress } from "../client/conversation-send";
import { refusedAccess } from "../client/observation-read";
import { ObservationAccess } from "../client/observer";
import { type CommandObservation, mergeObservation } from "../client/receipts";
import type { ModelAvailability } from "../client/use-model-catalog";
import { useProjectObservation } from "../client/use-project-observation";
import { useRetainedTaskWorkspace } from "../client/use-retained-task-workspace";
import { useWorkspace } from "../client/use-workspace";
import { ViewLifetime } from "../client/view-lifetime";
import type { RunReader } from "../client/workflow-observation";
import type { ViewerTicket } from "../components/workspace/ChatWorkspace";
import { accessRevoked } from "../components/workspace/WorkspaceNotice";
import { useT } from "../i18n/locale";
import type { ListRequest, ReadCursor } from "../types";
import type { useAppNavigation } from "./use-app-navigation";

export function useAppConnection({
  provided,
  project,
  projectAccess,
  entryObservation,
  onPrepareExecution,
  nav,
}: {
  provided?: BrowserClient;
  project?: ProjectEntry;
  projectAccess?: ObservationAccess;
  entryObservation?: { pending: boolean; error?: string; refresh(): void };
  onPrepareExecution?(
    purpose: ExecutionPreparation,
    signal: AbortSignal,
    location?: ConversationLocation,
    progress?: PreparationProgress,
  ): Promise<string>;
  nav: ReturnType<typeof useAppNavigation>;
}) {
  const { t, tx } = useT();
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
    projectId: string;
    selected: string | null;
    epoch: string;
  }>(null);
  if (project) {
    if (executionReady && execution.value?.epoch)
      eligible.current = {
        projectId: project.id,
        selected: project.epoch,
        epoch: execution.value.epoch,
      };
    else if (
      eligible.current?.projectId !== project.id ||
      eligible.current.selected !== project.epoch ||
      running ||
      executionStopped ||
      refusal ||
      accessRevoked(execution.error)
    )
      eligible.current = null;
  }
  const executionEpoch = eligible.current?.epoch ?? null;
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
  if (
    workspace.workspace ||
    workspace.observation ||
    projectError ||
    viewerError ||
    independent ||
    executionStopped
  )
    initialViewer.current = false;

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

  const retained = useRetainedTaskWorkspace(
    independent && !nav.detached && !signInRequired ? project?.id : undefined,
    nav.taskId,
    execution.value?.workspaceId,
    execution.value?.epoch,
    access,
  );
  const viewerHistoryWorkspace =
    observeExecution &&
    !wrongWorkspace &&
    !signInRequired &&
    (!project || workspace.workspace?.epoch === executionEpoch)
      ? workspace.workspace
      : undefined;
  const historyWorkspace = independent
    ? retained.history?.workspace
    : viewerHistoryWorkspace;
  const historyClient = retained.history?.client ?? api.client;
  const historyKey = `${independent ? "retained" : "viewer"}:${project?.id ?? "direct"}:${historyWorkspace?.epoch ?? ""}:${historyWorkspace?.storeId ?? ""}`;

  const chatWorkspace = useRef<string | null>(null);
  // On a direct owner the authenticated active roster already names the
  // workspace before the slower workspace read. Don't mount an editable
  // draft under a provisional namespace (or replace it when history arrives).
  const observedWorkspaceId =
    workspace.workspace?.workspaceId ??
    workspace.activeRuns?.workspaceId ??
    execution.value?.workspaceId;
  if (observedWorkspaceId) chatWorkspace.current = observedWorkspaceId;
  const draftNamespace = project
    ? `checkout:${project.path}`
    : chatWorkspace.current;

  // Scope/epoch selection can change before the previous observer's cleanup.
  // Never borrow another task's snapshot (including just its watermark).
  const candidate = workspace.observation?.snapshot;
  const taskObservation =
    candidate?.scope.kind === "task" &&
    candidate.scope.id === nav.taskId &&
    candidate.storeId === viewerHistoryWorkspace?.storeId &&
    candidate.epoch === workspace.epoch &&
    (!project || candidate.epoch === executionEpoch)
      ? workspace.observation
      : undefined;

  const [receipts, setReceipts] = useState<CommandObservation[]>([]);
  const [canceling, setCanceling] = useState(new Set<string>());
  const setReceipt = (value: CommandObservation) => {
    if (!nav.mounted.current) return;
    setReceipts((previous) => {
      const index = previous.findIndex(
        (item) => item.commandId === value.commandId,
      );
      if (index < 0) return [...previous, value];
      return previous.map((item, i) =>
        i === index ? mergeObservation(item, value) : item,
      );
    });
  };

  const viewIdentity = canonicalJson({
    taskId: nav.taskId,
    chatId: nav.chatId,
    leaf: nav.activitySelection.leaf ?? null,
    scope: nav.scope,
    selectedSnapshot: nav.selectedSnapshot ?? null,
    detached: nav.detached,
    project: project?.id ?? null,
    selectedEpoch: project?.epoch ?? null,
    viewerEpoch: workspace.epoch ?? null,
    attached,
    attachment: workspace.attachmentVersion,
    workspaceContext: workspace.workspace?.context ?? null,
    observationError: workspace.error ?? null,
  });
  nav.lifetime.current.select(viewIdentity);

  // A deep link may pin an older commit but cannot invent a watermark or
  // borrow an anchor from a different store/scope.
  const historical = retained.history?.workspace;
  const anchorMismatch =
    historical &&
    ((nav.selectedSnapshot &&
      compareSequence(nav.selectedSnapshot, historical.committedSeq) > 0) ||
      (nav.detail &&
        (nav.detail.storeId !== historical.storeId ||
          nav.detail.scope.kind !== nav.scope?.kind ||
          nav.detail.scope.id !== nav.scope?.id ||
          compareSequence(nav.detail.snapshotSeq, historical.committedSeq) >
            0)));
  const historyError =
    retained.error ??
    (anchorMismatch
      ? "History anchor does not match the selected workspace"
      : undefined);
  const snapshotSeq =
    historyWorkspace && !anchorMismatch
      ? (nav.selectedSnapshot ??
        taskObservation?.snapshot.committedSeq ??
        historyWorkspace.committedSeq)
      : undefined;
  const storeId = historyWorkspace?.storeId;
  const unavailableReason =
    historyError ??
    entryError ??
    projectError ??
    viewerError ??
    (signInRequired
      ? "Sign-in required"
      : executionStopped
        ? execution.readiness === "stopped"
          ? "Execution stopped"
          : "Execution not started"
        : undefined);
  const historyPlaceholder = unavailableReason
    ? t("History unavailable: {reason}.", {
        reason: tx(unavailableReason),
      })
    : t("Reading history…");
  const seed: ListRequest | null =
    nav.scope && storeId && snapshotSeq
      ? {
          storeId,
          scope: nav.scope,
          snapshotSeq,
          reader: "messages",
          after: null,
          limit: 50,
        }
      : null;
  const searchSeed: ReadCursor | null =
    nav.scope && storeId && snapshotSeq
      ? {
          storeId,
          scope: nav.scope,
          snapshotSeq,
          query: null,
          recordId: null,
          recordVersion: null,
          field: null,
          offset: 0,
        }
      : null;
  const runs = taskObservation?.snapshot.runs ?? [];
  const resultTicket = nav.lifetime.current.ticket();
  const renderedSignal = workspace.allocationSignal;
  const roster = workspace.activeRuns;
  const activeRuns = roster?.status === "complete" ? roster.runs : [];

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
      nav.mounted.current &&
      nav.lifetime.current.current(resultTicket) &&
      !access.signal.aborted,
    [nav.mounted, nav.lifetime, resultTicket, access],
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
      ? t(
          "Rename and archive need the execution service; it starts with your next Send.",
        )
      : t("Renaming and archiving are unavailable on this connection.");
  const actions = useRef(new ViewLifetime());
  actions.current.select(String(actionsReady));
  const actionId = actions.current.ticket();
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
    [renderedSignal, workspace.epoch, allocated, actionsReady, actionId],
  );

  const latestRoster = useRef(roster);
  latestRoster.current = roster;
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
  });

  const preparation = (purpose: ExecutionPreparation) =>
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
          const selected = nav.navigation.current;
          const departed = () =>
            signal.aborted || nav.navigation.current !== selected;
          nav.lifetime.current.depart();
          setHandoffs((count) => count + 1);
          try {
            const epoch = await onPrepareExecution(
              purpose,
              signal,
              location,
              progress,
            );
            access.check();
            if (departed()) throw access.waitError(signal, "stale");
            execution.prepared(epoch);
            const observation = workspace.reconnect();
            await workspace.whenReady(epoch, signal, observation);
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
              await workspace.whenReady(epoch, signal, observation);
              if (departed() || !next.current())
                throw access.waitError(signal, "stale");
              return next;
            });
          } finally {
            setHandoffs((count) => count - 1);
          }
        }
      : undefined;
  const prepareSend = preparation("send");
  const preparePlan = preparation("plan-validation");

  const result = (value: CommandObservation) => {
    setReceipt(value);
    if (value.receipt && nav.lifetime.current.current(resultTicket)) {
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
      error: t("Stop requested; settlement is not yet confirmed."),
    });
    void api.client
      .cancel({ commandId, epoch, runId })
      .then((reply) => {
        result(
          reply.kind === "ok"
            ? { commandId, receipt: reply.value }
            : {
                commandId,
                error: t(
                  "{code}; cancellation effect {effect}. Read the receipt again.",
                  { code: reply.error.code, effect: reply.error.effect },
                ),
              },
        );
      })
      .catch(() =>
        setReceipt({
          commandId,
          error: t("Cancellation effect uncertain. Read the receipt again."),
        }),
      )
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
  const latestChat = useRef(chatKey);
  latestChat.current = chatKey;
  const navTicket = nav.navigation.current;
  const readSelected = useCallback(
    () =>
      nav.mounted.current &&
      !access.signal.aborted &&
      nav.navigation.current === navTicket &&
      latestChat.current === chatKey,
    [nav.mounted, nav.navigation, chatKey, navTicket, access],
  );

  // One read capability for the current project, access and navigation. It is
  // independent of the write allocation, and never starts an execution owner.
  const historyEligible = conversationAvailable && !wrongWorkspace;
  const runReader = useMemo<RunReader & { retire(): void }>(() => {
    const pending = new Set<AbortController>();
    return {
      retire() {
        for (const read of pending) read.abort();
      },
      async workbenchRead(request, signal) {
        if (!historyEligible || !readSelected())
          return { kind: "error", error: publicError("stale") };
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
  const connecting = initialViewer.current && !projectError && !viewerError;
  const modelAvailability: ModelAvailability = executionStopped
    ? {
        status:
          execution.readiness === "not-started" ? "not-started" : "stopped",
      }
    : observationFresh && workspace.epoch
      ? {
          status: "ready",
          epoch: workspace.epoch,
          attachmentVersion: workspace.attachmentVersion,
        }
      : {
          status:
            !projectError && !viewerError && !independent
              ? "connecting"
              : "unavailable",
        };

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
    preparePlan,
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
