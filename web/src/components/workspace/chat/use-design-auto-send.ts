/** Only a local final-answer receipt can start a Design Send. A refusal
 * keeps that receipt available for an explicit retry, never an effect replay. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  designMessage,
  reviseDesign,
} from "../../../../../src/service/contracts/design.ts";
import {
  type CadenceConversation,
  DESIGN_MESSAGE_BYTES,
} from "../../../../../src/service/contracts/workbench.ts";
import { describeError, useT } from "../../../i18n/locale";
import type { Lifecycle, SendEvent } from "./send-lifecycle";
import type { DesignRequest } from "./use-chat-workflow";

interface DesignAttempt {
  request: DesignRequest;
  command: string | null;
}

export function useDesignAutoSend({
  designRequest,
  state,
  canSend,
  now,
  lifecycle,
  awaitingModel,
  apply,
  refuse,
  submitDesignMessage,
}: {
  designRequest?: DesignRequest;
  state?: CadenceConversation;
  canSend: boolean;
  now: RefObject<Lifecycle>;
  lifecycle: Lifecycle;
  awaitingModel: boolean;
  apply(event: SendEvent): boolean;
  refuse(text: string): void;
  /** Synchronously admits the design message send; returns commandId or null. */
  submitDesignMessage: RefObject<(text: string) => string | null>;
}) {
  const { t } = useT();
  const latest = useRef<DesignAttempt>(undefined);
  const [attempt, setAttempt] = useState<DesignAttempt>();
  const [refusal, rememberRefusal] = useState<string>();
  const requestHere =
    !!designRequest &&
    state?.enabled === true &&
    state.revision === designRequest.revision &&
    state.design?.id === designRequest.draft.id &&
    state.design.revision === designRequest.draft.revision &&
    !state.design.submitted;

  const submit = useCallback(
    (request: DesignRequest, retry?: DesignAttempt) => {
      if (retry && latest.current !== retry) return;
      const next: DesignAttempt = { request, command: null };
      // Consume even a blocked automatic attempt. Eligibility returning later
      // must not submit it. Retire a retry button synchronously on admission.
      latest.current = next;
      if (requestHere && canSend && !now.current.active && request.current()) {
        const { draft } = request;
        try {
          const message = designMessage(
            reviseDesign(draft, draft.answers, true),
            DESIGN_MESSAGE_BYTES,
          );
          next.command = submitDesignMessage.current(message);
        } catch (err) {
          refuse(
            describeError(t, err instanceof Error ? err.message : "invalid"),
          );
        }
      }
      if (retry?.command) {
        if (next.command) apply({ type: "echo-retired", id: retry.command });
        else next.command = retry.command;
      }
      setAttempt(next);
    },
    [requestHere, canSend, now, submitDesignMessage, apply, refuse, t],
  );

  useEffect(() => {
    if (designRequest && latest.current?.request !== designRequest)
      submit(designRequest);
  }, [designRequest, submit]);

  const command = attempt?.command;
  const refused =
    !!command &&
    lifecycle.undelivered.some(
      (row) => row.commandId === command && row.undelivered === "failed",
    );
  // Put back may retire the refusal row; neither that nor a later unrelated
  // receipt can turn an uncertain command into a retryable one.
  useEffect(() => {
    if (refused && command) rememberRefusal(command);
  }, [refused, command]);

  const designFailed =
    requestHere &&
    attempt?.request === designRequest &&
    (!command || refused || refusal === command);
  const retryDesign =
    designFailed && canSend && !lifecycle.active && designRequest.current()
      ? () => submit(designRequest, attempt)
      : undefined;
  const designStatus = !requestHere
    ? undefined
    : designFailed
      ? t("Choices saved, but not sent.")
      : lifecycle.active?.phase === "unknown" &&
          lifecycle.active.commandId === command
        ? lifecycle.active.error
        : awaitingModel && lifecycle.active?.commandId === command
          ? t("Choose a model to send.")
          : designRequest.draft.next === "discuss"
            ? t("Sending your choices…")
            : t("Starting implementation…");

  return { designFailed, designStatus, retryDesign };
}
