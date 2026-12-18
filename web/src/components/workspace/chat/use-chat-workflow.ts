/** Workflow run observation, plan disclosure/revalidation/approval, and design
 * card state composed over focused sub-hooks sharing one decisionBusy mutex. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import { isArchivedPlan } from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import type { SendAnchor } from "../../../client/conversation-anchor";
import type { ReadAttachment } from "../../../client/conversation-reader";
import type { useConversation } from "../../../client/use-conversation";
import type { useModelCatalog } from "../../../client/use-model-catalog";
import type { useWorkbench } from "../../../client/use-workbench";
import { pageHidden } from "../../../client/visibility";
import type { ConversationAgents } from "../AgentDock";
import { designProposal, submissionFor } from "./plan-disclosure";
import { type PrepareChat, stored, type ViewerTicket } from "./types";
import { useConversationRuns } from "./use-conversation-runs";
import { type DesignRequest, useDesignSession } from "./use-design-session";
import { usePlanApproval } from "./use-plan-approval";

export type { DesignRequest };

export function useChatWorkflow({
  client,
  reader,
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
  attachment,
  observed,
  summary,
  running,
  context,
  contextLoading,
  contextRefresh,
  workflowRefresh,
  workflowError,
  planRead,
  state,
  latestState,
  setEditedState,
  cadenceKnown,
  modelRead,
  draftModel,
  setDraftModel,
  anchor,
  attaching,
  busy,
  setBusy,
  setError,
  clearError,
  refuse,
  canSend,
  setPendingMode,
  composing = false,
  setModelReads,
  alive,
  sendGeneration,
  departure,
  renderedBranch,
  onAgents,
  onChanged,
}: {
  client: ServiceClient;
  reader: Pick<ServiceClient, "workbenchRead">;
  runReader?: Pick<ServiceClient, "workbenchRead">;
  id: string;
  workspaceId: string;
  draftKey: string;
  available: boolean;
  actionsReady: boolean;
  hidden: boolean;
  viewer?: ViewerTicket;
  prepareForPlan?: PrepareChat;
  activeWorkflowIds: readonly string[];
  conversation: ReturnType<typeof useConversation>;
  attachment?: ReadAttachment | null;
  observed: boolean;
  summary?: ChatSummary;
  running: boolean;
  context?: ConversationContext;
  contextLoading?: boolean;
  contextRefresh(): void;
  workflowRefresh(): void;
  workflowError?: string;
  planRead?: Pick<ReturnType<typeof useWorkbench>, "value">;
  state?: CadenceConversation;
  latestState: RefObject<CadenceConversation | undefined>;
  setEditedState: Dispatch<SetStateAction<CadenceConversation | undefined>>;
  cadenceKnown: boolean;
  modelRead: ReturnType<typeof useModelCatalog>;
  draftModel: ModelSelector | null;
  setDraftModel: Dispatch<SetStateAction<ModelSelector | null>>;
  anchor: SendAnchor | null;
  attaching: boolean;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  clearError(): void;
  refuse(text: string): void;
  canSend: boolean;
  setPendingMode: Dispatch<SetStateAction<"enter" | "exit" | null>>;
  composing?: boolean;
  setModelReads: Dispatch<SetStateAction<number>>;
  alive: RefObject<boolean>;
  sendGeneration: RefObject<number>;
  departure: RefObject<AbortController>;
  renderedBranch: AbortSignal;
  onAgents?(observation: ConversationAgents): void;
  onChanged(): void;
}) {
  const { pinned, leaf } = conversation;

  // Keep an uncertain approval identity across refresh; it is observed, never replayed.
  const [approving, setApproving] = useState(() =>
    stored(`${draftKey}:approval`, ""),
  );
  const attempted = useRef(approving);
  // Single mutex shared across validatePlan, approve, and editDesign.
  const decisionBusy = useRef(false);
  const [approvalInFlight, setApprovalInFlight] = useState(false);

  const rememberApproval = useCallback(
    (commandId: string) => {
      attempted.current = commandId;
      setApproving(commandId);
      try {
        if (commandId)
          sessionStorage.setItem(`${draftKey}:approval`, commandId);
        else sessionStorage.removeItem(`${draftKey}:approval`);
      } catch {
        /* The live attempt remains observable without browser storage. */
      }
    },
    [draftKey],
  );

  // Sync approval observation if the draft key changes without unmounting.
  const priorDraftKey = useRef(draftKey);
  useEffect(() => {
    if (priorDraftKey.current === draftKey) return;
    priorDraftKey.current = draftKey;
    const saved = stored(`${draftKey}:approval`, "");
    attempted.current = saved;
    setApproving(saved);
  }, [draftKey]);

  // The proposal is conversation-wide, not a snapshot of a historical fork.
  const historicalBranch =
    pinned && (!summary || conversation.leaf !== summary.leaf);
  const planApprovable =
    !!state?.proposal &&
    !isArchivedPlan(state.proposal.plan) &&
    state.enabled &&
    state.id === id &&
    !!summary &&
    summary.id === id &&
    conversation.leaf === summary.leaf &&
    !historicalBranch &&
    !anchor &&
    !attaching &&
    !hidden &&
    available &&
    !running &&
    summary.status !== "unknown";
  const proposal = state?.id === id && state.enabled ? state.proposal : null;
  const readableProposal =
    state?.id === id && state.enabled
      ? (proposal ?? state.retiredProposal)
      : undefined;

  const [page, setPage] = useState(0);
  const [, noticeRetirement] = useReducer((n: number) => n + 1, 0);
  const allocation = viewer?.allocation;
  useLayoutEffect(() => {
    const changed = () => setPage((n) => n + 1);
    globalThis.document?.addEventListener?.("visibilitychange", changed);
    globalThis.window?.addEventListener?.("offline", changed);
    globalThis.window?.addEventListener?.("online", changed);
    allocation?.addEventListener("abort", noticeRetirement);
    return () => {
      globalThis.document?.removeEventListener?.("visibilitychange", changed);
      globalThis.window?.removeEventListener?.("offline", changed);
      globalThis.window?.removeEventListener?.("online", changed);
      allocation?.removeEventListener("abort", noticeRetirement);
    };
  }, [allocation]);

  const polled =
    planRead?.value?.kind === "cadence-conversation"
      ? planRead.value.state
      : undefined;
  const latest =
    available &&
    !hidden &&
    !pageHidden() &&
    globalThis.navigator?.onLine !== false &&
    !historicalBranch;
  const location = useMemo(
    () => ({ workspaceId, id, latest, page }),
    [workspaceId, id, latest, page],
  );
  const unreadable = !!(
    conversation.error ||
    polled?.notice ||
    (polled && polled.id !== id) ||
    state?.notice ||
    (summary && summary.id !== id) ||
    summary?.status === "unknown" ||
    (!summary && conversation.attempt?.status === "unknown")
  );
  const epoch = attachment?.epoch ?? viewer?.epoch;
  const version = attachment?.attachmentVersion;
  const retired = allocation?.aborted === true;
  const view = useMemo(
    () => ({
      location,
      reader,
      allocation,
      epoch,
      version,
      retired,
      unreadable,
    }),
    [location, reader, allocation, epoch, version, retired, unreadable],
  );
  const currentChat =
    !!conversation.observation &&
    !!attachment &&
    conversation.observation.epoch === attachment.epoch &&
    conversation.observation.attachmentVersion === version;
  const submission = submissionFor(state);
  const bound = designProposal(state);
  const inlineProposal =
    bound &&
    submission?.status === "ready" &&
    state === polled &&
    latest &&
    !retired &&
    !unreadable &&
    cadenceKnown &&
    !historicalBranch &&
    !anchor &&
    !attaching &&
    state?.id === id &&
    summary?.id === id &&
    summary.status === "completed" &&
    submission.leaf === leaf &&
    leaf === summary.leaf &&
    (!actionsReady || currentChat)
      ? bound
      : undefined;

  const runObservation = useConversationRuns({
    reader,
    runReader,
    id,
    available,
    observed,
    cadenceKnown,
    activeWorkflowIds,
    conversation,
    state,
    approving,
    approvalInFlight,
    onAgents,
  });

  const approval = usePlanApproval({
    client,
    reader,
    id,
    workspaceId,
    available,
    actionsReady,
    hidden,
    viewer,
    prepareForPlan,
    conversation,
    attachment,
    observed,
    summary,
    running,
    context,
    contextLoading,
    contextRefresh,
    workflowRefresh,
    workflowError,
    state,
    latestState,
    cadenceKnown,
    modelRead,
    draftModel,
    setDraftModel,
    anchor,
    attaching,
    setBusy,
    setError,
    clearError,
    refuse,
    canSend,
    setPendingMode,
    composing,
    setModelReads,
    alive,
    sendGeneration,
    departure,
    renderedBranch,
    onChanged,
    decisionBusy,
    approving,
    attempted,
    rememberApproval,
    approvalInFlight,
    setApprovalInFlight,
    flows: runObservation.flows,
    activeImplementation: runObservation.activeImplementation,
    historicalBranch,
    planApprovable,
    proposal,
    readableProposal,
    inlineProposal,
    submission,
    bound,
    latest,
    unreadable,
    currentChat,
    page,
    epoch,
    version,
    allocation,
  });

  const design = useDesignSession({
    client,
    id,
    viewer,
    allocation,
    view,
    latest,
    unreadable,
    historicalBranch,
    conversation,
    context,
    state,
    latestState,
    setEditedState,
    actionsReady,
    canSend,
    cadenceKnown,
    running,
    busy,
    setBusy,
    clearError,
    anchor,
    attaching,
    approving,
    activeImplementation: runObservation.activeImplementation,
    alive,
    sendGeneration,
    renderedBranch,
    decisionBusy,
    workflowRefresh,
  });

  const retire = useCallback(() => {
    decisionBusy.current = false;
    approval.retire();
    design.retire();
  }, [approval.retire, design.retire]);

  const modeUnavailable = !cadenceKnown && !!workflowError;

  return {
    closePlan: approval.closePlan,
    leavePlan: approval.leavePlan,
    planSent: approval.planSent,
    historicalBranch,
    togglePlan: approval.togglePlan,
    approving,
    setApprovalInFlight,
    approvalInFlight,
    decisionBusy,
    revalidating: approval.revalidating,
    setRevalidating: approval.setRevalidating,
    validation: approval.validation,
    setValidation: approval.setValidation,
    proposal,
    readableProposal,
    inlineProposal,
    submission,
    planOpen: approval.planOpen,
    readingRoot: approval.readingRoot,
    planPanelId: approval.planPanelId,
    approvalAction: approval.approvalAction,
    canApproveNow: approval.canApproveNow,
    canValidatePlan: approval.canValidatePlan,
    approvalHint: approval.approvalHint,
    runs: runObservation.runs,
    flows: runObservation.flows,
    liveWorkflow: runObservation.liveWorkflow,
    placed: runObservation.placed,
    validatePlan: approval.validatePlan,
    approve: approval.approve,
    editDesign: design.editDesign,
    activeDesign: design.activeDesign,
    designDisabled: design.designDisabled,
    designRequest: design.designRequest,
    designSlot: design.designSlot,
    modeUnavailable,
    retire,
  };
}
