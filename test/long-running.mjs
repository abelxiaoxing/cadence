/** Run via scripts/stress.mjs. Real Pi Agent, parallel tools and Responses
 * serialization. Only the HTTP exchange is synthetic; never retain bodies. */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { Agent } from "@earendil-works/pi-agent-core";
import * as responses from "@earendil-works/pi-ai/api/openai-responses";
import {
  convertToLlm,
  estimateTokens,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import { bindWorkerImageBudget } from "../src/tool-image-budget.ts";
import { WorkerContext } from "../src/worker-context.ts";
import { WorkerModelState } from "../src/worker-model.ts";

const mode = process.argv[2];
assert.ok(["raw", "projected"].includes(mode) && global.gc);
const projected = mode === "projected";
const mainRounds = 512;
const parallel = 32;
const refs = 32;
const goal =
  "Inspect the frames. Keep the originals. Acceptance: report the last frame.";
const model = {
  id: "frames",
  name: "Offline",
  provider: "fixture",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1/v1",
  input: ["text", "image"],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 2_000_000,
  maxTokens: 4096,
};

// Different real pixels, not one shared base64 string repeated 1,000 times.
function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
function frame(number) {
  const row = Buffer.alloc(1 + 3 * 64);
  for (let i = 1; i < row.length; i += 3)
    row.writeUIntBE(number * 257 + i, i, 3);
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000040000000010802000000", "hex")),
    chunk("IDAT", deflateSync(row)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return {
    type: "image",
    mimeType: "image/png",
    data: bytes.toString("base64"),
  };
}
function reply(first, count) {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_frame", status: "in_progress" },
    },
  ];
  const output = [];
  for (let i = 0; i < count; i++) {
    const n = first + i;
    const item = {
      type: "function_call",
      id: `fc_${n}`,
      call_id: `c${n}`,
      name: "inspect",
      arguments: JSON.stringify({ n }),
    };
    output.push(item);
    events.push(
      {
        type: "response.output_item.added",
        output_index: i,
        item: { ...item, arguments: "" },
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: i,
        delta: item.arguments,
      },
      { type: "response.output_item.done", output_index: i, item },
    );
  }
  events.push({
    type: "response.completed",
    response: { id: "resp_frame", status: "completed", output },
  });
  return new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const samples = [];
function sample(stage) {
  global.gc();
  const { heapUsed, rss, external } = process.memoryUsage();
  samples.push({ stage, heapUsed, rss, external });
}
async function exercise(rounds) {
  let requests = 0,
    calls = 0,
    active = 0,
    peak = 0,
    cloneMs = 0,
    contextMs = 0;
  let toolBase64 = 0,
    wireBytes = 0,
    maxImages = 0,
    rawBytes = 0;
  let metrics, prefix, fault;
  const checkpoints = [];
  const attachments = Array.from({ length: refs }, (_, i) => frame(i));
  const state = new WorkerModelState(
    (event) => {
      if (event.kind === "model-activity") metrics = event.request.metrics;
    },
    () => {
      fault = Error("Activity capture failed");
    },
    undefined,
    estimateTokens,
  );
  const tool = {
    name: "inspect",
    label: "Inspect",
    description: "Return two preview frames",
    parameters: {
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
    },
    async execute(id, { n }) {
      assert.equal(id, `c${calls}|fc_${calls}`);
      assert.equal(n, calls++);
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
      const a = frame(refs + 2 * n),
        b = frame(refs + 2 * n + 1);
      rawBytes += a.data.length + b.data.length;
      const text = `frame-${n}.png${n >= rounds ? `\n${"x".repeat(32768)}` : ""}`;
      return { content: [{ type: "text", text }, a, b], details: { n } };
    },
  };
  // Count what the provider adapter would actually transmit, not just what
  // the transformer claims. The control serializes the same growing history.
  function exchange(_url, init) {
    try {
      const body = JSON.parse(init.body);
      const bytes = Buffer.byteLength(init.body);
      wireBytes += bytes;
      assert.equal(body.prompt_cache_key, "cadence-stress");
      const initial = JSON.stringify([body.tools, body.input.slice(0, 2)]);
      assert.ok(
        initial.includes(goal) &&
          initial.includes("Stable rules") &&
          body.tools[0].name === tool.name,
      );
      prefix ??= initial;
      assert.ok(prefix === initial, "system, tools or user prefix changed");
      let images = 0,
        imageBytes = 0,
        results = 0,
        declarations = 0;
      for (const part of body.input) {
        if (part.type === "function_call")
          assert.equal(part.call_id, `c${declarations++}`);
        if (part.type !== "function_call_output") continue;
        assert.equal(part.call_id, `c${results}`);
        const blocks = part.output;
        const text = typeof blocks === "string" ? blocks : blocks[0].text;
        assert.ok(text.startsWith(`frame-${results}.png`));
        if (results >= rounds) assert.ok(text.length > 32768);
        results++;
        if (Array.isArray(blocks))
          for (const block of blocks) {
            if (block.type !== "input_image") continue;
            assert.ok(
              !projected || results === calls,
              "unexpected historical image",
            );
            images++;
            imageBytes +=
              block.image_url.length - "data:image/png;base64,".length;
          }
      }
      const user = body.input.find((part) => part.role === "user");
      assert.equal(user.content.length, refs + 1);
      for (const [i, attachment] of attachments.entries())
        assert.ok(user.content[i + 1].image_url.endsWith(attachment.data));
      assert.equal(declarations, calls);
      assert.equal(results, calls);
      assert.equal(images, projected ? Math.min(calls * 2, 2) : calls * 2);
      if (!projected) assert.equal(imageBytes, rawBytes);
      assert.equal(metrics.toolImages, images);
      assert.equal(
        metrics.imageBytes,
        imageBytes +
          attachments.reduce((sum, block) => sum + block.data.length, 0),
      );
      assert.equal(metrics.toolCalls, calls);
      assert.equal(metrics.retry, 0);
      toolBase64 += imageBytes;
      maxImages = Math.max(maxImages, images);
      if (
        rounds === mainRounds &&
        (calls === 0 || calls === rounds / 2 || calls >= rounds)
      ) {
        checkpoints.push({
          calls,
          bytes,
          images,
          messages: metrics.messages,
          estimate: metrics.estimatedTokens,
          historical: metrics.historyImages,
        });
        if (calls) sample(calls);
      }
      requests++;
      return reply(calls, calls < rounds ? 1 : calls === rounds ? parallel : 0);
    } catch (error) {
      fault = error;
      throw error;
    }
  }
  const agent = new Agent({
    sessionId: "cadence-stress",
    toolExecution: "parallel",
    convertToLlm,
    initialState: { systemPrompt: "Stable rules", model, tools: [tool] },
    transformContext: async (messages) => {
      const start = performance.now();
      const copy = structuredClone(messages);
      cloneMs += performance.now() - start;
      return copy;
    },
    streamFn: async (selected, context, options) => {
      await state.beginRequest();
      const observe = state.startActivity(
        context.messages,
        selected.contextWindow,
        (messages) => {
          context = { ...context, messages };
        },
      );
      return responses.stream(selected, context, {
        ...options,
        env: {},
        apiKey: "offline",
        maxRetries: 0,
        fetch: async (...args) => exchange(...args),
        onPayload: () => observe.payload(),
        onProviderStreamEvent: () => observe(),
      });
    },
  });
  agent.subscribe((event) => state.observe(event));
  if (projected) {
    bindWorkerImageBudget(agent, {}, resizeImage, (stats) => {
      state.projection = stats;
    });
    state.memory = new WorkerContext(goal, 16000);
    state.memory.bind(agent);
  }
  const transform = agent.transformContext;
  agent.transformContext = async (...args) => {
    const start = performance.now();
    const result = await transform(...args);
    contextMs += performance.now() - start;
    return result;
  };
  await agent.prompt(goal, attachments);
  if (fault) throw fault;
  assert.equal(agent.state.messages.at(-1).stopReason, "stop");
  assert.equal(calls, rounds + parallel);
  assert.equal(peak, parallel);
  assert.equal(requests, rounds + 2);
  const original = agent.state.messages.filter((m) => m.role === "toolResult");
  assert.ok(
    original.every(
      (m) =>
        !m.isError && m.content.filter((p) => p.type === "image").length === 2,
    ),
  );
  assert.equal(original.length, calls);
  if (projected) assert.equal(metrics.historyImages, 2 * rounds);
  return {
    requests,
    calls,
    peak,
    maxImages,
    toolBase64,
    wireBytes,
    contextMs,
    cloneMs,
    projectionMs: contextMs - cloneMs,
    checkpoints,
  };
}

// Warm the adapter, then sample equal-sized discarded sessions separately
// from the growing-history run. Never infer a leak from a single RSS delta.
const probeRounds = 32;
const probes = 4;
async function probe(stage) {
  await exercise(probeRounds);
  await setImmediate();
  sample(stage);
}
await probe("warm");
const cpu = process.cpuUsage();
const start = performance.now();
const report = await exercise(mainRounds);
const wallMs = performance.now() - start;
const used = process.cpuUsage(cpu);
await setImmediate();
sample("released");
for (let i = 1; i <= probes; i++) await probe(`released-${i}`);
console.log(
  JSON.stringify({
    mode,
    rounds: mainRounds,
    extraProbeRequests: (1 + probes) * (probeRounds + 2),
    refs,
    ...report,
    wallMs,
    cpuMs: (used.user + used.system) / 1000,
    samples,
  }),
);
