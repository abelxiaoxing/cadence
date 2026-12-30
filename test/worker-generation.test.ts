import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { WorkerModelState } from "../src/worker-model.ts";
import type { CaptureEvent, ModelActivity } from "../src/worker-public.ts";

function observe() {
  const frames: ModelActivity[] = [];
  const fail = vi.fn();
  const state = new WorkerModelState((e: CaptureEvent) => {
    if (e.kind === "model-activity") frames.push(structuredClone(e.request));
  }, fail);
  const start = () => {
    state.observe({ type: "turn_start" });
    return state.startActivity();
  };
  const delta = (type: string, delta: string, contentIndex = 0) =>
    state.observe({
      type: "message_update",
      assistantMessageEvent: { type, contentIndex, delta },
    });
  const end = () =>
    state.observe({ type: "message_end", message: { role: "assistant" } });
  return { state, start, delta, end, frames, fail };
}

it("measures one projected request with independent clocks, provider-only cost and no content retention", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(10);
  try {
    const frames: ModelActivity[] = [];
    const fail = vi.fn();
    const state = new WorkerModelState(
      (event) => {
        if (event.kind === "model-activity") frames.push(event.request);
      },
      fail,
      undefined,
      estimateTokens,
    );
    state.event({
      type: "compaction_end",
      reason: "manual",
      aborted: false,
      result: { tokensBefore: 900 },
    });
    state.event({ type: "compaction_end", reason: "overflow", aborted: true });
    state.event({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: {
        tokensBefore: 700,
        estimatedTokensAfter: 65,
        summary: "PRIVATE",
      },
    });
    state.observe({ type: "turn_start" });
    state.projection = {
      contextMs: 17,
      imageMs: 10,
      toolImages: 1,
      imageLimit: 2,
      historyImages: 5,
      omittedImages: 2,
    };
    now.mockReturnValue(30);
    const observe = state.startActivity(
      [
        { role: "system", content: "PRIVATE", timestamp: 0 },
        {
          role: "toolResult",
          toolCallId: "PRIVATE",
          toolName: "inspect",
          content: [
            { type: "text", text: "中" },
            { type: "image", mimeType: "image/png", data: "PRIVATE=" },
          ],
          timestamp: 0,
          isError: false,
          durationMs: 45,
        },
      ],
      4096,
    )!;
    now.mockReturnValue(33);
    observe.payload();
    now.mockReturnValue(40);
    observe.response(200);
    now.mockReturnValue(50);
    observe();
    state.observe({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "PRIVATE" },
    });
    now.mockReturnValue(75);
    state.observe({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 1,
        delta: "PRIVATE",
      },
    });
    now.mockReturnValue(110);
    state.observe({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        usage: {
          input: 100,
          cacheRead: 120,
          cacheWrite: 10,
          output: 5,
          cost: { total: 0.0000006, totalFromProvider: true },
        },
      },
    });
    expect(frames[0].metrics).not.toHaveProperty("firstEventMs");
    expect(frames.at(-1)?.metrics).toEqual({
      prepareMs: 20,
      contextMs: 17,
      imageMs: 10,
      payloadMs: 3,
      firstEventMs: 20,
      firstTextMs: 45,
      responseMs: 80,
      toolCalls: 0,
      toolTextBytes: 3,
      toolMs: 45,
      messages: 2,
      contextWindow: 4096,
      estimatedTokens: 1203,
      imageBytes: 8,
      toolImages: 1,
      imageLimit: 2,
      historyImages: 5,
      omittedImages: 2,
      httpStatus: 200,
      compactions: 1,
      beforeTokens: 700,
      afterTokens: 65,
      retry: 0,
      input: 100,
      cacheRead: 120,
      cacheWrite: 10,
      output: 5,
      billedUsd: 0.0000006,
    });
    state.observe({ type: "turn_start" });
    state.startActivity([]);
    observe();
    observe.response(503);
    observe.payload();
    state.observe({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "PRIVATE timeout",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 42 },
        },
      },
    });
    const failed = frames.at(-1)?.metrics;
    expect(failed?.failure).toBe("timeout");
    for (const field of [
      "httpStatus",
      "imageLimit",
      "firstTextMs",
      "firstEventMs",
      "payloadMs",
      "input",
      "cacheRead",
      "billedUsd",
    ])
      expect(failed).not.toHaveProperty(field);
    expect(JSON.stringify(frames)).not.toContain("PRIVATE");
    expect(fail).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it.each([
  [401, "auth"],
  [429, "rate-limit"],
  [503, "server"],
  [400, "request"],
  [504, "timeout"],
] as const)(
  "reports HTTP %s only on an observed error without scheduling work",
  (status, failure) => {
    const { start, state, frames } = observe();
    const current = start()!;
    current.response(status);
    state.observe({
      type: "message_end",
      message: { role: "assistant", stopReason: "error" },
    });
    expect(frames.at(-1)?.metrics).toMatchObject({
      httpStatus: status,
      failure,
    });
    expect(state.progress).toBeNull();
    expect(state.retryAttempts).toBe(0);
  },
);

it("isolates normal turns and stale provider callbacks; no updates per token or thinking content", () => {
  const { state, start, delta, end, frames, fail } = observe();
  expect(state.startActivity()).toBeUndefined(); // summary outside a turn
  const first = start();
  first?.();
  // A provider can start and then go silent without a single Agent delta.
  expect(frames.at(-1)).toMatchObject({
    providerEvents: 1,
    lastEventAt: expect.any(Number),
    lastDeltaAt: null,
  });
  delta("thinking_delta", "PRIVATE".repeat(3000));
  for (let i = 0; i < 2000; i++) {
    first?.();
    delta("text_delta", "中");
  }
  delta("toolcall_delta", "abc");
  end();
  expect(frames.map((f) => f.phase)).toEqual([
    "waiting",
    "waiting",
    "thinking",
    "text",
    "text",
    "tool-input",
    "ended",
  ]);
  expect(frames.at(-1)).toMatchObject({
    sequence: 1,
    providerEvents: 2001,
    textBytes: 6000,
    toolInputBytes: 3,
    repetition: { block: "text", periodBytes: 3 },
  });
  expect(JSON.stringify(frames)).not.toContain("PRIVATE");
  start();
  first?.();
  delta("text_delta", "ok");
  end();
  expect(frames.at(-1)).toMatchObject({
    sequence: 2,
    providerEvents: 0,
    textBytes: 2,
    repetition: null,
  });
  expect(fail).not.toHaveBeenCalled();
});

it("publishes returns to earlier phases immediately; the refresh interval is only for unchanged phases", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const { start, delta, frames } = observe();
    start();
    delta("thinking_delta", "", 0);
    delta("text_delta", "one", 1);
    delta("thinking_delta", "", 2);
    delta("toolcall_delta", "{}", 3);
    delta("text_delta", "two", 4);
    expect(frames.map((f) => f.phase)).toEqual([
      "waiting",
      "thinking",
      "text",
      "thinking",
      "tool-input",
      "text",
    ]);
    now.mockReturnValue(14999);
    delta("text_delta", "three", 4);
    expect(frames).toHaveLength(6);
    now.mockReturnValue(15000);
    delta("text_delta", "four", 4);
    expect(frames).toHaveLength(7);
    expect(frames.at(-1)?.textBytes).toBe(15);
  } finally {
    now.mockRestore();
  }
});

it.each(["turn_end", "agent_end"])(
  "%s closes a missing assistant end exactly once and retires its stream and window",
  (type) => {
    const { state, start, delta, end, frames, fail } = observe();
    const stale = start();
    delta("text_delta", "abc".repeat(1000));
    state.observe({ type });
    const count = frames.length;
    stale?.();
    delta("toolcall_delta", "late");
    state.observe({ type: "agent_end" });
    expect(frames).toHaveLength(count);
    expect(frames.at(-1)).toMatchObject({
      phase: "ended",
      sequence: 1,
      providerEvents: 0,
    });
    start();
    delta("text_delta", "abc".repeat(1000));
    end();
    state.observe({ type: "turn_end" });
    state.observe({ type: "agent_end" });
    expect(
      frames.filter((f) => f.phase === "ended").map((f) => f.sequence),
    ).toEqual([1, 2]);
    expect(frames.at(-1)).toMatchObject({ textBytes: 3000, repetition: null });
    expect(fail).not.toHaveBeenCalled();
  },
);

it("detects an exact UTF-8 suffix independent of chunking, including very short periods", () => {
  for (const unit of ["true;", "grep 文件🐘; ", "a".repeat(510) + "b"]) {
    const { start, delta, end, frames } = observe();
    start();
    const body = `nonperiodic start: ${unit.repeat(Math.ceil(15000 / Buffer.byteLength(unit)))}`;
    for (let i = 0; i < body.length; i += 61)
      delta("toolcall_delta", body.slice(i, i + 61));
    end();
    expect(frames.at(-1)?.toolInputBytes).toBe(Buffer.byteLength(body));
    expect(frames.at(-1)?.repetition?.periodBytes).toBe(
      Buffer.byteLength(unit),
    );
    expect(frames.at(-1)?.repetition?.spanBytes).toBeGreaterThanOrEqual(4096);
    expect(frames.length).toBeLessThanOrEqual(4);
  }
});

it("validates all bytes after lock, including the remainder of a single delta, a break and a new period", () => {
  const { start, delta, frames, end } = observe();
  start();
  delta("toolcall_delta", "ABCD".repeat(10000));
  expect(frames.at(-1)?.repetition).toMatchObject({
    periodBytes: 4,
    spanBytes: 40000,
    continuing: true,
    detectedAt: expect.any(Number),
  });
  delta("toolcall_delta", "ABCD!normal JSON");
  expect(frames.at(-1)?.repetition).toMatchObject({
    spanBytes: 40004,
    continuing: false,
  });
  delta("toolcall_delta", "xyz".repeat(4000));
  expect(frames.at(-1)?.repetition).toMatchObject({
    periodBytes: 3,
    continuing: true,
  });
  delta("toolcall_end", "");
  expect(frames.at(-1)?.repetition?.continuing).toBe(false);
  end();
  expect(frames.at(-1)?.repetition).toMatchObject({
    periodBytes: 3,
    spanBytes: expect.any(Number),
    continuing: false,
  });
});

it("ends repetition on a block change and does not reuse the old phase or span", () => {
  const { start, delta, frames, end } = observe();
  start();
  delta("text_delta", "A".repeat(8000));
  delta("text_delta", "A".repeat(3000), 1);
  expect(frames.at(-1)?.repetition).toMatchObject({
    spanBytes: 8000,
    continuing: false,
  });
  delta("toolcall_delta", '{"x":"' + "猫".repeat(20000) + '"}', 2);
  end();
  const repeat = frames.at(-1)?.repetition;
  expect(repeat).toMatchObject({
    block: "tool-input",
    periodBytes: 3,
    continuing: false,
  });
  expect(repeat?.spanBytes).toBeGreaterThan(59000);
});

it("does not join blocks, inspect hidden reasoning or classify separators and long varied source as loops", () => {
  const { start, delta, end, frames } = observe();
  start();
  delta("text_delta", "  ,\n".repeat(3000));
  delta("thinking_delta", "x".repeat(8192), 1);
  delta("toolcall_delta", "grep;".repeat(710), 2);
  delta("toolcall_delta", "grep;".repeat(710), 3);
  delta(
    "text_delta",
    Array.from({ length: 3000 }, (_, i) => `const row${i} = ${i};\n`).join(""),
    4,
  );
  end();
  expect(frames.every((f) => !f.repetition)).toBe(true);
});

it("a valid repeated fixture and a looping draft can be byte-identical: observations never stop a request", () => {
  const { start, delta, end, frames, fail } = observe();
  start();
  const args = JSON.stringify({
    path: "samples.csv",
    content: "Ada,42,London\n".repeat(1500),
  });
  delta("toolcall_delta", args);
  end();
  expect(frames.at(-1)?.repetition).toMatchObject({
    block: "tool-input",
    periodBytes: 15,
  });
  expect(frames.at(-1)?.toolInputBytes).toBe(Buffer.byteLength(args));
  expect(fail).not.toHaveBeenCalled();
});
