/** Structured readonly submissions: the SDK refuses a malformed call in-session
 * with the field at fault, the tool serializes what it accepts, and the owner's
 * contract remains the gate. The schema's bounds are pinned to the contract's. */
import { randomUUID } from "node:crypto";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { WORKFLOW_LIMITS } from "../src/service/contracts/workflow.ts";
import {
  decodeRecoveryDecision,
  decodeRoutePlan,
  InvalidRoute,
  RECOVERY_BYTES,
  ROUTE_PLAN_BYTES,
} from "../src/service/workflow-controller.ts";
import { WorkflowTranscript } from "../src/service/workflow-report.ts";
import { sanitizedJsonChunks } from "../src/worker-redaction.ts";
import {
  createSubmissionTools,
  RECOVERY_PARAMETERS,
  ROUTE_PLAN_PARAMETERS,
  SUBMISSION_LIMITS,
} from "../src/worker-toolkit.ts";
import { frame } from "./helpers/capture-frames.ts";

const [route, recovery] = createSubmissionTools();
const acceptance = (...ids) =>
  [null, ...ids].map((task) => ({
    task,
    check: "fixture",
    inputs: [],
    expectation: "fixture passes",
  }));
const task = (id, extra = {}) => ({
  id,
  title: "Title",
  instructions: "Instructions",
  writes: ["src/a.ts"],
  ...extra,
});
const call = (tool, args, argumentsError) =>
  validateToolArguments(tool, {
    type: "toolCall",
    id: "call",
    name: tool.name,
    arguments: args,
    ...(argumentsError ? { argumentsError } : {}),
  });

const submitRoute = async (args) =>
  route.execute("c", call(route, route.prepareArguments(args)));

it("the three shapes that ended a real delivery are refused in-session with the field at fault", () => {
  // supportingReads: has 20 entries; at most 16 — a cold re-ask before, one turn now.
  expect(() =>
    call(route, {
      tasks: [task("a")],
      supportingReads: Array.from({ length: 20 }, (_, i) => ({
        path: `src/f${i}.ts`,
        reason: "Why",
      })),
    }),
  ).toThrow(/supportingReads.*at most 16/);
  // A task ID with uppercase letters, used as a worktree name.
  expect(() =>
    call(route, { tasks: [task("command-port-commandId-type")] }),
  ).toThrow(/tasks\.0\.id.*\^\[a-z\]\[a-z0-9-\]/);
  // A provider that could not parse the arguments JSON at all.
  expect(() => call(route, {}, "Unexpected token '}': not valid JSON")).toThrow(
    /Invalid arguments for tool "cadence_route"/,
  );
  expect(() => call(route, { tasks: [task("a")], command: "skip" })).toThrow(
    /command: unknown field/,
  );
  // What the schema admits, the tool passes through untouched.
  const plan = {
    tasks: [
      task("core", {
        reads: [{ research: randomUUID(), reason: "Prior" }],
      }),
    ],
    supportingReads: [
      { path: "AGENTS.md", section: "Development", reason: "Rules" },
    ],
    documents: ["docs/guide.md"],
  };
  expect(call(route, plan)).toEqual(plan);
});

it("the SDK distinguishes a named acceptance case from an approved command", () => {
  const probe = {
    task: null,
    expectation: "CLI output at the boundary",
    inputs: [],
  };
  const named = {
    ...probe,
    runner: "node",
    file: "test/cli.test.mjs",
    name: "boundary",
    red: "unexpected output",
  };
  const command = { ...probe, check: "CLI output" };
  for (const row of [named, command]) {
    const input = { tasks: [task("core")], required: [row] };
    expect(call(route, input)).toEqual(input);
  }
  expect(() =>
    call(route, { required: [{ ...named, check: "CLI output" }] }),
  ).toThrow();
  expect(() => call(route, { required: [probe] })).toThrow();
});

it("canonicalizes only blank red placeholders before SDK coercion, preflight and capture", async () => {
  const checked = [];
  const [tool] = createSubmissionTools([], async (text) => {
    checked.push(text);
  });
  const named = {
    task: null,
    runner: "vitest",
    file: "test/web/scroll.test.tsx",
    config: "web/vitest.config.ts",
    name: "keeps position",
    expectation: "scroll position is stable",
    inputs: [],
    outcomes: ["O2"],
  };
  const behavior = {
    ...named,
    name: "counts one sweep",
    outcomes: ["O1"],
    red: "  scanned twice  ",
  };
  const expected = {
    tasks: [task("scroll")],
    required: [behavior, { ...behavior, task: "scroll" }, named],
  };
  for (const red of ["", "  ", null, undefined]) {
    const raw = {
      ...expected,
      required: [behavior, { ...behavior, task: "scroll" }, { ...named, red }],
    };
    const args = call(tool, tool.prepareArguments(raw));
    const result = await tool.execute("case", args);
    expect(result.details).toStrictEqual(expected);
    expect(JSON.parse(checked.at(-1))).toStrictEqual(expected);
    expect(decodeRoutePlan(checked.at(-1)).required).toStrictEqual(
      expected.required,
    );
    expect(raw.required[2].red).toBe(red);
  }
  for (const red of [false, 0, [], "字".repeat(171)]) {
    expect(() =>
      tool.prepareArguments({ required: [{ ...named, red }] }),
    ).toThrow("required[0].red");
  }
  expect(checked).toHaveLength(4);
});

it("what the tool accepts, the owner decodes: the tool's structured details are the submission", async () => {
  const investigation = randomUUID();
  const plan = {
    required: acceptance("core", "tests"),
    tasks: [
      task("core", {
        after: [],
        reads: [{ research: investigation, reason: "Prior evidence" }],
      }),
      task("tests", { after: ["core"] }),
    ],
    supportingReads: [{ path: "AGENTS.md", reason: "House rules" }],
    documents: ["docs/guide.md"],
  };
  const accepted = call(route, plan);
  const result = await route.execute("c", accepted);
  expect(result.details).toEqual(plan);
  const submission = JSON.stringify(result.details);
  expect(
    decodeRoutePlan(submission, {
      agreementDocuments: [],
      buildOutputs: [],
    }).tasks.map((t) => t.id),
  ).toEqual(["core", "tests"]);
  // An explicit "plan" action is the same plan: the schema allows it, the
  // tool accepts it and the owner decodes it, so no objection loop starts.
  const explicit = {
    action: "plan",
    tasks: [task("core")],
    required: acceptance("core"),
  };
  const explicitResult = await route.execute("c", call(route, explicit));
  expect(explicitResult.details).toEqual(explicit);
  expect(decodeRoutePlan(JSON.stringify(explicitResult.details)).action).toBe(
    "plan",
  );
  const blocked = await route.execute("c", {
    action: "blocked",
    reason: "Immutable public API",
  });
  expect(decodeRoutePlan(JSON.stringify(blocked.details))).toMatchObject({
    action: "blocked",
    reason: "Immutable public API",
  });
});

it("a planning explanation never changes the submitted route or its reading reasons", async () => {
  const body = {
    tasks: [task("core", { reads: [{ path: "a.md", reason: "Task rules" }] })],
    required: acceptance("core"),
    supportingReads: [
      { research: randomUUID(), reason: "Supporting evidence" },
    ],
    documents: [],
  };
  for (const plan of [body, { ...body, action: "plan" }]) {
    const baseline = await submitRoute(plan);
    for (const reason of ["先实现，再验证", "plan", "", null]) {
      const input = { ...plan, reason };
      const result = await submitRoute(input);
      expect(result).toEqual(baseline);
      expect(result.details).toEqual(plan);
      expect(decodeRoutePlan(JSON.stringify(result.details))).toEqual(
        decodeRoutePlan(JSON.stringify(plan)),
      );
      expect(input.reason).toBe(reason);
    }
  }
});

it("ignores only bounded plan commentary, never a conflicting action or invalid work", async () => {
  const plan = { tasks: [task("a")], reason: "A note, not authority" };
  for (const [input, field] of [
    [{ ...plan, reason: 42 }, "route.reason"],
    [{ ...plan, reason: "字".repeat(1400) }, "route.reason"],
    [{ ...plan, reason: "invalid\u202econtrol" }, "route.reason"],
    [{ ...plan, action: "blocked" }, "tasks"],
    [{ action: "blocked", reason: " " }, "route.reason"],
    [{ reason: "Blocked?" }, "route.tasks"],
    [{ ...plan, reasonTypo: "note" }, "reasonTypo"],
    [{ ...plan, tasks: [task("a", { after: ["a"] })] }, "cycle"],
    [{ ...plan, tasks: [task("a", { writes: ["../outside"] })] }, "writes"],
    [{ ...plan, supportingReads: [{ path: "a.md" }] }, "reason"],
  ])
    await expect(submitRoute(input)).rejects.toThrow(field);

  // The route would fit after dropping the explanation. Bound the whole call first.
  const tasks = Array.from({ length: 8 }, (_, i) =>
    task(`t${i}`, { instructions: "a".repeat(8000) }),
  );
  expect(Buffer.byteLength(JSON.stringify({ tasks }))).toBeLessThan(
    ROUTE_PLAN_BYTES,
  );
  await expect(
    submitRoute({ tasks, reason: "a".repeat(SUBMISSION_LIMITS.routeReason) }),
  ).rejects.toThrow(`exceeds ${ROUTE_PLAN_BYTES} bytes`);
});

it("the route schema states the bounds the owner contract enforces", () => {
  const props = ROUTE_PLAN_PARAMETERS.properties;
  expect(props.tasks.maxItems).toBe(WORKFLOW_LIMITS.tasks);
  expect(props.supportingReads.maxItems).toBe(SUBMISSION_LIMITS.readings);
  expect(props.documents.maxItems).toBe(SUBMISSION_LIMITS.documents);
  const taskProps = props.tasks.items.properties;
  expect(taskProps.writes.maxItems).toBe(SUBMISSION_LIMITS.writes);
  expect(taskProps.id.pattern).toBe(
    `^[a-z][a-z0-9-]{0,${SUBMISSION_LIMITS.idLength - 1}}$`,
  );
  expect(taskProps.title.maxLength).toBe(SUBMISSION_LIMITS.title);
  expect(taskProps.instructions.maxLength).toBe(SUBMISSION_LIMITS.instructions);
  expect(SUBMISSION_LIMITS.routeBytes).toBe(ROUTE_PLAN_BYTES);
  // The contract refuses exactly these; the model sees them before calling.
  const many = (n) => Array.from({ length: n }, (_, i) => task(`t${i}`));
  expect(() => decodeRoutePlan(JSON.stringify({ tasks: many(17) }))).toThrow(
    InvalidRoute,
  );
  expect(() =>
    decodeRoutePlan(
      JSON.stringify({
        tasks: [task("a")],
        supportingReads: Array.from({ length: 17 }, () => ({
          path: "src/a.ts",
          reason: "Why",
        })),
      }),
    ),
  ).toThrow(/at most 16/);
  expect(() =>
    decodeRoutePlan(JSON.stringify({ tasks: [task("a".repeat(49))] })),
  ).toThrow(/at most 48 characters/);
  expect(() =>
    decodeRoutePlan(
      JSON.stringify({
        tasks: [task("a", { instructions: "x".repeat(8193) })],
      }),
    ),
  ).toThrow(/8192/);
});

it("the recovery schema states the bounds the owner contract enforces", () => {
  const props = RECOVERY_PARAMETERS.properties;
  expect(props.evidence.maxItems).toBe(SUBMISSION_LIMITS.evidence);
  expect(props.evidence.items.maxLength).toBe(SUBMISSION_LIMITS.evidenceId);
  expect(props.scope.maxItems).toBe(SUBMISSION_LIMITS.scope);
  expect(props.work.maxItems).toBe(SUBMISSION_LIMITS.work);
  expect(props.cause.maxLength).toBe(SUBMISSION_LIMITS.cause);
  expect(props.strategy.maxLength).toBe(SUBMISSION_LIMITS.strategy);
  expect(SUBMISSION_LIMITS.recoveryBytes).toBe(RECOVERY_BYTES);
  const routeObject = props.route.anyOf[1];
  expect(routeObject.properties.drop.maxItems).toBe(WORKFLOW_LIMITS.route);
  expect(routeObject.properties.add.maxItems).toBe(WORKFLOW_LIMITS.tasks);
  expect(props).not.toHaveProperty("deviation");
  expect(props.blocker.anyOf.map((b) => b.const ?? b.type)).toEqual([
    "null",
    "model",
    "authentication",
    "storage",
    "installation",
    "tool",
  ]);
  const step = `step-${randomUUID()}`;
  const decision = {
    action: "continue",
    cause: "Cause",
    evidence: [step],
    strategy: "Strategy",
    work: [{ title: "Repair", instructions: "Fix", writes: ["src/a.ts"] }],
  };
  const bounds = {
    scope: ["src"],
    evidence: [step],
    floor: "repair",
    checks: [],
  };
  expect(call(recovery, decision)).toEqual(decision);
  expect(
    decodeRecoveryDecision(JSON.stringify(decision), bounds),
  ).toMatchObject({ action: "continue", level: "repair" });
  expect(() =>
    call(recovery, {
      ...decision,
      evidence: Array.from({ length: 33 }, () => step),
    }),
  ).toThrow(/evidence.*at most 32/);
  expect(() => call(recovery, { ...decision, blocker: "model" })).not.toThrow();
  expect(() => call(recovery, { ...decision, level: "retry" })).toThrow(
    /level/,
  );
  // A route revision that only drops a waiting assignment may pass add: [].
  expect(
    call(recovery, {
      ...decision,
      level: "replan",
      route: { drop: ["old"], add: [] },
    }),
  ).toMatchObject({ route: { drop: ["old"], add: [] } });
});

it("structured tool details survive capture sanitization when instructions quote auth/token text", async () => {
  const emptyTurn = () => ({
    id: randomUUID(),
    epoch: randomUUID(),
    status: "running",
    items: [],
    notice: "",
    omitted: { thinking: false, media: false, other: false },
  });
  const feed = (toolName, result) => {
    const envelope = [
      ...sanitizedJsonChunks(
        { content: result.content, details: result.details },
        [],
        () => ({ grow() {}, release() {} }),
      ),
    ].join("");
    const recorder = new WorkflowTranscript(emptyTurn(), () => []);
    const callId = randomUUID(),
      detailId = randomUUID();
    for (const event of [
      { kind: "tool-start", callId, name: toolName },
      {
        kind: "detail-begin",
        detailId,
        descriptor: {
          owner: { kind: "tool", callId, stage: "result" },
          field: "tool-result",
          encoding: "canonical-json",
        },
      },
      { kind: "detail-chunk", detailId, text: envelope },
      { kind: "detail-end", detailId },
      { kind: "tool-end", callId, name: toolName, isError: false },
    ])
      recorder.accept(frame(event));
    return recorder.submission(toolName);
  };
  const routeResult = await route.execute("c1", {
    required: acceptance("auth"),
    tasks: [
      {
        id: "auth",
        title: "Fix bearer auth",
        instructions:
          'Reject header when token="abc" or Authorization: "Bearer xyz" fails',
        writes: ["src/auth.ts"],
      },
    ],
  });
  const retainedRoute = feed("cadence_route", routeResult);
  expect(retainedRoute).toBeDefined();
  expect(decodeRoutePlan(retainedRoute).tasks[0].id).toBe("auth");

  const recResult = await recovery.execute("c2", {
    action: "continue",
    cause: 'Parser failed on token="abc"',
    evidence: ["step-1"],
    strategy: 'Handle Authorization: "Bearer xyz"',
    work: [
      {
        title: "Repair parser",
        instructions: 'Parse secret="x" safely',
        writes: ["src/auth.ts"],
      },
    ],
  });
  const retainedRec = feed("cadence_recovery", recResult);
  expect(retainedRec).toBeDefined();
  expect(
    decodeRecoveryDecision(retainedRec, {
      scope: ["src/auth.ts"],
      evidence: ["step-1"],
      floor: "repair",
      checks: [],
    }).action,
  ).toBe("continue");
});

it("prepareArguments strips optional null placeholders before SDK coercion on route and recovery tools", async () => {
  const investigation = randomUUID();
  const rawRoute = {
    required: acceptance("core"),
    action: null,
    reason: null,
    tasks: [
      {
        id: "core",
        title: "Core fix",
        instructions: "Fix core",
        writes: ["src/a.ts"],
        after: null,
        reads: [
          {
            path: "AGENTS.md",
            section: null,
            research: null,
            reason: "House rules",
          },
          {
            path: null,
            research: investigation,
            section: null,
            reason: "Prior research",
          },
        ],
      },
    ],
    supportingReads: [{ path: "src/a.ts", section: null, reason: "Target" }],
    documents: null,
  };
  const preparedRoute = route.prepareArguments(rawRoute);
  const validatedRoute = call(route, preparedRoute);
  expect(validatedRoute.tasks[0].reads[0]).toEqual({
    path: "AGENTS.md",
    reason: "House rules",
  });
  expect(validatedRoute.tasks[0].reads[1]).toEqual({
    research: investigation,
    reason: "Prior research",
  });
  expect(validatedRoute.supportingReads[0]).toEqual({
    path: "src/a.ts",
    reason: "Target",
  });
  const routeRes = await route.execute("c-null-route", rawRoute);
  expect(
    decodeRoutePlan(JSON.stringify(routeRes.details)).tasks[0].reads,
  ).toEqual([
    { path: "AGENTS.md", reason: "House rules" },
    { research: investigation, reason: "Prior research" },
  ]);

  const step = `step-${randomUUID()}`;
  const rawRecovery = {
    action: "continue",
    level: "replan",
    cause: "Missing dep",
    evidence: [step],
    strategy: "Deliver closest alternative",
    work: [{ title: "Adjust", instructions: "Update a", writes: ["src/a.ts"] }],
    scope: null,
    route: {
      drop: null,
      add: [
        {
          id: "follow-up",
          title: "Follow up",
          instructions: "Finish follow up",
          writes: ["src/b.ts"],
          after: null,
        },
      ],
    },
    deviation: null,
    blocker: null,
    completesStage: null,
  };
  const preparedRecovery = recovery.prepareArguments(rawRecovery);
  const validatedRecovery = call(recovery, preparedRecovery);
  expect(validatedRecovery.route).toEqual({
    add: [
      {
        id: "follow-up",
        title: "Follow up",
        instructions: "Finish follow up",
        writes: ["src/b.ts"],
        after: [],
      },
    ],
  });
  expect(validatedRecovery).not.toHaveProperty("deviation");
  const recRes = await recovery.execute("c-null-rec", rawRecovery);
  expect(
    decodeRecoveryDecision(JSON.stringify(recRes.details), {
      scope: ["src/a.ts", "src/b.ts"],
      evidence: [step],
      floor: "repair",
      checks: [],
      route: {
        tasks: [
          {
            id: "pending",
            title: "Pending",
            after: [],
            state: "queued",
          },
        ],
      },
    }).level,
  ).toBe("replan");
});

it("the only structured planning tools are route and recovery", () => {
  expect(createSubmissionTools().map((t) => t.name)).toEqual([
    "cadence_route",
    "cadence_recovery",
  ]);
});
