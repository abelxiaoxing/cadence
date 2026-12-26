/** Per-conversation Send lifetime, synchronous transitions and reader reconciliation. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
import type { ConversationView } from "../../../client/conversation-reader";
import {
  type PendingSend,
  sendFailureMessage,
} from "../../../client/conversation-send";
import { useT } from "../../../i18n/locale";
import { dismissToasts, notify } from "../../../layout/toasts";
import {
  advance,
  dispatched,
  type Lifecycle,
  observeDetachedRefusal,
  persistSend,
  readbacks,
  recoverSend,
  type SendEcho,
  type SendEvent,
  viewOwns,
} from "./send-lifecycle";
import type { ViewerTicket } from "./types";

/** A receipt and a displayed row are distinct. Recheck each on its own
 * observation inputs, not on draft edits while the Send is in flight. */
export function useSendObservation(
  view: ConversationView,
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
        ) {
          console.warn("[cadence] detached send refused:", { commandId, code });
          refuse(t(sendFailureMessage("none")));
        }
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

export function useSendReconciliation({
  pending,
  lifecycle,
  apply,
  conversation,
  mode,
  matchedPending,
  displayedUnresolved,
  ownsEcho,
  confirm,
}: {
  pending: string;
  lifecycle: Lifecycle;
  apply(event: SendEvent): boolean;
  conversation: ConversationView;
  mode?: CadenceConversation;
  matchedPending: boolean;
  displayedUnresolved: string;
  ownsEcho: boolean;
  confirm(commandId: string): boolean;
}) {
  useEffect(() => {
    if (matchedPending) confirm(pending);
    else if (displayedUnresolved)
      apply({ type: "observe", id: displayedUnresolved });
  }, [pending, matchedPending, displayedUnresolved, apply, confirm]);

  const { echo, reads } = lifecycle;
  const {
    turns,
    summary: readSummary,
    attempt,
    error: readError,
  } = conversation;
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
}
