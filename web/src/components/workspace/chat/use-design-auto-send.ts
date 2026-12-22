/** Consumes a one-shot local DesignCard completion receipt and submits its
 * serialized design answers via synchronous beginSend, tracking refusal state. */
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  designMessage,
  reviseDesign,
} from "../../../../../src/service/contracts/design.ts";
import {
  type CadenceConversation,
  DESIGN_MESSAGE_BYTES,
} from "../../../../../src/service/contracts/workbench.ts";
import { useT } from "../../../i18n/locale";
import type { Lifecycle } from "./send-lifecycle";
import type { DesignRequest } from "./use-chat-workflow";

export function useDesignAutoSend({
  designRequest,
  state,
  canSend,
  now,
  lifecycle,
  awaitingModel,
  refuse,
  submitDesignMessage,
}: {
  designRequest?: DesignRequest;
  state?: CadenceConversation;
  canSend: boolean;
  now: RefObject<Lifecycle>;
  lifecycle: Lifecycle;
  awaitingModel: boolean;
  refuse(text: string): void;
  /** Synchronously admits the design message send; returns commandId or null. */
  submitDesignMessage: RefObject<(text: string) => string | null>;
}) {
  const { t } = useT();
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
    if (
      designRequest.current() &&
      designRequest.revision === state?.revision &&
      canSend &&
      !now.current.active
    ) {
      const { draft } = designRequest;
      try {
        const message = designMessage(
          reviseDesign(draft, draft.answers, true),
          DESIGN_MESSAGE_BYTES,
        );
        command = submitDesignMessage.current(message) ?? "";
      } catch (err) {
        refuse(
          err instanceof Error
            ? err.message
            : t("Choices were not sent. Choose an answer to try again."),
        );
      }
    }
    setDesignAttempt({ request: designRequest, command, failed: !command });
  }, [
    designRequest,
    state?.revision,
    canSend,
    now,
    refuse,
    submitDesignMessage,
    t,
  ]);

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
      ? t("Choices were not sent. Choose an answer to try again.")
      : lifecycle.active?.phase === "unknown" &&
          lifecycle.active.commandId === designCommand
        ? lifecycle.active.error
        : awaitingModel && lifecycle.active?.commandId === designCommand
          ? t("Choose a model; your message is sent right after.")
          : designRequest.draft.next === "discuss"
            ? t("Sending your choices…")
            : t("Starting implementation…");

  return { designFailed, designStatus };
}
