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
  cadenceApproval,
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
import {
  type CadenceSend,
  designProposal,
  initialDisplay,
  planDestination,
  planDisplay,
  planKey,
  planOrigin,
  type SendPresentation,
  sameInterval,
  submissionFor,
} from "./plan-disclosure";
import { type PrepareChat, stored, type ViewerTicket } from "./types";
import type { DraftEntry, DraftOrigins } from "./use-chat-draft";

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
  setEntry,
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
  planRead?: Pick<
    ReturnType<typeof useWorkbench>,
    "value" | "loading" | "scope" | "revision"
  >;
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
  setEntry(
    edit: (prior: DraftEntry, origins: DraftOrigins) => DraftEntry,
  ): void;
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
    !historicalBranch &&
    !running &&
    summary.status !== "unknown";
  const proposal = state?.id === id && state.enabled ? state.proposal : null;
  const readableProposal =
    state?.id === id && state.enabled
      ? (proposal ?? state.retiredProposal)
      : undefined;

  // A disclosure is local to this exact proposal and discussion. No version
  // list, history scan, or approval grant is created by opening the panel.
  const binding = readableProposal
    ? JSON.stringify([
        id,
        readableProposal.id,
        readableProposal.digest,
        state?.head,
        state?.revision,
        conversation.leaf,
        pinned,
        conversation.count,
        sendGeneration.current,
      ])
    : "";
  const [display, present] = useReducer(planDisplay, initialDisplay);
  const { watch } = display;
  const committedWatch = useRef(watch);
  useLayoutEffect(() => {
    committedWatch.current = watch;
  }, [watch]);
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
  const live =
    currentChat && running && summary?.live?.epoch === epoch
      ? summary?.live?.commandId
      : undefined;
  const turn = display.send?.turn;
  const ownerAccepted =
    currentChat && turn && conversation.commands.includes(turn)
      ? turn
      : undefined;
  const read =
    !planRead?.loading && polled?.id === id && polled === state
      ? polled
      : undefined;
  const scope = planRead?.scope;
  const revision = planRead?.revision;
  const key = planKey(state);
  const leaf = conversation.leaf;
  useLayoutEffect(() => {
    present({
      type: "sample",
      sample: {
        view,
        binding,
        key,
        leaf,
        observed,
        failed: !!workflowError,
        read,
        scope,
        revision,
        running,
        live,
        ownerAccepted,
      },
    });
  }, [
    view,
    binding,
    key,
    leaf,
    observed,
    workflowError,
    read,
    scope,
    revision,
    running,
    live,
    ownerAccepted,
  ]);
  const refreshed = useRef(0);
  useLayoutEffect(() => {
    if (refreshed.current === watch.refresh) return;
    refreshed.current = watch.refresh;
    workflowRefresh();
  }, [watch.refresh, workflowRefresh]);

  const choice = display.choice;
  const published =
    !!choice?.published &&
    sameInterval(watch.view, view) &&
    choice.key === key &&
    (!live || state?.head === live) &&
    !workflowError;
  const reviewed =
    !!binding &&
    choice?.binding === binding &&
    (!choice.published || published);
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
    !pinned &&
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
  const planOpen =
    !inlineProposal &&
    !!choice?.open &&
    (choice.published ? published && !bound : reviewed);
  const togglePlan = () =>
    present({
      type: "toggle",
      choice: { binding, key, open: !planOpen, published },
    });
  const resetReview = useCallback(() => present({ type: "reset" }), []);
  const origin = () => planOrigin(watch, view, state, leaf);
  const capturePlanSend = (
    captured: CadenceSend,
  ): SendPresentation | undefined => {
    const source = origin();
    if (
      !source ||
      captured.conversationId !== source.state.id ||
      captured.head !== source.leaf ||
      captured.revision !== source.state.revision
    )
      return;
    const turn = captured.commandId;
    let destination: number | undefined = source.interval;
    return {
      prepared(ticket) {
        destination = planDestination(committedWatch.current, source, ticket);
      },
      dispatched(command, epoch) {
        if (command.commandId === turn && destination !== undefined)
          present({ type: "dispatched", command, source, destination, epoch });
      },
      receipt(accepted) {
        present({ type: "receipt", turn, accepted });
      },
    };
  };
  const planPanelId = `current-plan-${id}`;
  // An ordinary plan is reviewed anew on remount. Only a certified design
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
  const invalidated = () => {
    if (!attemptKey) return !!proposal && ordinaryInvalid === proposal.id;
    if (submission?.status === "ready" && submission.grantExpiresAt === 0)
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
            (!!inlineProposal &&
              (inlineProposal.epoch !== epoch ||
                inlineProposal.cwd !== context?.cwd)),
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
  const flows = useWorkflowRuns(reader, id, available ? watched : []);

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

  // A card click carries the displayed binding, not the origin of any text
  // in the editor. Keep its identity across the prepare/grant await, but not
  // across changes to the view, model, context, agreement or live work.
  const designBinding =
    inlineProposal && !activeImplementation
      ? canonicalJson([
          binding,
          // The first prepare can be polled before its grant reply. Its
          // deadline is not a change of agreement; expiry changes the action.
          { ...submission, grantExpiresAt: null },
          context ?? null,
          draftModel,
          modelRead.catalog?.version ?? null,
          approvalAction,
          page,
          version ?? null,
          epoch ?? null,
        ])
      : undefined;
  const designSource = useMemo(
    () => (designBinding ? Symbol("design plan") : undefined),
    [designBinding],
  );
  const latestDesignSource = useRef(designSource);
  latestDesignSource.current = designSource;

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

  const validatePlan = async () => {
    if (
      !canValidatePlan ||
      (state?.design &&
        (!designSource || latestDesignSource.current !== designSource)) ||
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
    const operation = Symbol("plan validation");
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
      (prepared
        ? !authority || authority.current()
        : !viewer?.allocation?.aborted);
    if (!current()) return;
    decisionBusy.current = true;
    setBusy(true);
    setRevalidating(true);
    // An explicit validation acts on the displayed exact proposal, even when
    // the passive publication detector is waiting for its first fresh GET.
    const source = planOrigin(watch, view, state, leaf, true);
    let destination = source?.interval;
    const selection = {
      operation,
      intent: display.intent,
      open: planOpen,
      source: observedState,
    };
    present({ type: "validating", operation });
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
              destination =
                source &&
                planDestination(committedWatch.current, source, authority);
            }
          : undefined,
      });
      if (!alive.current || sendGeneration.current !== generation) return;
      if (destination !== undefined)
        present({
          type: "validated",
          validation: { ...selection, destination, result: next },
        });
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
        setRevalidating(false);
        setModelReads((n) => n + 1);
        contextRefresh();
        workflowRefresh();
        conversation.refresh();
        onChanged();
      }
    }
  };

  const approve = async (
    phraseSource: string | symbol | undefined,
    latestSource: RefObject<string | symbol | undefined>,
  ) => {
    if (historicalBranch) {
      refuse(t("Show the latest path before acting on the current plan."));
      return;
    }
    if (!state?.proposal) {
      refuse(t("No plan is awaiting approval."));
      return;
    }
    if (
      approvalAction === "readonly" ||
      (state.design &&
        (!designSource ||
          phraseSource !== designSource ||
          latestSource.current !== designSource))
    )
      return;
    if (approvalAction !== "approve") {
      await validatePlan();
      return;
    }
    if (
      decisionBusy.current ||
      attempted.current ||
      validationPending ||
      modelPending ||
      !actionsReady ||
      !cadenceKnown ||
      !canSend ||
      running ||
      approving ||
      !planApprovable
    )
      return;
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
        current: () =>
          alive.current &&
          sendGeneration.current === generation &&
          !renderedBranch.aborted &&
          (!viewer || viewer.current()) &&
          latestSource.current === phraseSource &&
          !invalidated() &&
          latestState.current?.revision === observedState.revision &&
          latestState.current?.enabled === true,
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
          if (!attemptKey && reply.error.code === "stale")
            setOrdinaryInvalid(state.proposal.id);
          rememberApproval("");
        }
      } else {
        setPendingMode(null);
        setEntry((value) =>
          phraseSource &&
          value.source === phraseSource &&
          cadenceApproval(value.text)
            ? { text: "" }
            : value,
        );
      }
    } catch (e) {
      const code = e instanceof Error ? e.message : "unavailable";
      releaseMark = !submitted && code !== "stale" && code !== "expired-grant";
      if (alive.current && sendGeneration.current === generation) {
        setError(code);
        if (!attemptKey && !submitted && code === "stale")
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
    !!pinned ||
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
    (!state?.design || !!designSource) &&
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
    resetReview,
    capturePlanSend,
    togglePlan,
    approving,
    attempted,
    rememberApproval,
    setApprovalInFlight,
    approvalInFlight,
    decisionBusy,
    revalidating,
    setRevalidating,
    validation,
    setValidation,
    proposal,
    readableProposal,
    planApprovable,
    binding,
    reviewed: reviewed && !state?.design,
    inlineProposal,
    submission,
    approveDesign: () => approve(designSource, latestDesignSource),
    planOpen,
    planPanelId,
    approvalAction,
    canApproveNow,
    canValidatePlan: canValidatePlan && (!state?.design || !!designSource),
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
