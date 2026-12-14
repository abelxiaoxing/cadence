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
