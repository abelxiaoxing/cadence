/** Bind the visible draft to this render's branch, send and model controls. */
import { useMemo } from "react";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import { useWorkspaceGit } from "../../../client/use-workspace-git";
import { describeError, useT } from "../../../i18n/locale";
import type { ChatComposerProps } from "../ChatComposer";
import {
  useWorkflowStop,
  workflowLive,
  workflowPaused,
  workflowStartedAt,
} from "../workflow/workflow-helpers";
import { useChatDecisionViews } from "./ChatDecisionPanel";
import {
  deriveComposerState,
  deriveWaitingAndImageLock,
} from "./derive-composer-state";
import { projectSend } from "./send-lifecycle";
import type { ChatWorkspaceProps } from "./types";
import { useChatBranching } from "./use-chat-branching";
import { useDraftEditing } from "./use-chat-draft";
import { useChatScroll } from "./use-chat-scroll";
import { useChatSend } from "./use-chat-send";
import type { useChatSession } from "./use-chat-session";
import { useChatTools } from "./use-chat-tools";
import {
  nextSyncedContextRange,
  resolveModeToggleOutcome,
} from "./workspace-capabilities";

export function useChatInteraction(
  {
    client,
    id,
    workspaceId,
    freshNew = false,
    focusRequest = 0,
    exportRequest = 0,
    enabled,
    actionsReady = enabled,
    viewer,
    prepareForSend,
    available = enabled,
    canInterrupt = enabled,
    canCancelWorkflow,
    previewModels,
    fallbackModel = null,
    conversationCache,
    onModelChanged,
    onChanged,
    favoriteModels,
    onOpenModelSettings,
    reference,
    onReferenceUsed,
    hidden = false,
    onBranches,
    mobile = false,
  }: ChatWorkspaceProps,
  {
    alive,
    acts,
    sendState,
    draftKey,
    draftState,
    readers,
    capabilities,
    wf,
    presence,
    branch,
    received,
    display,
  }: ReturnType<typeof useChatSession>,
) {
  const { t } = useT();
  const {
    shownDraft,
    shownImages,
    echo,
    unsent,
    draftHidden,
    matchedPending,
    ownsEcho,
  } = display;
  const {
    conversation,
    observed,
    contextRead,
    context,
    contextKnown,
    workflow,
    state,
    cadence,

    cadenceKnown,
    summary,

    running,
    liveRun,
    lastTurn,
    replyClock,
    availability,
    modelRead,
  } = readers;
  const {
    effectivePendingMode,
    slashCadence,
    phraseExit,
    nextCadence,
    canResume,
    canSend,
    canPrepareOnly,
    canExit,
  } = capabilities;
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
    exportRequest,
  });

  const routine = routineSend || sendState.busy;
  const gitLocation =
    !mobile && available && contextKnown && context
      ? { id, cwd: context.cwd }
      : null;
  const git = useWorkspaceGit(client, gitLocation);
  const { panel, designLine, canCompact } = useChatDecisionViews({
    draftKey,
    hidden,
    parked: !!draftState.sendAnchor.anchor || draftState.sendAnchor.attaching,
    wf,
    designStatus: sendCtrl.designStatus,
    designFailed: sendCtrl.designFailed,
    retryDesign: sendCtrl.retryDesign,
  });
  const activeStoppableWorkflow = useMemo(() => {
    let picked: WorkflowRun | null = null;
    let pickedAt = -1;
    for (const run of wf.flows.runs.values()) {
      if (!workflowLive(run) || workflowPaused(run)) continue;
      const at = workflowStartedAt(run) ?? 0;
      if (!picked || at >= pickedAt) {
        picked = run;
        pickedAt = at;
      }
    }
    return picked;
  }, [wf.flows.runs]);
  const workflowCancel = useWorkflowStop(
    client,
    activeStoppableWorkflow,
    canCancelWorkflow,
    () => {
      workflow.refresh();
      onChanged();
    },
  );
  const hasDraft = shownDraft.trim() !== "" || shownImages.length > 0;
  const workflowStopStatus = workflowCancel.busy
    ? t("Stopping…")
    : workflowCancel.error
      ? describeError(t, workflowCancel.error)
      : undefined;

  const composerProps: Omit<ChatComposerProps, "anchor" | "workspace"> = {
    reading:
      scrollState.away && !presence.centerEntry && canCompact
        ? {
            latest: scrollState.scrollToLatest,
            unread: scrollState.hasNewWhileAway,
            focusRequest,
          }
        : undefined,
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
    status: workflowStopStatus ?? composerState.composerStatus,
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
    workflowStop:
      !running && activeStoppableWorkflow && !hasDraft
        ? {
            busy: workflowCancel.busy,
            canStop: Boolean(canCancelWorkflow?.(activeStoppableWorkflow)),
            onStop: () => void workflowCancel.stop(),
          }
        : undefined,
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
  return {
    scrollState,
    branching,
    editing,
    sendCtrl,
    receiptId,
    unconfirmedCommandId,
    git,
    panel,
    designLine,
    composerProps,
  };
}
