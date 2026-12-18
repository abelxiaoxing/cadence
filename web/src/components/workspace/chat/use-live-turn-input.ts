/** Running-reply steering, queuing, withdrawal, undelivered restoration, and
 * interrupt controls, isolated from initial Send and model-wait logic. */
import { type RefObject, useCallback, useEffect, useRef } from "react";
import type {
  ChatPending,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { separateMessage } from "../../../../../src/worker-public.ts";
import type { SendAnchor } from "../../../client/conversation-anchor";
import {
  type InputMode,
  inputCommand,
  inputOutcome,
  inputRefusal,
  wholePendingText,
  withdrawCommand,
} from "../../../client/conversation-inputs";
import { uploadMessage } from "../../../client/conversation-send";
import type { useConversation } from "../../../client/use-conversation";
import { cadenceApproval } from "../../../client/workflow-entry";
import { pushPromptHistory } from "../../../composer/prompt-history";
import { describeError, useT } from "../../../i18n/locale";
import type { SendEvent } from "./send-lifecycle";
import type { ReplyClock, ViewerTicket } from "./types";
import type { DraftEntry, DraftOrigins } from "./use-chat-draft";

function liveInputOutcome(
  reply: Awaited<ReturnType<ServiceClient["workbenchCommand"]>>,
) {
  // ServiceClient correlates commandId; only the input receipt settles this action.
  return reply.kind === "ok" && reply.value.kind !== "accepted"
    ? { kind: "unknown" as const, code: "unavailable" }
    : inputOutcome(reply);
}

export function useLiveTurnInput({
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
}: {
  client: ServiceClient;
  id: string;
  workspaceId: string;
  actionsReady: boolean;
  canInterrupt: boolean;
  viewer?: ViewerTicket;
  alive: RefObject<boolean>;
  renderedBranch: AbortSignal;
  sendGeneration: RefObject<number>;
  busy: boolean;
  pending: string;
  setBusy(value: boolean): void;
  setError(text: string): void;
  clearError(): void;
  refuse(text: string): void;
  apply(event: SendEvent): boolean;
  draft: string;
  setDraft(update: string | ((text: string) => string)): void;
  setEntry(
    edit: (prior: DraftEntry, origins: DraftOrigins) => DraftEntry,
  ): void;
  imageFiles: readonly File[];
  anchor: SendAnchor | null;
  attaching: boolean;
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
  cadence: boolean;
  nextCadence: boolean;
  waitingReason?: string;
  tooLong(text: string): boolean;
}) {
  const { t } = useT();
  const { turns } = conversation;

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
  const replyId = liveRun && JSON.stringify([liveRun.commandId, liveRun.epoch]);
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

  const uploadFailure = () =>
    refuse(t("Message upload failed. Nothing was sent; your draft is kept."));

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
    if (cadenceApproval(draft) && !belongsToDiscussion()) {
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
    flow,
    inputBlock,
    turnCurrent,
    inputCurrent,
    canInput,
    sendInput,
    withdrawInput,
    restoreUndelivered,
    interrupt,
    liveInputStatus,
    recallable,
  };
}
