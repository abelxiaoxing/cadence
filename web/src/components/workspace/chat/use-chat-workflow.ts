/** Workflow run polling, plan disclosure/revalidation/approval, and design card state. */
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
import {
  type DesignAnswer,
  type DesignDraft,
  available as questionAvailable,
  reviseDesign,
} from "../../../../../src/service/contracts/design.ts";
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
import type { useWorkbench } from "../../../client/use-workbench";
import { useWorkflowRuns } from "../../../client/use-workflow-runs";
import { pageHidden } from "../../../client/visibility";
import {
  approveWorkflow,
  planAction,
  revalidateWorkflow,
} from "../../../client/workflow-entry";
import { describeError, useT } from "../../../i18n/locale";
import { dockGroups } from "../../../navigation/workflow-assignments";
import type { ConversationAgents } from "../AgentDock";
import { type DesignSave, placeDesign } from "../DesignCard";
import {
  nextRunWindow,
  placeWorkflows,
  RUN_WINDOW,
  workflowLive,
} from "../WorkflowPanel";
import { designProposal, submissionFor } from "./plan-disclosure";
import { type PrepareChat, stored, type ViewerTicket } from "./types";

/** Notify a replacement workspace in this tab. The event carries no state:
 * the design attempt is recorded before prepare, not when its reply arrives. */
const designAttemptChanged = "cadence-design-attempt";
// Covers late replies on this page when session storage is unavailable. A
// cold reader gets the binding's actual grant validity from the owner.
const localDesignMarks = new Map<string, string>();
function observeInvalidations(changed: () => void) {
  globalThis.window?.addEventListener?.(designAttemptChanged, changed);
  return () =>
    globalThis.window?.removeEventListener?.(designAttemptChanged, changed);
}

/** A one-shot continuation created only by the local final answer's receipt. */
export interface DesignRequest {
  draft: DesignDraft;
  revision: number;
  current(): boolean;
}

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
  const { t } = useT();
  const { turns, earlier, pinned } = conversation;

  // Keep an uncertain approval identity across refresh; it is observed, never replayed.
  const [approving, setApproving] = useState(() =>
    stored(`${draftKey}:approval`, ""),
  );
  const attempted = useRef(approving);
  const decisionBusy = useRef(false);
  const [approvalInFlight, setApprovalInFlight] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const [validation, setValidation] = useState<{
    before: WorkflowProposal;
    after: CadenceConversation;
  }>();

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
  // Keep it readable there without offering an action on the unseen latest branch.
  const historicalBranch =
    pinned && (!summary || conversation.leaf !== summary.leaf);
  const modelPending =
    !!draftModel &&
    canonicalJson(draftModel) !== canonicalJson(context?.model ?? null);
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

  const leaf = conversation.leaf;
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
  // The transcript remains readable while a replacement attachment syncs. Only
  // the completed chat read on the current attachment can attest to its turn.
  // useConversation exposes observation only for the current reader and
  // attachment. Successful identical polls may reuse the very same summary.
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
    epoch: string,
    allocation: AbortSignal | undefined,
    design: boolean,
  ) => {
    const sent = {
      turn,
      epoch,
      allocation,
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
  const [savedPlan, setSavedPlan] = useState<string>();
  const direct = inlineProposal && savedPlan === inlineProposal.id;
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
    (direct || (fromSend && (local?.design || !composing)));
  // Revalidation replaces the action binding, not the reading component.
  const key =
    readableProposal &&
    JSON.stringify([
      id,
      state?.head,
      readableProposal.id,
      readableProposal.digest,
      !!inlineProposal,
      pinned,
    ]);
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
  useLayoutEffect(() => {
    const old = previousView.current;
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
      setSavedPlan(undefined);
      if (!validatingId.current) closePlan();
    }
    if (!gap && (old.gap || allocation !== old.allocation || page !== old.page))
      workflowRefresh();
  }, [gap, page, allocation, closePlan, workflowRefresh, workflowError]);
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
  // Only a certified design
  // needs a tab-wide fence: even an interrupted click must not silently mint
  // another grant. A rebind can replace this fixed-size slot at full quota.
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
  // A deadline can be recorded once by prepare, not renewed or removed by polling.
  const deadline = useRef({ stamp, expires, changed: false });
  if (deadline.current.stamp !== stamp)
    deadline.current = { stamp, expires, changed: false };
  else if (deadline.current.expires === undefined)
    deadline.current.expires = expires;
  else if (deadline.current.expires !== expires)
    deadline.current.changed = true;
  const [, expire] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!expires || expires <= Date.now()) return;
    const timer = setTimeout(expire, expires - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [expires]);
  const invalidated = () => {
    if (!attemptKey) return !!proposal && ordinaryInvalid === proposal.id;
    if (
      deadline.current.changed ||
      (expires !== undefined && expires <= Date.now())
    )
      return true;
    const mark = localDesignMarks.get(attemptKey) ?? stored(attemptKey);
    if (!mark || (decisionBusy.current && dispatching.current === mark))
      return false;
    const [revision, proposalId] = mark.split(":");
    return (
      proposalId === proposal?.id || Number(revision) > (state?.revision ?? -1)
    );
  };
  const invalidatedPlan = useSyncExternalStore(
    observeInvalidations,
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

  // Workflows of this session: the browser's and those the terminal started.
  const runs = useMemo(
    () => [...new Set([...conversation.runs, ...(state?.runs ?? [])])],
    [conversation.runs, state?.runs],
  );
  // Each workflow is one line after the turn it started in. Each list's newest
  // are read first; older ones only once the turns shown could hold them.
  const [windows, setWindows] = useState({
    terminal: RUN_WINDOW,
    browser: RUN_WINDOW,
  });
  const watched = useMemo(
    () => [
      ...new Set([
        ...activeWorkflowIds,
        ...conversation.runs.slice(-windows.terminal),
        ...(state?.runs ?? []).slice(-windows.browser),
        ...(approving && !approvalInFlight ? [approving] : []),
      ]),
    ],
    [
      activeWorkflowIds,
      conversation.runs,
      state?.runs,
      windows,
      approving,
      approvalInFlight,
    ],
  );
  const flows = useWorkflowRuns(
    runReader ?? reader,
    id,
    available ? watched : [],
  );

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
        // A non-absence read error is an observation failure, not proof the run
        // is gone: only a confirmed presence, an explicit absence, or an
        // "unavailable" read may clear the pending approval.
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
      .catch(() => {
        // A rejected reader is an observation failure, not an absence: keep the
        // pending approval observable rather than clearing or reporting it.
      });
    return () => abort.abort();
  }, [
    approving,
    approvalInFlight,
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

  // Share one verified observation with the dock; copied terminal entries
  // are not ownership, and the dock need not read these runs a second time.
  const agentsUnavailable =
    !available ||
    !observed ||
    !!conversation.error ||
    !cadenceKnown ||
    !!flows.error ||
    flows.incomplete;
  useEffect(() => {
    if (!onAgents) return;
    const recent = runs.filter((runId) => flows.runs.has(runId)).slice(-4);
    onAgents({
      groups: dockGroups([...activeWorkflowIds, ...recent], flows.runs),
      unavailable: agentsUnavailable,
    });
  }, [runs, activeWorkflowIds, flows.runs, agentsUnavailable, onAgents]);

  const liveWorkflow = useMemo(
    () => [...flows.runs.values()].some(workflowLive),
    [flows.runs],
  );
  const activeImplementation = useMemo(
    () =>
      [...flows.runs.values()].some(
        (run) => run.phase !== "research" && workflowLive(run),
      ),
    [flows.runs],
  );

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
  const authorized = () =>
    identity === latestAction.current &&
    !deadline.current.changed &&
    (deadline.current.expires === undefined ||
      Date.now() < deadline.current.expires) &&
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
    latestState.current.proposal?.digest === proposal?.digest;
  const firstAt = useMemo(
    () => turns.find((turn) => turn.header.at > 0)?.header.at,
    [turns],
  );
  const allTurns = !earlier && turns.length > 0;
  useEffect(() => {
    if (!available) return;
    const grown = (ids: readonly string[], size: number) =>
      nextRunWindow(ids, size, flows.runs, flows.unreadable, firstAt, allTurns);
    const terminal = grown(conversation.runs, windows.terminal);
    const browser = grown(state?.runs ?? [], windows.browser);
    if (terminal !== windows.terminal || browser !== windows.browser)
      setWindows({ terminal, browser });
  }, [
    available,
    conversation.runs,
    state?.runs,
    windows,
    flows,
    firstAt,
    allTurns,
  ]);

  const placed = useMemo(
    () => placeWorkflows(turns, flows.runs.values(), earlier),
    [turns, flows.runs, earlier],
  );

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
    // The owner checks the captured revision/head. Its own successful write
    // may already reach polling before this command's reply comes back.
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
      priorMark =
        localDesignMarks.get(attemptKey) ?? (stored(attemptKey) || null);
      try {
        sessionStorage.setItem(attemptKey, stamp);
        localDesignMarks.delete(attemptKey);
      } catch {
        localDesignMarks.set(attemptKey, stamp);
      }
      dispatching.current = stamp;
    }
    used.current = identity;
    let releaseMark = false;
    let submitted = false;
    decisionBusy.current = true;
    if (attemptKey)
      globalThis.window?.dispatchEvent?.(new Event(designAttemptChanged));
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
        // A lost reply may still have started the run; the observation shows it.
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
        // Never clear another click's fence. Failure to restore the prior
        // state leaves validation required; the attempted run is not replayed.
        try {
          if (releaseMark && localDesignMarks.get(attemptKey) === stamp) {
            if (priorMark) localDesignMarks.set(attemptKey, priorMark);
            else localDesignMarks.delete(attemptKey);
          } else if (
            releaseMark &&
            sessionStorage.getItem(attemptKey) === stamp
          ) {
            if (priorMark) sessionStorage.setItem(attemptKey, priorMark);
            else sessionStorage.removeItem(attemptKey);
          }
        } catch {
          /* keep the durable fence */
        }
        if (dispatching.current === stamp) dispatching.current = "";
        globalThis.window?.dispatchEvent?.(new Event(designAttemptChanged));
      }
      // Reset this decision's locks only when the branch it started on is
      // still current, so a newer branch/conversation's locks survive.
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

  const [designRequest, setDesignRequest] = useState<DesignRequest>();
  const activeDesign =
    state?.enabled && state.id === id ? state.design : undefined;
  const designDisabled =
    historicalBranch ||
    !!anchor ||
    attaching ||
    busy ||
    !!running ||
    !actionsReady ||
    !canSend ||
    !cadenceKnown ||
    !!approving ||
    (activeImplementation && !!activeDesign?.submitted);
  // A late receipt cannot follow the reader to another branch, attachment,
  // or even back from a visibility gap. Busy includes this save itself, so
  // it gates entry, not the lifetime of the receipt.
  const capturedView = useMemo(
    () => ({
      view,
      leaf,
      pinned,
      anchor,
      attaching,
      cwd: context?.cwd,
      revision: context?.revision,
      actionsReady,
      cadenceKnown,
      running,
    }),
    [
      view,
      leaf,
      pinned,
      anchor,
      attaching,
      context?.cwd,
      context?.revision,
      actionsReady,
      cadenceKnown,
      running,
    ],
  );
  const designView = useRef(capturedView);
  designView.current = capturedView;
  const generation = sendGeneration.current;
  const currentView = () =>
    alive.current &&
    generation === sendGeneration.current &&
    !renderedBranch.aborted &&
    !allocation?.aborted &&
    latest &&
    !pageHidden() &&
    !unreadable &&
    (!viewer || viewer.current()) &&
    capturedView === designView.current;
  const editDesign = async (answers: DesignAnswer[]): Promise<DesignSave> => {
    const stale = {
      kind: "failed",
      error: t("The choices changed before this answer was saved."),
    } as const;
    if (
      !state ||
      !activeDesign ||
      decisionBusy.current ||
      designDisabled ||
      !currentView() ||
      latestState.current?.id !== id ||
      latestState.current.revision !== state.revision ||
      latestState.current.design?.id !== activeDesign.id ||
      latestState.current.design.revision !== activeDesign.revision
    )
      return stale;
    clearError();
    setDesignRequest(undefined);
    decisionBusy.current = true;
    setBusy(true);
    try {
      const commandId = crypto.randomUUID();
      const expected = reviseDesign(activeDesign, answers, false);
      const response = await client.workbenchCommand({
        kind: "cadence-design-edit",
        commandId,
        conversationId: id,
        revision: state.revision,
        designId: activeDesign.id,
        answers: expected.answers,
      });
      if (!currentView()) return stale;
      if (response.kind !== "ok") {
        if (response.error.code === "stale") return stale;
        return { kind: "failed", error: describeError(t, response.error.code) };
      }
      if (
        response.value.kind !== "cadence-design-edited" ||
        response.value.commandId !== commandId
      )
        return stale;
      const next = response.value.state;
      const draft = next.design;
      const last = latestState.current;
      if (
        !last?.enabled ||
        last.id !== id ||
        last.head !== state.head ||
        last.notice ||
        next.id !== id ||
        !next.enabled ||
        next.notice ||
        next.head !== state.head ||
        next.revision !== state.revision + 1 ||
        !draft ||
        canonicalJson(draft) !==
          canonicalJson(
            designProposal(next) && expected.prepared
              ? { ...expected, submitted: true }
              : expected,
          ) ||
        !(
          (last.revision === state.revision &&
            last.design?.id === activeDesign.id &&
            last.design.revision === activeDesign.revision) ||
          (last.revision === next.revision &&
            last.design &&
            canonicalJson(last.design) === canonicalJson(draft))
        )
      )
        return stale;
      latestState.current = next;
      setEditedState(next);
      setSavedPlan(designProposal(next)?.id);
      if (
        !draft.submitted &&
        draft.questions.filter((q) => questionAvailable(q, draft.answers))
          .length === draft.answers.length
      ) {
        setDesignRequest({
          draft,
          revision: next.revision,
          current: () =>
            currentView() &&
            latestState.current?.revision === next.revision &&
            latestState.current.design?.id === draft.id &&
            latestState.current.design.revision === draft.revision,
        });
      }
      return { kind: "saved", draft };
    } catch (err) {
      return {
        kind: "failed",
        error: describeError(
          t,
          err instanceof Error ? err.message : "unavailable",
        ),
      };
    } finally {
      if (alive.current && generation === sendGeneration.current) {
        decisionBusy.current = false;
        setBusy(false);
        workflowRefresh();
      }
    }
  };
  const designSlot = useMemo(
    () => placeDesign(turns, activeDesign, earlier),
    [turns, activeDesign, earlier],
  );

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

  const modeUnavailable = !cadenceKnown && !!workflowError;

  return {
    closePlan,
    leavePlan: () => {
      closePlan();
      setLocal(undefined);
      setSavedPlan(undefined);
    },
    planSent,
    historicalBranch,
    togglePlan,
    approving,
    setApprovalInFlight,
    approvalInFlight,
    decisionBusy,
    revalidating,
    setRevalidating,
    validation,
    setValidation,
    proposal,
    readableProposal,
    inlineProposal,
    submission,

    planOpen,
    readingRoot,
    planPanelId,
    approvalAction,
    canApproveNow,
    canValidatePlan: canValidatePlan && !activeImplementation,
    approvalHint,
    runs,
    flows,
    liveWorkflow,
    placed,
    validatePlan,
    approve,
    editDesign,
    activeDesign,
    designDisabled,
    designRequest,
    designSlot,
    modeUnavailable,
  };
}
