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
} from "react";
import type { DesignAnswer } from "../../../../../src/service/contracts/design.ts";
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import {
  CURRENT_WORKFLOW_PLAN_VERSION,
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
import { useT } from "../../../i18n/locale";
import { dockGroups } from "../../../navigation/workflow-assignments";
import type { ConversationAgents } from "../AgentDock";
import { placeDesign, useDesignModal } from "../DesignCard";
import {
  nextRunWindow,
  placeWorkflows,
  RUN_WINDOW,
  workflowLive,
} from "../WorkflowPanel";
import {
  type CadenceSend,
  initialDisplay,
  planDestination,
  planDisplay,
  planKey,
  planOrigin,
  type SendPresentation,
  sameInterval,
} from "./plan-disclosure";
import { type PrepareChat, stored, type ViewerTicket } from "./types";
import type { DraftEntry, DraftOrigins } from "./use-chat-draft";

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
  const [invalidatedPlan, setInvalidatedPlan] = useState("");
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
    state?.proposal?.plan.version === CURRENT_WORKFLOW_PLAN_VERSION &&
    state.enabled &&
    state.id === id &&
    !!summary &&
    summary.id === id &&
    !historicalBranch &&
    !running &&
    summary.status !== "unknown";
  const proposal = state?.id === id && state.enabled ? state.proposal : null;

  // A disclosure is local to this exact proposal and discussion. No version
  // list, history scan, or approval grant is created by opening the panel.
  const binding = proposal
    ? JSON.stringify([
        id,
        proposal.id,
        proposal.digest,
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
  const planOpen = !!choice?.open && (choice.published ? published : reviewed);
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
  const approvalAction: "approve" | "validate" | "restore" | "readonly" =
    state?.proposal?.plan.version === CURRENT_WORKFLOW_PLAN_VERSION
      ? planAction(
          state.proposal,
          actionsReady,
          modelRead.catalog?.version,
          modelPending || invalidatedPlan === state.proposal.id,
        )
      : "readonly";

  const validationPending =
    !!validation && !!state && state.revision < validation.after.revision;
  const canValidatePlan =
    !!state?.proposal &&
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
      ? t(
          "Preparing execution and validating the plan; no implementation is approved.",
        )
      : validationPending
        ? t("Reading the validated plan…")
        : modelPending
          ? t("Validate the plan with this model before approving it.")
          : summary?.status === "unknown"
            ? t(
                "The latest turn's outcome is unknown. Approval waits until it is observed.",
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
                    ? t("Observing plan approval…")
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

  const firstAt = turns.find((turn) => turn.header.at > 0)?.header.at;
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
      setInvalidatedPlan("");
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
            "Plan validation did not finish ({code}). No implementation was approved; observe the plan before trying again.",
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
    if (approvalAction === "readonly") return;
    if (approvalAction !== "approve") {
      await validatePlan();
      return;
    }
    if (
      decisionBusy.current ||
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
    const targetProposal = state.proposal;
    const observedState = state;
    const generation = sendGeneration.current;
    decisionBusy.current = true;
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
          latestState.current?.revision === observedState.revision &&
          latestState.current?.enabled === true,
        submitting: rememberApproval,
      });
      if (!alive.current || sendGeneration.current !== generation) return;
      if (reply.kind === "error") {
        // A lost reply may still have started the run; the observation shows it.
        setError(reply.error.code);
        if (reply.error.effect === "none") {
          rememberApproval("");
          if (reply.error.code === "stale")
            setInvalidatedPlan(targetProposal.id);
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
      if (alive.current && sendGeneration.current === generation) {
        setError(e instanceof Error ? e.message : "unavailable");
        if (!attempted.current && e instanceof Error && e.message === "stale")
          setInvalidatedPlan(targetProposal.id);
      }
    } finally {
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

  const editDesign = async (answers: DesignAnswer[]) => {
    if (!state?.design || decisionBusy.current || renderedBranch.aborted)
      return;
    if (
      !actionsReady ||
      (viewer && !viewer.current()) ||
      latestState.current?.revision !== state.revision
    ) {
      workflowRefresh();
      return;
    }
    clearError();
    const generation = sendGeneration.current;
    decisionBusy.current = true;
    setBusy(true);
    try {
      const response = await client.workbenchCommand({
        kind: "cadence-design-edit",
        commandId: crypto.randomUUID(),
        conversationId: id,
        revision: state.revision,
        designId: state.design.id,
        answers,
      });
      if (!alive.current || generation !== sendGeneration.current) return;
      if (response.kind !== "ok") {
        if (
          response.error.code === "stale" &&
          response.error.effect === "none"
        ) {
          setEditedState(undefined);
          refuse(t("The choices changed before this answer was saved."));
          return;
        }
        throw new Error(response.error.code);
      }
      if (
        response.value.kind !== "cadence-design-edited" ||
        response.value.state.id !== id
      )
        throw new Error("stale");
      setEditedState(response.value.state);
    } catch (e) {
      if (alive.current && generation === sendGeneration.current)
        setError(e instanceof Error ? e.message : "unavailable");
    } finally {
      if (alive.current && generation === sendGeneration.current) {
        decisionBusy.current = false;
        setBusy(false);
        workflowRefresh();
      }
    }
  };

  const activeDesign = state?.enabled ? state.design : undefined;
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
  const designModal = useDesignModal(activeDesign, !hidden, designDisabled);
  const designSlot = useMemo(
    () => placeDesign(turns, activeDesign, earlier),
    [turns, activeDesign, earlier],
  );

  const canApproveNow =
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
    planApprovable,
    binding,
    reviewed,
    planOpen,
    planPanelId,
    approvalAction,
    canApproveNow,
    canValidatePlan,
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
    designModal,
    designSlot,
    modeUnavailable,
  };
}
