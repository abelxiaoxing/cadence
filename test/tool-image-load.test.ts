// @module-tag slow
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { bindWorkerImageBudget } from "../src/tool-image-budget.ts";
import { WorkerModelState } from "../src/worker-model.ts";
import type { ModelActivity } from "../src/worker-public.ts";

// Explicit offline C1/C2 measurement, not a timing assertion or a service run.
it("projects 512 growing batches before Pi's clone, preserving every result and attachment", async () => {
  const pixel: ImageContent = {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  const messages: AgentMessage[] = [
    { role: "user", timestamp: 0, content: [pixel, pixel, pixel] },
  ];
  let latest: ModelActivity | undefined;
  const state = new WorkerModelState(
    (event) => {
      if (event.kind === "model-activity") latest = event.request;
    },
    () => {
      throw Error("unexpected capture failure");
    },
    undefined,
    estimateTokens,
  );
  const agent: Pick<Agent, "transformContext"> = {
    transformContext: async (input) => structuredClone(input),
  };
  bindWorkerImageBudget(
    agent,
    {},
    async () => null,
    (projection) => {
      state.projection = projection;
    },
  );
  const cpu = process.cpuUsage();
  const memory = process.memoryUsage();
  let prepareMs = 0,
    observeMs = 0,
    sent = 0,
    original = 0;
  const rounds = 512;
  for (let n = 1; n <= rounds; n++) {
    const calls = [0, 1].map((index) => ({
      type: "toolCall" as const,
      id: `${n}-${index}`,
      name: "inspect",
      arguments: { frame: n },
    }));
    messages.push({
      role: "assistant",
      timestamp: n,
      content: calls,
      stopReason: "toolUse",
      api: "openai-responses",
      provider: "offline",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    for (const call of calls)
      messages.push({
        role: "toolResult",
        toolName: call.name,
        toolCallId: call.id,
        timestamp: n,
        content: [
          { type: "text", text: `path/frame-${call.id}.png` },
          pixel,
          pixel,
        ],
        isError: false,
      });
    original += n * 4;
    state.observe({ type: "turn_start" });
    const before = performance.now();
    const projected = convertToLlm(await agent.transformContext!(messages));
    const ready = performance.now();
    state.startActivity(projected, 128000);
    state.observe({
      type: "message_end",
      message: { role: "assistant", stopReason: "toolUse" },
    });
    prepareMs += ready - before;
    observeMs += performance.now() - ready;
    const stats = latest?.metrics;
    if (
      !stats ||
      stats.messages !== messages.length ||
      stats.toolCalls !== n * 2 ||
      stats.toolImages !== 2 ||
      stats.historyImages !== (n - 1) * 4 ||
      stats.imageBytes !== pixel.data.length * 5
    )
      throw Error(`wrong projection in batch ${n}`);
    sent += stats.toolImages;
  }
  const used = process.cpuUsage(cpu);
  const after = process.memoryUsage();
  expect(latest?.sequence).toBe(rounds);
  expect(
    messages.filter(
      (message) =>
        message.role === "toolResult" &&
        message.content[1]?.type === "image" &&
        message.content[2]?.type === "image",
    ),
  ).toHaveLength(rounds * 2);
  expect(sent).toBe(1024);
  console.log({
    rounds,
    messages: messages.length,
    originalToolBase64: original * pixel.data.length,
    projectedToolBase64: sent * pixel.data.length,
    prepareMs,
    observeMs,
    cpuMs: (used.user + used.system) / 1000,
    heapDelta: after.heapUsed - memory.heapUsed,
    rssDelta: after.rss - memory.rss,
    final: latest?.metrics,
  });
});
