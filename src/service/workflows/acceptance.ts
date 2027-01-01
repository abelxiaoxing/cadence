/** Owner observations for candidate verification. No parser for test-framework output. */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "../../task-types.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import {
  type WorkflowProposal,
  type WorkflowStep,
  workflowBoundary,
  workflowCovers,
} from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import {
  AcceptanceInputError,
  assertInputs,
  executableTestPath,
  fixturePath,
  focusedOrSkipped,
  freezeInputs,
  type RecordedBaseline,
  runnerInputs,
  testArguments,
  testPath,
} from "../workflow-acceptance.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { gitRun, gitText } from "../workflow-git.ts";
import { prepareBatch } from "./batch.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  type ExecutableCheck,
  type Live,
  literal,
  settledExit,
  WorkflowFailure,
} from "./types.ts";

export function gateKey(check: ExecutableCheck) {
  const base: unknown[] = [
    "gate",
    check.cwdRelative ?? "",
    check.command,
    check.timeoutMs ?? null,
    check.tier ?? "fast",
  ];
  if (
    check.scope !== undefined ||
    check.exclusive !== undefined ||
    check.resourceLock !== undefined ||
    check.outputAssertions !== undefined
  ) {
    base.push({
      ...(check.scope !== undefined ? { scope: check.scope } : {}),
      ...(check.exclusive !== undefined ? { exclusive: check.exclusive } : {}),
      ...(check.resourceLock !== undefined
        ? { resourceLock: check.resourceLock }
        : {}),
      ...(check.outputAssertions !== undefined
        ? { outputAssertions: check.outputAssertions }
        : {}),
    });
  }
  return hash(canonicalJson(base));
}
export function receiptBinding(live: Live, fixed = live.routing.acceptance) {
  if (!fixed) throw new ContractError("stale");
  return hash(
    canonicalJson([live.run.id, live.run.epoch, fixed.digest, live.execution]),
  );
}
const obligation = (owner: Live, fixed: RecordedBaseline, file: string) =>
  hash(canonicalJson([owner.run.id, fixed.digest, file]));

/** A grouped check runs in the host's tree but with the member's own argv,
 * project subdirectory, frozen bytes and agreement. */
export function observeRunner(
  store: WorkflowStore,
  workspace: Live,
  owner: Live,
  cwd: string,
  p: WorkflowProposal,
) {
  return runnerInputs(
    cwd,
    store.cwdRelative(owner),
    p.plan,
    store.confirmedLinks(workspace, cwd),
  );
}
export function assertBaseline(
  store: WorkflowStore,
  owner: Live,
  cwd: string,
  p: WorkflowProposal,
  workspace = owner,
  fixed = owner.routing.acceptance,
) {
  if (!fixed) throw new ContractError("stale");
  assertInputs(cwd, fixed.frozenFiles);
  if (
    canonicalJson(observeRunner(store, workspace, owner, cwd, p)) !==
    canonicalJson(fixed.runner)
  )
    throw new AcceptanceInputError(
      "Acceptance runner configuration or repository gate changed",
    );
}

export function assertAcceptanceSteps(
  live: Live,
  owner: Live,
  candidate: string,
  steps: WorkflowStep[],
  gates: readonly ExecutableCheck[],
  testFiles: readonly string[] = owner.routing.acceptance?.tests ?? [],
  fixed = owner.routing.acceptance,
) {
  if (
    !fixed ||
    !steps.length ||
    new Set(steps.map((s) => s.id)).size !== steps.length
  )
    throw new AcceptanceInputError("Missing or duplicate acceptance receipts");
  const expected = new Map<string, number | null>();
  for (const file of testFiles)
    expected.set(obligation(owner, fixed, file), owner.run.revision ?? null);
  const testsOnly = new Set(expected.keys());
  for (const gate of gates)
    expected.set(gateKey(gate), live.run.revision ?? null);
  const binding = receiptBinding(
    live,
    live === owner ? fixed : live.routing.acceptance,
  );
  for (const step of steps) {
    const receipt = live.verification.stepProcess?.get(step);
    if (
      step.kind !== "check" ||
      step.status !== "completed" ||
      step.exitCode !== 0 ||
      receipt?.purpose !== "acceptance" ||
      receipt.candidate !== candidate ||
      receipt.binding !== binding ||
      (receipt.obligations
        ? receipt.required !== undefined ||
          !receipt.obligations.length ||
          receipt.obligations.length !== receipt.batchFiles?.length ||
          receipt.obligations.length !== receipt.witness?.length ||
          receipt.witness.some(
            (row) =>
              row.status !== "passed" ||
              !row.executed ||
              row.failed ||
              !receipt.batchFiles?.includes(row.file),
          ) ||
          receipt.obligations.some(
            (key) =>
              !testsOnly.has(key) ||
              expected.get(key) !== receipt.revision ||
              !expected.delete(key),
          )
        : !receipt.required ||
          receipt.batchFiles !== undefined ||
          expected.get(receipt.required) !== receipt.revision ||
          !expected.delete(receipt.required))
    )
      throw new AcceptanceInputError(
        "Receipt differs from the verified command, member, revision or candidate",
      );
  }
  if (expected.size)
    throw new AcceptanceInputError("Missing test or repository gate");
  return { baseline: fixed.digest, testFileCount: fixed.tests.length };
}

/** Validate optional Engineer-declared executable
 * test paths against actual files (excluding helpers/fixtures so per-file test
 * commands do not fail with exit 126), and check every changed non-fixture test
 * file stays non-empty without newly added focus/skip markers. */
export async function prepareCandidate(
  cwd: string,
  declared: readonly string[] | undefined,
  changed: readonly string[],
  git: boolean,
  protectedPaths: readonly string[],
  prior: readonly string[] = [],
): Promise<{ tests: string[]; frozenFiles: Record<string, string> }> {
  const existing = (path: string) =>
    !!lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile();
  const reported = new Set(declared);
  if (reported.size !== (declared?.length ?? 0))
    throw new AcceptanceInputError("List each changed test file once");
  for (const path of reported) {
    if (
      !workflowBoundary(path) ||
      !executableTestPath(path) ||
      (!changed.includes(path) && !prior.includes(path)) ||
      !existing(path) ||
      workflowCovers(protectedPaths, path)
    )
      throw new AcceptanceInputError(
        `Expected a changed executable test file (exclude helpers, fixtures, deleted, or protected paths): ${path}`,
      );
  }
  // The owner carries obligations, not write permissions. A later task may
  // lock an earlier task's test; it must still be pinned and run unchanged.
  for (const path of prior) if (existing(path)) reported.add(path);
  if (reported.size < prior.length) {
    const missing = prior.filter((path) => !reported.has(path));
    throw new AcceptanceInputError(
      `Previously declared test(s) were removed without replacement (${missing.join(", ")}). Restore them or declare a new executable test file in tests for each missing path.`,
    );
  }
  const tests = [...reported];
  const guarded = [
    ...new Set([
      ...tests,
      ...changed.filter(
        (path) =>
          workflowBoundary(path) &&
          testPath(path) &&
          !fixturePath(path) &&
          !workflowCovers(protectedPaths, path) &&
          existing(path),
      ),
    ]),
  ];
  for (const path of guarded) {
    const content = readFileSync(join(cwd, path), "utf8");
    if (!content.trim())
      throw new AcceptanceInputError(`Test file cannot be empty: ${path}`);
    let added: string[];
    if (
      git &&
      (
        await gitRun(cwd, [
          "ls-tree",
          "--name-only",
          "HEAD",
          "--",
          literal(path),
        ])
      ).stdout.trim()
    ) {
      const diff = await gitText(cwd, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-U0",
        "HEAD",
        "--",
        literal(path),
      ]);
      added = diff
        .split("\n")
        .filter((line) => line.startsWith("+") && !line.startsWith("+++ "));
    } else added = content.split("\n");
    if (added.some(focusedOrSkipped))
      throw new AcceptanceInputError(
        `Remove focus/skip markers from test file: ${path}`,
      );
  }
  return {
    tests,
    frozenFiles: tests.length ? freezeInputs(cwd, tests) : {},
  };
}

/** A missing runner is not a repairable product failure. */
function requireTestCommand(
  store: WorkflowStore,
  runner: WorkflowRunner,
  name: string,
  step: WorkflowStep,
  result: RunResult,
) {
  if (!settledExit(result) || result.signal || result.exitCode === null) {
    runner.success(result, step);
    throw new WorkflowFailure(
      "unknown",
      "Test command did not close normally",
      step.id,
    );
  }
  if ([126, 127, 9009].includes(result.exitCode)) {
    const detail = diagnosticText(
      result.output || result.text,
      1024,
      store.secrets(),
    );
    throw new WorkflowFailure(
      "failed",
      `Test command unavailable: ${name} (exit ${result.exitCode})${detail ? `\n${detail}` : ""}`,
      step.id,
    );
  }
}

export async function runDeclaredTests(
  store: WorkflowStore,
  runner: WorkflowRunner,
  live: Live,
  owner: Live,
  cwd: string,
  p: WorkflowProposal,
  candidate: string,
  fixed = owner.routing.acceptance,
) {
  if (!fixed) throw new ContractError("stale");
  const steps: WorkflowStep[] = [];
  const project = store.cwdRelative(owner);
  if (p.plan.testFiles && fixed.tests.length) {
    const batch = prepareBatch(
      p.plan.testFiles,
      fixed.tests,
      project,
      live.environment?.forWorkspace(cwd).TMPDIR,
      fixed.tests.map((file) => obligation(owner, fixed, file)),
    );
    const name = "Batch tests";
    const { step, result } = await runner.check(
      live,
      cwd,
      { name, command: JSON.stringify(batch.argv), cwdRelative: project },
      "Test: " + name,
      {
        purpose: "acceptance",
        binding: receiptBinding(
          live,
          live === owner ? fixed : live.routing.acceptance,
        ),
        candidate,
        revision: owner.run.revision ?? null,
      },
      batch.argv,
      batch,
    );
    requireTestCommand(store, runner, name, step, result);
    if (result.outcome !== "completed" || result.exitCode !== 0)
      throw new AttemptFailure("Batch tests failed", [step.id]);
    assertBaseline(store, owner, cwd, p, live, fixed);
    return [step];
  }
  if (!p.plan.testFile) return steps;
  for (const file of fixed.tests) {
    const argv = testArguments(p.plan.testFile, file, project);
    const { result, step } = await runner.check(
      live,
      cwd,
      { name: file, command: JSON.stringify(argv), cwdRelative: project },
      "Test: " + file,
      {
        purpose: "acceptance",
        binding: receiptBinding(
          live,
          live === owner ? fixed : live.routing.acceptance,
        ),
        candidate,
        revision: owner.run.revision ?? null,
        required: obligation(owner, fixed, file),
      },
      argv,
    );
    requireTestCommand(store, runner, file, step, result);
    if (result.outcome !== "completed" || result.exitCode !== 0)
      throw new AttemptFailure(`Test failed: ${file}`, [step.id]);
    steps.push(step);
    assertBaseline(store, owner, cwd, p, live, fixed);
  }
  return steps;
}
