import { afterEach, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import { captureSend } from "../../web/src/client/conversation-send";
import { deriveComposerState } from "../../web/src/components/workspace/chat/derive-composer-state";
import {
  advance,
  type Lifecycle,
} from "../../web/src/components/workspace/chat/send-lifecycle";
import {
  runPrepareOnlyPipeline,
  runSendPipeline,
  type SendPipelineContext,
} from "../../web/src/components/workspace/chat/send-pipeline";
import { translate } from "../../web/src/i18n/locale";
import { transport } from "./fixtures";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("send-pipeline transitions to model-wait when catalog has no selected model and cleans up prepare-only", async () => {
  const client = new ServiceClient({
    ...transport(),
    models: async () => ({
      kind: "ok",
      value: {
        status: "complete",
        withheld: 0,
        version: {
          epoch: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          catalogId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          configRev: 1,
          accessGeneration: 1,
        },
        selected: null,
        remembered: null,
        entries: [],
      },
    }),
  });
  let state: Lifecycle = {
    active: null,
    echo: null,
    undelivered: [],
    reads: new Map(),
  };
  const now = { current: state };
  const apply = (event: Parameters<typeof advance>[1]) => {
    const next = advance(now.current, event);
    if (next === now.current) return false;
    now.current = next;
    state = next;
    return true;
  };
  const intent = captureSend({
    id: "chat-1",
    head: null,
    text: "hello",
    images: [],
    revision: 0,
    installModel: false,
    intent: "ordinary",
  });
  apply({
    type: "begin",
    operation: {
      commandId: intent.command.commandId,
      text: "hello",
      source: "send",
      phase: "preparing",
      view: null,
      follow: true,
      rememberPrompt: true,
      consumesModel: true,
      resolving: false,
    },
  });
  const openModels = vi.fn();
  const signalModelOpen = vi.fn();
  const waitingSend: { current: typeof intent | null } = { current: null };
  const ctx: SendPipelineContext = {
    client,
    draftKey: "draft:1",
    t: (k, v) => translate("en", k, v),
    alive: { current: true },
    now,
    sendGeneration: { current: 1 },
    generation: 1,
    departureSignal: new AbortController().signal,
    latestAvailability: {
      current: {
        status: "ready",
        epoch: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        attachmentVersion: 1,
      },
    },
    waitingSend,
    waitingViewer: { current: undefined },
    sentImages: { current: [] },
    sentDraft: { current: "" },
    apply,
    confirm: () => true,
    refuse: vi.fn(),
    setError: vi.fn(),
    setPreparing: vi.fn(),
    setModelReads: vi.fn(),
    openModels,
    signalModelOpen,
    clearModelWait: vi.fn(),
    refreshAfterSend: vi.fn(),
    refreshPrepareOnly: vi.fn(),
  };

  await runSendPipeline(ctx, intent, "hello", false);
  expect(now.current.active?.phase).toBe("model");
  expect(waitingSend.current?.command.commandId).toBe(intent.command.commandId);
  expect(openModels).toHaveBeenCalledWith(true);
  expect(signalModelOpen).toHaveBeenCalledTimes(1);

  // Prepare-only cancels its preparing slot cleanly on failure.
  const prepareClient = new ServiceClient({
    ...transport(),
    models: async () => ({ kind: "error", error: publicError("unavailable") }),
  });
  now.current = {
    active: {
      commandId: "prep-1",
      source: "prepare",
      view: null,
      follow: false,
      phase: "preparing",
      consumesModel: false,
      rememberPrompt: false,
      resolving: false,
    },
    echo: null,
    undelivered: [],
    reads: new Map(),
  };
  await runPrepareOnlyPipeline(
    {
      ...ctx,
      client: prepareClient,
      prepareForSend: async () => {
        throw new Error("unavailable");
      },
    },
    "prep-1",
  );
  expect(now.current.active).toBeNull();
  expect(ctx.refuse).toHaveBeenCalled();
});

it("deriveComposerState prioritizes waitingReason and preserves disable semantics", () => {
  const state = deriveComposerState({
    t: (k, v) => translate("en", k, v),
    available: true,
    actionsReady: true,
    running: false,
    cadence: false,
    cadenceKnown: true,
    nextCadence: false,
    phraseExit: false,
    effectivePendingMode: null,
    canSend: true,
    canPrepareOnly: false,
    canExit: true,
    sendInFlight: true,
    preparing: true,
    unconfirmedCommandId: "",
    awaitingModel: false,
    busy: true,
    pending: "",
    routineSend: true,
    matchedPending: false,
    draftHidden: false,
    shownDraft: "hi",
    shownImagesCount: 0,
    attaching: false,
    waitingInitialRead: false,
    readingShown: false,
    freshEntry: false,
    modelLoading: false,
    availability: { status: "ready", epoch: "e1", attachmentVersion: 1 },
    fallbackModel: null,
    canInput: false,
  });
  expect(state.waitingReason).toBe("Preparing execution for this Send…");
  expect(state.composerStatus).toBeUndefined();
  expect(state.cadenceDisabled).toBe(true);
  expect(state.modelLocked).toBe(true);
});
