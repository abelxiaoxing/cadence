import { readFileSync } from "node:fs";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { PLAN_PARAMETERS } from "../src/coordinator-tools.ts";
import { decodeRoutePlan } from "../src/service/workflow-controller.ts";
import {
  createRouteTool,
  REPORT_PARAMETERS,
  ROUTE_PLAN_PARAMETERS,
} from "../src/worker-toolkit.ts";

it("caps the model-facing schema and profile bytes independently", () => {
  for (const [schema, budget] of [
    [PLAN_PARAMETERS, 4300],
    [ROUTE_PLAN_PARAMETERS, 1500],
    [REPORT_PARAMETERS, 500],
  ])
    expect(Buffer.byteLength(JSON.stringify(schema))).toBeLessThanOrEqual(
      budget,
    );
  for (const [name, budget] of [
    ["implementation-worker", 2048],
    ["route-planner", 1536],
  ])
    expect(readFileSync(`agents/${name}.md`).length).toBeLessThanOrEqual(
      budget,
    );
  expect(PLAN_PARAMETERS.properties).not.toHaveProperty("tasks");
  expect(PLAN_PARAMETERS.properties).not.toHaveProperty("testFile");
});

const task = {
  id: "core",
  title: "Core",
  instructions: "Implement",
  writes: ["core", "test/core"],
};
const route = createRouteTool();
const call = (args) =>
  validateToolArguments(route, {
    type: "toolCall",
    id: "t",
    name: route.name,
    arguments: route.prepareArguments(args),
  });
it.each([{}, { action: "plan" }])(
  "accepts planner commentary without making it part of the DAG (%o)",
  async (action) => {
    const tasks = [
      task,
      ...["cli", "web"].map((id) => ({
        ...task,
        id,
        writes: [id],
        after: ["core"],
      })),
    ];
    const args = call({
      ...action,
      tasks,
      reason:
        "Core first, then parallel consumers. Run checks only after full integration.",
    });
    const checked = [];
    const tool = createRouteTool([], async (text) => {
      checked.push(JSON.parse(text));
    });
    const result = await tool.execute("t", args);
    expect(result.details).toEqual({ ...action, tasks });
    expect(checked).toEqual([result.details]);
    expect(decodeRoutePlan(JSON.stringify(args))).toEqual(
      decodeRoutePlan(JSON.stringify({ tasks })),
    );
  },
);
it("names the oversized list, invalid task field and ineffective protected glob instead of blaming JSON", async () => {
  const paths = Array.from({ length: 65 }, (_, i) => `tests/${i}.js`);
  await expect(
    route.execute("t", { tasks: [task], protectedTestPaths: paths }),
  ).rejects.toThrow(/protectedTestPaths:.*64/);
  await expect(
    route.execute("t", { tasks: [{ ...task, writes: ["src/"] }] }),
  ).rejects.toThrow(/tasks\[0\]\.writes\[0\]/);
  await expect(
    route.execute("t", { tasks: [{ ...task, invented: true }] }),
  ).rejects.toThrow(/tasks\[0\]/);
  await expect(
    route.execute("t", { tasks: [task], hotspots: [".cadence/config.json"] }),
  ).rejects.toThrow(/hotspots\[0\].*managed/);
  await expect(
    route.execute("t", { tasks: [task], protectedTestPaths: ["tests/mp_*"] }),
  ).rejects.toThrow(/protectedTestPaths\[0\].*literal/);
  const accepted = await route.execute(
    "t",
    call({ tasks: [task], protectedTestPaths: paths.slice(1) }),
  );
  expect(accepted.details.protectedTestPaths).toEqual(paths.slice(1));
});

it.each([0, 1])(
  "removes an empty optional red probe but rejects invalid real probes (placeholder %i)",
  async (expectedExitCode) => {
    const greenCriteria = { command: "node test/sum.mjs" };
    const empty = {
      description: "",
      command: [],
      expectedExitCode,
      outputAssertions: { mustMatch: [], mustNotMatch: [] },
    };
    const result = await route.execute(
      "t",
      call({
        tasks: [{ ...task, acceptance: { greenCriteria, redBaseline: empty } }],
      }),
    );
    expect(result.details.tasks[0].acceptance).toEqual({
      greenCriteria: { ...greenCriteria, description: task.title },
    });
    const probe = {
      ...empty,
      description: "must fail",
      command: ["node", "probe.mjs"],
    };
    await expect(
      route.execute("t", {
        tasks: [{ ...task, acceptance: { greenCriteria, redBaseline: probe } }],
      }),
    ).rejects.toThrow(/redBaseline\.outputAssertions\.mustMatch/);
  },
);

it("uses only explicit task probes and keeps protection independent of optional checks", async () => {
  const protectedTestPaths = ["tests/existing.ts"];
  const minimal = {
    ...task,
    protectedTestPaths,
    acceptance: {
      greenCriteria: { command: "", description: "" },
      redBaseline: {
        command: [],
        expectedExitCode: 0,
        outputAssertions: { mustMatch: [] },
      },
    },
  };
  const accepted = await route.execute("basic", call({ tasks: [minimal] }));
  expect(accepted.details.tasks[0]).toEqual({ ...task, protectedTestPaths });
  const redBaseline = {
    command: ["node", "test/sum.mjs"],
    outputAssertions: { mustMatch: ["wrong total"] },
  };
  const withRed = await route.execute(
    "red",
    call({ tasks: [{ ...task, acceptance: { redBaseline } }] }),
  );
  expect(
    decodeRoutePlan(JSON.stringify(withRed.details)).tasks[0].acceptance,
  ).toEqual({
    greenCriteria: { description: task.title },
    redBaseline: { ...redBaseline, description: task.title },
  });
  expect(() =>
    call({
      tasks: [
        {
          ...task,
          acceptance: {
            redBaseline: { outputAssertions: redBaseline.outputAssertions },
          },
        },
      ],
    }),
  ).toThrow(/command/);
});

it("names invalid route fields without interpreting commentary as a blocker or a task", async () => {
  await expect(
    route.execute("t", {
      action: "blocked",
      tasks: [task],
      reason: "cannot proceed",
    }),
  ).rejects.toThrow(/tasks/);
  await expect(route.execute("t", { action: "blocked" })).rejects.toThrow(
    /reason/,
  );
  await expect(
    route.execute("t", { action: "plan", reason: "explanation only" }),
  ).rejects.toThrow(/tasks/);
  for (const reason of [{}, "x".repeat(4097)])
    await expect(route.execute("t", { tasks: [task], reason })).rejects.toThrow(
      /reason/,
    );
  await expect(
    route.execute("t", { tasks: [task], reason: "context", checks: ["true"] }),
  ).rejects.toThrow();
});
it("accepts only a complete DAG or an explicit block; no model-supplied acceptance or approval", async () => {
  const tasks = [task, { ...task, id: "web", after: ["core"] }];
  const args = call({ tasks, reason: null });
  const result = await route.execute("t", args);
  expect(
    decodeRoutePlan(JSON.stringify(result.details)).tasks[1].after,
  ).toEqual(["core"]);
  const blocked = await route.execute(
    "b",
    call({ action: "blocked", reason: "External requirement" }),
  );
  expect(blocked.details).toEqual({
    action: "blocked",
    reason: "External requirement",
  });
  for (const invalid of [
    { tasks, required: [] },
    { tasks, supportingReads: [] },
    { tasks, documents: [] },
    { tasks: [] },
    { action: "blocked", tasks, reason: "x" },
    { action: "blocked" },
    { tasks: [task, task] },
    ...[
      ".env",
      ".git/config",
      "../escape",
      "auth.json",
      ".cadence/private",
    ].map((path) => ({ tasks: [{ ...task, writes: [path] }] })),
    { tasks: [{ ...task, after: ["core"] }] },
    { tasks: [{ ...task, after: ["missing"] }] },
    { tasks: [{ ...task, reads: [] }] },
  ])
    expect(() => decodeRoutePlan(JSON.stringify(invalid))).toThrow();
  await expect(
    route.execute("t", {
      tasks: [{ ...task, instructions: "a".repeat(65536) }],
    }),
  ).rejects.toThrow(/64 KiB/);
});
