import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  isContextOverflow,
  retryDelayMs,
} from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import {
  type AgentBeforeSettleEvent,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { WorkerModelState } from "../src/worker-model.ts";
import { EngineerRecovery } from "../src/worker-recovery.ts";
import { requestFailure, WorkerRetry } from "../src/worker-retry.ts";

function setup() {
  const recovery = new EngineerRecovery(() => false);
  const state = new WorkerModelState(
    () => {},
    () => {
      throw Error("capture");
    },
  );
  state.recovery = recovery;
  state.observe({ type: "turn_start" });
  state.startActivity();
  const feed = (delta: string, type = "toolcall_delta", contentIndex = 0) =>
    state.observe({
      type: "message_update",
      assistantMessageEvent: { type, delta, contentIndex },
    });
  return { recovery, state, feed };
}

it("redirects only continuing tool input, with either enough bytes or continued matching after 90 seconds", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(120000);
  try {
    const { recovery, feed } = setup();
    const interrupt = vi.spyOn(recovery, "interrupt");
    feed("x".repeat(50000), "text_delta");
    feed("x".repeat(50000) + "break");
    feed("x".repeat(17000));
    clock.mockReturnValue(209999);
    feed("x");
    expect(interrupt).not.toHaveBeenCalled();
    clock.mockReturnValue(210000);
    feed("x");
    expect(interrupt).toHaveBeenCalledOnce();
    feed("z".repeat(33000), "toolcall_delta", 1);
    expect(interrupt).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});
it("requires 64 complete copies and never combines blocks or a broken period", () => {
  const { recovery, feed } = setup();
  const interrupt = vi.spyOn(recovery, "interrupt");
  const unit = "a".repeat(999) + "b";
  feed(unit.repeat(40));
  feed(unit.repeat(40), "toolcall_delta", 1);
  feed("stop" + unit.repeat(40), "toolcall_delta", 1);
  expect(interrupt).not.toHaveBeenCalled();
  feed(unit.repeat(26), "toolcall_delta", 1);
  expect(interrupt).toHaveBeenCalledOnce();
});

it.each(["cancel", "pending", "other", "competing", "owner", "continue"])(
  "the exact failed assistant is required at the %s boundary",
  async (lane) => {
    let stopping = false;
    const recovery = new EngineerRecovery(() => stopping);
    const parent = new AbortController();
    const inner = createAssistantMessageEventStream();
    const stream = await recovery.request(parent.signal, () => inner);
    recovery.interrupt();
    const message = {
      role: "assistant",
      content: [],
      stopReason: "aborted",
      timestamp: Date.now(),
    } as unknown as AssistantMessage;
    inner.push({ type: "error", reason: "aborted", error: message });
    inner.end();
    const failure = await stream.result();
    if (lane === "cancel") parent.abort();
    stopping = lane === "owner";
    const event = {
      type: "agent_before_settle",
      outcome: "error",
      continue: lane === "competing",
      entries: [],
      context: {
        pendingMessages: lane === "pending" ? [{}] : [],
        contextEntries: [
          {
            sourceEntry: {
              type: "message",
              id: "exact",
              message: lane === "other" ? { ...failure } : failure,
            },
          },
        ],
      },
    } as unknown as AgentBeforeSettleEvent;
    const decision = recovery.beforeSettle(event);
    if (lane !== "continue") expect(decision).toBeUndefined();
    else {
      expect(decision).toMatchObject({
        continue: true,
        entries: [
          { type: "context_edit", targetId: "exact", replacement: null },
          { type: "custom_message", display: false },
        ],
      });
      expect(recovery.beforeSettle(event)).toBeUndefined();
    }
  },
);

it.each([
  ["Mistral API error (401): timeout", "auth", 0],
  ["Azure OpenAI API error (400): server error", "request", 0],
  ["OpenAI API error (429): unavailable", "rate-limit", 6],
  ["fixture-proxy API error (502): bad gateway", "server", 4],
  ["OpenAI API error (503): unavailable", "server", 4],
  ["Mistral API error (504): bad gateway", "timeout", 2],
  ["terminated", "network", 3],
  ["read ECONNRESET", "network", 3],
  ["timeout on request 429", "timeout", 2],
] as const)(
  "limits Pi recovery without a response hook: %s",
  (errorMessage, failure, maxRetries) => {
    const settings = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 6 },
    });
    const { state } = setup();
    state.retry = new WorkerRetry(settings, {
      isContextOverflow,
      retryDelayMs,
    });
    const message = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage,
    } as unknown as AssistantMessage;
    expect(isRetryableAssistantError(message)).toBe(true);
    state.observe({ type: "message_end", message });
    expect(requestFailure(undefined, errorMessage)).toBe(failure);
    expect(settings.getRetrySettings().maxRetries).toBe(maxRetries);
  },
);

it("does not bypass Retry-After via Pi's immediate overflow recovery", () => {
  const settings = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 3, maxAgentDelayMs: 60000 },
    compaction: { enabled: true },
  });
  const state = new WorkerModelState(
    () => {},
    () => {
      throw Error("capture");
    },
  );
  state.retry = new WorkerRetry(settings, { isContextOverflow, retryDelayMs });
  state.observe({ type: "turn_start" });
  state.startActivity()!.response(503, { "Retry-After": "120" });
  const message = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "503: upstream error: context_length_exceeded",
  } as unknown as AssistantMessage;
  expect(isContextOverflow(message)).toBe(true);
  state.observe({ type: "message_end", message });
  expect(settings.getRetrySettings().maxRetries).toBe(0);
  expect(settings.getCompactionEnabled()).toBe(false);
  state.observe({ type: "turn_start" });
  expect(settings.getCompactionEnabled()).toBe(true);
});

it("does not give a malformed call mentioned by a terminal authentication failure a fresh generation budget", async () => {
  const recovery = new EngineerRecovery(() => false);
  const inner = createAssistantMessageEventStream();
  const stream = await recovery.request(
    new AbortController().signal,
    () => inner,
  );
  const message = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "401 Invalid credential for malformed_tool_call",
  } as unknown as AssistantMessage;
  inner.push({ type: "error", reason: "error", error: message });
  inner.end();
  const failure = await stream.result();
  expect(recovery.ownsMalformed(failure, "auth")).toBe(false);
  expect(
    recovery.beforeSettle({
      outcome: "error",
      entries: [],
      context: {
        pendingMessages: [],
        contextEntries: [
          { sourceEntry: { type: "message", id: "exact", message: failure } },
        ],
      },
    } as unknown as AgentBeforeSettleEvent),
  ).toBeUndefined();
});
it("recovers bounded provider malformed_tool_call errors up to twice on exact message identity", async () => {
  const { recovery, state } = setup();
  const settings = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 6 },
  });
  state.retry = new WorkerRetry(settings, { isContextOverflow, retryDelayMs });
  const parent = new AbortController();
  const attempt = async () => {
    const inner = createAssistantMessageEventStream();
    const stream = await recovery.request(parent.signal, () => inner);
    const msg = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage:
        "malformed_tool_call: Malformed Qwen4 tool call: text outside a parameter. Please retry your request.",
      timestamp: Date.now(),
    } as unknown as AssistantMessage;
    inner.push({ type: "error", reason: "error", error: msg });
    inner.end();
    const failure = await stream.result();
    expect(isRetryableAssistantError(failure)).toBe(true);
    state.observe({ type: "message_end", message: failure });
    expect(settings.getRetrySettings().maxRetries).toBe(0);
    return recovery.beforeSettle({
      type: "agent_before_settle",
      outcome: "error",
      continue: false,
      entries: [],
      context: {
        pendingMessages: [],
        contextEntries: [
          { sourceEntry: { type: "message", id: "mal", message: failure } },
        ],
      },
    } as unknown as AgentBeforeSettleEvent);
  };
  for (let n = 0; n < 2; n++) {
    expect(await attempt()).toMatchObject({ continue: true });
    state.observe({ type: "turn_start" });
    state.startActivity();
  }
  expect(await attempt()).toBeUndefined();
});

it.each(["done", "cancel", "error", "local"] as const)(
  "passes through %s without preempting the original stream result",
  async (lane) => {
    const { recovery, feed } = setup();
    const parent = new AbortController();
    const inner = createAssistantMessageEventStream();
    let signal: AbortSignal | undefined;
    const stream = await recovery.request(parent.signal, (s) => {
      signal = s;
      return inner;
    });
    let returned = false;
    const final = stream.result().then((m) => {
      returned = true;
      return m;
    });
    feed("repeat".repeat(6000));
    expect(signal?.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    await Promise.resolve();
    expect(returned).toBe(false);
    if (lane === "cancel") parent.abort();
    const stopReason =
      lane === "done" ? "stop" : lane === "error" ? "error" : "aborted";
    const message = {
      role: "assistant",
      content: [],
      timestamp: Date.now(),
      stopReason,
      errorMessage: "original",
    } as unknown as AssistantMessage;
    inner.push(
      stopReason === "stop"
        ? { type: "done", reason: "stop", message }
        : { type: "error", reason: stopReason, error: message },
    );
    inner.end();
    const events = [];
    for await (const e of stream) events.push(e);
    const result = await final;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: result.stopReason });
    if (events[0].type === "error") expect(events[0].error).toBe(result);
    if (lane === "local") {
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("repetitive tool input");
      expect(message.stopReason).toBe("aborted");
      expect(isRetryableAssistantError(result)).toBe(false);
    } else expect(result).toBe(message);
  },
);

it("clears active child state and avoids unhandled rejection when a stream fails without awaiting result()", async () => {
  const recovery = new EngineerRecovery(() => false);
  const parent = new AbortController();
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    let signal: AbortSignal | undefined;
    let rejectResult!: (error: Error) => void;
    const resultPromise = new Promise<AssistantMessage>((_resolve, reject) => {
      rejectResult = reject;
    });
    const inner = {
      async *[Symbol.asyncIterator]() {
        yield* [];
        rejectResult(new Error("broken result"));
        throw new Error("broken stream");
      },
      result: () => resultPromise,
    } as unknown as ReturnType<typeof createAssistantMessageEventStream>;
    const stream = await recovery.request(parent.signal, (s) => {
      signal = s;
      return inner;
    });
    await expect(
      (async () => {
        for await (const _ of stream) {
          /* throws before yielding */
        }
      })(),
    ).rejects.toThrow("broken stream");
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
    recovery.interrupt();
    expect(signal?.aborted).toBe(false);
    await expect(stream.result()).rejects.toThrow("broken result");
  } finally {
    process.off("unhandledRejection", unhandled);
  }
});
