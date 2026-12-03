/** Cause-based failure triage and evidence-driven verification scheduling.
 * Pure, deterministic helpers with zero repo/directory/task special cases. */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  type WorkflowCheck,
  type WorkflowStep,
  workflowBoundary,
  workflowCovers,
} from "./contracts/workflow.ts";

/** Observed heavy-check duration floor before paying for an upfront Stage 4
 * LLM pre-review ahead of deterministic heavy checks (3 minutes). Repos whose
 * full gate finishes in tens of seconds get deterministic type/lint/build/test
 * answers directly without paying an extra review round first. */
export const HEAVY_PRE_REVIEW_MS = 180_000;

const MAX_TIMING_ENTRIES = 64;

export interface CheckTimingEntry {
  lastMs: number;
  maxMs: number;
  runs: number;
  at: number;
}

export interface CheckTimingStore {
  version: 1;
  checks: Record<string, CheckTimingEntry>;
}

export function checkTimingKey(command: string): string {
  return createHash("sha256")
    .update(command.trim().replace(/\s+/gu, " "))
    .digest("hex")
    .slice(0, 24);
}

export function decodeCheckTimings(raw: unknown): CheckTimingStore {
  const empty: CheckTimingStore = { version: 1, checks: {} };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const o = raw as { version?: unknown; checks?: unknown };
  if (
    o.version !== 1 ||
    !o.checks ||
    typeof o.checks !== "object" ||
    Array.isArray(o.checks)
  )
    return empty;
  const checks: Record<string, CheckTimingEntry> = {};
  for (const [key, value] of Object.entries(o.checks)) {
    if (!/^[a-f0-9]{24}$/u.test(key)) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (
      typeof entry.lastMs === "number" &&
      Number.isFinite(entry.lastMs) &&
      entry.lastMs >= 0 &&
      typeof entry.maxMs === "number" &&
      Number.isFinite(entry.maxMs) &&
      entry.maxMs >= 0 &&
      typeof entry.runs === "number" &&
      Number.isSafeInteger(entry.runs) &&
      entry.runs >= 1 &&
      typeof entry.at === "number" &&
      Number.isFinite(entry.at)
    ) {
      checks[key] = {
        lastMs: Math.round(entry.lastMs),
        maxMs: Math.round(entry.maxMs),
        runs: entry.runs,
        at: entry.at,
      };
    }
  }
  return { version: 1, checks };
}

export function recordCheckTiming(
  store: CheckTimingStore,
  command: string,
  durationMs: number,
  now = Date.now(),
): CheckTimingStore {
  if (!Number.isFinite(durationMs) || durationMs < 0) return store;
  const ms = Math.round(durationMs);
  const key = checkTimingKey(command);
  const prev = store.checks[key];
  const next: Record<string, CheckTimingEntry> = {
    ...store.checks,
    [key]: {
      lastMs: ms,
      maxMs: prev ? Math.max(prev.maxMs, ms) : ms,
      runs: (prev?.runs ?? 0) + 1,
      at: now,
    },
  };
  const keys = Object.keys(next);
  if (keys.length > MAX_TIMING_ENTRIES) {
    keys
      .sort((a, b) => next[a].at - next[b].at)
      .slice(0, keys.length - MAX_TIMING_ENTRIES)
      .forEach((oldest) => {
        delete next[oldest];
      });
  }
  return { version: 1, checks: next };
}

/** Observed heavy-check wall-clock duration in ms (sum across declared heavy
 * checks that have observed timing), or null when no timing evidence exists. */
export function observedHeavyDurationMs(
  checks: readonly WorkflowCheck[],
  timings?: CheckTimingStore,
  inRunMs?: ReadonlyMap<string, number>,
): number | null {
  const heavy = checks.filter((c) => c.tier === "heavy");
  if (!heavy.length) return null;
  let total = 0;
  let observed = 0;
  for (const check of heavy) {
    const key = checkTimingKey(check.command);
    const ms = inRunMs?.get(key) ?? timings?.checks[key]?.lastMs;
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
      total += ms;
      observed++;
    }
  }
  return observed > 0 ? total : null;
}

/** Stage 4 upfront LLM pre-review runs ONLY when both fast and heavy checks
 * exist AND observed timing evidence proves the heavy tier actually exceeds
 * `HEAVY_PRE_REVIEW_MS`. Otherwise deterministic fast + heavy checks run first
 * so type, lint, build and unit errors surface cheaply before independent review. */
export function shouldRunStage4PreReview(
  checks: readonly WorkflowCheck[],
  timings?: CheckTimingStore,
  inRunMs?: ReadonlyMap<string, number>,
): { run: boolean; reason: string; observedHeavyMs: number | null } {
  const hasFast = checks.some((c) => (c.tier ?? "fast") === "fast");
  const hasHeavy = checks.some((c) => c.tier === "heavy");
  if (!hasFast || !hasHeavy)
    return {
      run: false,
      reason: "single-tier checks",
      observedHeavyMs: null,
    };
  const observedHeavyMs = observedHeavyDurationMs(checks, timings, inRunMs);
  if (observedHeavyMs !== null && observedHeavyMs >= HEAVY_PRE_REVIEW_MS)
    return {
      run: true,
      reason: `observed heavy tier ${Math.round(observedHeavyMs / 1000)}s >= ${HEAVY_PRE_REVIEW_MS / 1000}s threshold`,
      observedHeavyMs,
    };
  return {
    run: false,
    reason:
      observedHeavyMs === null
        ? "no slow heavy-tier timing evidence; run deterministic checks before review"
        : `observed heavy tier ${Math.round(observedHeavyMs / 1000)}s < ${HEAVY_PRE_REVIEW_MS / 1000}s threshold; run deterministic checks before review`,
    observedHeavyMs,
  };
}

// Strip ANSI escape sequences before parsing check diagnostics.
const ANSI_ESCAPE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`,
  "gu",
);

/** Diagnostic patterns emitted by TypeScript, Biome, rumdl, Vitest, Vite, and Node. */
const DIAGNOSTIC_PATH_PATTERNS: readonly RegExp[] = [
  // TypeScript: path/to/file.ts(12,34): error TS1234
  /^([^\s:(]+?\.[cm]?[jt]sx?)\(\d+,\d+\):\s*error\s+TS\d+/gmu,
  // TypeScript / esbuild / Biome / rumdl / Vite: path/to/file.ext:line:col
  /(?:^|[\s(❯×])((?:file:\/\/)?[^\s:()"']+?\.(?:[cm]?[jt]sx?|json|md|css|html|ya?ml)):\d+(?::\d+)?(?=\s|$|\)|:|-)/gmu,
  // Biome header format line: path/to/file.ts format ━
  /^([^\s:]+?\.(?:[cm]?[jt]sx?|json|css))\s+(?:format|lint|parse)\b/gmu,
  // Vitest failure line: FAIL  test/foo.test.ts  [ ... ]
  /^\s*(?:FAIL|❯)\s+([^\s:]+?\.(?:[cm]?[jt]sx?|mjs|cjs))(?:\s|>|$)/gmu,
];

function normalizeDiagnosticPath(raw: string, cwd: string): string | null {
  let value = raw
    .trim()
    .replace(/^file:\/\//iu, "")
    .replace(/\\/gu, "/");
  const normalizedCwd = cwd.replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (normalizedCwd && value.startsWith(`${normalizedCwd}/`))
    value = value.slice(normalizedCwd.length + 1);
  if (value.startsWith("./")) value = value.slice(2);
  if (!value || value.startsWith("/") || /^[a-z]+:\/\//iu.test(value))
    return null;
  const normalized = posix.normalize(value);
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("..") ||
    normalized.split("/").includes("node_modules") ||
    !workflowBoundary(normalized)
  )
    return null;
  return normalized;
}

/** Extract concrete checkout-relative failing file paths from settled check output. */
export function extractLocalizedFailurePaths(
  output: string,
  cwd: string,
): string[] {
  const clean = output.replace(ANSI_ESCAPE, "");
  const found = new Set<string>();
  for (const pattern of DIAGNOSTIC_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of clean.matchAll(pattern)) {
      const candidate = normalizeDiagnosticPath(match[1] ?? "", cwd);
      if (candidate) found.add(candidate);
    }
  }
  return [...found].sort();
}

export interface FailedCheckDiagnostic {
  name: string;
  status: WorkflowStep["status"];
  exitCode: number | null;
  output: string;
}

export interface CheckFailureTriage {
  route: "direct-repair" | "diagnose";
  reason:
    | "localized-in-scope"
    | "fast-default"
    | "out-of-scope-implicated"
    | "heavy-unlocalized"
    | "unsettled-or-timeout";
  inScope: string[];
  outOfScope: string[];
}

/** Triage settled check failures by cause and write-scope locality instead of
 * forcing cold diagnosis purely because a check has `tier: "heavy"`.
 * - Unsettled/timeout/zero-exit failures always escalate to diagnosis.
 * - Any implicated file outside `candidateScope` escalates to diagnosis so
 *   scope can be safely revised under `replan`.
 * - Localized type/lint/build/test errors strictly inside `candidateScope`
 *   route straight to direct repair (even when reported by a `heavy` gate). */
export function triageCheckFailure(input: {
  verdict: "fast-failed" | "heavy-failed";
  failedChecks: readonly FailedCheckDiagnostic[];
  candidateScope: readonly string[];
  cwd: string;
}): CheckFailureTriage {
  if (
    !input.failedChecks.length ||
    input.failedChecks.some(
      (check) =>
        check.status !== "failed" ||
        check.exitCode === null ||
        check.exitCode === 0,
    )
  ) {
    return {
      route: "diagnose",
      reason: "unsettled-or-timeout",
      inScope: [],
      outOfScope: [],
    };
  }
  const localized = new Set<string>();
  for (const check of input.failedChecks) {
    for (const path of extractLocalizedFailurePaths(check.output, input.cwd))
      localized.add(path);
  }
  const paths = [...localized].sort();
  const inScope = paths.filter((p) => workflowCovers(input.candidateScope, p));
  const outOfScope = paths.filter(
    (p) => !workflowCovers(input.candidateScope, p),
  );
  if (outOfScope.length) {
    return {
      route: "diagnose",
      reason: "out-of-scope-implicated",
      inScope,
      outOfScope,
    };
  }
  if (inScope.length) {
    return {
      route: "direct-repair",
      reason: "localized-in-scope",
      inScope,
      outOfScope: [],
    };
  }
  if (input.verdict === "fast-failed") {
    return {
      route: "direct-repair",
      reason: "fast-default",
      inScope: [],
      outOfScope: [],
    };
  }
  return {
    route: "diagnose",
    reason: "heavy-unlocalized",
    inScope: [],
    outOfScope: [],
  };
}
