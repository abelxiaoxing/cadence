/** Conversation/context/model/cadence-mode observation hooks and activity/diagnostic projections. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { abortScope } from "../../../../../src/abort-scope.ts";
import type { ConversationLocation } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { publicError } from "../../../../../src/service-contract.ts";
import { contextUsage } from "../../../client/context-usage";
import type { ConversationViewCache } from "../../../client/conversation-cache";
import {
  CHAT_EARLIER_TURNS,
  CHAT_INITIAL_TURNS,
  IDLE_MS,
  unsettled,
} from "../../../client/conversation-reader";
import type { PreviewModels } from "../../../client/model-preview";
import { refusedAccess } from "../../../client/observation-read";
import type {
  ObservationAccess,
  WorkbenchStreamClient,
} from "../../../client/observer";
import { activityRoute, chatFromLocation } from "../../../client/project-route";
import { useConversation } from "../../../client/use-conversation";
import {
  type CatalogClient,
  type ModelAvailability,
  useModelCatalog,
} from "../../../client/use-model-catalog";
import { useWorkbench } from "../../../client/use-workbench";
import {
  type ChatDiagnostics,
  type ConversationActivity,
  observedReplyClock,
  READING_GRACE_MS,
  type ViewerTicket,
} from "./types";

export function useChatReaders({
  client,
  id,
  initialCwd,
  initialLeaf,
  freshNew,
  available,
  actionsReady,
  viewer,
  access,
  readSelected,
  modelAvailability,
  previewModels,
  observe,
  preparing,
  pending,
  conversationCache,
  workbenchStream,
  onLocation,
}: {
  client: ServiceClient;
  id: string;
  initialCwd?: string;
  initialLeaf: string | null;
  freshNew: boolean;
  available: boolean;
  actionsReady: boolean;
  viewer?: ViewerTicket;
  access?: ObservationAccess;
  readSelected?(): boolean;
  modelAvailability: ModelAvailability;
  previewModels?: PreviewModels;
  observe: number;
  preparing: boolean;
  pending: string;
  conversationCache?: ConversationViewCache;
  workbenchStream?: WorkbenchStreamClient;
  onLocation?(location: ConversationLocation): void;
}) {
  const replacedHeads = useRef(new WeakSet<ChatSummary>());
  const [modelReads, setModelReads] = useState(0);
  const [syncedContext, setSyncedContext] = useState<{
    epoch: string;
    from: number | "unobserved";
    min: number;
    max: number;
  } | null>(null);

  const readSelectedRef = useRef(readSelected);
  readSelectedRef.current = readSelected;

  // History GETs do not borrow an execution attachment. Attribute a denial
  // only to the project/conversation that issued this read. Keep `reader`
  // referentially stable across `!projectObserved -> projectObserved` so
  // `ConversationReader` is never torn down or flashed empty when readiness lands.
  const reader = useMemo<Pick<ServiceClient, "workbenchRead">>(
    () => ({
      async workbenchRead(request, signal) {
        const wait = abortScope([signal, access?.signal]);
        try {
          if (wait.signal.aborted || readSelectedRef.current?.() === false)
            return { kind: "error", error: publicError("stale") };
          const reply = await client.workbenchRead(request, wait.signal);
          if (wait.signal.aborted || readSelectedRef.current?.() === false)
            return { kind: "error", error: publicError("stale") };
          if (
            reply.kind === "ok" &&
            reply.value.kind === "conversation" &&
            !reply.value.continues &&
            reply.value.summary
          )
            replacedHeads.current.add(reply.value.summary);
          if (reply.kind === "error" && refusedAccess(reply.error.code))
            access?.refuse("viewer", reply.error.code);
          return reply;
        } finally {
          wait.dispose();
        }
      },
    }),
    [client, access],
  );

  // Once a fresh empty conversation is confirmed clean (or while the owner WS
  // stream delivers dirty signals), back off context/mode polls automatically.
  const [idlePoll, setIdlePoll] = useState(false);
  const pollInterval = workbenchStream?.connected
    ? 30000
    : idlePoll
      ? IDLE_MS
      : 1000;
  const contextRead = useWorkbench(
    reader,
    available && initialCwd
      ? { kind: "conversation-context", location: { id, cwd: initialCwd } }
      : null,
    pollInterval,
  );
  const context =
    contextRead.value?.kind === "conversation-context"
      ? contextRead.value.context
      : undefined;
  const contextKnown = !!context && !contextRead.error;
  const locationCwd = context?.cwd ?? initialCwd;

  const modelClient = useMemo<CatalogClient>(
    () => ({
      models: (signal, reload, refreshNetwork) =>
        locationCwd
          ? client.models(
              signal,
              { id, cwd: locationCwd },
              reload,
              refreshNetwork,
            )
          : Promise.resolve({
              kind: "error",
              error: publicError("unavailable"),
            }),
    }),
    [client, id, locationCwd],
  );

  const modelChoiceClient = useMemo<Pick<ServiceClient, "chooseModel">>(
    () => ({
      chooseModel: (request) =>
        locationCwd &&
        actionsReady &&
        (!viewer ||
          (viewer.current() && request.expected.epoch === viewer.epoch))
          ? client.chooseModel(request, { id, cwd: locationCwd })
          : Promise.resolve({ kind: "error", error: publicError("stale") }),
    }),
    [client, actionsReady, locationCwd, viewer, id],
  );

  // On a freshly minted new conversation with an already-ready owner, fetch
  // live models in parallel with contextRead and avoid spawning an offline
  // preview child while the live owner is merely completing a routine read.
  const readyForFreshModels =
    freshNew && available && !contextRead.error && !!locationCwd;
  const availability: ModelAvailability = preparing
    ? { status: "preparing" }
    : modelAvailability.status === "ready" &&
        (!available || (!contextKnown && !readyForFreshModels))
      ? { status: contextRead.error ? "unavailable" : "connecting" }
      : modelAvailability;
  const latestAvailability = useRef(availability);
  latestAvailability.current = availability;

  const observedContextRev: number | "unobserved" =
    context?.revision ?? (readyForFreshModels ? 0 : "unobserved");
  const catalogContextRev =
    syncedContext &&
    availability.status === "ready" &&
    syncedContext.epoch === availability.epoch &&
    typeof observedContextRev === "number" &&
    observedContextRev >= syncedContext.min &&
    observedContextRev <= syncedContext.max
      ? syncedContext.from
      : observedContextRev;
  const modelRead = useModelCatalog(
    modelClient,
    availability,
    `${modelReads}:${catalogContextRev}`,
    (modelAvailability.status === "ready" && available && !contextRead.error) ||
      availability.status === "connecting"
      ? undefined
      : previewModels,
  );

  const onLocationRef = useRef(onLocation);
  onLocationRef.current = onLocation;
  useEffect(() => {
    if (contextKnown && locationCwd)
      onLocationRef.current?.({ id, cwd: locationCwd });
  }, [contextKnown, id, locationCwd]);

  // The address names the branch shown (`rememberBranch` keeps it current),
  // so a remount or a refresh opens on it again.
  const entryLeaf = useMemo(
    () =>
      typeof window !== "undefined" && chatFromLocation() === id
        ? activityRoute(window.location.hash, id).leaf
        : initialLeaf,
    [id, initialLeaf],
  );
  const conversation = useConversation(
    reader,
    id,
    available,
    modelAvailability.status === "ready" ? modelAvailability : null,
    entryLeaf,
    {
      cache: conversationCache,
      initialTurns: CHAT_INITIAL_TURNS,
      earlierTurns: CHAT_EARLIER_TURNS,
      stream: workbenchStream,
    },
  );
  const { turns } = conversation;
  // Separate readonly visual snapshots (including LRU cache hits) from
  // authoritative server head confirmation (`observed`). Only confirmed heads
  // unlock Send, projectSend attribution, replyClock, and selection authority.
  const hasDisplaySnapshot = conversation.summary !== undefined;
  const observed = !conversation.cached && conversation.summary !== undefined;

  const workflow = useWorkbench(
    reader,
    available
      ? { kind: "cadence-conversation", id, leaf: conversation.leaf }
      : null,
    pollInterval,
  );
  const contextNudge = contextRead.nudge;
  const workflowNudge = workflow.nudge;
  useEffect(() => {
    if (!available || !workbenchStream) return;
    return workbenchStream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      if (event.conversationId !== undefined && event.conversationId !== id)
        return;
      if (event.topics.includes("context")) contextNudge();
      if (event.topics.includes("cadence")) workflowNudge();
    });
  }, [available, workbenchStream, id, contextNudge, workflowNudge]);
  const [editedRecord, setEditedRecord] = useState<{
    leaf: string | null;
    state?: CadenceConversation;
  }>();
  const currentLeaf = conversation.leaf;
  const setEditedState: Dispatch<
    SetStateAction<CadenceConversation | undefined>
  > = useCallback(
    (update) => {
      setEditedRecord((prev) => {
        const base = prev?.leaf === currentLeaf ? prev.state : undefined;
        const next = typeof update === "function" ? update(base) : update;
        return next ? { leaf: currentLeaf, state: next } : undefined;
      });
    },
    [currentLeaf],
  );
  const editedState =
    editedRecord?.leaf === currentLeaf ? editedRecord.state : undefined;
  const polledState =
    workflow.value?.kind === "cadence-conversation"
      ? workflow.value.state
      : undefined;
  const state =
    polledState &&
    editedState?.id === id &&
    editedState.revision > polledState.revision
      ? editedState
      : polledState;
  const cadence = state?.enabled === true;
  // Ordinary chat never depends on the Cadence record: a failed mode read
  // still allows an ordinary Send, which the owner refuses if Cadence is on.
  const modeObserved = !!state || !!workflow.error;
  // A degraded record (notice) is shown but takes no Cadence action.
  const cadenceKnown = !!state && !workflow.error && !state.notice;
  const latestState = useRef(state);
  latestState.current = state;

  const summary = conversation.summary ?? undefined;
  const status = summary?.status;
  const running = unsettled(status);
  const liveRun = running ? summary?.live : undefined;
  const lastTurn = turns.at(-1)?.header;
  const replyClock = observedReplyClock(conversation, id, !!pending);

  // The branch's context size beside the window of the model that reported
  // it, from the catalog already read here; each head read is a new object.
  const {
    tokens: usedTokens,
    provider: usedProvider,
    model: usedModel,
  } = conversation.context ?? {};
  const modelEntries = modelRead.catalog?.entries ?? modelRead.preview?.entries;
  const usage = useMemo(
    () =>
      usedTokens === undefined ||
      usedProvider === undefined ||
      usedModel === undefined
        ? undefined
        : contextUsage(
            { tokens: usedTokens, provider: usedProvider, model: usedModel },
            modelEntries,
          ),
    [usedTokens, usedProvider, usedModel, modelEntries],
  );

  // Each head read is a new object; the totals themselves change rarely.
  const {
    input: cacheInput,
    read: cacheRead,
    write: cacheWrite,
    costUsd: cacheCostUsd,
  } = conversation.cache ?? {};
  const cache = useMemo(
    () =>
      cacheInput === undefined ||
      cacheRead === undefined ||
      cacheWrite === undefined
        ? undefined
        : {
            input: cacheInput,
            read: cacheRead,
            write: cacheWrite,
            ...(cacheCostUsd !== undefined ? { costUsd: cacheCostUsd } : {}),
          },
    [cacheInput, cacheRead, cacheWrite, cacheCostUsd],
  );

  const observeConversation = conversation.refresh;
  const contextRefresh = contextRead.refresh;
  const workflowRefresh = workflow.refresh;
  const prevReadSelected = useRef({ readSelected, available });
  useEffect(() => {
    const prev = prevReadSelected.current;
    prevReadSelected.current = { readSelected, available };
    // Explicit re-selection (e.g. clicking a failed conversation in the sidebar
    // bumps `navTicket` and mints a new `readSelected`) recovers in place without
    // tearing down the reader. Skip the initial `!available -> available` handoff
    // where `setActive(true)` already starts the first authoritative read.
    if (prev.available && available && prev.readSelected !== readSelected) {
      observeConversation();
      contextRefresh();
      workflowRefresh();
    }
  }, [
    readSelected,
    available,
    observeConversation,
    contextRefresh,
    workflowRefresh,
  ]);
  useEffect(() => {
    // Readonly: the header shows a new name once the head read states it.
    if (observe) observeConversation();
  }, [observe, observeConversation]);

  return {
    replacedHeads,
    reader,
    readSelected,
    setIdlePoll,
    contextRead,
    context,
    contextKnown,
    modelChoiceClient,
    setModelReads,
    setSyncedContext,
    observedContextRev,
    availability,
    latestAvailability,
    modelRead,
    conversation,
    turns,
    hasDisplaySnapshot,
    observed,
    workflow,
    setEditedState,
    state,
    cadence,
    modeObserved,
    cadenceKnown,
    latestState,
    summary,
    status,
    running,
    liveRun,
    lastTurn,
    replyClock,
    usage,
    cache,
  };
}

export function useChatPresence({
  id,
  available,
  freshNew,
  activitySelected,
  draft,
  imageCount,
  received,
  pending,
  busy,
  preparing,
  activeWorkflowIds,
  runs,
  liveWorkflow,
  workflowClock,
  flowsError,
  flowsRefresh,
  canPrepareOnly,
  alive,
  access,
  onDiagnostics,
  onActivity,
  readers,
}: {
  id: string;
  available: boolean;
  freshNew: boolean;
  activitySelected: boolean;
  draft: string;
  imageCount: number;
  received: string;
  pending: string;
  busy: boolean;
  preparing: boolean;
  activeWorkflowIds: readonly string[];
  runs: readonly string[];
  liveWorkflow: boolean;
  workflowClock: boolean;
  flowsError?: string;
  flowsRefresh(): void;
  canPrepareOnly: boolean;
  alive: RefObject<boolean>;
  access?: ObservationAccess;
  onDiagnostics?(diagnostics: ChatDiagnostics): void;
  onActivity?(activity: ConversationActivity): void;
  readers: ReturnType<typeof useChatReaders>;
}) {
  const {
    contextRead,
    contextKnown,
    conversation,
    turns,
    hasDisplaySnapshot,
    observed,
    workflow,
    state,
    cadence,
    modeObserved,
    cadenceKnown,
    summary,
    running,
    replyClock,
    usage,
    cache,
    modelRead,
    setIdlePoll,
  } = readers;

  const contextError = available ? contextRead.error : undefined;
  const headError = available ? conversation.error || undefined : undefined;
  const workflowError = available ? workflow.error : undefined;
  const runsError = available ? flowsError : undefined;

  const retryRead = useRef(() => {});
  retryRead.current = () => {
    if (!alive.current || access?.signal.aborted) return;
    if (contextError) contextRead.refresh();
    if (headError) conversation.refresh();
    if (workflow.error) workflow.refresh();
    if (runsError) flowsRefresh();
  };

  useEffect(() => {
    onDiagnostics?.({
      context: contextError,
      head: headError,
      prepareOnly: canPrepareOnly,
      workflow: workflowError,
      runs: runsError,
      retry: () => retryRead.current(),
    });
  }, [
    contextError,
    headError,
    workflowError,
    runsError,
    canPrepareOnly,
    onDiagnostics,
  ]);

  const hasRecord =
    !!summary ||
    conversation.count > 0 ||
    turns.length > 0 ||
    !!conversation.attempt ||
    conversation.pending.length > 0 ||
    conversation.undelivered.length > 0 ||
    conversation.commands.length > 0 ||
    runs.length > 0 ||
    activeWorkflowIds.length > 0 ||
    !!state?.archivedProposal ||
    !!state?.design ||
    !!state?.head ||
    !!state?.notice;

  const observedEmpty =
    available &&
    conversation.summary === null &&
    !conversation.error &&
    !hasRecord &&
    !activitySelected;

  // An explicitly clicked "New conversation" (never URL/history navigation)
  // presents the centered welcome layout immediately while background reads
  // verify it; any read error or record retires this fast path at once.
  const freshEntry =
    freshNew &&
    available &&
    !received &&
    !hasRecord &&
    !activitySelected &&
    !conversation.error &&
    !contextRead.error &&
    !workflow.error &&
    !state?.notice;

  // Keep an already-observed first draft in place across preparation or a
  // failed read. Never infer a new conversation from an unread history.
  const wasEmpty = useRef(false);
  useLayoutEffect(() => {
    if (observedEmpty || hasRecord) wasEmpty.current = observedEmpty;
  }, [observedEmpty, hasRecord]);

  const centerEntry =
    !received &&
    !hasRecord &&
    !activitySelected &&
    (observedEmpty || wasEmpty.current || freshEntry);

  const emptyConversation =
    centerEntry &&
    !pending &&
    !received &&
    !hasRecord &&
    draft === "" &&
    imageCount === 0;

  const waitingInitialRead =
    available &&
    !conversation.error &&
    !contextRead.error &&
    !workflow.error &&
    (!observed ||
      !contextKnown ||
      !modeObserved ||
      (turns.length === 0 && conversation.count > 0));

  const [readingShown, setReadingShown] = useState(false);
  useEffect(() => {
    if (!waitingInitialRead) {
      setReadingShown(false);
      return;
    }
    const timer = setTimeout(() => setReadingShown(true), READING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [waitingInitialRead]);

  const slowReading = readingShown && waitingInitialRead;
  const replyReading =
    available && !conversation.error && !observed && !readingShown;
  const observedModel =
    modelRead.catalog?.selected ?? modelRead.catalog?.remembered ?? undefined;

  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  const summaryTitle = summary?.title;
  // The branch may have changed in place since the workspace was mounted.
  // Report its actual selection, not a moving tip or the initial URL alone.
  const selectedLeaf = conversation.pinned ? conversation.leaf : null;
  const current =
    available &&
    summary?.id === id &&
    summary.status !== "unknown" &&
    !headError &&
    !contextError &&
    !workflowError &&
    !runsError
      ? readers.readSelected
      : undefined;
  const attention: "design" | undefined =
    state?.enabled &&
    !running &&
    !busy &&
    state.design &&
    !state.design.submitted
      ? "design"
      : undefined;
  useLayoutEffect(() => {
    onActivityRef.current?.({
      id,
      ...(current ? { selection: { leaf: selectedLeaf, current } } : {}),
      ...(summaryTitle ? { title: summaryTitle } : {}),
      turns: conversation.count,
      replyClock,
      ...(workflowClock ? { workflowClock: true } : {}),
      ...(replyReading ? { reading: true } : {}),
      ...(centerEntry ? { centerEntry: true } : {}),
      ...(emptyConversation ? { empty: true } : {}),
      ...(usage ? { context: usage } : {}),
      ...(cache ? { cache } : {}),
      ...(observedModel ? { model: observedModel } : {}),
      ...(attention ? { attention } : {}),
    });
  }, [
    id,
    summaryTitle,
    selectedLeaf,
    current,
    conversation.count,
    replyClock,
    workflowClock,
    replyReading,
    centerEntry,
    emptyConversation,
    usage,
    cache,
    observedModel,
    attention,
  ]);

  const settledIdle =
    observed &&
    !conversation.error &&
    !running &&
    !unsettled(summary?.status) &&
    !conversation.pending.length &&
    !activeWorkflowIds.length &&
    !liveWorkflow;
  const canIdlePoll =
    (observedEmpty || settledIdle) &&
    contextKnown &&
    cadenceKnown &&
    !cadence &&
    !busy &&
    !pending &&
    !preparing;
  const prevIdlePoll = useRef(false);
  useEffect(() => {
    const leavingIdle = prevIdlePoll.current && !canIdlePoll && available;
    prevIdlePoll.current = canIdlePoll;
    setIdlePoll(canIdlePoll);
    if (leavingIdle) {
      contextRead.refresh();
      workflow.refresh();
    }
  }, [
    canIdlePoll,
    available,
    contextRead.refresh,
    workflow.refresh,
    setIdlePoll,
  ]);

  const showTranscriptReading =
    readingShown &&
    available &&
    !conversation.error &&
    !centerEntry &&
    (!hasDisplaySnapshot || (turns.length === 0 && conversation.count > 0));

  const retire = useCallback(() => {
    wasEmpty.current = false;
  }, []);

  return {
    headError,
    hasRecord,
    observedEmpty,
    freshEntry,
    wasEmpty,
    centerEntry,
    waitingInitialRead,
    readingShown,
    slowReading,
    showTranscriptReading,
    retire,
  };
}
