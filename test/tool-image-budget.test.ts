import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type ImageContent,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type resizeImage,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
  bindWorkerImageBudget,
  projectToolImages,
} from "../src/tool-image-budget.ts";

const pixel: ImageContent = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};
const note = { type: "text" as const, text: "frame 303: path/to/source.png" };
function result(id: string, ...content: ImageContent[]): ToolResultMessage {
  return {
    role: "toolResult",
    toolName: "read",
    toolCallId: id,
    content: [note, ...content],
    timestamp: 0,
    isError: false,
  };
}
function images(messages: AgentMessage[]) {
  return messages.flatMap((m) =>
    m.role === "toolResult" ? m.content.filter((p) => p.type === "image") : [],
  );
}

it("bounds actual requests through 64 tool rounds without changing Pi's session or rerunning a tool", async () => {
  const beforeClone: number[] = [];
  const prior = vi.fn(async (messages: AgentMessage[]) => {
    beforeClone.push(images(messages).length);
    return structuredClone(messages);
  });
  const resize = vi.fn<typeof resizeImage>();
  const execute = vi.fn(async () => ({ content: [note, pixel], details: {} }));
  const counts: number[] = [];
  const agent = new Agent({
    initialState: {
      tools: [
        {
          name: "read",
          label: "read",
          description: "local test",
          parameters: { type: "object", properties: {} },
          execute,
        },
      ],
    },
    transformContext: prior,
    streamFn: (_model, { messages }) => {
      counts.push(images(messages).length);
      const stream = createAssistantMessageEventStream();
      const reason = counts.length <= 64 ? "toolUse" : "stop";
      const message = {
        role: "assistant",
        timestamp: Date.now(),
        stopReason: reason,
        content:
          reason === "stop"
            ? [{ type: "text", text: "done" }]
            : [
                {
                  type: "toolCall",
                  name: "read",
                  id: "c" + counts.length,
                  arguments: {},
                },
              ],
      } as AssistantMessage;
      stream.push({ type: "done", message, reason });
      stream.end();
      return stream;
    },
  });
  bindWorkerImageBudget(agent, {}, resize);
  await agent.prompt("inspect");
  await agent.prompt("follow up");
  expect(counts).toEqual([0, ...Array(64).fill(1), 0]);
  expect(prior).toHaveBeenCalledTimes(counts.length);
  expect(beforeClone).toEqual(counts);
  expect(execute).toHaveBeenCalledTimes(64);
  expect(images(agent.state.messages)).toHaveLength(64);
  expect(resize).not.toHaveBeenCalled();
});

it("shares two slots across tools, preserves text and failures, and respects Pi image settings", async () => {
  const first = { ...result("old", pixel), isError: true };
  const last = result("new", pixel, pixel);
  const batch = [first, last];
  const resize = vi.fn<typeof resizeImage>();
  const sent = await projectToolImages(batch, {}, resize);
  expect(sent[0]).toMatchObject({
    toolCallId: "old",
    isError: true,
    content: [note, { type: "text", text: expect.stringContaining("budget") }],
  });
  expect(sent[1]).toEqual(last);
  expect(images(batch)).toHaveLength(3);
  const blocked = await projectToolImages(batch, { blockImages: true }, resize);
  expect(images(blocked)).toEqual([]);
  expect(blocked[1]).toMatchObject({
    toolCallId: "new",
    content: [note, { type: "text" }, { type: "text" }],
  });
  expect(images(batch)).toHaveLength(3);
  const raw = { ...pixel, data: "A".repeat(300000) };
  const kept = await projectToolImages(
    [result("a", raw, raw, raw)],
    { autoResize: false },
    resize,
  );
  expect(images(kept)).toEqual([raw, raw]);
  expect(resize).not.toHaveBeenCalled();
});

it("decodes only selected images after the preceding transform, never echoing failed pixels or errors", async () => {
  const large = { ...pixel, data: "A".repeat(300000) };
  const history: AgentMessage[] = [
    result("past", large),
    { role: "user", content: [large], timestamp: 1 },
    result("batch", large, large, large),
  ];
  const resize = vi
    .fn<typeof resizeImage>()
    .mockRejectedValueOnce(new Error("private decoder detail"))
    .mockResolvedValueOnce({
      ...pixel,
      width: 1,
      height: 1,
      originalWidth: 1024,
      originalHeight: 1024,
      wasResized: true,
    });
  const control = new AbortController();
  const prior = vi.fn(async () => history);
  const agent: Pick<Agent, "transformContext"> = { transformContext: prior };
  bindWorkerImageBudget(agent, {}, resize);
  const sent = await agent.transformContext!([history[1]], control.signal);
  expect(prior).toHaveBeenCalledWith([history[1]], control.signal);
  expect(sent[1]).toBe(history[1]);
  expect(images(sent)).toEqual([pixel]);
  expect(resize).toHaveBeenCalledTimes(2);
  expect(resize.mock.calls[0][2]).toMatchObject({
    maxWidth: 960,
    maxHeight: 960,
    maxBytes: 256 * 1024,
  });
  const tools = JSON.stringify(sent.filter((m) => m.role === "toolResult"));
  expect(tools).toContain("not inspected");
  expect(tools).not.toContain("private decoder detail");
  expect(tools).not.toContain(large.data);
  expect(images(history)).toHaveLength(4);
});

it("reuses only the most recent pair of successful previews by content, not path or call ID", async () => {
  const resize = vi.fn<typeof resizeImage>(async () => ({
    ...pixel,
    width: 1,
    height: 1,
    originalWidth: 2048,
    originalHeight: 2048,
    wasResized: true,
  }));
  const agent: Pick<Agent, "transformContext"> = {
    transformContext: async (input) => structuredClone(input),
  };
  bindWorkerImageBudget(agent, {}, resize);
  for (const [data, count] of [
    ["A", 1],
    ["A", 1],
    ["B", 2],
    ["C", 3],
    ["A", 4],
  ] as const) {
    const projected = await agent.transformContext!([
      result("same", { ...pixel, data: data.repeat(300000) }),
    ]);
    expect(images(projected)).toEqual([pixel]);
    expect(resize).toHaveBeenCalledTimes(count);
  }
});

it("joins resizing before propagating cancellation without starting the next preview", async () => {
  const control = new AbortController();
  const resize = vi.fn<typeof resizeImage>(async () => {
    control.abort();
    return null;
  });
  const large = { ...pixel, data: "A".repeat(300000) };
  await expect(
    projectToolImages([result("a", large, large)], {}, resize, control.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(resize).toHaveBeenCalledTimes(1);
});

it("budgets injected pixels after hooks while preserving Pi attachments and omitting side channels before clone", async () => {
  const raw = {
    ...result("stale", pixel),
    details: { preview: { ...pixel } },
    structuredContent: { bytes: pixel.data },
  };
  raw.content.push({
    type: "text",
    text: `crop.png data:image/png;base64,${pixel.data} right edge clipped`,
  });
  const messages: AgentMessage[] = [
    raw,
    {
      role: "custom",
      customType: "evidence",
      display: true,
      content: [pixel],
      timestamp: 0,
    },
    {
      role: "compactionSummary",
      summary: `retained: ${pixel.data}`,
      tokensBefore: 12,
      timestamp: 0,
    },
    {
      role: "branchSummary",
      summary: `retained: ${pixel.data}`,
      fromId: null,
      timestamp: 0,
    },
    {
      role: "bashExecution",
      command: "inspect",
      output: pixel.data,
      exitCode: 0,
      timestamp: 0,
      cancelled: false,
      truncated: false,
    },
    { role: "user", content: [pixel, pixel, pixel], timestamp: 1 },
    result("one", pixel),
    result("two", pixel, pixel),
  ];
  const observe = vi.fn();
  const agent: Pick<Agent, "transformContext"> = {
    async transformContext(input) {
      expect(JSON.stringify(input.slice(0, 5))).not.toContain(pixel.data);
      expect(images(input)).toHaveLength(2);
      const clone = structuredClone(input);
      clone.push({
        role: "custom",
        customType: "extension",
        content: [note, pixel, pixel, pixel],
        display: false,
        timestamp: 2,
      });
      return clone;
    },
  };
  bindWorkerImageBudget(agent, {}, vi.fn(), observe);
  const sent = convertToLlm(await agent.transformContext!(messages));
  expect(JSON.stringify(sent).split(pixel.data)).toHaveLength(6);
  expect(sent[5]).toMatchObject({
    role: "user",
    content: [pixel, pixel, pixel],
  });
  expect(sent[6]).toMatchObject({ toolCallId: "one" });
  expect(sent[7]).toMatchObject({ toolCallId: "two" });
  expect(sent.at(-1)).toMatchObject({
    role: "user",
    content: [note, { type: "text" }, pixel, pixel],
  });
  expect(JSON.stringify(sent)).toContain(
    "crop.png [Inline image omitted.] right edge clipped",
  );
  expect(observe).toHaveBeenCalledWith(
    expect.objectContaining({
      imageLimit: 2,
      historyImages: 2,
      omittedImages: 4,
      toolImages: 2,
    }),
  );
  expect(raw.details.preview).toEqual(pixel);
  expect(raw.structuredContent.bytes).toBe(pixel.data);
  expect(images(messages)).toHaveLength(4);
});

it("protects original attachments from copies added by an extension as user-role messages", async () => {
  const agent: Pick<Agent, "transformContext"> = {
    async transformContext(input) {
      return [
        ...structuredClone(input),
        { role: "user", content: [pixel, pixel, pixel], timestamp: 200 },
      ];
    },
  };
  bindWorkerImageBudget(agent, {}, vi.fn());
  const sent = await agent.transformContext!([
    { role: "user", content: [pixel, pixel, pixel], timestamp: 1 },
  ]);
  expect(sent[0]).toMatchObject({ content: [pixel, pixel, pixel] });
  expect(sent[1]).toMatchObject({ content: [{ type: "text" }, pixel, pixel] });
});

it("never sends damaged or unsupported previews or starts a decoder after cancellation", async () => {
  const resize = vi.fn<typeof resizeImage>().mockResolvedValue(null);
  const broken = result(
    "bad",
    { ...pixel, data: pixel.data.slice(0, 48) },
    { ...pixel, data: `${pixel.data}??` },
  );
  const projected = await projectToolImages([broken], {}, resize);
  expect(images(projected)).toEqual([]);
  expect(JSON.stringify(projected)).not.toContain(pixel.data.slice(0, 16));
  expect(resize).toHaveBeenCalledTimes(1);
  const agent: Pick<Agent, "transformContext"> = {
    transformContext: async (messages) => {
      expect(images(messages)).toHaveLength(0);
      return [...messages, result("hook", pixel)];
    },
  };
  bindWorkerImageBudget(agent, { supportsImages: false }, resize);
  const sent = await agent.transformContext!([result("a", pixel)]);
  expect(images(sent)).toEqual([]);
  expect(JSON.stringify(sent)).toContain("cannot inspect");
  await expect(
    projectToolImages([broken], {}, resize, AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(resize).toHaveBeenCalledTimes(1);
});
