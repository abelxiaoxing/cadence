import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type ImageContent,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { resizeImage } from "@earendil-works/pi-coding-agent";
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
  expect(await projectToolImages(batch, { blockImages: true }, resize)).toBe(
    batch,
  );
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
  const sent = await agent.transformContext!([], control.signal);
  expect(prior).toHaveBeenCalledWith([], control.signal);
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
