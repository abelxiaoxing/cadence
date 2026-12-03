import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import {
  AttemptFailure,
  decodeRecoveryDecision,
  type RecoveryDecision,
  type RecoveryLevel,
  type RecoveryPorts,
  VerificationGate,
} from "../src/service/workflow-controller.ts";
import { reviewReport, reviewVerdict } from "../src/service/workflow-report.ts";
import { ReviewLedger } from "../src/service/workflow-review-ledger.ts";
import {
  HEAVY_PRE_REVIEW_MS,
  recordCheckTiming,
} from "../src/service/workflow-triage.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { stagedPlan as plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const issue = (
  id: string,
  overrides: Partial<{
    source: string;
    family: string;
    familySummary: string;
    evidence: string;
    verify: string;
    writes: string[];
  }> = {},
) => ({
  id,
  evidence: `${id} evidence`,
  verify: `${id} verify`,
  writes: ["src/a.ts"],
  ...overrides,
});

it("ReviewLedger counts once per family per round, resists slug renaming, and requires targeted repair before incrementing", () => {
  const ledger = new ReviewLedger();
  // Round 1: initial finding allocates F01 (unresolvedAfterRepair starts at 0).
  const r1 = ledger.recordReview({
    approved: false,
    blockers: [
      issue("first-slug", {
        source: "AC-3",
        family: "new",
        familySummary: "Modal dismiss breaks background focus",
      }),
    ],
    candidate: "1".repeat(40),
    reviewStep: "review-1",
  });
  expect(r1.createdFamilies).toEqual(["F01"]);
  expect(r1.hitFamilies).toEqual(["F01"]);
  expect(r1.escalateFamilies).toEqual([]);
  expect(ledger.snapshot().families[0].unresolvedAfterRepair).toBe(0);

  // Unrepaired round (e.g. skipped repair / build failed before repair): does NOT increment.
  const rUnrepaired = ledger.recordReview({
    approved: false,
    blockers: [issue("same-slug-no-repair", { source: "AC-3", family: "F01" })],
    candidate: "1".repeat(40),
    reviewStep: "review-1b",
  });
  expect(ledger.snapshot().families[0].unresolvedAfterRepair).toBe(0);
  expect(rUnrepaired.escalateFamilies).toEqual([]);

  // Targeted repair #1 runs, then independent review finds 5 counterexamples
  // with renamed slugs under the SAME family F01 -> counts ONCE (unresolvedAfterRepair = 1).
  ledger.markRepaired(["F01"]);
  const r2 = ledger.recordReview({
    approved: false,
    blockers: [
      issue("renamed-slug-1", { source: "AC-3", family: "F01" }),
      issue("renamed-slug-2", { source: "AC-3", family: "F01" }),
      issue("renamed-slug-3", { source: "AC-3", family: "F01" }),
      issue("renamed-slug-4", { source: "AC-3", family: "F01" }),
      issue("renamed-slug-5", { source: "AC-3", family: "F01" }),
    ],
    candidate: "2".repeat(40),
    reviewStep: "review-2",
  });
  expect(r2.hitFamilies).toEqual(["F01"]);
  expect(r2.escalateFamilies).toEqual([]);
  expect(ledger.snapshot().families[0].unresolvedAfterRepair).toBe(1);

  // Targeted repair #2 runs, then independent review STILL fails F01 under yet
  // another slug -> unresolvedAfterRepair = 2 -> escalates to architectural replan.
  ledger.markRepaired(["F01"]);
  const r3 = ledger.recordReview({
    approved: false,
    blockers: [
      issue("totally-different-slug", { source: "AC-3", family: "F01" }),
    ],
    candidate: "3".repeat(40),
    reviewStep: "review-3",
  });
  expect(ledger.snapshot().families[0].unresolvedAfterRepair).toBe(2);
  expect(r3.escalateFamilies).toEqual(["F01"]);
  expect(r3.exhaustedFamilies).toEqual([]);
});

it("all prior cases need independent closure on a different candidate; omission, contradiction and recycled IDs earn no progress", () => {
  for (const [candidate, refs, nextId, advances] of [
    ["c2", ["F01/header", "F01/receipt"], "sidebar", true],
    ["c2", ["F02/header", "F01/receipt"], "sidebar", false],
    ["c2", ["F01/header"], "sidebar", false],
    ["c2", ["F01/header", "F01/receipt"], "receipt", false],
    ["c1", ["F01/header", "F01/receipt"], "sidebar", false],
  ] as const) {
    const ledger = new ReviewLedger();
    ledger.recordReview({
      approved: false,
      candidate: "initial",
      reviewStep: "initial",
      blockers: [issue("header")],
    });
    ledger.recordReview({
      approved: false,
      candidate: "c0",
      reviewStep: "r0",
      blockers: [
        issue("header", { family: "F01" }),
        issue("receipt", { family: "F01" }),
      ],
    });
    ledger.markRepaired(["F01"], true);
    ledger.recordReview({
      approved: false,
      candidate: "c1",
      reviewStep: "r1",
      blockers: [
        issue("header", { family: "F01" }),
        issue("receipt", { family: "F01" }),
      ],
    });
    ledger.markRepaired(["F01"], true);
    const result = ledger.recordReview({
      approved: false,
      candidate,
      reviewStep: "r2",
      blockers: [issue(nextId, { family: "F01" })],
      verifiedCases: refs.map((ref) => ({
        ref,
        evidence: `Checked ${ref} in the candidate's rendered output`,
      })),
    });
    expect(result.exhaustedFamilies).toEqual(advances ? [] : ["F01"]);
    expect(result.repairKeys).toEqual(advances ? ["F01@4"] : ["F01"]);
    expect(ledger.snapshot().families[0].status).toBe("open");
    if (advances)
      expect(ledger.snapshot().families[0].openCases.map((c) => c.id)).toEqual([
        "sidebar",
      ]);
  }
});

it("a case discovered halfway through two redesigns did not fail both", () => {
  const ledger = new ReviewLedger();
  const reject = (round: number, ids: string[], fixed: string[] = []) =>
    ledger.recordReview({
      approved: false,
      reviewStep: `r${round}`,
      candidate: `c${round}`,
      blockers: ids.map((id) => issue(id, { family: round ? "F01" : "new" })),
      verifiedCases: fixed.map((id) => ({
        ref: `F01/${id}`,
        evidence: `a.ts now satisfies ${id}`,
      })),
    });
  reject(0, ["old"]);
  ledger.markRepaired(["F01"], true);
  reject(1, ["old", "later"]);
  ledger.markRepaired(["F01"], true);
  expect(reject(2, ["later"], ["old"]).exhaustedFamilies).toEqual([]);
  expect(ledger.snapshot().families[0].replanRoutes).toBe(1);
  ledger.markRepaired(["F01"], true);
  expect(reject(3, ["later"]).exhaustedFamilies).toEqual(["F01"]);
});

it("an architectural escalation for one family is not charged to a newly discovered sibling", () => {
  const ledger = new ReviewLedger();
  const reject = (n: number, sibling = false) =>
    ledger.recordReview({
      approved: false,
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      blockers: [
        issue("send", { family: n ? "F01" : "new" }),
        ...(sibling ? [issue("menu", { family: "new" })] : []),
      ],
    });
  reject(0);
  ledger.markRepaired(["F01"]);
  reject(1);
  ledger.markRepaired(["F01"]);
  const r = reject(2, true);
  expect(r.escalateFamilies).toEqual(["F01"]);
  ledger.markRepaired(r.hitFamilies, true);
  expect(
    ledger
      .snapshot()
      .families.map((f) => [f.repairedSinceReview, f.replanRoutes]),
  ).toEqual([
    [true, 1],
    [true, 0],
  ]);
});

it("ReviewLedger never silently closes omitted open families and escalates immediately on reopen", () => {
  const ledger = new ReviewLedger();
  ledger.recordReview({
    approved: false,
    blockers: [
      issue("a", {
        source: "AC-1",
        family: "new",
        familySummary: "Behavior A",
      }),
      issue("b", {
        source: "AC-2",
        family: "new",
        familySummary: "Behavior B",
      }),
    ],
    candidate: "1".repeat(40),
    reviewStep: "review-1",
  });

  // Reviewer rejects with only F02 and omits F01 (without closedFamilies): F01 stays open!
  ledger.markRepaired(["F01", "F02"]);
  ledger.recordReview({
    approved: false,
    blockers: [issue("b-again", { source: "AC-2", family: "F02" })],
    candidate: "2".repeat(40),
    reviewStep: "review-2",
  });
  const afterOmit = ledger.snapshot().families;
  expect(afterOmit.find((f) => f.id === "F01")?.status).toBe("open");
  expect(afterOmit.find((f) => f.id === "F02")?.status).toBe("open");

  // Explicit closedFamilies transitions F01 to verified.
  ledger.markRepaired(["F02"]);
  ledger.recordReview({
    approved: false,
    blockers: [issue("b-3", { source: "AC-2", family: "F02" })],
    closedFamilies: ["F01"],
    candidate: "3".repeat(40),
    reviewStep: "review-3",
  });
  expect(ledger.snapshot().families.find((f) => f.id === "F01")?.status).toBe(
    "verified",
  );

  // Re-appearance of F01 transitions it to reopened and immediately escalates.
  const reopened = ledger.recordReview({
    approved: false,
    blockers: [issue("a-regressed", { source: "AC-1", family: "F01" })],
    candidate: "4".repeat(40),
    reviewStep: "review-4",
  });
  expect(ledger.snapshot().families.find((f) => f.id === "F01")?.status).toBe(
    "reopened",
  );
  expect(reopened.escalateFamilies).toEqual(["F01"]);
});

it("ReviewLedger flags classification audit under repeated new allocations for one source and marks 2-route replan exhaustion", () => {
  const ledger = new ReviewLedger();
  const r1 = ledger.recordReview({
    approved: false,
    blockers: [
      issue("c1", { source: "AC-4", family: "new", familySummary: "Case 1" }),
      issue("c2", { source: "AC-4", family: "new", familySummary: "Case 2" }),
      issue("c3", { source: "AC-4", family: "new", familySummary: "Case 3" }),
    ],
    candidate: "1".repeat(40),
    reviewStep: "review-1",
  });
  // Never auto-merged or dropped: all 3 remain tracked AND AC-4 triggers audit.
  expect(r1.createdFamilies).toEqual(["F01", "F02", "F03"]);
  expect(r1.auditSources).toEqual(["AC-4"]);
  expect(ledger.briefForReview([])).toContain("Classification audit required");
  expect(ledger.briefForReview([])).toContain("AC-4");

  // Two distinct architectural replan routes on F01 both fail -> exhaustedFamilies.
  ledger.markRepaired(["F01"], true);
  ledger.recordReview({
    approved: false,
    blockers: [issue("c1-r2", { source: "AC-4", family: "F01" })],
    candidate: "2".repeat(40),
    reviewStep: "review-2",
  });
  ledger.markRepaired(["F01"], true);
  const r3 = ledger.recordReview({
    approved: false,
    blockers: [issue("c1-r3", { source: "AC-4", family: "F01" })],
    candidate: "3".repeat(40),
    reviewStep: "review-3",
  });
  expect(r3.exhaustedFamilies).toEqual(["F01"]);
  const replanBrief = ledger.briefForReplan(["F01"], ["src/ui.tsx (4x)"], []);
  expect(replanBrief).toContain(
    "Two genuinely distinct architectural replan routes",
  );
  expect(replanBrief).toContain("src/ui.tsx (4x)");

  // Unrelated acceptance source in a later round is NOT poisoned by AC-4's open audit flag.
  const rUnrelated = ledger.recordReview({
    approved: false,
    blockers: [
      issue("other-ac", {
        source: "AC-9",
        family: "new",
        familySummary: "Unrelated AC-9 issue",
      }),
    ],
    candidate: "4".repeat(40),
    reviewStep: "review-4",
  });
  expect(rUnrelated.auditSources).toEqual([]);

  // Closing all families under AC-4 prunes AC-4 from active auditSources.
  ledger.recordReview({
    approved: false,
    blockers: [issue("other-ac-2", { source: "AC-9", family: "F04" })],
    closedFamilies: ["F01", "F02", "F03"],
    candidate: "5".repeat(40),
    reviewStep: "review-5",
  });
  expect(ledger.snapshot().auditSources).toEqual([]);
});

it("reviewVerdict and reviewReport support V4 structured fields, keep legacy 4-field issues, and refuse invalid or secret-tainted selectors", () => {
  const v4 = reviewVerdict(
    JSON.stringify({
      approved: false,
      summary: "Needs focus fix",
      blockingIssues: [
        issue("focus-trap", {
          source: "AC-2",
          family: "new",
          familySummary: "Dialog loses focus on Escape",
          writes: ["src/untouched.ts"],
        }),
      ],
      closedFamilies: ["F01"],
      pendingBrowser: ["Confirm modal focus ring in Chromium"],
    }),
  );
  expect(v4).toMatchObject({
    approved: false,
    closedFamilies: ["F01"],
    pendingBrowser: ["Confirm modal focus ring in Chromium"],
  });
  expect(
    (v4?.blockingIssues[0] as { family?: string } | undefined)?.family,
  ).toBe("new");

  // Legacy 4-field issue remains valid.
  const legacy = reviewVerdict(
    JSON.stringify({
      approved: false,
      summary: "Legacy",
      blockingIssues: [issue("legacy-id")],
    }),
  );
  expect(legacy?.approved).toBe(false);
  expect(legacy?.blockingIssues).toHaveLength(1);

  // Unknown key, invalid family ref, and "new" inside closedFamilies are rejected.
  expect(
    reviewVerdict(
      JSON.stringify({
        approved: false,
        summary: "bad",
        blockingIssues: [{ ...issue("x"), extra: 1 }],
      }),
    ),
  ).toBeNull();
  expect(
    reviewVerdict(
      JSON.stringify({
        approved: false,
        summary: "bad",
        blockingIssues: [issue("x", { family: "bad-ref" })],
      }),
    ),
  ).toBeNull();
  expect(
    reviewVerdict(
      JSON.stringify({
        approved: false,
        summary: "bad",
        blockingIssues: [],
        closedFamilies: ["new"],
      }),
    ),
  ).toBeNull();

  // Secret inside writes demotes structured issue to sanitized text (never an editing target).
  const secret = "sk-secret-token-value";
  const sanitized = reviewReport(
    JSON.stringify({
      approved: false,
      summary: `Saw ${secret}`,
      blockingIssues: [
        issue("leak-check", {
          family: "F01",
          writes: [`src/${secret}.ts`],
          evidence: `Failed with ${secret}`,
        }),
      ],
    }),
    [secret],
  );
  expect(sanitized.text).not.toContain(secret);
  const parsed = JSON.parse(sanitized.text);
  expect(typeof parsed.blockingIssues[0]).toBe("string");
});

const runStage4Order = async (heavyDurationMs: number | null) => {
  const order: string[] = [];
  const p = plan();
  p.delivery = "working-copy";
  p.checks = [
    { name: "unit", command: "bun test", tier: "fast" },
    { name: "browser", command: "bun run e2e", tier: "heavy" },
  ];
  const live = {
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [] as string[],
    ...livePhases(),
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      steps: [] as unknown[],
      phase: "starting",
    },
  } as unknown as Live;
  const proposal = {
    digest: "b".repeat(64),
    plan: p,
  } as unknown as WorkflowProposal;
  const { workflows, store, runner, verifier, planner, knowledge } =
    createWorkflowStack({
      cwd: "/fixture",
      root: "/fixture",
      o: { secrets: () => [] },
    });
  const timings =
    heavyDurationMs === null
      ? { version: 1 as const, checks: {} }
      : recordCheckTiming(
          { version: 1, checks: {} },
          "bun run e2e",
          heavyDurationMs,
        );
  store.readCheckTimings = () => timings;
  store.save = () => {};
  store.writePrivateReport = () => {
    order.push("private-report");
  };
  runner.setup = async () => {};
  runner.checks = async () => "passed";
  verifier.runGate = async (_live, _cwd, _p, stage, work) => {
    order.push(`gate:${stage}`);
    return work();
  };
  planner.assignments = async () => {
    order.push("assignments");
  };
  knowledge.learn = async () => {
    order.push("learn");
  };
  verifier.verifyAndRepair = async (_live, _cwd, _p, _git, _docs, opts) => {
    order.push(
      opts?.preReview
        ? `pre-review:${(opts.tiers ?? []).join(",")}`
        : "final-verify:all",
    );
  };
  await workflows.implement(live, proposal);
  return order;
};

it("Stage 4 runs fast checks and code pre-review before heavy checks and passes pendingBrowser forward", async () => {
  expect(await runStage4Order(HEAVY_PRE_REVIEW_MS)).toEqual([
    "gate:baseline",
    "assignments",
    "pre-review:fast",
    "learn",
    "final-verify:all",
    "private-report",
  ]);
});

it("Stage 4 skips upfront pre-review when heavy check timings are absent or below threshold", async () => {
  expect(await runStage4Order(null)).toEqual([
    "gate:baseline",
    "assignments",
    "learn",
    "final-verify:all",
    "private-report",
  ]);
  expect(await runStage4Order(45_000)).toEqual([
    "gate:baseline",
    "assignments",
    "learn",
    "final-verify:all",
    "private-report",
  ]);
});

it("settleAttempt allows check timeout recovery ONLY when POSIX process group is confirmed settled", async () => {
  const runId = randomUUID();
  const makeStep = (id: string) => ({
    id,
    kind: "check" as const,
    status: "timeout" as const,
    exitCode: null,
    text: "timed out",
    truncated: false,
  });
  const makeOwner = (stepId: string, settled: boolean) => {
    const step = makeStep(stepId);
    const live = {
      abort: new AbortController(),
      ...livePhases({
        verification: { groupSettled: new Map([[stepId, settled]]) },
      }),
      run: { id: runId, steps: [step] },
    } as unknown as Live;
    const { store, runner, verifier } = createWorkflowStack({
      cwd: "/tmp",
      root: "/tmp",
      o: {
        owner: { state: "idle" },
        coordination: { files: { read: () => null } },
        secrets: () => [],
      },
    });
    store.path = (_id: string, rel: string) => `/tmp/${rel}`;
    store.findStep = (_run, id: string) => (id === stepId ? step : undefined);
    return { runner, verifier, live, step };
  };

  // Unsettled process group -> timeout propagates directly (no AttemptFailure / no retry).
  const unsettled = makeOwner("check-unsettled", false);
  const timeoutErr = Object.assign(new Error("Operation timeout"), {
    outcome: "timeout",
    step: "check-unsettled",
  });
  // Trigger real WorkflowFailure by calling runner.success with timeout RunResult.
  const settledCase = makeOwner("check-settled", true);
  await expect(
    unsettled.verifier.settleAttempt(
      unsettled.live,
      "verification",
      async () => {
        unsettled.runner.success(
          {
            outcome: "timeout",
            closed: true,
            exitCode: null,
            signal: "SIGKILL",
            durationMs: 1000,
            text: "timeout",
            output: "hung",
            truncated: false,
          },
          unsettled.step,
        );
      },
    ),
  ).rejects.toMatchObject({ outcome: "timeout" });

  // Confirmed ESRCH settled process group -> translates to AttemptFailure with floor "replan".
  let caught: unknown;
  try {
    await settledCase.verifier.settleAttempt(
      settledCase.live,
      "verification",
      async () => {
        settledCase.runner.success(
          {
            outcome: "timeout",
            closed: true,
            exitCode: null,
            signal: "SIGKILL",
            durationMs: 1000,
            text: "timeout",
            output: "hung",
            truncated: false,
          },
          settledCase.step,
        );
      },
    );
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(AttemptFailure);
  expect((caught as AttemptFailure).escalateTo).toBe("replan");
  expect(timeoutErr).toBeDefined();
});

it("VerificationGate preserves outer replan level when a mid-batch repair item fails and recovers at repair level", async () => {
  const completedLevels: [RecoveryLevel, boolean][] = [];
  let gateCalls = 0;
  let execCalls = 0;
  let diagCalls = 0;
  const gate = new VerificationGate({
    assertRunning() {},
    observe: async () => `obs-${execCalls}`,
    diagnose: async (failure, _prev, floor): Promise<RecoveryDecision> => {
      diagCalls++;
      if (diagCalls === 1) {
        expect(floor).toBe("replan");
        return {
          action: "continue",
          level: "replan",
          cause: "Architectural review escalation",
          evidence: failure.steps,
          strategy: "Two-step replan",
          work: [
            { title: "Step 1", instructions: "Do 1", writes: ["src/a.ts"] },
            { title: "Step 2", instructions: "Do 2", writes: ["src/b.ts"] },
          ],
          scope: [],
          route: null,
          deviation: null,
          blocker: null,
        };
      }
      // Mid-batch failure recovered at lower "repair" level.
      return {
        action: "continue",
        level: "repair",
        cause: "Minor typo during step 1",
        evidence: failure.steps,
        strategy: "Fix typo",
        work: [
          { title: "Fix typo", instructions: "Fix", writes: ["src/a.ts"] },
        ],
        scope: [],
        route: null,
        deviation: null,
        blocker: null,
      };
    },
    record: () => diagCalls,
    execute: async () => {
      execCalls++;
      if (execCalls === 1)
        throw new AttemptFailure("Mid-batch failure", ["repair-1"], "typo");
    },
    onRepairBatchComplete: (level, architecturalReplan) =>
      completedLevels.push([level, architecturalReplan]),
  });
  await gate.verify("verification", async () => {
    gateCalls++;
    if (gateCalls === 1)
      throw new AttemptFailure(
        "Review escalated",
        ["review-1"],
        "review:F01",
        "replan",
      );
  });
  expect(completedLevels).toEqual([["replan", true]]);
});

it("reviewVerdict parses fenced and brace-heavy verdicts with optional nulls/blanks, and reviewReport keeps structured issues within 16 KiB", () => {
  // Fenced verdict + >64 interior '{' inside blockingIssues + optional null/blank fields.
  const braceyEvidence = Array.from(
    { length: 70 },
    (_, i) => `fn${i}() { return ${i}; }`,
  ).join(" ");
  const fenced = `Here is the verdict:\n\`\`\`json\n${JSON.stringify({
    approved: false,
    summary: "Brace-heavy review",
    blockingIssues: [
      {
        id: "brace-heavy",
        source: "",
        family: null,
        familySummary: "  ",
        evidence: braceyEvidence,
        verify: "Check braces",
        writes: null,
      },
    ],
    closedFamilies: null,
    pendingBrowser: null,
  })}\n\`\`\`\nDone.`;
  const parsed = reviewVerdict(fenced);
  expect(parsed).toMatchObject({
    approved: false,
    summary: "Brace-heavy review",
    blockingIssues: [
      {
        id: "brace-heavy",
        writes: [],
      },
    ],
  });
  expect(
    (parsed?.blockingIssues[0] as { family?: string } | undefined)?.family,
  ).toBeUndefined();

  // Still refuses 64+ separate non-verdict JSON objects in prose.
  const manySeparate = `${Array.from({ length: 65 }, () => '{"a":1}').join(" ")} {"approved":true,"summary":"late","blockingIssues":[]}`;
  expect(reviewVerdict(manySeparate)).toBeNull();

  // Oversize (>16 KiB) reviewReport preserves structured ReviewIssue objects (id/family/source/writes) within 16 KiB.
  const oversize = reviewReport(
    JSON.stringify({
      approved: false,
      summary: "Large review payload",
      blockingIssues: Array.from({ length: 12 }, (_, i) => ({
        id: `issue-${i}`,
        source: `AC-${i + 1}`,
        family: i === 0 ? "F01" : "new",
        familySummary: `Family summary ${i}`,
        evidence: `Detailed evidence ${i}: ${"x".repeat(1600)}`,
        verify: `Verify ${i}: ${"y".repeat(400)}`,
        writes: [`src/file-${i}.ts`],
      })),
    }),
    [],
  );
  expect(Buffer.byteLength(oversize.text)).toBeLessThanOrEqual(16384);
  const kept = reviewVerdict(oversize.text);
  expect(kept).not.toBeNull();
  expect(kept?.blockingIssues).toHaveLength(12);
  for (let i = 0; i < 12; i++) {
    const entry = kept?.blockingIssues[i] as {
      id: string;
      source?: string;
      family?: string;
      writes: string[];
    };
    expect(entry.id).toBe(`issue-${i}`);
    expect(entry.source).toBe(`AC-${i + 1}`);
    expect(entry.family).toBe(i === 0 ? "F01" : "new");
    expect(entry.writes).toEqual([`src/file-${i}.ts`]);
  }
});

it("diagnose omits ARCHITECTURAL REPLAN REQUIRED brief when floor is repair (Round-1 review rejection)", async () => {
  const { store, runner, verifier } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture/state",
    o: { owner: { state: "idle" }, secrets: () => [] },
  });
  store.save = () => {};
  const ledger = new ReviewLedger();
  ledger.recordReview({
    approved: false,
    blockers: [
      issue("r1-bug", { source: "AC-1", family: "new", familySummary: "Bug" }),
    ],
    candidate: "1".repeat(40),
    reviewStep: "review-1",
  });
  const step = {
    id: "review-1",
    kind: "review" as const,
    status: "failed" as const,
    text: "rejected",
    exitCode: 0,
    truncated: false,
  };
  const live = {
    abort: new AbortController(),
    ...livePhases({
      verification: {
        reviewLedger: ledger,
        pendingReviewFamilies: ["F01"],
      },
    }),
    run: {
      id: randomUUID(),
      phase: "verifying",
      steps: [step],
      scope: ["src/a.ts"],
      notice: "",
    },
  } as unknown as Live;
  runner.evidence = () => "review-1 evidence";
  const prompts: string[] = [];
  runner.worker = async (_l, _c, _id, prompt) => {
    prompts.push(prompt);
    return {
      result: {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: JSON.stringify({
          action: "continue",
          level: "repair",
          cause: "Fix r1-bug",
          evidence: ["review-1"],
          strategy: "Patch src/a.ts",
          work: [{ title: "Fix", instructions: "Patch", writes: ["src/a.ts"] }],
        }),
        output: "",
        truncated: false,
      },
      step: { id: "diagnose-1" } as never,
      report: null,
    };
  };
  const ports = (
    verifier as unknown as {
      recoveryPorts: (
        l: Live,
        cwd: string,
        p: WorkflowProposal,
      ) => {
        diagnose: (
          f: AttemptFailure,
          prev: undefined,
          floor: RecoveryLevel,
        ) => Promise<RecoveryDecision>;
      };
    }
  ).recoveryPorts(live, "/fixture", {
    plan: plan(),
    model: {},
  } as unknown as WorkflowProposal);

  await ports.diagnose(
    new AttemptFailure("Review rejected", ["review-1"], "review"),
    undefined,
    "repair",
  );
  expect(prompts[0]).not.toContain("ARCHITECTURAL REPLAN REQUIRED");

  // When escalated to floor "replan", briefForReplan IS included.
  runner.worker = async (_l, _c, _id, prompt) => {
    prompts.push(prompt);
    return {
      result: {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: JSON.stringify({
          action: "continue",
          level: "replan",
          cause: "Repeated r1-bug",
          evidence: ["review-1"],
          strategy: "Different design",
          work: [
            { title: "Replan", instructions: "Redo", writes: ["src/a.ts"] },
          ],
        }),
        output: "",
        truncated: false,
      },
      step: { id: "diagnose-2" } as never,
      report: null,
    };
  };
  await ports.diagnose(
    new AttemptFailure("Review escalated", ["review-1"], "review", "replan"),
    undefined,
    "replan",
  );
  expect(prompts[1]).toContain("ARCHITECTURAL REPLAN REQUIRED");
});

it("auto-promoted scope repairs do not burn ReviewLedger replanRoutes, and workless retry clears pendingReviewFamilies before non-review check failures", async () => {
  const ledger = new ReviewLedger();
  const r1 = ledger.recordReview({
    approved: false,
    blockers: [
      {
        id: "oos-bug",
        source: "AC-1",
        family: "new",
        familySummary: "Out-of-scope file needed",
        evidence: "src/extra.ts:10 fails",
        verify: "unit test",
        writes: ["src/extra.ts"],
      },
    ],
    candidate: "c1",
    reviewStep: "review-1",
  });
  expect(r1.hitFamilies).toEqual(["F01"]);
  const live = {
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      goal: "Fix AC-1",
      status: "running",
      phase: "verifying",
      steps: [
        {
          id: "review-1",
          kind: "review",
          status: "rejected",
          text: "rejected",
          exitCode: 0,
          truncated: false,
        },
        {
          id: "check-1",
          kind: "check",
          status: "failed",
          text: "failed",
          exitCode: 1,
          truncated: false,
        },
      ],
      notice: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      revision: 0,
    },
    execution: {
      version: { epoch: randomUUID(), configRev: 1, catalogId: randomUUID() },
      model: {
        provider: "fixture",
        id: "m",
        api: "openai-responses" as const,
        thinking: "off" as const,
      },
    },
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [],
    ...livePhases(),
  } as unknown as Live;
  live.verification.reviewLedger = ledger;
  live.verification.pendingReviewFamilies = [...r1.hitFamilies];
  const { store, runner, verifier } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    o: { secrets: () => [], owner: { state: "idle", lease: { assert() {} } } },
  });
  store.assertRunning = () => {};
  store.save = () => {};
  store.write = () => ({}) as never;
  store.scope = () => ["src/a.ts"];
  runner.evidence = () => "evidence";
  const proposal = {
    plan: { ...plan(), checks: [{ name: "unit", command: "true" }] },
    model: {},
  } as unknown as WorkflowProposal;
  const ports = (
    verifier as unknown as {
      recoveryPorts: (
        l: Live,
        cwd: string,
        p: WorkflowProposal,
      ) => RecoveryPorts;
    }
  ).recoveryPorts(live, "/fixture", proposal);

  // (a) Auto-promoted scope repair (promoted: true) marks F01 repaired WITHOUT incrementing replanRoutes.
  let gateCalls = 0;
  let diagCalls = 0;
  const gate = new VerificationGate({
    ...ports,
    observe: async () => `obs-${diagCalls}`,
    diagnose: async () => {
      diagCalls++;
      return decodeRecoveryDecision(
        JSON.stringify({
          action: "continue",
          level: "repair",
          cause: "Need src/extra.ts",
          evidence: ["review-1"],
          strategy: "Add src/extra.ts to scope",
          scope: ["src/extra.ts"],
          work: [
            {
              title: "Fix extra",
              instructions: "Patch extra",
              writes: ["src/extra.ts"],
            },
          ],
        }),
        {
          scope: ["src/a.ts"],
          evidence: ["review-1"],
          floor: "repair",
          checks: ["unit"],
        },
        [],
      );
    },
    record: () => diagCalls,
    execute: async () => {},
  });
  await gate.verify("verification", async () => {
    gateCalls++;
    if (gateCalls === 1)
      throw new AttemptFailure("Review rejected", ["review-1"], "review:F01");
  });
  expect(ledger.snapshot().families[0]).toMatchObject({
    id: "F01",
    repairedSinceReview: true,
    replanRoutes: 0,
  });

  // Explicit non-promoted architectural replan DOES increment replanRoutes.
  live.verification.pendingReviewFamilies = ["F01"];
  ports.onRepairBatchComplete?.("replan", true);
  expect(ledger.snapshot().families[0]).toMatchObject({
    id: "F01",
    repairedSinceReview: true,
    replanRoutes: 1,
  });

  // Record a new rejection round (resets repairedSinceReview -> false) and leave pendingReviewFamilies = ["F01"].
  ledger.recordReview({
    approved: false,
    blockers: [
      {
        id: "oos-bug-r2",
        source: "AC-1",
        family: "F01",
        evidence: "src/extra.ts:10 still fails",
        verify: "unit test",
        writes: ["src/extra.ts"],
      },
    ],
    candidate: "c2",
    reviewStep: "review-2",
  });
  expect(ledger.snapshot().families[0].repairedSinceReview).toBe(false);
  // (b) Stale pendingReviewFamilies from a prior review rejection is cleared on verificationRound re-entry (e.g. after work: []).
  live.verification.pendingReviewFamilies = ["F01"];
  runner.syncBuild = async () => {
    throw new AttemptFailure(
      "Build failed before review",
      ["check-1"],
      "build:fail",
    );
  };
  await expect(
    verifier.verificationRound(
      live,
      "/fixture",
      proposal,
      false,
      [],
      {},
      {
        previous: "",
      },
    ),
  ).rejects.toThrow("Build failed before review");
  expect(live.verification.pendingReviewFamilies).toBeUndefined();
  // Subsequent non-review diagnosis at floor "replan" must NOT inject briefForReplan, and repair batch completion must NOT call markRepaired on F01.
  const diagPrompts: string[] = [];
  runner.worker = async (_l, _c, _id, prompt) => {
    diagPrompts.push(prompt);
    return {
      result: {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: JSON.stringify({
          action: "continue",
          level: "replan",
          cause: "Build failure",
          evidence: ["check-1"],
          strategy: "Fix build",
          work: [
            { title: "Fix build", instructions: "Fix", writes: ["src/a.ts"] },
          ],
        }),
        output: "",
        truncated: false,
      },
      step: { id: "diag-check" } as never,
      report: null,
    };
  };
  await ports.diagnose(
    new AttemptFailure("Build failed before review", ["check-1"], "build:fail"),
    undefined,
    "replan",
  );
  expect(diagPrompts[0]).not.toContain("ARCHITECTURAL REPLAN REQUIRED");
  ports.onRepairBatchComplete?.("replan", true);
  expect(ledger.snapshot().families[0]).toMatchObject({
    id: "F01",
    repairedSinceReview: false,
    replanRoutes: 1,
  });
});
