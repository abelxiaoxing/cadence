/** Decide what one independent verdict proves before the ledger changes any
 * obligations. A case receipt, a family confirmation and source turnover are
 * three different claims; none follows from an empty list of open cases. */
import { CASE_REF, type VerifiedCase } from "../review-cases.ts";
import { AttemptFailure } from "./workflow-controller.ts";
import { completeObservation, type ReviewIssue } from "./workflow-report.ts";
import type { ReviewFamily } from "./workflow-review-ledger.ts";

type OpenCase = ReviewFamily["openCases"][number];
export interface CaseHistory {
  family: ReviewFamily;
  obligation: OpenCase;
  /** Only reviewer-supplied IDs are aliases; an owner ref is a receipt address. */
  aliases: Set<string>;
  observations: Set<string>;
  comparable: boolean;
  originalText?: string;
  receipt?: { reviewStep: string; candidate: string; evidence: string };
}

type CaseReport = Pick<
  ReviewIssue,
  "source" | "family" | "familySummary" | "evidence" | "verify"
> & { id?: string };

/** Never reconstruct selectors, write hints or closing conditions from prose. */
export function registerBlockers(
  blockers: readonly (string | ReviewIssue)[],
): CaseReport[] {
  const observedText = new Set<string>();
  return blockers.flatMap((b): CaseReport[] => {
    if (typeof b !== "string") return [b];
    if (completeObservation(b)) {
      if (observedText.has(b)) return [];
      observedText.add(b);
    }
    return [
      {
        evidence: b,
        verify:
          "Unverified: independently establish and check the closing condition.",
      },
    ];
  });
}

export interface Finding {
  blocker: CaseReport;
  caseId: string;
  previous?: CaseHistory;
  ambiguous: boolean;
}

function matchCases(
  history: CaseHistory[],
  b: CaseReport,
  requested?: ReviewFamily,
) {
  if (!b.id)
    return history.filter(
      (h) =>
        h.family.source === "agreement" &&
        completeObservation(b.evidence) &&
        h.originalText === b.evidence,
    );
  const source = b.source?.trim() || requested?.source;
  const id = b.id;
  return history.filter(
    (h) =>
      (source && source !== "agreement"
        ? h.family.source === source
        : requested
          ? h.family === requested
          : h.family.source === "agreement" &&
            b.family !== "new" &&
            h.aliases.has(id)) &&
      (h.aliases.has(id) || h.observations.has(b.evidence.trim())),
  );
}

/** One ref can be disputed by a restatement, not overwritten by two
 * independent blockers. Resolve collisions only by explicit case identity;
 * otherwise request clarification before applying even the round's receipts. */
export function matchReviewCases(
  reports: CaseReport[],
  known: ReadonlyMap<string, ReviewFamily>,
  history: CaseHistory[],
  reviewStep: string,
) {
  const claims = new Map<CaseHistory, CaseReport[]>();
  const entries = reports.map((blocker) => {
    const requested = blocker.family ? known.get(blocker.family) : undefined;
    const matches = matchCases(history, blocker, requested);
    for (const h of matches) {
      const claimants = claims.get(h) ?? [];
      claimants.push(blocker);
      claims.set(h, claimants);
    }
    return { blocker, requested, matches, ambiguous: matches.length > 1 };
  });
  const addressed = (c: CaseReport, h: CaseHistory) =>
    c.id === h.obligation.id && h.aliases.has(c.id);
  for (const entry of entries) {
    const { blocker, matches } = entry;
    entry.matches = matches.filter((h) => {
      const claimants = claims.get(h);
      if (!claimants || claimants.length === 1) return true;
      if (
        claimants.some((c) => addressed(c, h)) &&
        matches.some((other) => addressed(blocker, other))
      )
        return addressed(blocker, h);
      throw new AttemptFailure(
        `Multiple review issues restate ${h.family.id}/${h.obligation.id}. Clarify distinct case IDs, observations and closing conditions before reconciliation.`,
        [reviewStep],
      );
    });
  }
  return entries;
}

/** An unclassified family's disputes have no source-wide effect. */
export const reviewScope = (f: ReviewFamily) =>
  f.source === "agreement" ? f : f.source;

export interface ReviewInput {
  approved: boolean;
  blockers: readonly (string | ReviewIssue)[];
  closedFamilies?: readonly string[];
  verifiedCases?: readonly VerifiedCase[];
  candidate: string | null;
  reviewStep: string;
}

type CaseState =
  | "unknown"
  | "unreceipted"
  | "awaiting-confirmation"
  | "confirmed";

const knownFailure = (h: CaseHistory) =>
  h.comparable &&
  h.aliases.size > 0 &&
  !!h.obligation.failedCandidates?.length &&
  !h.obligation.failedCandidates.includes(null);

export function reconcileReview(
  input: ReviewInput,
  prior: ReviewFamily[],
  history: CaseHistory[],
  cycleCases: ReadonlyMap<string, readonly CaseHistory[]>,
  findings: Map<ReviewFamily, Finding[]>,
  contradictory: Set<string | ReviewFamily>,
  targeted: Set<string>,
  lastCandidate?: string | null,
) {
  // Even an already-confirmed case on an ended cycle is still known to fail
  // on these exact bytes. Do not change the pre-review open refs in place.
  const restored = new Map<ReviewFamily, CaseHistory[]>();
  for (const h of history) {
    if (
      !input.candidate ||
      !h.obligation.failedCandidates?.includes(input.candidate) ||
      h.family.openCases.includes(h.obligation)
    )
      continue;
    const group = restored.get(h.family) ?? [];
    group.push(h);
    restored.set(h.family, group);
  }
  const claims = new Map<string, string>();
  for (const c of input.verifiedCases ?? [])
    if (CASE_REF.test(c.ref) && completeObservation(c.evidence))
      claims.set(c.ref, c.evidence);
  const receipts = new Map<CaseHistory, NonNullable<CaseHistory["receipt"]>>();
  const families = new Map<
    ReviewFamily,
    {
      state: CaseState;
      remaining: OpenCase[];
      missingComparison: boolean;
      ready: boolean;
    }
  >();
  // Freshness describes the observations, not the family's lifecycle: a new
  // case can reopen a confirmed sibling while replacing the source's old cases.
  const fresh = new Set(
    [...findings]
      .filter(
        ([, hits]) =>
          hits.length &&
          hits.every(
            (h) =>
              !h.previous &&
              h.blocker.id &&
              completeObservation(h.blocker.evidence),
          ),
      )
      .map(([f]) => f),
  );
  for (const f of prior) {
    // Unclassified families have no shared cycle. Explicit sources compare
    // only their pre-review members, never a closed cycle of the same family.
    const population =
      f.source === "agreement" ? history : (cycleCases.get(f.source) ?? []);
    const cases = population.filter((h) => h.family === f);
    const hits = findings.get(f) ?? [];
    const candidate = !contradictory.has(reviewScope(f)) && input.candidate;
    const declared =
      candidate &&
      !hits.length &&
      (input.approved || input.closedFamilies?.includes(f.id));
    const remaining = new Set([
      ...f.openCases,
      ...(restored.get(f) ?? []).map((h) => h.obligation),
    ]);
    let accounted = 0;
    for (const h of cases) {
      const c = h.obligation;
      const evidence = claims.get(`${f.id}/${c.id}`);
      if (
        !candidate ||
        c.failedCandidates?.includes(candidate) ||
        hits.some((hit) => hit.previous === h || hit.blocker.id === c.id)
      )
        continue;
      if (evidence) {
        receipts.set(h, {
          reviewStep: input.reviewStep,
          candidate,
          evidence,
        });
        remaining.delete(c);
      }
      // A past receipt stays attributed to its original bytes and step. It
      // does not discharge a case that the ledger has since reinstated.
      if (evidence || (h.receipt && !remaining.has(c))) accounted++;
    }
    const state = !cases.length
      ? "unknown"
      : remaining.size || accounted !== cases.length
        ? "unreceipted"
        : declared
          ? "confirmed"
          : "awaiting-confirmation";
    const missingComparison = cases.some((h) => !h.comparable);
    // After all prior cases are accounted for, a family must be confirmed
    // or have distinct new findings. Only the source as a whole needs a
    // nonempty prior open set to replace; its cases can be in a sibling.
    const ready =
      targeted.has(f.id) &&
      cases.every(knownFailure) &&
      (state === "confirmed" ||
        (state === "awaiting-confirmation" && fresh.has(f)));
    families.set(f, {
      state,
      remaining: [...remaining],
      missingComparison,
      ready,
    });
  }
  const progress = new Set<ReviewFamily>();
  const replacements = new Map<string, string[]>();
  if (lastCandidate && input.candidate && input.candidate !== lastCandidate) {
    const hitFamilies = [...new Set([...findings.keys(), ...restored.keys()])];
    for (const source of new Set(hitFamilies.map((f) => f.source))) {
      const hits = hitFamilies.filter((f) => f.source === source);
      if (source === "agreement") {
        for (const f of hits)
          if (
            !restored.has(f) &&
            fresh.has(f) &&
            families.get(f)?.ready &&
            f.openCases.length
          )
            progress.add(f);
        continue;
      }
      const old = prior.filter((f) => f.source === source);
      const replaced = old.flatMap((f) =>
        f.openCases.map((c) => `${f.id}/${c.id}`),
      );
      if (
        !replaced.length ||
        !old.every((f) => families.get(f)?.ready) ||
        !hits.every((f) => !restored.has(f) && fresh.has(f)) ||
        !cycleCases.get(source)?.every(knownFailure)
      )
        continue;
      replacements.set(source, replaced);
      for (const f of hits) if (targeted.has(f.id)) progress.add(f);
    }
  }
  return { receipts, restored, families, replacements, progress };
}
