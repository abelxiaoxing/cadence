/** Owner observations for test-first delivery. No parser for test-framework output. */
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
  recordBaseline,
  runnerInputs,
  testArguments,
  testPath,
} from "../workflow-acceptance.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import {
  assertWorkflowScope,
  gitRun,
  gitText,
  sourceIdentityAsync,
} from "../workflow-git.ts";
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
  return hash(
    canonicalJson([
      "gate",
      check.cwdRelative ?? "",
      check.command,
      check.timeoutMs ?? null,
      check.tier ?? "fast",
    ]),
  );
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

async function guardTest(cwd: string, path: string, git: boolean) {
  let added: string[];
  if (
    git &&
    (
      await gitRun(cwd, ["ls-tree", "--name-only", "HEAD", "--", literal(path)])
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
  } else added = readFileSync(join(cwd, path), "utf8").split("\n");
  if (!added.length || added.some(focusedOrSkipped))
    throw new AcceptanceInputError(
      `Add runnable test coverage without focus/skip markers: ${path}`,
    );
}

export async function freezeDraft(
  cwd: string,
  tests: string[],
  changed: string[],
  git: boolean,
  protectedPaths: string[],
) {
  if (!tests.length || new Set(tests).size !== tests.length)
    throw new AcceptanceInputError("List each changed test exactly once");
  const outside = changed.filter(
    (path) =>
      workflowCovers(protectedPaths, path) ||
      (!tests.includes(path) && !fixturePath(path)),
  );
  if (outside.length)
    throw new AcceptanceInputError(
      `Before baseline restore product paths: ${outside.join(", ")}`,
    );
  for (const path of tests) {
    if (
      !workflowBoundary(path) ||
      !testPath(path) ||
      !changed.includes(path) ||
      workflowCovers(protectedPaths, path)
    )
      throw new AcceptanceInputError(
        `Expected a changed test file, not a product or protected path: ${path}`,
      );
  }
  const frozenFiles = freezeInputs(cwd, changed);
  for (const file of tests) await guardTest(cwd, file, git);
  return frozenFiles;
}

/** Verify-green candidate check: validate optional Engineer-declared executable
 * test paths against actual files (excluding helpers/fixtures so per-file test
 * commands do not fail with exit 126), and check every changed non-fixture test
 * file stays non-empty without newly added focus/skip markers. */
export async function prepareVerifyGreenCandidate(
  cwd: string,
  declared: readonly string[] | undefined,
  changed: readonly string[],
  git: boolean,
  protectedPaths: readonly string[],
  allowRetained = false,
): Promise<{ tests: string[]; frozenFiles: Record<string, string> }> {
  const existing = (path: string) =>
    !!lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile();
  const tests = declared ? [...declared] : [];
  if (new Set(tests).size !== tests.length)
    throw new AcceptanceInputError("List each changed test file once");
  for (const path of tests) {
    if (
      !workflowBoundary(path) ||
      !executableTestPath(path) ||
      (!allowRetained && !changed.includes(path)) ||
      !existing(path) ||
      workflowCovers(protectedPaths, path)
    )
      throw new AcceptanceInputError(
        `Expected a changed executable test file (exclude helpers, fixtures, deleted, or protected paths): ${path}`,
      );
  }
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

/** A missing runner is neither a red baseline nor a repairable product failure. */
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

/** No user-supplied command, only a bound argv or the approved fast gates. */
export async function observeRed(
  store: WorkflowStore,
  runner: WorkflowRunner,
  live: Live,
  cwd: string,
  p: WorkflowProposal,
  id: string,
  draft: RecordedBaseline,
) {
  const project = store.cwdRelative(live);
  const template = p.plan.testFile;
  const batch = p.plan.testFiles
    ? prepareBatch(
        p.plan.testFiles,
        draft.tests,
        project,
        live.environment?.forWorkspace(cwd).TMPDIR,
      )
    : undefined;
  const commands = batch
    ? [
        {
          command: { name: "Batch tests", command: JSON.stringify(batch.argv) },
          argv: batch.argv,
        },
      ]
    : template
      ? draft.tests.map((file) => {
          const argv = testArguments(template, file, project);
          return {
            command: { name: file, command: JSON.stringify(argv) },
            argv,
          };
        })
      : p.plan.checks
          .filter((c) => c.tier !== "heavy")
          .map((command) => ({ command, argv: undefined }));
  if (!commands.length)
    throw new Error(
      "Behavior requires an approved testFile or testFiles command or a fast check",
    );
  const source = await sourceIdentityAsync(
    cwd,
    Object.keys(draft.frozenFiles),
    live.abort.signal,
  );
  const steps: WorkflowStep[] = [],
    red: string[] = [];
  for (const { command, argv } of commands) {
    const { step, result } = await runner.check(
      live,
      cwd,
      { ...command, cwdRelative: project },
      "Baseline: " + command.name,
      {
        purpose: "baseline",
        candidate: source,
        revision: live.run.revision ?? null,
      },
      argv,
      batch,
    );
    steps.push(step);
    requireTestCommand(store, runner, command.name, step, result);
    if (result.outcome === "failed" && result.exitCode !== 0) {
      red.push(
        diagnosticText(
          result.output || result.text || `exit ${result.exitCode}`,
          2048,
          store.secrets(),
        ),
      );
    } else if (argv || result.exitCode !== 0 || result.outcome !== "completed")
      throw new AttemptFailure(
        `Expected a failing baseline for ${command.name}, got exit ${result.exitCode}`,
        [step.id],
      );
    assertBaseline(store, live, cwd, p, live, draft);
    if (live.seed && steps.length < commands.length)
      await assertWorkflowScope(
        cwd,
        Object.keys(draft.frozenFiles),
        store.confirmedLinks(live, cwd),
      );
  }
  if (!red.length)
    throw new AttemptFailure(
      "The approved fast checks passed before implementation. Add a regression that fails.",
      steps.map((s) => s.id),
    );
  const fixed = recordBaseline(
    p.digest,
    draft.runner,
    draft.tests,
    draft.frozenFiles,
    diagnosticText(red.join("\n"), 4096, store.secrets()),
  );
  store.write(store.path(live.run.id, `baselines/${id}.json`), {
    ...fixed,
    source,
    steps: steps.map((s) => s.id),
  });
  return fixed;
}

export async function greenTests(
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
      throw new AttemptFailure("Frozen batch tests failed", [step.id]);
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
      throw new AttemptFailure(`Frozen test failed: ${file}`, [step.id]);
    steps.push(step);
    assertBaseline(store, owner, cwd, p, live, fixed);
  }
  return steps;
}
