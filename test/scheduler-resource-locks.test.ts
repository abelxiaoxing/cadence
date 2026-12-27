/** Scenario 6: Generic concurrency (`maxWorkers`), exclusive barriers, named
 * FIFO resource locks, worktree vs integration-only check scopes, output
 * assertions (preventing exit-0 false passes), verifier role wiring, and
 * native CLI Epic/Breaker rendering & actions. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadAgentDefinitions } from "../src/agent-registry.ts";
import type { NativeViews } from "../src/native-history.ts";
import { workflowDetails } from "../src/native-workflow-history.ts";
import {
  formatBreakerCliPrompt,
  formatEpicCliReport,
  formatEpicCliSummary,
  formatMilestoneLines,
  formatWaveDagLines,
} from "../src/native-workflow-summary.ts";
import type { EpicProjection } from "../src/service/contracts/epic.ts";
import type { WorkbenchCommand } from "../src/service/contracts/workbench.ts";
import type {
  WorkflowCheck,
  WorkflowProposal,
  WorkflowRun,
  WorkflowStep,
  WorkflowTask,
} from "../src/service/contracts/workflow.ts";
import { HOST_COST, HostCapacity } from "../src/service/host-capacity.ts";
import {
  recordBaseline,
  runnerInputs,
} from "../src/service/workflow-acceptance.ts";
import { projectConfig } from "../src/service/workflow-derived.ts";
import { WorkflowRefusal } from "../src/service/workflow-git.ts";
import { WorkflowPlanner } from "../src/service/workflows/planner.ts";
import { runEngineer } from "../src/service/workflows/recovery.ts";
import { evaluateOutputAssertions } from "../src/service/workflows/runner.ts";
import type { Live } from "../src/service/workflows/types.ts";
import type { ServiceClient } from "../src/service-client.ts";
import type { RunResult } from "../src/task-types.ts";
import { roleForPurpose } from "../src/worker-public.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

vi.mock("../src/service/workflows/recovery.ts", () => ({
  runEngineer: vi.fn(),
}));
vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<object>()),
  assertWorkflowScope: async () => [],
  assertWorkflowCommit: async () => [],
  gitHead: async () => "a".repeat(40),
  gitText: async () => "src/mod.ts | 2 ++",
  sourceIdentityAsync: async () => "checked",
}));

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeLive(cwd: string, checks: WorkflowCheck[]): Live {
  return {
    execution: { cwd, checkoutRoot: cwd, model: null, version: {} },
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      goal: "Scenario 6 checks",
      status: "running",
      phase: "verifying",
      steps: [],
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
    },
    abort: new AbortController(),
    proposal: {
      plan: { ...plan(), checks },
      digest: "a".repeat(64),
    } as unknown as WorkflowProposal,
    ...livePhases(),
  } as unknown as Live;
}

function makeStack(cwd: string, hostCapacity?: HostCapacity) {
  const stack = createWorkflowStack({
    cwd,
    root: cwd,
    hostCapacity,
    o: {
      secrets: () => [],
      owner: {
        state: "idle",
        quarantine() {},
        lease: { assert() {} },
        trackCheck() {},
      },
    },
  });
  stack.store.save = () => {};
  stack.store.write = () => ({}) as never;
  stack.store.assertRunning = () => {};
  stack.store.current = () => {};
  return stack;
}

it("enforces .cadence/config.json concurrency.maxWorkers strictly on parallel assignments", async () => {
  const dir = makeTempDir("cadence-maxworkers-");
  mkdirSync(join(dir, ".cadence"), { recursive: true });
  writeFileSync(
    join(dir, ".cadence/config.json"),
    JSON.stringify({
      concurrency: { maxWorkers: 2 },
      checks: [{ name: "unit", command: "echo ok", tier: "fast" }],
    }),
  );
  const cfg = projectConfig(dir);
  expect(cfg.concurrency?.maxWorkers).toBe(2);

  // Invalid maxWorkers values are refused cleanly.
  const badDir = makeTempDir("cadence-maxworkers-bad-");
  mkdirSync(join(badDir, ".cadence"), { recursive: true });
  for (const bad of [0, -1, 17, 1.5, "2"]) {
    writeFileSync(
      join(badDir, ".cadence/config.json"),
      JSON.stringify({ concurrency: { maxWorkers: bad } }),
    );
    let caught: unknown;
    try {
      projectConfig(badDir);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkflowRefusal);
    expect((caught as WorkflowRefusal).detail).toMatch(/maxWorkers/u);
  }

  // Planner wired with maxParallel = cfg.concurrency.maxWorkers caps concurrency strictly at 2.
  const runDir = makeTempDir("cadence-maxworkers-run-");
  const tasks: WorkflowTask[] = ["a", "b", "c", "d", "e", "f"].map((id) => ({
    id,
    title: id,
    instructions: `edit ${id}`,
    writes: [`src/${id}.ts`],
    after: [],
  }));
  const proposal = {
    plan: { ...plan(), parallel: true },
    digest: "b".repeat(64),
  } as WorkflowProposal;
  const live = {
    execution: { cwd: runDir },
    run: { id: randomUUID(), steps: [] },
    abort: new AbortController(),
    proposal,
    ...livePhases({
      routing: { planned: { action: "plan", tasks, reason: "" } },
    }),
    delivery: {
      view: { worktreeRoot: runDir },
      childPath: (id: string) => join(runDir, `wt-${id}`),
      createChild: async () => "",
      assertTip: async () => "a".repeat(40),
      update() {},
      applied() {},
      pinCheckpoint: async () => {},
      removeChild: async () => {},
    },
  } as unknown as Live;
  const { store, runner, verifier } = makeStack(runDir);
  runner.gitStep = (async (_l, _c, _name, work) =>
    work(vi.fn(), vi.fn())) as typeof runner.gitStep;
  runner.commit = async () => "a".repeat(40);
  runner.setup = async () => {};
  verifier.verifyAndRepair = vi.fn(async () => {});
  const planner = new WorkflowPlanner(
    store,
    runner,
    verifier,
    cfg.concurrency!.maxWorkers!,
  );
  let active = 0;
  let peak = 0;
  vi.mocked(runEngineer)
    .mockReset()
    .mockImplementation(async (_s, _r, _v, _l, tree, _p, job) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return {
        source: "checked",
        scope: job!.task!.writes,
        summary: `done ${job!.task!.id}`,
        fixed: recordBaseline(
          proposal.digest,
          runnerInputs(tree, "", proposal.plan),
          [],
          {},
        ),
      };
    });
  await planner.assignments(live, runDir, proposal);
  expect(peak).toBe(2);
  expect(live.run.tasks?.every((t) => t.state === "completed")).toBe(true);
});

it("runner.check enforces exclusive global non-overlap and same-resourceLock FIFO while distinct locks run concurrently", async () => {
  const dir = makeTempDir("cadence-locks-");
  const capacity = new HostCapacity(
    { cores: () => 8, memory: () => 64 * 1024 ** 3 },
    () => 1000,
  );
  const { runner } = makeStack(dir, capacity);
  const live = makeLive(dir, []);
  const timeline: string[] = [];
  const runningNow = new Set<string>();
  const resolvers = new Map<string, () => void>();
  const overlapWithExclusive: string[] = [];
  const dbConcurrentPeaks: number[] = [];

  const okResult = (output = "ok"): RunResult => ({
    outcome: "completed",
    closed: true,
    exitCode: 0,
    signal: null,
    durationMs: 1,
    text: "",
    output,
    truncated: false,
  });

  runner.run = (async (_live, _cwd, op) => {
    const name = "check" in op ? op.check.name : "git";
    timeline.push(`start:${name}`);
    if (name === "excl" && runningNow.size > 0)
      overlapWithExclusive.push(...runningNow);
    if (runningNow.has("excl")) overlapWithExclusive.push(name);
    runningNow.add(name);
    const activeDb = [...runningNow].filter((n) => n.startsWith("db-")).length;
    dbConcurrentPeaks.push(activeDb);
    await new Promise<void>((resolve) => {
      resolvers.set(name, resolve);
    });
    runningNow.delete(name);
    timeline.push(`end:${name}`);
    return okResult();
  }) as typeof runner.run;

  const finish = async (name: string) => {
    resolvers.get(name)?.();
    resolvers.delete(name);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const db1 = runner.check(
    live,
    dir,
    { name: "db-1", command: "echo db1", tier: "fast", resourceLock: "db" },
    "db-1",
  );
  const db2 = runner.check(
    live,
    dir,
    { name: "db-2", command: "echo db2", tier: "fast", resourceLock: "db" },
    "db-2",
  );
  const gpu1 = runner.check(
    live,
    dir,
    {
      name: "gpu-1",
      command: "echo gpu1",
      tier: "integration",
      resourceLock: "gpu",
    },
    "gpu-1",
  );
  const excl = runner.check(
    live,
    dir,
    { name: "excl", command: "echo excl", tier: "heavy", exclusive: true },
    "excl",
  );
  const plain = runner.check(
    live,
    dir,
    { name: "plain", command: "echo plain", tier: "fast" },
    "plain",
  );

  await tick();
  // db-1 and gpu-1 start concurrently; db-2 waits on "db"; excl waits for drain; plain waits behind excl.
  expect(timeline).toEqual(["start:db-1", "start:gpu-1"]);
  await finish("db-1");
  // db-2 arrived before excl, so db-2 gets "db" next while gpu-1 is still active.
  expect(timeline).toEqual([
    "start:db-1",
    "start:gpu-1",
    "end:db-1",
    "start:db-2",
  ]);
  await finish("gpu-1");
  await finish("db-2");
  // Now completely drained -> excl runs alone!
  expect(timeline).toContain("start:excl");
  expect(timeline).not.toContain("start:plain");
  await finish("excl");
  // After excl completes, plain runs.
  expect(timeline).toContain("start:plain");
  await finish("plain");
  await Promise.all([db1, db2, gpu1, excl, plain]);

  expect(overlapWithExclusive).toEqual([]);
  expect(Math.max(...dbConcurrentPeaks)).toBe(1);
  expect(timeline.indexOf("end:db-1")).toBeLessThan(
    timeline.indexOf("start:db-2"),
  );
  expect(timeline.indexOf("end:db-2")).toBeLessThan(
    timeline.indexOf("start:excl"),
  );
  expect(timeline.indexOf("end:excl")).toBeLessThan(
    timeline.indexOf("start:plain"),
  );
});

it("runner.checks skips integration-only checks in worktree scope and runs all tiers in integration scope", async () => {
  const dir = makeTempDir("cadence-scope-");
  const capacity = new HostCapacity(
    { cores: () => 8, memory: () => 64 * 1024 ** 3 },
    () => 1000,
  );
  const { runner } = makeStack(dir, capacity);
  const checks: WorkflowCheck[] = [
    {
      name: "heavy-e2e",
      command: "echo heavy",
      tier: "heavy",
      scope: "integration-only",
      exclusive: true,
    },
    {
      name: "int-db",
      command: "echo int",
      tier: "integration",
      scope: "integration-only",
      resourceLock: "db",
    },
    {
      name: "unit-fast",
      command: "echo fast",
      tier: "fast",
      scope: "worktree",
    },
    {
      name: "lint-default",
      command: "echo lint",
      tier: "fast",
    },
  ];
  const live = makeLive(dir, checks);
  const executed: string[] = [];
  const seenCosts: unknown[] = [];
  const originalCapRun = capacity.run.bind(capacity);
  capacity.run = ((cost, signal, work, queued, options) => {
    seenCosts.push({ cost, options });
    return originalCapRun(cost, signal, work, queued, options);
  }) as typeof capacity.run;
  runner.run = (async (_live, _cwd, op) => {
    if ("check" in op) executed.push(op.check.name);
    return {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      signal: null,
      durationMs: 1,
      text: "",
      output: "ok",
      truncated: false,
    };
  }) as typeof runner.run;

  // Phase 1 worktree verification: skips integration-only checks cleanly.
  const wtObserved: WorkflowStep[] = [];
  const wtVerdict = await runner.checks(
    live,
    dir,
    live.proposal!.plan,
    false,
    wtObserved,
    { executionScope: "worktree" },
  );
  expect(wtVerdict).toBe("passed");
  expect(executed).toEqual(["unit-fast", "lint-default"]);
  expect(wtObserved).toHaveLength(2);
  expect(wtObserved.every((s) => s.status === "completed")).toBe(true);

  // Phase 2 integration verification: runs all checks in fast -> integration -> heavy order.
  executed.length = 0;
  seenCosts.length = 0;
  const intObserved: WorkflowStep[] = [];
  const intVerdict = await runner.checks(
    live,
    dir,
    live.proposal!.plan,
    false,
    intObserved,
    { executionScope: "integration" },
  );
  expect(intVerdict).toBe("passed");
  expect(executed).toEqual([
    "unit-fast",
    "lint-default",
    "int-db",
    "heavy-e2e",
  ]);
  expect(seenCosts).toEqual([
    { cost: HOST_COST.light, options: undefined },
    { cost: HOST_COST.light, options: undefined },
    { cost: HOST_COST.integration, options: { resourceLock: "db" } },
    { cost: HOST_COST.heavy, options: { exclusive: true } },
  ]);
});

it("evaluateOutputAssertions and runner.checks reject exit-code-0 false passes and pass when assertions hold", async () => {
  // Pure helper checks.
  expect(evaluateOutputAssertions("3 passed\n", undefined)).toEqual({
    ok: true,
    failures: [],
  });
  expect(
    evaluateOutputAssertions("3 passed\n", {
      mustMatch: ["\\d+ passed"],
      mustNotMatch: ["SKIPPED", "0 passed"],
    }),
  ).toEqual({ ok: true, failures: [] });
  const missed = evaluateOutputAssertions("all done\n", {
    mustMatch: ["\\d+ passed"],
  });
  expect(missed.ok).toBe(false);
  expect(missed.failures[0]).toContain("did not match");
  const forbidden = evaluateOutputAssertions("3 passed (1 SKIPPED)\n", {
    mustMatch: ["\\d+ passed"],
    mustNotMatch: ["SKIPPED"],
  });
  expect(forbidden.ok).toBe(false);
  expect(forbidden.failures[0]).toContain("forbidden pattern");

  // Real exit-code-0 subprocess checks through WorkflowRunner.check & checks.
  const dir = makeTempDir("cadence-assertions-");
  const { runner } = makeStack(dir);

  // 1) Exit 0 but missing mustMatch -> FAILED!
  const missCheck: WorkflowCheck = {
    name: "miss-pattern",
    command: `${JSON.stringify(process.execPath)} -e "console.log('ran nothing')"`,
    tier: "fast",
    outputAssertions: { mustMatch: ["[1-9]\\d* tests passed"] },
  };
  const liveMiss = makeLive(dir, [missCheck]);
  const missSteps: WorkflowStep[] = [];
  const missVerdict = await runner.checks(
    liveMiss,
    dir,
    liveMiss.proposal!.plan,
    false,
    missSteps,
  );
  expect(missVerdict).toBe("fast-failed");
  expect(missSteps[0].status).toBe("failed");
  expect(missSteps[0].exitCode).toBe(0);
  expect(missSteps[0].text).toContain("did not match");

  // 2) Exit 0 but matches mustNotMatch (on stderr) -> FAILED!
  const forbidCheck: WorkflowCheck = {
    name: "forbid-pattern",
    command: `${JSON.stringify(process.execPath)} -e "console.log('5 tests passed'); console.error('FATAL: skipped suite')"`,
    tier: "fast",
    outputAssertions: {
      mustMatch: ["5 tests passed"],
      mustNotMatch: ["FATAL:"],
    },
  };
  const liveForbid = makeLive(dir, [forbidCheck]);
  const forbidSteps: WorkflowStep[] = [];
  const forbidVerdict = await runner.checks(
    liveForbid,
    dir,
    liveForbid.proposal!.plan,
    false,
    forbidSteps,
  );
  expect(forbidVerdict).toBe("fast-failed");
  expect(forbidSteps[0].status).toBe("failed");
  expect(forbidSteps[0].exitCode).toBe(0);
  expect(forbidSteps[0].text).toContain("forbidden pattern");

  // 3) Exit 0 and satisfies both mustMatch & mustNotMatch -> PASSED!
  const passCheck: WorkflowCheck = {
    name: "pass-assertions",
    command: `${JSON.stringify(process.execPath)} -e "console.log('5 tests passed cleanly')"`,
    tier: "fast",
    outputAssertions: {
      mustMatch: ["[1-9]\\d* tests passed"],
      mustNotMatch: ["FATAL:", "SKIPPED"],
    },
  };
  const livePass = makeLive(dir, [passCheck]);
  const passSteps: WorkflowStep[] = [];
  const passVerdict = await runner.checks(
    livePass,
    dir,
    livePass.proposal!.plan,
    false,
    passSteps,
  );
  expect(passVerdict).toBe("passed");
  expect(passSteps[0].status).toBe("completed");
  expect(passSteps[0].exitCode).toBe(0);
});

it("supports independent-verifier role resolution and rejects writable review worker launches", async () => {
  expect(roleForPurpose("verify")).toBe("independent-verifier");
  expect(
    loadAgentDefinitions().some((def) => def.role === "independent-verifier"),
  ).toBe(true);

  const dir = makeTempDir("cadence-verify-role-");
  const { runner } = makeStack(dir);
  const live = makeLive(dir, []);
  await expect(
    runner.worker(
      live,
      dir,
      "verify-wave-1",
      "Verify wave 1",
      false,
      live.execution.version,
      undefined,
      "review",
    ),
  ).rejects.toThrow("stale");
});

it("formats Epic milestones, Phase 0/1/2 Wave DAG, Verifier verdict, and Breaker CLI actions", async () => {
  const epic: EpicProjection = {
    epicId: "epic-payments",
    status: "blocked",
    currentWave: 1,
    totalWaves: 2,
    contractDigest: "a".repeat(64),
    limits: {
      maxWaves: 8,
      maxParallel: 4,
      maxTaskRetries: 2,
      maxWaveRetries: 2,
      maxScopeViolations: 2,
      maxVerifierRepairs: 2,
    },
    milestones: [
      {
        id: "m1",
        title: "Core schema",
        acceptance: "Types compile cleanly",
        status: "done",
      },
      {
        id: "m2",
        title: "Checkout API",
        acceptance: "Integration checks pass",
        status: "blocked",
      },
    ],
    waves: [
      {
        index: 0,
        milestoneIds: ["m1"],
        status: "done",
        baseCommit: "1".repeat(40),
        checkpointCommit: "2".repeat(40),
        checkpointRef: "refs/cadence/epics/epic-payments/wave-0",
        retries: 0,
        tasks: [
          {
            id: "schema",
            title: "Define contract",
            stage: 0,
            after: [],
            writeScope: { allow: ["src/schema.ts"] },
            state: "completed",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
        verifierVerdict: {
          verdict: "approved",
          summary: "Contract matches Goal Contract.",
          findings: [],
          reviewedAt: 1000,
          attempt: 1,
        },
      },
      {
        index: 1,
        milestoneIds: ["m2"],
        status: "blocked",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 2,
        tasks: [
          {
            id: "api-worker",
            title: "Implement API",
            stage: 1,
            after: [],
            writeScope: {
              allow: ["src/api/"],
              denyHotspots: ["package.json"],
            },
            acceptance: {
              redBaseline: {
                description: "POST /pay fails before implementation",
                observed: "failed",
              },
              greenCriteria: {
                description: "POST /pay returns 200",
                outputAssertions: { mustMatch: ["200 OK"] },
              },
              protectedTestPaths: ["test/pay.test.ts"],
            },
            state: "failed",
            retries: 2,
            scopeViolations: 1,
            evidence: ["test/pay.test.ts failed"],
            specDispute: {
              id: "disp-1",
              taskId: "api-worker",
              kind: "contradiction",
              protectedPath: "test/pay.test.ts",
              expected: "200 OK",
              observed: "201 Created",
              proposal: "Clarify expected HTTP status code",
            },
          },
          {
            id: "wire-routes",
            title: "Wire router",
            stage: 2,
            after: ["api-worker"],
            writeScope: { allow: ["src/router.ts"] },
            state: "pending",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
        verifierVerdict: {
          verdict: "changes_requested",
          summary: "Status code mismatch against acceptance.",
          findings: [
            {
              severity: "blocker",
              path: "src/api/pay.ts",
              detail: "Returns 201 instead of 200",
              acceptanceRef: "m2",
            },
          ],
          reviewedAt: 2000,
          attempt: 1,
        },
      },
    ],
    activeBreaker: {
      id: "brk-1",
      reason: "retry-limit",
      waveIndex: 1,
      taskId: "api-worker",
      summary: "Exceeded maxTaskRetries on api-worker.",
      completedWaves: [0],
      evidence: ["results/step-1.json", "test/pay.test.ts"],
      options: ["resume", "retry-wave", "rollback-wave", "abort"],
      createdAt: 3000,
    },
  };
  const epicRun: WorkflowRun = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Payments rollout",
    status: "paused",
    phase: "verifying",
    steps: [],
    notice: "Paused at circuit breaker",
    mergedCommit: null,
    humanReviewed: false,
    epic,
  };

  // Non-epic runs yield empty/null outputs.
  const plainRun: WorkflowRun = {
    ...epicRun,
    status: "running",
    epic: undefined,
  };
  expect(formatEpicCliSummary(plainRun)).toBe("");
  expect(formatMilestoneLines(plainRun)).toEqual([]);
  expect(formatWaveDagLines(plainRun)).toEqual([]);
  expect(formatBreakerCliPrompt(plainRun)).toBeNull();
  expect(formatEpicCliReport(plainRun)).toBe("");

  // Epic CLI formatting checks.
  expect(formatEpicCliSummary(epicRun)).toContain(
    "Epic epic-payments [blocked] · wave 2/2 · milestones 1/2 · verifier: changes_requested · breaker: retry-limit",
  );
  const report = formatEpicCliReport(epicRun);
  expect(report).toContain("Phase 0 · Contract / Skeleton");
  expect(report).toContain("Phase 1 · Parallel Worktrees");
  expect(report).toContain("Phase 2 · Serial Integration");
  expect(report).toContain("refs/cadence/epics/epic-payments/wave-0");
  expect(report).toContain("deny: package.json");
  expect(report).toContain("red=failed");
  expect(report).toContain("spec-dispute [contradiction @ test/pay.test.ts]");
  expect(report).toContain("Verifier: changes_requested (attempt #1)");
  expect(report).toContain(
    "[blocker] src/api/pay.ts: Returns 201 instead of 200",
  );
  expect(report).toContain("Completed waves preserved: Wave 1");
  expect(report).toContain("resume (continue from paused wave)");

  // Native CLI history details dispatches confirmed workflow-resume and workflow-rollback.
  const dispatched: WorkbenchCommand[] = [];
  const fakeClient = {
    workbenchRead: async () => ({
      kind: "ok" as const,
      value: {
        kind: "workflow" as const,
        response: { type: "run" as const, run: epicRun },
      },
    }),
    workbenchCommand: async (command: WorkbenchCommand) => {
      dispatched.push(command);
      return {
        kind: "ok" as const,
        value: { kind: "accepted" as const, commandId: command.commandId },
      };
    },
  } as unknown as ServiceClient;
  const selections = [
    "Resolve circuit breaker",
    "retry-wave",
    "Rollback to wave checkpoint",
    "Wave 1 • refs/cadence/epics/epic-payments/wave-0 @ 2222222",
    "Return",
  ];
  const notifications: string[] = [];
  const ui: NativeViews = {
    select: async () => selections.shift(),
    input: async () => "retry after fixing fixture",
    show: async () => {},
    confirm: async () => true,
    notify: (msg) => notifications.push(msg),
    current: () => {},
    signal: new AbortController().signal,
  };
  await workflowDetails(fakeClient, ui, epicRun.id);
  expect(dispatched).toHaveLength(2);
  expect(dispatched[0]).toMatchObject({
    kind: "workflow-resume",
    runId: epicRun.id,
    breakerId: "brk-1",
    decision: "retry-wave",
    note: "retry after fixing fixture",
  });
  expect(Object.hasOwn(dispatched[0], "epoch")).toBe(false);
  expect(dispatched[1]).toMatchObject({
    kind: "workflow-rollback",
    runId: epicRun.id,
    waveIndex: 0,
  });
  expect(Object.hasOwn(dispatched[1], "epoch")).toBe(false);
  expect(notifications).toHaveLength(2);
});
