/** Synchronous admission (`beginSend`), pipeline orchestration,
 * model-wait resume, design auto-send, and live reply steering/interrupts. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useRef,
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
} from "../../../client/conversation-send";
import type { useConversation } from "../../../client/use-conversation";
import type {
  ModelAvailability,
  useModelCatalog,
} from "../../../client/use-model-catalog";
import { cadenceInput } from "../../../client/use-workbench";
import { cadenceExit } from "../../../client/workflow-entry";
import { pushPromptHistory } from "../../../composer/prompt-history";
import { useT } from "../../../i18n/locale";
import type { useSendAnchor } from "../use-send-anchor";
import type { SendOperation } from "./send-lifecycle";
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
import type { DraftEntry } from "./use-chat-draft";
import {
  type useChatSendState,
  useSendReconciliation,
} from "./use-chat-send-state";
import type { DesignRequest } from "./use-chat-workflow";
import { useDesignAutoSend } from "./use-design-auto-send";
import { useLiveTurnInput } from "./use-live-turn-input";
import { useModelWait } from "./use-model-wait";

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
  setEntry(edit: (prior: DraftEntry) => DraftEntry): void;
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

  useSendReconciliation({
    pending,
    lifecycle,
    apply,
    conversation,
    mode: cadenceKnown ? state : undefined,
    matchedPending,
    displayedUnresolved,
    ownsEcho,
    confirm,
  });

  const tooLong = useCallback(
    (text: string) => {
      if (text.length <= MAX_USER_INPUT_TEXT_CHARS) return false;
      const actual = messageCharacters(text);
      if (actual <= MAX_USER_INPUT_TEXT_CHARS) return false;
      refuse(
        t("Message too long ({actual} / {max} characters).", {
          actual,
          max: MAX_USER_INPUT_TEXT_CHARS,
        }),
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
      refuse(t("Cadence state unavailable"));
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

  const { designFailed, designStatus, retryDesign } = useDesignAutoSend({
    designRequest,
    state,
    canSend,
    now,
    lifecycle,
    awaitingModel,
    apply,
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
    retryDesign,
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
