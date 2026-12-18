/** Model-picker wait, continuation resume, and timeout guard for a Send that
 * paused to let the user choose a model. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
} from "react";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import {
  chooseWaitingModel,
  modelWaitDisposition,
  type PendingSend,
} from "../../../client/conversation-send";
import type {
  ModelAvailability,
  useModelCatalog,
} from "../../../client/use-model-catalog";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import type { Lifecycle, SendEvent } from "./send-lifecycle";
import type { ViewerTicket } from "./types";

export function useModelWait({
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
  modelReread,
  setDraftModel,
  resumeSend,
}: {
  alive: RefObject<boolean>;
  renderedBranch: AbortSignal;
  viewer?: ViewerTicket;
  now: RefObject<Lifecycle>;
  apply(event: SendEvent): boolean;
  toastKey: string;
  clearError(): void;
  refuse(text: string): void;
  awaitingModel: boolean;
  waitingId?: string;
  resume: boolean;
  setResume: Dispatch<SetStateAction<boolean>>;
  waitingSend: RefObject<PendingSend | null>;
  availability: ModelAvailability;
  latestAvailability: RefObject<ModelAvailability>;
  canResume: boolean;
  running: boolean;
  modelReread: ReturnType<typeof useModelCatalog>["reread"];
  setDraftModel: Dispatch<SetStateAction<ModelSelector | null>>;
  /** Synchronously begins resuming a waiting send; returns commandId or null. */
  resumeSend: RefObject<(waiting: PendingSend) => string | null>;
}) {
  const { t } = useT();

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
      const resumed = resumeSend.current(waiting);
      // A stale viewer/allocation can refuse the continuation before capture.
      // It must not leave a phantom model wait or authorize a later Send.
      if (!resumed && waitingSend.current === waiting) clearModelWait();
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
    resumeSend,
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

  return { clearModelWait, openModels, chosenModel };
}
