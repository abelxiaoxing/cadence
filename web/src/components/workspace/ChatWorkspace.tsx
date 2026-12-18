/* Adapted from pi-web-ui ChatInput/MessageList: bottom composer, streaming
 * transcript, tool cards and per-conversation drafts. MIT (c) 2026 xing-shuyin.
 * No upstream prompt, dispatch tool, queue, plugin or subagent runtime.
 * Cadence: the branch shown (the view) and the entry the next message
 * continues (the anchor) are separate. Choosing a branch, a version or a
 * question only reads; an anchor only changes what the next Send names. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatSearchHit,
  ChatSummary,
} from "../../../../src/service/contracts/workbench.ts";
import {
  exportConversationMarkdown,
  triggerMarkdownDownload,
} from "../../client/conversation-export";
import { draftKey as selectDraftKey } from "../../client/conversation-send";
import { cadenceInput } from "../../client/use-workbench";
import { createUserFilesClient } from "../../client/user-files";
import { cadenceExit } from "../../client/workflow-entry";
import { isProjectRelativePath } from "../../composer/at-mention";
import { useT } from "../../i18n/locale";
import type { ChatComposerProps } from "./ChatComposer";
import { ChatTurnView } from "./ChatTurnView";
import { OrdinarySendFeedback } from "./ChatWelcome";
import "./conversation-entry.css";
import { ChatComposerDock } from "./chat/ChatComposerDock";
import { ChatHeader } from "./chat/ChatHeader";
import { ChatSearchBar } from "./chat/ChatSearchBar";
import { ChatTranscript, useTranscriptRows } from "./chat/ChatTranscript";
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
  type SearchRevealTarget,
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
import { useChatWorkflow } from "./chat/use-chat-workflow";
import { DesignCard, DesignLine, type DesignReview } from "./DesignCard";
import { PlanCard } from "./PlanCard";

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

const submissionLabels = {
  waiting: "Waiting for your plan…",
  failed: "The plan request failed.",
  canceled: "The plan request was stopped.",
  "no-plan": "This reply did not produce a plan.",
  unknown: "The plan request outcome is unknown. Nothing is being retried.",
} as const;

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
  prepareForPlan,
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

  const effectivePendingMode =
    cadenceKnown &&
    ((cadence && draftState.pendingMode === "enter") ||
      (!cadence && draftState.pendingMode === "exit"))
      ? null
      : draftState.pendingMode;
  const slashCadence = cadenceInput(shownDraft, "chat").mode === "cadence";
  const phraseExit = cadence && cadenceExit(shownDraft);
  const nextCadence = slashCadence
    ? true
    : phraseExit
      ? false
      : cadence
        ? effectivePendingMode !== "exit"
        : effectivePendingMode === "enter";

  const canResume =
    enabled &&
    !(activitySelected && !conversation.summary) &&
    contextKnown &&
    observed &&
    !conversation.error &&
    modeObserved &&
    !(cadence && (workflow.error || state?.notice)) &&
    !sendState.busy &&
    !sendState.pending;
  const canSend = canResume && !sendState.awaitingModel;

  // A failed read must not strand a half-started owner behind an unreadable
  // conversation. Explicit Send may prepare it, but cannot infer or rebase the
  // missing head: the user reviews the restored context and sends again.
  const canPrepareOnly =
    !!prepareForSend &&
    enabled &&
    (!!conversation.error || !!contextRead.error) &&
    conversation.error !== "retired-conversation" &&
    contextRead.error !== "retired-conversation" &&
    !state?.notice &&
    !running &&
    !sendState.busy &&
    !sendState.pending &&
    !sendState.awaitingModel;

  const canExit =
    (actionsReady || !!prepareForSend) &&
    contextKnown &&
    observed &&
    cadenceKnown &&
    !conversation.error &&
    !sendState.busy &&
    !sendState.pending &&
    !running;

  const wf = useChatWorkflow({
    client,
    reader: readers.reader,
    runReader,
    id,
    workspaceId,
    draftKey,
    available,
    actionsReady,
    hidden,
    viewer,
    prepareForPlan,
    activeWorkflowIds,
    conversation,
    attachment: modelAvailability.status === "ready" ? modelAvailability : null,
    observed,
    summary,
    running,
    context,
    contextLoading: contextRead.loading,
    contextRefresh: contextRead.refresh,
    workflowRefresh: workflow.refresh,
    workflowError: workflow.error,
    planRead: workflow,
    state,
    latestState: readers.latestState,
    setEditedState: readers.setEditedState,
    cadenceKnown,
    modelRead,
    draftModel: draftState.draftModel,
    setDraftModel: draftState.setDraftModel,
    anchor: draftState.sendAnchor.anchor,
    attaching: draftState.sendAnchor.attaching,
    busy: sendState.busy,
    setBusy: sendState.setBusy,
    setError: sendState.setError,
    clearError: sendState.clearError,
    refuse: sendState.refuse,
    canSend,
    setPendingMode: draftState.setPendingMode,
    composing: !matchedPending && (!!shownDraft || !!shownImages.length),
    setModelReads: readers.setModelReads,
    alive,
    sendGeneration: sendState.sendGeneration,
    departure: sendState.departure,
    renderedBranch: sendState.renderedBranch,
    onAgents,
    onChanged,
  });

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
    approving: wf.approving,
    revalidating: wf.revalidating,
    activeWorkflowIds,
    runs: wf.runs,
    proposal: wf.proposal,
    liveWorkflow: wf.liveWorkflow,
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
    approving: wf.approving,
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
    id,
    entry: draftState.entry,
    setEntry: draftState.setEntry,
    imageDraft: draftState.imageDraft,
    running,
    liveRun,
    nextCadence,
    cadence,
    approvalAction: wf.approvalAction,
    proposal: wf.proposal,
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
    recoveredSource: editing.recoveredSource,
    textarea: scrollState.textarea,
    clearError: sendState.clearError,
    refuse: sendState.refuse,
    onUserNavigation: () => {
      wf.leavePlan();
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
    belongsToDiscussion: editing.belongsToDiscussion,
    refusePhrase: editing.refusePhrase,
    discussionSource: editing.discussionSource,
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
    closePlan: wf.closePlan,
    planSent: wf.planSent,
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
    if (running) {
      if (cadenceKnown && effectivePendingMode !== null)
        draftState.setPendingMode(null);
      return;
    }
    if (slashCadence) {
      draftState.setPendingMode(null);
      sendState.refuse(
        t("Remove the /cadence prefix to send as an ordinary message."),
      );
      return;
    }
    if (phraseExit) {
      draftState.setPendingMode(null);
      sendState.refuse(t("Edit the exit command to stay in Cadence mode."));
      return;
    }
    if (cadence) {
      draftState.setPendingMode((current) =>
        current === "exit" ? null : "exit",
      );
      return;
    }
    draftState.setPendingMode((current) =>
      current === "enter" ? null : "enter",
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
      const targetRev = version.configRev - 1;
      readers.setSyncedContext((prev) => {
        const base =
          prev && prev.epoch === version.epoch
            ? prev
            : {
                epoch: version.epoch,
                from: readers.observedContextRev,
                min:
                  typeof readers.observedContextRev === "number"
                    ? readers.observedContextRev
                    : targetRev,
                max: targetRev,
              };
        return {
          epoch: version.epoch,
          from: base.from,
          min: Math.min(base.min, targetRev),
          max: Math.max(base.max, targetRev),
        };
      });
    }
    contextRead.refresh();
    onModelChanged();
  };

  // Both Review buttons expand the choices. Reading the same revision again
  // preserves a deliberate fold, without returning to the plan.
  const [reviewDesign, setReviewDesign] = useState<{
    version: string;
    view: DesignReview;
  }>();
  const designVersion = `${wf.activeDesign?.id}:${wf.activeDesign?.revision}`;
  const changeReview = useCallback(
    (view: DesignReview | "closed") =>
      setReviewDesign(
        view === "closed" ? undefined : { version: designVersion, view },
      ),
    [designVersion],
  );
  const parked =
    !!draftState.sendAnchor.anchor || draftState.sendAnchor.attaching;
  const submission = wf.submission?.status;
  const waiting = submission === "waiting";
  const review =
    reviewDesign?.version === designVersion ? reviewDesign.view : undefined;
  const choices = !!wf.activeDesign && (!wf.activeDesign.submitted || !!review);
  const showProposal =
    !parked && !choices && !waiting && !wf.approving && !!wf.readableProposal;
  // An old DOM activation cannot start a decision from a folded or replaced
  // panel. Folding after an explicit click does not revoke that click.
  const buttonVisible = useRef(false);
  buttonVisible.current = showProposal && wf.planOpen && !hidden;
  const previousProposal =
    wf.proposal && wf.validation?.after.proposal?.id === wf.proposal.id
      ? wf.validation.before
      : undefined;
  const readOnlyDesign = !!wf.activeDesign && !wf.inlineProposal;
  const discuss = () => {
    wf.closePlan();
    scrollState.textarea.current?.focus();
  };
  const planCard = showProposal && wf.planOpen && wf.readableProposal && (
    <div className="plan-panel" id={wf.planPanelId}>
      <PlanCard
        key={wf.readingRoot}
        onDiscuss={discuss}
        proposal={wf.readableProposal}
        designResult={!!wf.inlineProposal}
        canApprove={wf.canApproveNow}
        action={
          readOnlyDesign || wf.historicalBranch ? "readonly" : wf.approvalAction
        }
        canValidate={wf.canValidatePlan}
        validating={wf.revalidating}
        previous={previousProposal}
        approvalHint={
          !wf.proposal
            ? t("Previous design agreement. Read-only in this context.")
            : readOnlyDesign
              ? t("No verified plan for these choices on this path.")
              : wf.approvalHint
        }
        onValidate={() => {
          if (buttonVisible.current) return wf.validatePlan();
        }}
        onApprove={() => {
          if (buttonVisible.current) return wf.approve();
        }}
      />
    </div>
  );
  const designCard = wf.activeDesign && (
    <DesignCard
      key={wf.activeDesign.id}
      foldKey={`${draftKey}:design:${wf.activeDesign.id}`}
      draft={wf.activeDesign}
      review={review}
      onReview={changeReview}
      disabled={wf.designDisabled || hidden}
      suspended={parked || !!wf.approving}
      compact={!!wf.inlineProposal && !wf.planOpen && !review}
      readOnly={wf.historicalBranch}
      onEdit={wf.editDesign}
      requestStatus={
        !wf.activeDesign.submitted
          ? sendCtrl.designStatus
          : submission && submission !== "ready"
            ? t(submissionLabels[submission])
            : review
              ? undefined
              : t("No verified plan for these choices on this path.")
      }
      requestFailed={
        wf.activeDesign.submitted
          ? submission === "failed"
          : sendCtrl.designFailed
      }
    >
      {planCard || undefined}
    </DesignCard>
  );
  const panel = (
    <>
      {wf.approving ? (
        <p role="status" className="plan-pending">
          {t("Confirming plan approval…")}
        </p>
      ) : (
        showProposal &&
        wf.readableProposal && (
          <button
            type="button"
            className="plan-toggle"
            title={wf.readableProposal.plan.goal}
            aria-expanded={wf.planOpen}
            aria-controls={wf.planOpen ? wf.planPanelId : undefined}
            onClick={wf.togglePlan}
          >
            {t(wf.planOpen ? "Hide current plan" : "View current plan")}
          </button>
        )
      )}
      {designCard || planCard}
    </>
  );
  const designLine = useMemo(
    () =>
      wf.activeDesign?.submitted ? (
        <DesignLine
          draft={wf.activeDesign}
          active={!hidden && !parked && !wf.approving && !waiting}
          onOpen={() => changeReview("open")}
        />
      ) : undefined,
    [wf.activeDesign, hidden, changeReview, parked, wf.approving, waiting],
  );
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [searchReveal, setSearchReveal] = useState<SearchRevealTarget | null>(
    null,
  );
  const searchTicketRef = useRef(0);
  const lastSearchRequest = useRef(searchRequest);
  useEffect(() => {
    if (searchRequest !== lastSearchRequest.current) {
      lastSearchRequest.current = searchRequest;
      if (!hidden) setSearchOpen(true);
    }
  }, [searchRequest, hidden]);
  const handleSelectSearchHit = useCallback(
    (hit: ChatSearchHit, query: string) => {
      conversation.showFrom(hit.ordinal);
      scrollState.setJump({ id: hit.turnId });
      setSearchReveal({
        ticket: ++searchTicketRef.current,
        ordinal: hit.ordinal,
        turnId: hit.turnId,
        role: hit.role,
        toolName: hit.toolName,
        query,
      });
    },
    [conversation.showFrom, scrollState.setJump],
  );
  const consumedJumpRef = useRef(0);
  useEffect(() => {
    if (
      !pendingSearchJump ||
      pendingSearchJump.conversationId !== id ||
      consumedJumpRef.current === pendingSearchJump.ticket
    )
      return;
    consumedJumpRef.current = pendingSearchJump.ticket;
    setSearchInitialQuery(pendingSearchJump.query);
    setSearchOpen(true);
    handleSelectSearchHit(pendingSearchJump.hit, pendingSearchJump.query);
    onSearchJumpConsumed?.(pendingSearchJump.ticket);
  }, [pendingSearchJump, id, handleSelectSearchHit, onSearchJumpConsumed]);

  const [exportingMd, setExportingMd] = useState(false);
  const handleExportMarkdown = useCallback(() => {
    if (!available || exportingMd) return;
    setExportingMd(true);
    const controller = new AbortController();
    void exportConversationMarkdown({
      client: readers.reader,
      conversationId: id,
      leaf: branch,
      title: summary?.title || t("Conversation"),
      count: conversation.count,
      loadedTurns: conversation.turns,
      signal: controller.signal,
    })
      .then((markdown) => {
        if (!alive.current) return;
        triggerMarkdownDownload(summary?.title || id, markdown);
      })
      .catch(() => {
        /* Readonly export failure leaves conversation state untouched. */
      })
      .finally(() => {
        if (alive.current) setExportingMd(false);
      });
  }, [
    available,
    exportingMd,
    readers.reader,
    id,
    branch,
    summary?.title,
    t,
    conversation.count,
    conversation.turns,
  ]);
  const lastExportRequest = useRef(exportRequest);
  useEffect(() => {
    if (exportRequest !== lastExportRequest.current) {
      lastExportRequest.current = exportRequest;
      if (!hidden) handleExportMarkdown();
    }
  }, [exportRequest, hidden, handleExportMarkdown]);

  const history = useTranscriptRows({
    onDiscuss,
    t,
    client,
    count: conversation.count,
    rows: scrollState.rows,
    lazy: scrollState.lazy,
    scrollRef: scrollState.scroll,
    placed: wf.placed,
    canCancelWorkflow,
    onOpenAgent,
    onWorkflowChanged,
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
    searchReveal,
  });

  const userFiles = useMemo(() => createUserFilesClient(), []);
  const contextCwd =
    available && contextKnown && context ? context.cwd : undefined;
  const searchProjectFiles = useCallback(
    async (query: string, signal: AbortSignal) => {
      if (!contextCwd) return { entries: [], limited: false };
      const includeHidden = query.startsWith(".") || query.includes("/.");
      const res = await userFiles.search(
        contextCwd,
        query,
        "",
        includeHidden,
        signal,
        "fuzzy",
      );
      return {
        entries: res.results
          .filter((hit) => isProjectRelativePath(hit.path))
          .slice(0, 50)
          .map((hit) => ({
            name: hit.name,
            path: hit.path,
            directory: hit.directory,
          })),
        limited: res.truncated,
      };
    },
    [userFiles, contextCwd],
  );

  const routine = routineSend || sendState.busy;
  const composerProps: Omit<ChatComposerProps, "anchor"> = {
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
    },
    hint: composerState.composerHint,
    running: !!running,
    canStop: !sendState.busy && sendCtrl.turnCurrent(),
    stopBlocked:
      waitingReason ??
      t("Action context unavailable; refresh to read it again."),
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
      search: contextCwd ? searchProjectFiles : undefined,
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

  return (
    <section
      className="chat-workspace"
      data-entry={
        presence.centerEntry
          ? "new"
          : received
            ? "received"
            : presence.hasRecord
              ? "history"
              : "unobserved"
      }
      hidden={hidden}
      aria-label={
        !cadenceKnown
          ? t("Conversation")
          : cadence
            ? t("Cadence conversation")
            : t("Ordinary conversation")
      }
    >
      {!hidden && <OrdinarySendFeedback key={id} receipt={receiptId} />}
      {showHeader && (
        <ChatHeader
          t={t}
          tx={tx}
          title={summary?.title}
          activitySelected={activitySelected}
          headStale={!!presence.headError && observed}
          modeUnavailable={wf.modeUnavailable}
          status={status}
          archived={summary?.archived}
          branches={conversation.branches}
          pinned={conversation.pinned}
          onOpenSearch={
            available && !presence.centerEntry
              ? () => setSearchOpen((shown) => !shown)
              : undefined
          }
          onExportMarkdown={
            available && !presence.centerEntry && conversation.count > 0
              ? handleExportMarkdown
              : undefined
          }
          exporting={exportingMd}
          onOpenBranches={onOpenBranches}
          onShowLatest={branching.chooseLatestBranch}
        />
      )}
      {searchOpen && available && (
        <ChatSearchBar
          client={readers.reader}
          conversationId={id}
          leaf={branch}
          initialQuery={searchInitialQuery}
          onSelectHit={handleSelectSearchHit}
          onClose={() => {
            setSearchOpen(false);
            setSearchReveal(null);
          }}
        />
      )}
      <ChatTranscript
        t={t}
        tx={tx}
        locale={locale}
        observed={observed}
        available={available}
        activitySelected={activitySelected}
        summary={summary}
        earlier={conversation.earlier}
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
        attempt={conversation.attempt}
        pendingInputs={conversation.pending}
        undelivered={conversation.undelivered}
        canWithdraw={sendCtrl.inputCurrent() && !sendState.busy}
        recallable={sendCtrl.recallable}
        onWithdraw={(waiting, recall) =>
          void sendCtrl.withdrawInput(waiting, recall)
        }
        onRestore={sendCtrl.restoreUndelivered}
        approving={wf.approvalInFlight ? "" : wf.approving}
        cadenceKnown={cadenceKnown}
        state={state}
        runsCount={wf.runs.length}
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
      <ChatComposerDock
        t={t}
        centerEntry={presence.centerEntry}
        mobile={mobile}
        hidden={hidden}
        nextCadence={nextCadence}
        workingFolder={workingFolder}
        onOpenFolder={onOpenFolder}
        dockRef={scrollState.dock}
        anchor={draftState.sendAnchor.anchor}
        pinned={conversation.pinned}
        running={running}
        attaching={draftState.sendAnchor.attaching}
        busy={sendState.busy}
        pending={sendState.pending}
        onReleaseAnchor={() => {
          draftState.sendAnchor.release();
          scrollState.textarea.current?.focus();
        }}
        designCard={panel}
        composerProps={composerProps}
      />
    </section>
  );
}
