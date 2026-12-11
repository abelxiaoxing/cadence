import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type { WorkflowProposal, WorkflowStep } from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import type { RequiredProbe } from "../workflow-acceptance.ts";
import {
  AcceptanceInputError,
  assertInputs,
  caseOutcome,
  freezeInputs,
  runnerInputs,
} from "../workflow-acceptance.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { gitHead, sourceIdentityAsync } from "../workflow-git.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import { type Live, type StepProcess, WorkflowFailure } from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

/** Adapt the built-in node:test event stream to the same named-case evidence.
 * The reporter is owner code passed directly to Node on argv. */
const nodeReporter = `export default async function* (events) {
  const suites = new Map();
  const names = [];
  for await (const { type, data } of events) {
    if (type === "test:start") names[data.nesting] = data.name;
    if (type !== "test:pass" && type !== "test:fail") continue;

    let suite = suites.get(data.file);
    if (!suite) {
      suite = { name: data.file, assertionResults: [] };
      suites.set(data.file, suite);
    }
    const error = data.details.error;
    if (data.details.type === "suite") {
      if (type === "test:fail" && error?.failureType !== "subtestsFailed")
        suite.message = error?.message || "Suite failed";
      continue;
    }
    const assertion = error?.failureType === "testCodeFailure" && error.cause?.code === "ERR_ASSERTION";
    suite.assertionResults.push({
      fullName: [...names.slice(0, data.nesting), data.name].join(" "),
      status: data.skip || data.todo ? "skipped" : type === "test:pass" ? "passed" : "failed",
      failureMessages: assertion ? ["AssertionError: " + error.cause.message] : [],
    });
  }
  yield JSON.stringify({ testResults: [...suites.values()] });
}`;

export function requiredCaseArguments(probe: RequiredProbe, report: string) {
  if (!probe.file || !probe.name) return;
  const match = "^" + probe.name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") + "$";
  if (probe.runner === "node")
    return [
      "--test",
      "--test-reporter=data:text/javascript;base64," +
        Buffer.from(nodeReporter).toString("base64"),
      "--test-reporter-destination=" + report,
      "--test-name-pattern=" + match,
      probe.file,
    ];
  return [
    "node_modules/vitest/vitest.mjs",
    "run",
    ...(probe.config ? ["--config", probe.config] : []),
    "--reporter=json",
    "--outputFile",
    report,
    "--testNamePattern",
    match,
    probe.file,
  ];
}

/** A fresh destination for each native check prevents reuse of a prior report. */
function reportAt(path: string): unknown {
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
      throw new ContractError("unavailable");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function obligation(owner: Live, probe: RequiredProbe) {
  return hash(
    canonicalJson([owner.run.id, owner.routing.acceptance!.digest, probe]),
  );
}

/** Keep command receipts and exact named cases attributable across C0 reuse,
 * concurrent groups and route revisions. The fixed baseline sets the count. */
export function assertAcceptanceSteps(
  live: Live,
  owner: Live,
  candidate: string,
  checks: WorkflowStep[],
  gateCount: number,
  task?: string,
) {
  const fixed = owner.routing.acceptance;
  const probes = task
    ? fixed?.probes.filter((probe) => probe.task === task)
    : fixed?.probes;
  if (
    !fixed ||
    !probes?.length ||
    checks.length !== probes.length + gateCount ||
    new Set(checks.map((step) => step.id)).size !== checks.length
  )
    throw new AcceptanceInputError(
      "Required acceptance receipts are missing or duplicated",
    );
  for (const [index, step] of checks.entries()) {
    const probe = probes[index];
    const receipt: StepProcess | undefined =
      live.verification.stepProcess?.get(step);
    if (
      step.kind !== "check" ||
      step.status !== "completed" ||
      step.exitCode !== 0 ||
      receipt?.purpose !== "acceptance" ||
      receipt.candidate !== candidate ||
      receipt.revision !== ((probe ? owner : live).run.revision ?? null) ||
      receipt.required !== (probe ? obligation(owner, probe) : undefined)
    )
      throw new AcceptanceInputError(
        "A required receipt does not match the verified member, revision or candidate",
      );
  }
  return {
    baseline: fixed.digest,
    caseCount: new Set(
      probes
        .filter((p) => p.file)
        .map((p) =>
          canonicalJson([
            p.runner ?? "vitest",
            p.config ?? null,
            p.file,
            p.name,
          ]),
        ),
    ).size,
  };
}

export function assertBaseline(
  store: WorkflowStore,
  owner: Live,
  cwd: string,
  p: WorkflowProposal,
) {
  const fixed = owner.routing.acceptance;
  if (!fixed) throw new ContractError("stale");
  assertInputs(cwd, fixed.inputs);
  const { wiring, ...entries } = runnerInputs(
    cwd,
    store.cwdRelative(owner),
    p.plan.checks.map((check) => check.command),
    fixed.probes,
  );
  const { wiring: initial, ...original } = fixed.runner;
  if (canonicalJson(entries) !== canonicalJson(original))
    throw new AcceptanceInputError(
      "Acceptance runner configuration or repository gate changed",
    );
  return Object.entries(wiring)
    .filter(([script, after]) => initial[script] !== after)
    .map(([script, after]) => ({
      script,
      before: initial[script],
      after,
      entry: entries.scripts[script],
    }));
}

export async function prepareAcceptance(
  store: WorkflowStore,
  verifier: WorkflowVerifier,
  live: Live,
  cwd: string,
  p: WorkflowProposal,
) {
  const probes = live.routing.planned?.required;
  if (!probes?.length || live.routing.acceptance)
    throw new ContractError("stale");
  const files = [
    ...new Set(
      probes.flatMap((probe) => [
        ...(probe.file ? [probe.file] : []),
        ...probe.inputs.filter(
          (path) =>
            !path.startsWith(".cadence/") &&
            /(?:^|\/)(?:fixtures|__fixtures__)\//u.test(path) &&
            !existsSync(join(cwd, path)),
        ),
      ]),
    ),
  ];
  const attempted = new Set<string>();
  const baseline = async () => {
    const inputs = freezeInputs(
      cwd,
      probes.flatMap((probe) => [
        ...probe.inputs,
        ...(probe.file ? [probe.file] : []),
        ...(probe.config ? [probe.config] : []),
      ]),
    );
    const runner = runnerInputs(
      cwd,
      store.cwdRelative(live),
      p.plan.checks.map((check) => check.command),
      probes,
    );
    const digest = hash(
      canonicalJson({ agreement: p.digest, probes, inputs, runner }),
    );
    if (attempted.has(digest))
      throw new AcceptanceInputError(
        "No new test or runner evidence to re-execute the failed baseline",
      );
    attempted.add(digest);
    const draft = {
      version: 6,
      agreement: p.digest,
      probes,
      inputs,
      runner,
      digest,
    };
    store.write(
      store.path(live.run.id, "acceptance-drafts/" + digest + ".json"),
      draft,
    );
    live.routing.acceptance = { probes, inputs, runner, digest };
    try {
      const steps = await verifier.requiredChecks(live, cwd, p, "baseline");
      store.write(store.path(live.run.id, "acceptance-baseline.json"), {
        ...draft,
        steps: steps.map((step) => step.id),
      });
    } catch (error) {
      // The assignment can correct demonstrated test wiring before the first
      // implementation. Only a successfully observed draft becomes its baseline.
      delete live.routing.acceptance;
      throw error;
    }
  };
  if (files.length) {
    const author = async (remaining = "") => {
      await verifier.editAttempt(
        live,
        cwd,
        p,
        "acceptance-tests",
        "Before any product implementation, reuse or write the specified acceptance cases. Edit only these test files: " +
          JSON.stringify(files) +
          ". Exercise the integrated behavior through its real entry point, and each task independently. Retain all existing assertions. If red is specified, use its exact text as the assertion message for the expected failure. Stop after writing the tests and report completion; the owner runs them against the unchanged product. Reuse an existing suitable test without editing it. Required behavior: " +
          JSON.stringify(probes) +
          remaining,
        files,
        "implementation",
        { writeFiles: files },
      );
    };
    await verifier.runAssignment(
      live,
      cwd,
      p,
      "prepare fixed acceptance",
      {
        initial: () => author(),
        continueWork: (handoff) =>
          author("\nComplete the remaining test wiring: " + handoff.summary),
        scope: () => files,
        postCheck: baseline,
      },
      "implementation",
      true,
    );
  } else await baseline();
}

/** Runs in the worktree which owns this assignment or candidate. All final
 * candidates (including a group tip) run every member's required probes. */
export async function runRequired(
  store: WorkflowStore,
  runner: WorkflowRunner,
  live: Live,
  cwd: string,
  p: WorkflowProposal,
  selection: { task: string } | "baseline" | "final",
  candidate?: string,
  owner = live,
): Promise<WorkflowStep[]> {
  const fixed = owner.routing.acceptance;
  if (!fixed) throw new ContractError("stale");
  const probes = fixed.probes.filter(
    (probe) => typeof selection === "string" || probe.task === selection.task,
  );
  if (!probes.length)
    throw new Error("No fixed acceptance for this assignment");
  const scope = store.scope(owner, p);
  const source = await sourceIdentityAsync(cwd, scope, live.abort.signal);
  const head = live.delivery ? await gitHead(cwd) : null;
  if (candidate && head !== candidate) throw new ContractError("stale");
  const steps: WorkflowStep[] = [];
  for (const probe of probes) {
    const wiring = assertBaseline(store, owner, cwd, p);
    const temp = live.environment?.forWorkspace(cwd);
    if (!temp) throw new ContractError("unavailable");
    const report = "required-" + randomUUID() + ".json";
    const nodeArgs = requiredCaseArguments(probe, join(temp.TMPDIR, report));
    const command = nodeArgs
      ? {
          name: probe.name!,
          command:
            "node " + nodeArgs.map((arg) => JSON.stringify(arg)).join(" "),
        }
      : p.plan.checks.find((c) => c.name === probe.check && c.tier !== "heavy");
    if (!command) throw new ContractError("stale");
    const baseline = selection === "baseline";
    const { result, step } = await runner.check(
      live,
      cwd,
      { ...command, cwdRelative: probe.check ? store.cwdRelative(owner) : "" },
      probe.check ? "Command: " + probe.check : "Case: " + probe.name,
      {
        purpose: baseline ? "baseline" : "acceptance",
        required: obligation(owner, probe),
        candidate: candidate ?? source,
        revision: owner.run.revision ?? null,
      },
      nodeArgs,
    );
    if (
      !result.closed ||
      result.signal ||
      result.exitCode === null ||
      !["completed", "failed"].includes(result.outcome)
    ) {
      if (result.outcome === "canceled" || result.outcome === "timeout")
        runner.success(result, step);
      throw new WorkflowFailure(
        "unknown",
        "Required process did not produce a confirmed exit",
        step.id,
      );
    }
    if (
      canonicalJson(wiring) !==
      canonicalJson(assertBaseline(store, owner, cwd, p))
    )
      throw new ContractError("stale");
    if (
      (head && (await gitHead(cwd)) !== head) ||
      source !== (await sourceIdentityAsync(cwd, scope, live.abort.signal))
    )
      throw new ContractError("stale");
    let observed = "command passed";
    const expectedRed = selection === "baseline" && !!probe.red;
    if (probe.file && probe.name) {
      let outcome: ReturnType<typeof caseOutcome>;
      let actual: unknown;
      try {
        actual = reportAt(join(temp.TMPDIR, report));
      } catch {
        step.status = "failed";
        step.text =
          "Required runner supplied no readable case report. Its process evidence is retained.";
        store.save(live);
        throw new Error(step.text);
      }
      try {
        outcome = caseOutcome(actual, cwd, {
          file: probe.file,
          name: probe.name,
          red: probe.red,
        });
      } catch (error) {
        step.status = "failed";
        step.text = store.notice(
          "Required case did not supply the expected evidence.",
          String(error),
        );
        store.save(live);
        throw new AttemptFailure(
          "Required case lacks the agreed evidence: " +
            probe.expectation +
            " (" +
            String(error) +
            ")",
          [step.id],
        );
      }
      observed = outcome;
      if (outcome !== (expectedRed ? "red" : "passed")) {
        step.status = "failed";
        step.text = store.notice(
          "Unexpected required case outcome",
          probe.name,
          outcome,
        );
        store.save(live);
        throw new AttemptFailure(
          "Unexpected result for " + probe.name + ": " + outcome,
          [step.id],
        );
      }
    }
    if (
      baseline &&
      probe.check &&
      p.plan.acceptanceKind === "command" &&
      result.outcome === "failed" &&
      result.exitCode !== null &&
      result.exitCode !== 0
    ) {
      observed = "command failed (baseline)";
    } else if (
      expectedRed
        ? result.outcome !== "failed" || result.exitCode !== 1
        : result.outcome !== "completed" || result.exitCode !== 0
    )
      throw new AttemptFailure(
        "Required check did not produce its expected outcome: " +
          probe.expectation,
        [step.id],
      );
    store.write(
      store.path(live.run.id, "acceptance/" + hash(step.id) + ".json"),
      {
        agreement: p.digest,
        baseline: fixed.digest,
        source,
        candidate: candidate ?? null,
        member: owner.run.id,
        probe,
        observed,
        ...(wiring.length ? { wiring } : {}),
        step: step.id,
      },
    );
    step.text = store.notice(
      (baseline ? "Baseline: " : "") + observed,
      probe.expectation,
    );
    store.save(live);
    steps.push(step);
  }
  return steps;
}
