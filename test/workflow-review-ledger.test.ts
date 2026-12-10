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
import {
  reviewReport,
  reviewVerdict,
  WorkflowTranscript,
} from "../src/service/workflow-report.ts";
import { ReviewLedger } from "../src/service/workflow-review-ledger.ts";
import { reconcileReview } from "../src/service/workflow-review-reconciliation.ts";
import {
  HEAVY_PRE_REVIEW_MS,
  recordCheckTiming,
} from "../src/service/workflow-triage.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { message, submission } from "./helpers/capture-frames.ts";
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

it("repair groups the hit sources, preserving the original review for omitted obligations and isolating unclassified cases", () => {
  const ledger = new ReviewLedger();
  ledger.recordReview({
    approved: false,
    candidate: "c1",
    reviewStep: "r1",
    blockers: [
      issue("first", { source: "AC-1" }),
      issue("sibling", { source: "AC-1" }),
      issue("unrelated", { source: "AC-2" }),
      issue("unclassified"),
    ],
  });
  ledger.recordReview({
    approved: false,
    candidate: "c2",
    reviewStep: "r2",
    blockers: [
      issue("first", { family: "F01", evidence: "restated failure" }),
      issue("uncertain"),
      issue("third", { source: "AC-3" }),
    ],
  });
  const brief = ledger.briefForRepair(["r2"], []);
  expect(brief).toContain(
    "Source AC-1\n- F01/first [this review; first #1]: first evidence | Close: first verify",
  );
  expect(brief).toContain(
    "F02/sibling [previously open, not reported this review; first #1]: sibling evidence | Close: sibling verify",
  );
  expect(brief).toContain("Source AC-3\n- F06/third [this review; first #2]");
  expect(brief).toContain(
    "Unclassified F05 (no shared source)\n- F05/uncertain",
  );
  expect(brief).toContain("#1: r1 @ c1");
  expect(brief).toContain("#2: r2 @ c2");
  expect(brief).toContain("Restated at r2: restated failure");
  expect(brief).not.toMatch(/AC-2|unrelated|F04|Source agreement/);
  expect(ledger.openFamilies()).toHaveLength(6);
  expect(ledger.briefForRepair(["unrelated-check-step"], [])).toBe("");
});

it("replacement requires a completed targeted batch and independent receipts for the source's entire prior set", () => {
  for (const variation of [
    "turnover",
    "same candidate",
    "workless",
    "partial target",
    "family summary only",
    "omitted sibling",
    "same case",
    "same observation",
    "contradiction",
    "unrelated",
  ]) {
    const ledger = new ReviewLedger();
    ledger.recordReview({
      approved: false,
      candidate: "c0",
      reviewStep: "r0",
      blockers: [
        issue("a", { source: "AC-1" }),
        issue("b", { source: "AC-1" }),
        issue("c", { source: "AC-2" }),
      ],
    });
    if (variation !== "workless")
      ledger.markRepaired(
        variation === "partial target" ? ["F01"] : ["F01", "F02"],
      );
    const blockers = [
      issue(variation === "same case" ? "a" : "another", {
        family:
          variation === "unrelated" || variation === "contradiction"
            ? "F03"
            : "F01",
        source: variation === "unrelated" ? "AC-2" : "AC-1",
        evidence:
          variation === "same observation"
            ? "b evidence"
            : "new observable failure",
      }),
    ];
    ledger.recordReview({
      approved: false,
      candidate: variation === "same candidate" ? "c0" : "c1",
      reviewStep: "r1",
      blockers,
      verifiedCases: (variation === "family summary only"
        ? ["F01/a"]
        : ["F01/a", "F02/b"]
      ).map((ref) => ({ ref, evidence: `observed ${ref} on c1` })),
      closedFamilies: variation === "omitted sibling" ? [] : ["F02"],
    });
    const triggers = ledger
      .snapshot()
      .sourceCycles!.flatMap((c) =>
        c.triggers.filter((t) => t.reasons.includes("verified-replacement")),
      );
    expect(triggers, variation).toHaveLength(variation === "turnover" ? 1 : 0);
    if (triggers.length)
      expect(triggers[0]).toMatchObject({
        round: 2,
        candidate: "c1",
        reviewStep: "r1",
        replaced: ["F01/a", "F02/b"],
        cases: ["F01/another"],
      });
  }
});

const receipt = (ref: string) => ({
  ref,
  evidence: `Observed the corrected ${ref} path`,
});

it.each(["tool", "message"])(
  "%s verdicts keep prose obligations addressable without interpreting their contents",
  (channel) => {
    const ledger = new ReviewLedger();
    const secret = "private-literal";
    const observe = (
      candidate: string | null,
      payload: Record<string, unknown>,
    ) => {
      const transcript = new WorkflowTranscript(
        {
          id: randomUUID(),
          epoch: randomUUID(),
          status: "running",
          items: [],
          notice: "",
          omitted: { thinking: false, media: false, other: false },
        },
        () => [secret],
      );
      const id = randomUUID();
      for (const frame of channel === "tool"
        ? submission("cadence_review", {
            summary: "Inspected the candidate",
            ...payload,
          })
        : message(id, [JSON.stringify(payload)]))
        transcript.accept(frame);
      const parsed = reviewReport(
        transcript.submission("cadence_review") ?? transcript.selected(id)!,
        [secret],
      ).verdict!;
      return ledger.recordReview({
        ...parsed,
        candidate,
        reviewStep: `r${ledger.snapshot().round}`,
        blockers: parsed.blockingIssues,
      });
    };
    const title =
      channel === "tool"
        ? issue("title", { evidence: "missing title" })
        : "missing title";
    const unsafe = issue("unsafe", { family: "new", source: secret });
    const initial = observe("bad", {
      approved: false,
      blockingIssues: [
        title,
        ...(channel === "message" ? [title] : []),
        unsafe,
        issue("real", { source: "rule" }),
      ],
    });
    expect(initial.hitFamilies).toEqual(["F01", "F02", "F03"]);
    const refs = ledger
      .openFamilies()
      .map((f) => `${f.id}/${f.openCases[0].id}`);
    for (const ref of refs) expect(ledger.briefForReview([])).toContain(ref);
    expect(refs[1]).not.toContain("unsafe");
    expect(ledger.snapshot().sourceCycles!.map((c) => c.source)).toEqual([
      "rule",
    ]);
    const repeated = observe("next", {
      approved: false,
      blockingIssues: [title, unsafe],
      verifiedCases: refs.map(receipt),
    });
    // Exact intact prose repeats; two identical redacted strings cannot identify one observation.
    expect(repeated.hitFamilies).toEqual(["F01", "F04"]);
    expect(ledger.openFamilies()[0].openCases).toMatchObject([
      {
        firstReviewStep: "r0",
        lastReviewStep: "r1",
        failedCandidates: ["bad", "next"],
      },
    ]);
    expect(ledger.openFamilies()[2].openCases).toEqual([]); // case receipt, no family confirmation yet
    const brief = ledger.briefForRepair(["r1"], []);
    expect(brief).toContain(refs[0]);
    expect(brief).not.toContain(refs[1]);
    expect(brief).not.toContain("Source rule");
    const newRef = `F04/${ledger.openFamilies()[3].openCases[0].id}`;
    observe(null, {
      approved: true,
      verifiedCases: [receipt(refs[0]), receipt(newRef)],
    });
    expect(ledger.openFamilies()).toHaveLength(4);
    observe("fixed", {
      approved: true,
      verifiedCases: [
        { ref: refs[0], evidence: `confirmed ${secret}` },
        receipt(newRef),
      ],
    });
    expect(ledger.openFamilies().map((f) => f.id)).toEqual(["F01"]);
    observe("fixed", { approved: true, verifiedCases: [receipt(refs[0])] });
    expect(ledger.openFamilies()).toEqual([]);
    const restored = observe("bad", {
      approved: true,
      verifiedCases: refs.map(receipt),
    });
    expect(restored.escalateFamilies).toEqual(initial.hitFamilies);
    expect(
      ledger.openFamilies().map((f) => `${f.id}/${f.openCases[0].id}`),
    ).toEqual(refs);
    expect(JSON.stringify(ledger.snapshot())).not.toContain(secret);
  },
);

it.each([
  "split",
  "together",
  "fresh in both",
  "fresh in both without b receipt",
  "renamed a in F01",
  "no b receipt",
  "no F01 confirmation",
  "partial coverage",
  "same bytes",
  "renamed",
  "recurs",
  "unrelated",
])(
  "source replacement reconciles prior receipts and whole-family confirmation once: %s",
  (variant) => {
    const ledger = new ReviewLedger();
    const block = (
      id: string,
      family = "new",
      evidence = `${id} fails`,
      source = "S",
    ) => issue(id, { family, source, evidence });
    const families = ["F01", "F02"];
    const a = receipt("F01/a"),
      b = receipt("F02/b");
    ledger.recordReview({
      candidate: "c0",
      reviewStep: "r0",
      approved: false,
      blockers: [block("a"), block("b")],
    });
    ledger.markRepaired(families, false, 1);
    const first = ledger.recordReview({
      candidate: "c1",
      reviewStep: "r1",
      approved: false,
      blockers: [block("b", "F02")],
      verifiedCases: variant === "together" ? [] : [a],
    });
    expect(first.auditSources).toEqual(["S"]);
    const audits = ledger.pendingAudits(["r1"]);
    const cases = variant === "together" ? [a.ref, b.ref] : [b.ref];
    expect(audits).toEqual([{ source: "S", families, cases }]);
    ledger.recordAuditHandoff(audits, "diagnosis-1", "diagnosis");
    ledger.markRepaired(
      variant === "partial coverage" ? ["F02"] : families,
      false,
      2,
    );
    const hitF01 =
      variant.startsWith("fresh in both") || variant === "renamed a in F01";
    const result = ledger.recordReview({
      candidate: variant === "same bytes" ? "c1" : "c2",
      reviewStep: "r2",
      approved: false,
      blockers: [
        variant === "unrelated"
          ? block("c", "new", "unrelated", "T")
          : block(
              "c",
              "F02",
              variant === "renamed" ? "b fails" : "new failure",
            ),
        ...(hitF01
          ? [
              block(
                "d",
                "F01",
                variant === "renamed a in F01" ? "a fails" : "d fails",
              ),
            ]
          : []),
        ...(variant === "recurs" ? [block("a", "F01")] : []),
      ],
      verifiedCases:
        variant === "no b receipt" ||
        variant === "fresh in both without b receipt"
          ? [a]
          : [a, b],
      closedFamilies:
        hitF01 || variant === "no F01 confirmation" ? [] : ["F01"],
    });
    const snapshot = ledger.snapshot(),
      cycle = snapshot.sourceCycles![0];
    const advances =
      variant === "split" ||
      variant === "together" ||
      variant === "fresh in both";
    expect(cycle.closed).toBeUndefined();
    expect(cycle.handoff).toMatchObject({
      step: "diagnosis-1",
      reviewStep: "r1",
      families,
      cases,
    });
    expect(cycle.completedRepairs[1]).toMatchObject({
      reviewStep: "r1",
      families: variant === "partial coverage" ? ["F02"] : families,
      cases,
    });
    expect(ledger.pendingAudits(["r2"])).toEqual([]);
    expect(result.auditSources).toEqual([]);
    expect(cycle.triggers.map((t) => t.reasons)).toEqual(
      advances
        ? [["classification"], ["verified-replacement"]]
        : [["classification"]],
    );
    if (advances) {
      expect(cycle.triggers[1]).toMatchObject({
        reviewStep: "r2",
        candidate: "c2",
        replaced: cases,
        families: hitF01 ? families : ["F02"],
        cases: hitF01 ? ["F01/d", "F02/c"] : ["F02/c"],
      });
      if (hitF01)
        expect(snapshot.families[0]).toMatchObject({
          status: "open",
          openCases: [{ id: "d" }],
          progressRound: 3,
        });
      else expect(snapshot.families[0].status).toBe("verified");
      expect(snapshot.families[1]).toMatchObject({
        status: "open",
        openCases: [{ id: "c" }],
        unresolvedAfterRepair: 0,
        progressRound: 3,
      });
      expect(result.repairKeys).toEqual(
        hitF01 ? ["F01@3", "F02@3"] : ["F02@3"],
      );
      expect(result.escalateFamilies).toEqual([]);
    } else {
      expect(snapshot.families[1].progressRound).toBe(0);
      if (variant !== "unrelated")
        expect(result.escalateFamilies).toContain("F02");
      if (variant === "recurs" || variant === "renamed a in F01")
        expect(result.escalateFamilies).toContain("F01");
    }
  },
);

it.each(["distinct", "renamed", "missing receipt"])(
  "a sibling reopen and targeted source turnover are independent: %s",
  (variant) => {
    const ledger = new ReviewLedger();
    const block = (id: string, family = "new", evidence = `${id} fails`) =>
      issue(id, { source: "S", family, evidence });
    const first = ledger.recordReview({
      approved: false,
      candidate: "c0",
      reviewStep: "r0",
      blockers: [block("a"), block("b")],
    });
    ledger.markRepaired(first.hitFamilies);
    const second = ledger.recordReview({
      approved: false,
      candidate: "c1",
      reviewStep: "r1",
      blockers: [block("b", "F02")],
      verifiedCases: [receipt("F01/a")],
      closedFamilies: ["F01"],
    });
    expect(ledger.snapshot().families[0].status).toBe("verified");
    expect(ledger.pendingAudits(["r1"])).toEqual([]);
    expect(second.hitFamilies).toEqual(["F02"]);
    ledger.markRepaired(second.hitFamilies);
    const next = ledger.recordReview({
      approved: false,
      candidate: "c2",
      reviewStep: "r2",
      blockers: [
        block("d", "F01", variant === "renamed" ? "a fails" : "d fails"),
        block("c", "F02"),
      ],
      verifiedCases: variant === "missing receipt" ? [] : [receipt("F02/b")],
    });
    const advances = variant === "distinct";
    expect(next.escalateFamilies).toEqual(advances ? ["F01"] : ["F01", "F02"]);
    const { families, sourceCycles } = ledger.snapshot();
    expect(families[0].status).toBe("reopened");
    expect(families[1].unresolvedAfterRepair).toBe(advances ? 0 : 2);
    expect(next.repairKeys).toEqual(["F01", advances ? "F02@3" : "F02"]);
    expect(sourceCycles![0].triggers).toMatchObject([
      {
        reasons: advances
          ? ["verified-replacement", "classification"]
          : ["classification"],
        replaced: advances ? ["F02/b"] : [],
      },
    ]);
  },
);

it("an owner address is not a reviewer alias, and a disputed unclassified family is not a source", () => {
  const ledger = new ReviewLedger();
  ledger.recordReview({
    approved: false,
    candidate: "bad",
    reviewStep: "r0",
    blockers: ["one", "two"],
  });
  const [one, two] = ledger.openFamilies().map((f) => f.openCases[0].id);
  ledger.markRepaired(["F01"]);
  const conflict = ledger.recordReview({
    approved: false,
    candidate: "changed",
    reviewStep: "r1",
    blockers: [
      issue(one, { family: "F01", evidence: "different observation" }),
    ],
    verifiedCases: [receipt(`F01/${one}`)],
  });
  expect(conflict.repairKeys).toEqual(["F01"]);
  const cases = ledger.openFamilies()[0].openCases;
  expect(cases.map((c) => c.evidence)).toEqual([
    "one",
    "different observation",
  ]);
  expect(cases[1].id).not.toBe(one);
  expect(cases[1].reportedAs).toBe(one);
  ledger.recordReview({
    approved: false,
    candidate: "next",
    reviewStep: "r2",
    blockers: [issue("conflict", { family: "F01", source: "explicit" })],
    verifiedCases: [receipt(`F02/${two}`)],
    closedFamilies: ["F02"],
  });
  expect(ledger.openFamilies().map((f) => f.id)).toEqual(["F01", "F03"]);
});

it("an empty family with unknown case history cannot supply closure or replacement", () => {
  const ledger = new ReviewLedger();
  ledger.recordReview({
    candidate: "c0",
    reviewStep: "r0",
    approved: false,
    blockers: [issue("a", { source: "S" })],
  });
  const family = { ...ledger.snapshot().families[0], openCases: [] };
  const decision = reconcileReview(
    {
      approved: true,
      candidate: "c1",
      reviewStep: "r1",
      blockers: [],
      closedFamilies: [family.id],
      verifiedCases: [receipt("F01/a")],
    },
    [family],
    [],
    new Map(),
    new Map(),
    new Set(),
    new Set([family.id]),
    "c0",
  );
  expect(decision.families.get(family)).toMatchObject({
    state: "unknown",
    ready: false,
  });
  expect(decision.receipts.size).toBe(0);
});

it.each([false, true])(
  "an omitted family keeps each unreceipted case across verdicts (filtered receipt: %s)",
  (filtered) => {
    const ledger = new ReviewLedger();
    const block = (id: string, family = "new") =>
      issue(id, { source: "rule", family });
    ledger.recordReview({
      approved: false,
      candidate: "c0",
      reviewStep: "r0",
      blockers: [block("a"), block("b")],
    });
    ledger.recordReview({
      approved: false,
      candidate: "c1",
      reviewStep: "r1",
      blockers: [block("c", "F02")],
    });
    ledger.markRepaired(["F01", "F02"]);
    const parsed = reviewReport(
      JSON.stringify({
        approved: false,
        summary: "another case",
        blockingIssues: [block("d", "F01")],
        closedFamilies: ["F02"],
        verifiedCases: [
          receipt("F01/a"),
          ...(filtered ? [{ ref: "F02/b", evidence: "hidden-literal" }] : []),
        ],
      }),
      ["hidden-literal"],
    ).verdict!;
    const reject = ledger.recordReview({
      ...parsed,
      blockers: parsed.blockingIssues,
      candidate: "c2",
      reviewStep: "r2",
    });
    expect(reject.repairKeys).toEqual(["F01"]);
    expect(ledger.openFamilies()[1].openCases.map((c) => c.id)).toEqual([
      "b",
      "c",
    ]);
    ledger.markRepaired(reject.hitFamilies);
    ledger.recordReview({
      approved: false,
      candidate: "c3",
      reviewStep: "r3",
      blockers: [block("d", "F01")],
      verifiedCases: [receipt("F02/b")],
    });
    expect(ledger.openFamilies()[1].openCases.map((c) => c.id)).toEqual(["c"]);
    expect(ledger.briefForRepair(["r3"], [])).toContain("F02/c");
    expect(ledger.briefForRepair(["r3"], [])).not.toContain("F02/b");
    ledger.recordReview({
      approved: true,
      candidate: "c4",
      reviewStep: "r4",
      blockers: [],
      closedFamilies: ["F01", "F02"],
      verifiedCases: [receipt("F01/d")],
    });
    expect(ledger.openFamilies().map((f) => f.id)).toEqual(["F02"]);
    expect(ledger.snapshot().sourceCycles![0].closed).toBeUndefined();
    ledger.recordReview({
      approved: true,
      candidate: "c4",
      reviewStep: "r5",
      blockers: [],
      verifiedCases: [receipt("F02/c")],
    });
    expect(ledger.snapshot().sourceCycles![0].closed?.reviewStep).toBe("r5");
  },
);

it.each(["c0", "new-candidate", "repeated-failure"])(
  "open cases remember their own failed candidates through omission: %s",
  (candidate) => {
    const ledger = new ReviewLedger();
    const reject = (
      candidate: string,
      id: string,
      verifiedCases: ReturnType<typeof receipt>[] = [],
    ) =>
      ledger.recordReview({
        approved: false,
        candidate,
        reviewStep: `r-${candidate}-${id}`,
        blockers: [issue(id, { source: "rule", family: "F01" })],
        verifiedCases,
      });
    reject("c0", "a");
    reject("repeated-failure", "a");
    reject("c1", "b");
    ledger.markRepaired(["F01"]);
    const round = reject(candidate, "c", [receipt("F01/a"), receipt("F01/b")]);
    const fresh = candidate === "new-candidate";
    expect(round.repairKeys).toEqual(fresh ? ["F01@4"] : ["F01"]);
    expect(ledger.openFamilies()[0].openCases.map((c) => c.id)).toEqual(
      fresh ? ["c"] : ["a", "c"],
    );
    expect(ledger.snapshot().sourceCycles![0].triggers.length).toBe(
      fresh ? 1 : 0,
    );
    expect(
      ledger.briefForRepair([`r-${candidate}-c`], []).includes("F01/a"),
    ).toBe(!fresh);
  },
);

it.each([true, false])(
  "returning to known failed bytes reinstates a receipted case, even on approval: %s",
  (approved) => {
    const ledger = new ReviewLedger();
    const report = (candidate: string, ids: string[], fixed: string[]) =>
      ledger.recordReview({
        candidate,
        reviewStep: `r${ledger.snapshot().round}`,
        approved: !ids.length,
        blockers: ids.map((id) => issue(id, { source: "rule", family: "F01" })),
        verifiedCases: fixed.map((id) => receipt(`F01/${id}`)),
      });
    report("c0", ["a"], []);
    ledger.markRepaired(["F01"]);
    expect(report("c1", ["b"], ["a"]).repairKeys).toEqual(["F01@2"]);
    ledger.markRepaired(["F01"]);
    const restored = report("c0", approved ? [] : ["c"], ["b"]);
    expect(restored.repairKeys).toEqual(["F01@2"]);
    expect(restored.escalateFamilies).toEqual(["F01"]);
    expect(restored.observation.restored).toEqual([
      { source: "rule", family: "F01", cases: ["a"] },
    ]);
    expect(ledger.openFamilies()[0].openCases.map((c) => c.id)).toEqual(
      approved ? ["a"] : ["a", "c"],
    );
    expect(ledger.briefForRepair(["r2"], [])).toContain("F01/a");
    report("corrected", [], ["a", "c"]);
    expect(ledger.openFamilies()).toEqual([]);
    // Closing the entire cycle still does not change what failed on c1.
    report("c1", [], ["b"]);
    expect(ledger.openFamilies()[0].openCases.map((c) => c.id)).toEqual(["b"]);
  },
);

it("uses one explicit source identity for allocation, family references and the replacement handoff", () => {
  const ledger = new ReviewLedger();
  for (const [i, id] of ["first", "distinct"].entries()) {
    const verdict = reviewReport(
      JSON.stringify({
        approved: false,
        blockingIssues: [
          issue(id, { source: "AC-1 ", family: i ? "F01" : "new" }),
        ],
        verifiedCases: i ? [receipt("F01/first")] : [],
      }),
      [],
    ).verdict!;
    const round = ledger.recordReview({
      ...verdict,
      candidate: `c${i}`,
      reviewStep: `r${i}`,
      blockers: verdict.blockingIssues,
    });
    expect(round.auditSources).toEqual([]);
    expect(round.escalateFamilies).toEqual([]);
    expect(round.repairKeys).toEqual([i ? "F01@2" : "F01"]);
    ledger.markRepaired(round.hitFamilies);
  }
  const pending = ledger.pendingAudits(["r1"]);
  expect(pending).toEqual([
    { source: "AC-1", families: ["F01"], cases: ["F01/distinct"] },
  ]);
  ledger.recordAuditHandoff(pending, "repair", "repair");
  expect(ledger.pendingAudits(["r1"])).toEqual([]);
});

it("a redacted or clipped new blocker can reject but cannot establish distinct turnover", () => {
  for (const observation of [
    "private-literal",
    "[truncated]",
    "a new distinct rendering defect",
  ]) {
    const ledger = new ReviewLedger();
    ledger.recordReview({
      approved: false,
      candidate: "c0",
      reviewStep: "r0",
      blockers: [issue("old", { source: "rule" })],
    });
    ledger.markRepaired(["F01"]);
    const parsed = reviewReport(
      JSON.stringify({
        approved: false,
        summary: "blocked",
        verifiedCases: [receipt("F01/old")],
        blockingIssues: [
          issue("next", {
            source: "rule",
            family: "F01",
            evidence: observation,
          }),
        ],
      }),
      ["private-literal"],
    ).verdict!;
    const round = ledger.recordReview({
      ...parsed,
      blockers: parsed.blockingIssues,
      candidate: "c1",
      reviewStep: "r1",
    });
    const distinct = observation.startsWith("a new");
    expect(round.repairKeys).toEqual(distinct ? ["F01@2"] : ["F01"]);
    expect(ledger.snapshot().sourceCycles![0].triggers).toHaveLength(
      distinct ? 1 : 0,
    );
    expect(ledger.openFamilies()[0].openCases.map((c) => c.id)).toEqual([
      "next",
    ]);
    expect(ledger.briefForRepair(["r1"], []).includes(": unverified:")).toBe(
      !distinct,
    );
  }
});

it("distinct issue IDs cannot overwrite a shared historical ref via its aliases", () => {
  const ledger = new ReviewLedger();
  const block = (id: string, evidence: string) =>
    issue(id, { source: "S", family: "F01", evidence });
  const review = (candidate: string, blockers: ReturnType<typeof issue>[]) =>
    ledger.recordReview({
      candidate,
      reviewStep: candidate,
      approved: false,
      blockers,
    });
  review("r0", [issue("a", { source: "S", evidence: "missing line" })]);
  review("r1", [block("alias", "missing line")]);
  const before = ledger.snapshot();
  expect(() =>
    review("ambiguous", [
      block("a", "missing title"),
      block("alias", "missing caption"),
    ]),
  ).toThrow("Multiple review issues restate F01/a");
  expect(ledger.snapshot()).toEqual(before);
  review("clarified", [
    block("a", "missing title"),
    block("caption", "missing caption"),
  ]);
  // Even if observations now cross-match, each blocker still addresses its
  // own ref. Neither may overwrite the other's closing condition.
  review("repeated", [
    block("caption", "missing title"),
    block("a", "missing caption"),
  ]);
  expect(
    ledger.openFamilies()[0].openCases.map((c) => [c.id, c.latestEvidence]),
  ).toEqual([
    ["a", "missing caption"],
    ["caption", "missing title"],
  ]);
  ledger.recordReview({
    candidate: "partial",
    reviewStep: "partial",
    approved: true,
    blockers: [],
    verifiedCases: [receipt("F01/a")],
  });
  expect(ledger.openFamilies()[0].openCases.map((c) => c.id)).toEqual([
    "caption",
  ]);
});

it("an ambiguous alias and its later observations remain possible matches to every implicated case", () => {
  const ledger = new ReviewLedger();
  const report = (n: number, blockers: ReturnType<typeof issue>[]) =>
    ledger.recordReview({
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      approved: false,
      blockers,
      ...(n >= 2 && {
        verifiedCases: [receipt("F01/a"), receipt("F02/b")],
        closedFamilies: ["F02"],
      }),
    });
  const block = (id: string, evidence: string, family = "new") =>
    issue(id, { source: "rule", family, evidence });
  const original = report(0, [block("a", "X"), block("b", "X")]);
  ledger.markRepaired(original.hitFamilies);
  const ambiguous = report(1, [block("z", "X")]);
  expect(ambiguous.hitFamilies).toEqual(["F01", "F02"]);
  ledger.recordAuditHandoff(
    ledger.pendingAudits(["r1"]),
    "diagnosis",
    "diagnosis",
  );
  ledger.markRepaired(ambiguous.hitFamilies);
  for (const [i, b] of [
    block("z", "Y", "F01"),
    block("again", "Y"),
  ].entries()) {
    const repeated = report(i + 2, [b]);
    expect(repeated.createdFamilies).toEqual([]);
    expect(repeated.repairKeys).toEqual(["F01", "F02"]);
    expect(repeated.escalateFamilies).toEqual(["F01", "F02"]);
    expect(
      ledger.openFamilies().map((f) => f.openCases.map((c) => c.id)),
    ).toEqual([["a"], ["b"]]);
    ledger.markRepaired(repeated.hitFamilies);
  }
  expect(
    ledger.snapshot().sourceCycles![0].triggers.map((t) => t.reasons),
  ).toEqual([["classification"]]);
});

it.each([
  "[truncated]",
  "[redacted]",
  "complete original observation",
  "later clarified",
])(
  "closure and comparability of the old case are independent: %s",
  (observation) => {
    for (const family of ["F01", "new"]) {
      const ledger = new ReviewLedger();
      const reject = (
        n: number,
        id: string,
        evidence: string,
        reportedFamily: string,
        fixed = false,
      ) =>
        ledger.recordReview({
          approved: false,
          candidate: `c${n}`,
          reviewStep: `r${n}`,
          blockers: [
            issue(id, { family: reportedFamily, source: "rule", evidence }),
          ],
          ...(fixed && {
            verifiedCases: [receipt("F01/old")],
            closedFamilies: ["F01"],
          }),
        });
      const clarified = observation === "later clarified";
      reject(0, "old", clarified ? "[truncated]" : observation, "new");
      if (clarified) reject(1, "old", "independent restatement", "F01");
      ledger.markRepaired(["F01"], true);
      const round = reject(2, "next", "new observation", family, true);
      const distinct =
        clarified || observation === "complete original observation";
      expect(round.repairKeys).toEqual([
        distinct
          ? family === "new"
            ? "F02"
            : `F01@${ledger.snapshot().round}`
          : "F01",
      ]);
      expect(
        ledger.openFamilies().flatMap((f) => f.openCases.map((c) => c.id)),
      ).toEqual(["next"]);
      expect(ledger.openFamilies()[0].replanRoutes).toBe(distinct ? 0 : 1);
      expect(
        ledger.snapshot().sourceCycles![0].triggers.flatMap((t) => t.reasons),
      ).toEqual(distinct ? ["verified-replacement"] : []);
    }
  },
);

it("only members of the open source cycle owe a comparable failure, but exact matches survive closure", () => {
  for (const variant of [
    "new cycle",
    "repeat receipt",
    "same family in new cycle",
    "same cycle",
    "missing receipt",
    "same id",
    "same observation",
    "same candidate",
    "historical id",
    "failed bytes",
  ]) {
    const ledger = new ReviewLedger();
    const block = (id: string, extra: Parameters<typeof issue>[1] = {}) =>
      issue(id, { source: "S", ...extra });
    const a = receipt("F01/a");
    const t = issue("unrelated", { source: "T" });
    ledger.recordReview({
      approved: false,
      candidate: "bad-a",
      reviewStep: "r1",
      blockers: [block("a", { evidence: "a missing from [redacted]" }), t],
    });
    const split = variant !== "same cycle";
    // The same concrete receipt either accompanies whole-family confirmation
    // or leaves a receipted family in the open comparison population.
    ledger.recordReview({
      approved: false,
      candidate: "fixed-a",
      reviewStep: "r2",
      blockers: [t],
      verifiedCases: [a],
      closedFamilies: split ? ["F01"] : [],
    });
    const cycles = () =>
      ledger.snapshot().sourceCycles!.filter((c) => c.source === "S");
    const [firstCycle] = cycles();
    expect(firstCycle.closed?.reviewStep, variant).toBe(
      split ? "r2" : undefined,
    );
    const sameFamily = variant === "same family in new cycle";
    const family = sameFamily ? "F01" : "F03";
    const bRef = `${family}/b`;
    const b = ledger.recordReview({
      approved: false,
      candidate: "bad-b",
      reviewStep: "r3",
      blockers: [block("b", { family: sameFamily ? family : "new" })],
      // In the unsplit control, a is now a confirmed sibling of b in S.
      closedFamilies: split ? [] : ["F01"],
    });
    ledger.markRepaired(b.hitFamilies, false, 1);
    const result = ledger.recordReview({
      approved: false,
      reviewStep: "r4",
      candidate:
        variant === "same candidate"
          ? "bad-b"
          : variant === "failed bytes"
            ? "bad-a"
            : "bad-c",
      blockers: [
        block(
          variant === "historical id" ? "a" : variant === "same id" ? "b" : "c",
          {
            family,
            evidence:
              variant === "same observation" ? "b evidence" : "c evidence",
          },
        ),
      ],
      verifiedCases: [
        ...(variant === "missing receipt" ? [] : [receipt(bRef)]),
        ...(variant === "repeat receipt" ? [a] : []),
      ],
    });
    const advances = [
      "new cycle",
      "repeat receipt",
      "same family in new cycle",
    ].includes(variant);
    const cycle = cycles().at(-1)!;
    if (split) {
      expect(cycles(), variant).toHaveLength(2);
      expect(cycles()[0], variant).toEqual(firstCycle);
    } else expect(cycle.members).toContain(a.ref);
    if (variant === "historical id" || variant === "failed bytes") {
      expect(result.escalateFamilies, variant).toContain("F01");
      expect(cycle.members).toContain(a.ref);
    }
    expect(
      cycle.triggers.flatMap((t) =>
        t.reasons.filter((r) => r === "verified-replacement"),
      ),
      variant,
    ).toEqual(advances ? ["verified-replacement"] : []);
    if (!advances) continue;
    const cRef = `${family}/c`;
    expect(cycle).toMatchObject({
      opened: { reviewStep: "r3" },
      members: [bRef, cRef],
      completedRepairs: [{ families: [family], cases: [bRef] }],
      triggers: [
        {
          reviewStep: "r4",
          reasons: ["verified-replacement"],
          replaced: [bRef],
          cases: [cRef],
        },
      ],
    });
    expect(ledger.openFamilies().find((f) => f.id === family)).toMatchObject({
      unresolvedAfterRepair: 0,
      progressRound: 4,
    });
    expect(result.escalateFamilies).toEqual([]);
    expect(cycle.handoff).toBeUndefined();
    const pending = ledger.pendingAudits(["r4"]);
    expect(pending).toEqual([
      { source: "S", families: [family], cases: [cRef] },
    ]);
    ledger.recordAuditHandoff(pending, "started-repair", "repair");
    expect(ledger.pendingAudits(["r4"])).toEqual([]);
    ledger.recordAuditHandoff(pending, "duplicate", "repair");
    expect(cycles().at(-1)!.handoff).toMatchObject({
      step: "started-repair",
      cases: [cRef],
    });
  }
});

it("unsubstantiated allocations cannot reset the outstanding source repair fingerprint or route count", () => {
  const ledger = new ReviewLedger();
  let previous = ledger.recordReview({
    approved: false,
    candidate: "initial",
    reviewStep: "r0",
    blockers: [issue("original", { source: "rule" })],
  });
  let ref = "F01/original";
  for (const n of [1, 2]) {
    ledger.markRepaired(previous.hitFamilies, true);
    previous = ledger.recordReview({
      approved: false,
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      blockers: [
        issue(`uncertain-${n}`, {
          source: "rule",
          family: "new",
          evidence: "[redacted]",
        }),
      ],
      closedFamilies: previous.hitFamilies,
      verifiedCases: [receipt(ref)],
    });
    expect(previous.repairKeys).toEqual(["F01"]);
    expect(ledger.openFamilies()[0]).toMatchObject({
      unresolvedAfterRepair: n,
      replanRoutes: n,
    });
    expect(previous.exhaustedFamilies).toEqual(
      n === 2 ? previous.hitFamilies : [],
    );
    ref = `${previous.hitFamilies[0]}/uncertain-${n}`;
  }
});

it("multiple fresh blockers trigger one repair audit; an undispatched trigger keeps its original coverage", () => {
  const ledger = new ReviewLedger();
  const reject = (n: number, ids: string[], refs: string[] = []) =>
    ledger.recordReview({
      approved: false,
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      blockers: ids.map((id) =>
        issue(id, { source: "rule", family: n ? "F01" : "new" }),
      ),
      verifiedCases: refs.map((ref) => ({
        ref: `F01/${ref}`,
        evidence: `verified ${ref} at c${n}`,
      })),
    });
  reject(0, ["old"]);
  ledger.markRepaired(["F01"]);
  const next = reject(1, ["b", "c"], ["old"]);
  expect(next.auditSources).toEqual([]); // No classification diagnosis for one progressing family.
  expect(next.repairKeys).toEqual(["F01@2"]);
  // Workless retry: a different OID and another finding, but no dispatched audit or completed repair yet.
  reject(2, ["d"]);
  expect(ledger.pendingAudits(["r1"])).toEqual([]);
  const pending = ledger.pendingAudits(["r2"]);
  expect(pending).toHaveLength(1);
  ledger.recordAuditHandoff(pending, "repair-2", "repair");
  expect(ledger.snapshot().sourceCycles![0]).toMatchObject({
    triggers: [{ reviewStep: "r1", cases: ["F01/b", "F01/c"] }],
    handoff: {
      reviewStep: "r2",
      step: "repair-2",
      cases: ["F01/b", "F01/c", "F01/d"],
    },
  });
  expect(ledger.pendingAudits(["r2"])).toEqual([]);
});

it("a historical observation cannot become new by restating or moving it to another family", () => {
  const ledger = new ReviewLedger();
  for (const [i, evidence] of ["original", "intermediate", "latest"].entries())
    ledger.recordReview({
      approved: false,
      candidate: `c${i}`,
      reviewStep: `r${i}`,
      blockers: [
        issue("old", { source: "AC-1", family: i ? "F01" : "new", evidence }),
      ],
    });
  ledger.markRepaired(["F01"]);
  ledger.recordReview({
    approved: false,
    candidate: "c3",
    reviewStep: "r3",
    blockers: [
      issue("renamed", {
        source: "AC-1",
        family: "new",
        evidence: "intermediate ",
      }),
    ],
    closedFamilies: ["F01"],
    verifiedCases: [{ ref: "F01/old", evidence: "checked old" }],
  });
  expect(ledger.snapshot().sourceCycles![0].triggers).toEqual([]);
  expect(ledger.openFamilies()[0].openCases.map((c) => c.id)).toEqual(["old"]);
  // Classification and subsequent repeated relabeling don't buy a new repair.
  const again = (n: number, siblings = false) =>
    ledger.recordReview({
      approved: false,
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      closedFamilies: ["F01"],
      verifiedCases: [receipt("F01/old")],
      blockers: [
        issue(`alias-${n}`, {
          source: "AC-1",
          family: "new",
          evidence: ` original${" ".repeat(n)}`,
        }),
        ...(siblings
          ? [
              issue("second", { source: "AC-1" }),
              issue("third", { source: "AC-1" }),
            ]
          : []),
      ],
    });
  ledger.markRepaired(["F01"]);
  expect(again(4, true).escalateFamilies).toEqual(["F01"]);
  ledger.recordAuditHandoff(
    ledger.pendingAudits(["r4"]),
    "diagnosis",
    "diagnosis",
  );
  for (const n of [5, 6]) {
    ledger.markRepaired(["F01", "F02", "F03"], true);
    const result = again(n);
    expect(result.repairKeys).toEqual(["F01"]);
    expect(result.escalateFamilies).toEqual(["F01"]);
    expect(result.exhaustedFamilies).toEqual(n === 6 ? ["F01"] : []);
    expect(ledger.pendingAudits([`r${n}`])).toEqual([]);
  }
});

it("an intervening unrelated repair cannot erase classification debt or earn replacement", () => {
  const ledger = new ReviewLedger();
  const reject = (n: number, blockers: ReturnType<typeof issue>[]) =>
    ledger.recordReview({
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      blockers,
      approved: false,
    });
  const siblings = [
    issue("a", { source: "AC-1" }),
    issue("b", { source: "AC-1" }),
  ];
  ledger.markRepaired(reject(0, siblings).hitFamilies);
  ledger.markRepaired(reject(1, [issue("c", { source: "AC-2" })]).hitFamilies);
  expect(ledger.briefForRepair(["r1"], [])).not.toContain("AC-1");
  const repeated = reject(2, siblings);
  expect(repeated.auditSources).toEqual(["AC-1"]);
  const audits = ledger.pendingAudits(["r2"]);
  expect(audits).toEqual([
    { source: "AC-1", families: ["F01", "F02"], cases: ["F01/a", "F02/b"] },
  ]);
  ledger.recordAuditHandoff(audits, "diag", "diagnosis");
  ledger.markRepaired(repeated.hitFamilies);
  expect(reject(3, siblings).escalateFamilies).toEqual(["F01", "F02"]);
  expect(ledger.pendingAudits(["r3"])).toEqual([]);
  expect(
    ledger.snapshot().sourceCycles![0].triggers.map((t) => t.reasons),
  ).toEqual([["classification"]]);
});

it("two reopened families and a new sibling receive one classification without suppressing the architectural floor", () => {
  const ledger = new ReviewLedger();
  const block = (id: string) => issue(id, { source: "rule", family: "new" });
  ledger.recordReview({
    approved: false,
    candidate: "c0",
    reviewStep: "r0",
    blockers: [block("a"), block("b")],
  });
  ledger.recordReview({
    approved: true,
    candidate: "c1",
    reviewStep: "r1",
    blockers: [],
    verifiedCases: [receipt("F01/a"), receipt("F02/b")],
  });
  const result = ledger.recordReview({
    approved: false,
    candidate: "c2",
    reviewStep: "r2",
    blockers: [block("a"), block("b"), block("c")],
  });
  expect(result.escalateFamilies).toEqual(["F01", "F02"]);
  expect(result.auditSources).toEqual(["rule"]);
  const audits = ledger.pendingAudits(["r2"]);
  expect(audits[0].cases).toEqual(["F01/a", "F02/b", "F03/c"]);
  ledger.recordAuditHandoff(audits, "d2", "diagnosis");
  expect(ledger.pendingAudits(["r2"])).toEqual([]);
  expect(ledger.snapshot().sourceCycles![1].handoff).toMatchObject({
    step: "d2",
    cases: audits[0].cases,
  });
});

it("dispatched classification covers the source cycle once, without suppressing later stalls or a reopened family's floor", () => {
  const ledger = new ReviewLedger();
  const hit = (n: number, ids: string[], fixed: string[] = []) =>
    ledger.recordReview({
      approved: false,
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      blockers: ids.map((id, i) =>
        issue(id, { source: "AC-1", family: n ? `F0${i + 1}` : "new" }),
      ),
      verifiedCases: fixed.map((id, i) => ({
        ref: `F0${i + 1}/${id}`,
        evidence: `checked ${id}`,
      })),
    });
  const first = hit(0, ["a", "b", "c"]);
  const audits = ledger.pendingAudits(["r0"]);
  expect(audits).toEqual([
    {
      source: "AC-1",
      families: first.hitFamilies,
      cases: ["F01/a", "F02/b", "F03/c"],
    },
  ]);
  ledger.recordAuditHandoff(audits, "diag0", "diagnosis");
  ledger.markRepaired(first.hitFamilies, true, 1);
  expect(hit(1, ["d", "e", "f"], ["a", "b", "c"]).auditSources).toEqual([]);
  expect(ledger.pendingAudits(["r1"])).toEqual([]);
  ledger.markRepaired(first.hitFamilies);
  hit(2, ["d"]);
  ledger.markRepaired(["F01"]);
  expect(hit(3, ["d"]).escalateFamilies).toEqual(["F01"]);
  ledger.recordReview({
    approved: true,
    candidate: "fixed",
    verifiedCases: ["F01/d", "F02/e", "F03/f"].map((ref) => ({
      ref,
      evidence: `checked ${ref} on fixed`,
    })),
    reviewStep: "ok",
    blockers: [],
  });
  expect(hit(5, ["again"]).escalateFamilies).toEqual(["F01"]);
  expect(ledger.snapshot().sourceCycles).toMatchObject([
    {
      closed: { reviewStep: "ok" },
      handoff: { step: "diag0", round: 1 },
      triggers: [
        { reasons: ["classification"] },
        { reasons: ["verified-replacement"] },
      ],
    },
    { opened: { reviewStep: "r5" }, triggers: [] },
  ]);
  ledger.markRepaired(["F01"]);
  hit(6, ["different"], ["again"]);
  expect(ledger.pendingAudits(["r6"])).toEqual([
    { source: "AC-1", families: ["F01"], cases: ["F01/different"] },
  ]);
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

  // Explicit whole-family verification with its independent receipt.
  ledger.markRepaired(["F02"]);
  ledger.recordReview({
    approved: false,
    blockers: [issue("b-3", { source: "AC-2", family: "F02" })],
    closedFamilies: ["F01"],
    verifiedCases: [{ ref: "F01/a", evidence: "A holds on this candidate" }],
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
    verifiedCases: ["F01/c1", "F01/c1-r2", "F01/c1-r3", "F02/c2", "F03/c3"].map(
      (ref) => ({ ref, evidence: `checked ${ref} fixed` }),
    ),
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

  // Secret inside writes disables direct dispatch without erasing the safe obligation.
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
  expect(parsed.blockingIssues[0]).toMatchObject({
    id: "leak-check",
    family: "F01",
    writes: [],
    evidence: "Failed with [redacted]",
  });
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

it("one existing diagnosis receives coincident replacement and classification obligations; empty retry or interruption is not batch completion", async () => {
  const ledger = new ReviewLedger();
  const reject = (
    n: number,
    blockers: ReturnType<typeof issue>[],
    closedFamilies: string[] = [],
    verifiedCases: { ref: string; evidence: string }[] = [],
  ) =>
    ledger.recordReview({
      approved: false,
      candidate: `c${n}`,
      reviewStep: `r${n}`,
      blockers,
      closedFamilies,
      verifiedCases,
    });
  reject(0, [
    issue("a", { source: "AC-1" }),
    issue("other", { source: "AC-2" }),
  ]);
  ledger.markRepaired(["F01"]);
  reject(
    1,
    [issue("a", { family: "F01" })],
    ["F02"],
    [{ ref: "F02/other", evidence: "other passes independently on c1" }],
  );
  ledger.markRepaired(["F01"]);
  const rejection = reject(
    2,
    [
      issue("b", { family: "F01" }),
      issue("c", { source: "AC-1" }),
      issue("other", { family: "F02" }),
    ],
    [],
    [{ ref: "F01/a", evidence: "a now works on c2" }],
  );
  expect(rejection.escalateFamilies).toEqual(["F02"]);
  expect(rejection.auditSources).toEqual(["AC-1"]);
  expect(ledger.snapshot().sourceCycles![0].triggers).toMatchObject([
    { reasons: ["verified-replacement", "classification"] },
  ]);
  const { store, runner, verifier } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    o: { secrets: () => [] },
  });
  const live = {
    ...livePhases({
      verification: {
        reviewLedger: ledger,
        pendingReviewFamilies: rejection.hitFamilies,
      },
    }),
    abort: new AbortController(),
    run: { id: randomUUID(), steps: [], scope: ["src/a.ts"] },
  } as unknown as Live;
  store.save = () => {};
  store.keep = () => true;
  store.findStep = (run, id) => run.steps.find((s) => s.id === id);
  store.assertRunning = () => {};
  runner.evidence = () => "r2 evidence";
  const failure = new AttemptFailure(
    "review rejected",
    ["r2"],
    "unresolved",
    "replan",
  );
  const ports = (
    verifier as unknown as {
      recoveryPorts: (l: Live, c: string, p: WorkflowProposal) => RecoveryPorts;
    }
  ).recoveryPorts(live, "/fixture", { plan: plan() } as WorkflowProposal);
  let work = false;
  const prompts: string[] = [];
  runner.worker = async (_l, _c, id, prompt, _ro, _m, _r, kind) => {
    prompts.push(prompt);
    const step = runner.step(live, id, kind);
    step.exitCode = 0;
    return {
      step,
      report: null,
      result: {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        output: "",
        truncated: false,
        text: JSON.stringify({
          action: "continue",
          level: "replan",
          cause: "distinct gaps",
          evidence: ["r2"],
          strategy: "change the common default",
          work: work
            ? [
                {
                  title: "fix",
                  instructions: "change the shared rule",
                  writes: ["src/a.ts"],
                },
              ]
            : [],
        }),
      },
    };
  };
  const runBatch = async (revision: number) => {
    let attempts = 0;
    await new VerificationGate({
      ...ports,
      observe: async () => "observed",
      record: () => revision,
    }).verify("verification", async () => {
      if (!attempts++) throw failure;
    });
  };
  await runBatch(1);
  expect(prompts[0]).toContain("Audit Source AC-1\n- F01/b");
  expect(prompts[0]).toContain("F03/c [this review;");
  expect(prompts[0]).not.toContain("Audit Source AC-2");
  expect(prompts[0]).toContain("ARCHITECTURAL REPLAN REQUIRED");
  expect(prompts[0]).toContain("c evidence | Close: c verify");
  const cycle = () => ledger.snapshot().sourceCycles![0];
  expect(cycle().handoff).toMatchObject({
    step: live.run.steps[0].id,
    kind: "diagnosis",
    reviewStep: "r2",
    families: ["F01", "F03"],
    cases: ["F01/b", "F03/c"],
  });
  expect(cycle().completedRepairs).toEqual([]);
  expect(live.verification.completedReviewRepair).toBeUndefined();
  work = true;
  verifier.editAttempt = async (_l, _c, _p, _id, prompt) => {
    prompts.push(prompt);
    throw new Error("interrupted");
  };
  await expect(runBatch(2)).rejects.toThrow("interrupted");
  expect(cycle().completedRepairs).toEqual([]);
  expect(live.verification.completedReviewRepair).toBeUndefined();
  verifier.editAttempt = async (_l, _c, _p, id, prompt) => {
    prompts.push(prompt);
    return runner.step(live, id, "implementation");
  };
  await runBatch(3);
  expect(
    prompts.filter((p) =>
      p.includes("Rule-wide audit (once per open source cycle)"),
    ),
  ).toHaveLength(1);
  expect(cycle().completedRepairs).toMatchObject([
    { reviewStep: "r2", candidate: "c2", revision: 3 },
  ]);
  expect(live.verification.completedReviewRepair).toMatchObject({
    cwd: "/fixture",
    revision: 3,
    reviewStep: "r2",
    sources: ["AC-1", "AC-2"],
    recurrenceSources: ["AC-1"],
  });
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
  ports.onRepairBatchComplete?.(
    "replan",
    true,
    new AttemptFailure("review rejected", ["review-1"]),
    2,
  );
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
  ports.onRepairBatchComplete?.(
    "replan",
    true,
    new AttemptFailure("build failure", ["check-1"]),
    3,
  );
  expect(ledger.snapshot().families[0]).toMatchObject({
    id: "F01",
    repairedSinceReview: false,
    replanRoutes: 1,
  });
});
