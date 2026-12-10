/** Behavior-family ReviewLedger kept privately inside workflows-v1.
 * Counts unclosed rounds per behavior family (not per arbitrary issue slug),
 * never silently closes omitted families, and escalates to architectural replan
 * when a behavior family fails to close twice after targeted repair or reopens. */
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { completeObservation, type ReviewIssue } from "./workflow-report.ts";
import {
  type CaseHistory,
  type Finding,
  matchReviewCases,
  type ReviewInput,
  reconcileReview,
  registerBlockers,
  reviewScope,
} from "./workflow-review-reconciliation.ts";

export interface ReviewFamily {
  /** Owner-assigned stable ID ("F01", "F02", ...). */
  id: string;
  /** Acceptance item or invariant this obligation traces to (e.g. "AC-3"). */
  source: string;
  /** Concise behavioral family description. */
  summary: string;
  /** Latest concrete observable counterexample. */
  counterexample: string;
  /** Observable closing condition. */
  verify: string;
  status: "open" | "verified" | "reopened";
  /** Independent rejections after targeted repair without verified case turnover. */
  unresolvedAfterRepair: number;
  /** True once a targeted repair for this family ran since the last review. */
  repairedSinceReview: boolean;
  /** Architectural routes tried for this family's current repair sequence. */
  replanRoutes: number;
  /** Most recent round that replaced a verified set of cases with distinct open ones. */
  progressRound: number;
  /** A marker-only allocation cannot buy a fresh repair identity. This is
   * recovery attribution, not proof that two cases or families are identical. */
  unverifiedKeys?: string[];
  /** Concrete obligations survive omission. Full closure evidence lives in the review step. */
  openCases: (Pick<ReviewIssue, "id" | "evidence" | "verify"> & {
    replanRoutes: number;
    firstReviewStep?: string;
    firstCandidate?: string | null;
    failedCandidates?: (string | null)[];
    lastReviewStep?: string;
    /** If restated, also compare against the latest independent observation. */
    reportedAs?: string;
    latestEvidence?: string;
    latestVerify?: string;
  })[];
  /** Latest candidate OID (or checked source digest for a working copy). */
  lastCandidate: string | null;
  lastReviewStep: string;
  /** Historical issue IDs bound to this family (supports 4-field legacy review replies). */
  issueIds: string[];
}

interface ReviewPoint {
  round: number;
  candidate: string | null;
  reviewStep: string;
}

interface Coverage {
  families: string[];
  cases: string[];
}

type AuditReason = "verified-replacement" | "classification";
interface SourceCycle {
  source: string;
  opened: ReviewPoint;
  /** Case refs observed or reinstated in this cycle, including confirmed siblings. */
  members: string[];
  closed?: ReviewPoint;
  triggers: (ReviewPoint &
    Coverage & { reasons: AuditReason[]; replaced: string[] })[];
  handoff?: ReviewPoint &
    Coverage & { step: string; kind: "diagnosis" | "repair" };
  completedRepairs: (ReviewPoint & Coverage & { revision: number })[];
}

function coverage(families: ReviewFamily[]): Coverage {
  return {
    families: families.map((f) => f.id),
    cases: families.flatMap((f) => f.openCases.map((c) => `${f.id}/${c.id}`)),
  };
}

export interface ReviewLedgerSnapshot {
  version: 1;
  round: number;
  families: ReviewFamily[];
  /** Older retained reports predate source cycles. */
  sourceCycles?: SourceCycle[];
  /** Sources still awaiting a classification handoff. */
  auditSources: string[];
}

export interface ReviewRoundOutcome {
  /** Compact findings for this independent verdict (not the mutable latest family snapshot). */
  observation: {
    round: number;
    closed: { source: string; cycle: number }[];
    /** Historical failures reinstated on a return to their exact candidate,
     * not findings claimed by the current reviewer. */
    restored?: { source: string; family: string; cases: string[] }[];
    findings: {
      source: string;
      cycle: number;
      family: string;
      cases: string[];
      escalation: boolean;
      auditReasons: AuditReason[];
    }[];
  };
  /** Families to address: this review's blockers and exact-candidate failures it missed. */
  hitFamilies: string[];
  /** Recovery fingerprints advance only on independently established case turnover. */
  repairKeys: string[];
  /** Families newly allocated in this round. */
  createdFamilies: string[];
  /** Families that require Architectural Replan escalation (unresolved >= 2 or reopened). */
  escalateFamilies: string[];
  /** Families where two distinct architectural replan routes already failed. */
  exhaustedFamilies: string[];
  /** Sources flagged for classification audit (never auto-merged or silently dropped). */
  auditSources: string[];
}

const FAMILY_ID = /^F[0-9]{2,4}$/u;
const needsReplan = (f: ReviewFamily) =>
  f.status === "reopened" || f.unresolvedAfterRepair >= 2;

const recoveryKeys = (f: ReviewFamily) =>
  f.unverifiedKeys ?? [f.progressRound ? `${f.id}@${f.progressRound}` : f.id];

export class ReviewLedger {
  private round = 0;
  private nextId = 1;
  private nextCase = 1;
  private readonly families = new Map<string, ReviewFamily>();
  private readonly newBySource = new Map<string, number>();
  private readonly caseHistory = new Map<string, CaseHistory>();
  private readonly cycles: SourceCycle[] = [];
  private readonly active = new Map<string, SourceCycle>();
  private point!: ReviewPoint;
  /** Unlike per-family failure debt, targeted repair for source turnover may
   * not be carried across an intervening independent verdict. */
  private readonly batchTargets = new Set<string>();

  private classificationSources() {
    return [...this.active.values()]
      .filter(
        (c) =>
          !c.handoff &&
          c.triggers.some((t) => t.reasons.includes("classification")),
      )
      .map((c) => c.source)
      .sort();
  }

  snapshot(): ReviewLedgerSnapshot {
    return {
      version: 1,
      round: this.round,
      families: [...this.families.values()].map((f) => ({
        ...f,
        // Reports contain excerpts; reconciliation above compares the full
        // sanitized observations in memory, never these display strings.
        counterexample: diagnosticText(f.counterexample, 1024),
        verify: diagnosticText(f.verify, 512),
        issueIds: [...f.issueIds],
        ...(f.unverifiedKeys && { unverifiedKeys: [...f.unverifiedKeys] }),
        openCases: f.openCases.map((c) => ({
          ...c,
          ...(c.failedCandidates && {
            failedCandidates: [...c.failedCandidates],
          }),
          evidence: diagnosticText(c.evidence, 1024),
          verify: diagnosticText(c.verify, 512),
          ...(c.latestEvidence && {
            latestEvidence: diagnosticText(c.latestEvidence, 1024),
          }),
          ...(c.latestVerify && {
            latestVerify: diagnosticText(c.latestVerify, 512),
          }),
        })),
      })),
      auditSources: this.classificationSources(),
      sourceCycles: structuredClone(this.cycles),
    };
  }

  openFamilies(): ReviewFamily[] {
    return [...this.families.values()].filter((f) => f.status !== "verified");
  }

  /** Record the outcome of an independent review on `candidate`.
   * - Multiple counterexamples in the same round mapping to one family count ONCE.
   * - Unrepaired or unreviewed rounds never inflate `unresolvedAfterRepair`.
   * - Omitting an open family while rejecting does NOT close it; only explicit
   *   `closedFamilies` or `approved: true` transitions a family to `verified`. */
  recordReview(input: ReviewInput): ReviewRoundOutcome {
    const reports = registerBlockers(input.blockers);
    const history = [...this.caseHistory.values()];
    const matched = matchReviewCases(
      reports,
      this.families,
      history,
      input.reviewStep,
    );
    // Fix the comparison population before reinstating cases, applying receipts
    // or adding this review's findings. Exact matches above span the delivery.
    const cycleCases = new Map(
      [...this.active].map(([source, cycle]) => [
        source,
        cycle.members.map((ref) => this.caseHistory.get(ref)!),
      ]),
    );
    const lastReviewed = this.point?.candidate;
    this.point = {
      round: ++this.round,
      reviewStep: input.reviewStep,
      candidate: input.candidate,
    };
    // Capture obligations and candidate identities BEFORE allocating families or
    // applying closures. A closedFamilies summary cannot substitute for receipts.
    const prior = this.openFamilies();
    const targeted = new Set(this.batchTargets);
    this.batchTargets.clear();
    const findings = new Map<ReviewFamily, Finding[]>();
    const created: string[] = [];
    const createdThisRoundBySource = new Map<string, number>();

    const contradictory = new Set<string | ReviewFamily>();
    for (const { blocker, requested, matches, ambiguous } of matched) {
      const explicitSource = blocker.source?.trim();
      if (blocker.family && FAMILY_ID.test(blocker.family)) {
        if (explicitSource && requested?.source !== explicitSource) {
          contradictory.add(explicitSource);
          if (requested) contradictory.add(reviewScope(requested));
        }
      }
      // Match exact prior identities before considering a request to allocate a
      // family. Ambiguous matches keep *all* implicated obligations open.
      const attach = (fam: ReviewFamily, previous?: CaseHistory) => {
        const group = findings.get(fam) ?? [];
        // The owner ref names this obligation, not the observation. If a later
        // reviewer happens to choose a synthetic slug, keep both cases.
        let caseId = previous?.obligation.id ?? blocker.id;
        if (
          !caseId ||
          (!previous && this.caseHistory.has(`${fam.id}/${caseId}`))
        ) {
          do {
            caseId = `case-${this.nextCase++}`;
          } while (
            this.caseHistory.has(`${fam.id}/${caseId}`) ||
            reports.some((b) => b.id === caseId)
          );
        }
        group.push({
          blocker,
          caseId,
          previous,
          ambiguous,
        });
        findings.set(fam, group);
      };
      if (matches.length) {
        if (requested && matches.every((h) => h.family !== requested))
          contradictory.add(reviewScope(requested));
        for (const h of matches) attach(h.family, h);
      } else
        attach(
          this.resolveOrCreate(
            blocker,
            input.candidate,
            input.reviewStep,
            created,
            createdThisRoundBySource,
            requested,
          ),
        );
    }

    const {
      receipts,
      restored,
      families: decisions,
      progress,
      replacements,
    } = reconcileReview(
      input,
      prior,
      history,
      cycleCases,
      findings,
      contradictory,
      targeted,
      lastReviewed,
    );
    for (const [fam, cases] of restored) {
      if (!findings.has(fam)) findings.set(fam, []);
      for (const h of cases) delete h.receipt;
    }
    for (const [h, receipt] of receipts) h.receipt = receipt;
    const hitSources = new Set([...findings.keys()].map((f) => f.source));

    const escalateFamilies: string[] = [];
    const exhaustedFamilies: string[] = [];
    const repairedSources = new Set(
      prior
        .filter(
          (f) =>
            targeted.has(f.id) || (findings.has(f) && f.repairedSinceReview),
        )
        .map((f) => f.source),
    );
    // Where even the observation was lost, retain the source's prior repair
    // identity and floor without claiming a historical case match. Never
    // charge this debt to a genuinely distinct, independently observed sibling.
    const unknownDebt = new Map<
      ReviewFamily,
      {
        keys: string[];
        unresolved: number;
        routes: number;
        repaired: boolean;
        reopened: boolean;
      }
    >();
    for (const [fam, group] of findings) {
      if (!created.includes(fam.id) || fam.source === "agreement") continue;
      const incompleteFinding = group.some(
        ({ blocker }) => !completeObservation(blocker.evidence),
      );
      const possible = prior.filter(
        (f) =>
          f.source === fam.source &&
          (incompleteFinding || decisions.get(f)?.missingComparison),
      );
      // Only attempts common to every possible predecessor are attributable
      // when the incomplete report can't distinguish which one is implicated.
      if (possible.length)
        unknownDebt.set(fam, {
          keys: [...new Set(possible.flatMap(recoveryKeys))],
          unresolved: Math.min(...possible.map((f) => f.unresolvedAfterRepair)),
          routes: Math.min(...possible.map((f) => f.replanRoutes)),
          repaired: possible.every((f) => f.repairedSinceReview),
          reopened: possible.every((f) => f.status === "reopened"),
        });
    }
    for (const fam of this.families.values()) {
      const debt = unknownDebt.get(fam);
      if (debt) {
        fam.unverifiedKeys = debt.keys;
        fam.unresolvedAfterRepair = debt.unresolved;
        fam.repairedSinceReview = debt.repaired;
        fam.replanRoutes = debt.routes;
        if (debt.reopened) fam.status = "reopened";
      }
      const decision = decisions.get(fam);
      const reopened = findings
        .get(fam)
        ?.some(
          ({ previous }) =>
            previous && !fam.openCases.includes(previous.obligation),
        );
      const open =
        decision?.remaining ??
        (restored.get(fam) ?? []).map((h) => h.obligation);
      fam.openCases = open;
      const group = findings.get(fam);
      if (!group) {
        if (open.length)
          fam.replanRoutes = Math.max(...open.map((c) => c.replanRoutes));
        if (decision?.state === "confirmed") {
          fam.status = "verified";
          fam.repairedSinceReview = false;
          fam.lastCandidate = input.candidate;
          fam.lastReviewStep = input.reviewStep;
        }
        continue;
      }
      for (const { blocker, caseId, previous, ambiguous } of group) {
        const { id, evidence, verify } = blocker;
        const key = `${fam.id}/${caseId}`;
        const h: CaseHistory = previous ??
          this.caseHistory.get(key) ?? {
            family: fam,
            aliases: new Set<string>(),
            observations: new Set<string>(),
            comparable: false,
            ...(!id && { originalText: evidence }),
            obligation: {
              id: caseId,
              evidence,
              verify,
              replanRoutes:
                !completeObservation(evidence) ||
                decision?.missingComparison ||
                debt
                  ? fam.replanRoutes
                  : 0,
              firstReviewStep: input.reviewStep,
              firstCandidate: input.candidate,
            },
          };
        // Retain an ambiguous restatement on *every* possible match. Neither
        // its ID nor its observation is fresh if the reviewer reuses just one.
        delete h.receipt;
        if (id) h.aliases.add(id);
        if (completeObservation(evidence)) {
          h.observations.add(evidence.trim());
          if (!ambiguous) h.comparable = true;
        }
        this.caseHistory.set(key, h);
        const c = h.obligation;
        c.lastReviewStep = input.reviewStep;
        if (id && id !== c.id) c.reportedAs = id;
        else delete c.reportedAs;
        c.failedCandidates ??= [];
        if (!c.failedCandidates.includes(input.candidate))
          c.failedCandidates.push(input.candidate);
        if (evidence !== c.evidence) c.latestEvidence = evidence;
        else delete c.latestEvidence;
        if (verify !== c.verify) c.latestVerify = verify;
        else delete c.latestVerify;
        if (!open.includes(c)) open.push(c);
        if (id && !fam.issueIds.includes(id)) fam.issueIds.push(id);
        fam.counterexample = evidence;
        fam.verify = verify;
      }
      if (open.length)
        fam.replanRoutes = Math.max(...open.map((c) => c.replanRoutes));
      if (progress.has(fam)) {
        delete fam.unverifiedKeys;
        fam.progressRound = this.round;
        fam.unresolvedAfterRepair = 0;
        fam.status = "open";
      } else if (fam.status === "verified" || reopened || restored.has(fam)) {
        fam.status = "reopened";
        fam.unresolvedAfterRepair++;
      } else if (fam.repairedSinceReview) {
        fam.unresolvedAfterRepair++;
      }
      fam.repairedSinceReview = false;
      fam.lastCandidate = input.candidate;
      fam.lastReviewStep = input.reviewStep;
      if (needsReplan(fam)) escalateFamilies.push(fam.id);
      if (fam.replanRoutes >= 2 && fam.unresolvedAfterRepair >= 2)
        exhaustedFamilies.push(fam.id);
    }

    // Track frequent `new` allocations under one acceptance source to trigger
    // classification audit rather than silently merging or discarding. Also
    // escalate when multiple distinct open families hit the same explicit
    // acceptance source after repair (multiple counterexamples breaking one design assumption).
    const open = this.openFamilies();
    for (const source of hitSources) {
      if (source === "agreement") continue;
      let cycle = this.active.get(source);
      if (!cycle) {
        cycle = {
          source,
          opened: this.point,
          members: [],
          triggers: [],
          completedRepairs: [],
        };
        this.cycles.push(cycle);
        this.active.set(source, cycle);
      }
      const total =
        (this.newBySource.get(source) ?? 0) +
        (createdThisRoundBySource.get(source) ?? 0);
      this.newBySource.set(source, total);
      const families = open.filter((f) => f.source === source);
      const covered = coverage(families);
      cycle.members = [...new Set([...cycle.members, ...covered.cases])];
      const reasons: AuditReason[] = [];
      if (replacements.has(source)) reasons.push("verified-replacement");
      if (
        total >= 3 ||
        (createdThisRoundBySource.has(source) && families.length >= 3) ||
        (families.length >= 2 && repairedSources.has(source))
      )
        reasons.push("classification");
      const fresh = reasons.filter(
        (r) => !cycle.triggers.some((t) => t.reasons.includes(r)),
      );
      if (fresh.length)
        cycle.triggers.push({
          ...this.point,
          ...covered,
          reasons: fresh,
          replaced: replacements.get(source) ?? [],
        });
    }
    const closed: ReviewRoundOutcome["observation"]["closed"] = [];
    for (const [source, cycle] of this.active) {
      if (open.some((f) => f.source === source)) continue;
      cycle.closed = this.point;
      closed.push({ source, cycle: cycle.opened.round });
      this.active.delete(source);
      this.newBySource.delete(source);
    }

    return {
      observation: {
        round: this.round,
        closed,
        ...(restored.size && {
          restored: [...restored].map(([f, cases]) => ({
            source: f.source,
            family: f.id,
            cases: cases.map((h) => h.obligation.id),
          })),
        }),
        findings: [...findings].flatMap(([f, blockers]) => {
          const cycle = this.active.get(f.source);
          return cycle && blockers.length
            ? [
                {
                  source: cycle.source,
                  cycle: cycle.opened.round,
                  family: f.id,
                  cases: [...new Set(blockers.map(({ caseId }) => caseId))],
                  escalation: escalateFamilies.includes(f.id),
                  auditReasons:
                    cycle.triggers.find(
                      (t) => t.reviewStep === input.reviewStep,
                    )?.reasons ?? [],
                },
              ]
            : [];
        }),
      },
      hitFamilies: [...findings.keys()].map((f) => f.id).sort(),
      repairKeys: [
        ...new Set([...findings.keys()].flatMap(recoveryKeys)),
      ].sort(),
      createdFamilies: created,
      escalateFamilies: escalateFamilies.sort(),
      exhaustedFamilies: exhaustedFamilies.sort(),
      auditSources: this.classificationSources().filter((s) =>
        hitSources.has(s),
      ),
    };
  }

  /** Which open obligations the current review handoff addresses. Never
   * aggregate unclassified cases or attach an audit to a check-only failure. */
  repairFamilies(reviewSteps: readonly string[]): ReviewFamily[] {
    if (!this.point || !reviewSteps.includes(this.point.reviewStep)) return [];
    const open = this.openFamilies();
    const hits = open.filter((f) => f.lastReviewStep === this.point.reviewStep);
    const sources = new Set(
      hits.map((f) => f.source).filter((s) => s !== "agreement"),
    );
    return open.filter((f) => sources.has(f.source) || hits.includes(f));
  }

  /** A recovery failure can cite passing checks as evidence as well as the
   * rejecting review. Only that review identifies a targeted source cycle. */
  repairTarget(failureSteps: readonly string[]) {
    const families = this.repairFamilies(failureSteps);
    if (!families.length) return;
    return {
      ...this.point,
      sources: [
        ...new Set(
          families
            .map((f) => f.source)
            .filter((source) => source !== "agreement"),
        ),
      ],
    };
  }

  pendingAudits(reviewSteps: readonly string[]) {
    const families = this.repairFamilies(reviewSteps);
    return [...this.active.values()]
      .filter(
        (c) =>
          c.triggers.length &&
          !c.handoff &&
          families.some((f) => f.source === c.source),
      )
      .map((c) => ({
        source: c.source,
        ...coverage(families.filter((f) => f.source === c.source)),
      }));
  }

  recordAuditHandoff(
    audits: ReturnType<ReviewLedger["pendingAudits"]>,
    step: string,
    kind: "diagnosis" | "repair",
  ) {
    for (const { source, ...covered } of audits) {
      const cycle = this.active.get(source);
      if (cycle?.triggers.length && !cycle.handoff)
        cycle.handoff = { ...this.point, ...covered, step, kind };
    }
  }

  /** Called by the owner ONLY after a repair/replan work item actually executes
   * against `familyIds`, so build failures or skipped reviews never advance counts. */
  markRepaired(
    familyIds: readonly string[],
    architecturalReplan = false,
    revision?: number,
  ) {
    const sources = new Set<string>();
    const escalated = familyIds.filter((id) => {
      const f = this.families.get(id);
      return f && needsReplan(f);
    });
    for (const id of new Set(familyIds)) {
      const fam = this.families.get(id);
      if (!fam || fam.status === "verified") continue;
      if (fam.source !== "agreement") sources.add(fam.source);
      this.batchTargets.add(id);
      fam.repairedSinceReview = true;
      // A newly found sibling addressed in the same batch received a repair,
      // not the architectural escalation requested for a different family.
      if (
        architecturalReplan &&
        (!escalated.length || escalated.includes(id))
      ) {
        fam.replanRoutes++;
        for (const c of fam.openCases) c.replanRoutes++;
      }
    }
    const recurrenceSources: string[] = [];
    for (const source of sources) {
      const cycle = this.active.get(source);
      if (revision !== undefined)
        cycle?.completedRepairs.push({
          ...this.point,
          ...coverage(
            this.openFamilies().filter(
              (f) => f.source === source && familyIds.includes(f.id),
            ),
          ),
          revision,
        });
      if (cycle?.handoff) recurrenceSources.push(source);
    }
    return { ...this.point, sources: [...sources], recurrenceSources };
  }

  private resolveOrCreate(
    blocker: Finding["blocker"],
    candidate: string | null,
    reviewStep: string,
    created: string[],
    createdBySource: Map<string, number>,
    requested?: ReviewFamily,
  ): ReviewFamily {
    const source = blocker.source?.trim();
    if (requested && (!source || requested.source === source)) return requested;
    const id = `F${String(this.nextId++).padStart(2, "0")}`;
    const fam: ReviewFamily = {
      id,
      source: source || "agreement",
      summary:
        blocker.familySummary?.trim() || blocker.evidence.slice(0, 180).trim(),
      counterexample: blocker.evidence,
      verify: blocker.verify,
      status: "open",
      unresolvedAfterRepair: 0,
      repairedSinceReview: false,
      replanRoutes: 0,
      lastCandidate: candidate,
      lastReviewStep: reviewStep,
      issueIds: [],
      openCases: [],
      progressRound: 0,
    };
    this.families.set(id, fam);
    created.push(id);
    if (source)
      createdBySource.set(source, (createdBySource.get(source) ?? 0) + 1);
    return fam;
  }

  /** A review repair inherits all open obligations of each explicit source it
   * hit. Unclassified findings are local to their own family, never a group. */
  briefForRepair(
    reviewSteps: readonly string[],
    secrets: readonly string[],
    maxBytes = 6144,
    overflow?: (complete: string) => string,
    auditSources: readonly string[] = [],
  ): string {
    return this.caseIndex(
      this.repairFamilies(reviewSteps),
      reviewSteps,
      secrets,
      maxBytes,
      overflow,
      auditSources,
    );
  }

  private caseIndex(
    targets: ReviewFamily[],
    reviewSteps: readonly string[],
    secrets: readonly string[],
    maxBytes: number,
    overflow?: (complete: string) => string,
    auditSources: readonly string[] = [],
  ): string {
    if (!targets.length) return "";
    const groups = new Map<string, ReviewFamily[]>();
    for (const f of targets) {
      const known = f.source !== "agreement";
      const label = known
        ? `${auditSources.includes(f.source) ? "Audit " : ""}Source ${f.source}`
        : `Unclassified ${f.id} (no shared source)`;
      const families = groups.get(label) ?? [];
      families.push(f);
      groups.set(label, families);
    }
    // Share origins and reserve the case index before budgeting excerpts: a
    // large early finding must not push later case IDs out of a normal brief.
    const origins = new Map<string, number>();
    const rows: {
      label: string;
      compact?: string;
      evidence?: string;
      verify?: string;
    }[] = [];
    for (const [label, families] of groups) {
      rows.push({ label });
      for (const f of families) {
        if (!f.openCases.length) {
          const history = [...this.caseHistory.values()].filter(
            (h) => h.family === f,
          );
          const status =
            history.length && history.every((h) => h.receipt)
              ? "prior cases receipted; whole-family verification not reported"
              : "case history unknown; closure unverified";
          rows.push({ label: `- ${f.id}: ${status}.` });
        }
        for (const c of f.openCases) {
          const status = !c.lastReviewStep
            ? "unknown round"
            : reviewSteps.includes(c.lastReviewStep)
              ? "this review"
              : "previously open, not reported this review";
          const origin = `${c.firstReviewStep ?? "unknown"} @ ${c.firstCandidate ?? "unknown"}`;
          if (!origins.has(origin)) origins.set(origin, origins.size + 1);
          rows.push({
            label: `- ${f.id}/${c.id} [${status}; first #${origins.get(origin)}${c.reportedAs ? `; reported as ${c.reportedAs}` : ""}]`,
            compact: `${f.id}/${c.id} #${origins.get(origin)}${status === "this review" ? "" : " (prior)"}`,
            evidence: completeObservation(c.evidence)
              ? c.evidence
              : `unverified: ${c.evidence}`,
            verify: c.verify,
          });
          if (c.latestEvidence || c.latestVerify) {
            rows.push({
              label: `  Restated at ${c.lastReviewStep}`,
              evidence: c.latestEvidence ?? c.evidence,
              verify: c.latestVerify ?? c.verify,
            });
          }
        }
      }
    }
    const header = [
      "Open review cases by acceptance source (omission is not closure; clipped details remain unverified):",
      ...[...origins].map(([origin, n]) => `#${n}: ${origin}`),
    ];
    let compact = false;
    const render = (bytes: number) =>
      [
        ...header.map((line) =>
          diagnosticText(line, Number.MAX_SAFE_INTEGER, secrets),
        ),
        ...rows.map((row) => {
          const label = diagnosticText(
            (compact && row.compact) || row.label,
            Number.MAX_SAFE_INTEGER,
            secrets,
          );
          return row.evidence === undefined
            ? label
            : `${label}: ${diagnosticText(row.evidence, bytes, secrets)} | Close: ${diagnosticText(row.verify ?? "unknown", bytes, secrets)}`;
        }),
      ].join("\n");
    const complete = render(Number.MAX_SAFE_INTEGER);
    if (Buffer.byteLength(complete) <= maxBytes) return complete;
    const locator = overflow ? `${overflow(complete)}\n` : "";
    const available = Math.max(0, maxBytes - Buffer.byteLength(locator));
    compact = Buffer.byteLength(render(64)) > available;
    if (locator && Buffer.byteLength(render(24)) > available)
      return locator.trimEnd();
    // Water-fill the excerpts after reserving the entire index. Short closing
    // conditions leave their unused budget available to longer observations.
    let low = 0,
      high = available;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(render(mid)) <= available) low = mid;
      else high = mid - 1;
    }
    return locator + diagnosticText(render(low), available, secrets);
  }

  /** Concise ledger context supplied to the independent Reviewer on every round. */
  briefForReview(
    secrets: readonly string[],
    maxBytes = 4096,
    overflow?: (complete: string) => string,
    focusedSources?: readonly string[],
  ): string {
    if (!this.families.size) return "";
    if (focusedSources)
      return this.caseIndex(
        this.openFamilies().filter(
          (f) => f.source !== "agreement" && focusedSources.includes(f.source),
        ),
        [this.point.reviewStep],
        secrets,
        maxBytes,
        overflow,
      );
    const closed = [...this.families.values()]
      .filter((f) => f.status === "verified")
      .map((f) => `${f.id}: ${f.summary}`);
    const pending = this.classificationSources();
    const audit = pending.length
      ? `\nClassification audit required for acceptance source(s): ${pending.join(", ")}. Check whether distinct families under this source share one root behavioral invariant; cite existing family IDs rather than creating duplicates, and only use "new" for genuinely distinct behavior.`
      : "";
    const suffix = diagnosticText(
      `${audit}\nVerified families (reuse if regressed): ${closed.join("; ") || "none"}`,
      Math.floor(maxBytes / 3),
      secrets,
    );
    return (
      this.caseIndex(
        this.openFamilies(),
        [this.point.reviewStep],
        secrets,
        maxBytes - Buffer.byteLength(suffix),
        overflow,
      ) + suffix
    );
  }

  /** Architectural Replan brief for diagnosis when families fail to converge. */
  briefForReplan(
    hitFamilies: readonly string[],
    churnWarnings: readonly string[],
    secrets: readonly string[],
  ): string {
    const items = hitFamilies
      .map((id) => this.families.get(id))
      .filter((f): f is ReviewFamily => !!f);
    if (!items.length) return "";
    const exhausted = items.filter(
      (f) => f.replanRoutes >= 2 && f.unresolvedAfterRepair >= 2,
    );
    const lines = items.map(
      (f) =>
        `- ${f.id} (${f.status}, source ${f.source}, unresolved ${f.unresolvedAfterRepair}x after repair, ${f.replanRoutes} replan routes): ${f.summary} | Latest counterexample: ${f.counterexample} | Closing condition: ${f.verify}`,
    );
    const churn = churnWarnings.length
      ? `\nAdvisory non-build source file churn (>=3 edits): ${churnWarnings.join(", ")} (warning only; derived build outputs are excluded).`
      : "";
    const guidance = exhausted.length
      ? `\nTwo genuinely distinct architectural replan routes already failed for ${exhausted.map((f) => f.id).join(", ")}. Do NOT propose another minor patch of the same architecture. Only propose level "deviate" if concrete evidence proves the acceptance item is objectively impossible as written (never merely because attempts ran out); otherwise return action "blocked" (or end honestly) so the candidate is retained unmerged.`
      : `\nARCHITECTURAL REPLAN REQUIRED (local patching failed to close these behavior families). Name: (1) the shared false assumption across failed patches, (2) a genuinely distinct alternative architecture/behavior matrix, (3) obsolete or tangled branches to delete, and (4) the minimal discriminating test that separates old and new designs. Enumerate reachable sibling surfaces or event orderings under the same acceptance item, not just the latest reported example; test the shared invariant and its negative controls.`;
    return diagnosticText(
      sanitizeText(
        `Unconverged behavior families:${guidance}${churn}\n${lines.join("\n")}`,
        secrets,
      ),
      4096,
    );
  }
}
