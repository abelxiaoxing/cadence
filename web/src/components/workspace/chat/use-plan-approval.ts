/** Plan disclosure, revalidation, approval, pending-approval reconciliation,
 * and deadline/mark grant fencing, sharing decisionBusy with useDesignSession. */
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
  useSyncExternalStore,
} from "react";
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import {
  isArchivedPlan,
  type WorkflowProposal,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import {
  canonicalJson,
  type ModelSelector,
} from "../../../../../src/service-contract.ts";
import type { SendAnchor } from "../../../client/conversation-anchor";
import type { ReadAttachment } from "../../../client/conversation-reader";
import type { useConversation } from "../../../client/use-conversation";
import type { useModelCatalog } from "../../../client/use-model-catalog";
import type { useWorkflowRuns } from "../../../client/use-workflow-runs";
import { pageHidden } from "../../../client/visibility";
import {
  approveWorkflow,
  planAction,
  revalidateWorkflow,
} from "../../../client/workflow-entry";
import { useT } from "../../../i18n/locale";
import {
  type DeadlineFence,
  EMPTY_DEADLINE_FENCE,
  fenceDrifted,
  fenceExpiry,
  isDesignMarkInvalidated,
  nextDeadlineFence,
  notifyDesignInvalidations,
  observeDesignInvalidations,
  releaseDesignMark,
  writeDesignMark,
} from "./plan-grant-fence";
import type { PrepareChat, ViewerTicket } from "./types";

export function usePlanApproval({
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
  flows,
  activeImplementation,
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
}: {
  client: ServiceClient;
  reader: Pick<ServiceClient, "workbenchRead">;
  id: string;
  workspaceId: string;
  available: boolean;
  actionsReady: boolean;
  hidden: boolean;
  viewer?: ViewerTicket;
  prepareForPlan?: PrepareChat;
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
  state?: CadenceConversation;
  latestState: RefObject<CadenceConversation | undefined>;
  cadenceKnown: boolean;
  modelRead: ReturnType<typeof useModelCatalog>;
  draftModel: ModelSelector | null;
  setDraftModel: Dispatch<SetStateAction<ModelSelector | null>>;
  anchor: SendAnchor | null;
  attaching: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  clearError(): void;
  refuse(text: string): void;
  canSend: boolean;
  setPendingMode: Dispatch<SetStateAction<"enter" | "exit" | null>>;
  composing: boolean;
  setModelReads: Dispatch<SetStateAction<number>>;
  alive: RefObject<boolean>;
  sendGeneration: RefObject<number>;
  departure: RefObject<AbortController>;
  renderedBranch: AbortSignal;
  onChanged(): void;
  /** Shared mutex with useDesignSession preventing concurrent decision writes. */
  decisionBusy: RefObject<boolean>;
  approving: string;
  attempted: RefObject<string>;
  rememberApproval(commandId: string): void;
  approvalInFlight: boolean;
  setApprovalInFlight: Dispatch<SetStateAction<boolean>>;
  flows: ReturnType<typeof useWorkflowRuns>;
  activeImplementation: boolean;
  historicalBranch: boolean;
  planApprovable: boolean;
  proposal: WorkflowProposal | null | undefined;
  readableProposal: WorkflowProposal | null | undefined;
  inlineProposal: WorkflowProposal | undefined;
  submission: CadenceConversation["designSubmission"];
  bound: WorkflowProposal | undefined;
  latest: boolean;
  unreadable: boolean;
  currentChat: boolean;
  page: number;
  epoch?: string;
  version?: number;
  allocation?: AbortSignal;
}) {
  const { t } = useT();
  const { pinned, leaf } = conversation;

  const [revalidating, setRevalidating] = useState(false);
  const [validation, setValidation] = useState<{
    before: WorkflowProposal;
    after: CadenceConversation;
  }>();

  const modelPending =
    !!draftModel &&
    canonicalJson(draftModel) !== canonicalJson(context?.model ?? null);

  // Only this view's last dispatch (not a live frame, poll or recovered Send)
  // can introduce a proposal. It confers no authority to start it.
  const [local, setLocal] = useState<{
    turn: string;
    epoch: string;
    allocation?: AbortSignal;
    design: boolean;
    accepted: boolean;
    prior?: string;
    page: number;
  }>();
  const planSent = (
    turn: string,
    sentEpoch: string,
    sentAllocation: AbortSignal | undefined,
    design: boolean,
  ) => {
    const sent = {
      turn,
      epoch: sentEpoch,
      allocation: sentAllocation,
      design,
      accepted: false,
      prior: proposal?.id,
      page,
    };
    setLocal(sent);
    return (accepted: boolean) =>
      setLocal((current) =>
        current === sent
          ? accepted
            ? { ...sent, accepted }
            : undefined
          : current,
      );
  };
  const fromSend =
    !!local &&
    local.turn === state?.head &&
    local.prior !== proposal?.id &&
    local.page === page &&
    local.allocation === allocation &&
    !allocation?.aborted &&
    local.epoch === epoch &&
    (local.accepted || conversation.commands.includes(local.turn)) &&
    currentChat &&
    (!running || summary?.live?.commandId === local.turn) &&
    (!state?.design || (!!inlineProposal && local.design));
  const canOpen =
    !!proposal &&
    !proposal.revalidatedFrom &&
    !isArchivedPlan(proposal.plan) &&
    latest &&
    !unreadable &&
    !workflowError &&
    !anchor &&
    !attaching &&
    !pinned &&
    fromSend &&
    (local?.design || !composing);

  // Revalidation replaces the action binding, not the reading component.
  const key = readableProposal
    ? JSON.stringify([
        id,
        state?.head,
        readableProposal.id,
        readableProposal.digest,
        !!inlineProposal,
        pinned,
      ])
    : undefined;
  const [reading, setReading] = useState<{
    key?: string;
    id?: string;
    open: boolean;
    root?: string;
  }>({ open: false });
  const validatingId = useRef<string>(undefined);
  const continuation =
    !!proposal?.revalidatedFrom &&
    proposal.revalidatedFrom === reading.id &&
    (validatingId.current === reading.id ||
      validation?.after.proposal?.id === proposal.id);
  const planOpen =
    !!key && (reading.key === key || continuation ? reading.open : !!canOpen);
  const readingRoot =
    reading.key === key || continuation ? reading.root : readableProposal?.id;
  const togglePlan = () =>
    setReading({
      key,
      id: readableProposal?.id,
      open: !planOpen,
      root: readingRoot,
    });
  const closePlan = useCallback(
    () =>
      setReading((current) =>
        current.open ? { ...current, open: false } : current,
      ),
    [],
  );
  const gap = hidden || !available || historicalBranch || pageHidden();
  const previousView = useRef({ gap, page, allocation });
  const hadAvailable = useRef(available);
  useLayoutEffect(() => {
    const old = previousView.current;
    const wasAvailable = hadAvailable.current;
    if (available) hadAvailable.current = true;
    previousView.current = { gap, page, allocation };
    if (
      gap ||
      workflowError ||
      page !== old.page ||
      allocation !== old.allocation
    ) {
      setLocal((sent) =>
        !gap &&
        !workflowError &&
        sent?.allocation === allocation &&
        sent?.page === page
          ? sent
          : undefined,
      );
      if (!validatingId.current) closePlan();
    }
    // Skip redundant refresh on the initial `!available -> available` transition
    // (cached cross-project mount -> projectObserved): `useWorkbench` already
    // starts its first authoritative read on that same frame.
    if (
      !gap &&
      ((old.gap && wasAvailable) ||
        allocation !== old.allocation ||
        page !== old.page)
    )
      workflowRefresh();
  }, [
    gap,
    available,
    page,
    allocation,
    closePlan,
    workflowRefresh,
    workflowError,
  ]);
  useLayoutEffect(() => {
    if (!state || (!key && validatingId.current)) return;
    if (
      local?.turn === state.head &&
      local &&
      !local.accepted &&
      !conversation.commands.includes(local.turn)
    )
      return;
    if (
      reading.key !== key &&
      (!proposal || !state?.design || !bound || inlineProposal)
    )
      setReading({
        key,
        id: readableProposal?.id,
        open: planOpen,
        root: readingRoot,
      });
  }, [
    key,
    reading.key,
    readingRoot,
    proposal,
    readableProposal,
    state,
    bound,
    inlineProposal,
    planOpen,
    local,
    conversation.commands,
  ]);
  const planPanelId = `plan-${id}`;

  // Only a certified design needs a tab-wide fence: even an interrupted click
  // must not silently mint another grant.
  const [ordinaryInvalid, setOrdinaryInvalid] = useState("");
  const attemptKey =
    bound && submission
      ? `cadence:design-attempt:${id}:${submission.designId}`
      : "";
  const stamp =
    proposal && state
      ? `${String(state.revision).padStart(16, "0")}:${proposal.id}`
      : "";
  const dispatching = useRef("");
  const expires =
    submission?.status === "ready" ? submission.grantExpiresAt : undefined;

  // Derive deadline fence purely during render and latch into fenceRef only
  // on commit (`useLayoutEffect`), avoiding render-time ref mutation while
  // checking both `currentFence` and committed `fenceRef.current` for drift.
  const fenceRef = useRef<DeadlineFence>(EMPTY_DEADLINE_FENCE);
  const currentFence = nextDeadlineFence(fenceRef.current, stamp, expires);
  useLayoutEffect(() => {
    fenceRef.current = currentFence;
  }, [currentFence]);

  const [, expire] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!expires || expires <= Date.now()) return;
    const timer = setTimeout(expire, expires - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [expires]);

  const invalidated = () => {
    if (!attemptKey) return !!proposal && ordinaryInvalid === proposal.id;
    return isDesignMarkInvalidated({
      attemptKey,
      proposalId: proposal?.id,
      stateRevision: state?.revision ?? -1,
      currentFence,
      committedFence: fenceRef.current,
      decisionBusy: decisionBusy.current,
      dispatchingStamp: dispatching.current,
    });
  };
  const invalidatedPlan = useSyncExternalStore(
    observeDesignInvalidations,
    invalidated,
    invalidated,
  );
  const approvalAction: "approve" | "validate" | "restore" | "readonly" =
    state?.proposal && !isArchivedPlan(state.proposal.plan)
      ? planAction(
          state.proposal,
          actionsReady,
          modelRead.catalog?.version,
          modelPending ||
            invalidatedPlan ||
            (!!epoch && state.proposal.epoch !== epoch) ||
            (!!context && state.proposal.cwd !== context.cwd),
        )
      : "readonly";

  const validationPending =
    !!validation && !!state && state.revision < validation.after.revision;
  const canValidatePlan =
    !!state?.proposal &&
    (!state.design || !!inlineProposal) &&
    canSend &&
    !contextLoading &&
    cadenceKnown &&
    planApprovable &&
    !approving &&
    !revalidating &&
    !validationPending &&
    (!!prepareForPlan || actionsReady) &&
    !!(draftModel ?? context?.model);

  const approvalHint = historicalBranch
    ? t("Show the latest path before acting on the current plan.")
    : revalidating
      ? t("Validating the plan; nothing is approved yet.")
      : validationPending
        ? t("Reading the validated plan…")
        : modelPending
          ? t("Validate the plan with this model before approving it.")
          : summary?.status === "unknown"
            ? t(
                "The latest turn's outcome is unknown; approval waits until it is confirmed.",
              )
            : !actionsReady
              ? t(
                  "Read the current execution state before approving this plan.",
                )
              : !cadenceKnown
                ? t("Cadence state unavailable")
                : running
                  ? t("Wait for the current reply before approving this plan.")
                  : approving
                    ? t("Confirming plan approval…")
                    : !canSend
                      ? t(
                          "Read the current conversation context before approving this plan.",
                        )
                      : undefined;

  // Reconcile a pending/restored approval once no approval command is in
  // flight and the live owner is reachable, so an unaccepted attempt never
  // locks the UI forever while a genuine run still settles into observation.
  useEffect(() => {
    if (
      !approving ||
      approvalInFlight ||
      decisionBusy.current ||
      !available ||
      !observed ||
      !cadenceKnown ||
      !actionsReady ||
      workflowError ||
      state?.id !== id
    )
      return;
    if (
      state.runs.includes(approving) ||
      conversation.runs.includes(approving) ||
      flows.runs.has(approving)
    ) {
      rememberApproval("");
      clearError();
      setPendingMode(null);
      return;
    }
    const abort = new AbortController();
    void Promise.all([
      reader.workbenchRead({ kind: "cadence-conversation", id }, abort.signal),
      reader.workbenchRead({ kind: "workflow", id: approving }, abort.signal),
    ])
      .then(([cadenceReply, workflowReply]) => {
        if (abort.signal.aborted || decisionBusy.current) return;
        if (
          cadenceReply.kind !== "ok" ||
          cadenceReply.value.kind !== "cadence-conversation" ||
          cadenceReply.value.state.id !== id
        )
          return;
        const found =
          cadenceReply.value.state.runs.includes(approving) ||
          (workflowReply.kind === "ok" &&
            workflowReply.value.kind === "workflow" &&
            workflowReply.value.response.type === "run" &&
            workflowReply.value.response.run.id === approving);
        const absent =
          (workflowReply.kind === "ok" &&
            !(
              workflowReply.value.kind === "workflow" &&
              workflowReply.value.response.type === "run" &&
              workflowReply.value.response.run.id === approving
            )) ||
          (workflowReply.kind === "error" &&
            workflowReply.error.code === "unavailable");
        if (found || absent) {
          rememberApproval("");
          if (found) {
            clearError();
            setPendingMode(null);
            workflowRefresh();
            flows.refresh();
          }
        }
      })
      .catch(() => {});
    return () => abort.abort();
  }, [
    approving,
    approvalInFlight,
    decisionBusy,
    available,
    observed,
    cadenceKnown,
    actionsReady,
    workflowError,
    state,
    id,
    conversation.runs,
    flows.runs,
    flows.refresh,
    reader,
    rememberApproval,
    clearError,
    setPendingMode,
    workflowRefresh,
  ]);

  // The identity changes on a round trip too. Never authorize by proposal
  // alone or by a React object's identity. Busy, edits and folds are not inputs.
  const [decision, advanceDecision] = useReducer((n: number) => n + 1, 0);
  const facts = JSON.stringify([
    workspaceId,
    id,
    state?.revision ?? null,
    state?.head ?? null,
    proposal?.id ?? null,
    proposal?.digest ?? null,
    proposal?.observation ?? null,
    proposal?.epoch ?? null,
    proposal?.model ?? null,
    proposal?.cwd ?? null,
    proposal?.checkoutRoot ?? null,
    leaf,
    summary?.leaf ?? null,
    pinned,
    anchor ?? null,
    attaching,
    context ?? null,
    draftModel,
    modelRead.catalog?.version ?? null,
    approvalAction,
    sendGeneration.current,
    decision,
    page,
    version ?? null,
    epoch ?? null,
    viewer?.epoch ?? null,
    planApprovable,
    cadenceKnown,
    actionsReady,
    !!workflowError,
    !!conversation.error,
    activeImplementation,
    !!inlineProposal,
    currentChat,
    summary?.status,
    modelRead.error ?? null,
    modelRead.catalog?.selected ?? null,
    state?.design?.id,
    state?.design?.revision,
    proposal?.roleModels,
    proposal?.delivery,
    submission ? { ...submission, grantExpiresAt: null } : null,
  ]);
  const identity = useMemo(
    () => ({ facts, client, reader, allocation, renderedBranch }),
    [facts, client, reader, allocation, renderedBranch],
  );
  const used = useRef<typeof identity>(undefined);
  const latestAction = useRef(identity);
  latestAction.current = identity;

  const authorized = () => {
    const effectiveExpiry = fenceExpiry(currentFence, fenceRef.current);
    return (
      identity === latestAction.current &&
      !fenceDrifted(currentFence, fenceRef.current) &&
      (effectiveExpiry === undefined || Date.now() < effectiveExpiry) &&
      alive.current &&
      !renderedBranch.aborted &&
      !allocation?.aborted &&
      !pageHidden() &&
      globalThis.navigator?.onLine !== false &&
      (!viewer || viewer.current()) &&
      modelRead.isCurrent() &&
      !invalidated() &&
      latestState.current?.enabled === true &&
      latestState.current.id === id &&
      latestState.current.revision === state?.revision &&
      latestState.current.head === state?.head &&
      latestState.current.proposal?.id === proposal?.id &&
      latestState.current.proposal?.digest === proposal?.digest
    );
  };

  // Restoration may replace the owner and attachment. The initiating view,
  // folder, branch and choice cannot change along with them.
  const intent = JSON.stringify([
    workspaceId,
    id,
    leaf,
    pinned,
    anchor,
    attaching,
    hidden,
    page,
    context?.cwd,
    draftModel,
  ]);
  const latestIntent = useRef(intent);
  latestIntent.current = intent;

  const validatePlan = async () => {
    if (
      !canValidatePlan ||
      used.current === identity ||
      activeImplementation ||
      latestAction.current !== identity ||
      (state?.design && !inlineProposal) ||
      !state?.proposal ||
      !context ||
      latestState.current?.revision !== state.revision ||
      decisionBusy.current
    )
      return;
    const model = draftModel ?? context.model;
    if (!model) return;
    const targetProposal = state.proposal;
    const observedState = state;

    const generation = sendGeneration.current;
    let authority = viewer;
    const prepare = !actionsReady ? prepareForPlan : undefined;
    let prepared = !prepare;
    const current = () =>
      alive.current &&
      !renderedBranch.aborted &&
      sendGeneration.current === generation &&
      latestIntent.current === intent &&
      !pageHidden() &&
      globalThis.navigator?.onLine !== false &&
      (prepared
        ? !authority || authority.current()
        : !viewer?.allocation?.aborted);
    if (!current()) return;
    used.current = identity;
    decisionBusy.current = true;
    setBusy(true);
    setRevalidating(true);
    validatingId.current = targetProposal.id;
    clearError();
    try {
      const next = await revalidateWorkflow({
        client,
        state: observedState,
        context,
        model,
        head: conversation.leaf,
        signal: departure.current.signal,
        current,
        prepare: prepare
          ? async (...args) => {
              authority = (await prepare(...args)) || undefined;
              if (viewer && !authority) throw new Error("stale");
              prepared = true;
            }
          : undefined,
      });
      if (!alive.current || sendGeneration.current !== generation) return;
      setValidation({ before: targetProposal, after: next });
      setPendingMode((currentMode) =>
        currentMode === "exit" ? null : currentMode,
      );
      setDraftModel((value) =>
        canonicalJson(value) === canonicalJson(model) ? null : value,
      );
    } catch (err) {
      if (alive.current && sendGeneration.current === generation)
        setError(
          t(
            "Plan validation did not finish ({code}). Nothing was approved; read the plan before trying again.",
            {
              code: err instanceof Error ? err.message : "unavailable",
            },
          ),
        );
    } finally {
      if (alive.current && sendGeneration.current === generation) {
        decisionBusy.current = false;
        setBusy(false);
        validatingId.current = undefined;
        advanceDecision();
        setRevalidating(false);
        setModelReads((n) => n + 1);
        contextRefresh();
        workflowRefresh();
        conversation.refresh();
        onChanged();
      }
    }
  };

  const canApproveNow =
    (!state?.design || !!inlineProposal) &&
    !activeImplementation &&
    !workflowError &&
    !conversation.error &&
    (!attachment || currentChat) &&
    !modelRead.error &&
    !modelPending &&
    actionsReady &&
    canSend &&
    cadenceKnown &&
    planApprovable &&
    !running &&
    !approving &&
    !validationPending &&
    approvalAction === "approve";

  const approve = async () => {
    if (
      !state?.proposal ||
      !canApproveNow ||
      used.current === identity ||
      decisionBusy.current ||
      attempted.current
    )
      return;
    if (!authorized()) {
      refuse(t("Context changed; refresh before confirming a plan."));
      return;
    }
    const observedState = state;
    const generation = sendGeneration.current;
    let priorMark: string | null = null;
    if (attemptKey) {
      if (invalidated()) return;
      priorMark = writeDesignMark(attemptKey, stamp);
      dispatching.current = stamp;
    }
    used.current = identity;
    let releaseMark = false;
    let submitted = false;
    decisionBusy.current = true;
    if (attemptKey) notifyDesignInvalidations();
    setApprovalInFlight(true);
    setBusy(true);
    clearError();
    try {
      const reply = await approveWorkflow({
        client,
        state: observedState,
        current: () => authorized() && sendGeneration.current === generation,
        submitting(commandId) {
          submitted = true;
          rememberApproval(commandId);
        },
      });
      releaseMark =
        reply.kind === "error" &&
        reply.error.effect === "none" &&
        reply.error.code !== "stale" &&
        reply.error.code !== "expired-grant";
      if (!alive.current || sendGeneration.current !== generation) return;
      if (reply.kind === "error") {
        setError(reply.error.code);
        if (reply.error.effect === "none") {
          if (
            !attemptKey &&
            (reply.error.code === "stale" ||
              reply.error.code === "expired-grant")
          )
            setOrdinaryInvalid(state.proposal.id);
          rememberApproval("");
        }
      } else {
        setPendingMode(null);
      }
    } catch (e) {
      const code = e instanceof Error ? e.message : "unavailable";
      releaseMark = !submitted && code !== "stale" && code !== "expired-grant";
      if (alive.current && sendGeneration.current === generation) {
        setError(code);
        if (
          !attemptKey &&
          !submitted &&
          (code === "stale" || code === "expired-grant")
        )
          setOrdinaryInvalid(state.proposal.id);
      }
    } finally {
      if (attemptKey) {
        if (releaseMark) releaseDesignMark(attemptKey, stamp, priorMark);
        if (dispatching.current === stamp) dispatching.current = "";
        notifyDesignInvalidations();
      }
      if (alive.current && sendGeneration.current === generation) {
        decisionBusy.current = false;
        advanceDecision();
        setApprovalInFlight(false);
        setBusy(false);
        workflowRefresh();
        conversation.refresh();
        onChanged();
      }
    }
  };

  const leavePlan = () => {
    closePlan();
    setLocal(undefined);
  };

  const retire = useCallback(() => {
    validatingId.current = undefined;
    setApprovalInFlight(false);
    setRevalidating(false);
    setValidation(undefined);
  }, [setApprovalInFlight]);

  return {
    closePlan,
    leavePlan,
    planSent,
    togglePlan,
    revalidating,
    setRevalidating,
    validation,
    setValidation,
    planOpen,
    readingRoot,
    planPanelId,
    approvalAction,
    canApproveNow,
    canValidatePlan: canValidatePlan && !activeImplementation,
    approvalHint,
    validatePlan,
    approve,
    retire,
  };
}
