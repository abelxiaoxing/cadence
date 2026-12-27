import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { CadencePreferences } from "../src/cadence-preferences.ts";
import {
  deliverParameters,
  PLAN_PARAMETERS,
  RESEARCH_PARAMETERS,
} from "../src/coordinator-tools.ts";
import {
  clearDesignInvestigations,
  decodeDesign,
  designMessage,
  newDesign,
  reviseDesign,
} from "../src/service/contracts/design.ts";
import {
  clipUnits,
  currentAgreementTerms,
  decodeHistoricalWorkflowRequest,
  decodeWorkflowPlan,
  decodeWorkflowProposal,
  decodeWorkflowRequest,
  decodeWorkflowRun,
  deliveryLabels,
  investigationId,
  isArchivedPlan,
  isHistoricalTestFirst,
  readableWorkflowPlan,
  readStoredPlan,
  recordedInvestigations,
  researchInput,
  WORKFLOW_LIMITS,
  WorkflowInputError,
  workflowBuildPaths,
  workflowContext,
  workflowCovers,
  workflowOrder,
  workflowPlanInput,
  workflowWrites,
} from "../src/service/contracts/workflow.ts";

import {
  archivedPlans,
  plan,
  recordedPlan,
  sampleTasks,
} from "./helpers/workflow-plan.ts";

/** A plan as a model may send it: any field present, absent or of any type. */
type Draft = Record<string, unknown>;

it("keeps selected results with their own conditions in worker context and the complete agreement", () => {
  const outcomes = [
    {
      result: "Delete from archive.db at noon Europe/Paris",
      conditions: ["DBA sign-off"],
    },
    { result: "Notify staff", conditions: [] },
  ];
  const p = workflowPlanInput({ ...plan(), outcomes });
  expect(decodeWorkflowPlan(JSON.parse(JSON.stringify(p))).outcomes).toEqual(
    outcomes,
  );
  for (const view of [workflowContext(p), readableWorkflowPlan(p)])
    expect(view).toContain(
      "Delete from archive.db at noon Europe/Paris\n  - DBA sign-off\n\nO2 [behavior] Notify staff",
    );
  expect(workflowPlanInput(plan())).not.toHaveProperty("outcomes");
  expect(workflowPlanInput({ ...plan(), outcomes: [] })).toEqual(plan());
  expect(() => decodeWorkflowPlan({ ...p, outcomes: [] })).toThrow("outcomes");
  for (const [bad, field] of [
    [[{ result: "A\n  - B", conditions: [] }], "outcomes[0].result"],
    [[{ result: " ", conditions: [] }], "outcomes[0].result"],
    [[{ result: "Export" }], "conditions"],
    [
      [{ result: "Export", conditions: ["\u202eDBA"] }],
      "outcomes[0].conditions[0]",
    ],
  ] as const)
    expect(() => workflowPlanInput({ ...p, outcomes: bad })).toThrow(field);
  expect(() =>
    workflowPlanInput({
      ...p,
      outcomes: Array.from({ length: 32 }, () => ({
        result: "x".repeat(1100),
        conditions: [],
      })),
    }),
  ).toThrow("32768");
});

it("binds Pi plan outcome references without making ordinary plans omit an empty list", () => {
  const tool = {
    name: "cadence_deliver",
    description: "",
    parameters: PLAN_PARAMETERS,
  };
  const slim = validateToolArguments(tool, {
    type: "toolCall",
    id: "slim-plan",
    name: tool.name,
    arguments: {
      goal: "Improve the choice panel",
      spec: "Keep it inline.\n\n## Acceptance\n- Chat stays readable.",
      checks: [{ name: "check", command: "bun run check" }],
      delivery: "local-merge",
    },
  });
  const submittedDesign = {
    id: randomUUID(),
    revision: 1,
    choices: { surface: "Custom: inline only" },
  };
  const boundSlim = workflowPlanInput(slim, {
    answers: new Map([["surface", "Custom: inline only"]]),
    submittedDesign,
  });
  expect(boundSlim.contract?.submittedDesign).toEqual(submittedDesign);
  expect(boundSlim.outcomes).toBeUndefined();

  const row = { result: "选择面板不再遮挡聊天", conditions: ["保留键盘焦点"] };
  const draft = {
    goal: "Improve the choice panel",
    design: "Keep it inline.",
    acceptance: "Chat stays readable.",
    checks: [{ name: "check", command: "bun run check" }],
    delivery: "local-merge",
  };
  const parse = (forQuestions?: string[]) => ({
    ...draft,
    outcomes: [{ ...row, ...(forQuestions && { forQuestions }) }],
  });
  const ordinary = workflowPlanInput(parse());
  expect(ordinary.outcomes).toEqual([row]);
  expect(workflowPlanInput(parse([]))).toStrictEqual(ordinary);
  expect(() => workflowPlanInput(parse(["surface"]))).toThrow(
    /outcomes\[0\]\.forQuestions\[0\].*surface.*no submitted questions/u,
  );

  const answers = new Map([["surface", "Custom: inline only"]]);
  for (const outcomes of [undefined, null, []])
    expect(() =>
      workflowPlanInput({ ...draft, outcomes }, { answers }),
    ).toThrow("outcomes:");
  const placeholders = {
    ...draft,
    outcomes: [{ ...row, kind: null, forQuestions: null }],
  };
  expect(workflowPlanInput(placeholders)).toEqual(ordinary);
  expect(() => workflowPlanInput(placeholders, { answers })).toThrow(
    "outcomes[0].forQuestions",
  );
  expect(workflowPlanInput(parse(["surface"]), { answers }).outcomes).toEqual([
    { ...row, choices: ["Custom: inline only"] },
  ]);
  // Additional non-design outcomes may omit forQuestions once all submitted questions are covered.
  const extraRow = { result: "Keep existing tests passing", conditions: [] };
  expect(
    workflowPlanInput(
      {
        ...draft,
        outcomes: [{ ...row, forQuestions: ["surface"] }, extraRow],
      },
      { answers },
    ).outcomes,
  ).toEqual([{ ...row, choices: ["Custom: inline only"] }, extraRow]);
  for (const bad of [undefined, []])
    expect(() => workflowPlanInput(parse(bad), { answers })).toThrow(
      "outcomes[0].forQuestions:",
    );
  expect(() =>
    workflowPlanInput(parse(["surface", "surface"]), { answers }),
  ).toThrow(/forQuestions\[1\].*surface/u);
  expect(() => workflowPlanInput(parse(["other"]), { answers })).toThrow(
    /forQuestions\[0\].*other/u,
  );

  // A tool cannot supply stored choices, and the stored agreement cannot carry tool references.
  for (const extra of [{ choices: ["forged"] }, { other: true }])
    expect(() =>
      workflowPlanInput({ ...draft, outcomes: [{ ...row, ...extra }] }),
    ).toThrow("has no field");
  expect(() =>
    decodeWorkflowPlan({
      ...ordinary,
      outcomes: [{ ...row, forQuestions: [] }],
    }),
  ).toThrow('has no field "forQuestions"');
});

it("recorded routes remain readable but never supply executable assignments", () => {
  const saved = recordedPlan();
  expect(workflowOrder(saved.tasks).map((t) => t.id)).toEqual(["a", "b"]);
  expect(readStoredPlan(saved)).toEqual(saved);
  for (const mutate of [
    (p: typeof saved) => {
      p.tasks[0].after = ["b"];
      p.tasks[1].after = ["a"];
    },
    (p: typeof saved) => {
      p.tasks[1].after = ["missing"];
    },
    (p: typeof saved) => {
      p.tasks[0].writes = ["../outside"];
    },
    (p: typeof saved) => {
      p.tasks[0].writes = [".git/config"];
    },
    (p: typeof saved) => {
      p.checks = [];
    },
    (p: typeof saved) => {
      p.tasks[0].id = "a".repeat(65);
    },
  ]) {
    const p = recordedPlan();
    mutate(p);
    expect(() => readStoredPlan(p)).toThrow();
  }
  expect(workflowCovers(["src"], "src/b.txt")).toBe(true);
  expect(workflowCovers(["src"], "srcx/b.txt")).toBe(false);
});

it("invisible paths and saved long task ids cannot enter a new agreement", () => {
  for (const path of [
    "src/\u202eevil.ts",
    "src/a\u200b.ts",
    "src/\u2066x\u2069.ts",
    "src/\ufeffa.ts",
    "src/a\u2028b.ts",
  ]) {
    expect(() => decodeWorkflowPlan({ ...plan(), areas: [path] })).toThrow();
    const old = recordedPlan();
    old.tasks[0].writes = [path];
    expect(readStoredPlan(old)).toEqual(old);
  }
  const old = recordedPlan();
  old.tasks[0].id = "a".repeat(49);
  const snapshot = {
    id: randomUUID(),
    epoch: randomUUID(),
    digest: "0".repeat(64),
    observation: "1".repeat(64),
    model: {
      epoch: randomUUID(),
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
    plan: old,
    cwd: "/project",
  };
  expect(decodeWorkflowProposal(snapshot)).toEqual(snapshot);
  expect(() => decodeWorkflowPlan(old)).toThrow();
});

it("unit clipping never leaves a lone surrogate", () => {
  const value = `${"x".repeat(79)}\u{1F9EA} tail`;
  expect(clipUnits(value, 80)).toBe("x".repeat(79));
  expect(clipUnits(value, 81)).toBe(`${"x".repeat(79)}\u{1F9EA}`);
  expect(clipUnits("short", 80)).toBe("short");
  expect(() =>
    decodeWorkflowRun({
      id: "00000000-0000-4000-8000-000000000000",
      epoch: "00000000-0000-4000-8000-000000000001",
      goal: clipUnits(`${"g".repeat(319)}\u{1F600}`, 320),
      status: "running",
      phase: "planning",
      steps: [
        {
          id: `${clipUnits(value, 80)}-00000000-0000-4000-8000-000000000002`,
          kind: "planning",
          status: "running",
          text: "",
          exitCode: null,
          truncated: false,
        },
      ],
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
    }),
  ).not.toThrow();
});

it("rejected is a review verdict only; historical failures stay unchanged", () => {
  const run = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "review",
    status: "failed",
    phase: "finished",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [
      {
        id: "review",
        kind: "review",
        status: "rejected",
        text: "",
        exitCode: 0,
        truncated: false,
      },
    ],
  };
  expect(decodeWorkflowRun(run).steps[0].status).toBe("rejected");
  expect(() => decodeWorkflowRun({ ...run, status: "rejected" })).toThrow();
  run.steps[0].kind = "implementation";
  expect(() => decodeWorkflowRun(run)).toThrow();
  run.steps[0].kind = "review";
  run.steps[0].status = "failed";
  expect(decodeWorkflowRun(run).steps[0].status).toBe("failed");
});

it("automatic execution cannot manufacture human-reviewed state", () => {
  expect(() => decodeWorkflowRun({ humanReviewed: true })).toThrow();
});

it("global preferences persist only exact model choice and never silently replace corrupt files", () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-preferences-")),
    p = new CadencePreferences(root);
  expect(p.read()).toBeNull();
  const model = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions",
    thinking: "off",
  } as const;
  p.save(model);
  expect(new CadencePreferences(root).read()).toEqual(model);
  expect(readFileSync(p.path, "utf8")).not.toMatch(
    /sourceSelectionId|auth|grant/,
  );
  writeFileSync(p.path, '{"schema":"unknown"}');
  expect(() => p.save(model)).toThrow();
  expect(readFileSync(p.path, "utf8")).toBe('{"schema":"unknown"}');
});

it("preserves historical delivery terms without accepting retired fields on new requests", () => {
  const model = {
    epoch: randomUUID(),
    configRev: 1,
    accessGeneration: 1,
    catalogId: randomUUID(),
  };
  const strict = { ...plan(), verificationMode: "red-green" };
  const compatible = { ...plan(), verificationMode: "verify-green" };
  const continuation = { continueFrom: randomUUID(), amendment: "unchanged" };
  for (const input of [strict, compatible, continuation]) {
    const request = { action: "deliver", plan: input, model };
    expect(decodeHistoricalWorkflowRequest(request)).toEqual(request);
    expect(() => decodeWorkflowRequest(request)).toThrow("has no field");
  }
  for (const input of [
    plan(),
    strict,
    { ...strict, acceptanceKind: "command" },
  ]) {
    const stored = readStoredPlan(input);
    expect(stored).toEqual(input);
    expect(isHistoricalTestFirst(stored)).toBe(true);
    expect(() => currentAgreementTerms(stored)).toThrow("read-only");
  }
  for (const input of [compatible, { ...plan(), acceptanceKind: "preserve" }]) {
    const stored = readStoredPlan(input);
    expect(isHistoricalTestFirst(stored)).toBe(false);
    const current = currentAgreementTerms(stored);
    expect(isHistoricalTestFirst(readStoredPlan(current))).toBe(false);
    expect(() => workflowPlanInput(current)).toThrow("agreementVersion");
    expect(stored).toEqual(input);
  }
  expect(() => readStoredPlan({ ...strict, agreementVersion: 1 })).toThrow();
});

it("archived snapshots remain read-only on every publication route", () => {
  const current = plan();
  expect(decodeWorkflowPlan(current)).toEqual(current);
  for (const retained of archivedPlans()) {
    expect(readStoredPlan(retained)).toEqual(retained);
    expect(isArchivedPlan(retained)).toBe(true);
    expect(() => decodeWorkflowPlan(retained)).toThrow();
    expect(() =>
      decodeWorkflowRequest({
        action: "propose",
        plan: retained,
        model: {
          epoch: randomUUID(),
          configRev: 1,
          accessGeneration: 1,
          catalogId: randomUUID(),
        },
      }),
    ).toThrow();
  }
  // No retired fields are admitted on the live protocol.
  for (const mixed of [
    { ...current, repairAttempts: 2 },
    { ...current, knowledge: [] },
    { ...current, reviewReads: [] },
    { ...current, projectContext: "old context" },
    { ...current, tasks: sampleTasks() },
    { ...current, version: 8 },
  ])
    expect(() => decodeWorkflowPlan(mixed)).toThrow();
  for (const path of [
    "../secret.md",
    ".env",
    "notes.txt",
    ".cadence/project.md",
    ".cadence/knowledge/topic.md",
  ])
    expect(() =>
      decodeWorkflowPlan({ ...current, documents: [path] }),
    ).toThrow();
});

it("an agreement states assumptions, installation policy, investigations and advisory areas", () => {
  const p = plan();
  p.assumptions = "Keep the public CLI flags unchanged.";
  p.policy = { installs: true };
  p.investigations = ["0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10"];
  p.areas = ["src/service", "test/workflow-contract.test.ts"];
  p.documents = ["engineering/limits.md"];
  const decoded = decodeWorkflowPlan(p);
  expect(decoded).toEqual(p);
  const readable = readableWorkflowPlan(decoded);
  expect(readable).toContain("## Assumptions (confirmed by approval)");
  expect(readable).toContain("Keep the public CLI flags unchanged.");
  expect(readable).toContain("## Focus areas (advisory)");
  expect(readable).toContain("src/service");
  expect(readable).toContain("## Prior investigations");
  expect(readable).toContain("0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10");
  expect(readable).toContain(
    "Once admitted the service works to completion without further confirmation. The owner runs tests and checks.",
  );
  expect(readable).toContain("fixed tests");
  expect(readable).toContain(
    "Only agreed installation commands are authorized",
  );
  for (const invalid of [
    { ...p, policy: {} },
    { ...p, policy: { installs: "yes" } },
    { ...p, assumptions: undefined },
    { ...p, investigations: ["not-an-id"] },
    { ...p, areas: ["../outside"] },
    { ...p, areas: [".env"] },
    { ...p, documents: [".cadence/project.md"] },
  ])
    expect(() => decodeWorkflowPlan(invalid)).toThrow();
});

it("all agreements require every declared check; historical strict policies retain their original meaning", () => {
  const current = plan();
  expect(readableWorkflowPlan(current)).toContain(
    "no declared check may be waived",
  );
  expect(() =>
    workflowPlanInput({ ...current, policy: { strictAcceptance: false } }),
  ).toThrow("strictAcceptance");
  const historical = {
    ...current,
    version: 5,
    policy: { installs: false, strictAcceptance: true },
  };
  expect(readStoredPlan(historical)).toEqual(historical);
  expect(readableWorkflowPlan(readStoredPlan(historical))).toContain(
    '"strictAcceptance": true',
  );
});
it("new setup/check commands default to no timeout without rewriting approved explicit values", () => {
  const p = plan();
  p.setup = [{ name: "setup", command: "prepare", placement: "worktree" }];
  p.baselineChecks = [{ name: "baseline", command: "inspect" }];
  p.checks = [{ name: "verify", command: "verify" }];
  const decoded = decodeWorkflowPlan(p);
  for (const commands of [
    decoded.setup,
    decoded.baselineChecks,
    decoded.checks,
  ])
    expect(commands[0]).not.toHaveProperty("timeoutMs");
  for (const timeoutMs of [120_000, 1_200_000, 3_600_000]) {
    p.checks[0].timeoutMs = timeoutMs;
    expect(decodeWorkflowPlan(p).checks[0].timeoutMs).toBe(timeoutMs);
  }
  for (const timeoutMs of [0, -1, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    p.checks[0].timeoutMs = timeoutMs;
    expect(() => decodeWorkflowPlan(p)).toThrow();
  }
});

it("a research run carries as many independent questions as the plan needs, within its wire bound", () => {
  const request = (count: number) => ({
    action: "research",
    goal: "Map the delivery executor",
    questions: Array.from({ length: count }, (_, i) => `Question ${i + 1}`),
    model: {
      epoch: randomUUID(),
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
  });
  // How many run at once is the owner's execution limit, not this bound.
  expect(WORKFLOW_LIMITS.questions).toBe(32);
  const full = decodeWorkflowRequest(request(WORKFLOW_LIMITS.questions));
  expect(full.action === "research" && full.questions).toHaveLength(32);
  expect(() =>
    decodeWorkflowRequest(request(WORKFLOW_LIMITS.questions + 1)),
  ).toThrow();
  expect(() => decodeWorkflowRequest(request(0))).toThrow();
});

it("the tool schemas state no count, so only the service's named refusal turns a call down", () => {
  const bounds = JSON.stringify([
    RESEARCH_PARAMETERS,
    PLAN_PARAMETERS,
    deliverParameters({ continuable: true }),
  ]).match(/"(?:maxItems|minItems|maxLength|minLength|maximum|minimum)"/gu);
  expect(bounds).toBeNull();
  const planProps = (PLAN_PARAMETERS as { properties: Record<string, unknown> })
    .properties;
  expect(Object.keys(planProps).sort()).toEqual([
    "checks",
    "delivery",
    "goal",
    "installs",
    "limits",
    "spec",
  ]);
  for (const retired of [
    "tasks",
    "verificationMode",
    "amendment",
    "reviewReads",
    "investigations",
    "areas",
    "baselineChecks",
    "build",
    "links",
    "outcomes",
    "continueFrom",
  ])
    expect(planProps).not.toHaveProperty(retired);
  expect((planProps.spec as { description?: string }).description).toMatch(
    /milestones|acceptance/iu,
  );
  expect((planProps.checks as { description?: string }).description).toMatch(
    /package\.json.*bunx\/npx/u,
  );
  expect(
    researchInput({
      goal: "Map the project",
      questions: ["structure?", "flows?", "documents?", "dependencies?"],
      roots: ["/project"],
    }),
  ).toEqual({
    goal: "Map the project",
    questions: ["structure?", "flows?", "documents?", "dependencies?"],
    roots: ["/project"],
  });
  expect(() => researchInput(null)).toThrow(WorkflowInputError);
  expect(() => researchInput({ goal: "g", questions: {} })).toThrow(
    "questions: must be a list",
  );
  expect(() =>
    researchInput({
      goal: "g",
      questions: ["q"],
      roots: Array(9)
        .fill(0)
        .map((_, i) => `r${i}`),
    }),
  ).toThrow("roots: has 9 directories; at most 8");
});

it("only omitted or null investigations default to the confirmed design followed by this send", () => {
  const { investigations: _omitted, ...draft } = plan();
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const handoff = { design: [a, b], current: [b, c, a] };
  const expected = {
    ...draft,
    investigations: [a, b, c],
  };
  expect(workflowPlanInput(draft, handoff)).toEqual(expected);
  expect(
    workflowPlanInput({ ...draft, investigations: null }, handoff),
  ).toEqual(expected);
  expect(workflowPlanInput(draft).investigations).toEqual([]);
  for (const explicit of [[], [c]])
    expect(
      workflowPlanInput({ ...draft, investigations: explicit }, handoff),
    ).toEqual({
      ...draft,
      investigations: explicit,
    });
  expect(() =>
    workflowPlanInput({ ...draft, investigations: "" }, handoff),
  ).toThrow("investigations: must be a list");
  expect(() =>
    workflowPlanInput({ ...draft, investigations: [b, "research-1"] }, handoff),
  ).toThrow("investigations[1]");
  expect(() =>
    workflowPlanInput(draft, {
      current: Array.from({ length: WORKFLOW_LIMITS.questions + 1 }, () =>
        randomUUID(),
      ),
    }),
  ).toThrow("investigations: has 33 entries");
});

it("a retained completed step with no owner-recorded binding does not supply a default", () => {
  const step = {
    id: `research-1-${randomUUID()}`,
    childRunId: randomUUID(),
    kind: "research",
    status: "completed",
    text: "Historical answer",
    exitCode: 0,
    truncated: false,
  };
  const wire = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Research",
    status: "completed",
    phase: "finished",
    notice: "",
    humanReviewed: false,
    mergedCommit: null,
    steps: [step],
  };
  const legacy = decodeWorkflowRun(wire);
  expect(legacy.steps[0]).toEqual(step);
  expect(recordedInvestigations([legacy])).toEqual([]);
  expect(() =>
    decodeWorkflowRun({
      ...wire,
      steps: [{ ...step, investigation: "research-1" }],
    }),
  ).toThrow();
});

it("a draft binds only its own batch and keeps its snapshot through edits and submission", () => {
  const input = {
    questions: [
      {
        id: "shape",
        question: "Which shape?",
        options: [
          { id: "a", label: "A", cost: "Small" },
          { id: "b", label: "B", cost: "Large" },
        ],
        recommended: "a",
        reason: "Simpler",
        acceptance: "Shape is explicit",
      },
    ],
  };
  const legacy = newDesign(randomUUID(), input);
  expect(decodeDesign(legacy)).toEqual(legacy);
  const id = randomUUID();
  const draft = newDesign(randomUUID(), input, legacy, 1, [id]);
  const edited = reviseDesign(
    draft,
    [{ question: "shape", option: "b" }],
    false,
  );
  const submitted = decodeDesign(reviseDesign(edited, edited.answers, true));
  expect(submitted.investigations).toEqual([id]);
  expect(designMessage(submitted, 8192)).not.toContain(id);
  const cleared = clearDesignInvestigations(submitted);
  expect(cleared).not.toHaveProperty("investigations");
  expect({ ...cleared, investigations: [id] }).toEqual(submitted);
  expect(newDesign(randomUUID(), input, submitted)).not.toHaveProperty(
    "investigations",
  );
  expect(newDesign(randomUUID(), input, submitted, 2, [])).not.toHaveProperty(
    "investigations",
  );
  expect(() =>
    newDesign(randomUUID(), { ...input, investigations: [id] }),
  ).toThrow("has no field");
  expect(() =>
    decodeDesign({ ...legacy, investigations: ["research-1"] }),
  ).toThrow();
});

it("plan input preserves omitted vs empty links, completes defaults and names every refusal field", () => {
  const p = plan();
  const { setup: _setup, links: _links, ...partial } = p;
  const completed = workflowPlanInput(partial);
  expect(completed.links).toBeUndefined();
  expect({ ...completed, links: [] }).toEqual(p);
  expect(workflowPlanInput({ ...partial, links: [] }).links).toEqual([]);
  expect(workflowPlanInput({ ...partial, policy: null }).policy).toEqual({
    installs: false,
  });
  // Optional null fields inside setup and baselineChecks are stripped; array policy is refused.
  const withNullTimeouts = workflowPlanInput({
    ...partial,
    setup: [
      {
        name: "prep",
        command: "echo prep",
        placement: "worktree",
        timeoutMs: null,
      },
    ],
    baselineChecks: [
      {
        name: "base",
        command: "echo base",
        timeoutMs: null,
      },
    ],
  });
  expect(withNullTimeouts.setup).toEqual([
    { name: "prep", command: "echo prep", placement: "worktree" },
  ]);
  expect(withNullTimeouts.baselineChecks).toEqual([
    { name: "base", command: "echo base" },
  ]);
  expect(() => workflowPlanInput({ ...partial, policy: [] })).toThrow(
    "policy: must be an object",
  );
  expect(investigationId("0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10")).toBe(
    "0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10",
  );
  expect(
    investigationId("research-12-0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10"),
  ).toBe("0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10");
  expect(investigationId("research-2")).toBeNull();
  // Deduplicates investigations and areas automatically.
  const id = "0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10";
  const deduped = workflowPlanInput({
    ...partial,
    investigations: [id, `research-1-${id}`],
    areas: ["src/a", "src/a"],
  });
  expect(deduped.investigations).toEqual([id]);
  expect(deduped.areas).toEqual(["src/a"]);
  for (const [mutate, said] of [
    [
      (q: Draft) => {
        q.version = 4;
      },
      "archived agreements are readonly",
    ],
    [
      (q: Draft) => {
        q.tasks = [
          { id: "a", title: "A", instructions: "Do A", writes: ["a.txt"] },
        ];
      },
      "tasks: Current delivery agreements do not declare tasks",
    ],
    [
      (q: Draft) => {
        q.checks = [{ name: "c", command: "run", timeoutMs: 5 }];
      },
      "checks[0].timeoutMs: is a whole number of milliseconds from 100",
    ],
    [
      (q: Draft) => {
        q.checks = [{ name: "c" }];
      },
      "checks[0]: is missing command",
    ],
    [
      (q: Draft) => {
        q.setup = Array(5).fill(p.checks[0]);
      },
      "setup: has 5 entries; at most 4",
    ],
    [
      (q: Draft) => {
        q.documents = ["notes.txt"];
      },
      "documents[0]: must be a Markdown file (.md)",
    ],
    [
      (q: Draft) => {
        q.documents = [".cadence/project.md"];
      },
      "documents[0]: is managed automatically under .cadence/ and must not be listed in documents",
    ],
    [
      (q: Draft) => {
        q.delivery = "push";
      },
      "delivery: is local-merge or working-copy",
    ],
    [
      (q: Draft) => {
        q.policy = { installs: "yes" };
      },
      "policy.installs: must be true or false",
    ],
    [
      (q: Draft) => {
        q.investigations = ["research-2"];
      },
      'investigations[0]: "research-2" is not an investigation',
    ],
    [
      (q: Draft) => {
        q.areas = ["../outside"];
      },
      "areas[0]: is not a plain path inside the repository",
    ],
    [
      (q: Draft) => {
        q.areas = [".env"];
      },
      "areas[0]: is not a plain path inside the repository",
    ],
    [
      (q: Draft) => {
        q.acceptance = "ok\u001b[2J";
      },
      "acceptance: contains an invisible control character",
    ],
    [
      (q: Draft) => {
        q.extra = 1;
      },
      'plan: has no field "extra"',
    ],
  ] as const) {
    const q: Draft = structuredClone(partial);
    mutate(q);
    expect(() => workflowPlanInput(q), said).toThrow(said);
  }
  expect(() => workflowPlanInput("plan")).toThrow("plan: must be an object");
});

it("setup placement is explicit in new approvals; retained unplaced setup is never reinterpreted", () => {
  const p = plan();
  const command = { name: "branch", command: "git symbolic-ref -q HEAD" };
  const unplaced = { ...p, setup: [command] };
  expect(readStoredPlan({ ...unplaced, version: 4 }).setup).toEqual(
    unplaced.setup,
  );
  expect(() => decodeWorkflowPlan(unplaced)).toThrow(
    "setup[0]: is missing placement",
  );
  expect(() => workflowPlanInput(unplaced)).toThrow("placement");
  for (const placement of ["target", "candidate", "worktree"] as const) {
    p.delivery = placement === "target" ? "working-copy" : "local-merge";
    p.setup = [{ ...command, placement }];
    const approved = decodeWorkflowPlan(p);
    expect(approved.setup[0].placement).toBe(placement);
    expect(readableWorkflowPlan(approved)).toContain(
      `[${placement}] branch: git symbolic-ref -q HEAD`,
    );
  }
  expect(() =>
    workflowPlanInput({
      ...p,
      setup: [{ ...p.setup[0], placement: "anywhere" }],
    }),
  ).toThrow("setup[0].placement");
});

it("partial and blocked are assignment/planning reports, not check/review approval or run completion", () => {
  const run = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "partial work",
    status: "failed",
    phase: "finished",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [
      {
        id: "a",
        kind: "implementation",
        status: "partial",
        text: "",
        exitCode: 0,
        truncated: false,
      },
    ],
  };
  for (const status of ["partial", "blocked"]) {
    run.steps[0].status = status;
    expect(decodeWorkflowRun(run).steps[0].status).toBe(status);
    expect(() => decodeWorkflowRun({ ...run, status })).toThrow();
    for (const kind of ["check", "review", "research"])
      expect(() =>
        decodeWorkflowRun({ ...run, steps: [{ ...run.steps[0], kind }] }),
      ).toThrow();
  }
  expect(
    decodeWorkflowRun({
      ...run,
      steps: [{ ...run.steps[0], kind: "planning", status: "blocked" }],
    }).steps[0].status,
  ).toBe("blocked");
  expect(
    decodeWorkflowRun({
      ...run,
      steps: [
        { ...run.steps[0], kind: "check", status: "not-run", exitCode: null },
      ],
    }).steps[0].status,
  ).toBe("not-run");
  expect(() =>
    decodeWorkflowRun({
      ...run,
      steps: [{ ...run.steps[0], kind: "review", status: "not-run" }],
    }),
  ).toThrow();
});

it("plans express build outputs, check tiers and managed links without extra forms", () => {
  const p = workflowPlanInput({
    ...plan(),
    build: [
      {
        name: "web",
        command: "bun run build:web",
        outputs: ["web/dist", "provenance/webui-reuse.json"],
      },
    ],
    links: [
      { path: "node_modules" },
      { path: "web/node_modules", placement: "candidate" },
    ],
    checks: [
      {
        name: "verify",
        command: "bun run verify",
        tier: "fast",
      },
      {
        name: "optical",
        command: "bun run check:heavy",
        tier: "heavy",
      },
    ],
  });
  expect(p).not.toHaveProperty("version");
  expect(p.build?.[0].outputs).toEqual([
    "web/dist",
    "provenance/webui-reuse.json",
  ]);
  expect(p.links).toEqual([
    { path: "node_modules" },
    { path: "web/node_modules", placement: "candidate" },
  ]);
  const readable = readableWorkflowPlan(p);
  expect(readable).toContain("## Build (owner-synced derived outputs)");
  expect(readable).toContain("web/dist, provenance/webui-reuse.json");
  expect(readable).toContain("## Managed dependency links");
  expect(readable).toContain("[worktree] node_modules -> node_modules");
  expect(() =>
    workflowPlanInput({ ...p, checks: [{ ...p.checks[0], target: "skip" }] }),
  ).toThrow(/target/);
  expect(readable).toContain("verify [fast]:");
  expect(readable).toContain("optical [heavy]:");
  expect(readable).not.toContain("target:");
  for (const invalid of [
    { ...p, testTools: ["typescript"] },
    { ...p, testTools: [] },
    { ...p, build: [{ name: "b", command: "run", outputs: [] }] },
    { ...p, build: [{ name: "b", command: "run", outputs: [".env"] }] },
    { ...p, links: [{ path: ".git/hooks" }] },
    { ...p, links: [{ path: "node_modules" }, { path: "node_modules" }] },
    { ...p, checks: [{ name: "c", command: "run", tier: "medium" }] },
    { ...p, checks: [{ name: "c", command: "run", target: "always" }] },
  ])
    expect(() => workflowPlanInput(invalid)).toThrow(WorkflowInputError);
});

it("offers an explicit null for owner-discovered builds and links without changing the meaning of []", () => {
  const tool = {
    name: "cadence_deliver",
    description: "",
    parameters: PLAN_PARAMETERS,
  };
  const { goal, design, acceptance, delivery } = plan();
  // Slim model-facing schema omits build and links so the owner auto-discovers them.
  for (const key of ["build", "links"] as const)
    expect(tool.parameters.properties).not.toHaveProperty(key);
  const slim = workflowPlanInput(
    validateToolArguments(tool, {
      type: "toolCall",
      name: tool.name,
      id: "plan",
      arguments: {
        goal,
        spec: `${design}\n\n## Acceptance\n- ${acceptance}`,
        delivery,
        checks: [{ name: "test", command: "bun test" }],
      },
    }),
  );
  expect(slim).not.toHaveProperty("build");
  expect(slim).not.toHaveProperty("links");
  // Service-side plan input still distinguishes explicit null (owner-discovered) from [].
  const parse = (value: null | []) =>
    workflowPlanInput({
      goal,
      design,
      acceptance,
      delivery,
      checks: [{ name: "test", command: "bun test" }],
      build: value,
      links: value,
    });
  for (const key of ["build", "links"] as const) {
    expect(parse(null)).not.toHaveProperty(key);
    expect(parse([])[key]).toEqual([]);
  }
});

it("a build step declares what it derives as a whole and what it only refreshes; a current agreement may leave build to the repository", () => {
  const { build: _build, links: _links, ...partial } = plan();
  // Left out: the owner binds the repository's own declaration on publication.
  expect(workflowPlanInput(partial).build).toBeUndefined();
  expect(workflowPlanInput({ ...partial, build: null }).build).toBeUndefined();
  expect(workflowPlanInput({ ...partial, build: [] }).build).toEqual([]);
  const p = workflowPlanInput({
    ...partial,
    build: [
      { name: "bundle", command: "make dist", outputs: ["dist"] },
      { name: "pins", command: "make pins", refreshes: ["pins.json"] },
      {
        name: "both",
        command: "make both",
        outputs: ["gen"],
        refreshes: ["lock.json"],
        timeoutMs: 1000,
      },
    ],
  });
  expect(p.build).toEqual([
    { name: "bundle", command: "make dist", outputs: ["dist"] },
    {
      name: "pins",
      command: "make pins",
      outputs: [],
      refreshes: ["pins.json"],
    },
    {
      name: "both",
      command: "make both",
      timeoutMs: 1000,
      outputs: ["gen"],
      refreshes: ["lock.json"],
    },
  ]);
  // A step that refreshes nothing reads exactly as it did before: an
  // agreement saved earlier keeps its digest.
  expect(Object.keys(p.build?.[0] ?? {}).sort()).toEqual([
    "command",
    "name",
    "outputs",
  ]);
  // Both kinds of path are the builds' to write, so both are in the scope.
  expect(workflowBuildPaths(p.build ?? [])).toEqual([
    "dist",
    "pins.json",
    "gen",
    "lock.json",
  ]);
  expect(workflowWrites(p)).toEqual(
    expect.arrayContaining(["dist", "pins.json", "gen", "lock.json"]),
  );
  const readable = readableWorkflowPlan(p);
  expect(readable).toContain(
    "pins: make pins (no timeout) -> refreshes: pins.json",
  );
  expect(readable).toContain(
    "both: make both (1000ms) -> outputs: gen -> refreshes: lock.json",
  );
  for (const [step, said] of [
    [
      { name: "b", command: "run" },
      /^build\[0\]\.outputs: needs at least one declared repository-relative path here or in refreshes/u,
    ],
    [
      { name: "b", command: "run", refreshes: [] },
      /^build\[0\]\.outputs: needs at least one/u,
    ],
    [
      {
        name: "b",
        command: "run",
        outputs: ["dist"],
        refreshes: ["dist/pins.json"],
      },
      /^build\[0\]\.refreshes: "dist\/pins\.json" is also under outputs/u,
    ],
    [
      { name: "b", command: "run", outputs: ["meta/out"], refreshes: ["meta"] },
      /^build\[0\]\.refreshes: "meta" is also under outputs/u,
    ],
    [
      { name: "b", command: "run", refreshes: ["a.json", "a.json"] },
      /^build\[0\]\.refreshes: lists a path twice/u,
    ],
    [
      { name: "b", command: "run", refreshes: ["../a.json"] },
      /^build\[0\]\.refreshes\[0\]:/u,
    ],
    [
      { name: "b", command: "run", refreshes: [".env"] },
      /^build\[0\]\.refreshes\[0\]: /u,
    ],
  ] as const)
    expect(() => workflowPlanInput({ ...partial, build: [step] })).toThrow(
      said,
    );
});

it("a delivery that stayed on its task branch is labelled as that, never as merged or pending", () => {
  const delivery = {
    preparation: "ready",
    workspace: { head: "a".repeat(40), state: "retained" },
    integration: { status: "branch", before: "a".repeat(40), after: null },
    cleanup: { status: "retained", reason: "" },
  } as unknown as Parameters<typeof deliveryLabels>[0];
  expect(deliveryLabels(delivery, "completed").integration).toBe(
    "Not merged; delivered on the task branch",
  );
});

it("normalizes trailing slashes in plan areas and reports multiple invalid area items together", () => {
  const p = plan();
  const { setup: _s, links: _l, ...partial } = p;
  const normalized = workflowPlanInput({
    ...partial,
    areas: ["src/service/", "src/service", "agents/"],
  });
  expect(normalized.areas).toEqual(["src/service", "agents"]);
  expect(() =>
    workflowPlanInput({
      ...partial,
      areas: ["../escape", ".env", "src/ok.ts"],
    }),
  ).toThrow(/areas\[0\].*areas\[1\]/s);
});

it("enables plan.parallel on local-merge only when limits.maxParallel > 1 is explicitly supplied", () => {
  const slimBase = {
    goal: "Single milestone task",
    spec: "## Acceptance\nChecks pass.",
    checks: ["node -v"],
  };
  expect(
    workflowPlanInput({ ...slimBase, limits: { maxParallel: 4 } }).parallel,
  ).toBe(true);
  expect(
    workflowPlanInput({ ...slimBase, limits: { maxParallel: 1 } }).parallel,
  ).toBeUndefined();
  // Omitting maxParallel (even when limits is present and defaults maxParallel via DEFAULT_EPIC_LIMITS) must NOT set parallel.
  expect(
    workflowPlanInput({ ...slimBase, limits: { maxWaves: 4 } }).parallel,
  ).toBeUndefined();
  expect(workflowPlanInput(slimBase).parallel).toBeUndefined();
  // Working-copy and explicit parallel: false stay non-parallel.
  expect(
    workflowPlanInput({
      ...slimBase,
      delivery: "working-copy",
      limits: { maxParallel: 4 },
    }).parallel,
  ).toBeUndefined();
  expect(
    workflowPlanInput({
      ...slimBase,
      parallel: false,
      limits: { maxParallel: 4 },
    }).parallel,
  ).toBe(false);
});

it("does not auto-enable plan.parallel on continueFrom with limits.maxParallel > 1 while still rejecting explicit parallel: true", () => {
  const sourceId = randomUUID();
  const slimBase = {
    goal: "Continue retained delivery",
    spec: "## Acceptance\nChecks pass.",
    checks: ["node -v"],
  };

  // continueFrom + limits.maxParallel > 1 succeeds cleanly without self-contradicting parallel: true.
  const continued = workflowPlanInput({
    ...slimBase,
    continueFrom: sourceId,
    limits: { maxParallel: 3 },
  });
  expect(continued.continueFrom).toBe(sourceId);
  expect(continued.limits?.maxParallel).toBe(3);
  expect(continued.parallel).toBeUndefined();
  expect(Boolean(continued.parallel)).toBe(false);

  // Explicit parallel: false + continueFrom + limits.maxParallel > 1 also succeeds.
  const explicitFalse = workflowPlanInput({
    ...slimBase,
    continueFrom: sourceId,
    parallel: false,
    limits: { maxParallel: 3 },
  });
  expect(explicitFalse.parallel).toBe(false);

  // Explicit parallel: true + continueFrom continues to be rejected as invalid.
  expect(() =>
    workflowPlanInput({
      ...slimBase,
      continueFrom: sourceId,
      parallel: true,
    }),
  ).toThrow("continueFrom: cannot combine with parallel worktrees");
  expect(() =>
    workflowPlanInput({
      ...slimBase,
      continueFrom: sourceId,
      parallel: true,
      limits: { maxParallel: 3 },
    }),
  ).toThrow("continueFrom: cannot combine with parallel worktrees");
});
