import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { bindWorkerImageBudget } from "../src/tool-image-budget.ts";
import { WorkerContext } from "../src/worker-context.ts";
import { WorkerModelState } from "../src/worker-model.ts";
import { decodeCaptureEvent, type ModelMetrics } from "../src/worker-public.ts";

const assignment = "Acceptance: keep fixtures intact.";
const prefix: Message[] = [
  { role: "system", content: "Stable engineer rules", timestamp: 0 },
  { role: "user", content: assignment, timestamp: 1 },
];
function result(
  id: string,
  name: string,
  text: string,
  isError = false,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolName: name,
    toolCallId: id,
    timestamp: 3,
    content: [{ type: "text", text }],
    isError,
  };
}
function pair(
  n: number,
  name: string,
  output: string,
  failed = false,
): Message[] {
  const args: Record<string, string> =
    name === "read" ? { path: "src/file.ts" } : { command: "check" };
  return [
    {
      role: "assistant",
      content: [{ type: "toolCall", id: `t${n}`, name, arguments: args }],
      timestamp: 2 * n + 2,
      stopReason: "toolUse",
      model: "fixture",
      api: "openai-responses",
      provider: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    result(`t${n}`, name, output, failed),
  ];
}
function request(input: Message[], memory?: WorkerContext, window = 160000) {
  let metrics: ModelMetrics = {};
  const state = new WorkerModelState(
    (event) => {
      const frame = decodeCaptureEvent(event);
      if (frame.kind === "model-activity") metrics = frame.request.metrics!;
    },
    () => {
      throw Error("bad frame");
    },
    undefined,
    estimateTokens,
  );
  state.memory = memory;
  let messages = input;
  state.observe({ type: "turn_start" });
  state.startActivity(input, window, (next) => {
    messages = next;
  });
  return { messages, metrics };
}

it("reduces repeated reads and identical check errors without losing a changed version, a call or the current batch", () => {
  const memory = new WorkerContext(assignment, 16000);
  const input = prefix.slice();
  for (let n = 0; n < 64; n++) {
    const read = n % 2 === 1;
    input.push(
      ...pair(
        n,
        read ? "read" : "bash",
        (read ? (n < 31 ? "a" : "b") : "e").repeat(8192),
        !read,
      ),
    );
  }
  const original = structuredClone(input);
  const baseline = request(input);
  const { messages, metrics } = request(input, memory);
  expect(metrics.inputBudget).toBe(144000);
  expect(metrics.beforeProjectionTokens).toBe(baseline.metrics.estimatedTokens);
  expect(metrics.estimatedTokens).toBe(
    messages.reduce((n, m) => n + estimateTokens(m), 0),
  );
  expect(metrics.toolTextBytes).toBeLessThan(40000);
  expect(metrics.foldedResults).toBe(60);
  expect(messages).toHaveLength(input.length);
  expect(messages.slice(0, 6)).toEqual(original.slice(0, 6));
  expect(messages[65]).toEqual(original[65]);
  expect(messages.at(-1)).toEqual(original.at(-1));
  expect(messages[7]).toMatchObject({
    toolCallId: "t2",
    isError: true,
    content: [{ text: expect.stringContaining("error to bash call t0") }],
  });
  expect(messages[69]).toMatchObject({
    toolCallId: "t33",
    content: [{ text: expect.stringContaining("read call t31") }],
  });
  expect(input).toEqual(original);
  const retry = request(input, memory);
  expect(retry.messages).toEqual(messages);
  const grown = request(
    [...input, ...pair(64, "bash", "new diagnostic", true)],
    memory,
  );
  expect(grown.messages.slice(0, -3)).toEqual(messages.slice(0, -1));
  expect(grown.messages.at(-1)).toMatchObject({
    content: [{ text: "new diagnostic" }],
  });
  console.log({
    before: baseline.metrics.estimatedTokens,
    after: metrics.estimatedTokens,
    beforeBytes: baseline.metrics.toolTextBytes,
    afterBytes: metrics.toolTextBytes,
    folded: metrics.foldedResults,
  });
});

it("keeps independent anchors for identical interleaved file reads, compiler errors and successful logs", () => {
  const text = "same".repeat(2048);
  const input = prefix.slice();
  for (let n = 0; n < 64; n++)
    input.push(...pair(n, n % 2 ? "read" : "bash", text, n % 4 === 2));
  const { metrics, messages } = request(
    input,
    new WorkerContext(assignment, 16000),
    128000,
  );
  expect(metrics.foldedResults).toBe(60);
  for (const [result, anchor] of [
    [3, 1],
    [4, 0],
    [6, 2],
  ]) {
    expect(messages[result * 2 + 3]).toMatchObject({
      toolCallId: `t${result}`,
      isError: result === 6,
      content: [{ text: expect.stringContaining(`call t${anchor}.`) }],
    });
  }
  expect(messages.at(-1)).toBe(input.at(-1));
  expect(metrics.toolTextBytes).toBeLessThan(40000);
  console.log({
    interleavedBytes: 64 * text.length,
    projectedBytes: metrics.toolTextBytes,
    before: metrics.beforeProjectionTokens,
    after: metrics.estimatedTokens,
  });
});

it("retains every observed on-disk revision and the unresolved compiler diagnostic until the actual fix", () => {
  const file = join(mkdtempSync(join(tmpdir(), "long-source-")), "fixture.js");
  const history = prefix.slice();
  const memory = new WorkerContext(assignment, 4000);
  const versions = ["const n = ;", "const n = 1; const n = 2;", "const n = 1;"];
  const errors = new Set<string>();
  for (const [index, version] of versions.entries()) {
    writeFileSync(file, `${version}\n${"// unchanged\n".repeat(800)}`);
    for (let n = 0; n < 8; n++) {
      const source = readFileSync(file, "utf8");
      const id = index * 16 + n * 2;
      history.push(...pair(id, "read", source));
      let diagnostic = "compiled";
      try {
        new Script(source);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "SyntaxError")
          throw error;
        diagnostic = error.message;
        errors.add(diagnostic);
      }
      const failed = diagnostic !== "compiled";
      expect(failed).toBe(index < 2);
      history.push(
        ...pair(
          id + 1,
          "bash",
          `${diagnostic}\n${"build log\n".repeat(3200)}`,
          failed,
        ),
      );
    }
    const { messages, metrics } = request(history, memory, 32000);
    const outputs = messages.flatMap((m) =>
      m.role === "toolResult"
        ? m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
        : [],
    );
    for (const revision of [...versions.slice(0, index + 1), ...errors])
      expect(outputs.some((output) => output.startsWith(`${revision}\n`))).toBe(
        true,
      );
    expect(messages.at(-1)).toBe(history.at(-1));
    expect(metrics.foldedResults).toBeGreaterThan(0);
    expect(metrics.toolTextBytes).toBeLessThan(180000);
  }
  expect(errors.size).toBe(2);
});

it("references unchanged project instructions only while the identical text is still in the live system section", () => {
  const rules = "Respect the original scope.\n".repeat(60);
  const messages: Message[] = [
    {
      role: "system",
      timestamp: 0,
      content: "",
      sections: { project_context: rules },
    },
    prefix[1],
    ...pair(0, "read", rules),
    ...pair(1, "read", `${rules}New rule.`),
    ...pair(2, "read", "latest"),
  ];
  const memory = new WorkerContext(assignment, 100);
  const { messages: projected } = request(messages, memory, 1000);
  expect(projected[0]).toBe(messages[0]);
  expect(projected[3]).toMatchObject({
    content: [{ text: expect.stringContaining("project instructions") }],
  });
  expect(projected[5]).toBe(messages[5]);
  messages.push({
    role: "system",
    timestamp: 9,
    content: "",
    sections: { project_context: null },
  });
  expect(request(messages, memory, 1000).messages).toBe(messages);
});

it("keeps low pressure, interactive turns, write receipts, status changes, owner corrections and the last batch intact", () => {
  const text = "x".repeat(1024);
  const input = [
    ...prefix,
    ...pair(0, "bash", text, true),
    ...pair(1, "bash", text, true),
    ...pair(2, "bash", text),
    ...pair(3, "write", text),
    ...pair(4, "write", text),
    ...pair(5, "cadence_report", text),
    ...pair(6, "cadence_report", text),
    ...pair(7, "read", text),
    result("peer", "read", text),
  ];
  const memory = new WorkerContext(assignment, 500);
  expect(request(input, memory).messages).toBe(input);
  expect(request(input, undefined, 1000).messages).toBe(input);
  const { messages, metrics } = request(input, memory, 500);
  expect(metrics.inputBudget).toBe(0);
  expect(metrics.foldedResults).toBe(1);
  expect(messages.slice(6)).toEqual(input.slice(6));
  expect(request(input, memory, 0).metrics.inputBudget).toBeUndefined();
});

it("reinstates only missing assignment and latest owner facts across compactions without feeding history, inline pixels or synthetic evidence back to Pi", async () => {
  const memory = new WorkerContext(assignment, 2000);
  const agent: Pick<Agent, "transformContext"> = {
    transformContext: async (messages) => structuredClone(messages),
  };
  bindWorkerImageBudget(agent, {}, async () => null);
  memory.bind(agent);
  memory.checkpoint("superseded failure");
  const latest =
    "Owner checkpoint #2: failed test; inspect a.ts. data:image/png;base64," +
    "A".repeat(80);
  memory.checkpoint(latest);
  const summary: AgentMessage = {
    role: "compactionSummary",
    summary: "unverified summary",
    timestamp: 10,
    tokensBefore: 9000,
  };
  const projected = async (input: AgentMessage[]) =>
    request(convertToLlm(await agent.transformContext!(input)), memory);
  const original = [prefix[0], summary, ...pair(3, "read", "latest output")];
  const first = await projected(original);
  expect(first.metrics.restoredEntries).toBe(2);
  const text = JSON.stringify(first.messages);
  expect(text).toContain(assignment);
  expect(text).toContain("#2: failed test");
  expect(text).not.toContain("superseded");
  expect(text).not.toContain("A".repeat(80));
  expect(first.messages[0]).toEqual(prefix[0]);
  expect(first.messages.slice(-2)).toEqual(original.slice(-2));
  expect(JSON.stringify(original)).not.toContain(assignment);
  const again = await projected([
    prefix[0],
    { ...summary, summary: "second" },
    prefix[1],
    result("report", "cadence_report", latest),
  ]);
  expect(again.metrics.restoredEntries).toBe(0);
  expect(JSON.stringify(again.messages).split(assignment)).toHaveLength(2);
  expect(JSON.stringify(again.messages).split("#2: failed test")).toHaveLength(
    2,
  );
  const before = await projected(prefix);
  expect(before.messages).toEqual(prefix);
  expect(before.metrics.restoredEntries).toBe(0);
});
