/** Pi's actual agent loop with a deterministic, offline model stream. */
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import {
  browserStatusToolInput,
  CoordinatorGuard,
  summarizeCoordinatorFailure,
} from "../src/coordinator-status.ts";

it("projects only trusted coordinator paths, never values, from all three error sources", () => {
  const name = "cadence_deliver";
  for (const [text, expected] of [
    [
      'Invalid arguments for tool "cadence_deliver": PRIVATE_SENTINEL',
      "malformed JSON",
    ],
    [
      'Validation failed for tool "cadence_deliver":\n  - checks.0.command: PRIVATE_SENTINEL\n\nReceived arguments:\nPRIVATE_SENTINEL',
      "checks[0].command",
    ],
    [
      "Invalid coordinator input: unchanged cadence_deliver arguments. checks[2].timeoutMs: PRIVATE_SENTINEL",
      "checks[2].timeoutMs",
    ],
    [
      'Invalid coordinator input: outcomes[1].forQuestions[0]: "PRIVATE_SENTINEL" is not a question',
      "outcomes[1].forQuestions[0]",
    ],
    [
      'Invalid coordinator input: plan: has no field "PRIVATE_SENTINEL"',
      "plan",
    ],
  ]) {
    const summary = summarizeCoordinatorFailure(name, text, []);
    expect(summary).toContain(expected);
    expect(summary).not.toMatch(/PRIVATE_SENTINEL|Received arguments/);
  }
  const guard = new CoordinatorGuard();
  expect(
    summarizeCoordinatorFailure(
      "cadence_PRIVATE_SENTINEL",
      'Invalid arguments for tool "cadence_PRIVATE_SENTINEL": PRIVATE_SENTINEL',
    ),
  ).not.toContain("PRIVATE_SENTINEL");
  expect(
    summarizeCoordinatorFailure("read", 'Invalid arguments for tool "read"'),
  ).toBeUndefined();
  for (const text of [
    "stale",
    "capacity",
    "conflict",
    "forbidden",
    "unavailable",
  ]) {
    expect(summarizeCoordinatorFailure(name, text, [])).toBeUndefined();
    expect(
      guard.finish([
        { toolName: name, isError: true, content: [{ type: "text", text }] },
      ]),
    ).toBe(false);
  }
  for (const stop of [false, false, true])
    expect(
      guard.finish([
        {
          toolName: name,
          isError: true,
          content: [
            {
              type: "text",
              text: 'Validation failed for tool "cadence_deliver": problem',
            },
          ],
        },
      ]),
    ).toBe(stop);
});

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
                arguments: index || calls === 2 ? {} : { stepId: "orphan" },
                ...(!index && calls === 2
                  ? { argumentsError: "bad JSON: PRIVATE_SENTINEL" }
                  : {}),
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
    expect(
      agent.state.messages.some(
        (m) =>
          m.isError &&
          m.content[0].text.startsWith("Invalid arguments for tool "),
      ),
    ).toBe(true);
    guard.reset();
    answer = true;
    await agent.prompt("another");
    expect(agent.state.messages.at(-1).content[0].text).toBe("new answer");
    expect(stop).toHaveBeenCalledOnce();
  },
);
