import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
  ROUTE_REFUSALS,
  RouteSession,
  routeCheckClient,
} from "../src/route-session.ts";

import { routeFailureText } from "../src/service/workflow-controller.ts";
import { runProcess } from "../src/subagent-process.ts";
import type { WorkerPublicRequest } from "../src/worker-public.ts";
import { createRouteTool } from "../src/worker-toolkit.ts";

const task = (id: string) => ({
  id,
  title: "Implement",
  instructions: "Change src/a.ts",
  writes: ["src/a.ts"],
});
// The public SDK emits start/end even for validation failures before execute.
async function call(
  session: RouteSession,
  tool: ReturnType<typeof createRouteTool>,
  args: Record<string, unknown>,
) {
  const event = { toolName: tool.name, toolCallId: "call" };
  session.observe({ type: "tool_execution_start", ...event, args });
  try {
    const parameters = validateToolArguments(tool, {
      type: "toolCall",
      id: "call",
      name: tool.name,
      arguments: tool.prepareArguments!(args) as Parameters<
        typeof validateToolArguments
      >[1]["arguments"],
    });
    const result = await tool.execute(
      "call",
      parameters,
      undefined,
      undefined,
      {} as never,
    );
    session.observe({
      type: "tool_execution_end",
      ...event,
      result,
      isError: false,
    });
    return result.details;
  } catch (e) {
    session.observe({
      type: "tool_execution_end",
      ...event,
      result: { content: [{ type: "text", text: (e as Error).message }] },
      isError: true,
    });
  }
}

it("names SDK refusals before execute, without echoing the input, and counts the same task across reordering", async () => {
  const check = vi.fn(async () => {});
  const tool = createRouteTool([], check);
  const session = new RouteSession([]);
  for (let i = 0; i < ROUTE_REFUSALS.consecutive; i++) {
    const invalid = {
      ...task("a"),
      instructions: "private draft text",
      writes: [],
    };
    const tasks = i % 2 ? [task("b"), invalid] : [invalid, task("b")];
    await call(session, tool, { tasks, reason: `different commentary ${i}` });
    session.observe({
      type: "tool_execution_end",
      toolName: "read",
      toolCallId: "unrelated",
      result: {},
      isError: false,
    });
  }
  expect(check).not.toHaveBeenCalled();
  expect(session.stop).toContain("3 consecutive matching refusals");
  expect(session.stop).toContain("writes");
  expect(session.stop).not.toContain("private draft text");
  expect(session.correction()).toBeUndefined();
});

it("distinguishes different acceptance errors while correcting the same task", async () => {
  const session = new RouteSession([]);
  const tool = createRouteTool();
  const red = {
    description: "reproduce mismatch",
    command: ["node", "probe.mjs"],
    outputAssertions: { mustMatch: ["expected 2"] },
  };
  const greenCriteria = { description: "sum is 2", command: "node test.mjs" };
  for (const [redBaseline, field] of [
    [{ ...red, expectedExitCode: 0 }, "expectedExitCode"],
    [
      { ...red, outputAssertions: { mustMatch: [".*"] } },
      "outputAssertions.mustMatch",
    ],
    [{ ...red, command: ["node", "x".repeat(4096)] }, "command"],
  ] as const) {
    await call(session, tool, {
      tasks: [{ ...task("sum"), acceptance: { redBaseline, greenCriteria } }],
    });
    const message = session.correction();
    expect(message).toContain(`tasks[0].acceptance.redBaseline.${field}`);
    expect(message).not.toContain("probe.mjs");
  }
  const fixed = {
    tasks: [
      { ...task("sum"), acceptance: { redBaseline: red, greenCriteria } },
    ],
  };
  expect(await call(session, tool, fixed)).toEqual(fixed);
  expect(session.stop).toBe("");
});

it("counts a repeated list-limit violation even if the oversize count changes", async () => {
  const session = new RouteSession([]);
  const tool = createRouteTool();
  for (const length of [70, 69, 68]) {
    await call(session, tool, {
      tasks: [
        {
          ...task("core"),
          protectedTestPaths: Array.from({ length }, (_, i) => `tests/${i}.js`),
        },
      ],
    });
  }
  expect(session.stop).toContain("3 consecutive matching refusals");
  expect(session.stop).toContain("protectedTestPaths");
});

it("distinguishes silence from refusal and corrects an owner objection in the same session", async () => {
  const session = new RouteSession(["private-literal"]);
  expect(session.correction()).toContain("complete route");
  const check = vi.fn(async (text: string) => {
    if (text.includes("linked/file"))
      throw Error("writes overlap managed link private-literal");
  });
  const tool = createRouteTool([], check);
  const good = { tasks: [task("core")] };
  await call(session, tool, {
    tasks: [{ ...task("core"), writes: ["linked/file"] }],
  });
  expect(session.correction()).toContain(
    "writes overlap managed link [redacted]",
  );
  expect(await call(session, tool, good)).toEqual(good);
  expect(session.correction()).toBeUndefined();
  expect(session.stop).toBe("");
  // A subsequent rejected replacement is not permission to use the prior success.
  await call(session, tool, { tasks: [] });
  expect(session.correction()).toContain("refused");
  expect(session.correction()).toBeUndefined();
  expect(session.stop).toContain("No corrected route");
});

it("bounds alternating submission failures and gives only one reminder for a missing call", async () => {
  const tool = createRouteTool();
  const empty = new RouteSession([]);
  expect(empty.correction()).toBeTruthy();
  expect(empty.correction()).toBeUndefined();
  expect(empty.stop).toContain("No cadence_route call");
  const session = new RouteSession([]);
  for (let i = 0; i < ROUTE_REFUSALS.total; i++) {
    expect(session.stop).toBe("");
    await call(session, tool, i % 2 ? { tasks: [] } : { action: "blocked" });
  }
  expect(session.stop).toContain(`${ROUTE_REFUSALS.total} refused`);
});

it("keeps auth replies separate and joins cancellation or disconnect without a replay", async () => {
  const channel = Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn(),
  });
  const lost = vi.fn();
  const check = routeCheckClient(channel as unknown as NodeJS.Process, lost);
  const first = check("{}");
  channel.emit("message", { kind: "auth", id: 1 });
  channel.emit("message", {
    kind: "route-check",
    id: 1,
    objection: "invalid path",
  });
  await expect(first).rejects.toThrow("invalid path");
  const valid = check("{}");
  channel.emit("message", { kind: "route-check", id: 2, objection: null });
  await expect(valid).resolves.toBeUndefined();
  const abort = new AbortController();
  const canceled = check("{}", abort.signal);
  abort.abort();
  await expect(canceled).rejects.toThrow("canceled");
  expect(lost).not.toHaveBeenCalled();
  const pending = check("{}");
  channel.emit("disconnect");
  await expect(pending).rejects.toThrow("unavailable");
  expect(lost).toHaveBeenCalledTimes(1);
  expect(
    channel.listenerCount("message") + channel.listenerCount("disconnect"),
  ).toBe(0);
  expect(channel.send).toHaveBeenCalledTimes(4);
});

it("checks a corrected route over one private worker channel, without granting coordinator access", async () => {
  const check = vi.fn(async (text: string) =>
    text === "bad" ? "ignored path private-literal" : null,
  );
  const spec = {
    command: process.execPath,
    args: [
      "--input-type=module",
      "-e",
      `
      import { routeCheckClient } from ${JSON.stringify(new URL("../src/route-session.ts", import.meta.url).href)};
      const check = routeCheckClient(process, () => { process.exitCode = 1 });
      try { await check("bad") } catch(e) { console.log(e.message) }
      await check("good");
      console.log("checked"); process.disconnect();`,
    ],
    cwd: tmpdir(),
    signal: new AbortController().signal,
    timeoutMs: 5000,
    secrets: ["private-literal"],
    onRouteCheck: check,
  };
  expect(() => runProcess(spec)).toThrow("Invalid route check channel");
  const expectedRequest = { purpose: "plan" } as WorkerPublicRequest;
  expect(() =>
    runProcess({ ...spec, expectedRequest, onCoordinator: async () => null }),
  ).toThrow("Invalid route check channel");
  const result = await runProcess({ ...spec, expectedRequest });
  expect(result.outcome, result.output).toBe("completed");
  expect(result.output).toContain("ignored path [redacted]");
  expect(result.output).toContain("checked");
  expect(check.mock.calls.map(([text]) => text)).toEqual(["bad", "good"]);
});

it("requires a settled native diagnostic to classify a planning failure", () => {
  const diag = {
    outcome: "failed",
    stage: "prompt",
    class: "route-not-accepted",
    cleanupSettled: true,
    cleanupFailures: 0,
    routeNotice: "No corrected route submitted",
  };
  expect(routeFailureText(JSON.stringify(diag))).toBe(diag.routeNotice);
  for (const patch of [
    { cleanupFailures: 1 },
    { cleanupSettled: false },
    { class: "sdk-failure" },
    { outcome: "canceled" },
  ])
    expect(
      routeFailureText(JSON.stringify({ ...diag, ...patch })),
    ).toBeUndefined();
});
