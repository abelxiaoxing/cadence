import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
  createProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  isContextOverflow,
  retryDelayMs,
} from "@earendil-works/pi-ai";
import * as api from "@earendil-works/pi-ai/api/openai-responses";
import {
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  estimateTokens,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { BROWSER_COMMAND_ENTRY } from "../src/session-entries.ts";
import {
  bindWorkerImageBudget,
  projectSummaryImages,
} from "../src/tool-image-budget.ts";
import { CaptureEmitter, SdkCapture } from "../src/worker-capture.ts";
import { WorkerContext } from "../src/worker-context.ts";
import {
  createWorkerDispatcher,
  workerDispatcherFactory,
} from "../src/worker-dispatcher.ts";
import {
  ownerAuth,
  WORKER_POLICY,
  WorkerModelState,
} from "../src/worker-model.ts";
import { retryAfterMs, WorkerRetry } from "../src/worker-retry.ts";

const model = {
  id: "fixture",
  name: "Fixture",
  provider: "cadence-fixture",
  api: "openai-responses",
  baseUrl: "http://fixture.invalid/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32000,
  maxTokens: 1024,
};
const call = {
  type: "function_call",
  id: "fc_fixture",
  call_id: "call_fixture",
  name: "effect",
  arguments: '{"value":1}',
};
const item = {
  type: "message",
  role: "assistant",
  id: "msg_fixture",
  content: [{ type: "output_text", text: "Done", annotations: [] }],
};
function response(output, complete = true, usage) {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_fixture", status: "in_progress" },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        ...output,
        ...(output.type === "function_call"
          ? { arguments: "" }
          : { content: [] }),
      },
    },
    output.type === "function_call"
      ? {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: complete ? output.arguments : '{"value":',
        }
      : { type: "response.output_text.delta", output_index: 0, delta: "Done" },
    ...(complete
      ? [
          { type: "response.output_item.done", output_index: 0, item: output },
          {
            type: "response.completed",
            response: {
              id: "resp_fixture",
              status: "completed",
              output: [output],
              usage,
            },
          },
        ]
      : []),
  ];
  return new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
async function fixture(reply, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "worker-model-"));
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  let authRequests = 0;
  const selectedModel = options.pixels
    ? { ...model, input: ["text", "image"] }
    : model;
  runtime.registerNativeProvider(
    createProvider({
      id: model.provider,
      models: [selectedModel],
      api,
      auth: {
        apiKey: {
          name: "Fixture",
          resolve: async () => {
            authRequests++;
            return options.auth
              ? await options.auth()
              : { auth: { apiKey: "fixture-only" } };
          },
        },
      },
    }),
  );
  const manager = SessionManager.inMemory(cwd);
  const effects = [];
  const extensionLoader =
    options.extension &&
    new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noContextFiles: true,
      noThemes: true,
      noSkills: true,
      noPromptTemplates: true,
      extensionFactories: [options.extension],
    });
  await extensionLoader?.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    model: selectedModel,
    modelRuntime: runtime,
    thinkingLevel: "off",
    tools: [options.toolName ?? "effect"],
    customTools: [
      {
        name: options.toolName ?? "effect",
        label: "effect",
        description: "Fixture effect",
        parameters: Type.Object({ value: Type.Number() }),
        execute: async (_id, args) => {
          effects.push(args.value);
          await options.effect?.(args.value);
          return {
            content: [
              { type: "text", text: options.toolText ?? "effect completed" },
              ...(options.pixels ?? []),
            ],
          };
        },
      },
    ],
    settingsManager: SettingsManager.inMemory({
      ...WORKER_POLICY,
      httpIdleTimeoutMs: 0,
      // This fixture explicitly configures six retries; production inherits Pi.
      retry: {
        enabled: true,
        maxRetries: 6,
        baseDelayMs: 5000,
        maxAgentDelayMs: 120000,
        provider: { maxRetries: 0 },
      },
      ...options.settings,
    }),
    sessionManager: manager,
    resourceLoader: extensionLoader ?? {
      getExtensions: () => ({
        extensions: [],
        errors: [],
        runtime: createExtensionRuntime(),
      }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "Fixture",
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources() {},
      reload: async () => {},
    },
  });
  const frames = [],
    requests = [],
    failures = [];
  const emitter = new CaptureEmitter(
    randomUUID(),
    new Writable({
      write(chunk, _encoding, callback) {
        frames.push(JSON.parse(chunk.toString()));
        callback();
      },
    }),
    () => failures.push("capture"),
  );
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  const capture = new SdkCapture(emitter, ["fixture-only"]);
  const state = new WorkerModelState(
    (event) => emitter.emit(event),
    () => {
      failures.push("retry");
      void session.abort();
    },
    undefined,
    estimateTokens,
  );
  if (options.unattended)
    state.retry = new WorkerRetry(session.settingsManager, {
      isContextOverflow,
      retryDelayMs,
    });
  if (extensionLoader)
    await session.bindExtensions({
      mode: "print",
      onError: () => failures.push("extension"),
    });
  if (options.pixels || options.unattended)
    bindWorkerImageBudget(
      session.agent,
      options.settings?.images ?? {},
      vi.fn(),
      (projection) => {
        state.projection = projection;
      },
    );
  const unsubscribeRetry = session.subscribe((event) => state.event(event));
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = async (selected, context, options) => {
    if (!session.isCompacting) await state.beginRequest();
    const observe =
      !session.isCompacting && options.sessionId === session.sessionId
        ? state.startActivity(
            context.messages,
            selected.contextWindow,
            (messages) => {
              context = { ...context, messages };
            },
          )
        : undefined;
    expect(selected).toMatchObject({
      id: model.id,
      provider: model.provider,
      api: model.api,
    });
    const projected = session.isCompacting
      ? projectSummaryImages(context)
      : context;
    return stream(selected, projected, {
      ...options,
      maxRetries: 0,
      onPayload(...args) {
        observe?.payload();
        return options.onPayload?.(...args);
      },
      onResponse(...args) {
        observe?.response(args[0].status, args[0].headers);
        return options.onResponse?.(...args);
      },
      onProviderStreamEvent(...args) {
        observe?.();
        return options.onProviderStreamEvent?.(...args);
      },
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return reply(requests.length);
      },
    });
  };
  let user;
  const unsubscribe = session.agent.subscribe(async (event) => {
    if (
      event.type === "message_end" &&
      ["user", "assistant", "toolResult"].includes(event.message.role)
    ) {
      const entry = manager.getLeafEntry();
      expect(entry.type).toBe("message");
      expect(entry.message.role).toBe(event.message.role);
      if (entry.message.role === "user") {
        expect(user).toBeUndefined();
        user = entry.id;
      }
      manager.appendCustomEntry(BROWSER_COMMAND_ENTRY, {
        commandId: "fixture",
        userId: user,
      });
    }
    try {
      state.observe(event);
      await capture.event(event);
    } catch (error) {
      failures.push({
        event: event.type,
        role: event.message?.role,
        error: error.stack,
      });
      throw error;
    }
  });
  // Leave the capture emitter's monotonic clock intact across SDK setup.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  return {
    session,
    manager,
    authRequests: () => authRequests,
    state,
    frames,
    requests,
    effects,
    failures,
    capture,
    start(text, images) {
      if (options.unattended) {
        state.memory = new WorkerContext(
          text,
          session.settingsManager.getCompactionSettings(selectedModel)
            .reserveTokens,
        );
        state.memory.bind(session.agent);
      }
      const run = session.prompt(text, { images });
      void run.catch(() => {});
      return run;
    },
    async close() {
      await session.abort();
      unsubscribeRetry();
      await unsubscribe();
      capture.dispose();
      session.dispose();
      await emitter.drain();
    },
  };
}
afterEach(() => vi.useRealTimers());

it("real Responses EOF retries only the failed response, retaining one user and completed tool results", async () => {
  const f = await fixture((n) =>
    n === 1
      ? response(call)
      : n === 2
        ? response(
            { ...call, id: "fc_partial", call_id: "call_partial" },
            false,
          )
        : response(item),
  );
  try {
    const running = f.start("Do the fixture work");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.failures).toEqual([]);
    expect(f.effects).toEqual([1]);
    expect(f.requests).toHaveLength(2);
    expect(f.state.progress).toEqual({
      phase: "waiting",
      attempt: 1,
      maxAttempts: 6,
      delayMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(5000);
    await running;
    await f.capture.final();
    expect(f.failures).toEqual([]);
    expect(f.requests).toHaveLength(3);
    expect(f.effects).toEqual([1]);
    expect(f.frames.filter((f) => f.event.kind === "tool-start")).toHaveLength(
      1,
    );
    expect(
      f.frames
        .filter((f) => f.event.kind === "model-retry")
        .map((f) => f.event.progress?.phase ?? "finished"),
    ).toEqual(["waiting", "requesting", "finished"]);
    const ended = f.frames.filter(
      ({ event }) =>
        event.kind === "model-activity" && event.request.phase === "ended",
    );
    expect(ended.map(({ event }) => event.request.sequence)).toEqual([1, 2, 3]);
    expect(ended[2].event.request).toMatchObject({
      providerEvents: 5,
      textBytes: 4,
      toolInputBytes: 0,
    });
    const entries = f.manager.getEntries();
    expect(
      entries.filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
    expect(
      entries.filter(
        (e) => e.type === "message" && e.message.stopReason === "error",
      ),
    ).toHaveLength(1);
    expect(
      entries.some((e) => e.type === "context_edit" && e.replacement === null),
    ).toBe(true);
    const context = f.manager.buildSessionContext().messages;
    expect(context.some((m) => m.stopReason === "error")).toBe(false);
    expect(context.filter((m) => m.role === "toolResult")).toHaveLength(1);
    expect(JSON.stringify(f.requests[2])).toContain("effect completed");
    expect(JSON.stringify(f.requests[2])).not.toContain("call_partial");
  } finally {
    await f.close();
  }
});

it.each([false, true])(
  "budgets final Responses bytes after project hooks and retry without repeating the effect (blocked: %s)",
  async (blockImages) => {
    const pixel = {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };
    const seen = [];
    const f = await fixture(
      (n) =>
        n === 1
          ? response(call)
          : n === 2
            ? response(item, false)
            : response(item, true, {
                input_tokens: 120,
                input_tokens_details: {
                  cached_tokens: 70,
                  cache_write_tokens: 10,
                },
                output_tokens: 8,
                total_tokens: 128,
              }),
      {
        pixels: [pixel, pixel, pixel],
        settings: { images: { blockImages } },
        extension(pi) {
          pi.on("context_with_system", ({ messages }) => {
            const last = messages.at(-1);
            if (last.role !== "toolResult") return;
            seen.push(
              last.content.filter((part) => part.type === "image").length,
            );
            last.content.push(
              {
                type: "text",
                text: `extension frame.png data:image/png;base64,${pixel.data}`,
              },
              pixel,
              pixel,
              pixel,
            );
          });
        },
      },
    );
    try {
      // Real Pi image normalization runs in worker threads. Advance the fake
      // backoff only after the SDK actually scheduled it.
      const retry = new Promise((resolve) => {
        const unsubscribe = f.session.subscribe((event) => {
          if (event.type !== "auto_retry_start") return;
          unsubscribe();
          resolve(event.delayMs);
        });
      });
      const running = f.start(
        "Inspect frames",
        blockImages ? undefined : [pixel, pixel, pixel],
      );
      const delay = await Promise.race([retry, running]);
      expect(delay).toBe(5000);
      await vi.advanceTimersByTimeAsync(delay);
      await running;
      await f.capture.final();
      expect(f.failures).toEqual([]);
      expect(f.effects).toEqual([1]);
      expect(f.requests).toHaveLength(3);
      expect(seen).toEqual(blockImages ? [0, 0] : [2, 2]);
      for (const request of f.requests.slice(1)) {
        const result = request.input.find(
          (part) => part.type === "function_call_output",
        );
        expect(result.call_id).toBe(call.call_id);
        expect(JSON.stringify(result)).toContain(
          "extension frame.png [Inline image omitted.]",
        );
        expect(JSON.stringify(result).split(pixel.data).length - 1).toBe(
          blockImages ? 0 : 2,
        );
        expect(JSON.stringify(request).split(pixel.data).length - 1).toBe(
          blockImages ? 0 : 5,
        );
      }
      const original = f.session.messages.find((m) => m.role === "toolResult");
      expect(
        original.content.filter((part) => part.type === "image"),
      ).toHaveLength(3);
      const observations = f.frames.filter(
        ({ event }) => event.kind === "model-activity",
      );
      expect(JSON.stringify(observations)).not.toContain(pixel.data);
      expect(observations.at(-1).event.request.metrics).toMatchObject({
        contextWindow: 32000,
        imageLimit: blockImages ? 0 : 2,
        toolImages: blockImages ? 0 : 2,
        imageBytes: (blockImages ? 0 : 5) * pixel.data.length,
        toolCalls: 1,
        retry: 1,
        httpStatus: 200,
        firstEventMs: expect.any(Number),
        firstTextMs: expect.any(Number),
        payloadMs: expect.any(Number),
        responseMs: expect.any(Number),
        input: 40,
        output: 8,
        cacheRead: 70,
        cacheWrite: 10,
      });
    } finally {
      await f.close();
    }
  },
);

function rejected(status, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

it("honors a throttle once, restores exponential delays, and never repeats the successful effect", async () => {
  const f = await fixture(
    (n) =>
      n === 1
        ? response(call)
        : n === 2
          ? rejected(429, "Too many requests", {
              "Retry-After": "17",
              "X-Private": "CANARY",
            })
          : n === 3
            ? rejected(502, "Bad gateway")
            : n === 4
              ? rejected(503, "Unavailable")
              : response(item),
    { unattended: true },
  );
  try {
    const running = f.start("One side effect");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state.progress).toMatchObject({ attempt: 1, delayMs: 17000 });
    await vi.advanceTimersByTimeAsync(16999);
    expect(f.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.state.progress).toMatchObject({ attempt: 2, delayMs: 10000 });
    await vi.advanceTimersByTimeAsync(10000);
    expect(f.state.progress).toMatchObject({ attempt: 3, delayMs: 20000 });
    await vi.advanceTimersByTimeAsync(20000);
    await running;
    await f.capture.final();
    expect(f.requests).toHaveLength(5);
    for (const req of f.requests.slice(1))
      expect(req.input).toEqual(f.requests[1].input);
    expect(JSON.stringify(f.requests.at(-1))).toContain("effect completed");
    expect(f.effects).toEqual([1]);
    const metrics = f.frames
      .filter(
        ({ event: e }) =>
          e.kind === "model-activity" && e.request.phase === "ended",
      )
      .map((f) => f.event.request.metrics);
    expect(metrics.map((m) => m.failure)).toEqual([
      undefined,
      "rate-limit",
      "server",
      "server",
      undefined,
    ]);
    expect(metrics[1].retryAfterMs).toBe(17000);
    expect(JSON.stringify(f.frames)).not.toContain("CANARY");
    expect(f.session.settingsManager.getRetrySettings()).toMatchObject({
      baseDelayMs: 5000,
      maxRetries: 6,
    });
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});

it.each([
  [400, "invalid parameter timeout", "request", 1],
  [401, "authentication failed: server error", "auth", 1],
  [401, "authentication failed: maximum context length exceeded", "auth", 1],
  [403, "rate limited", "auth", 1],
  [429, "insufficient_quota", "quota", 1],
  [429, "rate limited", "rate-limit", 7],
  [503, "unavailable", "server", 5],
  [504, "gateway timeout", "timeout", 3],
  [200, "premature EOF", "network", 4],
])(
  "applies the unattended ceiling to %s %s without provider retries",
  async (status, message, failure, count) => {
    const f = await fixture(
      () =>
        status === 200 ? response(item, false) : rejected(status, message),
      { unattended: true },
    );
    try {
      const running = f.start("Admitted request");
      await vi.advanceTimersByTimeAsync(500000);
      await running;
      expect(f.requests).toHaveLength(count);
      expect(f.effects).toEqual([]);
      expect(
        f.frames
          .filter(
            ({ event: e }) =>
              e.kind === "model-activity" && e.request.phase === "ended",
          )
          .at(-1).event.request.metrics.failure,
      ).toBe(failure);
      expect(f.session.messages.at(-1).stopReason).toBe("error");
      expect(f.failures).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it.each(["disabled", "zero", "too long", "cancel"])(
  "does not resend a throttled request: %s",
  async (mode) => {
    const f = await fixture(
      () =>
        rejected(429, "rate limit", {
          "retry-after": mode === "too long" ? "61" : "10",
        }),
      {
        unattended: true,
        settings: {
          retry: {
            enabled: mode !== "disabled",
            maxRetries: mode === "zero" ? 0 : 3,
            baseDelayMs: 2000,
            maxAgentDelayMs: 60000,
          },
        },
      },
    );
    try {
      const running = f.start("Once");
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "cancel") {
        expect(f.state.progress?.delayMs).toBe(10000);
        await f.session.abort();
      }
      await vi.advanceTimersByTimeAsync(300000);
      await running;
      expect(f.requests).toHaveLength(1);
      expect(f.state.progress).toBeNull();
      expect(f.effects).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it("accepts only valid numeric or canonical date hints, never arbitrary header prefixes", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-10-10T00:00:00Z"));
  expect(
    retryAfterMs({ "Retry-After": new Date(Date.now() + 7000).toUTCString() }),
  ).toBe(7000);
  expect(retryAfterMs({ "Retry-After-Ms": "1500", "retry-after": "0.5" })).toBe(
    1500,
  );
  for (const raw of [
    "",
    "-1",
    "0.1s",
    "1e3",
    "tomorrow",
    new Date(Date.now() - 10000).toUTCString(),
  ])
    expect(retryAfterMs({ "retry-after": raw })).toBeUndefined();
});

it("folds only identical historical reads on the actual Responses request, including a retry", async () => {
  const toolText = "verbatim source line\n".repeat(320);
  const f = await fixture(
    (n) =>
      n < 4
        ? response({
            ...call,
            id: `fc_${n}`,
            call_id: `call_${n}`,
            name: "read",
          })
        : n === 4
          ? rejected(503, "unavailable")
          : response(item),
    {
      unattended: true,
      toolName: "read",
      toolText,
      settings: { compaction: { enabled: false, reserveTokens: 26000 } },
    },
  );
  try {
    const running = f.start("Inspect the same file");
    await vi.advanceTimersByTimeAsync(5000);
    await running;
    await f.capture.final();
    expect(f.requests).toHaveLength(5);
    const wire = f.requests.at(-1);
    expect(wire.input).toEqual(f.requests[3].input);
    const results = wire.input.filter(
      (entry) => entry.type === "function_call_output",
    );
    expect(results.map((entry) => entry.call_id)).toEqual([
      "call_1",
      "call_2",
      "call_3",
    ]);
    expect(results[0].output).toEqual(results[2].output);
    expect(JSON.stringify(results[1].output)).toContain(
      "Identical output to read call call_1",
    );
    expect(JSON.stringify(results[2].output)).toContain("verbatim source line");
    expect(f.effects).toEqual([1, 1, 1]);
    expect(
      f.manager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "toolResult")
        .map((e) => e.message.content[0].text),
    ).toEqual([toolText, toolText, toolText]);
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});
it("six retries exhaust inside the same session and do not become success", async () => {
  const f = await fixture(() => response(item, false));
  try {
    const running = f.start("Fixture");
    await vi.advanceTimersByTimeAsync(0);
    for (const ms of [5000, 10000, 20000, 40000, 80000, 120000])
      await vi.advanceTimersByTimeAsync(ms);
    await running;
    expect(f.requests).toHaveLength(7);
    expect(f.state.retryAttempts).toBe(6);
    expect(f.state.progress).toBeNull();
    expect(
      f.manager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
    expect(f.session.messages.at(-1).stopReason).toBe("error");
    await expect(f.capture.final()).rejects.toThrow();
    expect(f.effects).toEqual([]);
  } finally {
    await f.close();
  }
});

it("Stop during backoff settles without another request or renewed work", async () => {
  const f = await fixture(() => response(call, false));
  try {
    const running = f.start("Fixture");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state.progress?.phase).toBe("waiting");
    await f.session.abort();
    await running;
    await vi.advanceTimersByTimeAsync(300000);
    expect(f.requests).toHaveLength(1);
    expect(f.effects).toEqual([]);
    expect(f.state.progress).toBeNull();
    await expect(f.capture.final()).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it.each([401, 403, 429])(
  "nonretryable auth/quota HTTP %s failures stop immediately",
  async (status) => {
    const f = await fixture(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: status === 429 ? "insufficient_quota" : "invalid_api_key",
              message:
                status === 429 ? "insufficient_quota" : "Invalid credential",
            },
          }),
          { status, headers: { "content-type": "application/json" } },
        ),
    );
    try {
      const running = f.start("Fixture");
      await vi.advanceTimersByTimeAsync(0);
      await running;
      expect(f.requests).toHaveLength(1);
      expect(f.state.retryAttempts).toBe(0);
      expect(f.session.messages.at(-1).stopReason).toBe("error");
    } finally {
      await f.close();
    }
  },
);

it("request observations reset even when a retry never receives HTTP headers", async () => {
  const events = [],
    fail = vi.fn();
  const state = new WorkerModelState((e) => events.push(e), fail);
  state.event({
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 6,
    delayMs: 5000,
    errorMessage: "SECRET",
  });
  state.requestPrepared = true;
  state.actualResponseStatus = 200;
  await state.beginRequest();
  expect(state.requestPrepared).toBe(false);
  expect(state.actualResponseStatus).toBe("UNKNOWN");
  expect(state.progress.phase).toBe("requesting");
  expect(JSON.stringify(events)).not.toContain("SECRET");
  expect(fail).not.toHaveBeenCalled();
});

it("a provider's reason leaves the worker only as its describe function kept it", async () => {
  const events = [],
    fail = vi.fn();
  const state = new WorkerModelState(
    (e) => events.push(e),
    fail,
    (words) =>
      typeof words === "string" ? words.replace("SECRET", "[redacted]") : "",
  );
  state.event({
    type: "auto_retry_start",
    attempt: 2,
    maxAttempts: 12,
    delayMs: 4000,
    errorMessage: "429 rate limit for key SECRET",
  });
  expect(state.reason).toBe("429 rate limit for key [redacted]");
  expect(events).toEqual([
    {
      kind: "model-retry",
      progress: {
        phase: "waiting",
        attempt: 2,
        maxAttempts: 12,
        delayMs: 4000,
        reason: "429 rate limit for key [redacted]",
      },
    },
  ]);
  // The reason stays with the attempt it explains.
  await state.beginRequest();
  expect(events[1].progress).toMatchObject({
    phase: "requesting",
    reason: "429 rate limit for key [redacted]",
  });
  // Nothing usable from the provider: no reason field at all.
  state.event({
    type: "auto_retry_start",
    attempt: 3,
    maxAttempts: 12,
    delayMs: 8000,
    errorMessage: { nested: "SECRET" },
  });
  expect(state.reason).toBe("");
  expect(events[2].progress).not.toHaveProperty("reason");
  expect(JSON.stringify(events)).not.toContain("SECRET");
  expect(fail).not.toHaveBeenCalled();
});

it.each(["throw", "reject"])(
  "synchronous session progress %s failure is caught and aborts via its owner",
  async (mode) => {
    const fail = vi.fn();
    const state = new WorkerModelState(() => {
      if (mode === "throw") throw new Error("SECRET");
      return Promise.reject(new Error("SECRET"));
    }, fail);
    expect(() =>
      state.event({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 6,
        delayMs: 5000,
      }),
    ).not.toThrow();
    await Promise.resolve();
    expect(fail).toHaveBeenCalledTimes(1);
  },
);

it("multiple investigation rounds can exceed 20 minutes in one SDK session and still summarize", async () => {
  const releases = [];
  const f = await fixture(
    (n) =>
      n <= 2
        ? response({
            ...call,
            id: `fc_${n}`,
            call_id: `call_${n}`,
            arguments: JSON.stringify({ value: n }),
          })
        : response(item),
    { effect: () => new Promise((resolve) => releases.push(resolve)) },
  );
  try {
    const running = f.start("Investigate two rounds then summarize");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.effects).toEqual([1]);
    await vi.advanceTimersByTimeAsync(900_000);
    releases.shift()();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.effects).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(f.requests).toHaveLength(2);
    releases.shift()();
    await vi.advanceTimersByTimeAsync(0);
    await running;
    await f.capture.final();
    expect(f.failures).toEqual([]);
    expect(f.requests).toHaveLength(3);
    expect(f.session.getLastAssistantText()).toBe("Done");
    expect(f.authRequests()).toBeGreaterThanOrEqual(f.requests.length);
    expect(
      f.manager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it("SDK automatic compaction preserves history and capture selects the actual final response", async () => {
  const f = await fixture((n) => (n === 1 ? response(call) : response(item)), {
    unattended: true,
    settings: {
      compaction: { enabled: true, reserveTokens: 31000, keepRecentTokens: 0 },
    },
  });
  try {
    const inline = "data:image/png;base64," + "A".repeat(128);
    const contract =
      "Goal Contract abc: only edit src/a; acceptance: test a; do not touch protected.ts.";
    const running = f.start(
      `${contract} reference ${inline} ${"context ".repeat(1200)}`,
    );
    await vi.advanceTimersByTimeAsync(0);
    await running;
    await f.capture.final();
    expect(f.failures).toEqual([]);
    expect(f.manager.getEntries().some((e) => e.type === "compaction")).toBe(
      true,
    );
    expect(
      f.manager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
    expect(f.effects).toEqual([1]);
    expect(f.frames.at(-1).event.kind).toBe("final");
    // Summaries call the same streamFunction but are not Agent turns.
    expect(f.requests.length).toBeGreaterThan(2);
    expect(JSON.stringify(f.requests[0])).toContain(inline);
    const summaries = f.requests.slice(1, -1);
    expect(JSON.stringify(summaries)).toContain(
      "reference [Inline image omitted.]",
    );
    expect(JSON.stringify(summaries)).not.toContain(inline);
    const restored = JSON.stringify(f.requests.at(-1));
    expect(restored.split(contract)).toHaveLength(2);
    expect(restored).not.toContain(inline);
    expect(f.requests.at(-1).instructions).toEqual(f.requests[0].instructions);
    const ended = f.frames.filter(
      ({ event }) =>
        event.kind === "model-activity" && event.request.phase === "ended",
    );
    expect(ended).toHaveLength(2);
    expect(ended[1].event.request).toMatchObject({
      sequence: 2,
      providerEvents: 5,
      textBytes: 4,
      metrics: {
        compactions: 1,
        inputBudget: 1000,
        restoredEntries: 1,
        beforeTokens: expect.any(Number),
        afterTokens: expect.any(Number),
      },
    });
    expect(f.session.getLastAssistantText()).toBe("Done");
    expect(f.authRequests()).toBeGreaterThanOrEqual(f.requests.length);
  } finally {
    await f.close();
  }
});
it("retains the assignment and latest owner correction on the wire through successive automatic compactions", async () => {
  const contract =
    "Goal: repair the parser. Only edit src/parser.ts. Acceptance: pass parser.test.ts.";
  const normal = [];
  let summaries = 0;
  const f = await fixture(
    (n) => {
      if (f.session.isCompacting) {
        summaries++;
        return response(item);
      }
      normal.push(f.requests[n - 1]);
      const turn = normal.length;
      if (turn > 3) return response(item);
      return response(
        {
          ...call,
          id: `fc_${turn}`,
          call_id: `call_${turn}`,
          arguments: JSON.stringify({ value: turn }),
        },
        true,
        { input_tokens: 30000, output_tokens: 20, total_tokens: 30020 },
      );
    },
    {
      unattended: true,
      effect(value) {
        f.state.memory.checkpoint(`Owner correction ${value}: pending check`);
        vi.setSystemTime(Date.now() + 1000);
      },
      toolText: "compile failure\n".repeat(1024),
      settings: {
        compaction: { enabled: true, reserveTokens: 4000, keepRecentTokens: 0 },
      },
    },
  );
  try {
    const running = f.start(contract);
    await vi.advanceTimersByTimeAsync(0);
    await running;
    await f.capture.final();
    const entries = f.manager.getEntries();
    const compactions = entries.filter((e) => e.type === "compaction");
    expect(compactions).toHaveLength(3);
    expect(summaries).toBe(compactions.length);
    expect(normal).toHaveLength(4);
    expect(f.effects).toEqual([1, 2, 3]);
    expect(f.requests).toHaveLength(7);
    expect(
      entries.filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
    for (const [index, wire] of normal.entries()) {
      expect(wire.prompt_cache_key).toBe(f.session.sessionId);
      expect(wire.tools).toEqual(normal[0].tools);
      expect(wire.input[0]).toEqual(normal[0].input[0]);
      const input = JSON.stringify(wire.input);
      expect(input.split(contract)).toHaveLength(2);
      if (index > 0) {
        expect(input).toContain(`Owner correction ${index}: pending check`);
        expect(input).not.toContain(`Owner correction ${index - 1}:`);
      }
    }
    const ended = f.frames.filter(
      ({ event: e }) =>
        e.kind === "model-activity" && e.request.phase === "ended",
    );
    expect(ended).toHaveLength(normal.length);
    expect(ended.at(-1).event.request.metrics).toMatchObject({
      compactions: compactions.length,
      restoredEntries: 2,
    });
    expect(f.failures).toEqual([]);
    console.log({
      normalRequests: normal.length,
      summaries,
      compactions: compactions.length,
      effects: f.effects.length,
    });
  } finally {
    await f.close();
  }
});

it.each([true, false])(
  "overflow recovery uses only Pi compaction and never runs a completed effect again (retry enabled: %s)",
  async (enabled) => {
    const f = await fixture(
      (n) =>
        n === 1
          ? response(call)
          : n === 2
            ? rejected(400, "maximum context length exceeded")
            : response(item),
      {
        unattended: true,
        settings: {
          compaction: {
            enabled: true,
            keepRecentTokens: 0,
            reserveTokens: 1000,
          },
          retry: { enabled, maxRetries: 3, baseDelayMs: 1000 },
        },
      },
    );
    try {
      const running = f.start(
        "Goal contract: do not overwrite input; acceptance: pass tests.",
      );
      await vi.advanceTimersByTimeAsync(0);
      await running;
      const attempts = f.frames.filter(
        ({ event: e }) =>
          e.kind === "model-activity" && e.request.phase === "ended",
      );
      expect(attempts[1].event.request.metrics.failure).toBe("context");
      expect(f.frames.some(({ event: e }) => e.kind === "model-retry")).toBe(
        false,
      );
      expect(f.effects).toEqual([1]);
      expect(
        f.manager.getEntries().filter((e) => e.type === "compaction"),
      ).toHaveLength(enabled ? 1 : 0);
      if (enabled) {
        expect(attempts).toHaveLength(3);
        expect(f.session.getLastAssistantText()).toBe("Done");
        expect(JSON.stringify(f.requests.at(-1))).toContain(
          "do not overwrite input",
        );
        expect(f.requests.at(-1).input).not.toEqual(f.requests[1].input);
      } else {
        expect(f.requests).toHaveLength(2);
        expect(f.session.messages.at(-1).stopReason).toBe("error");
      }
      expect(f.failures).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it("manual compaction uses the provider without publishing a new Agent turn", async () => {
  const f = await fixture(() => response(item), {
    settings: {
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 0 },
    },
  });
  try {
    const running = f.start("initial prompt ".repeat(120));
    await vi.advanceTimersByTimeAsync(0);
    await running;
    const before = f.frames.filter((f) => f.event.kind === "model-activity");
    expect(before.at(-1).event.request).toMatchObject({
      sequence: 1,
      phase: "ended",
    });
    await f.session.compact();
    expect(f.requests.length).toBeGreaterThan(1);
    expect(f.frames.filter((f) => f.event.kind === "model-activity")).toEqual(
      before,
    );
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});

it("the installed SDK accepts disabled HTTP idle timing and native compaction defaults", () => {
  const settings = SettingsManager.inMemory({
    ...WORKER_POLICY,
    httpIdleTimeoutMs: 0,
  });
  expect(settings.getHttpIdleTimeoutMs()).toBe(0);
  expect(settings.getCompactionEnabled()).toBe(true);
  expect(settings.getProviderRetrySettings().maxRetries).toBe(0);
});

it("inherited retry settings beyond six remain one SDK request loop with completed tools retained", async () => {
  const f = await fixture(
    (n) =>
      n === 1 ? response(call) : n < 9 ? response(item, false) : response(item),
    {
      settings: {
        retry: {
          enabled: true,
          maxRetries: 8,
          baseDelayMs: 1,
          maxAgentDelayMs: 1,
          provider: { maxRetries: 0 },
        },
      },
    },
  );
  try {
    const running = f.start("One effect, then finish the response");
    await vi.advanceTimersByTimeAsync(50);
    await running;
    await f.capture.final();
    expect(f.requests).toHaveLength(9);
    expect(f.effects).toEqual([1]);
    expect(f.failures).toEqual([]);
    expect(
      f.frames.some(
        (frame) =>
          frame.event.kind === "model-retry" &&
          frame.event.progress?.attempt === 7 &&
          frame.event.progress.maxAttempts === 8,
      ),
    ).toBe(true);
    expect(
      f.manager
        .getEntries()
        .filter(
          (entry) => entry.type === "message" && entry.message.role === "user",
        ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it("the worker dispatcher and its derived pools carry inert error listeners", () => {
  const direct = createWorkerDispatcher(undefined, {
    headersTimeout: 1,
    bodyTimeout: 1,
  });
  const proxied = createWorkerDispatcher(
    {
      httpProxy: "http://127.0.0.1:9",
      httpsProxy: "http://127.0.0.1:9",
      noProxy: "",
    },
    { headersTimeout: 1, bodyTimeout: 1 },
  );
  const derived = workerDispatcherFactory("http://127.0.0.1:9", {});
  for (const dispatcher of [direct, proxied, derived]) {
    expect(dispatcher.listenerCount("error")).toBeGreaterThan(0);
    // An unhandled 'error' would crash the process with ERR_UNHANDLED_ERROR.
    dispatcher.emit("error", new Error("fixture"));
  }
});

it("real SDK provider discovery and prompt preflight can queue more than two auth resolutions before the first reply", async () => {
  let release, observedThird;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const third = new Promise((resolve) => {
    observedThird = resolve;
  });
  let callers = 0;
  const channel = Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn((message, callback) => {
      callback();
      void blocked.then(() =>
        channel.emit("message", {
          kind: "auth",
          id: message.id,
          ok: true,
          auth: { ok: true, apiKey: "fixture-only" },
        }),
      );
    }),
  });
  const failed = vi.fn(),
    retained = vi.fn();
  const auth = ownerAuth(channel, retained, failed);
  const f = await fixture(() => response(item), {
    auth: async () => {
      if (++callers === 3) observedThird();
      const value = await auth.resolve();
      return { auth: { apiKey: value.apiKey } };
    },
  });
  const running = f.start("Reply once");
  void running.catch(() => {});
  try {
    await third;
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    await running;
    await f.capture.final();
    expect(f.requests).toHaveLength(1);
    expect(f.failures).toEqual([]);
    expect(f.session.getLastAssistantText()).toBe("Done");
    expect(retained.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    release();
    await f.close();
    auth.close();
  }
});
