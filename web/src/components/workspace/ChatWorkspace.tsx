/* Adapted from pi-web-ui ChatInput/MessageList: bottom composer, streaming
 * transcript, tool cards and per-conversation drafts. MIT (c) 2026 xing-shuyin.
 * No upstream prompt, dispatch tool, queue, plugin or subagent runtime.
 * Cadence: the branch shown (the view) and the entry the next message
 * continues (the anchor) are separate. Choosing a branch, a version or a
 * question only reads; an anchor only changes what the next Send names. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatSummary } from "../../../../src/service/contracts/workbench.ts";
import { draftKey as selectDraftKey } from "../../client/conversation-send";
import { useWorkspaceGit } from "../../client/use-workspace-git";
import { useT } from "../../i18n/locale";
import { SectionBoundary } from "../../layout/SectionBoundary";
import type { ChatComposerProps } from "./ChatComposer";
import { ChatTurnView } from "./ChatTurnView";
import { OrdinarySendFeedback } from "./ChatWelcome";
import "./conversation-entry.css";
import { ChatComposerDock } from "./chat/ChatComposerDock";
import { useChatDecisionViews } from "./chat/ChatDecisionPanel";
import { ChatHeader } from "./chat/ChatHeader";
import { ChatSearchBar } from "./chat/ChatSearchBar";
import { ChatTranscript, ReplyAnnouncement } from "./chat/ChatTranscript";
import {
  deriveComposerState,
  deriveWaitingAndImageLock,
} from "./chat/derive-composer-state";
import { projectSend, type SendEcho } from "./chat/send-lifecycle";
import {
  type ChatActs,
  type ChatDiagnostics,
  type ChatWorkspaceProps,
  type ConversationActivity,
  followLatest,
  followsLatest,
  NO_ACTIVE_RUNS,
  observedReplyClock,
  READING_GRACE_MS,
  type ReplyClock,
  type ViewerTicket,
} from "./chat/types";
import { useChatBranching } from "./chat/use-chat-branching";
import { useChatDraft, useDraftEditing } from "./chat/use-chat-draft";
import { useChatPresence, useChatReaders } from "./chat/use-chat-observation";
import { useChatScroll } from "./chat/use-chat-scroll";
import {
  useChatSend,
  useChatSendState,
  useSendObservation,
} from "./chat/use-chat-send";
import { useChatTools } from "./chat/use-chat-tools";
import { useChatWorkflow } from "./chat/use-chat-workflow";
import {
  deriveWorkspaceEntryAttribute,
  deriveWorkspaceModeAndSend,
  nextSyncedContextRange,
  resolveModeToggleOutcome,
} from "./chat/workspace-capabilities";
import { ExecutionDeck } from "./ExecutionDeck";
import {
  conversationDeckRuns,
  deckStartedAt,
  dockedResearch,
} from "./execution-deck-helpers";
import { WorkflowStop } from "./workflow/WorkflowLine";

export type { ChatSummary };
export {
  type ChatDiagnostics,
  ChatTurnView,
  type ChatWorkspaceProps,
  type ConversationActivity,
  followLatest,
  followsLatest,
  observedReplyClock,
  READING_GRACE_MS,
  type ReplyClock,
  type ViewerTicket,
};

export function ChatWorkspace({
  client,
  id,
  workspaceId,
  initialCwd,
  initialLeaf = null,
  freshNew = false,
  focusRequest = 0,
  searchRequest = 0,
  exportRequest = 0,
  pendingSearchJump,
  onSearchJumpConsumed,
  activitySelected = false,
  onLocation,
  onActivity,
  enabled,
  actionsReady = enabled,
  viewer,
  access,
  readSelected,
  runReader,
  onDiagnostics,
  prepareForSend,
  legacyWorkspaceId,
  directoryNamespaces = [],
  available = enabled,
  canInterrupt = enabled,
  canCancelWorkflow,
  modelAvailability,
  previewModels,
  fallbackModel = null,
  conversationCache,
  workbenchStream,
  initialDraft,
  onDraftApplied,
  onModelChanged,
  onChanged,
  favoriteModels,
  onOpenModelSettings,
  reference,
  onReferenceUsed,
  hidden = false,
  observe = 0,
  onOpenAgent,
  activeWorkflowIds = NO_ACTIVE_RUNS,
  onAgents,
  onBranches,
  onOpenBranches,
  mobile = false,
  workingFolder,
  knownProjectPaths,
  onOpenFolder,
}: ChatWorkspaceProps) {
  const { t, tx, locale } = useT();
  const alive = useRef(true);
  // Each render's handlers, for callers that keep one callback across renders:
  // memoized turn rows, the Branches tab and effects.
  const acts = useRef<ChatActs>({
    chooseBranch() {},
    followSend() {},
    show() {},
    stepVersion() {},
  });

  const [draftKey] = useState(() =>
    selectDraftKey(workspaceId, id, legacyWorkspaceId, ...directoryNamespaces),
  );
  const sendState = useChatSendState(id, draftKey);
  const draftState = useChatDraft({
    draftKey,
    initialDraft,
    onDraftApplied,
    alive,
    refuse: sendState.refuse,
  });

  useEffect(() => {
    alive.current = true;
    if (sendState.departure.current.signal.aborted)
      sendState.departure.current = new AbortController();
    return () => {
      alive.current = false;
      sendState.departure.current.abort();
    };
  }, [sendState.departure]);

  const readers = useChatReaders({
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
    preparing: sendState.preparing,
    pending: sendState.pending,
    conversationCache,
    workbenchStream,
    onLocation,
  });

  const {
    conversation,
    observed,
    contextRead,
    context,
    contextKnown,
    workflow,
    state,
    cadence,
    modeObserved,
    cadenceKnown,
    summary,
    status,
    running,
    liveRun,
    lastTurn,
    replyClock,
    availability,
    modelRead,
  } = readers;

  useEffect(() => {
    if (
      cadenceKnown &&
      ((cadence && draftState.pendingMode === "enter") ||
        (!cadence && draftState.pendingMode === "exit"))
    ) {
      draftState.setPendingMode(null);
    }
  }, [
    cadenceKnown,
    cadence,
    draftState.pendingMode,
    draftState.setPendingMode,
  ]);

  // This tab's own message stands in the transcript from its Send's first
  // frame, on the branch it was written on. The draft it was sent from is
  // only hidden, and only while nothing has edited it (even recalling the
  // same text is an edit): the draft itself is kept until the Send's receipt,
  // exactly as before, so nothing is lost on the way. A hidden draft is
  // inert: Send, steer, queue, the Send control, the mode button and the
  // images all read what the composer shows, so its text leaves the row
  // only through "Put back", or is replaced by what the user types.
  const branch = conversation.pinned ? conversation.leaf : null;
  const onBranch = (echo: SendEcho) => echo.view === branch;
  const sent = sendState.lifecycle.echo;
  const { ownsEcho, matchedPending } = useSendObservation(
    conversation,
    sendState.pending,
    sent,
  );
  const echo = sent && onBranch(sent) && !ownsEcho ? sent : null;
  const unsent = sendState.lifecycle.undelivered.filter(onBranch);
  const draftHidden = [echo, ...unsent].some(
    (standing) =>
      standing?.entry !== undefined && standing.entry === draftState.entry,
  );
  // Like its receipt, a Send on its way (or waiting to be put back) leaves
  // the empty entry at once.
  const shownDraft = draftHidden ? "" : draftState.draft;
  const shownImages = draftHidden ? [] : draftState.imageDraft.files;
  const received =
    sendState.received || echo?.commandId || unsent[0]?.commandId || "";

  const {
    effectivePendingMode,
    slashCadence,
    phraseExit,
    nextCadence,
    canResume,
    canSend,
    canPrepareOnly,
    canExit,
  } = deriveWorkspaceModeAndSend({
    shownDraft,
    cadence,
    cadenceKnown,
    pendingMode: draftState.pendingMode,
    enabled,
    actionsReady,
    hasPrepareForSend: !!prepareForSend,
    activitySelected,
    summary: conversation.summary,
    contextKnown,
    observed,
    conversationError: conversation.error,
    contextError: contextRead.error,
    modeObserved,
    workflowError: workflow.error,
    stateNotice: state?.notice,
    running: !!running,
    busy: sendState.busy,
    pending: sendState.pending,
    awaitingModel: sendState.awaitingModel,
  });

  const wf = useChatWorkflow({
    client,
    reader: readers.reader,
    runReader,
    id,
    workspaceId,
    available,
    actionsReady,
    hidden,
    viewer,
    activeWorkflowIds,
    conversation,
    attachment: modelAvailability.status === "ready" ? modelAvailability : null,
    observed,
    summary,
    running,
    context,
    workflowRefresh: workflow.refresh,
    planRead: workflow,
    state,
    latestState: readers.latestState,
    setEditedState: readers.setEditedState,
    cadenceKnown,
    anchor: draftState.sendAnchor.anchor,
    attaching: draftState.sendAnchor.attaching,
    busy: sendState.busy,
    setBusy: sendState.setBusy,
    clearError: sendState.clearError,
    canSend,
    alive,
    sendGeneration: sendState.sendGeneration,
    renderedBranch: sendState.renderedBranch,
    onAgents,
  });

  const deckRuns = useMemo(
    () => (mobile ? undefined : conversationDeckRuns(wf.flows.runs.values())),
    [mobile, wf.flows.runs],
  );
  const presence = useChatPresence({
    id,
    available,
    freshNew,
    activitySelected,
    draft: draftState.draft,
    imageCount: draftState.imageDraft.files.length,
    received,
    pending: sendState.pending,
    busy: sendState.busy,
    preparing: sendState.preparing,
    activeWorkflowIds,
    runs: wf.runs,
    liveWorkflow: wf.liveWorkflow,
    workflowClock: deckRuns?.length === 1 && deckStartedAt(deckRuns[0]) != null,
    flowsError: wf.flows.error,
    flowsRefresh: wf.flows.refresh,
    canPrepareOnly,
    alive,
    access,
    onDiagnostics,
    onActivity,
    readers,
  });

  const scrollState = useChatScroll({
    freshNew,
    focusRequest,
    hidden,
    centerEntry: presence.centerEntry,
    received,
    summary,
    conversation,
    state,
    error: sendState.error,
    pending: sendState.pending,
    echo: [
      echo?.commandId ?? "",
      ...unsent.map((waiting) => waiting.commandId),
    ].join(),
    initialScroll: conversation.initialEntry
      ? {
          scrollTop: conversation.initialEntry.scrollTop,
          stick: conversation.initialEntry.stick,
          measuredHeights: conversation.initialEntry.measuredHeights,
        }
      : undefined,
    onSaveScroll: conversationCache
      ? (scrollTop, stick, measuredHeights) =>
          conversationCache.updateScroll(
            id,
            branch,
            scrollTop,
            stick,
            measuredHeights,
          )
      : undefined,
  });

  const {
    inFlight: sendInFlight,
    unresolved: unconfirmedCommandId,
    routine: routineSend,
  } = projectSend(
    sendState.lifecycle.active,
    matchedPending,
    observed || !!conversation.error || !available,
  );
  const { receipt } = sendState.lifecycle;
  // One screen-reader region announces a receipt as it arrives; a recovered
  // one is history, not an event. Nothing flashes over the conversation.
  const receiptId = receipt?.audience === "history" ? undefined : receipt?.id;
  const waitingAndImageLock = deriveWaitingAndImageLock({
    t,
    running: !!running,
    attaching: draftState.sendAnchor.attaching,
    sendInFlight,
    preparing: sendState.preparing,
    unconfirmedCommandId,
    awaitingModel: sendState.awaitingModel,
    busy: sendState.busy,
    pending: sendState.pending,
    draftHidden,
  });
  const { waitingReason, imageLockReason } = waitingAndImageLock;

  const editing = useDraftEditing({
    setEntry: draftState.setEntry,
    imageDraft: draftState.imageDraft,
    reference,
    onReferenceUsed,
    textarea: scrollState.textarea,
    imageLockReason,
    refuse: sendState.refuse,
    clearError: sendState.clearError,
  });

  // Strict synchronous retirement order: sendState increments sendGeneration
  // and fires departure.abort() BEFORE workflow/presence clear their own state.
  const retireBranchControls = () => {
    sendState.retire();
    wf.retire();
    presence.retire();
  };

  const branching = useChatBranching({
    client,
    id,
    available,
    observed,
    summary,
    conversation,
    replacedHeads: readers.replacedHeads,
    activeTurn: scrollState.activeTurn,
    setJump: scrollState.setJump,
    centerEntry: presence.centerEntry,
    observedEmpty: presence.observedEmpty,
    running,
    busy: sendState.busy,
    pending: sendState.pending,
    awaitingModel: sendState.awaitingModel,
    sendAnchor: draftState.sendAnchor,
    textarea: scrollState.textarea,
    clearError: sendState.clearError,
    refuse: sendState.refuse,
    onUserNavigation: () => {
      sendState.apply({ type: "navigate" });
    },
    retireBranchControls,
    acts,
    onBranches,
  });

  const sendCtrl = useChatSend({
    client,
    id,
    workspaceId,
    actionsReady,
    displayedUnresolved: hidden ? "" : unconfirmedCommandId,
    canResume,
    matchedPending,
    ownsEcho,
    canInterrupt,
    viewer,
    prepareForSend,
    alive,
    acts,
    sendState,
    designRequest: wf.designRequest,
    draft: shownDraft,
    draftEntry: draftState.entry,
    setDraft: draftState.setDraft,
    setEntry: draftState.setEntry,
    imageFiles: shownImages,
    removeImages: draftState.imageDraft.remove,
    sentImages: draftState.sentImages,
    sentDraft: draftState.sentDraft,
    anchor: draftState.sendAnchor.anchor,
    attaching: draftState.sendAnchor.attaching,
    draftModel: draftState.draftModel,
    setDraftModel: draftState.setDraftModel,
    effectivePendingMode,
    setPendingMode: draftState.setPendingMode,
    appendDiscussion: editing.appendDiscussion,
    textarea: scrollState.textarea,
    conversation,
    summary,
    running,
    liveRun,
    lastTurn,
    replyClock,
    context,
    contextRefresh: contextRead.refresh,
    workflowRefresh: workflow.refresh,
    state,
    cadence,
    cadenceKnown,
    nextCadence,
    canSend,
    canPrepareOnly,
    canExit,
    availability,
    latestAvailability: readers.latestAvailability,
    modelRead,
    setModelReads: readers.setModelReads,
    waitingReason,
    onChanged,
  });

  const composerState = deriveComposerState({
    t,
    available,
    actionsReady,
    running: !!running,
    liveRun,
    cadence,
    cadenceKnown,
    nextCadence,
    phraseExit,
    effectivePendingMode,
    canSend,
    canPrepareOnly,
    canExit,
    sendInFlight,
    preparing: sendState.preparing,
    unconfirmedCommandId,
    awaitingModel: sendState.awaitingModel,
    busy: sendState.busy,
    pending: sendState.pending,
    routineSend,
    matchedPending,
    draftHidden,
    shownDraft,
    shownImagesCount: shownImages.length,
    attaching: draftState.sendAnchor.attaching,
    waitingInitialRead: presence.waitingInitialRead,
    readingShown: presence.readingShown,
    freshEntry: presence.freshEntry,
    contextError: contextRead.error,
    modelError: modelRead.error,
    modelLoading: modelRead.loading,
    availability,
    fallbackModel,
    canInput: sendCtrl.canInput,
    inputBlock: sendCtrl.inputBlock,
    liveInputStatus: sendCtrl.liveInputStatus,
    precomputed: waitingAndImageLock,
  });

  // Handlers capture this exact render's viewer, state, proposal, and liveRun
  // directly (never redirected through a mutable ref to a later render).
  const handleToggleMode = () => {
    const outcome = resolveModeToggleOutcome({
      running: !!running,
      cadenceKnown,
      effectivePendingMode,
      slashCadence,
      phraseExit,
      cadence,
    });
    if (outcome.kind === "clear") {
      draftState.setPendingMode(null);
      return;
    }
    if (outcome.kind === "noop") return;
    if (outcome.kind === "refuse") {
      draftState.setPendingMode(null);
      sendState.refuse(t(outcome.message));
      return;
    }
    draftState.setPendingMode((current) =>
      current === outcome.target ? null : outcome.target,
    );
  };

  const handleModelChanged: NonNullable<
    ChatComposerProps["model"]["onChanged"]
  > = (version) => {
    if (
      version &&
      availability.status === "ready" &&
      version.epoch === availability.epoch &&
      version.conversation?.id === id &&
      version.configRev >= 1
    ) {
      readers.setSyncedContext((prev) =>
        nextSyncedContextRange(
          prev,
          version.epoch,
          readers.observedContextRev,
          version.configRev,
        ),
      );
    }
    contextRead.refresh();
    onModelChanged();
  };

  const parked =
    !!draftState.sendAnchor.anchor || draftState.sendAnchor.attaching;
  const { panel, designLine } = useChatDecisionViews({
    draftKey,
    hidden,
    parked,
    wf,
    designStatus: sendCtrl.designStatus,
    designFailed: sendCtrl.designFailed,
  });

  const refreshWorkflow = workflow.refresh;
  const onWorkflowChanged = useCallback(() => {
    refreshWorkflow();
    onChanged();
  }, [refreshWorkflow, onChanged]);
  const onDiscuss = useCallback(
    (text: string) => {
      editing.appendDiscussion(text);
      scrollState.textarea.current?.focus();
    },
    [editing.appendDiscussion, scrollState.textarea],
  );

  const [waitingAnchorJump, setWaitingAnchorJump] = useState<string | null>(
    null,
  );
  const anchorTurnId = draftState.sendAnchor.anchor?.turnId ?? null;
  useEffect(() => {
    if (waitingAnchorJump && anchorTurnId !== waitingAnchorJump)
      setWaitingAnchorJump(null);
  }, [waitingAnchorJump, anchorTurnId]);
  useEffect(() => {
    if (!waitingAnchorJump) return;
    const loaded = conversation.turns.find(
      (turn) => turn.header.id === waitingAnchorJump,
    );
    if (!loaded) return;
    setWaitingAnchorJump(null);
    scrollState.setJump({ id: loaded.header.id });
  }, [conversation.turns, waitingAnchorJump, scrollState.setJump]);

  const handleJumpToAnchor = useCallback(() => {
    const held = draftState.sendAnchor.anchor;
    if (!held) return;
    const loaded = conversation.turns.find(
      (turn) => turn.header.id === held.turnId,
    );
    if (loaded) {
      setWaitingAnchorJump(null);
      scrollState.setJump({ id: loaded.header.id });
    } else {
      conversation.showFrom(Math.max(0, held.from - 1));
      setWaitingAnchorJump(held.turnId);
    }
  }, [
    draftState.sendAnchor.anchor,
    conversation.turns,
    conversation.showFrom,
    scrollState.setJump,
  ]);

  const contextCwd =
    available && contextKnown && context ? context.cwd : undefined;
  const chatTools = useChatTools({
    id,
    branch,
    title: summary?.title,
    available,
    centerEntry: presence.centerEntry,
    hidden,
    alive,
    reader: readers.reader,
    count: conversation.count,
    turns: conversation.turns,
    contextCwd,
    searchRequest,
    exportRequest,
    pendingSearchJump,
    onSearchJumpConsumed,
    showFrom: conversation.showFrom,
    setJump: scrollState.setJump,
  });

  const dockedRun = deckRuns && dockedResearch(deckRuns);
  const record = useMemo(
    () => ({
      client,
      reader: runReader,
      viewer,
      workbenchStream,
      canCancelWorkflow,
      onChanged: onWorkflowChanged,
    }),
    [
      client,
      runReader,
      viewer,
      workbenchStream,
      canCancelWorkflow,
      onWorkflowChanged,
    ],
  );
  const history = {
    onDiscuss,
    record,
    count: conversation.count,
    rows: scrollState.rows,
    lazy: scrollState.lazy,
    scrollRef: scrollState.scroll,
    runs: wf.flows.runs,
    turns: conversation.turns,
    mobile,
    earlier: conversation.earlier,
    dockedRun,
    latestSettledDeliveryId: mobile ? undefined : wf.latestSettledDeliveryId,
    onOpenAgent,
    designSlot: wf.designSlot,
    designLine,
    versions: branching.versions,
    firstOff: branching.firstOff,
    jumpId: scrollState.jump?.id ?? null,
    traceBranch: branching.traceBranch,
    reading: scrollState.away && !hidden,
    expandedTraces: branching.expandedTraces,
    onExpandSteps: branching.rememberTrace,
    canAnchor: branching.canAnchor,
    onContinue: branching.continueFrom,
    onEdit: branching.editFrom,
    onVersion: branching.versionStep,
    anchored: branching.anchored,
    searchReveal: chatTools.searchReveal,
  };

  const routine = routineSend || sendState.busy;
  const gitLocation =
    !mobile && available && contextKnown && context
      ? { id, cwd: context.cwd }
      : null;
  const git = useWorkspaceGit(client, gitLocation);
  const composerProps: Omit<ChatComposerProps, "anchor" | "workspace"> = {
    flow: sendCtrl.flow,
    inputRef: scrollState.textarea,
    draft: shownDraft,
    onDraft: editing.editDraft,
    locked: sendState.busy || !!sendState.pending || sendState.awaitingModel,
    images: shownImages,
    imageKey: draftState.imageDraft.key,
    imagesLocked: !!imageLockReason,
    imageLockReason,
    onAddImages: editing.addImages,
    onRemoveImage: (file) => draftState.imageDraft.remove([file]),
    status: composerState.composerStatus,
    announcement: routine ? waitingReason : undefined,
    cadence: {
      active: composerState.displayModeFacts.active,
      armed: composerState.displayModeFacts.armed,
      known: composerState.displayModeFacts.known,
      disabledReason: composerState.cadenceDisabledReason,
      disabled: composerState.cadenceDisabled,
      onClick: handleToggleMode,
    },
    model: {
      client: readers.modelChoiceClient,
      availability,
      read: {
        ...modelRead,
        isCurrent: () =>
          modelRead.isCurrent() &&
          (availability.status !== "ready" || !viewer || viewer.current()),
      },
      lastModel: context?.model,
      draftModel: draftState.draftModel,
      pendingModel: composerState.pendingModelPlaceholder,
      onPreviewChoice: previewModels
        ? (choice) => sendCtrl.chosenModel(choice, false)
        : undefined,
      locked: composerState.modelLocked,
      lockReason: composerState.modelLockReason,
      openSignal: sendState.modelOpenSignal,
      closeSignal: sendState.modelCloseSignal,
      onOpenChange: sendCtrl.openModels,
      onChanged: handleModelChanged,
      onChosen: (choice) => sendCtrl.chosenModel(choice, true),
      awaitingSend: sendState.awaitingModel,
      favoriteModels,
      onOpenSettings: onOpenModelSettings,
    },
    hint: composerState.composerHint,
    running: !!running,
    canStop: !sendState.busy && sendCtrl.turnCurrent(),
    stopBlocked: waitingReason ?? t("Unavailable; refresh."),
    onStop: () => void sendCtrl.interrupt(),
    canSend: composerState.canSendButton,
    onSend: () => void sendCtrl.send(),
    input: liveRun
      ? {
          enabled:
            sendCtrl.canInput && !sendCtrl.inputBlock && !!shownDraft.trim(),
          onInput: (mode) => void sendCtrl.sendInput(mode),
        }
      : undefined,
    historyScope: workspaceId,
    files: {
      client,
      location: contextCwd ? { id, cwd: contextCwd } : undefined,
      search: contextCwd ? chatTools.searchProjectFiles : undefined,
    },
    onResized: scrollState.keepEnd,
  };

  const showHeader = !presence.centerEntry;

  // An undelivered text goes back into the message box; nothing is sent. The
  // hidden draft is still that text unless another was written since.
  const putBack = (commandId: string) => {
    const waiting = sendState.lifecycle.undelivered.find(
      (echo) => echo.commandId === commandId,
    );
    if (!waiting) return;
    const kept = draftState.entry === waiting.entry;
    sendState.apply({ type: "echo-retired", id: commandId });
    if (!kept && waiting.text !== "") editing.appendDiscussion(waiting.text);
    scrollState.textarea.current?.focus();
  };

  const dragDepthRef = useRef(0);
  const [fileDragOver, setFileDragOver] = useState(false);
  const isFileDrag = (dataTransfer: DataTransfer | null) =>
    !!dataTransfer && dataTransfer.types.includes("Files");
  const isImageFileDrag = (dataTransfer: DataTransfer | null) => {
    if (!isFileDrag(dataTransfer) || !dataTransfer) return false;
    const items = Array.from(dataTransfer.items ?? []);
    if (items.length === 0) return true;
    return items.some(
      (item) =>
        item.kind === "file" && (!item.type || item.type.startsWith("image/")),
    );
  };
  const clearFileDrag = () => {
    dragDepthRef.current = 0;
    setFileDragOver(false);
  };
  useEffect(() => {
    if (composerProps.imagesLocked && fileDragOver) {
      dragDepthRef.current = 0;
      setFileDragOver(false);
    }
  }, [composerProps.imagesLocked, fileDragOver]);

  return (
    <section
      className={`chat-workspace${fileDragOver ? " is-file-dragover" : ""}`}
      onDragEnter={(event) => {
        if (composerProps.imagesLocked || !isImageFileDrag(event.dataTransfer))
          return;
        dragDepthRef.current++;
        setFileDragOver(true);
      }}
      onDragOver={(event) => {
        if (!isFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        if (
          composerProps.imagesLocked ||
          !isImageFileDrag(event.dataTransfer)
        ) {
          event.dataTransfer.dropEffect = "none";
          return;
        }
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!isImageFileDrag(event.dataTransfer)) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setFileDragOver(false);
      }}
      onDragEnd={clearFileDrag}
      onDropCapture={clearFileDrag}
      onDrop={(event) => {
        clearFileDrag();
        if (!isFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        if (composerProps.imagesLocked || !isImageFileDrag(event.dataTransfer))
          return;
        editing.addImages(Array.from(event.dataTransfer.files));
      }}
      data-entry={deriveWorkspaceEntryAttribute({
        centerEntry: presence.centerEntry,
        received,
        hasRecord: presence.hasRecord,
      })}
      hidden={hidden}
      aria-label={
        !cadenceKnown
          ? t("Conversation")
          : cadence
            ? t("Cadence conversation")
            : t("Ordinary conversation")
      }
    >
      {fileDragOver && (
        <div className="chat-drop-overlay" aria-hidden="true">
          <span>{t("Drop images to attach")}</span>
        </div>
      )}
      {!hidden && <OrdinarySendFeedback key={id} receipt={receiptId} />}
      {!hidden && !conversation.pinned && (
        <ReplyAnnouncement
          key={id}
          status={
            observed && available && !conversation.error ? status : undefined
          }
        />
      )}
      {showHeader && (
        <ChatHeader
          t={t}
          tx={tx}
          title={summary?.title}
          activitySelected={activitySelected}
          headStale={!!presence.headError && observed}
          status={status}
          archived={summary?.archived}
          branches={conversation.branches}
          pinned={conversation.pinned}
          onOpenSearch={
            available && !presence.centerEntry
              ? chatTools.toggleSearch
              : undefined
          }
          onExportMarkdown={
            available && !presence.centerEntry && conversation.count > 0
              ? chatTools.handleExportMarkdown
              : undefined
          }
          exporting={chatTools.exportingMd}
          onOpenBranches={onOpenBranches}
          onShowLatest={branching.chooseLatestBranch}
        />
      )}
      {chatTools.searchOpen && available && (
        <ChatSearchBar
          client={readers.reader}
          conversationId={id}
          leaf={branch}
          initialQuery={chatTools.searchInitialQuery}
          externalJump={chatTools.externalSearchJump}
          focusRequest={searchRequest}
          onSelectHit={chatTools.handleSelectSearchHit}
          onClose={chatTools.closeSearch}
        />
      )}
      <SectionBoundary
        area="transcript"
        resetKey={branching.traceBranch}
        hidden={hidden}
      >
        <ChatTranscript
          t={t}
          tx={tx}
          locale={locale}
          observed={observed}
          available={available}
          activitySelected={activitySelected}
          summary={summary}
          loadingEarlier={conversation.loadingEarlier}
          history={history}
          scrollRef={scrollState.scroll}
          onScroll={scrollState.handleScroll}
          slowReading={presence.slowReading}
          showTranscriptReading={presence.showTranscriptReading}
          echo={echo}
          unsent={unsent}
          onPutBack={putBack}
          away={scrollState.away}
          running={running}
          hasNew={scrollState.hasNewWhileAway}
          attempt={conversation.attempt}
          pendingInputs={conversation.pending}
          undelivered={conversation.undelivered}
          canWithdraw={sendCtrl.inputCurrent() && !sendState.busy}
          recallable={sendCtrl.recallable}
          onWithdraw={(waiting, recall) =>
            void sendCtrl.withdrawInput(waiting, recall)
          }
          onRestore={sendCtrl.restoreUndelivered}
          state={state}
          failedRunsCount={wf.failedRunsCount}
          onRetryRuns={wf.flows.refresh}
          error={matchedPending ? "" : sendState.error}
          unconfirmedCommandId={unconfirmedCommandId}
          onRefreshConversation={() => {
            sendState.apply({ type: "observe", id: unconfirmedCommandId });
            conversation.refresh();
          }}
          onScrollToLatest={scrollState.scrollToLatest}
          target={branching.target}
          questions={branching.questions}
          activeQuestion={branching.activeQuestion}
          onJump={branching.jumpTo}
        />
      </SectionBoundary>
      {deckRuns && (
        <SectionBoundary
          area="workflow"
          resetKey={branching.traceBranch}
          hidden={hidden}
        >
          <ExecutionDeck
            key={branching.traceBranch}
            client={runReader ?? client}
            runs={deckRuns}
            observedRuns={wf.flows.runs}
            unreadableRuns={wf.flows.unreadable}
            onDisclose={wf.setDisclosed}
            observationUnavailable={!available || !!conversation.error}
            context={readers.usage}
            record={record}
            onOpenAgent={onOpenAgent}
            stop={
              dockedRun && (
                <WorkflowStop
                  client={client}
                  run={dockedRun}
                  canCancelWorkflow={canCancelWorkflow}
                  onChanged={onWorkflowChanged}
                />
              )
            }
          />
        </SectionBoundary>
      )}
      <ChatComposerDock
        t={t}
        centerEntry={presence.centerEntry}
        mobile={mobile}
        hidden={hidden}
        nextCadence={nextCadence}
        workingFolder={workingFolder}
        knownProjectPaths={knownProjectPaths}
        onOpenFolder={onOpenFolder}
        dockRef={scrollState.dock}
        anchor={draftState.sendAnchor.anchor}
        pinned={conversation.pinned}
        running={running}
        attaching={draftState.sendAnchor.attaching}
        busy={sendState.busy}
        pending={sendState.pending}
        onJumpToAnchor={
          draftState.sendAnchor.anchor ? handleJumpToAnchor : undefined
        }
        onReleaseAnchor={() => {
          setWaitingAnchorJump(null);
          draftState.sendAnchor.release();
          scrollState.textarea.current?.focus();
        }}
        designCard={
          <SectionBoundary
            area="workflow"
            resetKey={wf.activeDesign?.id ?? ""}
            hidden={hidden}
          >
            {panel}
          </SectionBoundary>
        }
        git={git}
        costUsd={readers.cache?.costUsd}
        composerProps={composerProps}
      />
    </section>
  );
}
