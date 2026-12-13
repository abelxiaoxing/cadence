/** Send submission, model-wait resume, live reply steering/withdrawal, and interrupt actions. */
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
import {
  designMessage,
  reviseDesign,
} from "../../../../../src/service/contracts/design.ts";
import type {
  ConversationContext,
  ConversationLocation,
} from "../../../../../src/service/contracts/models.ts";
import {
  type CadenceConversation,
  type ChatPending,
  type ChatSummary,
  DESIGN_MESSAGE_BYTES,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import {
  MAX_USER_INPUT_TEXT_CHARS,
  messageCharacters,
  separateMessage,
} from "../../../../../src/worker-public.ts";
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
  modelWaitDisposition,
  type PendingSend,
  type PreparationStage,
  preparationEffect,
  restoreModelPlan,
  selector,
  sendCommand,
  sendFailureMessage,
  unsentMessage,
  uploadMessage,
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
import type { CadenceSend, SendPresentation } from "./plan-disclosure";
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
  saveDetachedRefusal,
  viewOwns,
} from "./send-lifecycle";
import type { ChatActsRef, PrepareChat, ViewerTicket } from "./types";
import type { DraftEntry, DraftOrigins } from "./use-chat-draft";
import type { DesignRequest } from "./use-chat-workflow";

function liveInputOutcome(
  reply: Awaited<ReturnType<ServiceClient["workbenchCommand"]>>,
) {
  // ServiceClient correlates commandId; only the input receipt settles this action.
  return reply.kind === "ok" && reply.value.kind !== "accepted"
    ? { kind: "unknown" as const, code: "unavailable" }
    : inputOutcome(reply);
}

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
      observeDetachedRefusal(draftKey, (id, code) => {
        if (
          now.current.active
            ? apply({ type: "none", id })
            : now.current.receipt?.id !== id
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
  resetReview,
  capturePlanSend,
  approve,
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
  /** What the composer shows. A draft hidden behind its own echo or
   * undelivered row is never what a Send, a steer or a queue dispatches. */
  draft: string;
  /** The draft as one identity: unchanged only while nothing edits it. */
  draftEntry: DraftEntry;
  setDraft(update: string | ((text: string) => string)): void;
  setEntry(
    edit: (prior: DraftEntry, origins: DraftOrigins) => DraftEntry,
  ): void;
  /** The composer's shown images, for the same reason as `draft`. */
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
  resetReview(): void;
  capturePlanSend(command: CadenceSend): SendPresentation | undefined;
  approve(): Promise<void>;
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
  // A model-picker continuation keeps the original Send's display evidence,
  // just as it keeps the original text, head, revision and command identity.
  const waitingPresentation = useRef<SendPresentation>(undefined);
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

  const waitingId = awaitingModel ? lifecycle.active?.commandId : undefined;
  const clearModelWait = useCallback(() => {
    if (
      !waitingId ||
      waitingSend.current?.command.commandId !== waitingId ||
      !apply({ type: "cancel", id: waitingId })
    )
      return;
    waitingSend.current = null;
    setResume(false);
  }, [waitingId, waitingSend, apply, setResume]);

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
      if (
        !alive.current ||
        renderedBranch.aborted ||
        viewer?.allocation?.aborted ||
        now.current.active?.commandId !== waitingId
      )
        return;
      setDraftModel(installed ? null : choice);
      const waiting = waitingSend.current;
      if (!awaitingModel || !waiting) return;
      if (
        modelWaitDisposition(waiting, latestAvailability.current) === "cancel"
      ) {
        clearModelWait();
        refuse(
          t(
            "The connection changed; your model and draft are kept. Send again when ready.",
          ),
        );
        return;
      }
      waitingSend.current = chooseWaitingModel(waiting, choice, installed);
      clearError();
      setResume(true);
    },
    [
      alive,
      renderedBranch,
      viewer,
      now,
      waitingId,
      setDraftModel,
      waitingSend,
      awaitingModel,
      latestAvailability,
      clearModelWait,
      refuse,
      t,
      clearError,
      setResume,
    ],
  );

  // Settlement belongs to the dispatched ID, not to a branch generation or
  // to whichever Promise finished last. Consume the captured draft only once.
  const confirm = useCallback(
    (commandId: string) => {
      const op = now.current.active;
      if (!alive.current || !op || !apply({ type: "matched", id: commandId }))
        return false;
      setPendingMode(null);
      setError("");
      const text = sentDraft.current;
      if (op.consumesModel) {
        resetReview();
        setDraftModel(null);
        if (op.entry && op.rememberPrompt && (!op.anchorTurn || op.follow))
          pushPromptHistory(workspaceId, text);
      }
      // An anchor owns a parked draft; releasing it is the only writer of that
      // draft. Navigation may have released it already, even before a reload.
      // A design override never captured the composer. Neither can a
      // recovered operation prove which draft entry belonged to its Send.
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
      resetReview,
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
    if (attempted.current && state?.runs.includes(attempted.current)) {
      rememberApproval("");
      setPendingMode(null);
      setError("");
    }
    if (matchedPending) confirm(pending);
    else if (displayedUnresolved)
      apply({ type: "observe", id: displayedUnresolved });
  }, [
    pending,
    matchedPending,
    displayedUnresolved,
    apply,
    state,
    rememberApproval,
    attempted,
    setPendingMode,
    setError,
    confirm,
  ]);

  // Each read settles what the conversation itself shows: a followed Send's
  // turn or attempt, and the moment this tab's echo of a message yields to
  // that message's own row.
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

  const tooLong = (text: string) => {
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
  };
  const uploadFailure = () =>
    refuse(t("Message upload failed. Nothing was sent; your draft is kept."));
  const send = async (
    override?: string,
    retained?: PendingSend,
    submitDesign = false,
  ) => {
    if (
      !alive.current ||
      renderedBranch.aborted ||
      viewer?.allocation?.aborted ||
      (now.current.active &&
        now.current.active.commandId !== retained?.command.commandId)
    )
      return;
    const fromComposer = !retained && !submitDesign && override === undefined;
    const message = retained?.text ?? override ?? (fromComposer ? draft : "");
    if (tooLong(message)) return;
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
    if (phrase && !phraseCurrent()) {
      refusePhrase(exitingOrdinary);
      return;
    }
    if (
      (!(retained ? canResume : exiting ? canExit : canSend) &&
        !canPrepareOnly) ||
      running ||
      // A rewritten message waits for its own images.
      (attaching && !retained) ||
      (!message.trim() && !images.length)
    )
      return;
    if (
      retained &&
      (!canResume ||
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
          "Cadence state unavailable; refresh the conversation before sending.",
        ),
      );
      return;
    }
    if ((!prepareForSend || retained) && viewer && !viewer.current()) return;
    if (retained && waitingViewer.current?.allocation !== viewer?.allocation)
      return;
    let commandId: string | undefined;
    const generation = sendGeneration.current;
    const current = () =>
      alive.current &&
      sendGeneration.current === generation &&
      (!commandId || now.current.active?.commandId === commandId);
    let authority = viewer;
    // Preparation deliberately retires the click's allocation. Once the
    // exact design revision is captured, use Send's returned authority just
    // like any other Send; never borrow an unrelated render's viewer.
    const admissible = () => current() && (!authority || authority.current());
    const check = (epoch?: string) => {
      if (!admissible() || (epoch && authority && authority.epoch !== epoch))
        throw new Error("stale");
    };
    let preparation: PreparationStage = "not-dispatched";
    let presentation = retained ? waitingPresentation.current : undefined;
    const dispatch = async (command: ReturnType<typeof sendCommand>) => {
      const id = command.commandId;
      if (command.kind === "cadence-send")
        presentation?.dispatched(command, command.model.epoch);
      const reply = await dispatchSend(client, command, (pendingId) => {
        // dispatchSend validates the final reply. Its pending('') is not an
        // independent settlement and must never clear a newer operation.
        if (pendingId && !apply({ type: "dispatch", id: pendingId }))
          throw new Error("stale");
      });
      if (!alive.current) {
        if (reply.kind === "error" && reply.error.effect === "none")
          saveDetachedRefusal(sendState.draftKey, id, reply.error.code);
        return;
      }
      if (reply.kind === "ok") presentation?.receipt(true);
      else if (reply.error.effect === "none") presentation?.receipt(false);
      if (now.current.active?.commandId !== id) return;
      if (reply.kind === "error") {
        const error = t(sendFailureMessage(reply.error.effect), {
          code: reply.error.code,
        });
        if (reply.error.effect === "none") {
          if (apply({ type: "none", id })) refuse(error);
        } else apply({ type: "unknown", id, error });
      } else confirm(id);
      refreshAfterSend.current();
    };
    const prepare = async (location?: ConversationLocation) => {
      if (!prepareForSend) return;
      setPreparing(true);
      await waitForPreparation(
        async (...args) => {
          authority = (await prepareForSend(...args)) || undefined;
          if (viewer && !authority) throw new Error("stale");
          presentation?.prepared(authority);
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
        commandId = crypto.randomUUID(); // A preparation only, never a wire command.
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
          return;
        clearError();
        await prepare(context ? { id, cwd: context.cwd } : undefined);
        if (!current()) return;
        conversation.refresh();
        contextRefresh();
        workflowRefresh();
        onChanged();
        setError(
          t(
            "Execution was prepared, but the conversation was unreadable, so this message was not sent. Review it and send again.",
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
      commandId = intent.command.commandId;
      // The message stands in the transcript at once. Leaving Cadence is no
      // message and echoes nothing.
      const text = intent.command.kind === "cadence-exit" ? undefined : message;
      const operation: SendOperation = {
        commandId,
        text,
        // Only the composer's own draft hides behind its message. An override
        // (the design card's message) was never that draft: whatever is written
        // in the composer stays there, untouched, for the whole Send.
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
        return;
      clearError();
      if (retained) {
        waitingSend.current = null;
        if (
          modelWaitDisposition(retained, latestAvailability.current) !== "ready"
        )
          throw new Error("stale");
      } else {
        if (intent.command.kind === "cadence-send")
          presentation = capturePlanSend(intent.command);
        await prepare(intent.location);
      }
      if (!current()) return;
      check();
      if (intent.command.kind === "cadence-exit") {
        const command = sendCommand(intent);
        sentDraft.current = message;
        await dispatch(command);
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
          waitingPresentation.current = presentation;
          waitingViewer.current = authority;
          waitingSend.current = waitingModelSend(intent, prepared);
          apply({ type: "model", id: intent.command.commandId });
        } else {
          clearModelWait();
          refuse(
            t(
              "The connection changed; your model and draft are kept. Send again when ready.",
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
      }
      if (command.kind !== "cadence-exit" && separateMessage(command.text)) {
        try {
          command = await uploadMessage(client, command, admissible);
        } catch {
          if (current()) uploadFailure();
          return;
        }
        check(catalog.value.version.epoch);
      }
      if (intent.images.length) {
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

      await dispatch(command);
    } catch (err) {
      const code = err instanceof Error ? err.message : "unavailable";
      if (
        alive.current &&
        commandId &&
        now.current.active?.commandId === commandId &&
        now.current.active.phase === "dispatched"
      ) {
        apply({
          type: "unknown",
          id: commandId,
          error: t(sendFailureMessage(), { code }),
        });
      } else if (current()) {
        const effect = preparationEffect(err);
        const text = t(unsentMessage(preparation, effect), { code });
        // A pre-dispatch failure or reliable no-effect refusal changed nothing.
        if (preparation === "not-dispatched" || effect === "none") refuse(text);
        else setError(text);
      }
    } finally {
      if (current() && commandId && now.current.active?.phase === "preparing") {
        apply({ type: "cancel", id: commandId });
        setPreparing(false);
      }
    }
  };
  const sendLatest = useRef(send);
  sendLatest.current = send;

  // Consume only the local completion receipt, in the render that can bind
  // Send to its new conversation revision. Never queue it for a later view.
  const consumed = useRef<DesignRequest>(undefined);
  const [designAttempt, setDesignAttempt] = useState<{
    request: DesignRequest;
    command: string;
    failed: boolean;
  }>();
  useEffect(() => {
    if (!designRequest || consumed.current === designRequest) return;
    consumed.current = designRequest;
    let command = "";
    const operation = () => now.current.active;
    if (
      designRequest.current() &&
      designRequest.revision === state?.revision &&
      canSend &&
      !operation()
    ) {
      const { draft } = designRequest;
      void sendLatest.current(
        designMessage(
          reviseDesign(draft, draft.answers, true),
          DESIGN_MESSAGE_BYTES,
        ),
        undefined,
        true,
      );
      command = operation()?.commandId ?? "";
    }
    setDesignAttempt({ request: designRequest, command, failed: !command });
  }, [designRequest, state?.revision, canSend, now]);
  const requestHere =
    !!designRequest &&
    state?.design?.id === designRequest.draft.id &&
    state.design.revision === designRequest.draft.revision &&
    !state.design.submitted;
  const designCommand = designAttempt?.command;
  const refusedDesign = lifecycle.undelivered.some(
    (row) => row.commandId === designCommand && row.undelivered === "failed",
  );
  // Put back may retire the refusal row, but a later unrelated receipt is
  // never evidence that this request failed. Remember only positive evidence.
  useEffect(() => {
    if (refusedDesign && designAttempt && !designAttempt.failed)
      setDesignAttempt({ ...designAttempt, failed: true });
  }, [refusedDesign, designAttempt]);
  const designFailed =
    requestHere &&
    !!designAttempt &&
    designAttempt.request === designRequest &&
    (designAttempt.failed || refusedDesign);
  const designStatus = !requestHere
    ? undefined
    : designFailed
      ? t("Plan request not sent. Choose an answer to try again.")
      : lifecycle.active?.phase === "unknown" &&
          lifecycle.active.commandId === designCommand
        ? lifecycle.active.error
        : awaitingModel && lifecycle.active?.commandId === designCommand
          ? t("Choose a model; your message is sent right after.")
          : t("Requesting your plan…");

  // Preview and installed choices share the same original continuation. Stop
  // or an epoch change retires it; a model click never starts another owner.
  useEffect(() => {
    const waiting = waitingSend.current;
    if (!waiting || waiting.command.commandId !== waitingId) return;
    const disposition = modelWaitDisposition(waiting, availability);
    if (disposition === "cancel") {
      clearModelWait();
      notify(
        "error",
        t(
          "The connection changed; your model and draft are kept. Send again when ready.",
        ),
        toastKey,
      );
    } else if (resume && disposition === "ready" && canResume && !running) {
      setResume(false);
      void sendLatest.current(undefined, waiting);
      // A stale viewer/allocation can refuse the continuation before capture.
      // It must not leave a phantom model wait or authorize a later Send.
      if (waitingSend.current === waiting) clearModelWait();
    }
  }, [
    resume,
    waitingId,
    canResume,
    running,
    availability,
    t,
    toastKey,
    waitingSend,
    clearModelWait,
    setResume,
  ]);

  // Never a late surprise: if sending stays impossible, the message waits.
  useEffect(() => {
    if (!resume) return;
    const waiting = waitingSend.current;
    const timer = setTimeout(() => {
      if (waiting === waitingSend.current) clearModelWait();
    }, 10000);
    return () => clearTimeout(timer);
  }, [resume, clearModelWait, waitingSend]);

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
  // Only this reply's queued inputs can still be withdrawn into the editor.
  const replyId = liveRun?.commandId;
  useEffect(() => {
    if (replyId) sentInputs.current.clear();
  }, [replyId]);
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
    if (tooLong(text)) return;
    const generation = sendGeneration.current;
    clearError();
    inputBusy.current = true;
    setBusy(true);
    try {
      let command = inputCommand(id, liveRun, mode, text);
      if (separateMessage(text)) {
        const current = () =>
          inputCurrent() && generation === sendGeneration.current;
        try {
          command = await uploadMessage(client, command, current);
        } catch {
          if (alive.current && generation === sendGeneration.current)
            uploadFailure();
          return;
        }
        if (!current()) return;
      }
      const reply = await client.workbenchCommand(command);
      const outcome = liveInputOutcome(reply);
      if (!alive.current || sendGeneration.current !== generation) return;
      if (outcome.kind === "accepted") {
        if (!renderedBranch.aborted)
          apply({ type: "input-received", id: command.commandId });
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
      const command = withdrawCommand(id, liveRun, waiting.commandId);
      const reply = await client.workbenchCommand(command);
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
      const commandId = crypto.randomUUID();
      const result = await client.workbenchCommand({
        kind: "interrupt",
        commandId,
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
              ? "A steer carries no images; remove them or wait for the reply to end."
              : inputBlock === "mode"
                ? "A steer does not switch the mode; send this after the reply ends."
                : inputBlock === "full"
                  ? "Eight messages already wait for this reply. Withdraw one, or wait."
                  : "A steer continues this reply instead of starting a new entry.",
          )
        : !canInput
          ? t("Cannot steer or queue: {reason}", {
              reason:
                waitingReason ??
                (attaching
                  ? t("Reading the message's images…")
                  : t("Action context unavailable; refresh to read it again.")),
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
    designFailed,
    designStatus,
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
