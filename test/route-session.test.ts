import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
  ROUTE_REFUSALS,
  RouteSession,
  routeCheckClient,
} from "../src/route-session.ts";
import { bindOutcomes } from "../src/service/workflow-acceptance.ts";
import {
  decodeRoutePlan,
  routeFailureText,
} from "../src/service/workflow-controller.ts";
import { runProcess } from "../src/subagent-process.ts";
import type { WorkerPublicRequest } from "../src/worker-public.ts";
import { createSubmissionTools } from "../src/worker-toolkit.ts";
import { plan } from "./helpers/workflow-plan.ts";

const task = (id: string) => ({
  id,
  title: "Implement",
  instructions: "Change src/a.ts",
  writes: ["src/a.ts"],
});
// The public SDK emits start/end even for validation failures before execute.
async function call(
  session: RouteSession,
  tool: ReturnType<typeof createSubmissionTools>[number],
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
  const [tool] = createSubmissionTools([], check);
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

it("distinguishes silence from refusal and corrects an owner objection in the same session", async () => {
  const session = new RouteSession(["private-literal"]);
  expect(session.correction()).toContain("complete route");
  const check = vi.fn(async (text: string) => {
    if (text.includes("linked/file"))
      throw Error("writes overlap managed link private-literal");
  });
  const [tool] = createSubmissionTools([], check);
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

it("retains a Node planner's tsconfig as a protected input, never a test runner argument", async () => {
  const tasks = [task("a")];
  const entry = {
    runner: "node",
    file: "history.test.ts",
    name: "first unique",
    expectation: "stop at limit",
    inputs: [],
    red: "extra reads",
  };
  const submit = async (config: unknown) => {
    const session = new RouteSession([]);
    const [tool] = createSubmissionTools([], async (text) => {
      decodeRoutePlan(text);
    });
    const route = await call(session, tool, {
      tasks,
      required: [
        { ...entry, task: "a", config },
        { ...entry, task: null, config, inputs: ["tsconfig.json"] },
      ],
    });
    if (!route) throw Error(session.correction());
    return decodeRoutePlan(JSON.stringify(route)).required;
  };
  for (const config of [
    null,
    "",
    "  ",
    "tsconfig.json",
    "lib/tsconfig.tests.json",
  ]) {
    const [a, integrated] = await submit(config);
    expect(a.config).toBeUndefined();
    expect(a.inputs).toEqual(config?.trim() ? [config] : []);
    expect(integrated.inputs).toEqual([
      ...new Set(["tsconfig.json", ...a.inputs]),
    ]);
  }
  await expect(submit("vitest.config.ts")).rejects.toThrow(/config.*Vitest/);
  await expect(submit("../tsconfig.json")).rejects.toThrow(/config/);
});

it("corrects ten copied cases in one refusal without dropping the green rows from a full mixed route", async () => {
  const tasks = Array.from({ length: 8 }, (_, i) => ({
    ...task(`t${i}`),
    writes: [`src/${i}.ts`],
  }));
  const agreement = {
    ...plan(),
    outcomes: [
      ...tasks.map((t) => ({ result: t.title, conditions: [] })),
      {
        result: "Keep existing behavior",
        conditions: [],
        kind: "preserve" as const,
      },
    ],
  };
  const cases = Array.from({ length: 10 }, (_, i) => ({
    task: tasks[i % 8].id,
    outcomes: [`O${(i % 8) + 1}`],
    expectation: `observable change ${i}`,
    runner: "vitest",
    file: "test/web/changes.test.tsx",
    config: "web/vitest.config.ts",
    name: `change ${i}`,
    inputs: [],
    red: `missing change ${i}`,
  }));
  const green = Array.from({ length: 12 }, (_, i) => ({
    ...cases[0],
    task: null,
    name: `existing ${i}`,
    outcomes: ["O9"],
    red: "",
  }));
  const submit = (copy: boolean) => ({
    tasks,
    required: [
      ...cases.flatMap((row) => [
        row,
        { ...row, task: null, name: copy ? row.name : `combined ${row.name}` },
      ]),
      ...green,
    ],
  });
  const session = new RouteSession([]);
  const [tool] = createSubmissionTools([], async (text) => {
    bindOutcomes(agreement, decodeRoutePlan(text).required);
  });
  await call(session, tool, submit(true));
  const reason = session.correction();
  for (let i = 1; i < 20; i += 2) expect(reason).toContain(`required[${i}]`);
  expect(reason).toMatch(/independent.*file.*name.*complete route/);
  const accepted = await call(session, tool, submit(false));
  expect(session.stop).toBe("");
  expect(session.correction()).toBeUndefined();
  const retained = bindOutcomes(
    agreement,
    decodeRoutePlan(JSON.stringify(accepted)).required,
  );
  expect(retained).toHaveLength(32);
  expect(retained.filter((p) => !p.red)).toHaveLength(12);
});

it("bounds alternating submission failures and gives only one reminder for a missing call", async () => {
  const [tool] = createSubmissionTools();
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
