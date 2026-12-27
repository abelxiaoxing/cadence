import { describe, expect, it } from "vitest";
import {
  buildGoalContract,
  type EpicLedger,
  type GoalContract,
  type WaveRecord,
} from "../src/service/contracts/epic.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import type { RoutePlan } from "../src/service/workflow-controller.ts";
import { createInitialEpicLedger } from "../src/service/workflows/epic-store.ts";
import {
  createCircuitBreaker,
  extractStructuredEscalation,
  findForbiddenCommand,
  findUnauthorizedInstall,
  isLocalTargetBranch,
  isSafeRepoWritePath,
  PolicyEvaluator,
  patternsCanOverlap,
} from "../src/service/workflows/policy-evaluator.ts";
import { plan } from "./helpers/workflow-plan.ts";

const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);
const RUN_ID = "11111111-1111-4111-8111-111111111111";

function baseContract(
  overrides: Partial<Parameters<typeof buildGoalContract>[0]> = {},
): GoalContract {
  return buildGoalContract({
    goal: "Deliver rolling-wave feature",
    spec: [
      "## Milestones",
      "- [m1] Core module — unit tests pass",
      "- [m2] Wiring — integration tests pass",
      "## Non-Goals",
      "- No remote push",
    ].join("\n"),
    delivery: "local-merge",
    installs: false,
    targetBranch: "refs/heads/main",
    limits: {
      maxWaves: 4,
      maxParallel: 3,
      maxTaskRetries: 2,
      maxWaveRetries: 2,
      maxScopeViolations: 2,
      maxVerifierRepairs: 2,
      maxBudgetUsd: 10,
    },
    ...overrides,
  });
}

function basePlan(overrides: Partial<WorkflowPlan> = {}): WorkflowPlan {
  return {
    ...plan(),
    checks: [{ name: "unit", command: "bun test", tier: "fast" }],
    policy: { installs: false },
    ...overrides,
  };
}

function validRoute(overrides: Partial<RoutePlan> = {}): RoutePlan {
  return {
    action: "plan",
    reason: "",
    waveIndex: 0,
    milestones: ["m1"],
    hotspots: ["src/index.ts"],
    tasks: [
      {
        id: "task-a",
        title: "Build A",
        instructions: "Implement module A",
        writes: ["src/a.ts", "test/a.test.ts"],
        after: [],
        stage: 1,
        writeScope: {
          allow: ["src/a.ts", "test/a.test.ts"],
          denyHotspots: ["src/index.ts"],
        },
        acceptance: {
          greenCriteria: { description: "test/a.test.ts passes" },
        },
      },
      {
        id: "task-b",
        title: "Build B",
        instructions: "Implement module B",
        writes: ["src/b.ts", "test/b.test.ts"],
        after: [],
        stage: 1,
        writeScope: {
          allow: ["src/b.ts", "test/b.test.ts"],
          denyHotspots: ["src/index.ts"],
        },
        acceptance: {
          greenCriteria: { description: "test/b.test.ts passes" },
        },
      },
      {
        id: "wire",
        title: "Wire entrypoint",
        instructions: "Export A and B from src/index.ts",
        writes: ["src/index.ts"],
        after: ["task-a", "task-b"],
        stage: 2,
        writeScope: { allow: ["src/index.ts"] },
        acceptance: {
          greenCriteria: { description: "index exports both modules" },
        },
      },
    ],
    ...overrides,
  };
}

function makeLedger(
  contract = baseContract(),
  waveOverrides?: Partial<WaveRecord>[],
): EpicLedger {
  const ledger = createInitialEpicLedger({
    runId: RUN_ID,
    contract,
    targetBranch: contract.targetBranch ?? "refs/heads/main",
    baseCommit: OID_A,
    now: 1_700_000_000_000,
  });
  if (waveOverrides) {
    for (let i = 0; i < waveOverrides.length; i++) {
      if (ledger.waves[i] && waveOverrides[i]) {
        Object.assign(ledger.waves[i], waveOverrides[i]);
      }
    }
  }
  return ledger;
}

describe("PolicyEvaluator", () => {
  const evaluator = new PolicyEvaluator();

  it("auto-approves a clean multi-stage wave plan without mutating inputs", () => {
    const contract = baseContract();
    const wavePlan = basePlan();
    const route = validRoute();
    const snapshot = JSON.stringify({ contract, wavePlan, route });

    const res = evaluator.evaluateWavePlan({
      contract,
      plan: wavePlan,
      route,
      waveIndex: 0,
      completedWaves: [],
      spentBudgetUsd: 1.5,
      requestedParallel: 2,
      now: 1_700_000_001_000,
    });

    expect(res).toEqual({ approved: true, violations: [] });
    expect(JSON.stringify({ contract, wavePlan, route })).toBe(snapshot);
  });

  it("validates local target branches and safe repository write paths", () => {
    expect(isLocalTargetBranch("refs/heads/main")).toBe(true);
    expect(isLocalTargetBranch("feature/wave-1")).toBe(true);
    expect(isLocalTargetBranch("refs/remotes/origin/main")).toBe(false);
    expect(isLocalTargetBranch("origin/main")).toBe(false);
    expect(isLocalTargetBranch("HEAD")).toBe(false);
    expect(isLocalTargetBranch("https://example.com/repo.git")).toBe(false);
    expect(isLocalTargetBranch("refs/tags/v1.0.0")).toBe(false);

    expect(isSafeRepoWritePath("src/service/workflows/rolling-wave.ts")).toBe(
      true,
    );
    expect(isSafeRepoWritePath("../outside.ts")).toBe(false);
    expect(isSafeRepoWritePath("/etc/passwd")).toBe(false);
    expect(isSafeRepoWritePath(".git/config")).toBe(false);
    expect(isSafeRepoWritePath("sub/.git/HEAD")).toBe(false);
    expect(isSafeRepoWritePath(".env.local")).toBe(false);

    const badBranch = evaluator.evaluateWavePlan({
      contract: baseContract({ targetBranch: "refs/remotes/origin/main" }),
      plan: basePlan(),
      route: validRoute(),
      waveIndex: 0,
      completedWaves: [],
    });
    expect(badBranch.approved).toBe(false);
    if (!badBranch.approved) {
      expect(badBranch.breaker.reason).toBe("out-of-contract");
      expect(badBranch.violations.some((v) => v.rule === "target-branch")).toBe(
        true,
      );
      expect(badBranch.breaker.options).not.toContain("rollback-wave");
    }

    const escapeRoute = validRoute({
      tasks: [
        {
          ...validRoute().tasks[0],
          writes: ["../escape.ts"],
          writeScope: { allow: ["../escape.ts"] },
        },
      ],
    });
    const badPath = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan(),
      route: escapeRoute,
      waveIndex: 0,
      completedWaves: [],
    });
    expect(badPath.approved).toBe(false);
    if (!badPath.approved) {
      expect(badPath.breaker.reason).toBe("conflict-or-scope");
      expect(badPath.violations.some((v) => v.rule === "write-path")).toBe(
        true,
      );
    }
  });

  it("blocks forbidden shell commands and unauthorized installs", () => {
    for (const cmd of [
      "git push origin main",
      "git push --force",
      "git -C . push",
      "rm -rf .git",
      "git reset --hard HEAD~1",
      "git filter-branch --all",
      "npm publish",
      "bun publish",
    ]) {
      expect(findForbiddenCommand(cmd), cmd).not.toBeNull();
    }
    expect(findForbiddenCommand("bun test test/epic.test.ts")).toBeNull();

    for (const cmd of [
      "npm install lodash",
      "bun add zod",
      "pnpm ci",
      "pip install requests",
      "cargo add serde",
      "go get example.com/pkg",
    ]) {
      expect(findUnauthorizedInstall(cmd), cmd).not.toBeNull();
    }
    expect(findUnauthorizedInstall("npm test")).toBeNull();
    expect(findUnauthorizedInstall("bun run verify")).toBeNull();

    const pushEval = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan({
        checks: [{ name: "bad", command: "git push --force origin main" }],
      }),
      route: validRoute(),
      waveIndex: 0,
      completedWaves: [],
    });
    expect(pushEval.approved).toBe(false);
    if (!pushEval.approved) {
      expect(pushEval.breaker.reason).toBe("out-of-contract");
      expect(
        pushEval.violations.some((v) => v.rule === "forbidden-command"),
      ).toBe(true);
    }

    const installEval = evaluator.evaluateWavePlan({
      contract: baseContract({ installs: false }),
      plan: basePlan({
        setup: [
          {
            name: "deps",
            command: "bun install",
            placement: "worktree",
          },
        ],
      }),
      route: validRoute(),
      waveIndex: 0,
      completedWaves: [],
    });
    expect(installEval.approved).toBe(false);
    if (!installEval.approved) {
      expect(installEval.breaker.reason).toBe("out-of-contract");
      expect(
        installEval.violations.some((v) => v.rule === "unauthorized-install"),
      ).toBe(true);
    }

    // Explicitly authorized installs pass when contract.installs === true.
    const allowedInstall = evaluator.evaluateWavePlan({
      contract: baseContract({ installs: true }),
      plan: basePlan({
        policy: { installs: true },
        setup: [
          {
            name: "deps",
            command: "bun install",
            placement: "worktree",
          },
        ],
      }),
      route: validRoute(),
      waveIndex: 0,
      completedWaves: [],
    });
    expect(allowedInstall.approved).toBe(true);
  });

  it("applies command and installation policy to Red argv, including Windows executables", () => {
    for (const [command, rule] of [
      [["git", "push", "origin", "main"], "forbidden-command"],
      [
        ["C:\\Program Files\\Git\\bin\\git.exe", "reset", "--hard"],
        "forbidden-command",
      ],
      [["npm.cmd", "install", "lodash"], "unauthorized-install"],
    ] as const) {
      const route = validRoute();
      route.tasks[0].acceptance!.redBaseline = {
        description: "forbidden launch",
        command: [...command],
        outputAssertions: { mustMatch: ["failed"] },
      };
      const result = evaluator.evaluateWavePlan({
        contract: baseContract(),
        plan: basePlan(),
        route,
        waveIndex: 0,
        completedWaves: [],
      });
      expect(result.violations).toContainEqual(
        expect.objectContaining({ rule, taskId: "task-a" }),
      );
    }
  });

  it("enforces pairwise-disjoint parallel writeScope.allow and denyHotspots", () => {
    // Directory overlap between independent stage-1 tasks fails.
    const overlapRoute = validRoute({
      tasks: [
        {
          id: "t1",
          title: "One",
          instructions: "Edit src/mod",
          writes: ["src/mod"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src/mod"] },
        },
        {
          id: "t2",
          title: "Two",
          instructions: "Edit src/mod/sub.ts",
          writes: ["src/mod/sub.ts"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src/mod/sub.ts"] },
        },
      ],
    });
    const overlap = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan(),
      route: overlapRoute,
      waveIndex: 1,
      completedWaves: [0],
    });
    expect(overlap.approved).toBe(false);
    if (!overlap.approved) {
      expect(overlap.breaker.reason).toBe("conflict-or-scope");
      expect(
        overlap.violations.some((v) => v.rule === "parallel-scope-overlap"),
      ).toBe(true);
      expect(overlap.breaker.options).toContain("rollback-wave");
    }

    // Dependent tasks sharing a write path are serialized, so they pass.
    const serialRoute = validRoute({
      tasks: [
        { ...overlapRoute.tasks[0] },
        { ...overlapRoute.tasks[1], after: ["t1"] },
      ],
    });
    expect(
      evaluator.evaluateWavePlan({
        contract: baseContract(),
        plan: basePlan(),
        route: serialRoute,
        waveIndex: 0,
        completedWaves: [],
      }).approved,
    ).toBe(true);

    // Stage-1 task targeting a route hotspot fails.
    const hotspotRoute = validRoute({
      hotspots: ["src/index.ts"],
      tasks: [
        {
          id: "bad-hotspot",
          title: "Edit hotspot in stage 1",
          instructions: "Edit index",
          writes: ["src/index.ts"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src/index.ts"] },
        },
      ],
    });
    const hotspotRes = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan(),
      route: hotspotRoute,
      waveIndex: 0,
      completedWaves: [],
    });
    expect(hotspotRes.approved).toBe(false);
    if (!hotspotRes.approved) {
      expect(hotspotRes.breaker.reason).toBe("conflict-or-scope");
      expect(
        hotspotRes.violations.some((v) => v.rule === "hotspot-violation"),
      ).toBe(true);
    }

    // Directory allow with narrower denyHotspots carve-out is valid at plan time.
    const carveOutRoute = validRoute({
      hotspots: ["src/index.ts"],
      tasks: [
        {
          id: "carve-out",
          title: "Feature files under src except index",
          instructions: "Edit src/feature.ts",
          writes: ["src"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src"], denyHotspots: ["src/index.ts"] },
        },
      ],
    });
    expect(
      evaluator.evaluateWavePlan({
        contract: baseContract(),
        plan: basePlan(),
        route: carveOutRoute,
        waveIndex: 0,
        completedWaves: [],
      }).approved,
    ).toBe(true);

    // Glob overlap & glob denyHotspots enforcement matching write-scope-guard.
    expect(patternsCanOverlap("src/a/*.ts", "src/a/foo.ts")).toBe(true);
    expect(patternsCanOverlap("src/**/*.ts", "src/a/b/foo.ts")).toBe(true);
    expect(patternsCanOverlap("src/**/*.ts", "src/a")).toBe(true);
    expect(patternsCanOverlap("src/a", "src/**/*.ts")).toBe(true);
    expect(patternsCanOverlap("src/**/*.ts", "src/a/b")).toBe(true);
    expect(patternsCanOverlap("src/**/*.ts", "src/a/foo.md")).toBe(false);
    expect(patternsCanOverlap("src/a/*.ts", "src/a/sub")).toBe(false);
    expect(patternsCanOverlap("src/a/*.ts", "src/a/b*.ts")).toBe(true);
    expect(patternsCanOverlap("src/a/*.ts", "src/a")).toBe(true);
    expect(patternsCanOverlap("src/a/*.ts", "src/b/*.ts")).toBe(false);
    expect(patternsCanOverlap("src/a/*.ts", "src/a/foo.md")).toBe(false);

    const globOverlapRoute = validRoute({
      tasks: [
        {
          id: "g1",
          title: "Glob task",
          instructions: "Edit ts files in src/a",
          writes: ["src/a/*.ts"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src/a/*.ts"] },
        },
        {
          id: "g2",
          title: "Concrete file in src/a",
          instructions: "Edit src/a/foo.ts",
          writes: ["src/a/foo.ts"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src/a/foo.ts"] },
        },
      ],
    });
    const globOverlap = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan(),
      route: globOverlapRoute,
      waveIndex: 0,
      completedWaves: [],
    });
    expect(globOverlap.approved).toBe(false);
    if (!globOverlap.approved) {
      expect(
        globOverlap.violations.some((v) => v.rule === "parallel-scope-overlap"),
      ).toBe(true);
    }

    const globHotspotRoute = validRoute({
      hotspots: ["src/routes/*.ts"],
      tasks: [
        {
          id: "gh",
          title: "Edit route file",
          instructions: "Edit src/routes/auth.ts",
          writes: ["src/routes/auth.ts"],
          after: [],
          stage: 1,
          writeScope: { allow: ["src/routes/auth.ts"] },
        },
      ],
    });
    const globHotspot = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan(),
      route: globHotspotRoute,
      waveIndex: 0,
      completedWaves: [],
    });
    expect(globHotspot.approved).toBe(false);
    if (!globHotspot.approved) {
      expect(
        globHotspot.violations.some((v) => v.rule === "hotspot-violation"),
      ).toBe(true);
    }
  });

  it("requires explicit acceptance criteria or wave checks and enforces maxParallel", () => {
    const noAcceptanceRoute: RoutePlan = {
      action: "plan",
      reason: "",
      tasks: [
        {
          id: "t1",
          title: "No checks",
          instructions: "Do something",
          writes: ["src/a.ts"],
          after: [],
        },
      ],
    };
    const missing = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan({ checks: [] }),
      route: noAcceptanceRoute,
      waveIndex: 0,
      completedWaves: [],
    });
    expect(missing.approved).toBe(false);
    if (!missing.approved) {
      expect(missing.breaker.reason).toBe("out-of-contract");
      expect(
        missing.violations.some((v) => v.rule === "missing-acceptance"),
      ).toBe(true);
    }

    const tooParallel = evaluator.evaluateWavePlan({
      contract: baseContract({ limits: { maxParallel: 2 } }),
      plan: basePlan(),
      route: validRoute(),
      waveIndex: 0,
      completedWaves: [],
      requestedParallel: 5,
    });
    expect(tooParallel.approved).toBe(false);
    if (!tooParallel.approved) {
      expect(tooParallel.breaker.reason).toBe("out-of-contract");
      expect(
        tooParallel.violations.some((v) => v.rule === "max-parallel"),
      ).toBe(true);
    }
  });

  it("triggers all 4 circuit-breaker red lines plus spec-dispute on wave transitions", () => {
    // 1. retry-limit (wave retries & task retries & verifier repairs)
    const retryLedger = makeLedger(baseContract(), [
      { status: "done", checkpointCommit: OID_B },
      { status: "executing", retries: 3 },
    ]);
    const retryRes = evaluator.evaluateWaveTransition({
      ledger: retryLedger,
      waveIndex: 1,
    });
    expect(retryRes.approved).toBe(false);
    if (!retryRes.approved) {
      expect(retryRes.breaker.reason).toBe("retry-limit");
      expect(retryRes.breaker.completedWaves).toEqual([0]);
      expect(retryRes.breaker.options).toEqual([
        "resume",
        "retry-wave",
        "rollback-wave",
        "abort",
      ]);
    }

    // 2. conflict-or-scope (scope violations limit + unresolvable merge conflict)
    const scopeLedger = makeLedger(baseContract(), [
      {
        status: "executing",
        tasks: [
          {
            id: "worker-a",
            title: "Worker A",
            stage: 1,
            after: [],
            writeScope: { allow: ["src/a.ts"] },
            state: "failed",
            retries: 1,
            scopeViolations: 3,
            evidence: ["touched src/index.ts"],
          },
        ],
      },
    ]);
    const scopeRes = evaluator.evaluateWaveTransition({
      ledger: scopeLedger,
      waveIndex: 0,
    });
    expect(scopeRes.approved).toBe(false);
    if (!scopeRes.approved) {
      expect(scopeRes.breaker.reason).toBe("conflict-or-scope");
      expect(scopeRes.breaker.taskId).toBe("worker-a");
    }

    const conflictRes = evaluator.evaluateWaveTransition({
      ledger: makeLedger(),
      waveIndex: 0,
      conflictDetail: "Unresolvable merge conflict on src/shared.ts",
    });
    expect(conflictRes.approved).toBe(false);
    if (!conflictRes.approved) {
      expect(conflictRes.breaker.reason).toBe("conflict-or-scope");
    }

    // 3. out-of-contract (blocked route / verifier escalate) & spec-dispute
    const blockedRouteRes = evaluator.evaluateWavePlan({
      contract: baseContract(),
      plan: basePlan(),
      route: {
        action: "blocked",
        tasks: [],
        reason: "Ambiguous breaking schema migration",
      },
      waveIndex: 0,
      completedWaves: [],
    });
    expect(blockedRouteRes.approved).toBe(false);
    if (!blockedRouteRes.approved) {
      expect(blockedRouteRes.breaker.reason).toBe("out-of-contract");
    }

    const escalateLedger = makeLedger(baseContract(), [
      {
        status: "verifying",
        verifierVerdict: {
          verdict: "escalate",
          summary: "Requires destructive DB migration outside contract",
          contractDrift: "Alters auth schema",
          findings: [{ severity: "blocker", detail: "Breaking schema change" }],
          reviewedAt: 1_700_000_002_000,
          attempt: 1,
        },
      },
    ]);
    const escalateRes = evaluator.evaluateWaveTransition({
      ledger: escalateLedger,
      waveIndex: 0,
    });
    expect(escalateRes.approved).toBe(false);
    if (!escalateRes.approved) {
      expect(escalateRes.breaker.reason).toBe("out-of-contract");
    }

    const disputeLedger = makeLedger(baseContract(), [
      {
        status: "executing",
        tasks: [
          {
            id: "builder",
            title: "Builder",
            stage: 1,
            after: [],
            writeScope: { allow: ["src/a.ts"] },
            state: "blocked",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
            specDispute: {
              id: "disp-1",
              taskId: "builder",
              kind: "contradiction",
              protectedPath: "test/locked.test.ts",
              expected: "returns 200",
              observed: "contract specifies 201",
              proposal: "Clarify expected status code",
            },
          },
        ],
      },
    ]);
    const disputeRes = evaluator.evaluateWaveTransition({
      ledger: disputeLedger,
      waveIndex: 0,
    });
    expect(disputeRes.approved).toBe(false);
    if (!disputeRes.approved) {
      expect(disputeRes.breaker.reason).toBe("spec-dispute");
    }

    // 4. budget-or-wave-cap (wave cap & budget cap, plus capOverride on resume)
    const capLedger = makeLedger(
      baseContract({ limits: { maxWaves: 1, maxBudgetUsd: 5 } }),
    );
    capLedger.spentBudgetUsd = 5.25;
    const capRes = evaluator.evaluateWaveTransition({
      ledger: capLedger,
      waveIndex: 1,
    });
    expect(capRes.approved).toBe(false);
    if (!capRes.approved) {
      expect(capRes.breaker.reason).toBe("budget-or-wave-cap");
      expect(capRes.violations.map((v) => v.rule)).toEqual([
        "wave-cap",
        "budget-cap",
      ]);
    }
    expect(
      evaluator.evaluateWaveTransition({
        ledger: capLedger,
        waveIndex: 1,
        capOverride: true,
      }).approved,
    ).toBe(true);
  });

  it("supports enforceCaps: false to skip only wave-cap and budget-cap while still enforcing all integrity and safety rules", () => {
    const capLedger = makeLedger(
      baseContract({ limits: { maxWaves: 1, maxBudgetUsd: 5 } }),
    );
    capLedger.spentBudgetUsd = 7.5;

    // Default enforceCaps (true) rejects wave-cap and budget-cap.
    const defaultRes = evaluator.evaluateWaveTransition({
      ledger: capLedger,
      waveIndex: 1,
    });
    expect(defaultRes.approved).toBe(false);
    if (!defaultRes.approved) {
      expect(defaultRes.violations.map((v) => v.rule)).toEqual([
        "wave-cap",
        "budget-cap",
      ]);
    }

    // enforceCaps: false skips wave-cap and budget-cap so an already-verified wave can land.
    expect(
      evaluator.evaluateWaveTransition({
        ledger: capLedger,
        waveIndex: 1,
        enforceCaps: false,
      }),
    ).toEqual({ approved: true, violations: [] });

    // Integrity/safety rules MUST STILL be enforced when enforceCaps: false!
    // 1. Verifier escalation
    const escalateLedger = makeLedger(
      baseContract({ limits: { maxWaves: 1, maxBudgetUsd: 5 } }),
      [
        {
          status: "verifying",
          verifierVerdict: {
            verdict: "escalate",
            summary: "Out-of-contract schema mutation",
            findings: [{ severity: "blocker", detail: "Schema drift" }],
            reviewedAt: 1_700_000_002_000,
            attempt: 1,
          },
        },
      ],
    );
    escalateLedger.spentBudgetUsd = 9;
    const escalateRes = evaluator.evaluateWaveTransition({
      ledger: escalateLedger,
      waveIndex: 0,
      enforceCaps: false,
    });
    expect(escalateRes.approved).toBe(false);
    if (!escalateRes.approved) {
      expect(escalateRes.breaker.reason).toBe("out-of-contract");
      expect(escalateRes.violations.map((v) => v.rule)).toEqual([
        "out-of-contract",
      ]);
    }

    // 2. Scope violations limit
    const scopeLedger = makeLedger(
      baseContract({
        limits: { maxWaves: 1, maxBudgetUsd: 5, maxScopeViolations: 1 },
      }),
      [
        {
          status: "executing",
          tasks: [
            {
              id: "worker-a",
              title: "Worker A",
              stage: 1,
              after: [],
              writeScope: { allow: ["src/a.ts"] },
              state: "failed",
              retries: 0,
              scopeViolations: 2,
              evidence: ["touched src/index.ts"],
            },
          ],
        },
      ],
    );
    scopeLedger.spentBudgetUsd = 9;
    const scopeRes = evaluator.evaluateWaveTransition({
      ledger: scopeLedger,
      waveIndex: 0,
      enforceCaps: false,
    });
    expect(scopeRes.approved).toBe(false);
    if (!scopeRes.approved) {
      expect(scopeRes.breaker.reason).toBe("conflict-or-scope");
      expect(scopeRes.violations.map((v) => v.rule)).toEqual([
        "scope-violations",
      ]);
    }

    // 3. Unresolved spec dispute
    const disputeLedger = makeLedger(
      baseContract({ limits: { maxWaves: 1, maxBudgetUsd: 5 } }),
      [
        {
          status: "executing",
          tasks: [
            {
              id: "builder",
              title: "Builder",
              stage: 1,
              after: [],
              writeScope: { allow: ["src/a.ts"] },
              state: "blocked",
              retries: 0,
              scopeViolations: 0,
              evidence: [],
              specDispute: {
                id: "disp-cap",
                taskId: "builder",
                kind: "contradiction",
                protectedPath: "test/locked.test.ts",
                expected: "200",
                observed: "201",
                proposal: "Clarify expected code",
              },
            },
          ],
        },
      ],
    );
    disputeLedger.spentBudgetUsd = 9;
    const disputeRes = evaluator.evaluateWaveTransition({
      ledger: disputeLedger,
      waveIndex: 0,
      enforceCaps: false,
    });
    expect(disputeRes.approved).toBe(false);
    if (!disputeRes.approved) {
      expect(disputeRes.breaker.reason).toBe("spec-dispute");
      expect(disputeRes.violations.map((v) => v.rule)).toEqual([
        "spec-dispute",
      ]);
    }

    // 4. Exhausted verifier repairs & retry limits & explicit conflict/out-of-contract details
    const exhaustedLedger = makeLedger(
      baseContract({
        limits: { maxWaves: 1, maxBudgetUsd: 5, maxVerifierRepairs: 1 },
      }),
      [
        {
          status: "verifying",
          verifierVerdict: {
            verdict: "changes_requested",
            summary: "Still failing acceptance",
            findings: [{ severity: "blocker", detail: "Missing edge case" }],
            reviewedAt: 1_700_000_003_000,
            attempt: 2,
          },
        },
      ],
    );
    exhaustedLedger.spentBudgetUsd = 9;
    const exhaustedRes = evaluator.evaluateWaveTransition({
      ledger: exhaustedLedger,
      waveIndex: 0,
      enforceCaps: false,
    });
    expect(exhaustedRes.approved).toBe(false);
    if (!exhaustedRes.approved) {
      expect(exhaustedRes.breaker.reason).toBe("retry-limit");
    }
  });

  it("extracts Phase B structured escalation errors and builds valid CircuitBreakerRecord", () => {
    const err = Object.assign(new Error("Scope violated 3 times"), {
      breakerReason: "conflict-or-scope",
      taskId: "task-a",
      evidence: ["diff: src/index.ts"],
    });
    expect(extractStructuredEscalation(err)).toEqual({
      reason: "conflict-or-scope",
      taskId: "task-a",
      evidence: ["diff: src/index.ts"],
      summary: "Scope violated 3 times",
    });
    expect(extractStructuredEscalation(new Error("plain"))).toBeNull();

    const breaker = createCircuitBreaker({
      id: "breaker-1",
      reason: "retry-limit",
      waveIndex: 1,
      summary: "Retries exhausted",
      completedWaves: [0],
      evidence: ["step-1"],
      createdAt: 1_700_000_000_000,
    });
    expect(breaker.options).toEqual([
      "resume",
      "retry-wave",
      "rollback-wave",
      "abort",
    ]);
  });
});
