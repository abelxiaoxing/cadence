/** Cause-based failure triage. */
import { posix } from "node:path";
import {
  type WorkflowStep,
  workflowBoundary,
  workflowCovers,
} from "./contracts/workflow.ts";
import { blockingDiagnostics } from "./workflow-diagnostics.ts";

/** Diagnostic patterns emitted by TypeScript, Biome, rumdl, Vitest, Vite, and Node. */
const DIAGNOSTIC_PATH_PATTERNS: readonly RegExp[] = [
  // TypeScript: path/to/file.ts(12,34): error TS1234
  /^([^\s:(]+?\.[cm]?[jt]sx?)\(\d+,\d+\):\s*error\s+TS\d+/gmu,
  // TypeScript / esbuild / Biome / rumdl / Vite: path/to/file.ext:line:col
  /(?:^|[\s(❯×])((?:file:\/\/)?[^\s:()"']+?\.(?:[cm]?[jt]sx?|json|md|css|html|ya?ml)):\d+(?::\d+)?(?=\s|$|\)|:|-)/gmu,
  // ESLint stylish: file heading followed by a selected line:column row.
  /^([^\s:]+?\.[cm]?[jt]sx?)[ \t]*\n(?=[ \t]+\d+:\d+\s+(?:error|warning)\s)/gmu,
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
  command?: string,
): string[] {
  const clean = blockingDiagnostics(output, command);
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
  command?: string;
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
    for (const path of extractLocalizedFailurePaths(
      check.output,
      input.cwd,
      check.command,
    ))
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
