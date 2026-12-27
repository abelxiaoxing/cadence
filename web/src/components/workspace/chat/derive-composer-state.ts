/** Pure composer control-state and status/hint derivation extracted from
 * ChatWorkspace so disable-reason priority can be tested directly. */
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import type { ModelAvailability } from "../../../client/use-model-catalog";
import type { Translator } from "../../../i18n/locale";
import { formatShortcutHint } from "../../ui/keyboard";

export interface WaitingAndImageLock {
  waitingReason?: string;
  imageLockReason?: string;
}

export function deriveWaitingAndImageLock({
  t,
  running,
  attaching,
  sendInFlight,
  preparing,
  unconfirmedCommandId,
  awaitingModel,
  busy,
  pending,
  draftHidden,
}: {
  t: Translator["t"];
  running: boolean;
  attaching: boolean;
  sendInFlight: boolean;
  preparing: boolean;
  unconfirmedCommandId: string;
  awaitingModel: boolean;
  busy: boolean;
  pending: string;
  draftHidden: boolean;
}): WaitingAndImageLock {
  const waitingReason = sendInFlight
    ? t(preparing ? "Preparing execution for this Send…" : "Sending…")
    : unconfirmedCommandId
      ? t("Send unconfirmed.")
      : awaitingModel
        ? t("Choose a model to send.")
        : busy
          ? t("Working…")
          : undefined;

  const imageLockReason = running
    ? t("Wait for reply to finish.")
    : attaching
      ? t("Reading the message's images…")
      : (waitingReason ??
        (draftHidden
          ? t("Restore undelivered message first.")
          : pending
            ? t("Unavailable; refresh.")
            : undefined));

  return { waitingReason, imageLockReason };
}

export interface DerivedComposerState extends WaitingAndImageLock {
  composerStatus?: string;
  cadenceDisabledReason?: string;
  cadenceDisabled: boolean;
  displayModeFacts: { active: boolean; armed: boolean; known: boolean };
  pendingModelPlaceholder: ModelSelector | null;
  modelLocked: boolean;
  modelLockReason?: string;
  composerHint: string;
  canSendButton: boolean;
}

export function deriveComposerState({
  t,
  available,
  actionsReady,
  running,
  liveRun,
  cadence,
  cadenceKnown,
  nextCadence,
  phraseExit,
  effectivePendingMode,
  canSend,
  canPrepareOnly,
  canExit,
  sendInFlight,
  preparing,
  unconfirmedCommandId,
  awaitingModel,
  busy,
  pending,
  routineSend,
  matchedPending,
  draftHidden,
  shownDraft,
  shownImagesCount,
  attaching,
  waitingInitialRead,
  readingShown,
  freshEntry,
  contextError,
  modelError,
  modelLoading,
  availability,
  fallbackModel,
  canInput,
  inputBlock,
  liveInputStatus,
  precomputed,
}: {
  t: Translator["t"];
  available: boolean;
  actionsReady: boolean;
  running: boolean;
  liveRun?: { commandId: string; epoch: string };
  cadence: boolean;
  cadenceKnown: boolean;
  nextCadence: boolean;
  phraseExit: boolean;
  effectivePendingMode: "enter" | "exit" | null;
  canSend: boolean;
  canPrepareOnly: boolean;
  canExit: boolean;
  sendInFlight: boolean;
  preparing: boolean;
  unconfirmedCommandId: string;
  awaitingModel: boolean;
  busy: boolean;
  pending: string;
  routineSend: boolean;
  matchedPending: boolean;
  draftHidden: boolean;
  shownDraft: string;
  shownImagesCount: number;
  attaching: boolean;
  waitingInitialRead: boolean;
  readingShown: boolean;
  freshEntry: boolean;
  contextError?: string;
  modelError?: string;
  modelLoading: boolean;
  availability: ModelAvailability;
  fallbackModel: ModelSelector | null;
  canInput: boolean;
  inputBlock?: string | null;
  liveInputStatus?: string;
  precomputed?: WaitingAndImageLock;
}): DerivedComposerState {
  const modeFacts = {
    active: cadence,
    armed: nextCadence,
    known: cadenceKnown,
  };
  const { waitingReason, imageLockReason } =
    precomputed ??
    deriveWaitingAndImageLock({
      t,
      running,
      attaching,
      sendInFlight,
      preparing,
      unconfirmedCommandId,
      awaitingModel,
      busy,
      pending,
      draftHidden,
    });

  const graceMode = waitingInitialRead && !readingShown && !cadenceKnown;
  const displayModeFacts =
    (freshEntry || graceMode) && !cadenceKnown
      ? { ...modeFacts, known: true }
      : modeFacts;

  const hasDraft = shownDraft.trim() !== "" || shownImagesCount > 0;
  const routine = routineSend || busy;
  const composerStatus =
    routine || matchedPending
      ? undefined
      : running
        ? liveInputStatus
        : canPrepareOnly || canSend
          ? undefined
          : (waitingReason ??
            (waitingInitialRead || !hasDraft
              ? undefined
              : t("Conversation unavailable.")));

  const cadenceDisabledReason = !displayModeFacts.known
    ? t("Cadence state unavailable")
    : graceMode && !freshEntry
      ? undefined
      : running && !(cadenceKnown && effectivePendingMode !== null)
        ? t("Wait for reply to finish.")
        : waitingReason;

  const cadenceDisabled =
    !displayModeFacts.known ||
    (graceMode && !freshEntry) ||
    (!!running && !(cadenceKnown && effectivePendingMode !== null)) ||
    busy ||
    !!pending ||
    awaitingModel;

  const pendingModelPlaceholder =
    available &&
    !contextError &&
    !modelError &&
    !readingShown &&
    (waitingInitialRead || modelLoading)
      ? fallbackModel
      : null;

  const modelLocked =
    !!running ||
    busy ||
    !!pending ||
    (availability.status === "ready" && !actionsReady);
  const modelLockReason = running
    ? undefined
    : (waitingReason ?? t("Unavailable; refresh."));

  const composerHint =
    liveRun && canInput && !inputBlock && shownDraft.trim()
      ? t("{steerKeys} to steer · {queueKeys} to queue", {
          steerKeys: formatShortcutHint("Mod+Enter"),
          queueKeys: formatShortcutHint("Alt+Enter"),
        })
      : "";

  const canSendButton =
    ((phraseExit ? canExit : canSend) || canPrepareOnly) &&
    !attaching &&
    (!!shownDraft.trim() || shownImagesCount > 0);

  return {
    waitingReason,
    imageLockReason,
    composerStatus,
    cadenceDisabledReason,
    cadenceDisabled,
    displayModeFacts,
    pendingModelPlaceholder,
    modelLocked,
    modelLockReason,
    composerHint,
    canSendButton,
  };
}
