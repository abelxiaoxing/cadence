/** Programmatic write-scope guard: inspects real Git diffs + untracked files
 * against task `writeScope.allow` (exact, directory prefix, or glob) and
 * `denyHotspots`, tracks per-task violations, and escalates repeated breaches
 * to Phase A's circuit breaker (`conflict-or-scope`). */
import { existsSync } from "node:fs";
import { ContractError } from "../contracts/core.ts";
import {
  type CircuitBreakerReason,
  DEFAULT_EPIC_LIMITS,
  isEpicLedgerV2,
  type WriteScope,
} from "../contracts/epic.ts";
import {
  type WorkflowTask,
  workflowBoundary,
  workflowCovers,
} from "../contracts/workflow.ts";
import { AcceptanceInputError } from "../workflow-acceptance.ts";
import { gitRun } from "../workflow-git.ts";
import type { Live } from "./types.ts";

export const DEFAULT_MAX_SCOPE_VIOLATIONS =
  DEFAULT_EPIC_LIMITS.maxScopeViolations;

export interface WriteScopeViolation {
  path: string;
  reason: "outside-allow" | "denied-hotspot" | "outside-boundary";
  rule?: string;
}

export interface WriteScopeCheckResult {
  ok: boolean;
  changed: string[];
  violations: WriteScopeViolation[];
}

export interface VerifyWriteScopeOptions {
  /** Managed untracked dependency symlinks (e.g. `node_modules`) to exclude. */
  ignoredUntracked?: readonly string[];
  /** Commit or ref to compare against `baseOid` (e.g. before cherry-pick).
   * When omitted, compares working tree + staged index + untracked files against `baseOid`. */
  targetRef?: string;
  /** Optional pre-computed changed paths (used for non-Git checkouts or pure unit tests). */
  changedPathsOverride?: readonly string[];
}

/** Structured circuit-breaker escalation thrown when write-scope violations
 * repeat past `maxScopeViolations`. */
export class ScopeViolationEscalation extends Error {
  readonly breakerReason: CircuitBreakerReason = "conflict-or-scope";
  readonly taskId: string;
  readonly violations: readonly WriteScopeViolation[];
  readonly violationCount: number;
  readonly limit: number;
  readonly evidence: readonly string[];

  constructor(params: {
    taskId: string;
    violations: readonly WriteScopeViolation[];
    violationCount: number;
    limit: number;
    message?: string;
  }) {
    const detail =
      params.message ??
      `${formatWriteScopeViolations(params.taskId, params.violations)} (scope violations ${params.violationCount}/${params.limit} exceeded; escalating to circuit breaker)`;
    super(detail);
    this.name = "ScopeViolationEscalation";
    this.taskId = params.taskId;
    this.violations = [...params.violations];
    this.violationCount = params.violationCount;
    this.limit = params.limit;
    this.evidence = params.violations.map((v) =>
      v.rule ? `${v.path} (${v.reason}: ${v.rule})` : `${v.path} (${v.reason})`,
    );
  }
}

/** Normalize a repository-relative path or pattern to clean POSIX form. */
export function normalizeScopePath(raw: string): string {
  let normalized = raw.trim().replace(/\\/gu, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+/gu, "/");
  while (normalized.length > 1 && normalized.endsWith("/"))
    normalized = normalized.slice(0, -1);
  return normalized;
}

export function hasGlobMeta(pattern: string): boolean {
  return /[*?]/u.test(pattern);
}

/** Static non-glob directory/file prefix of a scope pattern (empty if leading glob). */
export function staticScopePrefix(pattern: string): string {
  const norm = normalizeScopePath(pattern);
  if (!hasGlobMeta(norm)) return norm;
  const segments = norm.split("/");
  const kept: string[] = [];
  for (const segment of segments) {
    if (hasGlobMeta(segment)) break;
    kept.push(segment);
  }
  return kept.join("/");
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeScopePath(pattern);
  let regex = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/u.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, "u");
}

/** Match a normalized POSIX file path against an exact file, directory prefix,
 * or glob pattern (`*`, `**`, `?`). */
export function matchesScopePattern(
  pattern: string,
  filePath: string,
): boolean {
  const normPattern = normalizeScopePath(pattern);
  const normPath = normalizeScopePath(filePath);
  if (!normPattern || !normPath) return false;
  if (hasGlobMeta(normPattern)) {
    return globToRegExp(normPattern).test(normPath);
  }
  return normPath === normPattern || normPath.startsWith(`${normPattern}/`);
}

function prefixCovers(a: string, b: string): boolean {
  if (!a || !b) return true;
  return a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}

/** Conservative overlap check between two allow patterns (exact, prefix, or glob). */
export function patternsOverlap(a: string, b: string): boolean {
  const p1 = normalizeScopePath(a);
  const p2 = normalizeScopePath(b);
  if (!p1 || !p2) return false;
  const g1 = hasGlobMeta(p1);
  const g2 = hasGlobMeta(p2);
  if (!g1 && !g2) {
    return p1 === p2 || p1.startsWith(`${p2}/`) || p2.startsWith(`${p1}/`);
  }
  if (g1 && !g2) {
    if (matchesScopePattern(p1, p2)) return true;
    const pre1 = staticScopePrefix(p1);
    return prefixCovers(pre1, p2);
  }
  if (!g1 && g2) {
    if (matchesScopePattern(p2, p1)) return true;
    const pre2 = staticScopePrefix(p2);
    return prefixCovers(pre2, p1);
  }
  const pre1 = staticScopePrefix(p1);
  const pre2 = staticScopePrefix(p2);
  if (!prefixCovers(pre1, pre2)) return false;
  // Distinguish non-recursive sibling extension globs in the same directory
  // (e.g. `src/a/*.ts` vs `src/a/*.css`).
  if (!p1.includes("**") && !p2.includes("**")) {
    const seg1 = p1.split("/");
    const seg2 = p2.split("/");
    if (seg1.length !== seg2.length) return false;
    const ext1 = /^\*(\.[A-Za-z0-9_-]+)$/u.exec(seg1.at(-1) ?? "")?.[1];
    const ext2 = /^\*(\.[A-Za-z0-9_-]+)$/u.exec(seg2.at(-1) ?? "")?.[1];
    if (ext1 && ext2 && ext1 !== ext2) return false;
  }
  return true;
}

/** True when two task write scopes may touch an overlapping set of files. */
export function scopesOverlap(a: WriteScope, b: WriteScope): boolean {
  return a.allow.some((pa) => b.allow.some((pb) => patternsOverlap(pa, pb)));
}

/** Derive the effective `WriteScope` for a workflow task, merging explicit
 * `task.writeScope`, `task.writes`, `task.denyHotspots`, and route-level
 * hotspots (route hotspots are denied on Stage 0/1 tasks; Stage 2 serial
 * integration tasks own shared hotspot wiring unless explicitly denied on the task). */
export function effectiveWriteScope(
  task: Pick<WorkflowTask, "writes" | "writeScope" | "denyHotspots" | "stage">,
  routeHotspots: readonly string[] = [],
): WriteScope {
  const allow = [
    ...new Set((task.writeScope?.allow ?? task.writes).map(normalizeScopePath)),
  ].filter(Boolean);
  const stage = task.stage ?? 1;
  const deny = [
    ...new Set(
      [
        ...(task.writeScope?.denyHotspots ?? []),
        ...(task.denyHotspots ?? []),
        ...(stage === 2 ? [] : routeHotspots),
      ].map(normalizeScopePath),
    ),
  ].filter(Boolean);
  return {
    allow,
    ...(deny.length ? { denyHotspots: deny } : {}),
  };
}

/** Extract concrete non-glob repository prefixes from a write scope (for Git
 * scope checks and `live.run.scope` compatibility). */
export function concreteAllowPrefixes(
  task: Pick<WorkflowTask, "writes" | "writeScope">,
  verifiedChanged: readonly string[] = [],
): string[] {
  const raw = [...task.writes, ...(task.writeScope?.allow ?? [])];
  const out = new Set<string>();
  for (const entry of raw) {
    const norm = normalizeScopePath(entry);
    if (!norm) continue;
    if (!hasGlobMeta(norm)) {
      out.add(norm);
    } else {
      const prefix = staticScopePrefix(norm);
      if (prefix) out.add(prefix);
    }
  }
  for (const changed of verifiedChanged) {
    const norm = normalizeScopePath(changed);
    if (norm) out.add(norm);
  }
  return [...out];
}

/** Pure evaluation of changed file paths against a `WriteScope`.
 * `denyHotspots` ALWAYS takes precedence over `allow`. */
export function evaluateWriteScope(
  changedPaths: readonly string[],
  scope: WriteScope,
): WriteScopeCheckResult {
  const changed = [
    ...new Set(changedPaths.map(normalizeScopePath).filter(Boolean)),
  ].sort();
  const violations: WriteScopeViolation[] = [];
  const denyHotspots = scope.denyHotspots ?? [];
  for (const path of changed) {
    if (!workflowBoundary(path)) {
      violations.push({ path, reason: "outside-boundary" });
      continue;
    }
    const deniedRule = denyHotspots.find((pattern) =>
      matchesScopePattern(pattern, path),
    );
    if (deniedRule !== undefined) {
      violations.push({ path, reason: "denied-hotspot", rule: deniedRule });
      continue;
    }
    const allowed = scope.allow.some((pattern) =>
      matchesScopePattern(pattern, path),
    );
    if (!allowed) {
      violations.push({ path, reason: "outside-allow" });
    }
  }
  return {
    ok: violations.length === 0,
    changed,
    violations,
  };
}

const splitNull = (stdout: string): string[] =>
  stdout.split("\0").filter(Boolean);

/** Inspect real Git state for every path modified between `baseOid` and either
 * `targetRef` (commit-to-commit) or the live working tree + index + untracked
 * non-ignored files. */
export async function collectGitChangedPaths(
  cwd: string,
  baseOid: string,
  options: Pick<VerifyWriteScopeOptions, "ignoredUntracked" | "targetRef"> = {},
): Promise<string[]> {
  const ignored = options.ignoredUntracked ?? [];
  if (options.targetRef) {
    const diff = await gitRun(cwd, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseOid,
      options.targetRef,
      "--",
    ]);
    if (diff.code !== 0) throw new ContractError("unavailable");
    return [...new Set(splitNull(diff.stdout).map(normalizeScopePath))].sort();
  }
  const [worktree, staged, untracked] = await Promise.all([
    gitRun(cwd, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseOid,
      "--",
    ]),
    gitRun(cwd, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseOid,
      "--",
    ]),
    gitRun(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  if (worktree.code !== 0 || staged.code !== 0 || untracked.code !== 0)
    throw new ContractError("unavailable");
  const others = splitNull(untracked.stdout).filter(
    (p) => !ignored.length || !workflowCovers(ignored, normalizeScopePath(p)),
  );
  return [
    ...new Set(
      [
        ...splitNull(worktree.stdout),
        ...splitNull(staged.stdout),
        ...others,
      ].map(normalizeScopePath),
    ),
  ].sort();
}

/** Programmatically inspect `git diff --name-only` (plus untracked non-ignored
 * files when checking a working tree) against `scope.allow` and `scope.denyHotspots`. */
export async function verifyWriteScope(
  cwd: string,
  baseOid: string,
  scope: WriteScope,
  options: VerifyWriteScopeOptions = {},
): Promise<WriteScopeCheckResult> {
  if (options.changedPathsOverride !== undefined) {
    return evaluateWriteScope(options.changedPathsOverride, scope);
  }
  if (!existsSync(cwd)) {
    throw new ContractError("unavailable");
  }
  const changed = await collectGitChangedPaths(cwd, baseOid, options);
  return evaluateWriteScope(changed, scope);
}

export function formatWriteScopeViolations(
  taskId: string,
  violations: readonly WriteScopeViolation[],
): string {
  const denied = violations.filter((v) => v.reason === "denied-hotspot");
  const outside = violations.filter((v) => v.reason === "outside-allow");
  const boundary = violations.filter((v) => v.reason === "outside-boundary");
  const parts: string[] = [];
  if (denied.length) {
    parts.push(
      `denied hotspot(s): ${denied.map((v) => (v.rule ? `${v.path} [matches ${v.rule}]` : v.path)).join(", ")}`,
    );
  }
  if (outside.length) {
    parts.push(
      `outside writeScope.allow: ${outside.map((v) => v.path).join(", ")}`,
    );
  }
  if (boundary.length) {
    parts.push(
      `outside repository boundary: ${boundary.map((v) => v.path).join(", ")}`,
    );
  }
  return `Write-scope violation for ${taskId} — ${parts.join("; ")}`;
}

/** Tracks per-task and wave write-scope violations, rejecting early breaches
 * with bounded feedback (`AcceptanceInputError`) and escalating repeated
 * breaches past `maxViolations` via `ScopeViolationEscalation`. */
export class WriteScopeTracker {
  private readonly perTask = new Map<string, number>();
  private waveTotal = 0;

  constructor(readonly maxViolations = DEFAULT_MAX_SCOPE_VIOLATIONS) {}

  count(taskId: string): number {
    return this.perTask.get(taskId) ?? 0;
  }

  totalCount(): number {
    return this.waveTotal;
  }

  recordViolation(
    taskId: string,
    live?: Live,
  ): { count: number; limit: number; exceeded: boolean } {
    const next = (this.perTask.get(taskId) ?? 0) + 1;
    this.perTask.set(taskId, next);
    this.waveTotal += 1;
    if (live?.epic) {
      if (isEpicLedgerV2(live.epic)) {
        const entry = live.waveDetail?.tasks.find((t) => t.id === taskId);
        if (entry)
          entry.scopeViolations = Math.max(entry.scopeViolations, next);
      } else {
        const wave = live.epic.waves[live.epic.currentWave];
        const entry = wave?.tasks.find((t) => t.id === taskId);
        if (entry)
          entry.scopeViolations = Math.max(entry.scopeViolations, next);
      }
    }
    return {
      count: next,
      limit: this.maxViolations,
      exceeded: next > this.maxViolations,
    };
  }

  /** Assert `result.ok`, or increment the violation counter and throw either
   * warm feedback (`AcceptanceInputError`) or `ScopeViolationEscalation`. */
  assertOrRecord(
    taskId: string,
    result: WriteScopeCheckResult,
    live?: Live,
    options: { immediateEscalation?: boolean } = {},
  ): void {
    if (result.ok) return;
    const { count, limit, exceeded } = this.recordViolation(taskId, live);
    const detail = formatWriteScopeViolations(taskId, result.violations);
    if (options.immediateEscalation || exceeded) {
      throw new ScopeViolationEscalation({
        taskId,
        violations: result.violations,
        violationCount: count,
        limit,
        message: `${detail} (scope violations ${count}/${limit} exceeded; escalating to circuit breaker)`,
      });
    }
    throw new AcceptanceInputError(
      `${detail} (violation ${count}/${limit}; restore unauthorized changes before resubmitting).`,
    );
  }
}
