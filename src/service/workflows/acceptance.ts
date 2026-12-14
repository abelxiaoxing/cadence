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
import {
  deliveryOutcomes,
  type WorkflowProposal,
  type WorkflowStep,
} from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import type { RequiredProbe } from "../workflow-acceptance.ts";
import {
  AcceptanceInputError,
  assertInputs,
  bindOutcomes,
  caseOutcome,
  conflictingInput,
  decodeRequired,
  freezeInputs,
  immutablePaths,
  runnerInputs,
} from "../workflow-acceptance.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { gitHead, sourceIdentityAsync } from "../workflow-git.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  type ExecutableCheck,
  type Live,
  type StepProcess,
  WorkflowFailure,
} from "./types.ts";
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

export function requiredCaseArguments(
  probe: RequiredProbe,
  report: string,
  batch = [probe],
) {
  if (!probe.file || !probe.name || probe.runner === "project") return;
  const names = [
    ...new Set(
      batch.map((p) => p.name!.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")),
    ),
  ];
  const match = `^(?:${names.join("|")})$`;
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

/** Only combine cases from the exact same test module and configuration. */
export function probeBatches(probes: RequiredProbe[], baseline = false) {
  const batches = new Map<string, RequiredProbe[]>();
  for (const p of probes) {
    const key = canonicalJson(
      p.check && !p.file
        ? ["command", p.check]
        : [
            p.runner ?? "vitest",
            p.check ?? p.config ?? null,
            p.file,
            baseline && !!p.red,
          ],
    );
    const batch = batches.get(key) ?? [];
    batch.push(p);
    batches.set(key, batch);
  }
  return [...batches.values()];
}
/** Gate receipts belong to the dispatching owner; a grouped probe additionally
 * names its originating member. Baselines already include the plan digest. */
export function receiptBinding(live: Live) {
  const fixed = live.routing.acceptance;
  if (!fixed || !live.execution) throw new ContractError("stale");
  return hash(
    canonicalJson([live.run.id, live.run.epoch, fixed.digest, live.execution]),
  );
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
  gates: readonly ExecutableCheck[],
  task?: string,
) {
  const fixed = owner.routing.acceptance;
  const probes = task
    ? fixed?.probes.filter((probe) => probe.task === task)
    : fixed?.probes;
  const batches = probeBatches(probes ?? []);
  if (
    !fixed ||
    !probes?.length ||
    checks.length !== batches.length + gates.length ||
    new Set(checks.map((step) => step.id)).size !== checks.length
  )
    throw new AcceptanceInputError(
      "Required acceptance receipts are missing or duplicated",
    );
  const binding = receiptBinding(live);
  // Match whole batches. A gate is always a singleton, so no runner's list
  // of case results can stand in for a second executable or a different file.
  const expected = new Map<string, number | null>();
  const batchKey = (keys: string[]) => {
    if (new Set(keys).size !== keys.length)
      throw new AcceptanceInputError("Duplicate required obligation");
    return canonicalJson(keys.sort());
  };
  for (const batch of batches)
    expected.set(
      batchKey(batch.map((probe) => obligation(owner, probe))),
      owner.run.revision ?? null,
    );
  for (const gate of gates)
    expected.set(batchKey([gateKey(gate)]), live.run.revision ?? null);
  if (expected.size !== batches.length + gates.length)
    throw new AcceptanceInputError("Duplicate required obligation");
  for (const step of checks) {
    const receipt: StepProcess | undefined =
      live.verification.stepProcess?.get(step);
    const key = receipt?.required
      ? batchKey([receipt.required, ...(receipt.additional ?? [])])
      : "";
    if (
      step.kind !== "check" ||
      step.status !== "completed" ||
      step.exitCode !== 0 ||
      receipt?.purpose !== "acceptance" ||
      receipt.candidate !== candidate ||
      receipt.binding !== binding ||
      expected.get(key) !== receipt.revision ||
      !expected.delete(key)
    )
      throw new AcceptanceInputError(
        "A required receipt does not match the verified member, revision or candidate",
      );
  }
  if (expected.size)
    throw new AcceptanceInputError("Missing required case or repository gate");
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

/** A combined tip uses each member's commands, but the host worktree's
 * own confirmed dependency links, not links from another assignment. */
function observeRunner(
  store: WorkflowStore,
  workspace: Live,
  owner: Live,
  cwd: string,
  p: WorkflowProposal,
  probes: RequiredProbe[],
) {
  return runnerInputs(
    cwd,
    store.cwdRelative(owner),
    p.plan.checks.map((check) => check.command),
    probes,
    store.confirmedLinks(workspace, cwd),
  );
}

export function assertBaseline(
  store: WorkflowStore,
  owner: Live,
  cwd: string,
  p: WorkflowProposal,
  workspace = owner,
) {
  const fixed = owner.routing.acceptance;
  if (!fixed) throw new ContractError("stale");
  assertInputs(cwd, fixed.inputs);
  const { wiring, ...entries } = observeRunner(
    store,
    workspace,
    owner,
    cwd,
    p,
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
  const planned = live.routing.planned;
  const probes = planned?.required;
  if (!planned || !probes?.length || live.routing.acceptance)
    throw new ContractError("stale");
  const files = [
    ...new Set(
      probes.flatMap((probe) => [
        ...(probe.file && !existsSync(join(cwd, probe.file))
          ? [probe.file]
          : []),
        ...probe.inputs.filter(
          (path) =>
            !path.startsWith(".cadence/") &&
            /(?:^|\/)(?:fixtures|__fixtures__)\//u.test(path) &&
            !existsSync(join(cwd, path)),
        ),
      ]),
    ),
  ];
  const paths = immutablePaths(probes);
  const original = freezeInputs(
    cwd,
    paths.filter((path) => !files.includes(path)),
  );
  const before = observeRunner(store, live, live, cwd, p, probes);
  const conflict = conflictingInput(
    [...paths, ...Object.keys(before.files)],
    live.routing.planned?.tasks?.flatMap((t) => t.writes) ?? [],
  );
  if (conflict)
    throw new AcceptanceInputError(
      `Implementation would change fixed input: ${conflict}`,
    );
  const tests = files.filter((file) =>
    probes.some((probe) => probe.file === file),
  );
  const pending = probes.filter((probe) => probe.file && !probe.name);
  const key = (probe: RequiredProbe) =>
    canonicalJson({
      ...probe,
      task: planned.tasks.length === 1 ? null : probe.task,
    });
  const requested = [
    ...new Map(pending.map((probe) => [key(probe), probe])).values(),
  ];
  const attempted = new Set<string>();
  const baseline = async () => {
    assertInputs(cwd, original);
    let bound = probes;
    if (pending.length) {
      const cases = live.routing.draftCases ?? [];
      try {
        if (cases.length !== requested.length)
          throw new Error(
            `Report ${requested.length} actual cases in the requested order.`,
          );
        const names = new Map(
          requested.map((probe, i) => [key(probe), cases[i]]),
        );
        const rows = probes.map((probe) =>
          probe.file && !probe.name
            ? { ...probe, ...names.get(key(probe)) }
            : probe,
        );
        bound = bindOutcomes(
          p.plan,
          decodeRequired(
            rows,
            planned.tasks.map((task) => task.id),
          ),
        );
      } catch (error) {
        throw new AttemptFailure(
          `cases: ${error instanceof Error ? error.message : "Invalid test names"}`,
          [],
          "draft-cases",
        );
      }
    }
    let preparation: string[] = [];
    const jsTests = tests.filter((file) =>
      probes.some((probe) => probe.file === file && probe.runner !== "project"),
    );
    if (jsTests.length && p.plan.testTools?.length) {
      preparation = await verifier.prepareDraft(
        live,
        cwd,
        jsTests,
        probes,
        p.plan.testTools,
      );
      assertInputs(cwd, original);
    }
    const inputs = freezeInputs(cwd, paths);
    const runner = observeRunner(store, live, live, cwd, p, probes);
    if (canonicalJson(before) !== canonicalJson(runner))
      throw new AcceptanceInputError(
        "Runner changed during acceptance preparation",
      );
    const digest = hash(
      canonicalJson({ agreement: p.digest, probes: bound, inputs, runner }),
    );
    if (attempted.has(digest))
      throw new AcceptanceInputError(
        "No new test or runner evidence to re-execute the failed baseline",
      );
    attempted.add(digest);
    const draft = {
      agreement: p.digest,
      probes: bound,
      inputs,
      runner,
      digest,
    };
    store.write(
      store.path(live.run.id, "acceptance-drafts/" + digest + ".json"),
      draft,
    );
    live.routing.acceptance = { probes: bound, inputs, runner, digest };
    try {
      const steps = await verifier.requiredChecks(live, cwd, p, "baseline");
      store.write(store.path(live.run.id, "acceptance-baseline.json"), {
        ...draft,
        ...(preparation.length ? { preparation } : {}),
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
          ". No shell or product edits. Exercise actual entry points. Reuse existing cases unchanged. The owner runs the checks. " +
          (requested.length
            ? `After writing, include cases in cadence_report: one {name,red} per following row in order. Use the full registered name and an expected assertion message substring (red) for behavior; omit red for preserve. ${JSON.stringify(requested)}\n`
            : "") +
          "Named obligations (honor each name and expected assertion exactly): " +
          JSON.stringify(probes.filter((probe) => probe.name)) +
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
  failedCommand?: (step: WorkflowStep) => never,
): Promise<WorkflowStep[]> {
  const fixed = owner.routing.acceptance;
  if (!fixed) throw new ContractError("stale");
  const probes = fixed.probes.filter(
    (probe) => typeof selection === "string" || probe.task === selection.task,
  );
  if (!probes.length)
    throw new Error("No fixed acceptance for this assignment");
  const commandOutcomes = new Set(
    deliveryOutcomes(p.plan)
      .filter((row) => row.kind === "command")
      .map((row) => row.id),
  );
  const scope = store.scope(owner, p);
  const source = await sourceIdentityAsync(cwd, scope, live.abort.signal);
  const head = live.delivery ? await gitHead(cwd) : null;
  if (candidate && head !== candidate) throw new ContractError("stale");
  const steps: WorkflowStep[] = [];
  for (const batch of probeBatches(probes, selection === "baseline")) {
    const [probe] = batch;
    const wiring = assertBaseline(store, owner, cwd, p, live);
    const temp = live.environment?.forWorkspace(cwd);
    if (!temp) throw new ContractError("unavailable");
    const report = "required-" + randomUUID() + ".json";
    const nodeArgs = requiredCaseArguments(
      probe,
      join(temp.TMPDIR, report),
      batch,
    );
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
        binding: receiptBinding(live),
        required: obligation(owner, probe),
        ...(batch.length > 1
          ? { additional: batch.slice(1).map((p) => obligation(owner, p)) }
          : {}),
        candidate: candidate ?? source,
        revision: owner.run.revision ?? null,
      },
      nodeArgs,
      probe.runner === "project" ? join(temp.TMPDIR, report) : undefined,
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
      canonicalJson(assertBaseline(store, owner, cwd, p, live))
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
      const selected = new Set(batch.map((p) => p.name!));
      for (const item of batch) {
        let outcome: ReturnType<typeof caseOutcome>;
        try {
          outcome = caseOutcome(
            actual,
            cwd,
            {
              file: item.file!,
              name: item.name!,
              red: item.red,
            },
            selected,
          );
        } catch (error) {
          step.status = "failed";
          step.text = store.notice(
            "Required case did not supply the expected evidence.",
            String(error),
          );
          store.save(live);
          throw new AttemptFailure(
            "Required case lacks the agreed evidence: " +
              item.expectation +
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
            item.name!,
            outcome,
          );
          store.save(live);
          throw new AttemptFailure(
            "Unexpected result for " + item.name + ": " + outcome,
            [step.id],
          );
        }
      }
    }
    if (
      baseline &&
      probe.check &&
      !probe.file &&
      batch.every((item) =>
        (item.outcomes ?? ["O1"]).every((id) => commandOutcomes.has(id)),
      ) &&
      result.outcome === "failed" &&
      result.exitCode !== null &&
      result.exitCode !== 0
    ) {
      observed = "command failed (baseline)";
    } else if (
      expectedRed
        ? result.outcome !== "failed" || result.exitCode !== 1
        : result.outcome !== "completed" || result.exitCode !== 0
    ) {
      if (probe.check && selection === "final") failedCommand?.(step);
      throw new AttemptFailure(
        "Required check did not produce its expected outcome: " +
          probe.expectation,
        [step.id],
      );
    }
    store.write(
      store.path(live.run.id, "acceptance/" + hash(step.id) + ".json"),
      {
        agreement: p.digest,
        baseline: fixed.digest,
        source,
        candidate: candidate ?? null,
        member: owner.run.id,
        probe,
        obligations: batch.map((item) => ({
          id: obligation(owner, item),
          probe: item,
          observed,
        })),
        observed,
        ...(wiring.length ? { wiring } : {}),
        step: step.id,
      },
    );
    if (expectedRed && observed === "red") step.expectedRed = true;
    step.text = store.notice(
      (baseline ? "Baseline: " : "") + observed,
      batch.map((item) => item.expectation).join("; "),
    );
    store.save(live);
    steps.push(step);
  }
  return steps;
}
