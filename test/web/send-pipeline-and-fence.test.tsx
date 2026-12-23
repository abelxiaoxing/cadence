import { afterEach, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import { ConversationReader } from "../../web/src/client/conversation-reader";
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

it("send-pipeline skips prepareForSend on an already-attached ready viewer, falls back on stale owner, and uses inline restore-model choice", async () => {
  const epoch = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const nextEpoch = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const chatId = "11111111-1111-4111-8111-111111111111";
  const location = { id: chatId, cwd: "/project" };
  const selector = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  const selected = {
    sourceSelectionId: "22222222-2222-4222-8222-222222222222",
    ...selector,
  };
  const beforeVersion = {
    epoch,
    catalogId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    configRev: 1,
    accessGeneration: 1,
    conversation: location,
  };
  const restoredVersion = {
    epoch,
    catalogId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    configRev: 2,
    accessGeneration: 1,
    conversation: location,
  };

  // 1) Warm attached viewer + new chat restore-model returning inline choice:
  // zero prepareForSend calls and only 1 models() read.
  const modelsRead = vi.fn(async () => ({
    kind: "ok" as const,
    value: {
      status: "complete" as const,
      withheld: 0,
      version: beforeVersion,
      selected: null,
      remembered: selector,
      entries: [
        {
          provider: selector.provider,
          model: selector.model,
          api: selector.api,
          thinking: [{ level: "off" as const, selectable: true }],
          eligibility: "candidate" as const,
        },
      ],
    },
  }));
  const commands: unknown[] = [];
  const client = new ServiceClient({
    ...transport(),
    workbenchRead: async (req) => {
      if (req.kind === "conversation-models") {
        const res = await modelsRead();
        return {
          kind: "ok",
          value: { kind: "conversation-models", catalog: res.value },
        };
      }
      return { kind: "error", error: publicError("unavailable") };
    },
    workbenchCommand: async (cmd) => {
      commands.push(cmd);
      if (cmd.kind === "restore-model")
        return {
          kind: "ok",
          value: {
            kind: "accepted",
            commandId: cmd.commandId,
            choice: { selected, version: restoredVersion },
          },
        };
      return {
        kind: "ok",
        value: { kind: "accepted", commandId: cmd.commandId },
      };
    },
  });
  const prepareForSend = vi.fn(async () => ({
    epoch: nextEpoch,
    attached: () => true,
    current: () => true,
  }));
  const makeCtx = (
    c: ServiceClient,
    viewerEpoch: string,
    intent: ReturnType<typeof captureSend>,
  ): SendPipelineContext => {
    const now = {
      current: {
        active: {
          commandId: intent.command.commandId,
          text: intent.text,
          source: "send" as const,
          phase: "preparing" as const,
          view: null,
          follow: true,
          rememberPrompt: true,
          consumesModel: true,
          resolving: false,
        },
        echo: null,
        undelivered: [],
        reads: new Map(),
      } as Lifecycle,
    };
    return {
      client: c,
      draftKey: "draft:fast",
      t: (k, v) => translate("en", k, v),
      viewer: { epoch: viewerEpoch, attached: () => true, current: () => true },
      prepareForSend,
      alive: { current: true },
      now,
      sendGeneration: { current: 1 },
      generation: 1,
      departureSignal: new AbortController().signal,
      latestAvailability: {
        current: { status: "ready", epoch: viewerEpoch, attachmentVersion: 1 },
      },
      waitingSend: { current: null },
      waitingViewer: { current: undefined },
      sentImages: { current: [] },
      sentDraft: { current: "" },
      apply: (event) => {
        const next = advance(now.current, event);
        if (next === now.current) return false;
        now.current = next;
        return true;
      },
      confirm: () => true,
      refuse: vi.fn(),
      setError: vi.fn(),
      setPreparing: vi.fn(),
      setModelReads: vi.fn(),
      openModels: vi.fn(),
      signalModelOpen: vi.fn(),
      clearModelWait: vi.fn(),
      refreshAfterSend: vi.fn(),
      refreshPrepareOnly: vi.fn(),
    };
  };

  const intent1 = captureSend({
    id: chatId,
    head: null,
    text: "hello",
    images: [],
    revision: 0,
    location,
    model: selector,
    intent: "ordinary",
  });
  await runSendPipeline(
    makeCtx(client, epoch, intent1),
    intent1,
    "hello",
    false,
  );
  expect(prepareForSend).not.toHaveBeenCalled();
  expect(modelsRead).toHaveBeenCalledTimes(1);
  expect(commands).toEqual([
    expect.objectContaining({ kind: "restore-model", choice: selector }),
    expect.objectContaining({
      kind: "send",
      text: "hello",
      model: restoredVersion,
    }),
  ]);

  // 2) Warm fast-path falls back once to prepareForSend if models() sees a
  // silently stopped/unavailable owner before dispatch.
  let modelAttempt = 0;
  const fallbackCommands: unknown[] = [];
  const fallbackClient = new ServiceClient({
    ...transport(),
    workbenchRead: async (req) => {
      if (req.kind === "conversation-models") {
        modelAttempt++;
        if (modelAttempt === 1)
          return { kind: "error", error: publicError("unavailable") };
        return {
          kind: "ok",
          value: {
            kind: "conversation-models",
            catalog: {
              status: "complete",
              withheld: 0,
              version: { ...restoredVersion, epoch: nextEpoch },
              selected,
              remembered: selector,
              entries: [
                {
                  provider: selector.provider,
                  model: selector.model,
                  api: selector.api,
                  thinking: [{ level: "off" as const, selectable: true }],
                  eligibility: "candidate" as const,
                },
              ],
            },
          },
        };
      }
      return { kind: "error", error: publicError("unavailable") };
    },
    workbenchCommand: async (cmd) => {
      fallbackCommands.push(cmd);
      return {
        kind: "ok",
        value: { kind: "accepted", commandId: cmd.commandId },
      };
    },
  });
  const intent2 = captureSend({
    id: chatId,
    head: null,
    text: "hello again",
    images: [],
    revision: 0,
    location,
    model: selector,
    intent: "ordinary",
  });
  await runSendPipeline(
    makeCtx(fallbackClient, epoch, intent2),
    intent2,
    "hello again",
    false,
  );
  expect(prepareForSend).toHaveBeenCalledTimes(1);
  expect(modelAttempt).toBe(2);
  expect(fallbackCommands).toEqual([
    expect.objectContaining({
      kind: "send",
      text: "hello again",
      model: expect.objectContaining({ epoch: nextEpoch }),
    }),
  ]);
});

it("ConversationReader.applyLive smoothly adopts commandId-to-entryId transition without extra HTTP refresh", async () => {
  const convId = "11111111-1111-4111-8111-111111111111";
  const commandId = "22222222-2222-4222-8222-222222222222";
  const epoch = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let reads = 0;
  const reader = new ConversationReader(
    {
      workbenchRead: async (req) => {
        reads++;
        if (req.kind === "conversation")
          return {
            kind: "ok",
            value: {
              kind: "conversation",
              summary: {
                id: convId,
                title: "hello",
                origin: "webui",
                status: "running",
                leaf: null,
                updatedAt: 1000,
              },
              leaf: null,
              continues: true,
              turns: 1,
              branches: 0,
              runs: [],
              attempt: null,
            },
          };
        if (req.kind === "conversation-turn")
          return {
            kind: "ok",
            value: {
              kind: "conversation-turn",
              conversationId: convId,
              leaf: null,
              ordinal: 0,
              turn: {
                id: commandId,
                status: "running",
                notice: "",
                omitted: { thinking: false, media: false, other: false },
                steps: 1,
                stable: 1,
                entry: null,
                parent: null,
                at: 1000,
              },
              start: 0,
              steps: [
                {
                  id: "user",
                  renderId: `command:${commandId}:user`,
                  role: "user",
                  text: "hello",
                  clipped: false,
                  name: "",
                  target: "",
                  error: false,
                  parts: 0,
                  state: "completed",
                },
              ],
            },
          };
        return { kind: "error", error: publicError("unavailable") };
      },
    },
    convId,
    () => {},
  );
  reader.setStreamConnected(true);
  reader.setActive(true, { epoch, attachmentVersion: 1 });
  await vi.waitFor(() => expect(reader.view().turns).toHaveLength(1));
  expect(reads).toBe(2);

  // Live WS frame arrives after Pi wrote the user entry (header.id switched
  // from commandId to Pi's short entry ID "a1b2c3d4").
  reader.applyLive({
    kind: "conversation-live",
    epoch,
    conversationId: convId,
    commandId,
    leaf: null,
    ordinal: 0,
    start: 1,
    header: {
      id: "a1b2c3d4",
      status: "running",
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      steps: 2,
      stable: 1,
      entry: null,
      parent: null,
      at: 1000,
    },
    steps: [
      {
        id: "a1",
        renderId: "capture:a1",
        role: "assistant",
        text: "Hi there!",
        clipped: false,
        name: "",
        target: "",
        error: false,
        parts: 0,
        state: "streaming",
      },
    ],
  });

  // Applied directly in memory with zero fallback HTTP reads.
  expect(reads).toBe(2);
  expect(reader.view().turns[0].header.id).toBe("a1b2c3d4");
  expect(reader.view().turns[0].steps).toHaveLength(2);
  expect(reader.view().turns[0].steps[1].text).toBe("Hi there!");
  reader.close();
});
