/** One conversation's observation, draft and workflow lifetime. Derive eligibility
 * from the visible branch before starting any interaction controllers. */
import { useEffect, useMemo, useRef, useState } from "react";
import { draftKey as selectDraftKey } from "../../../client/conversation-send";
import { conversationDeckRuns, deckStartedAt } from "../execution-deck-helpers";
import type { SendEcho } from "./send-lifecycle";
import {
  type ChatActs,
  type ChatWorkspaceProps,
  NO_ACTIVE_RUNS,
} from "./types";
import { useChatDraft } from "./use-chat-draft";
import { useChatPresence, useChatReaders } from "./use-chat-observation";
import { useChatSendState, useSendObservation } from "./use-chat-send-state";
import { useChatWorkflow } from "./use-chat-workflow";
import { deriveWorkspaceModeAndSend } from "./workspace-capabilities";

export function useChatSession({
  client,
  id,
  workspaceId,
  initialCwd,
  initialLeaf = null,
  freshNew = false,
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
  modelAvailability,
  previewModels,
  conversationCache,
  workbenchStream,
  initialDraft,
  onDraftApplied,
  hidden = false,
  observe = 0,
  activeWorkflowIds = NO_ACTIVE_RUNS,
  onAgents,
  mobile = false,
}: ChatWorkspaceProps) {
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
    running,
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

  const capabilities = deriveWorkspaceModeAndSend({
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
  const { canSend, canPrepareOnly } = capabilities;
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
  return {
    alive,
    acts,
    draftKey,
    sendState,
    draftState,
    readers,
    capabilities,
    wf,
    deckRuns,
    presence,
    branch,
    received,
    display: {
      shownDraft,
      shownImages,
      echo,
      unsent,
      draftHidden,
      matchedPending,
      ownsEcho,
    },
  };
}
