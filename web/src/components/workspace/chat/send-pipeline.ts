/** Pure async send pipelines extracted from useChatSend so prepare, model
 * resolution/restore/install, uploads, and dispatch can be unit-tested without
 * React hooks or DOM fixtures. */
import type { RefObject } from "react";
import type { ConversationLocation } from "../../../../../src/service/contracts/models.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { separateMessage } from "../../../../../src/worker-public.ts";
import {
  assertSendModel,
  dispatchSend,
  installSendModel,
  modelWaitDisposition,
  type PendingSend,
  type PreparationStage,
  preparationEffect,
  restoreModelPlan,
  sendCommand,
  sendFailureMessage,
  unsentMessage,
  uploadMessage,
  waitForPreparation,
  waitingModelSend,
  withSendModel,
} from "../../../client/conversation-send";
import { uploadImages } from "../../../client/images";
import type { ModelAvailability } from "../../../client/use-model-catalog";
import type { Translator } from "../../../i18n/locale";
import {
  type Lifecycle,
  type SendEvent,
  saveDetachedRefusal,
} from "./send-lifecycle";
import type { PrepareChat, ViewerTicket } from "./types";

export interface SendPipelineContext {
  client: ServiceClient;
  draftKey: string;
  t: Translator["t"];
  viewer?: ViewerTicket;
  prepareForSend?: PrepareChat;
  alive: RefObject<boolean>;
  now: RefObject<Lifecycle>;
  sendGeneration: RefObject<number>;
  generation: number;
  departureSignal: AbortSignal;
  latestAvailability: RefObject<ModelAvailability>;
  waitingSend: RefObject<PendingSend | null>;
  waitingViewer: RefObject<ViewerTicket | undefined>;
  sentImages: RefObject<readonly File[]>;
  sentDraft: RefObject<string>;
  apply(event: SendEvent): boolean;
  confirm(commandId: string): boolean;
  refuse(text: string): void;
  setError(text: string): void;
  setPreparing(value: boolean): void;
  setModelReads(update: (n: number) => number): void;
  openModels(open: boolean, reason?: "chosen"): void;
  signalModelOpen(): void;
  clearModelWait(): void;
  refreshAfterSend(): void;
  refreshPrepareOnly(): void;
}

/** Runs preparation alone when the conversation was unreadable at click time:
 * never sends a wire command or rebases an unknown head. */
export async function runPrepareOnlyPipeline(
  ctx: SendPipelineContext,
  commandId: string,
  location?: ConversationLocation,
): Promise<void> {
  let preparation: PreparationStage = "not-dispatched";
  const current = () =>
    ctx.alive.current &&
    ctx.sendGeneration.current === ctx.generation &&
    ctx.now.current.active?.commandId === commandId;
  try {
    if (ctx.prepareForSend) {
      ctx.setPreparing(true);
      await waitForPreparation(
        async (...args) => {
          const authority = (await ctx.prepareForSend?.(...args)) || undefined;
          if (ctx.viewer && !authority) throw new Error("stale");
        },
        ctx.departureSignal,
        location,
        (stage) => {
          preparation = stage;
        },
      );
      if (current()) {
        ctx.setPreparing(false);
        ctx.setModelReads((n) => n + 1);
      }
    }
    if (!current()) return;
    ctx.refreshPrepareOnly();
    ctx.setError(
      ctx.t(
        "Execution was prepared, but the conversation was unreadable, so this message was not sent. Review it and send again.",
      ),
    );
  } catch (err) {
    const code = err instanceof Error ? err.message : "unavailable";
    if (current()) {
      const effect = preparationEffect(err);
      const text = ctx.t(unsentMessage(preparation, effect, code), { code });
      if (preparation === "not-dispatched" || effect === "none")
        ctx.refuse(text);
      else ctx.setError(text);
    }
  } finally {
    if (current() && ctx.now.current.active?.phase === "preparing") {
      ctx.apply({ type: "cancel", id: commandId });
      ctx.setPreparing(false);
    }
  }
}

/** Runs the full post-admission send pipeline for a captured or resumed intent. */
export async function runSendPipeline(
  ctx: SendPipelineContext,
  initialIntent: PendingSend,
  message: string,
  retained: boolean,
): Promise<void> {
  let intent = initialIntent;
  const commandId = intent.command.commandId;
  const current = () =>
    ctx.alive.current &&
    ctx.sendGeneration.current === ctx.generation &&
    ctx.now.current.active?.commandId === commandId;
  let authority = ctx.viewer;
  // Preparation deliberately retires the click's allocation. Once the exact
  // design revision is captured, use Send's returned authority just like any
  // other Send; never borrow an unrelated render's viewer.
  const admissible = () => current() && (!authority || authority.current());
  const check = (epoch?: string) => {
    if (!admissible() || (epoch && authority && authority.epoch !== epoch))
      throw new Error("stale");
  };
  const uploadFailure = () =>
    ctx.refuse(
      ctx.t("Message upload failed. Nothing was sent; your draft is kept."),
    );
  let preparation: PreparationStage = "not-dispatched";

  const dispatch = async (command: ReturnType<typeof sendCommand>) => {
    const id = command.commandId;
    const reply = await dispatchSend(ctx.client, command, (pendingId) => {
      // dispatchSend validates the final reply. Its pending('') is not an
      // independent settlement and must never clear a newer operation.
      if (pendingId && !ctx.apply({ type: "dispatch", id: pendingId }))
        throw new Error("stale");
    });
    if (!ctx.alive.current) {
      if (reply.kind === "error" && reply.error.effect === "none")
        saveDetachedRefusal(ctx.draftKey, id, reply.error.code);
      return;
    }
    if (ctx.now.current.active?.commandId !== id) return;
    if (reply.kind === "error") {
      const error = ctx.t(sendFailureMessage(reply.error.effect), {
        code: reply.error.code,
      });
      if (reply.error.effect === "none") {
        if (ctx.apply({ type: "none", id })) ctx.refuse(error);
      } else ctx.apply({ type: "unknown", id, error });
    } else ctx.confirm(id);
    ctx.refreshAfterSend();
  };

  try {
    const runPreparation = async () => {
      if (!ctx.prepareForSend) return;
      ctx.setPreparing(true);
      try {
        await waitForPreparation(
          async (...args) => {
            authority = (await ctx.prepareForSend?.(...args)) || undefined;
            if (ctx.viewer && !authority) throw new Error("stale");
          },
          ctx.departureSignal,
          intent.location,
          (stage) => {
            preparation = stage;
          },
        );
      } finally {
        if (current()) ctx.setPreparing(false);
      }
      if (current()) ctx.setModelReads((n) => n + 1);
    };
    // Skip redundant gateway prepare-send and workspace reconnect when the
    // viewer is already attached and ready on this exact owner epoch.
    const alreadyAttached =
      intent.command.kind !== "cadence-exit" &&
      !!authority &&
      authority.current() &&
      !!authority.epoch &&
      ctx.latestAvailability.current.status === "ready" &&
      ctx.latestAvailability.current.epoch === authority.epoch;
    let prepared = false;
    if (!retained && ctx.prepareForSend && !alreadyAttached) {
      await runPreparation();
      prepared = true;
    }
    if (!current()) return;
    check();
    if (intent.command.kind === "cadence-exit") {
      const command = sendCommand(intent);
      ctx.sentDraft.current = message;
      await dispatch(command);
      return;
    }
    const chooseFirst = (epoch?: string) => {
      const observedAvail = ctx.latestAvailability.current;
      const preparedEpoch =
        epoch ??
        (observedAvail.status === "ready" ? observedAvail.epoch : undefined);
      if (
        preparedEpoch &&
        modelWaitDisposition(
          waitingModelSend(intent, preparedEpoch),
          observedAvail,
        ) !== "cancel"
      ) {
        ctx.waitingViewer.current = authority;
        ctx.waitingSend.current = waitingModelSend(intent, preparedEpoch);
        ctx.apply({ type: "model", id: intent.command.commandId });
      } else {
        ctx.clearModelWait();
        ctx.refuse(
          ctx.t(
            "The connection changed; your model and draft are kept. Send again when ready.",
          ),
        );
      }
      ctx.openModels(true);
      ctx.signalModelOpen();
    };
    let catalog = await ctx.client.models(undefined, intent.location);
    if (!current()) return;
    check();
    // If the warm fast-path encountered a silently stopped or restarted owner
    // before any command was dispatched, fall back once to explicit preparation.
    if (
      !retained &&
      !prepared &&
      ctx.prepareForSend &&
      (catalog.kind === "error"
        ? !["unauthenticated", "forbidden"].includes(catalog.error.code)
        : !!authority?.epoch && catalog.value.version.epoch !== authority.epoch)
    ) {
      await runPreparation();
      prepared = true;
      if (!current()) return;
      check();
      catalog = await ctx.client.models(undefined, intent.location);
      if (!current()) return;
    }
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
          ctx.client,
          intent,
          catalog.value,
          admissible,
        ),
      };
      if (!current()) return;
      ctx.setModelReads((n) => n + 1);
    }
    // Restore only this Send's exact displayed choice, never a newer global
    // default or another conversation's selection.
    const restoreChoice =
      intent.model ?? (catalog.kind === "ok" ? catalog.value.remembered : null);
    if (catalog.kind === "ok" && !catalog.value.selected && restoreChoice) {
      check(catalog.value.version.epoch);
      const plan = restoreModelPlan(catalog.value, restoreChoice);
      if (plan.kind === "picker") {
        ctx.setError(
          ctx.t(
            "Your saved model is no longer available. Choose a model to send this message.",
          ),
        );
        chooseFirst(catalog.value.version.epoch);
        return;
      }
      const restored = await ctx.client.workbenchCommand({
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
        ctx.setError(
          ctx.t(
            "The saved model could not be restored ({code}). Choose a model to continue.",
            { code: restored.error.code },
          ),
        );
        chooseFirst(catalog.value.version.epoch);
        return;
      }
      if (
        restored.value.kind === "accepted" &&
        restored.value.choice?.selected
      ) {
        catalog = {
          kind: "ok",
          value: {
            ...catalog.value,
            selected: restored.value.choice.selected,
            version: restored.value.choice.version,
          },
        };
      } else {
        catalog = await ctx.client.models(undefined, intent.location);
        if (!current()) return;
      }
      ctx.setModelReads((n) => n + 1);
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
        ctx.refuse(
          ctx.t(
            "The selected model does not support images. Choose a vision model or remove the images.",
          ),
        );
        return;
      }
    }
    if (command.kind !== "cadence-exit" && separateMessage(command.text)) {
      try {
        command = await uploadMessage(ctx.client, command, admissible);
      } catch {
        if (current()) uploadFailure();
        return;
      }
      check(catalog.value.version.epoch);
    }
    if (intent.images.length) {
      if (command.kind === "cadence-exit") throw new Error("invalid");
      command = await uploadImages(
        ctx.client,
        command,
        intent.images,
        admissible,
      );
      if (!current()) return;
    }
    check(catalog.value.version.epoch);
    ctx.sentImages.current = intent.images;
    ctx.sentDraft.current = message;

    await dispatch(command);
  } catch (err) {
    const code = err instanceof Error ? err.message : "unavailable";
    if (
      ctx.alive.current &&
      ctx.now.current.active?.commandId === commandId &&
      ctx.now.current.active.phase === "dispatched"
    ) {
      ctx.apply({
        type: "unknown",
        id: commandId,
        error: ctx.t(sendFailureMessage(), { code }),
      });
    } else if (current()) {
      const effect = preparationEffect(err);
      const text = ctx.t(unsentMessage(preparation, effect, code), { code });
      // A pre-dispatch failure or reliable no-effect refusal changed nothing.
      if (preparation === "not-dispatched" || effect === "none")
        ctx.refuse(text);
      else ctx.setError(text);
    }
  } finally {
    if (current() && ctx.now.current.active?.phase === "preparing") {
      ctx.apply({ type: "cancel", id: commandId });
      ctx.setPreparing(false);
    }
  }
}
