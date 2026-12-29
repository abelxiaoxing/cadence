import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { loadAgentDefinitions } from "../src/agent-registry.ts";
import {
  formatBreakerCliPrompt,
  formatEpicCliSummary,
  formatWaveDagLines,
} from "../src/native-workflow-summary.ts";
import { canonicalJson } from "../src/service/contracts/core.ts";
import {
  buildGoalContract,
  DEFAULT_EPIC_LIMITS,
  decodeAcceptanceSpec,
  decodeCircuitBreakerRecord,
  decodeVerifierVerdict as decodeDurableVerifierVerdict,
  decodeEpicLedger,
  decodeEpicLedgerV1,
  decodeEpicLimits,
  decodeEpicProjection,
  decodeGoalContract,
  decodeSpecDispute,
  decodeWaveAgentRecord,
  decodeWaveRecord,
  decodeWorkflowCheckOutputAssertions,
  decodeWriteScope,
  epicCheckpointRef,
  normalizeEpicLimits,
  parseSpecMarkdown,
  projectEpicLedger,
} from "../src/service/contracts/epic.ts";
import {
  decodeWorkbenchCommand,
  decodeWorkbenchRead,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import {
  decodeWorkflowCheck,
  decodeWorkflowPlan,
  decodeWorkflowRequest,
  decodeWorkflowRun,
  deliveryLabels,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import { hash, PrivateFiles } from "../src/service/private-files.ts";
import { decodeRoutePlan } from "../src/service/workflow-controller.ts";
import {
  PROJECT_CONFIG,
  projectChecks,
  projectConfig,
} from "../src/service/workflow-derived.ts";
import {
  decodeAssignmentReport,
  decodeVerifierVerdict,
  SUBMISSION_TOOLS,
  verifierVerdictReport,
} from "../src/service/workflow-report.ts";
import { syncEpicWaveAgents } from "../src/service/workflows/epic-store.ts";
import { WorkflowReader } from "../src/service/workflows/reader.ts";
import { roleForPurpose } from "../src/worker-public.ts";
import {
  createVerdictTool,
  createWorkerToolkit,
  prepareReportArguments,
  prepareRouteArguments,
  prepareVerdictArguments,
  REPORT_PARAMETERS,
  ROUTE_PLAN_PARAMETERS,
  VERDICT_PARAMETERS,
} from "../src/worker-toolkit.ts";
import { bindWorkerWorkspace } from "../src/worker-workspace.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);

it("parses Markdown specs deterministically and degenerates small tasks to 1 milestone", () => {
  const parsed = parseSpecMarkdown(
    [
      "## Architecture",
      "Keep modules cohesive.",
      "",
      "## Milestones",
      "- [m1] Shared contracts — all decoders strict and passing",
      "- [m2] Orchestrator — rolling waves land cleanly",
      "",
      "## Non-Goals",
      "- No automatic git push",
      "- No npm publish",
      "",
      "## Acceptance",
      "Root and web typechecks and unit tests pass.",
    ].join("\n"),
  );
  expect(parsed.milestones).toEqual([
    {
      id: "m1",
      title: "Shared contracts",
      acceptance: "all decoders strict and passing",
    },
    {
      id: "m2",
      title: "Orchestrator",
      acceptance: "rolling waves land cleanly",
    },
  ]);
  expect(parsed.nonGoals).toEqual(["No automatic git push", "No npm publish"]);
  expect(parsed.acceptance).toBe(
    "Root and web typechecks and unit tests pass.",
  );
  expect(parsed.design).toContain("Keep modules cohesive.");

  const contract = buildGoalContract({
    goal: "Ship rolling waves",
    spec: "Update one helper and add unit coverage.",
    delivery: "local-merge",
  });
  expect(contract.milestones).toHaveLength(1);
  expect(contract.milestones[0].id).toBe("m1");
  expect(contract.allowAutoPush).toBe(false);
  expect(contract.limits).toEqual(DEFAULT_EPIC_LIMITS);
  expect(contract.contractDigest).toMatch(/^[0-9a-f]{64}$/u);
  const { contractDigest: _digest, ...contractBody } = contract;
  expect(contract.contractDigest).toBe(
    createHash("sha256").update(canonicalJson(contractBody)).digest("hex"),
  );
  expect(decodeGoalContract(contract)).toEqual(contract);
  expect(() =>
    decodeGoalContract({ ...contract, allowAutoPush: true }),
  ).toThrow();
  expect(epicCheckpointRef("epic-1", 0)).toBe(
    "refs/cadence/epics/epic-1/wave-0",
  );
  expect(() => epicCheckpointRef("../bad", 0)).toThrow();
});

it("decodes EpicLimits, WriteScope, AcceptanceSpec, SpecDispute, VerifierVerdict, Breaker and projects EpicLedger", () => {
  expect(normalizeEpicLimits({ maxWaves: 3, maxBudgetUsd: 12.5 })).toEqual({
    ...DEFAULT_EPIC_LIMITS,
    maxWaves: 3,
    maxBudgetUsd: 12.5,
  });
  expect(() =>
    decodeEpicLimits({ ...DEFAULT_EPIC_LIMITS, maxParallel: 0 }),
  ).toThrow();
  expect(() =>
    decodeWorkflowCheckOutputAssertions({ mustMatch: ["[unclosed"] }),
  ).toThrow();
  expect(
    decodeWorkflowCheckOutputAssertions({
      mustMatch: ["PASS"],
      mustNotMatch: ["FAIL"],
    }),
  ).toEqual({ mustMatch: ["PASS"], mustNotMatch: ["FAIL"] });

  const scope = decodeWriteScope({
    allow: ["src/a.ts", "test/a.test.ts"],
    denyHotspots: ["src/index.ts"],
  });
  expect(scope.denyHotspots).toEqual(["src/index.ts"]);
  expect(() => decodeWriteScope({ allow: ["../outside"] })).toThrow();

  const acceptance = decodeAcceptanceSpec({
    redBaseline: {
      description: "Fails before fix",
      command: "vitest run test/a.test.ts",
      observed: "failed",
    },
    greenCriteria: {
      description: "Passes after fix",
      command: "vitest run test/a.test.ts",
      outputAssertions: { mustMatch: ["1 passed"] },
    },
    protectedTestPaths: ["test/a.test.ts"],
  });
  expect(acceptance.protectedTestPaths).toEqual(["test/a.test.ts"]);

  const dispute = decodeSpecDispute({
    id: "disp-1",
    taskId: "core",
    kind: "contradiction",
    protectedPath: "test/a.test.ts",
    expected: "returns 200",
    observed: "spec requires 204",
    proposal: "align on 200",
  });
  expect(dispute.kind).toBe("contradiction");

  const verdict = decodeDurableVerifierVerdict({
    verdict: "changes_requested",
    summary: "Missing edge-case assertion",
    findings: [
      {
        severity: "blocker",
        path: "src/a.ts",
        detail: "Null check missing",
        acceptanceRef: "m1",
      },
    ],
    reviewedAt: 1700000000000,
    attempt: 1,
    checkedCommands: ["bun run check"],
  });
  expect(verdict.findings).toHaveLength(1);
  expect(() =>
    decodeDurableVerifierVerdict({ ...verdict, verdict: "approved" }),
  ).toThrow();

  const breaker = decodeCircuitBreakerRecord({
    id: "breaker-w0-1",
    reason: "retry-limit",
    waveIndex: 0,
    taskId: "core",
    summary: "Task exceeded max retries",
    completedWaves: [],
    evidence: ["step-1 failed"],
    options: ["retry-wave", "rollback-wave", "abort"],
    createdAt: 1700000001000,
  });

  const contract = buildGoalContract({
    goal: "Two milestone epic",
    spec: "## Milestones\n- [m1] Base — done\n- [m2] UI — done",
    delivery: "local-merge",
  });
  const wave0 = decodeWaveRecord({
    index: 0,
    milestoneIds: ["m1"],
    status: "done",
    baseCommit: OID_A,
    checkpointCommit: OID_B,
    checkpointRef: epicCheckpointRef("epic-alpha", 0),
    retries: 0,
    tasks: [
      {
        id: "core",
        title: "Core",
        stage: 0,
        after: [],
        writeScope: scope,
        acceptance,
        state: "completed",
        retries: 0,
        scopeViolations: 0,
        evidence: ["ok"],
        commit: OID_B,
      },
    ],
  });
  const wave1 = decodeWaveRecord({
    index: 1,
    milestoneIds: ["m2"],
    status: "blocked",
    baseCommit: OID_B,
    checkpointCommit: null,
    checkpointRef: null,
    retries: 1,
    tasks: [],
    breaker,
  });
  const runId = randomUUID();
  const ledger = decodeEpicLedger({
    schema: "cadence-epic/1",
    epicId: "epic-alpha",
    runId,
    contract,
    contractDigest: contract.contractDigest,
    targetBranch: "refs/heads/main",
    status: "blocked",
    currentWave: 1,
    waves: [wave0, wave1],
    activeBreaker: breaker,
    spentBudgetUsd: 1.25,
    updatedAt: 1700000002000,
  });
  const projection = projectEpicLedger(ledger);
  expect(decodeEpicProjection(projection)).toEqual(projection);
  expect(projection.totalWaves).toBe(2);
  expect(projection.milestones.map((m) => [m.id, m.status])).toEqual([
    ["m1", "done"],
    ["m2", "blocked"],
  ]);

  const pausedRun = decodeWorkflowRun({
    id: runId,
    epoch: randomUUID(),
    goal: contract.goal,
    status: "paused",
    phase: "verifying",
    steps: [],
    notice: "Circuit breaker paused wave 2",
    mergedCommit: null,
    humanReviewed: false,
    epic: projection,
  });
  expect(pausedRun.status).toBe("paused");
  expect(pausedRun.epic?.activeBreaker?.id).toBe("breaker-w0-1");
  expect(
    deliveryLabels(
      {
        preparation: "pending",
        workspace: null,
        integration: {
          status: "pending",
          before: OID_A,
          after: null,
          reason: "",
        },
        cleanup: { status: "pending", reason: "" },
      } as unknown as Parameters<typeof deliveryLabels>[0],
      "paused",
    ).integration,
  ).toBe("pending");

  expect(formatEpicCliSummary(pausedRun)).toContain(
    "Epic epic-alpha [blocked]",
  );
  expect(formatWaveDagLines(pausedRun)[0]).toContain("Wave 1 [m1]: done");
  expect(formatBreakerCliPrompt(pausedRun)).toContain("retry-limit");
});

it("supports slim cadence_deliver input with string checks, limits, submittedDesign auto-binding, and extended WorkflowCheck", () => {
  const designId = randomUUID();
  const submittedDesign = {
    id: designId,
    revision: 2,
    choices: { storage: "JSON ledger" },
  };
  const slim = workflowPlanInput(
    {
      goal: "Build epic store",
      spec: "## Milestones\n- [m1] Ledger — strict codec\n## Non-Goals\n- No remote sync\n## Acceptance\nTests pass.",
      checks: [
        "bun run check",
        {
          name: "int",
          command: "bun run test",
          tier: "integration",
          scope: "integration-only",
          exclusive: true,
          resourceLock: "db-1",
          outputAssertions: { mustMatch: ["passed"] },
        },
      ],
      installs: false,
      limits: { maxWaves: 4 },
    },
    {
      answers: new Map([["storage", "JSON ledger"]]),
      submittedDesign,
      targetBranch: "refs/heads/main",
    },
  );
  expect(slim.delivery).toBe("local-merge");
  expect(slim.policy).toEqual({ installs: false });
  expect(slim.checks[0]).toEqual({
    name: "bun-run-check",
    command: "bun run check",
    tier: "fast",
  });
  expect(slim.checks[1]).toEqual({
    name: "int",
    command: "bun run test",
    tier: "integration",
    scope: "integration-only",
    exclusive: true,
    resourceLock: "db-1",
    outputAssertions: { mustMatch: ["passed"] },
  });
  expect(slim.contract?.submittedDesign).toEqual(submittedDesign);
  expect(slim.contract?.limits.maxWaves).toBe(4);
  expect(slim.limits?.maxWaves).toBe(4);
  expect(decodeWorkflowPlan(JSON.parse(JSON.stringify(slim)))).toEqual(slim);

  expect(() =>
    decodeWorkflowCheck(
      { name: "bad", command: "echo hi", resourceLock: "bad lock!" },
      "checks[0]",
      true,
    ),
  ).toThrow("resourceLock");
});

it("decodes .cadence/config.json concurrency.maxWorkers and check metadata conflict checks", () => {
  const root = mkdtempSync(join(tmpdir(), "epic-config-"));
  mkdirSync(join(root, ".cadence"), { recursive: true });
  writeFileSync(
    join(root, PROJECT_CONFIG),
    JSON.stringify({
      concurrency: { maxWorkers: 6 },
      checks: [
        {
          name: "integration",
          command: "bun test",
          tier: "integration",
          scope: "integration-only",
          exclusive: true,
          resourceLock: "port-5432",
          outputAssertions: { mustNotMatch: ["FLAKY"] },
        },
      ],
    }),
  );
  const cfg = projectConfig(root);
  expect(cfg.concurrency).toEqual({ maxWorkers: 6 });
  expect(projectChecks(cfg, cfg.checks)).toEqual(cfg.checks);
  expect(() =>
    projectChecks(cfg, [{ ...cfg.checks[0], resourceLock: "port-5433" }]),
  ).toThrow(
    expect.objectContaining({
      code: "invalid",
      detail: expect.stringContaining("conflict"),
    }),
  );
  writeFileSync(
    join(root, PROJECT_CONFIG),
    JSON.stringify({ concurrency: { maxWorkers: 17 } }),
  );
  expect(() => projectConfig(root)).toThrow(
    expect.objectContaining({
      code: "invalid",
      detail: expect.stringContaining("maxWorkers"),
    }),
  );
});

it("rejects a route that locks its own output but lets a later task protect it", () => {
  const path = "tests/switch.js";
  const writer = {
    id: "create",
    title: "Create",
    instructions: "Write the test",
    writes: [path],
  };
  const docs = {
    id: "docs",
    title: "Docs",
    instructions: "Update docs",
    writes: ["README.md"],
    after: [writer.id],
    stage: 2,
    acceptance: {
      protectedTestPaths: [path],
      greenCriteria: { description: "Docs match" },
    },
  };
  const tasks = [writer, docs];
  expect(() =>
    decodeRoutePlan(JSON.stringify({ tasks, protectedTestPaths: [path] })),
  ).toThrow(/tasks\[0\]\.writes: tests\/switch.js is locked/);
  expect(() =>
    decodeRoutePlan(
      JSON.stringify({ tasks: [{ ...writer, protectedTestPaths: ["tests"] }] }),
    ),
  ).toThrow(/protectedTestPaths/);
  expect(
    decodeRoutePlan(JSON.stringify({ tasks })).tasks[1].acceptance
      ?.protectedTestPaths,
  ).toEqual([path]);
});

it("requires bounded failure evidence from planners and preserves historical Red records", () => {
  const probe = {
    description: "sum is wrong",
    command: ["node", "test/sum check.mjs"],
    expectedExitCode: 3,
    outputAssertions: { mustMatch: ["expected 5"], mustNotMatch: ["skipped"] },
  };
  const route = (redBaseline: unknown) => ({
    tasks: [
      {
        id: "sum",
        title: "Sum",
        instructions: "Fix the sum",
        writes: ["sum.mjs"],
        acceptance: {
          redBaseline,
          greenCriteria: { description: "sum is 5", command: "node check.mjs" },
        },
      },
    ],
  });
  const prepared = validateToolArguments(
    {
      name: "cadence_route",
      description: "",
      parameters: ROUTE_PLAN_PARAMETERS,
    },
    {
      type: "toolCall",
      id: "sum",
      name: "cadence_route",
      arguments: JSON.parse(
        JSON.stringify(prepareRouteArguments(route(probe))),
      ),
    },
  );
  expect(
    decodeRoutePlan(JSON.stringify(prepared)).tasks[0].acceptance?.redBaseline,
  ).toEqual(probe);
  const legacy = {
    description: "sum",
    command: "node check.mjs",
    observed: "failed",
  };
  const stored = decodeRoutePlan(JSON.stringify(route(legacy)), {
    stored: true,
  });
  expect(stored.tasks[0].acceptance?.redBaseline).toEqual(legacy);
  for (const invalid of [
    legacy,
    { description: "sum", command: "node check.mjs" },
    { ...probe, observed: "failed" },
    { ...probe, command: [] },
    { ...probe, command: ["node", "x".repeat(4096)] },
    { ...probe, command: ["node", "secret-input"] },
    { ...probe, expectedExitCode: 0 },
    { ...probe, expectedExitCode: 126 },
    { ...probe, outputAssertions: undefined },
    { ...probe, outputAssertions: { mustMatch: [".*"] } },
    { ...probe, outputAssertions: { mustNotMatch: ["skipped"] } },
    { ...probe, outputAssertions: { mustMatch: ["["] } },
  ])
    expect(() =>
      decodeRoutePlan(JSON.stringify(route(invalid)), {
        secrets: ["secret-input"],
      }),
    ).toThrow();
});

it("identifies invalid acceptance fields without exposing commands or weakened assertions", () => {
  const green = {
    description: "verifies behavior",
    command: "private-command",
  };
  const task = {
    id: "verify",
    title: "Verify",
    instructions: "verify",
    writes: ["tests/check.js"],
  };
  for (const [acceptance, field] of [
    [{}, "greenCriteria"],
    [
      { greenCriteria: { ...green, command: ["private-command"] } },
      "greenCriteria.command",
    ],
    [
      { greenCriteria: { ...green, outputAssertions: { mustMatch: ["["] } } },
      "greenCriteria.outputAssertions",
    ],
    [
      {
        greenCriteria: {
          description: "pass",
          outputAssertions: { mustMatch: ["pass"] },
        },
      },
      "greenCriteria.command",
    ],
    [
      {
        greenCriteria: green,
        redBaseline: { description: "probe", expectedExitCode: 1 },
      },
      "redBaseline.command",
    ],
    [
      { greenCriteria: green, protectedTestPaths: ["tests/a", "tests/a"] },
      "protectedTestPaths",
    ],
  ] as const) {
    const decode = () =>
      decodeRoutePlan(JSON.stringify({ tasks: [{ ...task, acceptance }] }));
    expect(decode).toThrow(`tasks[0].acceptance.${field}`);
    expect(decode).not.toThrow(/private-command/);
  }
});

it("decodes Phase B RoutePlan, spec_dispute report, cadence_verdict tool and verify purpose", async () => {
  expect(roleForPurpose("verify")).toBe("independent-verifier");
  expect(
    loadAgentDefinitions().some((a) => a.role === "independent-verifier"),
  ).toBe(true);
  expect(SUBMISSION_TOOLS).toContain("cadence_verdict");

  const route = decodeRoutePlan(
    JSON.stringify({
      waveIndex: 0,
      milestones: ["m1"],
      hotspots: ["src/index.ts"],
      protectedTestPaths: ["test/a.test.ts"],
      tasks: [
        {
          id: "core",
          title: "Core contracts",
          instructions: "Add types",
          writes: ["src/a.ts"],
          stage: 0,
          writeScope: { allow: ["src/a.ts"], denyHotspots: ["src/index.ts"] },
          denyHotspots: ["src/index.ts"],
          acceptance: {
            greenCriteria: {
              description: "Typecheck passes",
              command: "bun run check",
            },
          },
          protectedTestPaths: ["test/a.test.ts"],
        },
      ],
    }),
  );
  expect(route.waveIndex).toBe(0);
  expect(route.tasks[0].stage).toBe(0);
  expect(route.tasks[0].writeScope?.denyHotspots).toEqual(["src/index.ts"]);

  const disputeReport = decodeAssignmentReport(
    {
      status: "spec_dispute",
      summary: "Protected test contradicts acceptance",
      dispute: {
        kind: "flaky-protected-test",
        protectedPath: "test/a.test.ts",
        expected: "deterministic output",
        observed: "wall clock dependency",
        proposal: "inject clock",
      },
    },
    ["top-secret"],
  );
  expect(disputeReport.status).toBe("spec_dispute");
  expect(disputeReport.dispute?.kind).toBe("flaky-protected-test");
  expect(() =>
    decodeAssignmentReport({ status: "spec_dispute", summary: "missing" }),
  ).toThrow("dispute");

  const verdict = decodeVerifierVerdict(
    {
      verdict: "approved",
      summary: "All checks green without secret-tok",
      findings: [{ severity: "minor", detail: "Nice work" }],
      checkedCommands: ["bun run check"],
    },
    ["secret-tok"],
  );
  expect(verdict.summary).toContain("[redacted]");
  expect(verifierVerdictReport(JSON.stringify(verdict))).toEqual(verdict);

  const checkRoute = vi.fn(async () => undefined);
  const kit = createWorkerToolkit({
    purpose: "verify",
    runtime: fixtureRuntime(),
    workspace: bindWorkerWorkspace(tmpdir()),
    secrets: [],
    fail: vi.fn(),
    checkRoute,
    createLocalBashOperations: () => {
      throw new Error("no bash");
    },
    createLocalPowerShellOperations: () => {
      throw new Error("no ps");
    },
    queue: { reserve: () => ({ grow() {}, release() {} }) } as never,
  });
  try {
    expect(kit.sessionOptions.tools).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "cadence_verdict",
    ]);
    const tool = kit.definitions().find((t) => t.name === "cadence_verdict")!;
    const validated = validateToolArguments(
      { name: tool.name, description: "", parameters: VERDICT_PARAMETERS },
      {
        type: "toolCall",
        id: "v1",
        name: tool.name,
        arguments: {
          verdict: "approved",
          summary: "Clean integration",
          findings: [],
        },
      },
    );
    const res = await tool.execute(
      "v1",
      validated,
      undefined,
      undefined,
      {} as never,
    );
    expect(res).toMatchObject({ terminate: true });
    expect(kit.settled()).toBe(true);
    expect(createVerdictTool().name).toBe("cadence_verdict");
  } finally {
    await kit.close();
  }
});

it("decodes workflow-resume, workflow-rollback, workflow-detail 1-based paging, and projects runs/<runId>/epic.json readonly", () => {
  const runId = randomUUID();
  const commandId = randomUUID();
  const epoch = randomUUID();
  expect(
    decodeWorkflowRequest({
      action: "resume",
      runId,
      breakerId: "breaker-1",
      decision: "retry-wave",
      note: "Try once more",
    }),
  ).toEqual({
    action: "resume",
    runId,
    breakerId: "breaker-1",
    decision: "retry-wave",
    note: "Try once more",
  });
  expect(
    decodeWorkflowRequest({ action: "rollback-wave", runId, waveIndex: 0 }),
  ).toEqual({ action: "rollback-wave", runId, waveIndex: 0 });

  expect(
    decodeWorkbenchCommand({
      kind: "workflow-resume",
      commandId,
      runId,
      breakerId: "breaker-1",
      decision: "resume",
    }),
  ).toEqual({
    kind: "workflow-resume",
    commandId,
    runId,
    breakerId: "breaker-1",
    decision: "resume",
  });
  expect(
    decodeWorkbenchCommand({
      kind: "workflow-rollback",
      commandId,
      epoch,
      runId,
      waveIndex: 1,
    }),
  ).toEqual({
    kind: "workflow-rollback",
    commandId,
    epoch,
    runId,
    waveIndex: 1,
  });

  expect(
    decodeWorkbenchRead({
      kind: "workflow-detail",
      id: runId,
      stepId: "check-1",
      page: 2,
      pageSize: 512,
    }),
  ).toEqual({
    kind: "workflow-detail",
    id: runId,
    stepId: "check-1",
    page: 2,
    pageSize: 512,
  });

  // Pure readonly WorkflowReader projection + 1-based detail paging
  const root = mkdtempSync(join(tmpdir(), "epic-reader-"));
  chmodSync(root, 0o700);
  const files = new PrivateFiles(root);
  const runDir = join(root, "runs", runId);
  mkdirSync(join(root, "runs"), { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(runDir, "results"), { recursive: true, mode: 0o700 });
  const contract = buildGoalContract({
    goal: "Project epic readonly",
    spec: "Simple change",
    delivery: "local-merge",
  });
  writeFileSync(
    join(runDir, "state.json"),
    JSON.stringify({
      id: runId,
      epoch,
      goal: contract.goal,
      status: "paused",
      phase: "verifying",
      steps: [
        {
          id: "check-1",
          kind: "check",
          status: "completed",
          text: "ok",
          exitCode: 0,
          truncated: false,
        },
      ],
      notice: "Paused",
      mergedCommit: null,
      humanReviewed: false,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(runDir, "epic.json"),
    JSON.stringify({
      schema: "cadence-epic/1",
      epicId: "epic-ro",
      runId,
      contract,
      contractDigest: contract.contractDigest,
      targetBranch: "refs/heads/main",
      status: "blocked",
      currentWave: 0,
      waves: [],
      activeBreaker: null,
      updatedAt: 1700000000000,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(runDir, "results", `${hash("check-1")}.json`),
    JSON.stringify({
      stepId: "check-1",
      result: {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 10,
        text: "A".repeat(700),
        output: "B".repeat(700),
        truncated: false,
      },
    }),
    { mode: 0o600 },
  );
  const reader = new WorkflowReader({
    root,
    files,
    secrets: () => [],
    assertCurrent: () => {},
  });
  const viewed = reader.view(runId);
  expect(viewed.kind).toBe("workflow");
  if (viewed.kind === "workflow") {
    expect(viewed.response.run.status).toBe("paused");
    expect(viewed.response.run.epic?.epicId).toBe("epic-ro");
  }
  const unpaged = reader.detail(runId, "check-1");
  expect(unpaged.kind).toBe("file");
  if (unpaged.kind === "file") {
    expect(unpaged.page).toBeUndefined();
    expect(unpaged.totalPages).toBeUndefined();
  }
  const page1 = decodeWorkbenchResult(reader.detail(runId, "check-1", 1, 512));
  expect(page1.kind).toBe("file");
  if (page1.kind === "file") {
    expect(page1.page).toBe(1);
    expect(page1.totalPages).toBeGreaterThan(1);
    expect(page1.limited).toBe(true);
    const last = decodeWorkbenchResult(
      reader.detail(runId, "check-1", page1.totalPages, 512),
    );
    expect(last.kind === "file" && last.page).toBe(page1.totalPages);
    expect(() =>
      reader.detail(runId, "check-1", (page1.totalPages ?? 1) + 1, 512),
    ).toThrow();
  }
});

it("parseSpecMarkdown relaxes English/Chinese qualified and numbered headings without misclassifying Architecture/Context/Design", () => {
  const combined = parseSpecMarkdown(
    [
      "## Architecture",
      "Keep modules decoupled.",
      "",
      "## Context",
      "Runs on local branch.",
      "",
      "## Design",
      "Single orchestrator.",
      "",
      "## Milestones & Pass Criteria",
      "- [m1] Contracts — schema checks pass",
      "- [m2] Engine — retry leases released",
      "",
      "## Non-Goals (Out of Scope)",
      "- No implicit remote push",
      "",
      "## 预期行为与验收标准",
      "All fast tests and typechecks pass.",
    ].join("\n"),
  );
  expect(combined.milestones.map((m) => m.id)).toEqual(["m1", "m2"]);
  expect(combined.nonGoals).toEqual(["No implicit remote push"]);
  expect(combined.acceptance).toBe("All fast tests and typechecks pass.");
  expect(combined.design).toContain("## Architecture");
  expect(combined.design).toContain("## Context");
  expect(combined.design).toContain("## Design");
  expect(combined.design).not.toContain("No implicit remote push");

  for (const heading of [
    "## 1. Milestones",
    "## Step 1: Milestones",
    "## 里程碑与验收",
    "## 研发里程碑",
    "## 阶段划分",
    "## 一、研发里程碑",
    "## 2) 阶段划分",
  ]) {
    const parsed = parseSpecMarkdown(
      [
        "## Architecture",
        "Stay clean.",
        heading,
        "- [m1] First — ok",
        "- [m2] Second — ok",
        "## 2) Non-Goals",
        "- No publish",
        "## Step 3: Acceptance Criteria",
        "Green checks.",
      ].join("\n"),
    );
    expect(
      parsed.milestones.map((m) => m.id),
      heading,
    ).toEqual(["m1", "m2"]);
    expect(parsed.nonGoals, heading).toEqual(["No publish"]);
    expect(parsed.acceptance, heading).toBe("Green checks.");
    expect(parsed.design, heading).toContain("Stay clean.");
  }

  // Subheadings inside Milestones (including Phase/Milestone prefixes) stay as milestone items.
  const subheaded = parseSpecMarkdown(
    [
      "## Milestones",
      "### Phase 1: Core — core works",
      "### Milestone 2: Polish — polish works",
    ].join("\n"),
  );
  expect(subheaded.milestones).toHaveLength(2);
  expect(subheaded.milestones[0].title).toBe("Phase 1: Core");
  expect(subheaded.milestones[1].title).toBe("Milestone 2: Polish");
});

it("parseSpecMarkdown keeps milestone ### subheadings mentioning verification/acceptance/exclusions and keeps hyphenated Phase-/Wave- headings in design", () => {
  const parsed = parseSpecMarkdown(
    [
      "## Phase-by-Phase Context",
      "Background rationale.",
      "",
      "## Wave-based Architecture",
      "Streaming state machine.",
      "",
      "## Milestones",
      "### M1: Core Verification Pipeline — passes unit tests",
      "### M2: Final Acceptance UI — renders cleanly",
      "### M3: Exclusions & Non-Goals Audit — logs decisions",
      "",
      "## Acceptance",
      "All gates green.",
    ].join("\n"),
  );
  expect(parsed.design).toContain("## Phase-by-Phase Context");
  expect(parsed.design).toContain("Background rationale.");
  expect(parsed.design).toContain("## Wave-based Architecture");
  expect(parsed.design).toContain("Streaming state machine.");
  expect(parsed.milestones).toEqual([
    {
      id: "M1",
      title: "Core Verification Pipeline",
      acceptance: "passes unit tests",
    },
    {
      id: "M2",
      title: "Final Acceptance UI",
      acceptance: "renders cleanly",
    },
    {
      id: "M3",
      title: "Exclusions & Non-Goals Audit",
      acceptance: "logs decisions",
    },
  ]);
  expect(parsed.nonGoals).toEqual([]);
  expect(parsed.acceptance).toBe("All gates green.");

  // Same-level headings after `### Milestones` still switch sections, and spaced dashes still match.
  const sameDepth = parseSpecMarkdown(
    [
      "### Phases - Breakdown",
      "- [m1] First — ok",
      "### Acceptance",
      "Verified.",
    ].join("\n"),
  );
  expect(sameDepth.milestones.map((m) => m.id)).toEqual(["m1"]);
  expect(sameDepth.acceptance).toBe("Verified.");

  const emDash = parseSpecMarkdown(
    ["## Waves — Schedule", "- [m1] Wave 0 — ok"].join("\n"),
  );
  expect(emDash.milestones.map((m) => m.id)).toEqual(["m1"]);
});

it("keeps fenced Markdown examples in the owning wave's acceptance, never as executable milestones", () => {
  const example = [
    "    ~~~md",
    "    - [demo] Example — Only data",
    "    ~~~",
  ].join("\n");
  const plan = workflowPlanInput({
    goal: "Parse and check Markdown",
    checks: [{ name: "parser", command: "node --test" }],
    spec: [
      "## Milestones",
      "- [m1] First — Add parser",
      example,
      "Keep the indentation.",
      "- [m2] Second — Check result",
      "## Acceptance",
      "Both checks pass.",
    ].join("\n"),
  });
  expect(plan.contract?.milestones).toEqual([
    {
      id: "m1",
      title: "First",
      acceptance: `Add parser\n${example}\nKeep the indentation.`,
    },
    { id: "m2", title: "Second", acceptance: "Check result" },
  ]);
  expect(plan.contract?.spec).toBe("## Acceptance\nBoth checks pass.");
  expect(plan.acceptance).toBe("Both checks pass.");
});

it("treats headings and lists as literal until a matching standalone fence closes", () => {
  const example = [
    "  ````markdown",
    "```",
    "### [m1] Duplicate ID",
    "~~~~",
    "## Non-Goals",
    "1. Numbered example",
    "```` not a closer",
    "## Acceptance",
    "",
    "* [x] Example task",
    "  `````  ",
  ].join("\n");
  const parsed = parseSpecMarkdown(
    [
      "## Milestones",
      "### [m1] First — Parse this:",
      example,
      "2. [m2] Second — Verify output",
      "## Acceptance",
      "Only real requirements apply.",
    ].join("\n"),
    { strict: true, maxMilestones: 2 },
  );
  expect(parsed.milestones).toEqual([
    { id: "m1", title: "First", acceptance: `Parse this:\n${example}` },
    { id: "m2", title: "Second", acceptance: "Verify output" },
  ]);
  expect(parsed.nonGoals).toEqual([]);
  expect(parsed.acceptance).toBe("Only real requirements apply.");
});

it("counts the complete fenced example against strict acceptance bytes, even through EOF", () => {
  const prefix = "Parse\n```md\n- [demo] ";
  const spec = `## Milestones\n- [m1] First — ${prefix}`;
  const room = 2048 - Buffer.byteLength(prefix);
  const data = "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
  expect(parseSpecMarkdown(spec + data, { strict: true }).milestones).toEqual([
    { id: "m1", title: "First", acceptance: prefix + data },
  ]);
  expect(() => parseSpecMarkdown(`${spec}${data}x`, { strict: true })).toThrow(
    /acceptance exceeds 2048 UTF-8 bytes/,
  );
});

it("clips multi-byte CJK milestones, acceptance, and non-goals by UTF-8 bytes so buildGoalContract never throws contract: is too long", () => {
  const longChineseMilestone =
    "击退中切图与三条互斥写轨：涵盖网络控制交接、世界蓝图碰撞与战斗终结互斥、完整无头联机回归脚本、断线重连恢复、慢端隔离补齐以及首样本自由移动验证，每波合并前执行受影响网络回归和视觉截图核验并保留完整证据记录。".repeat(
      2,
    );
  const longNonGoal = "禁止绕过房主权威裁决或跳过完整联机回归门禁。".repeat(40);
  const spec = [
    "## Milestones",
    ...Array.from(
      { length: 28 },
      (_, i) =>
        `- W${String(i + 1).padStart(2, "0")} · ${longChineseMilestone}`,
    ),
    "## Non-Goals",
    `- ${longNonGoal}`,
    "## Acceptance",
    "全部 28 波次通过无头规则测试与完整门禁。",
  ].join("\n");

  const contract = buildGoalContract({
    goal: "完整交付全部 28 个中文里程碑",
    spec,
    delivery: "local-merge",
    limits: { maxWaves: 28, maxParallel: 3 },
  });
  expect(contract.milestones).toHaveLength(28);
  for (const milestone of contract.milestones) {
    expect(Buffer.byteLength(milestone.title, "utf8")).toBeLessThanOrEqual(256);
    expect(Buffer.byteLength(milestone.acceptance, "utf8")).toBeLessThanOrEqual(
      2048,
    );
    expect(milestone.title).not.toContain("\uFFFD");
    expect(milestone.acceptance).not.toContain("\uFFFD");
  }
  expect(Buffer.byteLength(contract.nonGoals[0], "utf8")).toBeLessThanOrEqual(
    1024,
  );
  expect(decodeGoalContract(contract)).toEqual(contract);
});

it("normalizes full-field worker submission placeholders and snake_case task IDs on cadence_route, cadence_report, and cadence_verdict", () => {
  const preparedRoute = validateToolArguments(
    {
      name: "cadence_route",
      description: "",
      parameters: ROUTE_PLAN_PARAMETERS,
    },
    {
      type: "toolCall",
      id: "route-1",
      name: "cadence_route",
      arguments: JSON.parse(
        JSON.stringify(
          prepareRouteArguments({
            action: "plan",
            reason: "",
            hotspots: [],
            protectedTestPaths: [],
            tasks: [
              {
                id: "wave1_core",
                title: "Core",
                instructions: "Build core",
                writes: ["src/core.ts"],
                after: null,
                stage: 0,
                denyHotspots: [],
                acceptance: {
                  redBaseline: { description: "", command: "" },
                  greenCriteria: {
                    command: "node test/core.js",
                    outputAssertions: { mustMatch: [], mustNotMatch: [] },
                  },
                },
                protectedTestPaths: [],
              },
              {
                id: "Wave1_Integration",
                title: "Integrate",
                instructions: "Wire core",
                writes: ["src/index.ts"],
                after: ["wave1_core"],
                stage: 2,
              },
            ],
          }),
        ),
      ),
    },
  );
  const decodedRoute = decodeRoutePlan(JSON.stringify(preparedRoute));
  expect(decodedRoute.tasks.map((t) => t.id)).toEqual([
    "wave1-core",
    "wave1-integration",
  ]);
  expect(decodedRoute.tasks[1].after).toEqual(["wave1-core"]);
  expect(decodedRoute.tasks[0].writes).toEqual(["src/core.ts"]);
  expect(decodedRoute.tasks[0].acceptance).toEqual({
    greenCriteria: { description: "Core", command: "node test/core.js" },
  });

  const preparedReport = validateToolArguments(
    { name: "cadence_report", description: "", parameters: REPORT_PARAMETERS },
    {
      type: "toolCall",
      id: "rep-1",
      name: "cadence_report",
      arguments: JSON.parse(
        JSON.stringify(
          prepareReportArguments({
            status: "completed",
            summary: "All tests pass",
            tests: [],
            dispute: {
              kind: "",
              protectedPath: "",
              expected: "",
              observed: "",
              proposal: "",
            },
          }),
        ),
      ),
    },
  );
  expect(decodeAssignmentReport(preparedReport)).toEqual({
    status: "completed",
    summary: "All tests pass",
  });

  const preparedVerdict = validateToolArguments(
    {
      name: "cadence_verdict",
      description: "",
      parameters: VERDICT_PARAMETERS,
    },
    {
      type: "toolCall",
      id: "ver-1",
      name: "cadence_verdict",
      arguments: JSON.parse(
        JSON.stringify(
          prepareVerdictArguments({
            verdict: "approved",
            summary: "Clean diff",
            contractDrift: "",
            checkedCommands: [],
            findings: [
              {
                severity: "minor",
                path: "",
                detail: "Nit only",
                acceptanceRef: "",
              },
            ],
          }),
        ),
      ),
    },
  );
  expect(decodeVerifierVerdict(preparedVerdict)).toEqual({
    verdict: "approved",
    summary: "Clean diff",
    findings: [{ severity: "minor", detail: "Nit only" }],
  });
});

it("splits Chinese prose milestones cleanly and syncs durable per-wave agent pointers with waveIndex", () => {
  const parsed = parseSpecMarkdown(
    [
      "## 里程碑",
      "- [m1] W01 · P0 击退中切图。三条互斥写轨：证明撤权、作废、释放与重建。",
      "- [m2] **W02 · 正式小院 B1→B2**：从中文菜单进小院并完成逐帧验收。",
      "- [m3] Ship API v1.2 endpoints. Verify status codes and error handling.",
    ].join("\n"),
  );
  expect(parsed.milestones).toEqual([
    {
      id: "m1",
      title: "W01 · P0 击退中切图",
      acceptance: "三条互斥写轨：证明撤权、作废、释放与重建。",
    },
    {
      id: "m2",
      title: "W02 · 正式小院 B1→B2",
      acceptance: "从中文菜单进小院并完成逐帧验收。",
    },
    {
      id: "m3",
      title: "Ship API v1.2 endpoints",
      acceptance: "Verify status codes and error handling.",
    },
  ]);

  const agent = decodeWaveAgentRecord({
    stepId: `yard-b1-${randomUUID()}`,
    childRunId: randomUUID(),
    label: "yard-b1",
    kind: "implementation",
    status: "completed",
    taskId: "yard-b1",
  });
  expect(agent.taskId).toBe("yard-b1");

  const contract = buildGoalContract({
    goal: "Two wave sync",
    spec: "## Milestones\n- [m1] Wave one — done\n- [m2] Wave two — done",
    delivery: "local-merge",
  });
  const ledger = decodeEpicLedgerV1({
    schema: "cadence-epic/1",
    epicId: "epic-sync",
    runId: randomUUID(),
    contract,
    contractDigest: contract.contractDigest,
    targetBranch: "main",
    status: "active",
    currentWave: 1,
    waves: [
      {
        index: 0,
        milestoneIds: ["m1"],
        status: "done",
        baseCommit: OID_A,
        checkpointCommit: OID_B,
        checkpointRef: epicCheckpointRef("epic-sync", 0),
        retries: 0,
        tasks: [],
      },
      {
        index: 1,
        milestoneIds: ["m2"],
        status: "executing",
        baseCommit: OID_B,
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        tasks: [
          {
            id: "main-visual",
            title: "Main visual",
            stage: 2,
            after: [],
            writeScope: { allow: ["src/main.ts"] },
            state: "running",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
      },
    ],
    activeBreaker: null,
    updatedAt: 1000,
  });

  const planStepId = `route-plan-${randomUUID()}`;
  const planChild = randomUUID();
  const mainStepId = `main-visual-${randomUUID()}`;
  const mainChild = randomUUID();
  const steps = [
    {
      id: planStepId,
      waveIndex: 1,
      childRunId: planChild,
      kind: "planning" as const,
      status: "completed" as const,
      text: "",
      exitCode: 0,
      truncated: false,
    },
    {
      id: mainStepId,
      waveIndex: 1,
      childRunId: mainChild,
      kind: "implementation" as const,
      status: "running" as const,
      text: "",
      exitCode: null,
      truncated: false,
    },
  ];
  expect(syncEpicWaveAgents(ledger, steps)).toBe(true);
  expect(syncEpicWaveAgents(ledger, steps)).toBe(false);
  expect(ledger.waves[1].tasks[0].stepId).toBe(mainStepId);
  expect(ledger.waves[1].tasks[0].childRunId).toBe(mainChild);
  expect(ledger.waves[1].agents).toEqual([
    {
      stepId: planStepId,
      childRunId: planChild,
      label: "route-plan",
      kind: "planning",
      status: "completed",
    },
    {
      stepId: mainStepId,
      childRunId: mainChild,
      label: "main-visual",
      kind: "implementation",
      status: "running",
      taskId: "main-visual",
    },
  ]);

  const decodedRun = decodeWorkflowRun({
    id: ledger.runId,
    epoch: randomUUID(),
    goal: "Two wave sync",
    status: "running",
    phase: "implementing",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps,
    epic: projectEpicLedger(ledger),
  });
  expect(decodedRun.steps[0].waveIndex).toBe(1);
  expect(decodedRun.epic?.waves[1].agents).toHaveLength(2);
  expect(decodedRun.epic?.waves[1].tasks[0].stepId).toBe(mainStepId);
});
