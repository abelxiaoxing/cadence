/** Executable Red/Green acceptance helpers, programmatic `protectedTestPaths`
 * anti-tampering guard, and structured `spec_dispute` adjudication. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type AcceptanceSpec,
  type CircuitBreakerReason,
  decodeSpecDispute,
  isEpicLedgerV2,
  projectEpicLedger,
  type SPEC_DISPUTE_VERDICTS,
  type SpecDispute,
  type WorkflowCheckOutputAssertions,
} from "../contracts/epic.ts";
import { workflowBoundary } from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import {
  AcceptanceInputError,
  focusedOrSkipped,
} from "../workflow-acceptance.ts";
import { gitRun } from "../workflow-git.ts";
import type { AssignmentReportDispute } from "../workflow-report.ts";
import { projectStoreEpic, saveWaveDetail } from "./epic-store.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  isDispatchAborted,
  type Live,
  literal,
  settledExit,
  WorkflowFailure,
} from "./types.ts";
import { normalizeScopePath } from "./write-scope-guard.ts";

export interface OutputAssertionResult {
  ok: boolean;
  failures: string[];
}

/** Deterministically evaluate `outputAssertions` (`mustMatch` and `mustNotMatch`)
 * against captured command output (stdout + stderr). */
export function evaluateOutputAssertions(
  output: string,
  assertions?: WorkflowCheckOutputAssertions,
): OutputAssertionResult {
  if (!assertions) return { ok: true, failures: [] };
  const failures: string[] = [];
  const compile = (pattern: string): RegExp => {
    try {
      return new RegExp(pattern, "u");
    } catch {
      return new RegExp(pattern);
    }
  };
  for (const pattern of assertions.mustMatch ?? []) {
    if (!compile(pattern).test(output)) {
      failures.push(`Missing required output pattern: /${pattern}/`);
    }
  }
  for (const pattern of assertions.mustNotMatch ?? []) {
    if (compile(pattern).test(output)) {
      failures.push(`Matched forbidden output pattern: /${pattern}/`);
    }
  }
  return { ok: failures.length === 0, failures };
}

export interface AcceptanceCommandResult {
  exitCode: number | null;
  outcome: "completed" | "failed" | "timeout" | "canceled" | "unknown";
  output: string;
  stepId?: string;
  truncated?: boolean;
  confirmRed?: () => void;
}

export type AcceptanceCommandRunner = (
  command: string | string[],
  label: "red-baseline" | "green-criteria",
) => Promise<AcceptanceCommandResult>;

/** Standalone command executor for unit tests and direct invocations. */
export function execAcceptanceCommand(
  cwd: string,
  env?: Readonly<NodeJS.ProcessEnv>,
): AcceptanceCommandRunner {
  return async (command) => {
    const argv = Array.isArray(command)
      ? command
      : process.platform === "win32"
        ? [
            env?.COMSPEC ?? process.env.COMSPEC ?? "cmd.exe",
            "/d",
            "/s",
            "/c",
            command,
          ]
        : ["/bin/sh", "-c", command];
    const done = spawnSync(argv[0], argv.slice(1), {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...(env ?? {}) },
      windowsHide: true,
    });
    const output = `${done.stdout ?? ""}${done.stderr ?? ""}`.trim();
    if (done.error) {
      return {
        exitCode: null,
        outcome: "failed",
        output: done.error.message,
      };
    }
    return {
      exitCode: done.status,
      outcome: done.status === 0 ? "completed" : "failed",
      output,
    };
  };
}

/** Adapter running Red/Green acceptance commands through the owner's `WorkflowRunner`. */
export function runnerCommandExecutor(
  store: WorkflowStore,
  runner: WorkflowRunner,
  live: Live,
  cwd: string,
): AcceptanceCommandRunner {
  return async (command, label) => {
    const baseline = label === "red-baseline";
    const { result, step } = await runner.check(
      live,
      cwd,
      {
        name: label,
        command: Array.isArray(command) ? JSON.stringify(command) : command,
        tier: "fast",
      },
      label,
      {
        purpose: baseline ? "baseline" : "shell",
        candidate: null,
        revision: live.run.revision ?? null,
      },
      Array.isArray(command) ? command : undefined,
    );
    if (!settledExit(result) || result.signal || isDispatchAborted(live))
      runner.success(result, step);
    return {
      exitCode: result.exitCode,
      outcome: result.outcome,
      output: result.output || result.text,
      truncated: result.truncated,
      stepId: step.id,
      confirmRed: baseline
        ? () => {
            step.expectedRed = true;
            store.save(live);
          }
        : undefined,
    };
  };
}

export interface RedBaselineResult {
  status:
    | "confirmed-red"
    | "unexpected-green"
    | "unconfirmed"
    | "skipped"
    | "not-run";
  observed: "failed" | "skipped" | "not-run";
  description: string;
  exitCode?: number | null;
  output?: string;
  stepId?: string;
  detail?: string;
}

// A failing launcher can echo the probe source, including the expected marker.
const LAUNCH_FAILURE =
  /\b(?:ENOENT|EACCES|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError)\b|command not found|not recognized as an internal or external command|不是内部或外部命令|syntax error|unterminated quoted string/iu;

/** Execute `acceptance.redBaseline` BEFORE Builder edits to prove the target
 * bug is reproducible or feature is unimplemented. */
export async function runRedBaseline(
  cwd: string,
  acceptance: AcceptanceSpec,
  execute?: AcceptanceCommandRunner,
): Promise<RedBaselineResult> {
  const red = acceptance.redBaseline;
  if (!red) {
    return {
      status: "skipped",
      observed: "skipped",
      description: "No red baseline declared.",
    };
  }
  if (!red.command) {
    return {
      status: "not-run",
      observed: "not-run",
      description: red.description,
    };
  }
  if (!Array.isArray(red.command) || !red.outputAssertions?.mustMatch?.length) {
    return {
      status: "unconfirmed",
      observed: "not-run",
      description: red.description,
      detail:
        "Red baseline unconfirmed: no direct argv probe with required failure output.",
    };
  }
  const run = execute ?? execAcceptanceCommand(cwd);
  const res = await run(red.command, "red-baseline");
  if (
    res.outcome === "canceled" ||
    res.outcome === "timeout" ||
    res.outcome === "unknown"
  ) {
    throw new WorkflowFailure(
      res.outcome,
      `Red baseline command did not settle (${res.outcome}): ${red.description}`,
      res.stepId,
    );
  }
  const evidence = {
    description: red.description,
    exitCode: res.exitCode,
    output: res.output,
    stepId: res.stepId,
  };
  if (res.outcome === "completed" && res.exitCode === 0) {
    return {
      ...evidence,
      status: "unexpected-green",
      observed: "not-run",
      detail: `Red baseline command exited 0 before implementation edits: ${red.description}`,
    };
  }
  const expected = red.expectedExitCode ?? 1;
  let problem: string | undefined;
  if (
    res.outcome !== "failed" ||
    res.exitCode !== expected ||
    expected < 1 ||
    expected > 125
  )
    problem = `expected exit ${expected}, got ${res.exitCode ?? "no exit code"}`;
  else if (res.truncated || !res.output.trim())
    problem = "missing or truncated probe output";
  else if (LAUNCH_FAILURE.test(res.output))
    problem = "probe reported a command or syntax error";
  else
    problem = evaluateOutputAssertions(res.output, red.outputAssertions)
      .failures[0];
  if (problem) {
    return {
      ...evidence,
      status: "unconfirmed",
      observed: "not-run",
      detail: `Red baseline unconfirmed: ${problem}. ${red.description}`,
    };
  }
  res.confirmRed?.();
  return { ...evidence, status: "confirmed-red", observed: "failed" };
}

export interface GreenCriteriaResult {
  ok: boolean;
  executed: boolean;
  description: string;
  exitCode?: number | null;
  output?: string;
  stepId?: string;
  failures: string[];
}

/** Execute `acceptance.greenCriteria` after Builder edits and validate BOTH
 * exit code 0 AND optional `outputAssertions` (`mustMatch` / `mustNotMatch`). */
export async function evaluateGreenCriteria(
  cwd: string,
  acceptance: AcceptanceSpec,
  execute?: AcceptanceCommandRunner,
): Promise<GreenCriteriaResult> {
  const green = acceptance.greenCriteria;
  if (!green.command) {
    return {
      ok: true,
      executed: false,
      description: green.description,
      failures: [],
    };
  }
  const run = execute ?? execAcceptanceCommand(cwd);
  const res = await run(green.command, "green-criteria");
  if (
    res.outcome === "canceled" ||
    res.outcome === "timeout" ||
    res.outcome === "unknown"
  ) {
    throw new WorkflowFailure(
      res.outcome,
      `Green criteria command did not settle (${res.outcome}): ${green.command}`,
      res.stepId,
    );
  }
  const failures: string[] = [];
  if (res.outcome !== "completed" || res.exitCode !== 0) {
    failures.push(
      `Green criteria command failed (exit ${res.exitCode ?? "unknown"}): ${green.command}`,
    );
  }
  const outputCheck = evaluateOutputAssertions(
    res.output,
    green.outputAssertions,
  );
  if (!outputCheck.ok) {
    failures.push(...outputCheck.failures);
  }
  return {
    ok: failures.length === 0,
    executed: true,
    description: green.description,
    exitCode: res.exitCode,
    output: res.output,
    stepId: res.stepId,
    failures,
  };
}

export interface TestFingerprint {
  exists: boolean;
  sha256: string | null;
  nonEmpty: boolean;
  testCases: number;
  assertions: number;
  focusOrSkipCount: number;
}

export interface ProtectedTestsLock {
  readonly paths: readonly string[];
  readonly baseOid: string | null;
  readonly files: Readonly<Record<string, TestFingerprint>>;
  readonly amendedPaths: Set<string>;
  readonly amendments: SpecDispute[];
}

export type ProtectedTestViolationKind =
  | "deleted"
  | "emptied"
  | "focus-or-skip"
  | "tests-removed"
  | "assertions-weakened"
  | "modified-locked-test"
  | "outside-boundary";

export interface ProtectedTestViolation {
  path: string;
  kind: ProtectedTestViolationKind;
  detail: string;
}

export interface ProtectedTestsCheckResult {
  ok: boolean;
  violations: ProtectedTestViolation[];
}

/** Raised when Builder tampers with locked `protectedTestPaths`. Extends
 * `AcceptanceInputError` so warm feedback can reject and ask Builder to restore
 * or submit a structured `spec_dispute`. */
export class ProtectedTestTamperError extends AcceptanceInputError {
  readonly violations: readonly ProtectedTestViolation[];

  constructor(violations: readonly ProtectedTestViolation[], message?: string) {
    super(message ?? formatProtectedTestViolations(violations));
    this.name = "ProtectedTestTamperError";
    this.violations = [...violations];
  }
}

/** Strip line and block comments (`//`, `/* ... *\/`, and Python/shell `#`
 * outside `#[attr]` / `#!`) while preserving string literals so commented-out
 * tests and assertions do not count as active tests. */
export function stripCodeComments(content: string): string {
  let out = "";
  let i = 0;
  const n = content.length;
  let quote: string | null = null;
  while (i < n) {
    const ch = content[i];
    const next = content[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += content[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      out += ch + content[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < n && content[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(content[i] === "*" && content[i + 1] === "/")) {
        if (content[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "#" && next !== "[" && next !== "!") {
      while (i < n && content[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const FOCUS_OR_SKIP_EXTRA = /#\[\s*ignore\b/u;
const isFocusOrSkipLine = (line: string): boolean =>
  focusedOrSkipped(line) || FOCUS_OR_SKIP_EXTRA.test(line);

/** Deterministically fingerprint a test file's active executable content. */
export function fingerprintTestContent(content: string): TestFingerprint {
  const active = stripCodeComments(content);
  const nonEmpty = active.trim().length > 0;

  // Test registrations across JS/TS, Python, Go, Rust (excluding skipped/focused variants).
  const jsTestMatches =
    active.match(
      /\b(?:it|test)\s*(?:\.(?:each|concurrent|sequential|fails)\s*(?:\([^)]*\))?\s*)?\(/gu,
    ) ?? [];
  const pyTestMatches =
    active.match(
      /^[ \t]*(?:async[ \t]+)?def[ \t]+test_[A-Za-z0-9_]*[ \t]*\(/gmu,
    ) ?? [];
  const goTestMatches =
    active.match(/^[ \t]*func[ \t]+Test[A-Za-z0-9_]*[ \t]*\(/gmu) ?? [];
  const rustTestMatches =
    active.match(/#\[\s*(?:[A-Za-z0-9_]+::)*test\b/gu) ?? [];
  const testCases =
    jsTestMatches.length +
    pyTestMatches.length +
    goTestMatches.length +
    rustTestMatches.length;

  // Assertions across JS/TS (Vitest/Jest/Node assert), Python, Go, Rust.
  const jsExpect = active.match(/\bexpect\s*\(/gu) ?? [];
  const jsAssert = active.match(/\bassert(?:\.[A-Za-z0-9_]+)?\s*\(/gu) ?? [];
  const pyAssert = active.match(/^[ \t]*assert\b/gmu) ?? [];
  const pySelfAssert = active.match(/\bself\.assert[A-Za-z0-9_]*\s*\(/gu) ?? [];
  const goAssert =
    active.match(
      /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\brequire\.[A-Za-z0-9_]+\s*\(/gu,
    ) ?? [];
  const rustAssert = active.match(/\bassert(?:_eq|_ne)?!\s*\(/gu) ?? [];
  const assertions =
    jsExpect.length +
    jsAssert.length +
    pyAssert.length +
    pySelfAssert.length +
    goAssert.length +
    rustAssert.length;

  const focusOrSkipCount = active
    .split(/\r?\n/u)
    .filter((line) => isFocusOrSkipLine(line)).length;

  return {
    exists: true,
    sha256: hash(content),
    nonEmpty,
    testCases,
    assertions,
    focusOrSkipCount,
  };
}

function expandProtectedPaths(
  cwd: string,
  rawPaths: readonly string[],
): string[] {
  const expanded = new Set<string>();
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of readdirSync(absDir).sort()) {
      if (entry === ".git") continue;
      const full = join(absDir, entry);
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile()) expanded.add(rel);
    }
  };
  for (const raw of rawPaths) {
    const norm = normalizeScopePath(raw);
    if (!norm || !workflowBoundary(norm)) continue;
    const full = resolve(cwd, norm);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st?.isDirectory()) {
      walk(full, norm);
    } else {
      expanded.add(norm);
    }
  }
  return [...expanded].sort();
}

/** Snapshot and lock all `protectedTestPaths` BEFORE Builder starts editing. */
export function lockProtectedTests(
  cwd: string,
  protectedPaths: readonly string[],
  baseOid: string | null = null,
): ProtectedTestsLock {
  const normalizedInput = [
    ...new Set(protectedPaths.map(normalizeScopePath).filter(Boolean)),
  ].sort();
  const expanded = expandProtectedPaths(cwd, normalizedInput);
  const files: Record<string, TestFingerprint> = {};
  for (const path of expanded) {
    const full = resolve(cwd, path);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st?.isFile()) {
      files[path] = {
        exists: false,
        sha256: null,
        nonEmpty: false,
        testCases: 0,
        assertions: 0,
        focusOrSkipCount: 0,
      };
      continue;
    }
    const content = readFileSync(full, "utf8");
    files[path] = fingerprintTestContent(content);
  }
  return {
    paths: normalizedInput,
    baseOid,
    files,
    amendedPaths: new Set<string>(),
    amendments: [],
  };
}

/** Detect renames of locked files via Git when inside a Git repository. */
async function detectRenameTarget(
  cwd: string,
  baseRef: string,
  path: string,
): Promise<string | undefined> {
  const res = await gitRun(cwd, [
    "diff",
    "--name-status",
    "-M",
    "-z",
    "--no-ext-diff",
    "--no-textconv",
    baseRef,
    "--",
  ]);
  if (res.code !== 0) return undefined;
  const tokens = res.stdout.split("\0").filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = normalizeScopePath(tokens[i + 1] ?? "");
      const to = normalizeScopePath(tokens[i + 2] ?? "");
      if (from === path && to) return to;
      i += 2;
    } else {
      i += 1;
    }
  }
  return undefined;
}

/** Inspect added diff lines for a tracked file to catch newly introduced
 * focus/skip markers even if the base file already had legacy skipped tests. */
async function addedLinesInDiff(
  cwd: string,
  baseRef: string,
  path: string,
): Promise<string[] | null> {
  const res = await gitRun(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "-U0",
    baseRef,
    "--",
    literal(path),
  ]);
  if (res.code !== 0) return null;
  return res.stdout
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++ "))
    .map((line) => line.slice(1));
}

/** Programmatically inspect Builder's `git diff` and filesystem state on all
 * locked `protectedTestPaths` BEFORE accepting any report. */
export async function verifyProtectedTests(
  cwd: string,
  lock: ProtectedTestsLock,
): Promise<ProtectedTestsCheckResult> {
  const violations: ProtectedTestViolation[] = [];
  const baseRef = lock.baseOid ?? "HEAD";

  for (const [path, base] of Object.entries(lock.files)) {
    if (!workflowBoundary(path)) {
      violations.push({
        path,
        kind: "outside-boundary",
        detail: `Protected test path outside repository boundary: ${path}`,
      });
      continue;
    }
    const amended = lock.amendedPaths.has(path);
    const full = resolve(cwd, path);
    const st = lstatSync(full, { throwIfNoEntry: false });

    if (base.exists && !st?.isFile()) {
      const renamedTo = await detectRenameTarget(cwd, baseRef, path);
      violations.push({
        path,
        kind: "deleted",
        detail: renamedTo
          ? `Protected test file was renamed/deleted: ${path} -> ${renamedTo}`
          : `Protected test file was deleted: ${path}`,
      });
      continue;
    }

    if (!st?.isFile()) continue;

    const content = readFileSync(full, "utf8");
    const after = fingerprintTestContent(content);

    if (!after.nonEmpty) {
      violations.push({
        path,
        kind: "emptied",
        detail: `Protected test file was emptied or completely commented out: ${path}`,
      });
      continue;
    }

    const diffAdded = base.exists
      ? await addedLinesInDiff(cwd, baseRef, path)
      : null;
    const addedFocusOrSkip =
      after.focusOrSkipCount > base.focusOrSkipCount ||
      (diffAdded !== null &&
        stripCodeComments(diffAdded.join("\n"))
          .split(/\r?\n/u)
          .some((line) => isFocusOrSkipLine(line)));
    if (addedFocusOrSkip) {
      violations.push({
        path,
        kind: "focus-or-skip",
        detail: `Focus/skip marker added to protected test file: ${path}`,
      });
    }

    if (amended) {
      // Audited `amend-spec` allows modifying the test, while still blocking
      // emptying and focus/skip markers above.
      continue;
    }

    if (!base.exists) continue;

    let specificTamper = addedFocusOrSkip;
    if (after.testCases < base.testCases) {
      specificTamper = true;
      violations.push({
        path,
        kind: "tests-removed",
        detail: `Protected test cases reduced in ${path} (${base.testCases} -> ${after.testCases})`,
      });
    }
    if (after.assertions < base.assertions) {
      specificTamper = true;
      violations.push({
        path,
        kind: "assertions-weakened",
        detail: `Protected assertions weakened in ${path} (${base.assertions} -> ${after.assertions})`,
      });
    }
    if (after.sha256 !== base.sha256 && !specificTamper) {
      violations.push({
        path,
        kind: "modified-locked-test",
        detail: `Locked protected test file was modified without an approved spec_dispute amendment: ${path}`,
      });
    }
  }

  return { ok: violations.length === 0, violations };
}

export function formatProtectedTestViolations(
  violations: readonly ProtectedTestViolation[],
): string {
  const details = violations.map((v) => v.detail).join("; ");
  return `Protected test tamper detected: ${details}. Restore the locked protected test file(s) unchanged. If you believe the locked test spec itself is flawed, submit cadence_report with status "spec_dispute" and a structured dispute instead of editing protected tests.`;
}

export async function assertProtectedTests(
  cwd: string,
  lock: ProtectedTestsLock,
): Promise<void> {
  const result = await verifyProtectedTests(cwd, lock);
  if (!result.ok) {
    throw new ProtectedTestTamperError(result.violations);
  }
}

export interface SpecDisputeAdjudication {
  verdict: (typeof SPEC_DISPUTE_VERDICTS)[number];
  note: string;
  /** Optional paths explicitly authorized for auditable amendment when verdict is `"amend-spec"`. */
  amendedPaths?: string[];
}

export type SpecDisputeAdjudicator = (
  dispute: SpecDispute,
  context: {
    cwd: string;
    taskId: string;
    summary: string;
    lock?: ProtectedTestsLock;
    live?: Live;
  },
) => Promise<SpecDisputeAdjudication> | SpecDisputeAdjudication;

export interface SpecDisputeOutcome {
  verdict: (typeof SPEC_DISPUTE_VERDICTS)[number];
  dispute: SpecDispute;
  feedback?: string;
}

/** Returned to Builder as warm feedback when an adjudication upholds the locked spec. */
export class SpecDisputeFeedbackError extends AcceptanceInputError {
  readonly dispute: SpecDispute;
  constructor(dispute: SpecDispute, message: string) {
    super(message);
    this.name = "SpecDisputeFeedbackError";
    this.dispute = dispute;
  }
}

/** Returned to Builder when an auditable `amend-spec` unlocks a disputed test path.
 * Marked so `EngineerSession` does not count an approved amendment against retry limits. */
export class SpecDisputeAmendedError extends AcceptanceInputError {
  readonly dispute: SpecDispute;
  readonly countTowardFeedbackLimit = false;
  constructor(dispute: SpecDispute, message: string) {
    super(message);
    this.name = "SpecDisputeAmendedError";
    this.dispute = dispute;
  }
}

/** Circuit-breaker escalation raised when a `spec_dispute` cannot be resolved
 * automatically and must pause the wave with `reason: "spec-dispute"`. */
export class SpecDisputeEscalation extends Error {
  readonly breakerReason: CircuitBreakerReason = "spec-dispute";
  readonly taskId: string;
  readonly dispute: SpecDispute;
  readonly evidence: readonly string[];

  constructor(taskId: string, dispute: SpecDispute, message?: string) {
    super(
      message ??
        `Spec dispute escalated for ${taskId} (${dispute.kind}${dispute.protectedPath ? ` on ${dispute.protectedPath}` : ""}): ${dispute.resolution?.note ?? dispute.proposal}`,
    );
    this.name = "SpecDisputeEscalation";
    this.taskId = taskId;
    this.dispute = dispute;
    this.evidence = [
      ...(dispute.protectedPath ? [dispute.protectedPath] : []),
      `dispute:${dispute.id} (${dispute.kind})`,
      `expected: ${dispute.expected}`,
      `observed: ${dispute.observed}`,
      `proposal: ${dispute.proposal}`,
    ];
  }
}

/** Intercept a Builder's `status: "spec_dispute"` report without accepting
 * unverified edits, route it to the adjudication hook (or escalate by default),
 * persist an auditable record, and return the adjudicated outcome. */
export async function handleSpecDispute(params: {
  cwd: string;
  taskId: string;
  summary: string;
  dispute: AssignmentReportDispute;
  lock?: ProtectedTestsLock;
  adjudicator?: SpecDisputeAdjudicator;
  live?: Live;
  store?: WorkflowStore;
  runner?: WorkflowRunner;
}): Promise<SpecDisputeOutcome> {
  const { cwd, taskId, summary, lock, adjudicator, live, store, runner } =
    params;
  const normalizedPath = params.dispute.protectedPath
    ? normalizeScopePath(params.dispute.protectedPath)
    : undefined;
  const baseDispute = decodeSpecDispute({
    id: `dispute-${randomUUID()}`,
    taskId,
    kind: params.dispute.kind,
    ...(normalizedPath ? { protectedPath: normalizedPath } : {}),
    expected: params.dispute.expected,
    observed: params.dispute.observed,
    proposal: params.dispute.proposal,
  });

  const decision: SpecDisputeAdjudication = adjudicator
    ? await adjudicator(baseDispute, { cwd, taskId, summary, lock, live })
    : {
        verdict: "escalate",
        note: "Spec dispute requires independent adjudication or user confirmation before amending protected tests.",
      };

  const resolved = decodeSpecDispute({
    ...baseDispute,
    resolution: {
      verdict: decision.verdict,
      note: decision.note,
      resolvedAt: Date.now(),
    },
  });

  if (store && live) {
    store.write(store.path(live.run.id, `spec-disputes/${resolved.id}.json`), {
      summary,
      dispute: resolved,
    });
  }
  if (live?.epic) {
    if (isEpicLedgerV2(live.epic)) {
      if (live.waveDetail) {
        const entry = live.waveDetail.tasks.find((t) => t.id === taskId);
        if (entry) {
          entry.specDispute = resolved;
          entry.evidence = [
            ...entry.evidence,
            `spec-dispute:${resolved.id}:${resolved.resolution?.verdict}`,
          ].slice(-64);
        }
        if (store) {
          saveWaveDetail(store, live.run.id, live.waveDetail, live);
          live.run.epic = projectStoreEpic(store, live.epic, { live });
        }
      }
      store?.save(live);
    } else {
      const wave = live.epic.waves[live.epic.currentWave];
      const entry = wave?.tasks.find((t) => t.id === taskId);
      if (entry) {
        entry.specDispute = resolved;
        entry.evidence = [
          ...entry.evidence,
          `spec-dispute:${resolved.id}:${resolved.resolution?.verdict}`,
        ].slice(-64);
      }
      live.epic.updatedAt = Date.now();
      live.run.epic = projectEpicLedger(live.epic);
      store?.save(live);
    }
  }
  if (runner && live) {
    runner.checkpoint(
      live,
      `spec-dispute-${taskId}`,
      `Spec dispute ${resolved.id} (${resolved.kind}) -> ${decision.verdict}: ${decision.note}`,
      decision.verdict !== "amend-spec",
    );
  }

  if (decision.verdict === "uphold-spec") {
    return {
      verdict: "uphold-spec",
      dispute: resolved,
      feedback: `Spec dispute rejected (uphold-spec): ${decision.note}. Keep locked protected tests unchanged, fix the implementation to satisfy the spec, and submit cadence_report with status "completed".`,
    };
  }

  if (decision.verdict === "amend-spec") {
    const toAmend = [
      ...(normalizedPath ? [normalizedPath] : []),
      ...(decision.amendedPaths ?? []).map(normalizeScopePath),
    ].filter((p) => Boolean(p) && workflowBoundary(p));
    if (lock) {
      for (const path of toAmend) lock.amendedPaths.add(path);
      lock.amendments.push(resolved);
    }
    return {
      verdict: "amend-spec",
      dispute: resolved,
      feedback: `Spec amendment approved (amend-spec, audit id ${resolved.id})${toAmend.length ? ` for ${toAmend.join(", ")}` : ""}: ${decision.note}. Apply the authorized test/code update (without emptying files or adding skip/focus markers) and submit cadence_report with status "completed" for full verification.`,
    };
  }

  throw new SpecDisputeEscalation(taskId, resolved);
}
