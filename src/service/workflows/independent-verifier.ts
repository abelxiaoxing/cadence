/** Independent fresh-context readonly Verifier: inspects Phase 2 integrated
 * diff, actual executed check/test command logs, and Goal Contract without ever
 * sharing Builder transcripts, parses structured `VerifierVerdict`, records a
 * `review` step, updates `live.epic`, and drives bounded repair loops. */
import { diagnosticText } from "../../verification-diagnostics.ts";
import {
  type CircuitBreakerReason,
  DEFAULT_EPIC_LIMITS,
  decodeVerifierVerdict as decodeEpicVerifierVerdict,
  type GoalContract,
  isEpicLedgerV2,
  projectEpicLedger,
  type VerifierVerdict,
} from "../contracts/epic.ts";
import {
  clipUtf8WithNotice,
  fitJsonStringWithNotice,
  type WorkflowProposal,
  type WorkflowStep,
  type WorkflowTask,
} from "../contracts/workflow.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { gitRun } from "../workflow-git.ts";
import { verifierVerdictReport } from "../workflow-report.ts";
import { declaredAssets } from "./asset-declarations.ts";
import {
  ensureWaveDetail,
  projectStoreEpic,
  saveWaveDetail,
} from "./epic-store.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  dispatchSignal,
  isDispatchAborted,
  type Live,
  materializeContractSpecFile,
  PROMPT_BYTES,
  WorkflowFailure,
} from "./types.ts";
import {
  checkVisualEvidence,
  unverifiedVisual,
  visualInstructions,
} from "./visual-evidence.ts";

/** Maximum bytes of raw `git diff` included directly in the verifier prompt;
 * the verifier also has readonly tools to inspect any file in full. */
const VERIFIER_DIFF_BYTES = 14336;
const VERIFIER_LOGS_BYTES = 8192;

/** Structured circuit-breaker escalation raised when the independent verifier
 * returns `escalate` or exhausts `limits.maxVerifierRepairs`. */
export class VerifierEscalation extends Error {
  readonly breakerReason: CircuitBreakerReason;
  readonly verdict: VerifierVerdict;
  readonly attempts: number;
  readonly waveIndex: number;
  readonly evidence: readonly string[];

  constructor(params: {
    breakerReason: CircuitBreakerReason;
    verdict: VerifierVerdict;
    attempts: number;
    waveIndex: number;
    message?: string;
  }) {
    const detail =
      params.message ??
      `Independent verifier ${params.verdict.verdict} after ${params.attempts} attempt(s) on wave ${params.waveIndex}: ${params.verdict.summary}`;
    super(detail);
    this.name = "VerifierEscalation";
    this.breakerReason = params.breakerReason;
    this.verdict = params.verdict;
    this.attempts = params.attempts;
    this.waveIndex = params.waveIndex;
    this.evidence = [
      `verdict:${params.verdict.verdict} (attempt ${params.attempts})`,
      ...params.verdict.findings.map(
        (f) =>
          `[${f.severity}]${f.path ? ` ${f.path}:` : ""} ${f.detail}${f.acceptanceRef ? ` (${f.acceptanceRef})` : ""}`,
      ),
    ];
  }
}

export interface IndependentVerifierContext {
  waveIndex: number;
  attempt: number;
  contract?: GoalContract;
  /** Active wave milestone IDs (windows 64-wave prompts to current wave only). */
  activeMilestoneIds?: readonly string[];
  totalWaves?: number;
  goal: string;
  tasks: readonly WorkflowTask[];
  diffStat: string;
  diffBody: string;
  checkLogs: string;
  checkedCommands: readonly string[];
  /** UTF-8 byte ceiling for the complete verifier prompt (defaults to PROMPT_BYTES). */
  maxBytes?: number;
  /** Optional readable file path holding the complete authoritative spec when truncated. */
  fullSpecPath?: string;
}

/** True when a run carries an Epic ledger or Goal Contract and is NOT inside
 * landing replay / branch-only fallback. */
export function shouldRunIndependentVerifier(
  live: Live,
  p: WorkflowProposal,
): boolean {
  if (live.landing.branchOnly || live.landing.merging || live.landing.turn)
    return false;
  if (live.run.stage === "Deliver") return false;
  return Boolean(live.epic || p.plan.contract);
}

/** Read the wave's full `git diff` and `--stat` between `baseCommit` and `headCommit`
 * (or working tree against `baseCommit` if `headCommit` is null). */
export async function collectWaveDiff(
  cwd: string,
  baseCommit: string | null,
  headCommit: string | null,
  secrets: readonly string[] = [],
): Promise<{ diffStat: string; diffBody: string }> {
  const args =
    baseCommit && headCommit
      ? [baseCommit, headCommit, "--"]
      : baseCommit
        ? [baseCommit, "--"]
        : ["HEAD", "--"];
  const [statRes, diffRes] = await Promise.all([
    gitRun(cwd, ["diff", "--stat", "--no-ext-diff", "--no-textconv", ...args]),
    gitRun(cwd, ["diff", "--no-ext-diff", "--no-textconv", ...args]),
  ]);
  const diffStat =
    statRes.code === 0 && statRes.stdout.trim()
      ? diagnosticText(statRes.stdout.trim(), 2048, secrets)
      : "(no git diff --stat available)";
  const diffBody =
    diffRes.code === 0 && diffRes.stdout.trim()
      ? diagnosticText(diffRes.stdout, VERIFIER_DIFF_BYTES, secrets)
      : "(no git diff output)";
  return { diffStat, diffBody };
}

/** Extract actual executed host check/test command logs ONLY — never Builder
 * implementation transcripts, chat history, or model prose. */
export function collectCheckLogs(
  store: WorkflowStore,
  runner: WorkflowRunner,
  live: Live,
  maxBytes = VERIFIER_LOGS_BYTES,
): { logs: string; checkedCommands: string[] } {
  const verifiedIds = new Set(live.run.verification?.steps ?? []);
  const checkSteps: WorkflowStep[] = live.run.steps.filter(
    (step) =>
      step.kind === "check" &&
      step.status !== "running" &&
      (verifiedIds.size === 0 || verifiedIds.has(step.id)),
  );
  if (!checkSteps.length) {
    return {
      logs: "(no host check/test logs recorded for this candidate)",
      checkedCommands: [],
    };
  }
  const checkedCommands = checkSteps.map((s) => s.id).slice(-32);
  try {
    const formatted = runner.evidence(live, checkSteps, false, maxBytes);
    if (formatted.trim()) {
      return { logs: formatted, checkedCommands };
    }
  } catch {
    /* Fall back to sanitized step previews when result files are stubbed in unit tests. */
  }
  const fallback = checkSteps
    .map(
      (s) =>
        `[${s.id}] status=${s.status} exit=${s.exitCode ?? "null"}: ${s.text || "(ok)"}`,
    )
    .join("\n");
  return {
    logs: diagnosticText(fallback, maxBytes, store.secrets()),
    checkedCommands,
  };
}

/** Assemble a clean-context verification prompt containing ONLY Goal Contract
 * summary, wave acceptance criteria, full wave `git diff`, and executed check
 * logs — strictly excluding Builder transcripts and prior worker history. */
export function buildVerifierPrompt(ctx: IndependentVerifierContext): string {
  const activeSet = ctx.activeMilestoneIds?.length
    ? new Set(ctx.activeMilestoneIds)
    : undefined;
  const scopedMilestones = ctx.contract
    ? activeSet
      ? ctx.contract.milestones.filter((m) => activeSet.has(m.id))
      : ctx.contract.milestones.slice(0, 8)
    : [];
  const waveMilestones = scopedMilestones.map((m) => ({
    id: m.id,
    title: m.title,
    acceptance: m.acceptance,
  }));
  const acceptanceCriteria = ctx.tasks.map((task) => ({
    id: task.id,
    title: task.title,
    stage: task.stage ?? 1,
    writeScope: task.writeScope ?? { allow: task.writes },
    ...(task.acceptance ? { acceptance: task.acceptance } : {}),
    ...(task.protectedTestPaths?.length
      ? { protectedTestPaths: task.protectedTestPaths }
      : {}),
  }));
  const maxBytes = ctx.maxBytes ?? PROMPT_BYTES;
  const assemble = (
    specValue: string | undefined,
    diffBody: string,
    checkLogs: string,
  ) =>
    [
      `Independent readonly verification for wave ${ctx.waveIndex}${ctx.totalWaves ? ` of ${ctx.totalWaves}` : ""} (attempt ${ctx.attempt}).`,
      "You are running in a brand-new clean readonly context. Do NOT assume any unverified claim; verify directly against the Goal Contract, wave git diff, executed host check/test logs, and files on disk via readonly tools.",
      "Submit your verdict by calling cadence_verdict alone with verdict (approved | changes_requested | escalate), summary, findings, and optional contractDrift/checkedCommands.",
      "Never approve when any blocker finding remains. Use escalate if the candidate violates the Goal Contract or hits an unresolvable contract/spec dispute.",
      "",
      "## Goal Contract",
      JSON.stringify(
        ctx.contract
          ? {
              goal: ctx.contract.goal,
              contractDigest: ctx.contract.contractDigest,
              delivery: ctx.contract.delivery,
              installs: ctx.contract.installs,
              totalMilestones: ctx.contract.milestones.length,
              activeMilestones: waveMilestones,
              nonGoals: ctx.contract.nonGoals,
              spec: specValue ?? "",
            }
          : { goal: ctx.goal },
      ),
      ...(acceptanceCriteria.length
        ? [
            "",
            "## Wave Acceptance Criteria & Write Scopes",
            JSON.stringify(acceptanceCriteria),
          ]
        : []),
      "",
      "## Wave Git Diffstat",
      ctx.diffStat,
      "",
      "## Wave Git Diff",
      diffBody,
      "",
      "## Executed Host Check & Test Logs",
      checkLogs,
    ].join("\n");

  const fullSpec = ctx.contract?.spec ?? "";
  const full = assemble(fullSpec, ctx.diffBody, ctx.checkLogs);
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;

  // Combined prompt exceeds maxBytes: prioritize the authoritative Goal
  // Contract spec while preserving guaranteed floors for check logs and diff.
  const skeletonBytes = Buffer.byteLength(assemble("", "", ""), "utf8");
  const avail = Math.max(0, maxBytes - skeletonBytes);
  const actualLogsBytes = Buffer.byteLength(ctx.checkLogs, "utf8");
  const actualDiffBytes = Buffer.byteLength(ctx.diffBody, "utf8");
  const logsFloor = Math.min(actualLogsBytes, 4096, Math.floor(avail * 0.2));
  const diffFloor = Math.min(actualDiffBytes, 4096, Math.floor(avail * 0.25));
  const specJsonBudget = Math.max(0, avail - logsFloor - diffFloor + 2);
  let specValue = fullSpec;
  if (ctx.contract && fullSpec) {
    const specBytes = Buffer.byteLength(fullSpec, "utf8");
    if (Buffer.byteLength(JSON.stringify(fullSpec), "utf8") > specJsonBudget) {
      if (specJsonBudget >= 128) {
        const notice = ctx.fullSpecPath
          ? `\n\n[Goal Contract spec truncated to fit verifier prompt budget (${specBytes} UTF-8 bytes total). Read the complete authoritative specification at: ${ctx.fullSpecPath}]`
          : `\n\n[Goal Contract spec truncated to fit verifier prompt budget (${specBytes} UTF-8 bytes total)]`;
        specValue = fitJsonStringWithNotice(fullSpec, specJsonBudget, notice);
      } else {
        specValue = ctx.fullSpecPath
          ? `[Goal Contract spec omitted to fit verifier prompt budget (${specBytes} UTF-8 bytes total). Read the complete authoritative specification at: ${ctx.fullSpecPath}]`
          : `[Goal Contract spec omitted to fit verifier prompt budget (${specBytes} UTF-8 bytes total)]`;
      }
    }
  }
  const usedSpecExtra = ctx.contract
    ? Math.max(0, Buffer.byteLength(JSON.stringify(specValue), "utf8") - 2)
    : 0;
  const remainingForEvidence = Math.max(0, avail - usedSpecExtra);
  let diffBody = ctx.diffBody;
  let checkLogs = ctx.checkLogs;
  if (actualDiffBytes + actualLogsBytes > remainingForEvidence) {
    const logsCap = Math.min(
      actualLogsBytes,
      Math.max(logsFloor, Math.floor(remainingForEvidence * 0.35)),
    );
    const diffCap = Math.max(0, remainingForEvidence - logsCap);
    diffBody = clipUtf8WithNotice(
      ctx.diffBody,
      diffCap,
      "\n\n[Wave git diff truncated to fit verifier prompt budget — use readonly read tool to inspect changed files in full]",
    );
    const leftoverForLogs = Math.max(
      0,
      remainingForEvidence - Buffer.byteLength(diffBody, "utf8"),
    );
    checkLogs = clipUtf8WithNotice(
      ctx.checkLogs,
      leftoverForLogs,
      "\n\n[Check logs truncated to fit verifier prompt budget]",
    );
  }
  return assemble(specValue, diffBody, checkLogs);
}

/** Format concrete actionable repair instructions from a `changes_requested`
 * verdict so the bounded repair Engineer addresses every finding. */
export function formatVerifierRepairFeedback(verdict: VerifierVerdict): string {
  const lines = [
    `Independent verifier requested changes (attempt ${verdict.attempt}): ${verdict.summary}`,
  ];
  if (verdict.contractDrift) {
    lines.push(`Contract drift: ${verdict.contractDrift}`);
  }
  for (const finding of verdict.findings) {
    lines.push(
      `- [${finding.severity}]${finding.path ? ` ${finding.path}:` : ""} ${finding.detail}${finding.acceptanceRef ? ` (acceptance: ${finding.acceptanceRef})` : ""}`,
    );
  }
  lines.push(
    "Fix every blocker/major finding without weakening protected tests or violating write scopes, then report completed for full re-verification. If a finding only requires non-source or gitignored outputs (such as persisting host-check artifacts outside the temporary worktree) and needs no edits to Git-tracked files, leave Git-tracked files unchanged so the already-verified candidate proceeds directly to independent re-review without re-running host checks.",
  );
  return lines.join("\n");
}

/** Run ONE fresh-context readonly independent verifier pass, decode its
 * structured `VerifierVerdict`, record its `review` `WorkflowStep`, and attach
 * the verdict onto the current wave in `live.epic` (if present). */
export async function runIndependentVerifier(params: {
  store: WorkflowStore;
  runner: WorkflowRunner;
  live: Live;
  cwd: string;
  proposal: WorkflowProposal;
  attempt: number;
  baseCommit?: string | null;
  headCommit?: string | null;
}): Promise<{ verdict: VerifierVerdict; step: WorkflowStep }> {
  const { store, runner, live, cwd, proposal, attempt } = params;
  const waveIndex =
    live.epic?.currentWave ?? live.routing.planned?.waveIndex ?? 0;
  const epic = live.epic;
  const wave = epic?.waves[waveIndex];
  if (epic && wave) {
    if (isEpicLedgerV2(epic)) {
      wave.status = "verifying";
      epic.updatedAt = Date.now();
      live.run.epic = projectStoreEpic(store, epic, { live });
      store.save(live);
    } else {
      wave.status = "verifying";
      epic.updatedAt = Date.now();
      live.run.epic = projectEpicLedger(epic);
      store.save(live);
    }
  }
  const baseCommit =
    params.baseCommit ??
    wave?.baseCommit ??
    live.delivery?.candidateBase() ??
    null;
  const headCommit = params.headCommit ?? live.delivery?.view.candidate ?? null;
  const { diffStat, diffBody } = await collectWaveDiff(
    cwd,
    baseCommit,
    headCommit,
    store.secrets(),
  );
  const { logs: checkLogs, checkedCommands } = collectCheckLogs(
    store,
    runner,
    live,
  );
  const contract =
    live.activeAgreement?.contract ??
    (live.epic && !isEpicLedgerV2(live.epic)
      ? live.epic.contract
      : undefined) ??
    proposal.plan.contract;
  const activeMilestoneIds = wave
    ? "milestoneIds" in wave
      ? wave.milestoneIds
      : [wave.milestoneId]
    : undefined;
  const tasks = live.routing.planned?.tasks ?? [];
  const { visual } = declaredAssets(contract, activeMilestoneIds);
  const visualPrefix = visual.length ? `${visualInstructions(visual)}\n` : "";
  const verifierBudget = Math.max(
    4096,
    PROMPT_BYTES - Buffer.byteLength(visualPrefix, "utf8"),
  );
  const verifierContext: IndependentVerifierContext = {
    waveIndex,
    attempt,
    contract,
    activeMilestoneIds,
    totalWaves: epic?.waves.length,
    goal: contract?.goal ?? live.run.goal,
    tasks,
    diffStat,
    diffBody,
    checkLogs,
    checkedCommands,
    maxBytes: verifierBudget,
  };
  let rawPrompt = buildVerifierPrompt(verifierContext);
  if (
    contract?.spec.trim() &&
    (rawPrompt.includes("[Goal Contract spec truncated") ||
      rawPrompt.includes("[Goal Contract spec omitted"))
  ) {
    const fullSpecPath = materializeContractSpecFile(live, cwd, contract);
    if (fullSpecPath) {
      rawPrompt = buildVerifierPrompt({
        ...verifierContext,
        fullSpecPath,
      });
    }
  }
  const prompt = runner.boundedPrompt(`${visualPrefix}${rawPrompt}`, "");
  const isVisualPreflightRefusal = (
    res: Awaited<ReturnType<WorkflowRunner["worker"]>>["result"],
  ) =>
    Boolean(
      visual.length &&
        res.closed &&
        res.outcome === "failed" &&
        res.output.split("\n").some((line) => {
          try {
            const failure = JSON.parse(line);
            return (
              failure.stage === "preflight" &&
              failure.cleanupSettled === true &&
              failure.cleanupFailures === 0 &&
              /^visual-(reading-disabled|model-text-only|model-not-unmetered|transport-unsupported|local-direct-only)$/u.test(
                failure.class,
              )
            );
          } catch {
            return false;
          }
        }),
    );

  // Readonly verifier has zero disk side effects: if a clean completed turn
  // omits the required cadence_verdict tool call, allow one bounded fresh retry
  // before failing so a one-off formatting slip never derails a green run.
  let step!: WorkflowStep;
  let parsed: ReturnType<typeof verifierVerdictReport> = null;
  let refusal = false;
  for (let formatTry = 0; formatTry < 2; formatTry++) {
    const workerId =
      formatTry === 0
        ? `verify-wave-${waveIndex}-attempt-${attempt}`
        : `verify-wave-${waveIndex}-attempt-${attempt}-retry`;
    const retryPrefix =
      formatTry === 0
        ? ""
        : "IMPORTANT: Your previous readonly review turn finished without calling cadence_verdict. You MUST submit your verdict by calling the cadence_verdict tool alone (do not reply only in plain text).\n\n";
    const turnPrompt =
      formatTry === 0
        ? prompt
        : runner.boundedPrompt(`${retryPrefix}${visualPrefix}${rawPrompt}`, "");
    const launch = await runner.worker(
      live,
      cwd,
      workerId,
      turnPrompt,
      true,
      proposal.model,
      undefined,
      "review",
      formatTry === 0
        ? `independent-verifier: wave ${waveIndex} (#${attempt})`
        : `independent-verifier: wave ${waveIndex} (#${attempt}) (retry)`,
      undefined,
      undefined,
      visual.length ? visual : undefined,
    );
    step = launch.step;
    parsed = verifierVerdictReport(launch.result.text, store.secrets());
    // Only a settled preflight refusal can produce an owner-authored blocker.
    // Unknown closure, cancellation and provider errors keep their real outcome.
    refusal = isVisualPreflightRefusal(launch.result);
    if (refusal) {
      store.assertRunning(live);
      parsed = unverifiedVisual(
        visual[0],
        "Visual preflight refused. Enable read and images and select a direct, unmetered local vision model for planning.",
      );
      break;
    }
    runner.success(launch.result, step);
    if (parsed) break;
    step.status = "failed";
    if (formatTry === 0 && !isDispatchAborted(live)) {
      step.text =
        "Independent verifier did not submit cadence_verdict; retrying once in a fresh readonly context.";
      store.save(live);
      continue;
    }
    step.text =
      "Independent verifier did not submit a valid structured cadence_verdict.";
    store.save(live);
    throw new WorkflowFailure(
      "failed",
      "Independent verifier did not submit a valid structured cadence_verdict.",
      step.id,
    );
  }
  if (!parsed) {
    throw new WorkflowFailure(
      "failed",
      "Independent verifier did not submit a valid structured cadence_verdict.",
      step.id,
    );
  }
  if (visual.length && !refusal) {
    parsed = await checkVisualEvidence(
      cwd,
      visual,
      parsed,
      dispatchSignal(live),
    );
    store.assertRunning(live);
  }
  const fullVerdict = decodeEpicVerifierVerdict({
    verdict: parsed.verdict,
    summary: parsed.summary,
    ...(parsed.contractDrift !== undefined
      ? { contractDrift: parsed.contractDrift }
      : {}),
    findings: parsed.findings,
    reviewedAt: parsed.reviewedAt ?? Date.now(),
    attempt,
    checkedCommands: visual.length
      ? checkedCommands
      : (parsed.checkedCommands ?? checkedCommands),
  });
  if (!refusal)
    step.status = fullVerdict.verdict === "approved" ? "completed" : "rejected";
  step.text = diagnosticText(
    `${fullVerdict.verdict}: ${fullVerdict.summary}${fullVerdict.findings.length ? ` (${fullVerdict.findings.length} finding${fullVerdict.findings.length === 1 ? "" : "s"})` : ""}`,
    1024,
    store.secrets(),
  );
  const verdictFile = step.id.replace(/[^A-Za-z0-9._-]+/gu, "-");
  store.write(
    store.path(live.run.id, `verdicts/${verdictFile}.json`),
    fullVerdict,
  );
  if (live.epic) {
    if (isEpicLedgerV2(live.epic)) {
      const activeSummary = live.epic.waves[live.epic.currentWave];
      if (activeSummary) {
        const detail = ensureWaveDetail(
          store,
          live.run.id,
          activeSummary.milestoneId,
          live.waveDetail,
        );
        detail.verifierVerdict = fullVerdict;
        saveWaveDetail(store, live.run.id, detail, live);
        activeSummary.verdictSummary = {
          verdict: fullVerdict.verdict,
          attempt: fullVerdict.attempt,
        };
        live.run.epic = projectStoreEpic(store, live.epic, { live });
      }
    } else {
      const activeWave = live.epic.waves[live.epic.currentWave];
      if (activeWave) {
        activeWave.verifierVerdict = fullVerdict;
      }
      live.epic.updatedAt = Date.now();
      live.run.epic = projectEpicLedger(live.epic);
    }
  }
  store.save(live);
  return { verdict: fullVerdict, step };
}

/** Run the independent fresh-context readonly verifier and, on
 * `changes_requested`, drive a bounded repair loop up to
 * `limits.maxVerifierRepairs` (default 2) before escalating to the circuit breaker. */
export async function verifyWithIndependentReviewer(params: {
  store: WorkflowStore;
  runner: WorkflowRunner;
  live: Live;
  cwd: string;
  proposal: WorkflowProposal;
  repair: (failure: AttemptFailure, verdict: VerifierVerdict) => Promise<void>;
  maxRepairs?: number;
  baseCommit?: string | null;
}): Promise<VerifierVerdict> {
  const { store, runner, live, cwd, proposal, repair } = params;
  const activeContract =
    live.activeAgreement?.contract ??
    (live.epic && !isEpicLedgerV2(live.epic)
      ? live.epic.contract
      : undefined) ??
    proposal.plan.contract;
  const maxRepairs =
    params.maxRepairs ??
    activeContract?.limits.maxVerifierRepairs ??
    proposal.plan.limits?.maxVerifierRepairs ??
    DEFAULT_EPIC_LIMITS.maxVerifierRepairs;
  const waveIndex =
    live.epic?.currentWave ?? live.routing.planned?.waveIndex ?? 0;

  for (let attempt = 1; ; attempt++) {
    store.assertRunning(live);
    const { verdict, step } = await runIndependentVerifier({
      store,
      runner,
      live,
      cwd,
      proposal,
      attempt,
      baseCommit: params.baseCommit,
    });
    if (verdict.verdict === "approved") {
      return verdict;
    }
    if (verdict.verdict === "escalate") {
      const mentionsDispute =
        /spec[-_\s]?dispute/iu.test(verdict.summary) ||
        verdict.findings.some((f) => /spec[-_\s]?dispute/iu.test(f.detail));
      throw new VerifierEscalation({
        breakerReason: mentionsDispute ? "spec-dispute" : "out-of-contract",
        verdict,
        attempts: attempt,
        waveIndex,
      });
    }
    // verdict === "changes_requested"
    if (attempt > maxRepairs) {
      throw new VerifierEscalation({
        breakerReason: "retry-limit",
        verdict,
        attempts: attempt,
        waveIndex,
        message: `Independent verifier still requested changes after ${maxRepairs} bounded repair(s) (attempt ${attempt}): ${verdict.summary}`,
      });
    }
    const feedback = formatVerifierRepairFeedback(verdict);
    await repair(new AttemptFailure(feedback, [step.id]), verdict);
  }
}
