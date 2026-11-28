/** Send submission, model-wait resume, live reply steering/withdrawal, and interrupt actions. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  ConversationContext,
  ConversationLocation,
} from "../../../../../src/service/contracts/models.ts";
import {
  type CadenceConversation,
  type ChatPending,
  type ChatSummary,
  CONVERSATION_SEND_BYTES,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import { sendHead } from "../../../client/conversation-anchor";
import {
  type InputMode,
  inputCommand,
  inputOutcome,
  inputRefusal,
  wholePendingText,
  withdrawCommand,
} from "../../../client/conversation-inputs";
import {
  assertSendModel,
  captureSend,
  chooseWaitingModel,
  dispatchSend,
  installSendModel,
  modelDraftConsumed,
  modelWaitDisposition,
  type PendingSend,
  type PreparationStage,
  preparationEffect,
  restoreModelPlan,
  selector,
  sendCommand,
  sendFailureMessage,
  unsentMessage,
  waitForPreparation,
  waitingModelSend,
  withSendModel,
} from "../../../client/conversation-send";
import { uploadImages } from "../../../client/images";
import type { useConversation } from "../../../client/use-conversation";
import type {
  ModelAvailability,
  useModelCatalog,
} from "../../../client/use-model-catalog";
import { cadenceInput } from "../../../client/use-workbench";
import { cadenceApproval, cadenceExit } from "../../../client/workflow-entry";
import { pushPromptHistory } from "../../../composer/prompt-history";
import { describeError, useT } from "../../../i18n/locale";
import { dismissToasts, notify } from "../../../layout/toasts";
import type { useSendAnchor } from "../use-send-anchor";
import {
  type ChatActsRef,
  type PrepareChat,
  stored,
  type ViewerTicket,
} from "./types";
import type { DraftEntry, DraftOrigins } from "./use-chat-draft";

function liveInputOutcome(
  reply: Awaited<ReturnType<ServiceClient["workbenchCommand"]>>,
) {
  // ServiceClient correlates commandId; only the input receipt settles this action.
  return reply.kind === "ok" && reply.value.kind !== "accepted"
    ? { kind: "unknown" as const, code: "unavailable" }
    : inputOutcome(reply);
}

export function useChatSendState(id: string, draftKey: string) {
  const [busy, setBusy] = useState(false);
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

  const [pending, setPending] = useState(() => stored(`${draftKey}:pending`));
  // A matched message receipt can arrive before the reader's next head. The
  // layout uses that fact immediately; a preparation/exit/approval is not one.
  const [received, setReceived] = useState("");
  const [modelCommand, setModelCommand] = useState(() =>
    stored(`${draftKey}:model-command`),
  );
  const [modelOpenSignal, setModelOpenSignal] = useState(0);
  const [modelCloseSignal, setModelCloseSignal] = useState(0);
  // A Send found no model: it continues once one is explicitly chosen.
  const [awaitingModel, setAwaitingModel] = useState(false);
  const [resume, setResume] = useState(false);
  const waitingSend = useRef<PendingSend | null>(null);
  const waitingViewer = useRef<ViewerTicket>(undefined);
  const sending = useRef(false);
  const sendGeneration = useRef(0);
  const departure = useRef(new AbortController());
  const renderedBranch = departure.current.signal;
  const [preparing, setPreparing] = useState(false);

  useEffect(() => {
    try {
      if (pending) sessionStorage.setItem(`${draftKey}:pending`, pending);
      else sessionStorage.removeItem(`${draftKey}:pending`);
    } catch {
      /* no automatic replay */
    }
  }, [draftKey, pending]);

  useEffect(() => {
    try {
      if (pending && modelCommand === pending)
        sessionStorage.setItem(`${draftKey}:model-command`, modelCommand);
      else sessionStorage.removeItem(`${draftKey}:model-command`);
    } catch {
      /* Unknown receipt kind conservatively keeps a local choice. */
    }
  }, [draftKey, pending, modelCommand]);

  return {
    draftKey,
    busy,
    setBusy,
    error,
    setError,
    toastKey,
    clearError,
    refuse,
    pending,
    setPending,
    received,
    setReceived,
    modelCommand,
    setModelCommand,
    modelOpenSignal,
    setModelOpenSignal,
    modelCloseSignal,
    setModelCloseSignal,
    awaitingModel,
    setAwaitingModel,
    resume,
    setResume,
    waitingSend,
    waitingViewer,
    sending,
    sendGeneration,
    departure,
    renderedBranch,
    preparing,
    setPreparing,
  };
}

export function useChatSend({
  client,
  id,
  workspaceId,
  actionsReady,
  canInterrupt,
  viewer,
  prepareForSend,
  alive,
  acts,
  sendState,
  draft,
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
  phraseCurrent,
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
  attempted,
  rememberApproval,
  setReview,
  approve,
  waitingReason,
  onChanged,
}: {
  client: ServiceClient;
  id: string;
  workspaceId: string;
  actionsReady: boolean;
  canInterrupt: boolean;
  viewer?: ViewerTicket;
  prepareForSend?: PrepareChat;
  alive: RefObject<boolean>;
  acts: ChatActsRef;
  sendState: ReturnType<typeof useChatSendState>;
  draft: string;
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
  phraseCurrent(): boolean;
  refusePhrase(exitingOrdinary?: boolean): void;
  discussionSource?: symbol;
  appendDiscussion(text: string): void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  conversation: ReturnType<typeof useConversation>;
  summary?: ChatSummary;
  running: boolean;
  liveRun?: { commandId: string; epoch: string };
  lastTurn?: ReturnType<typeof useConversation>["turns"][number]["header"];
  replyClock: number | "idle" | "unavailable";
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
  attempted: RefObject<string>;
  rememberApproval(commandId: string): void;
  setReview: Dispatch<
    SetStateAction<{ binding: string; open: boolean } | null>
  >;
  approve(): Promise<void>;
  waitingReason?: string;
  onChanged(): void;
}) {
  const { t } = useT();
  const {
    draftKey,
    busy,
    setBusy,
    setError,
    toastKey,
    clearError,
    refuse,
    pending,
    setPending,
    setReceived,
    modelCommand,
    setModelCommand,
    setModelOpenSignal,
    awaitingModel,
    setAwaitingModel,
    resume,
    setResume,
    waitingSend,
    waitingViewer,
    sending,
    sendGeneration,
    departure,
    renderedBranch,
    setPreparing,
  } = sendState;
  const { turns } = conversation;

  const clearModelWait = useCallback(() => {
    waitingSend.current = null;
    setAwaitingModel(false);
    setResume(false);
  }, [waitingSend, setAwaitingModel, setResume]);

  const modelReread = modelRead.reread;
  const openModels = useCallback(
    (open: boolean, reason?: "chosen") => {
      if (open) modelReread(true, { background: true });
      else if (!open && reason !== "chosen") clearModelWait();
    },
    [modelReread, clearModelWait],
  );

  const chosenModel = useCallback(
    (choice: ModelSelector, installed: boolean) => {
      setDraftModel(installed ? null : choice);
      const waiting = waitingSend.current;
      if (!awaitingModel || !waiting) return;
      if (
        modelWaitDisposition(waiting, latestAvailability.current) === "cancel"
      ) {
        clearModelWait();
        refuse(
          t(
            "The connection changed. Your model choice and draft are kept; send again when ready.",
          ),
        );
        return;
      }
      waitingSend.current = chooseWaitingModel(waiting, choice, installed);
      setAwaitingModel(false);
      clearError();
      setResume(true);
    },
    [
      setDraftModel,
      waitingSend,
      awaitingModel,
      latestAvailability,
      clearModelWait,
      refuse,
      t,
      setAwaitingModel,
      clearError,
      setResume,
    ],
  );

  // Reconcile pending Send/approval receipts as soon as observation confirms them.
  useEffect(() => {
    if (attempted.current && state?.runs.includes(attempted.current)) {
      rememberApproval("");
      setPendingMode(null);
      setError("");
    }
    if (
      pending &&
      (summary?.live?.commandId === pending ||
        conversation.attempt?.commandId === pending ||
        turns.some((turn) => turn.header.id === pending) ||
        conversation.commands.includes(pending))
    ) {
      setPending("");
      setPendingMode(null);
      setError("");
      if (modelDraftConsumed(pending, modelCommand)) {
        setReceived(pending);
        setReview(null);
        setDraftModel(null);
      }
      setModelCommand("");
      removeImages(sentImages.current);
      setDraft((value) => (value === sentDraft.current ? "" : value));
      // Only a message carries the model marker; leaving Cadence does not.
      if (modelDraftConsumed(pending, modelCommand))
        pushPromptHistory(workspaceId, sentDraft.current);
      // The composer stayed locked since that Send, so an anchor still set is
      // the one it used: the reply's branch is followed as the latest.
      acts.current.followAnchor();
    }
  }, [
    summary,
    turns,
    pending,
    modelCommand,
    state,
    conversation,
    removeImages,
    workspaceId,
    rememberApproval,
    setDraft,
    attempted,
    setPendingMode,
    setError,
    setPending,
    setReceived,
    setReview,
    setDraftModel,
    setModelCommand,
    sentImages,
    sentDraft,
    acts,
  ]);

  const send = async (
    override?: string,
    retained?: PendingSend,
    submitDesign = false,
  ) => {
    const message = retained?.text ?? override ?? draft;
    const images = retained?.images ?? (override ? [] : imageFiles);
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
    const phrase =
      !images.length && !retained && !override && cadenceApproval(message);
    if (phrase && !phraseCurrent()) {
      refusePhrase(exitingOrdinary);
      return;
    }
    if (
      (!(exiting ? canExit : canSend) && !canPrepareOnly) ||
      running ||
      // A rewritten message waits for its own images.
      (attaching && !retained) ||
      (!message.trim() && !images.length)
    )
      return;
    if (
      retained &&
      (!canSend ||
        modelWaitDisposition(retained, latestAvailability.current) !== "ready")
    )
      return;
    if (exiting && images.length) {
      refuse(t("Remove images before exiting Cadence."));
      return;
    }
    if (phrase && cadence && !exitingOrdinary) {
      await approve();
      return;
    }
    if (!canPrepareOnly && (cadence || entering) && !cadenceKnown) {
      refuse(
        t(
          "Cadence state unavailable. Observe the conversation before sending.",
        ),
      );
      return;
    }
    if (
      sending.current ||
      !alive.current ||
      renderedBranch.aborted ||
      viewer?.allocation?.aborted
    )
      return;
    if ((!prepareForSend || retained) && viewer && !viewer.current()) return;
    if (retained && waitingViewer.current?.allocation !== viewer?.allocation)
      return;
    sending.current = true;
    setBusy(true);
    clearError();
    const generation = sendGeneration.current;
    const current = () =>
      alive.current && sendGeneration.current === generation;
    let authority = viewer;
    const admissible = () => current() && (!authority || authority.current());
    const check = (epoch?: string) => {
      if (!admissible() || (epoch && authority && authority.epoch !== epoch))
        throw new Error("stale");
    };
    let dispatched = false;
    let preparation: PreparationStage = "not-dispatched";
    // Only `effect: none` proves the owner took nothing.
    const sendRefused = (code: string, effect?: string) => {
      const text = t(sendFailureMessage(effect), { code });
      if (effect === "none") refuse(text);
      else setError(text);
    };
    const sendDraftKey = draftKey;
    const pendingCommand = (commandId: string) => {
      try {
        if (commandId)
          sessionStorage.setItem(`${sendDraftKey}:pending`, commandId);
        else {
          sessionStorage.removeItem(`${sendDraftKey}:pending`);
          sessionStorage.removeItem(`${sendDraftKey}:model-command`);
        }
      } catch {
        /* no automatic replay */
      }
      if (current()) {
        setPending(commandId);
        setModelCommand(commandId && !exiting ? commandId : "");
      }
    };
    const prepare = async (location?: ConversationLocation) => {
      if (!prepareForSend) return;
      setPreparing(true);
      await waitForPreparation(
        async (...args) => {
          authority = (await prepareForSend(...args)) || undefined;
          if (viewer && !authority) throw new Error("stale");
        },
        departure.current.signal,
        location,
        (stage) => {
          preparation = stage;
        },
      );
      if (current()) {
        setPreparing(false);
        setModelReads((n) => n + 1);
      }
    };
    try {
      if (canPrepareOnly) {
        await prepare(context ? { id, cwd: context.cwd } : undefined);
        if (!current()) return;
        conversation.refresh();
        contextRefresh();
        workflowRefresh();
        onChanged();
        setError(
          t(
            "Execution was prepared, but the conversation was unreadable before Send. Review its restored context and send again; this message was not sent.",
          ),
        );
        return;
      }
      let intent =
        retained ??
        captureSend({
          id,
          // The anchor when one is set, else the end of the branch shown.
          // Leaving Cadence is no message: it never starts a branch.
          head: exiting
            ? conversation.leaf
            : sendHead(anchor, conversation.leaf),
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
      if (retained) {
        if (
          modelWaitDisposition(retained, latestAvailability.current) !== "ready"
        )
          throw new Error("stale");
      } else await prepare(intent.location);
      if (!current()) return;
      check();
      if (intent.command.kind === "cadence-exit") {
        const command = sendCommand(intent);
        sentDraft.current = message;
        dispatched = true;
        const reply = await dispatchSend(client, command, pendingCommand);
        if (!current()) return;
        if (reply.kind === "error") {
          sendRefused(reply.error.code, reply.error.effect);
        } else {
          setPending("");
          setPendingMode(null);
          setDraft((value) => (value === message ? "" : value));
        }
        workflowRefresh();
        conversation.refresh();
        onChanged();
        return;
      }
      const chooseFirst = (epoch?: string) => {
        const observedAvail = latestAvailability.current;
        const prepared =
          epoch ??
          (observedAvail.status === "ready" ? observedAvail.epoch : undefined);
        if (
          prepared &&
          modelWaitDisposition(
            waitingModelSend(intent, prepared),
            observedAvail,
          ) !== "cancel"
        ) {
          waitingViewer.current = authority;
          waitingSend.current = waitingModelSend(intent, prepared);
          setAwaitingModel(true);
        } else {
          clearModelWait();
          refuse(
            t(
              "The connection changed. Your model choice and draft are kept; send again when ready.",
            ),
          );
        }
        openModels(true);
        setModelOpenSignal((n) => n + 1);
      };
      let catalog = await client.models(undefined, intent.location);
      if (!current()) return;
      check(catalog.kind === "ok" ? catalog.value.version.epoch : undefined);
      if (
        intent.preparedEpoch &&
        catalog.kind === "ok" &&
        catalog.value.version.epoch !== intent.preparedEpoch
      )
        throw new Error("stale");
      const offered =
        catalog.kind === "ok"
          ? (catalog.value.selected ?? catalog.value.remembered)
          : null;
      if (!intent.model && offered) intent = withSendModel(intent, offered);
      if (intent.installModel && catalog.kind === "ok") {
        catalog = {
          kind: "ok",
          value: await installSendModel(
            client,
            intent,
            catalog.value,
            admissible,
          ),
        };
        if (!current()) return;
        setModelReads((n) => n + 1);
      }
      // Restore only this Send's exact displayed choice, never a newer global
      // default or another conversation's selection.
      const restoreChoice =
        intent.model ??
        (catalog.kind === "ok" ? catalog.value.remembered : null);
      if (catalog.kind === "ok" && !catalog.value.selected && restoreChoice) {
        check(catalog.value.version.epoch);
        // The saved choice may have been narrowed or removed since it was
        // stored: align a stale level to the model's nearest selectable one,
        // or fall back to the picker instead of surfacing a raw error code.
        const plan = restoreModelPlan(catalog.value, restoreChoice);
        if (plan.kind === "picker") {
          setError(
            t(
              "Your saved model is no longer available. Choose a model to send this message.",
            ),
          );
          chooseFirst(catalog.value.version.epoch);
          return;
        }
        const restored = await client.workbenchCommand({
          kind: "restore-model",
          commandId: crypto.randomUUID(),
          epoch: catalog.value.version.epoch,
          ...(intent.location
            ? {
                location: intent.location,
                expected: catalog.value.version,
                choice: plan.choice,
              }
            : {}),
        });
        if (!current()) return;
        if (restored.kind === "error") {
          setError(
            t(
              "The saved model could not be restored ({code}). Choose a model to continue.",
              { code: restored.error.code },
            ),
          );
          chooseFirst(catalog.value.version.epoch);
          return;
        }
        catalog = await client.models(undefined, intent.location);
        if (!current()) return;
        setModelReads((n) => n + 1);
      }
      if (catalog.kind !== "ok" || !catalog.value.selected) {
        chooseFirst(
          catalog.kind === "ok" ? catalog.value.version.epoch : undefined,
        );
        return;
      }
      check(catalog.value.version.epoch);
      assertSendModel(intent, catalog.value.selected);
      let command = sendCommand(intent, catalog.value.version);
      if (intent.images.length) {
        const selected = catalog.value.selected;
        if (
          !catalog.value.entries.some(
            (m) =>
              m.provider === selected?.provider &&
              m.model === selected?.model &&
              m.images,
          )
        ) {
          refuse(
            t(
              "The selected model does not support images. Choose a vision model or remove the images.",
            ),
          );
          return;
        }
        if (command.kind === "cadence-exit") throw new Error("invalid");
        command = await uploadImages(
          client,
          command,
          intent.images,
          admissible,
        );
        if (!current()) return;
      }
      check(catalog.value.version.epoch);
      sentImages.current = intent.images;
      sentDraft.current = message;

      dispatched = true;
      const reply = await dispatchSend(client, command, pendingCommand);
      if (!current()) return;
      if (reply.kind === "error") {
        sendRefused(reply.error.code, reply.error.effect);
        // Even a lost reply can have accepted work. Observe this exact turn ID.
      } else {
        setReceived(command.commandId);
        removeImages(sentImages.current);
        setDraftModel(null);
        setDraft((value) => (value === sentDraft.current ? "" : value));
        setPending("");
        if (
          command.kind === "cadence-send" ||
          (command.kind === "send" && command.exitRevision !== undefined)
        ) {
          setPendingMode(null);
        }
        if (!override) pushPromptHistory(workspaceId, message);
        // The new reply ends the branch: follow it as the session's latest.
        // An anchor is used up, and the draft set aside for it comes back.
        acts.current.chooseBranch(null);
      }
      workflowRefresh();
      conversation.refresh();
      onChanged();
    } catch (err) {
      if (current()) {
        const code = err instanceof Error ? err.message : "unavailable";
        const effect = preparationEffect(err);
        const text = t(
          dispatched
            ? sendFailureMessage()
            : unsentMessage(preparation, effect),
          { code },
        );
        // A pre-dispatch failure or reliable no-effect refusal changed nothing.
        if (
          !dispatched &&
          (preparation === "not-dispatched" || effect === "none")
        )
          refuse(text);
        else setError(text);
      }
    } finally {
      if (sendGeneration.current === generation) sending.current = false;
      if (current()) {
        setBusy(false);
        setPreparing(false);
      }
    }
  };
  const sendLatest = useRef(send);
  sendLatest.current = send;

  // Preview and installed choices share the same original continuation. Stop
  // or an epoch change retires it; a model click never starts another owner.
  useEffect(() => {
    const waiting = waitingSend.current;
    if (!waiting || (!resume && !awaitingModel)) return;
    const disposition = modelWaitDisposition(waiting, availability);
    if (disposition === "cancel") {
      waitingSend.current = null;
      setAwaitingModel(false);
      setResume(false);
      notify(
        "error",
        t(
          "The connection changed. Your model choice and draft are kept; send again when ready.",
        ),
        toastKey,
      );
    } else if (resume && disposition === "ready" && canSend && !running) {
      setResume(false);
      waitingSend.current = null;
      void sendLatest.current(undefined, waiting);
    }
  }, [
    resume,
    awaitingModel,
    canSend,
    running,
    availability,
    t,
    toastKey,
    waitingSend,
    setAwaitingModel,
    setResume,
  ]);

  // Never a late surprise: if sending stays impossible, the message waits.
  useEffect(() => {
    if (!resume) return;
    const timer = setTimeout(() => {
      setResume(false);
      waitingSend.current = null;
    }, 10000);
    return () => clearTimeout(timer);
  }, [resume, setResume, waitingSend]);

  // ---- Messages into the reply that is running ----
  const flow =
    typeof replyClock === "number" &&
    summary?.status === "running" &&
    turns.at(-1)?.ordinal === conversation.count - 1 &&
    lastTurn?.status === "running" &&
    (lastTurn.activity?.kind === "tool" ||
      lastTurn.activity?.kind === "thinking");

  // The whole text of messages this tab sent, which the head read may clip.
  const sentInputs = useRef(new Map<string, string>());
  const inputBlock = inputRefusal({
    images: imageFiles.length,
    modeChange: cadence !== nextCadence,
    anchored: !!anchor,
    waiting: conversation.pending.length,
  });
  const turn = useRef(liveRun);
  turn.current = liveRun;
  const pendingInputs = useRef(conversation.pending);
  pendingInputs.current = conversation.pending;

  const turnCurrent = () =>
    !!liveRun &&
    alive.current &&
    !renderedBranch.aborted &&
    canInterrupt &&
    (!viewer || viewer.attached(liveRun.epoch)) &&
    turn.current?.commandId === liveRun.commandId &&
    turn.current?.epoch === liveRun.epoch;
  const inputCurrent = () =>
    turnCurrent() && actionsReady && (!viewer || viewer.current());
  const inputBusy = useRef(false);
  const canInput =
    inputCurrent() && !busy && !pending && !attaching && !inputBusy.current;

  const sendInput = async (mode: InputMode) => {
    if (
      !liveRun ||
      !canInput ||
      inputBusy.current ||
      !inputCurrent() ||
      inputBlock ||
      !draft.trim()
    )
      return;
    if (cadenceApproval(draft) && !phraseCurrent()) {
      refusePhrase();
      return;
    }
    const text = draft;
    if (new TextEncoder().encode(text).length > CONVERSATION_SEND_BYTES) {
      refuse(
        t(
          "The running reply did not take the message ({reason}). Your text stays here.",
          { reason: describeError(t, "oversize") },
        ),
      );
      return;
    }
    const generation = sendGeneration.current;
    clearError();
    inputBusy.current = true;
    setBusy(true);
    try {
      const command = inputCommand(id, liveRun, mode, text);
      const reply = await client.workbenchCommand(command);
      const outcome = liveInputOutcome(reply);
      if (!alive.current || sendGeneration.current !== generation) return;
      if (outcome.kind === "accepted") {
        if (!renderedBranch.aborted) setReceived(command.commandId);
        sentInputs.current.set(command.commandId, text);
        pushPromptHistory(workspaceId, text);
        setDraft("");
      } else if (outcome.kind === "refused")
        refuse(
          t(
            "The running reply did not take the message ({reason}). Your text stays here.",
            { reason: describeError(t, outcome.code) },
          ),
        );
      // Unknown: the text stays, and the next read shows whether it waits.
      else setError(outcome.code);
      conversation.refresh();
    } catch {
      if (alive.current && sendGeneration.current === generation) {
        setError("unavailable");
        conversation.refresh();
      }
    } finally {
      inputBusy.current = false;
      if (alive.current && sendGeneration.current === generation)
        setBusy(false);
    }
  };

  const withdrawInput = async (waiting: ChatPending, recall: boolean) => {
    if (
      !liveRun ||
      busy ||
      inputBusy.current ||
      !inputCurrent() ||
      !pendingInputs.current.some(
        (item) => item.commandId === waiting.commandId,
      )
    )
      return;
    const generation = sendGeneration.current;
    inputBusy.current = true;
    setBusy(true);
    const whole =
      sentInputs.current.get(waiting.commandId) ??
      (wholePendingText(waiting.text) ? waiting.text : undefined);
    try {
      const reply = await client.workbenchCommand(
        withdrawCommand(id, liveRun, waiting.commandId),
      );
      const outcome = liveInputOutcome(reply);
      if (!alive.current || sendGeneration.current !== generation) return;
      if (outcome.kind === "accepted") {
        sentInputs.current.delete(waiting.commandId);
        // The source belongs to the live reply we withdrew from, not the one
        // on screen when its receipt arrives. Never overwrite a newer draft.
        if (recall && whole !== undefined && !renderedBranch.aborted)
          setEntry((prior) =>
            prior.text === ""
              ? { text: whole, source: discussionSource }
              : prior,
          );
      } else if (outcome.kind === "refused")
        refuse(
          outcome.code === "conflict"
            ? t(
                "That message has already been handed to the model and can no longer be withdrawn.",
              )
            : t("The message was not withdrawn ({reason}).", {
                reason: describeError(t, outcome.code),
              }),
        );
      else setError(outcome.code);
      conversation.refresh();
    } catch {
      if (alive.current && sendGeneration.current === generation) {
        setError("unavailable");
        conversation.refresh();
      }
    } finally {
      inputBusy.current = false;
      if (alive.current && sendGeneration.current === generation)
        setBusy(false);
    }
  };

  const restoreUndelivered = useCallback(
    (text: string) => {
      appendDiscussion(text);
      textarea.current?.focus();
    },
    [appendDiscussion, textarea],
  );

  const interrupt = async () => {
    const live = summary?.live;
    if (!live || busy || inputBusy.current || !turnCurrent()) return;
    const generation = sendGeneration.current;
    inputBusy.current = true;
    setBusy(true);
    try {
      const result = await client.workbenchCommand({
        kind: "interrupt",
        commandId: crypto.randomUUID(),
        conversationId: id,
        turnId: live.commandId,
        epoch: live.epoch,
      });
      if (!alive.current || sendGeneration.current !== generation) return;
      if (result.kind === "error") setError(result.error.code);
      conversation.refresh();
    } catch {
      if (alive.current && sendGeneration.current === generation) {
        setError("unavailable");
        conversation.refresh();
      }
    } finally {
      inputBusy.current = false;
      if (alive.current && sendGeneration.current === generation)
        setBusy(false);
    }
  };

  const liveInputStatus =
    !running || !draft.trim()
      ? undefined
      : inputBlock
        ? t(
            inputBlock === "images"
              ? "A message into a running reply carries no images. Remove them, or send after the reply ends."
              : inputBlock === "mode"
                ? "Cadence mode is not changed by a message into a running reply. Send this after the reply ends."
                : inputBlock === "full"
                  ? "Eight messages already wait for this reply. Withdraw one, or wait."
                  : "A message into a running reply continues that reply, not another entry.",
          )
        : !canInput
          ? t("Cannot steer or queue: {reason}", {
              reason:
                waitingReason ??
                (attaching
                  ? t("Reading the message's images…")
                  : t("Current action context unavailable; observe again.")),
            })
          : undefined;

  const recallable = useCallback(
    (waiting: ChatPending) =>
      sentInputs.current.has(waiting.commandId) ||
      wholePendingText(waiting.text),
    [],
  );

  return {
    send,
    sendInput,
    withdrawInput,
    restoreUndelivered,
    interrupt,
    openModels,
    chosenModel,
    flow,
    inputBlock,
    turnCurrent,
    inputCurrent,
    canInput,
    liveInputStatus,
    recallable,
  };
}
