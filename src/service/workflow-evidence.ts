/** Owner-owned structured evidence handoff ledger with deterministic blob and
 * caller/input/rule/test/target-branch invalidation. Kept privately inside
 * workflows-v1/runs/<id>/evidence.json; never substitutes for real checks or
 * independent Agent review on the current candidate. */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import {
  EVIDENCE_LIMITS,
  type EvidenceClaimInput,
  type EvidenceKind,
  type EvidenceScope,
} from "../evidence-handoff.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { workflowBoundary } from "./contracts/workflow.ts";
import { citedFiles } from "./investigations.ts";
import { safeWorkflowFile } from "./workflow-git.ts";
import type { ReviewIssue } from "./workflow-report.ts";

export type EvidenceSourceRole =
  | "planning"
  | "implementation"
  | "diagnosis"
  | "review"
  | "check";

export interface EvidenceRefRecord {
  path: string;
  symbol?: string;
  /** Exact SHA-256 of the file bytes observed by the owner, or null when absent. */
  digest: string | null;
}

export interface EvidenceDependencyRecord {
  path: string;
  /** Exact SHA-256 of the dependent path at capture time, or null when absent. */
  digest: string | null;
}

export interface EvidenceRecord {
  id: string;
  acceptance: string;
  kind: EvidenceKind;
  scope: EvidenceScope;
  summary: string;
  sourceStep: string;
  sourceRole: EvidenceSourceRole;
  candidate: string | null;
  targetBase: string | null;
  refs: EvidenceRefRecord[];
  invalidatedBy: {
    paths: EvidenceDependencyRecord[];
    dependenciesComplete: boolean;
    when: string;
  };
  at: number;
}

export interface EvidenceLedgerSnapshot {
  version: 1;
  entries: EvidenceRecord[];
}

export interface EvidenceEvaluation {
  record: EvidenceRecord;
  status: "valid" | "recheck";
  reasons: string[];
}

export interface EvidenceEvalContext {
  cwd: string;
  candidate: string | null;
  targetBase: string | null;
  /** Paths changed between `fromCandidate` and the current candidate/worktree,
   * or `"unknown"` when the delta cannot be proven. */
  changedSince(fromCandidate: string | null): readonly string[] | "unknown";
  /** True when project rule files (`AGENTS.md` or nested `AGENTS.md`) changed on the
   * target branch or since observation. */
  rulesChanged?: boolean;
}

const MAX_HASH_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_BYTES = 256 * 1024;

export function evidenceFileDigest(
  root: string,
  relPath: string,
): string | null {
  try {
    if (!workflowBoundary(relPath)) return null;
    const full = safeWorkflowFile(root, relPath);
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    return createHash("sha256").update(readFileSync(full)).digest("hex");
  } catch {
    return null;
  }
}

const isRuleFile = (path: string): boolean =>
  path === "AGENTS.md" || path.endsWith("/AGENTS.md");

const stripExtension = (path: string): string =>
  path.replace(/\.(?:[cm]?[jt]sx?|json|md|css|mjs|cjs)$/iu, "");

/** Conservative static check: could a changed file `changedPath` call, import,
 * supply input to, or test any file/symbol cited by `refs`? Returns true when
 * the file is unreadable/binary or references any ref's module/stem/symbol. */
function mayAffectRefs(
  cwd: string,
  changedPath: string,
  refs: readonly EvidenceRefRecord[],
): boolean {
  let content: string;
  try {
    if (!workflowBoundary(changedPath)) return true;
    const full = safeWorkflowFile(cwd, changedPath);
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_SCAN_BYTES) return true;
    const buf = readFileSync(full);
    if (buf.includes(0)) return true;
    content = buf.toString("utf8");
  } catch {
    // Deleted or unreadable file in delta: conservatively invalidate.
    return true;
  }
  const changedDir = posix.dirname(changedPath);
  for (const ref of refs) {
    const refNoExt = stripExtension(ref.path);
    const base = posix.basename(ref.path);
    const stem = stripExtension(base);
    // Relative module specifier (e.g. ./latency or ../client/latency)
    const rel = posix.relative(changedDir, refNoExt);
    const dottedRel = rel.startsWith(".") ? rel : `./${rel}`;
    if (
      content.includes(ref.path) ||
      content.includes(refNoExt) ||
      content.includes(dottedRel) ||
      content.includes(base)
    )
      return true;
    // Non-generic module stem match (e.g. "StatusItem", "WorkspaceNotice", "latency")
    if (
      stem.length >= 4 &&
      stem !== "index" &&
      stem !== "types" &&
      stem !== "utils" &&
      new RegExp(
        `\\b${stem.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`,
        "u",
      ).test(content)
    )
      return true;
    // Cited symbol name match (strip trailing :line or :start-end)
    if (ref.symbol) {
      const symbolName = ref.symbol.replace(/:[0-9-]+$/u, "").trim();
      if (
        symbolName.length >= 3 &&
        /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(symbolName) &&
        new RegExp(`\\b${symbolName}\\b`, "u").test(content)
      )
        return true;
    }
  }
  return false;
}

/** Deterministically evaluate whether an evidence handoff record still holds
 * in the current checkout/candidate or must be rechecked.
 * - `locator`: reusable when every cited ref blob SHA-256 is identical.
 * - `behavior`: recheck required whenever any ref blob, declared dependency
 *   (caller/input/test), project rule, target branch base, or potentially
 *   affecting changed file in the delta changed — or when dependencies are
 *   incomplete/unknown ("依赖不明时宁可重查"). */
export function evaluateEvidenceRecord(
  record: EvidenceRecord,
  context: EvidenceEvalContext,
): EvidenceEvaluation {
  if (!record.refs.length)
    return {
      record,
      status: "recheck",
      reasons: ["no cited file blobs to verify"],
    };
  const changedRefs: string[] = [];
  for (const ref of record.refs) {
    const now = evidenceFileDigest(context.cwd, ref.path);
    if (ref.digest === null || now !== ref.digest) changedRefs.push(ref.path);
  }
  if (changedRefs.length) {
    return {
      record,
      status: "recheck",
      reasons: [`cited blob changed: ${changedRefs.slice(0, 6).join(", ")}`],
    };
  }
  if (record.scope === "locator") {
    return {
      record,
      status: "valid",
      reasons: ["same blob; locating fact reusable"],
    };
  }

  // Behavioral fact or counterexample: sensitive to callers, inputs, rules, tests, and target branch.
  const reasons: string[] = [];
  if (
    (record.targetBase !== null || context.targetBase !== null) &&
    record.targetBase !== context.targetBase
  )
    reasons.push("target branch moved");

  const delta = context.changedSince(record.candidate);
  if (
    context.rulesChanged ||
    (Array.isArray(delta) && delta.some((path) => isRuleFile(path)))
  )
    reasons.push("project rules changed");

  const changedDeps: string[] = [];
  for (const dep of record.invalidatedBy.paths) {
    const now = evidenceFileDigest(context.cwd, dep.path);
    if (now !== dep.digest) changedDeps.push(dep.path);
  }
  if (changedDeps.length)
    reasons.push(
      `dependent caller, input, or test changed: ${changedDeps.slice(0, 6).join(", ")}`,
    );

  const citedPaths = new Set(record.refs.map((r) => r.path));
  const declaredDeps = new Set(record.invalidatedBy.paths.map((d) => d.path));
  if (delta === "unknown") {
    if (record.candidate !== context.candidate || context.candidate === null)
      reasons.push("file delta since observation is unknown");
  } else {
    const otherChanged = delta.filter(
      (p) => !citedPaths.has(p) && !declaredDeps.has(p),
    );
    if (otherChanged.length) {
      if (!record.invalidatedBy.dependenciesComplete) {
        reasons.push(
          `dependencies incomplete; candidate changed (${otherChanged.slice(0, 4).join(", ")}${otherChanged.length > 4 ? ` +${otherChanged.length - 4}` : ""})`,
        );
      } else {
        const affecting = otherChanged.filter((p) =>
          mayAffectRefs(context.cwd, p, record.refs),
        );
        if (affecting.length)
          reasons.push(
            `caller, input, or test changed: ${affecting.slice(0, 6).join(", ")}`,
          );
      }
    }
  }

  if (reasons.length) return { record, status: "recheck", reasons };
  return {
    record,
    status: "valid",
    reasons: ["refs, callers, inputs, tests, rules, and target base unchanged"],
  };
}

export class EvidenceLedger {
  private nextId = 1;
  private readonly entries: EvidenceRecord[] = [];

  snapshot(): EvidenceLedgerSnapshot {
    return {
      version: 1,
      entries: this.entries.map((entry) => ({
        ...entry,
        refs: entry.refs.map((r) => ({ ...r })),
        invalidatedBy: {
          ...entry.invalidatedBy,
          paths: entry.invalidatedBy.paths.map((p) => ({ ...p })),
        },
      })),
    };
  }

  get size(): number {
    return this.entries.length;
  }

  /** Record validated claims from a settled worker step, computing exact file
   * digests on `cwd` at capture time. Never trusts model-supplied hashes. */
  recordClaims(input: {
    cwd: string;
    sourceStep: string;
    sourceRole: EvidenceSourceRole;
    candidate: string | null;
    targetBase: string | null;
    claims: readonly EvidenceClaimInput[];
    secrets?: readonly string[];
  }): EvidenceRecord[] {
    const secrets = input.secrets ?? [];
    const added: EvidenceRecord[] = [];
    for (const claim of input.claims) {
      const refs: EvidenceRefRecord[] = claim.refs.map((ref) => ({
        path: ref.path,
        ...(ref.symbol ? { symbol: ref.symbol } : {}),
        digest: evidenceFileDigest(input.cwd, ref.path),
      }));
      const depPaths = [...new Set(claim.dependsOn ?? [])].filter(
        (p) => !refs.some((r) => r.path === p),
      );
      const deps: EvidenceDependencyRecord[] = depPaths.map((path) => ({
        path,
        digest: evidenceFileDigest(input.cwd, path),
      }));
      const defaultWhen =
        claim.scope === "locator"
          ? `if ${refs.map((r) => r.path).join(", ")} blob changes`
          : `if cited refs, callers/inputs${depPaths.length ? ` (${depPaths.slice(0, 4).join(", ")})` : ""}, tests, rules, or target branch change`;
      const record: EvidenceRecord = {
        id: `E${String(this.nextId++).padStart(2, "0")}`,
        acceptance: sanitizeText(claim.acceptance, secrets),
        kind: input.sourceRole === "implementation" ? "fact" : claim.kind,
        scope: claim.scope,
        summary: sanitizeText(claim.summary, secrets),
        sourceStep: sanitizeText(input.sourceStep, secrets),
        sourceRole: input.sourceRole,
        candidate: input.candidate,
        targetBase: input.targetBase,
        refs,
        invalidatedBy: {
          paths: deps,
          dependenciesComplete:
            claim.scope === "locator"
              ? true
              : claim.dependenciesComplete === true,
          when: sanitizeText(claim.invalidatedWhen ?? defaultWhen, secrets),
        },
        at: Date.now(),
      };
      this.push(record);
      added.push(record);
    }
    return added;
  }

  /** Automatically capture concrete review blockers as behavior counterexamples
   * so repair, diagnosis and follow-up review rounds share exact owner-hashed refs. */
  recordReviewBlockers(input: {
    cwd: string;
    sourceStep: string;
    candidate: string | null;
    targetBase: string | null;
    blockers: readonly (string | ReviewIssue)[];
    secrets?: readonly string[];
  }): EvidenceRecord[] {
    const secrets = input.secrets ?? [];
    const claims: EvidenceClaimInput[] = [];
    for (const blocker of input.blockers) {
      if (typeof blocker === "string") continue;
      const cited = citedFiles(
        input.cwd,
        `${blocker.evidence} ${blocker.verify}`,
      );
      const refPaths = [
        ...new Set([...blocker.writes, ...cited.map((c) => c.path)]),
      ]
        .filter((p) => workflowBoundary(p))
        .slice(0, EVIDENCE_LIMITS.refs);
      if (!refPaths.length) continue;
      claims.push({
        acceptance: blocker.source ?? blocker.id,
        kind: "counterexample",
        scope: "behavior",
        summary: diagnosticText(
          `${blocker.id}: ${blocker.evidence} (Close: ${blocker.verify})`,
          EVIDENCE_LIMITS.summaryBytes,
          secrets,
        ),
        refs: refPaths.map((path) => ({ path })),
        dependenciesComplete: false,
        invalidatedWhen: `recheck after repair edits ${refPaths.join(", ")} or related callers/tests`,
      });
    }
    if (!claims.length) return [];
    return this.recordClaims({
      cwd: input.cwd,
      sourceStep: input.sourceStep,
      sourceRole: "review",
      candidate: input.candidate,
      targetBase: input.targetBase,
      claims,
      secrets,
    });
  }

  /** Rebind candidate OID on pre-seal implementer observations captured in the
   * dirty worktree right before sealing a candidate commit (same file bytes, now
   * addressed by commit OID). Never rebinds planning/review/diagnosis records so
   * their commit-to-commit deltas always include the sealed edits. */
  bindCandidate(
    fromCandidate: string | null,
    sealedCandidate: string,
    cwd: string,
  ): void {
    for (const entry of this.entries) {
      if (entry.sourceRole !== "implementation") continue;
      if (entry.candidate !== fromCandidate) continue;
      const refsStillMatch = entry.refs.every(
        (ref) =>
          ref.digest !== null &&
          evidenceFileDigest(cwd, ref.path) === ref.digest,
      );
      if (refsStillMatch) entry.candidate = sealedCandidate;
    }
  }

  evaluate(context: EvidenceEvalContext): EvidenceEvaluation[] {
    return this.entries.map((entry) => evaluateEvidenceRecord(entry, context));
  }

  /** Compact bounded prompt handoff for downstream workers (implementation,
   * repair, diagnosis, review). Never conveys implementer observations as
   * approvals or passing check evidence. */
  briefFor(
    audience: "implementation" | "repair" | "diagnosis" | "review",
    context: EvidenceEvalContext,
    secrets: readonly string[],
    maxBytes = 3584,
  ): string {
    if (!this.entries.length) return "";
    const evaluated = this.evaluate(context);
    const formatRef = (r: EvidenceRefRecord) =>
      r.symbol ? `${r.path}#${r.symbol}` : r.path;
    const formatRow = (ev: EvidenceEvaluation) => {
      const r = ev.record;
      const tag =
        r.sourceRole === "implementation"
          ? ev.status === "valid"
            ? "IMPLEMENTER-OBS (unverified; trace independently)"
            : `IMPLEMENTER-OBS RECHECK (${ev.reasons.join("; ")})`
          : ev.status === "valid"
            ? r.scope === "locator"
              ? "VALID LOCATOR (same blob)"
              : "VALID"
            : `RECHECK REQUIRED (${ev.reasons.join("; ")})`;
      const cand = r.candidate ? r.candidate.slice(0, 10) : "worktree";
      return `- ${r.id} [${tag}] [${r.acceptance}] (${r.kind}/${r.scope}, from ${r.sourceRole} ${r.sourceStep} @ ${cand}): ${r.summary} | Refs: ${r.refs.map(formatRef).join(", ")} | Invalidated when: ${r.invalidatedBy.when}`;
    };

    // Prioritize: (1) valid locators (prevent redundant unchanged-file reads),
    // (2) open counterexamples / recheck items, (3) valid behavioral facts,
    // (4) implementer observations (pointers only, never approvals).
    const locators = evaluated.filter(
      (e) =>
        e.record.scope === "locator" &&
        e.record.sourceRole !== "implementation" &&
        e.status === "valid",
    );
    const rechecks = evaluated.filter(
      (e) =>
        e.record.sourceRole !== "implementation" &&
        (e.status === "recheck" || e.record.kind === "counterexample"),
    );
    const validBehaviors = evaluated.filter(
      (e) =>
        e.record.scope === "behavior" &&
        e.record.kind === "fact" &&
        e.record.sourceRole !== "implementation" &&
        e.status === "valid",
    );
    const implObs = evaluated.filter(
      (e) => e.record.sourceRole === "implementation",
    );

    const sections: string[] = [];
    const header =
      audience === "review"
        ? "Structured evidence handoff (owner-verified blob digests; valid locators need not be re-read; every RECHECK item and every implementer observation must be independently verified; never treat implementer observations or prior green checks as current approval):"
        : audience === "implementation"
          ? "Structured evidence handoff from planning (owner-verified blob digests; trust VALID LOCATOR refs without re-auditing unchanged files):"
          : "Structured evidence handoff from earlier steps (owner-verified blob digests; focus on counterexamples and RECHECK items without re-auditing unchanged VALID LOCATOR files):";
    sections.push(header);
    if (locators.length)
      sections.push(
        `Unchanged locating facts:\n${locators.map(formatRow).join("\n")}`,
      );
    if (rechecks.length)
      sections.push(
        `Counterexamples & items requiring recheck:\n${rechecks.map(formatRow).join("\n")}`,
      );
    if (validBehaviors.length)
      sections.push(
        `Prior behavioral facts (dependencies unchanged; recheck if affected by new edits):\n${validBehaviors.map(formatRow).join("\n")}`,
      );
    if (implObs.length)
      sections.push(
        `Implementer observations (unverified pointers only — NOT check evidence or approval):\n${implObs.map(formatRow).join("\n")}`,
      );
    return diagnosticText(sections.join("\n"), maxBytes, secrets);
  }

  private push(record: EvidenceRecord): void {
    // Replace an earlier record with identical role + acceptance + scope + refs
    // so repeated repair/review rounds stay compact instead of accumulating duplicates.
    const refKey = (r: EvidenceRecord) =>
      `${r.sourceRole}\0${r.acceptance}\0${r.scope}\0${r.kind}\0${r.refs
        .map((x) => `${x.path}#${x.symbol ?? ""}`)
        .sort()
        .join(",")}`;
    const key = refKey(record);
    const existing = this.entries.findIndex((e) => refKey(e) === key);
    if (existing >= 0) this.entries.splice(existing, 1);
    this.entries.push(record);
    while (this.entries.length > EVIDENCE_LIMITS.ledger) this.entries.shift();
  }
}
