/** Behavior-family ReviewLedger kept privately inside workflows-v1.
 * Counts unclosed rounds per behavior family (not per arbitrary issue slug),
 * never silently closes omitted families, and escalates to architectural replan
 * when a behavior family fails to close twice after targeted repair or reopens. */
import type { VerifiedCase } from "../review-cases.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { issueText, type ReviewIssue } from "./workflow-report.ts";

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
  /** Concrete obligations survive omission. Full closure evidence lives in the review step. */
  openCases: (Pick<ReviewIssue, "id" | "evidence" | "verify"> & {
    replanRoutes: number;
  })[];
  /** Latest candidate OID (or checked source digest for a working copy). */
  lastCandidate: string | null;
  lastReviewStep: string;
  /** Historical issue IDs bound to this family (supports 4-field legacy review replies). */
  issueIds: string[];
}

export interface ReviewLedgerSnapshot {
  version: 1;
  round: number;
  families: ReviewFamily[];
  /** Acceptance sources with repeated `new` family creation requiring classification audit. */
  auditSources: string[];
}

export interface ReviewRoundOutcome {
  /** Unique owner-assigned family IDs hit by this review's blocking issues. */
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

/** Reconcile concrete obligations before counting an independent rejection. A change
 * of slug cannot establish progress; the reviewer must account for every prior case. */
function updateCases(
  fam: ReviewFamily,
  blockers: readonly (string | ReviewIssue)[],
  verified: ReadonlySet<string>,
  candidate: string | null,
): boolean {
  const prior = fam.openCases;
  const current = blockers.filter(
    (b): b is ReviewIssue => typeof b !== "string",
  );
  const canVerify =
    fam.repairedSinceReview && !!candidate && candidate !== fam.lastCandidate;
  const remaining = prior.filter(
    (c) =>
      !canVerify ||
      !verified.has(`${fam.id}/${c.id}`) ||
      current.some((b) => b.id === c.id),
  );
  const progressed =
    prior.length > 0 &&
    !remaining.length &&
    current.length === blockers.length &&
    current.every(
      (b) =>
        !fam.issueIds.includes(b.id) &&
        !prior.some((c) => c.evidence === b.evidence),
    );
  const open = new Map(remaining.map((c) => [c.id, c]));
  for (const { id, evidence, verify } of current) {
    // A surviving case keeps its own attempts, not the attempts paid for a
    // different one. Reopening a known case (or simply relabeling identical
    // evidence) is not a way to discard the family's outstanding route debt.
    const replanRoutes =
      open.get(id)?.replanRoutes ??
      (fam.issueIds.includes(id) ||
      prior.some((c) => c.evidence === evidence) ||
      fam.status === "verified"
        ? fam.replanRoutes
        : 0);
    open.set(id, { id, evidence, verify, replanRoutes });
    if (!fam.issueIds.includes(id)) fam.issueIds.push(id);
    fam.counterexample = evidence;
    fam.verify = verify;
  }
  fam.openCases = [...open.values()];
  if (current.length)
    fam.replanRoutes = fam.openCases.reduce(
      (n, c) => Math.max(n, c.replanRoutes),
      0,
    );
  return progressed;
}

export class ReviewLedger {
  private round = 0;
  private nextId = 1;
  private readonly families = new Map<string, ReviewFamily>();
  private readonly newBySource = new Map<string, number>();
  private readonly auditSources = new Set<string>();

  snapshot(): ReviewLedgerSnapshot {
    return {
      version: 1,
      round: this.round,
      families: [...this.families.values()].map((f) => ({
        ...f,
        issueIds: [...f.issueIds],
        openCases: f.openCases.map((c) => ({ ...c })),
      })),
      auditSources: [...this.auditSources].sort(),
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
  recordReview(input: {
    approved: boolean;
    blockers: readonly (string | ReviewIssue)[];
    closedFamilies?: readonly string[];
    verifiedCases?: readonly VerifiedCase[];
    candidate: string | null;
    reviewStep: string;
  }): ReviewRoundOutcome {
    this.round++;
    const findings = new Map<ReviewFamily, (string | ReviewIssue)[]>();
    const verified = new Set(input.verifiedCases?.map((c) => c.ref));
    const created: string[] = [];
    const createdThisRoundBySource = new Map<string, number>();

    for (const blocker of input.blockers) {
      const fam = this.resolveOrCreate(
        blocker,
        input.candidate,
        input.reviewStep,
        created,
        createdThisRoundBySource,
      );
      const group = findings.get(fam) ?? [];
      group.push(blocker);
      findings.set(fam, group);
    }

    const escalateFamilies: string[] = [];
    const exhaustedFamilies: string[] = [];
    const hitSources = new Set<string>();
    const repairedSources = new Set<string>();

    for (const [fam, blockers] of findings) {
      hitSources.add(fam.source);
      if (fam.repairedSinceReview) repairedSources.add(fam.source);
      if (updateCases(fam, blockers, verified, input.candidate)) {
        fam.progressRound = this.round;
        fam.unresolvedAfterRepair = 0;
        fam.status = "open";
      } else if (fam.status === "verified") {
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

    // Close only families explicitly verified by the reviewer (or all open on approval).
    const closedSet = new Set(input.closedFamilies ?? []);
    for (const fam of this.families.values()) {
      if (findings.has(fam) || fam.status === "verified") continue;
      if (input.approved || closedSet.has(fam.id)) {
        fam.status = "verified";
        fam.openCases = [];
        fam.repairedSinceReview = false;
        fam.lastCandidate = input.candidate;
        fam.lastReviewStep = input.reviewStep;
      }
    }

    // Track frequent `new` allocations under one acceptance source to trigger
    // classification audit rather than silently merging or discarding. Also
    // escalate when multiple distinct open families hit the same explicit
    // acceptance source after repair (multiple counterexamples breaking one design assumption).
    for (const [source, count] of createdThisRoundBySource) {
      if (source === "agreement") continue;
      const total = (this.newBySource.get(source) ?? 0) + count;
      this.newBySource.set(source, total);
      const openUnderSource = [...this.families.values()].filter(
        (f) => f.source === source && f.status !== "verified",
      ).length;
      if (openUnderSource > 0 && (total >= 3 || openUnderSource >= 3))
        this.auditSources.add(source);
    }
    for (const source of repairedSources) {
      if (source === "agreement") continue;
      const openUnderSource = [...this.families.values()].filter(
        (f) => f.source === source && f.status !== "verified",
      ).length;
      if (openUnderSource >= 2) this.auditSources.add(source);
    }

    // Prune sources whose families have all been closed so prior audits never
    // permanently poison unrelated future rejections.
    for (const source of [...this.auditSources]) {
      const hasOpen = [...this.families.values()].some(
        (f) => f.source === source && f.status !== "verified",
      );
      if (!hasOpen) this.auditSources.delete(source);
    }

    return {
      hitFamilies: [...findings.keys()].map((f) => f.id).sort(),
      repairKeys: [...findings.keys()]
        .map((f) => (f.progressRound ? `${f.id}@${f.progressRound}` : f.id))
        .sort(),
      createdFamilies: created,
      escalateFamilies: escalateFamilies.sort(),
      exhaustedFamilies: exhaustedFamilies.sort(),
      auditSources: [...this.auditSources]
        .filter((s) => hitSources.has(s))
        .sort(),
    };
  }

  /** Called by the owner ONLY after a repair/replan work item actually executes
   * against `familyIds`, so build failures or skipped reviews never advance counts. */
  markRepaired(
    familyIds: readonly string[],
    architecturalReplan = false,
  ): void {
    const escalated = familyIds.filter((id) => {
      const f = this.families.get(id);
      return f && needsReplan(f);
    });
    for (const id of new Set(familyIds)) {
      const fam = this.families.get(id);
      if (!fam) continue;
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
  }

  private resolveOrCreate(
    blocker: string | ReviewIssue,
    candidate: string | null,
    reviewStep: string,
    created: string[],
    createdBySource: Map<string, number>,
  ): ReviewFamily {
    if (typeof blocker !== "string") {
      const requested = blocker.family?.trim();
      if (requested && FAMILY_ID.test(requested)) {
        const existing = this.families.get(requested);
        if (existing) return existing;
      }
      if (!requested || requested !== "new") {
        // Legacy 4-field issue (no family field): match existing family by issue ID.
        for (const fam of this.families.values()) {
          if (fam.issueIds.includes(blocker.id)) return fam;
        }
      }
      const id = `F${String(this.nextId++).padStart(2, "0")}`;
      const source = blocker.source?.trim() || "agreement";
      const summary =
        blocker.familySummary?.trim() || blocker.evidence.slice(0, 180).trim();
      const fam: ReviewFamily = {
        id,
        source,
        summary,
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
      createdBySource.set(source, (createdBySource.get(source) ?? 0) + 1);
      return fam;
    }

    // Freeform string blocker fallback: match exact text if previously recorded.
    for (const fam of this.families.values()) {
      if (fam.counterexample === blocker) return fam;
    }
    const id = `F${String(this.nextId++).padStart(2, "0")}`;
    const fam: ReviewFamily = {
      id,
      source: "agreement",
      summary: issueText(blocker).slice(0, 180),
      counterexample: blocker,
      verify: "Resolve the reported blocking condition.",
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
    return fam;
  }

  /** Concise ledger context supplied to the independent Reviewer on every round. */
  briefForReview(secrets: readonly string[], maxBytes = 4096): string {
    if (!this.families.size) return "";
    const open = this.openFamilies();
    const index = open.map(
      (f) =>
        `${f.id} (${f.source}): ${f.openCases.map((c) => `${f.id}/${c.id}`).join(", ") || f.summary}`,
    );
    const perCase = Math.max(
      96,
      Math.floor(
        maxBytes /
          (2 + open.reduce((n, f) => n + Math.max(1, f.openCases.length), 0)),
      ),
    );
    const details = open.flatMap((f) =>
      f.openCases.length
        ? f.openCases.map(
            (c) =>
              `${f.id}/${c.id}: ${diagnosticText(`${c.verify} — ${c.evidence}`, perCase, secrets)}`,
          )
        : [`${f.id}: ${f.counterexample}`],
    );
    const closed = [...this.families.values()]
      .filter((f) => f.status === "verified")
      .map((f) => `${f.id}: ${f.summary}`);
    const audit = this.auditSources.size
      ? `\nClassification audit required for acceptance source(s): ${[...this.auditSources].join(", ")}. Check whether distinct families under this source share one root behavioral invariant; cite existing family IDs rather than creating duplicates, and only use "new" for genuinely distinct behavior.`
      : "";
    return diagnosticText(
      `Behavior-family review ledger. Open cases (omission is not closure):\n${index.join("\n")}${audit}\nClosing conditions and prior evidence:\n${details.join("\n")}\nVerified families (reuse if regressed): ${closed.join("; ") || "none"}`,
      maxBytes,
      secrets,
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
