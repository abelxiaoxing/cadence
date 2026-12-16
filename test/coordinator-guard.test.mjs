/** Pi's actual agent loop with a deterministic, offline model stream. */
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import {
  browserStatusToolInput,
  CoordinatorGuard,
} from "../src/coordinator-status.ts";

it.each([false, true])(
  "ends at a real Pi tool batch boundary, preserving valid results and later prompts (mixed %s)",
  async (mixed) => {
    const guard = new CoordinatorGuard();
    const stop = vi.fn(),
      prior = vi.fn(),
      valid = vi.fn(async () => ({
        content: [{ type: "text", text: "done" }],
        details: undefined,
      }));
    const tools = [
      {
        name: "cadence_status",
        label: "status",
        description: "status",
        parameters: Type.Object({}),
        prepareArguments: (args) =>
          guard.prepare("cadence_status", args, browserStatusToolInput),
        execute: valid,
      },
      {
        name: "cadence_knowledge",
        label: "knowledge",
        description: "knowledge",
        parameters: Type.Object({}),
        execute: valid,
      },
    ];
    let calls = 0,
      answer = false;
    const agent = new Agent({
      initialState: { tools },
      finishTurn: prior,
      streamFn: (model) => {
        const stream = createAssistantMessageEventStream();
        calls++;
        const done = answer || calls > 9;
        const message = {
          role: "assistant",
          provider: model.provider,
          model: model.id,
          api: model.api,
          timestamp: Date.now(),
          stopReason: done ? "stop" : "toolUse",
          content: done
            ? [{ type: "text", text: "new answer" }]
            : tools.slice(0, mixed ? 2 : 1).map((tool, index) => ({
                type: "toolCall",
                id: `call-${calls}-${index}`,
                name: tool.name,
                arguments: index ? {} : { stepId: "orphan" },
              })),
        };
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
        return stream;
      },
    });
    guard.bind(agent, stop);
    await agent.prompt("observe");
    expect(calls).toBe(mixed ? 8 : 3);
    expect(valid).toHaveBeenCalledTimes(mixed ? calls : 0);
    expect(prior).toHaveBeenCalledTimes(calls);
    expect(stop).toHaveBeenCalledOnce();
    expect(agent.state.messages.at(-1).role).toBe("toolResult");
    expect(agent.state.messages.filter((m) => m.isError)).toHaveLength(calls);
    guard.reset();
    answer = true;
    await agent.prompt("another");
    expect(agent.state.messages.at(-1).content[0].text).toBe("new answer");
    expect(stop).toHaveBeenCalledOnce();
  },
);
