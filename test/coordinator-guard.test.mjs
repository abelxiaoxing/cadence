/** Pi's actual agent loop with a deterministic, offline model stream. */
import { randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import {
  CoordinatorGuard,
  statusToolInput,
  stepToolInput,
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
    [
      "Invalid coordinator input: installs: PRIVATE_SENTINEL",
      "installs: expected a boolean",
    ],
  ]) {
    const summary = summarizeCoordinatorFailure(name, text, []);
    expect(summary).toContain(expected);
    expect(summary).not.toMatch(/PRIVATE_SENTINEL|Received arguments/);
  }
  expect(
    summarizeCoordinatorFailure(
      "cadence_step",
      "Invalid coordinator input: offset: PRIVATE_SENTINEL",
      [],
    ),
  ).toContain("cadence_step: offset:");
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

it("treats refused:'unavailable' and duplicate zero-gain queries as transparent so pseudo-success never resets stalls or rejected fingerprints", () => {
  const guard = new CoordinatorGuard();
  const badStatus = () => {
    try {
      guard.prepare("cadence_status", { stepId: "orphan" }, statusToolInput);
      return "";
    } catch (e) {
      return e.message;
    }
  };

  // Turn 1: invalid error (stalls = 1)
  const err1 = badStatus();
  expect(err1).not.toContain("unchanged");
  expect(
    guard.finish([
      {
        toolName: "cadence_status",
        isError: true,
        content: [{ type: "text", text: err1 }],
      },
    ]),
  ).toBe(false);

  // Turn 2: pseudo-success refused:"unavailable" on the SAME tool — must NOT clear rejected or reset stalls!
  expect(
    guard.finish([
      {
        toolName: "cadence_status",
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              refused: "unavailable",
              notice: "No confirmed observation.",
            }),
          },
        ],
      },
    ]),
  ).toBe(false);

  // Turn 3: SAME invalid error -> MUST still report "unchanged" and advance stalls to 2!
  const err2 = badStatus();
  expect(err2).toContain("unchanged cadence_status arguments");
  expect(
    guard.finish([
      {
        toolName: "cadence_status",
        isError: true,
        content: [{ type: "text", text: err2 }],
      },
    ]),
  ).toBe(false);

  // Turn 4: another non-progress refusal (refused:"conflict") -> transparent!
  expect(
    guard.finish([
      {
        toolName: "cadence_step",
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              refused: "unavailable",
              notice: "No retained result.",
            }),
          },
        ],
      },
    ]),
  ).toBe(false);

  // Turn 5: third invalid error -> trips breaker!
  const err3 = badStatus();
  expect(err3).toContain("unchanged cadence_status arguments");
  expect(
    guard.finish([
      {
        toolName: "cadence_status",
        isError: true,
        content: [{ type: "text", text: err3 }],
      },
    ]),
  ).toBe(true);
  expect(guard.stopped).toBe(true);

  // Duplicate identical-argument zero-gain queries also stay transparent.
  guard.reset();
  const runId = randomUUID();
  const queryArgs = { runId, stepId: "s1", page: 1 };
  const queryPayload = JSON.stringify({
    runId,
    stepId: "s1",
    page: 1,
    text: "same",
  });

  // Baseline first observation (genuine progress)
  guard.prepare("cadence_step", queryArgs, stepToolInput);
  expect(
    guard.finish([
      {
        toolName: "cadence_step",
        isError: false,
        content: [{ type: "text", text: queryPayload }],
      },
    ]),
  ).toBe(false);

  // Repeat: error -> duplicate identical-arg zero-gain query -> error -> duplicate -> error => trips!
  for (let i = 0; i < 3; i++) {
    const e = badStatus();
    if (i > 0) expect(e).toContain("unchanged cadence_status arguments");
    const tripped = guard.finish([
      {
        toolName: "cadence_status",
        isError: true,
        content: [{ type: "text", text: e }],
      },
    ]);
    expect(tripped).toBe(i === 2);
    if (i < 2) {
      guard.prepare("cadence_step", queryArgs, stepToolInput);
      expect(
        guard.finish([
          {
            toolName: "cadence_step",
            isError: false,
            content: [{ type: "text", text: queryPayload }],
          },
        ]),
      ).toBe(false);
    }
  }
  expect(guard.stopped).toBe(true);
});

it.each([false, true])(
  "ends at a real Pi tool batch boundary, preserving valid results and later prompts (mixed %s)",
  async (mixed) => {
    const guard = new CoordinatorGuard();
    const stop = vi.fn(),
      prior = vi.fn(),
      valid = vi.fn(async (_id, args) => ({
        content: [{ type: "text", text: `done:${args?.id ?? ""}` }],
        details: undefined,
      }));
    const tools = [
      {
        name: "cadence_status",
        label: "status",
        description: "status",
        parameters: Type.Object({}),
        prepareArguments: (args) =>
          guard.prepare("cadence_status", args, statusToolInput),
        execute: valid,
      },
      {
        name: "cadence_knowledge",
        label: "knowledge",
        description: "knowledge",
        parameters: Type.Object({ id: Type.Optional(Type.String()) }),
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
                arguments: index
                  ? { id: `distinct-${calls}` }
                  : calls === 2
                    ? {}
                    : { stepId: "orphan" },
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
