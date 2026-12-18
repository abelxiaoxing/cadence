/** Send state, synchronous admission (`beginSend`), pipeline orchestration,
 * model-wait resume, design auto-send, and live reply steering/interrupts. */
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
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import {
  MAX_USER_INPUT_TEXT_CHARS,
  messageCharacters,
} from "../../../../../src/worker-public.ts";
import { sendHead } from "../../../client/conversation-anchor";
import {
  captureSend,
  modelWaitDisposition,
  type PendingSend,
  selector,
  sendFailureMessage,
} from "../../../client/conversation-send";
import type { useConversation } from "../../../client/use-conversation";
import type {
  ModelAvailability,
  useModelCatalog,
} from "../../../client/use-model-catalog";
import { cadenceInput } from "../../../client/use-workbench";
import { cadenceApproval, cadenceExit } from "../../../client/workflow-entry";
import { pushPromptHistory } from "../../../composer/prompt-history";
import { useT } from "../../../i18n/locale";
import { dismissToasts, notify } from "../../../layout/toasts";
import type { useSendAnchor } from "../use-send-anchor";
import {
  advance,
  dispatched,
  observeDetachedRefusal,
  persistSend,
  readbacks,
  recoverSend,
  type SendEcho,
  type SendEvent,
  type SendOperation,
  viewOwns,
} from "./send-lifecycle";
import {
  runPrepareOnlyPipeline,
  runSendPipeline,
  type SendPipelineContext,
} from "./send-pipeline";
import type {
  ChatActsRef,
  PrepareChat,
  ReplyClock,
  ViewerTicket,
} from "./types";
import type { DraftEntry, DraftOrigins } from "./use-chat-draft";
import type { DesignRequest } from "./use-chat-workflow";
import { useDesignAutoSend } from "./use-design-auto-send";
import { useLiveTurnInput } from "./use-live-turn-input";
import { useModelWait } from "./use-model-wait";

/** A receipt and a displayed row are distinct. Recheck each on its own
 * observation inputs, not on draft edits while the Send is in flight. */
export function useSendObservation(
  view: ReturnType<typeof useConversation>,
  pending: string,
  echo: SendEcho | null,
) {
  const { turns, summary, attempt, commands, undelivered } = view;
  const ownsEcho = useMemo(
    () => !!echo && viewOwns(echo.commandId, { turns, attempt, undelivered }),
    [echo, turns, attempt, undelivered],
  );
  const matchedPending = useMemo(
    () =>
      !!pending &&
      (summary?.live?.commandId === pending ||
        attempt?.commandId === pending ||
        turns.some((turn) => turn.header.id === pending) ||
        commands.includes(pending)),
    [pending, summary, attempt, turns, commands],
  );
  return { ownsEcho, matchedPending };
}

export function useChatSendState(id: string, draftKey: string) {
  const { t } = useT();
  const [otherBusy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A definite local refusal (nothing reached the owner) is a toast this
  // conversation withdraws on its next attempt; an unknown outcome or an
  // owner-side effect stays in the transcript as `error`, which no toast clears.
  const toastKey = `conversation:${id}`;
  const clearError = useCallback(() => {
    setError("");
    dismissToasts(toastKey);
  }, [toastKey]);
  const refuse = useCallback(
    (text: string) => notify("error", text, toastKey),
    [toastKey],
  );
  useEffect(() => () => dismissToasts(toastKey), [toastKey]);

  const [lifecycle, setLifecycle] = useState(() => recoverSend(draftKey));
  const now = useRef(lifecycle);
  // Advance synchronously: two callbacks can run before React renders again.
  const apply = useCallback(
    (event: SendEvent) => {
      const prior = now.current;
      const next = advance(prior, event);
      if (next === prior) return false;
      if (prior.active !== next.active)
        persistSend(draftKey, prior.active, next.active);
      now.current = next;
      setLifecycle(next);
      return true;
    },
    [draftKey],
  );
  useEffect(
    () =>
      observeDetachedRefusal(draftKey, (commandId, code) => {
        if (
          now.current.active
            ? apply({ type: "none", id: commandId })
            : now.current.receipt?.id !== commandId
        )
          refuse(t(sendFailureMessage("none"), { code }));
      }),
    [draftKey, apply, refuse, t],
  );
  const op = lifecycle.active;
  const busy =
    otherBusy || op?.phase === "preparing" || op?.phase === "dispatched";
  const pending = op && dispatched(op) ? op.commandId : "";
  const [modelOpenSignal, setModelOpenSignal] = useState(0);
  const [modelCloseSignal, setModelCloseSignal] = useState(0);
  // A Send found no model: it continues once one is explicitly chosen.
  const awaitingModel = op?.phase === "model";
  const [resume, setResume] = useState(false);
  const waitingSend = useRef<PendingSend | null>(null);
  const waitingViewer = useRef<ViewerTicket>(undefined);
  const sendGeneration = useRef(0);
  const departure = useRef(new AbortController());
  const renderedBranch = departure.current.signal;
  const [preparing, setPreparing] = useState(false);

  // Strict synchronous retirement order: bump generation before aborting so any
  // synchronous abort listener already sees the invalidated generation. Never
  // dispatches `navigate` here (followSend calls retire without navigating).
  const retire = useCallback(() => {
    ++sendGeneration.current;
    departure.current.abort();
    departure.current = new AbortController();
    waitingSend.current = null;
    setResume(false);
    setModelCloseSignal((n) => n + 1);
    setBusy(false);
    setPreparing(false);
  }, []);

  return {
    busy,
    setBusy,
    error: op?.error ?? error,
    setError,
    toastKey,
    clearError,
    refuse,
    draftKey,
    pending,
    lifecycle,
    now,
    apply,
    received: lifecycle.receipt?.id ?? "",
    modelOpenSignal,
    setModelOpenSignal,
    modelCloseSignal,
    setModelCloseSignal,
    awaitingModel,
    resume,
    setResume,
    waitingSend,
    waitingViewer,
    sendGeneration,
    departure,
    renderedBranch,
    preparing,
    setPreparing,
    retire,
  };
}

export function useChatSend({
  client,
  id,
  workspaceId,
  actionsReady,
  displayedUnresolved,
  matchedPending,
  ownsEcho,
  canResume,
  canInterrupt,
  viewer,
  prepareForSend,
  alive,
  acts,
  sendState,
  designRequest,
  draft,
  draftEntry,
  setDraft,
  setEntry,
  imageFiles,
  removeImages,
  sentImages,
  sentDraft,
  anchor,
  attaching,
  draftModel,
  setDraftModel,
  effectivePendingMode,
  setPendingMode,
  belongsToDiscussion,
  refusePhrase,
  discussionSource,
  appendDiscussion,
  textarea,
  conversation,
  summary,
  running,
  liveRun,
  lastTurn,
  replyClock,
  context,
  contextRefresh,
  workflowRefresh,
  state,
  cadence,
  cadenceKnown,
  nextCadence,
  canSend,
  canPrepareOnly,
  canExit,
  availability,
  latestAvailability,
  modelRead,
  setModelReads,
  closePlan,
  planSent,
  waitingReason,
  onChanged,
}: {
  client: ServiceClient;
  id: string;
  workspaceId: string;
  actionsReady: boolean;
  displayedUnresolved: string;
  canResume: boolean;
  matchedPending: boolean;
  ownsEcho: boolean;
  canInterrupt: boolean;
  viewer?: ViewerTicket;
  prepareForSend?: PrepareChat;
  alive: RefObject<boolean>;
  acts: ChatActsRef;
  sendState: ReturnType<typeof useChatSendState>;
  designRequest?: DesignRequest;
  draft: string;
  draftEntry: DraftEntry;
  setDraft(update: string | ((text: string) => string)): void;
  setEntry(
    edit: (prior: DraftEntry, origins: DraftOrigins) => DraftEntry,
  ): void;
  imageFiles: readonly File[];
  removeImages(files: readonly File[]): void;
  sentImages: RefObject<readonly File[]>;
  sentDraft: RefObject<string>;
  anchor: ReturnType<typeof useSendAnchor>["anchor"];
  attaching: boolean;
  draftModel: ModelSelector | null;
  setDraftModel: Dispatch<SetStateAction<ModelSelector | null>>;
  effectivePendingMode: "enter" | "exit" | null;
  setPendingMode: Dispatch<SetStateAction<"enter" | "exit" | null>>;
  belongsToDiscussion(): boolean;
  refusePhrase(exitingOrdinary?: boolean): void;
  discussionSource?: symbol;
  appendDiscussion(text: string): void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  conversation: ReturnType<typeof useConversation>;
  summary?: ChatSummary;
  running: boolean;
  liveRun?: { commandId: string; epoch: string };
  lastTurn?: ReturnType<typeof useConversation>["turns"][number]["header"];
  replyClock: ReplyClock;
  context?: ConversationContext;
  contextRefresh(): void;
  workflowRefresh(): void;
  state?: CadenceConversation;
  cadence: boolean;
  cadenceKnown: boolean;
  nextCadence: boolean;
  canSend: boolean;
  canPrepareOnly: boolean;
  canExit: boolean;
  availability: ModelAvailability;
  latestAvailability: RefObject<ModelAvailability>;
  modelRead: ReturnType<typeof useModelCatalog>;
  setModelReads: Dispatch<SetStateAction<number>>;
  closePlan(): void;
  planSent(
    commandId: string,
    epoch: string,
    allocation: AbortSignal | undefined,
    design: boolean,
  ): (accepted: boolean) => void;
  waitingReason?: string;
  onChanged(): void;
}) {
  const { t } = useT();
  const {
    busy,
    setBusy,
    setError,
    toastKey,
    clearError,
    refuse,
    pending,
    lifecycle,
    now,
    apply,
    setModelOpenSignal,
    awaitingModel,
    resume,
    setResume,
    waitingSend,
    waitingViewer,
    sendGeneration,
    departure,
    renderedBranch,
    setPreparing,
  } = sendState;
  const { turns } = conversation;

  // A successful prepare can replace the owner/reader before dispatch. Reread
  // the mounted conversation, not the retired reader captured by the click.
  const refreshAfterSend = useRef(() => {});
  useLayoutEffect(() => {
    refreshAfterSend.current = () => {
      workflowRefresh();
      conversation.refresh();
      onChanged();
    };
  }, [workflowRefresh, conversation.refresh, onChanged]);

  const confirm = useCallback(
    (commandId: string) => {
      const op = now.current.active;
      if (!alive.current || !op || !apply({ type: "matched", id: commandId }))
        return false;
      setPendingMode(null);
      setError("");
      const text = sentDraft.current;
      if (op.consumesModel) {
        setDraftModel(null);
        if (op.entry && op.rememberPrompt && (!op.anchorTurn || op.follow))
          pushPromptHistory(workspaceId, text);
      }
      if (op.entry && (!op.anchorTurn || op.source === "cadence-exit")) {
        if (op.source !== "cadence-exit") removeImages(sentImages.current);
        setEntry((entry) => (entry === op.entry ? { text: "" } : entry));
      }
      if (op.source !== "cadence-exit") acts.current.followSend(op);
      return true;
    },
    [
      now,
      alive,
      apply,
      setPendingMode,
      setError,
      setDraftModel,
      workspaceId,
      sentDraft,
      sentImages,
      removeImages,
      setEntry,
      acts,
    ],
  );

  useEffect(() => {
    if (matchedPending) confirm(pending);
    else if (displayedUnresolved)
      apply({ type: "observe", id: displayedUnresolved });
  }, [pending, matchedPending, displayedUnresolved, apply, confirm]);

  const { echo, reads } = lifecycle;
  const { summary: readSummary, attempt, error: readError } = conversation;
  const mode = cadenceKnown ? state : undefined;
  const observations = useMemo(
    () =>
      readbacks(
        reads,
        { turns, summary: readSummary, attempt, error: readError },
        mode,
      ),
    [reads, turns, readSummary, attempt, readError, mode],
  );
  useEffect(() => {
    for (const event of observations) apply(event);
    if (echo && ownsEcho) apply({ type: "echo-retired", id: echo.commandId });
  });

  const tooLong = useCallback(
    (text: string) => {
      if (text.length <= MAX_USER_INPUT_TEXT_CHARS) return false;
      const actual = messageCharacters(text);
      if (actual <= MAX_USER_INPUT_TEXT_CHARS) return false;
      refuse(
        t(
          "Message too long: {actual} characters, maximum {max}. Not sent; draft kept.",
          { actual, max: MAX_USER_INPUT_TEXT_CHARS },
        ),
      );
      return true;
    },
    [refuse, t],
  );

  const resumeSendRef = useRef<(waiting: PendingSend) => string | null>(
    () => null,
  );
  const submitDesignRef = useRef<(text: string) => string | null>(() => null);

  const waitingId = awaitingModel ? lifecycle.active?.commandId : undefined;
  const { clearModelWait, openModels, chosenModel } = useModelWait({
    alive,
    renderedBranch,
    viewer,
    now,
    apply,
    toastKey,
    clearError,
    refuse,
    awaitingModel,
    waitingId,
    resume,
    setResume,
    waitingSend,
    availability,
    latestAvailability,
    canResume,
    running,
    modelReread: modelRead.reread,
    setDraftModel,
    resumeSend: resumeSendRef,
  });

  /** Synchronous send admission: validates gates, captures or resumes the send
   * operation, clears waitingSend synchronously on resume, launches the async
   * pipeline, and synchronously returns the admitted commandId (or null). */
  const beginSend = (options?: {
    override?: string;
    retained?: PendingSend;
    submitDesign?: boolean;
  }): string | null => {
    const override = options?.override;
    const retained = options?.retained;
    const submitDesign = options?.submitDesign ?? false;
    if (
      !alive.current ||
      renderedBranch.aborted ||
      viewer?.allocation?.aborted ||
      (now.current.active &&
        now.current.active.commandId !== retained?.command.commandId)
    )
      return null;
    const fromComposer = !retained && !submitDesign && override === undefined;
    const message = retained?.text ?? override ?? (fromComposer ? draft : "");
    if (tooLong(message)) return null;
    const images = retained?.images ?? (fromComposer ? imageFiles : []);
    const slash =
      !submitDesign && cadenceInput(message, "chat").mode === "cadence";
    const exiting = retained
      ? retained.command.kind === "cadence-exit"
      : !submitDesign && cadence && cadenceExit(message);
    const exitingOrdinary = retained
      ? retained.command.kind === "send" &&
        retained.command.exitRevision !== undefined
      : !submitDesign &&
        !exiting &&
        !slash &&
        cadence &&
        effectivePendingMode === "exit";
    const entering = retained
      ? retained.command.kind === "cadence-send" &&
        retained.command.intent === "enter"
      : !submitDesign &&
        !cadence &&
        (slash || effectivePendingMode === "enter");
    const phrase = fromComposer && !images.length && cadenceApproval(message);
    if (phrase && (!belongsToDiscussion() || (cadence && !exitingOrdinary))) {
      refusePhrase(exitingOrdinary);
      return null;
    }
    const prepareOnly = !retained && !submitDesign && canPrepareOnly;
    if (
      (!(retained ? canResume : exiting ? canExit : canSend) && !prepareOnly) ||
      running ||
      (attaching && !retained) ||
      (!message.trim() && !images.length)
    )
      return null;
    if (
      retained &&
      (!canResume ||
        modelWaitDisposition(retained, latestAvailability.current) !== "ready")
    )
      return null;
    if (exiting && images.length) {
      refuse(t("Remove images before exiting Cadence."));
      return null;
    }
    if (!prepareOnly && (cadence || entering) && !cadenceKnown) {
      refuse(
        t(
          "Cadence state unavailable; refresh the conversation before sending.",
        ),
      );
      return null;
    }
    if ((!prepareForSend || retained) && viewer && !viewer.current())
      return null;
    if (retained && waitingViewer.current?.allocation !== viewer?.allocation)
      return null;

    const pipelineCtx: SendPipelineContext = {
      client,
      draftKey: sendState.draftKey,
      t,
      viewer,
      prepareForSend,
      alive,
      now,
      sendGeneration,
      generation: sendGeneration.current,
      departureSignal: departure.current.signal,
      latestAvailability,
      waitingSend,
      waitingViewer,
      sentImages,
      sentDraft,
      apply,
      confirm,
      refuse,
      setError,
      setPreparing,
      setModelReads,
      closePlan,
      planSent,
      openModels,
      signalModelOpen: () => setModelOpenSignal((n) => n + 1),
      clearModelWait,
      refreshAfterSend: () => refreshAfterSend.current(),
      refreshPrepareOnly: () => {
        conversation.refresh();
        contextRefresh();
        workflowRefresh();
        onChanged();
      },
    };

    if (prepareOnly) {
      const commandId = crypto.randomUUID();
      if (
        !apply({
          type: "begin",
          operation: {
            commandId,
            source: "prepare",
            view: conversation.pinned ? conversation.leaf : null,
            follow: false,
            phase: "preparing",
            consumesModel: false,
            rememberPrompt: false,
            resolving: false,
          },
        })
      )
        return null;
      clearError();
      void runPrepareOnlyPipeline(
        pipelineCtx,
        commandId,
        context ? { id, cwd: context.cwd } : undefined,
      );
      return commandId;
    }

    const intent =
      retained ??
      captureSend({
        id,
        head: exiting ? conversation.leaf : sendHead(anchor, conversation.leaf),
        text: message,
        images,
        revision: state?.revision ?? 0,
        location: context ? { id, cwd: context.cwd } : undefined,
        installModel: !!draftModel,
        model:
          draftModel ??
          (modelRead.catalog?.selected
            ? selector(modelRead.catalog.selected)
            : (modelRead.catalog?.remembered ??
              context?.model ??
              modelRead.preview?.remembered ??
              undefined)),
        intent: submitDesign
          ? "design"
          : exiting
            ? "exit"
            : exitingOrdinary
              ? "exit-ordinary"
              : cadence
                ? "message"
                : entering
                  ? "enter"
                  : "ordinary",
      });
    const commandId = intent.command.commandId;
    const text = intent.command.kind === "cadence-exit" ? undefined : message;
    const operation: SendOperation = {
      commandId,
      text,
      ...(fromComposer ? { entry: draftEntry } : {}),
      source:
        intent.command.kind === "send" && anchor?.kind === "edit"
          ? "edit"
          : intent.command.kind,
      phase: "preparing",
      view: conversation.pinned ? conversation.leaf : null,
      follow: !exiting,
      anchorTurn: anchor?.turnId,
      exitRevision:
        intent.command.kind === "send"
          ? intent.command.exitRevision
          : undefined,
      rememberPrompt: fromComposer,
      consumesModel: !exiting,
      resolving: false,
    };
    if (
      !apply(
        retained
          ? { type: "resume", id: commandId }
          : { type: "begin", operation },
      )
    )
      return null;
    clearError();
    if (retained) {
      // Clear synchronously before returning so model-wait resume's fallback
      // check sees the slot was consumed and does not cancel the resumed op.
      waitingSend.current = null;
      if (
        modelWaitDisposition(retained, latestAvailability.current) !== "ready"
      ) {
        apply({ type: "cancel", id: commandId });
        return null;
      }
    }
    void runSendPipeline(pipelineCtx, intent, message, !!retained);
    return commandId;
  };

  resumeSendRef.current = (waiting) => beginSend({ retained: waiting });
  submitDesignRef.current = (text) =>
    beginSend({ override: text, submitDesign: true });

  const send = (
    override?: string,
    retained?: PendingSend,
    submitDesign = false,
  ) => {
    void beginSend({ override, retained, submitDesign });
  };

  const { designFailed, designStatus } = useDesignAutoSend({
    designRequest,
    state,
    canSend,
    now,
    lifecycle,
    awaitingModel,
    refuse,
    submitDesignMessage: submitDesignRef,
  });

  const liveInput = useLiveTurnInput({
    client,
    id,
    workspaceId,
    actionsReady,
    canInterrupt,
    viewer,
    alive,
    renderedBranch,
    sendGeneration,
    busy,
    pending,
    setBusy,
    setError,
    clearError,
    refuse,
    apply,
    draft,
    setDraft,
    setEntry,
    imageFiles,
    anchor,
    attaching,
    belongsToDiscussion,
    refusePhrase,
    discussionSource,
    appendDiscussion,
    textarea,
    conversation,
    summary,
    running,
    liveRun,
    lastTurn,
    replyClock,
    cadence,
    nextCadence,
    waitingReason,
    tooLong,
  });

  return {
    send,
    beginSend,
    designFailed,
    designStatus,
    sendInput: liveInput.sendInput,
    withdrawInput: liveInput.withdrawInput,
    restoreUndelivered: liveInput.restoreUndelivered,
    interrupt: liveInput.interrupt,
    openModels,
    chosenModel,
    flow: liveInput.flow,
    inputBlock: liveInput.inputBlock,
    turnCurrent: liveInput.turnCurrent,
    inputCurrent: liveInput.inputCurrent,
    canInput: liveInput.canInput,
    liveInputStatus: liveInput.liveInputStatus,
    recallable: liveInput.recallable,
  };
}
