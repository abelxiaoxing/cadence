/** Outer rolling-wave Epic orchestrator: single-engine evolution where
 * single-milestone tasks naturally degenerate to 1 Wave while multi-milestone
 * Epics execute rolling wave-by-wave on the target branch's latest merged HEAD,
 * enforcing PolicyEvaluator, binding explicit per-wave agreements (supporting
 * R1/R2 coexistence on cadence-epic/2), persisting immutable seals & wave
 * details, and pausing cleanly on user pause, breakpoints, or circuit breakers. */
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sanitizeText } from "../../worker-redaction.ts";
import { safeDirectory } from "../../workspace.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import {
  breakerToPauseState,
  type CircuitBreakerRecord,
  createPauseState,
  type EpicLedger,
  type EpicLedgerV2,
  type GoalContract,
  isEpicLedgerV2,
  type PauseKind,
  type PauseState,
  pauseStateToBreaker,
  type WaveDetailV2,
  type WaveRecord,
  type WaveTaskLedger,
} from "../contracts/epic.ts";
import {
  agreementText,
  clipUtf8WithNotice,
  WORKFLOW_LIMITS,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowStep,
  workflowBoundary,
} from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import {
  assertInputs,
  freezeInputs,
  type RecordedBaseline,
  recordBaseline,
} from "../workflow-acceptance.ts";
import {
  AttemptFailure,
  ConflictRepair,
  type RoutePlan,
} from "../workflow-controller.ts";
import {
  assertCommittedScope,
  assertWorkflowScope,
  assertWorktree,
  committedPaths,
  gitHead,
  gitRun,
  removeRegisteredWorktree,
  worktreeResidue,
} from "../workflow-git.ts";
import { readAcceptanceBaseline } from "../workflow-seed.ts";
import { observeRunner } from "./acceptance.ts";
import {
  AssetRetention,
  assetEvidence,
  detachedCheckout,
  guardAssetCleanup,
  protectedAssets,
} from "./asset-evidence.ts";
import { restoreContinuation } from "./continuation.ts";
import {
  createInitialEpicLedgerV2,
  ensureWaveDetail,
  latestCompletedWaveCommit,
  loadRevisionAgreement,
  mutateEpic,
  pinWaveCheckpoint,
  readEpicLedger,
  readWaveDetail,
  saveEpicLedger,
  saveWaveDetail,
  writeSealedCandidate,
} from "./epic-store.ts";
import type { WorkflowKnowledge } from "./knowledge.ts";
import type { WorkflowLander } from "./lander.ts";
import type { WorkflowMerge } from "./merge.ts";
import type { WorkflowPlanner } from "./planner.ts";
import {
  createCircuitBreaker,
  extractStructuredEscalation,
  PolicyEvaluator,
} from "./policy-evaluator.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  type ActiveWaveAgreement,
  describeError,
  isPauseNowAborted,
  type Live,
  materializeContractSpecFile,
  Unlandable,
  WorkflowFailure,
} from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

export { latestCompletedWaveCommit };

const ZERO_OID = "0".repeat(40);
const MAX_ATTEMPT_HISTORY = 16;
const WAVE_ACCEPTANCE_MAX_BYTES = 4096;
const MIN_WAVE_DESIGN_BYTES = 2048;
const WAVE_DECISIONS_FLOOR_BYTES = 1024;
const WAVE_ASSUMPTIONS_FLOOR_BYTES = 1024;
const WAVE_ACCEPTANCE_FLOOR_BYTES = 1024;
const WAVE_DECISIONS_TRUNCATION_NOTICE =
  "\n\n[Decisions truncated in wave view — full decisions retained in agreement]";
const WAVE_ASSUMPTIONS_TRUNCATION_NOTICE =
  "\n\n[Assumptions truncated in wave view — full assumptions retained in agreement]";
const WAVE_ACCEPTANCE_TRUNCATION_NOTICE = "\n[Wave acceptance truncated]";

/** Thrown when a rolling-wave run hits a circuit breaker, breakpoint, or user
 * pause and must exit its active loop cleanly with `run.status = "paused"`. */
export class EpicPaused extends Error {
  constructor(
    readonly breaker: CircuitBreakerRecord | null,
    readonly ledger: EpicLedger,
    readonly pause?: PauseState,
  ) {
    super(pause?.summary ?? breaker?.summary ?? "Epic paused");
  }
}

class PolicyBreakerSignal extends Error {
  constructor(readonly breaker: CircuitBreakerRecord) {
    super(breaker.summary);
  }
}

export function isMultiWaveEpic(
  plan: WorkflowPlan,
  ledger?: EpicLedger,
): boolean {
  if (ledger && isEpicLedgerV2(ledger)) {
    return ledger.orchestrationMode === "rolling-epic";
  }
  if (plan.delivery !== "local-merge") return false;
  if (plan.continueFrom !== undefined) return false;
  const count = ledger?.waves.length ?? plan.contract?.milestones.length ?? 1;
  return count > 1;
}

/** Whether failures on this delivery pause via the rolling-wave circuit breaker
 * (enabled for rolling-epic, spec/epic, or explicit-limits deliveries; ordinary
 * legacy 1-wave deliveries retain standard `"failed"` settlement for
 * continuation compatibility). */
export function isEpicCircuitBreakerEnabled(
  plan: WorkflowPlan,
  ledger?: EpicLedger,
): boolean {
  if (ledger && isEpicLedgerV2(ledger)) {
    if (ledger.orchestrationMode === "rolling-epic") return true;
  }
  return Boolean(
    plan.spec ||
      plan.limits ||
      (plan.contract && plan.contract.milestones.length > 1) ||
      (ledger && ledger.waves.length > 1),
  );
}

function completedWaveIds(ledger: EpicLedger): number[] {
  return ledger.waves
    .filter((w) => w.status === "merged" || w.status === "done")
    .map((w) => w.index)
    .sort((a, b) => a - b);
}

function completedSummaryPrefix(ledger: EpicLedger): string {
  const done = completedWaveIds(ledger);
  return done.length
    ? `Completed waves: ${done.join(", ")}. `
    : "No waves completed yet. ";
}

function waveMilestoneIds(
  ledger: EpicLedger,
  waveIndex: number,
): readonly string[] {
  const wave = ledger.waves[waveIndex];
  if (!wave) return [];
  return "milestoneIds" in wave ? wave.milestoneIds : [wave.milestoneId];
}

function activeContractOf(
  live: Live,
  ledger: EpicLedger,
  fallback?: GoalContract,
): GoalContract {
  if (live.activeAgreement?.contract) return live.activeAgreement.contract;
  if (!isEpicLedgerV2(ledger)) return ledger.contract;
  if (fallback) return fallback;
  throw new ContractError("stale");
}

function flushPendingCost(live: Live, draft: EpicLedgerV2): void {
  const delta = live.pendingCostUsd ?? 0;
  if (delta > 0) {
    draft.spentBudgetUsd = Number((draft.spentBudgetUsd + delta).toFixed(6));
    live.pendingCostUsd = 0;
  }
}

function ledgerWithPendingCost(live: Live, ledger: EpicLedger): EpicLedger {
  const delta = live.pendingCostUsd ?? 0;
  if (delta <= 0 || !isEpicLedgerV2(ledger)) return ledger;
  return {
    ...ledger,
    spentBudgetUsd: Number((ledger.spentBudgetUsd + delta).toFixed(6)),
  };
}

/** Format a concise, actionable pause notice for `run.notice`. */
export function formatPausedNotice(
  breakerOrPause: CircuitBreakerRecord | PauseState,
): string {
  const completed = breakerOrPause.completedWaves.length
    ? `Completed waves: [${breakerOrPause.completedWaves.join(", ")}]`
    : "Completed waves: none";
  const evidence = breakerOrPause.evidence.length
    ? `Evidence: ${breakerOrPause.evidence.slice(0, 6).join("; ")}`
    : "";
  const options = `Decisions: ${breakerOrPause.options.join(" | ")}`;
  const kindLabel =
    "kind" in breakerOrPause
      ? `${breakerOrPause.kind}/${breakerOrPause.reason}`
      : breakerOrPause.reason;
  return [
    `Paused at wave ${breakerOrPause.waveIndex} (${kindLabel}, ${breakerOrPause.id}).`,
    breakerOrPause.summary,
    completed,
    evidence,
    options,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Build a clean, bounded per-wave context containing ONLY the Goal Contract
 * summary, structured Epic/Wave progress ledger, and latest merged HEAD
 * baseline — NEVER previous wave verbose chat transcripts or all 64 milestones. */
export function buildWaveContext(
  ledger: EpicLedger,
  waveIndex: number,
  baseCommit: string,
  contractOverride?: GoalContract,
  latestDoneDetail?: WaveDetailV2,
  options?: { maxBytes?: number; fullSpecPath?: string },
): string {
  const contract =
    contractOverride ?? (isEpicLedgerV2(ledger) ? undefined : ledger.contract);
  if (!contract) throw new ContractError("stale");
  const maxBytes = options?.maxBytes ?? WORKFLOW_LIMITS.context;
  const milestoneById = new Map(contract.milestones.map((m) => [m.id, m]));
  const currentMilestones = waveMilestoneIds(ledger, waveIndex)
    .map((id) => milestoneById.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  const completed = ledger.waves.filter(
    (w) => w.status === "merged" || w.status === "done",
  );
  const upcoming = ledger.waves.filter(
    (w) => w.index > waveIndex && w.status === "pending",
  );

  const lines: string[] = [
    `# Rolling-Wave Context (Wave ${waveIndex + 1} of ${ledger.waves.length})`,
    `Goal: ${contract.goal}`,
    `Contract Digest: ${contract.contractDigest}`,
    `Target Branch: ${ledger.targetBranch} (local only; auto-push disabled)`,
    `Wave Base HEAD: ${baseCommit}`,
    `Limits: maxWaves=${contract.limits.maxWaves}, maxParallel=${contract.limits.maxParallel}, maxTaskRetries=${contract.limits.maxTaskRetries}, maxWaveRetries=${contract.limits.maxWaveRetries}`,
  ];
  // Put the active wave scope ahead of optional global prose so acceptance
  // criteria can never be truncated even when globalSpec/nonGoals are long.
  lines.push(
    `Current Wave ${waveIndex} Scope (plan and implement ONLY this wave):`,
  );
  for (const m of currentMilestones) {
    lines.push(`- [${m.id}] ${m.title}: ${m.acceptance}`);
  }
  if (contract.nonGoals.length) {
    lines.push("Non-Goals:");
    for (const item of contract.nonGoals.slice(0, 12)) {
      lines.push(`- ${item}`);
    }
  }
  if (contract.submittedDesign) {
    const entries = Object.entries(contract.submittedDesign.choices).slice(
      0,
      12,
    );
    if (entries.length) {
      lines.push("Aligned Design Choices:");
      for (const [k, v] of entries) lines.push(`- ${k}: ${v}`);
    }
  }
  if (completed.length) {
    lines.push(
      "Completed Waves (already merged onto target branch — DO NOT redo):",
    );
    const latest = completed[completed.length - 1];
    const latestIds =
      "milestoneIds" in latest ? latest.milestoneIds : [latest.milestoneId];
    const latestTasks =
      "tasks" in latest ? latest.tasks : (latestDoneDetail?.tasks ?? []);
    const taskList = latestTasks
      .filter((t) => t.state === "completed")
      .slice(0, 8)
      .map((t) => `${t.id}:${t.title}`)
      .join(", ");
    lines.push(
      `${completed.length} merged. Latest: Wave ${latest.index} [${latestIds.join(", ")}] @ ${latest.checkpointCommit?.slice(0, 12) ?? "merged"}${taskList ? ` — ${taskList}` : ""}`,
    );
  } else {
    lines.push("Completed Waves: none yet.");
  }
  if (upcoming.length) {
    const nextIds =
      "milestoneIds" in upcoming[0]
        ? upcoming[0].milestoneIds
        : [upcoming[0].milestoneId];
    lines.push(
      `${upcoming.length} later wave(s) deferred; next: ${nextIds.join(", ")}.`,
    );
  }
  const prefix = lines.join("\n");
  const trimmedSpec = contract.spec.trim();
  if (!trimmedSpec) {
    return clipUtf8WithNotice(
      prefix,
      maxBytes,
      "\n\n[Rolling-wave context truncated to fit context budget]",
    );
  }
  const specHeader = "\nGlobal Spec:\n";
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const specHeaderBytes = Buffer.byteLength(specHeader, "utf8");
  const specBytes = Buffer.byteLength(trimmedSpec, "utf8");
  const specBudget = maxBytes - prefixBytes - specHeaderBytes;
  if (specBytes <= specBudget) {
    return `${prefix}${specHeader}${trimmedSpec}`;
  }
  const notice = options?.fullSpecPath
    ? `\n\n[Global Spec truncated to fit context budget (${specBytes} UTF-8 bytes total). Read the complete authoritative specification at: ${options.fullSpecPath}]`
    : `\n\n[Global Spec truncated to fit context budget (${specBytes} UTF-8 bytes total)]`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  if (specBudget >= noticeBytes + 32) {
    return `${prefix}${specHeader}${clipUtf8WithNotice(trimmedSpec, specBudget, notice)}`;
  }
  const omitted = options?.fullSpecPath
    ? `\nGlobal Spec: [Omitted to fit context budget (${specBytes} UTF-8 bytes total). Read the complete authoritative specification at: ${options.fullSpecPath}]`
    : `\nGlobal Spec: [Omitted to fit context budget (${specBytes} UTF-8 bytes total)]`;
  const omittedBytes = Buffer.byteLength(omitted, "utf8");
  if (prefixBytes + omittedBytes <= maxBytes) {
    return `${prefix}${omitted}`;
  }
  if (maxBytes >= omittedBytes + 64) {
    const truncatedPrefix = clipUtf8WithNotice(
      prefix,
      maxBytes - omittedBytes,
      "\n\n[Rolling-wave context truncated to fit context budget]",
    );
    return `${truncatedPrefix}${omitted}`;
  }
  return clipUtf8WithNotice(
    `${prefix}${omitted}`,
    maxBytes,
    "\n\n[Rolling-wave context truncated to fit context budget]",
  );
}

/** Construct a derived wave-scoped proposal view preserving `p.digest` and all
 * bound checks/builds/links/setup while giving workers clean per-wave context.
 * Never mutates the immutable agreement proposal `p` and always keeps
 * `agreementText(result.plan)` within `WORKFLOW_LIMITS.context`. */
export function buildWaveProposal(
  p: WorkflowProposal,
  ledger: EpicLedger,
  waveIndex: number,
  baseCommit: string,
  contractOverride?: GoalContract,
  latestDoneDetail?: WaveDetailV2,
  options?: { fullSpecPath?: string },
): WorkflowProposal {
  const contract =
    contractOverride ??
    (isEpicLedgerV2(ledger) ? p.plan.contract : ledger.contract);
  if (!contract) throw new ContractError("stale");
  const milestoneById = new Map(contract.milestones.map((m) => [m.id, m]));
  const waveMilestones = waveMilestoneIds(ledger, waveIndex)
    .map((id) => milestoneById.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  let waveAcceptance = waveMilestones.length
    ? clipUtf8WithNotice(
        waveMilestones
          .map((m) => `[${m.id}] ${m.title}: ${m.acceptance}`)
          .join("\n"),
        WAVE_ACCEPTANCE_MAX_BYTES,
        WAVE_ACCEPTANCE_TRUNCATION_NOTICE,
      )
    : p.plan.acceptance;
  let waveDecisions = p.plan.decisions;
  let waveAssumptions = p.plan.assumptions;

  const remainingForDesign = () =>
    WORKFLOW_LIMITS.context -
    Buffer.byteLength(
      agreementText({
        ...p.plan,
        design: "",
        decisions: waveDecisions,
        ...(p.plan.assumptions !== undefined
          ? { assumptions: waveAssumptions }
          : {}),
        acceptance: waveAcceptance,
      }),
      "utf8",
    );

  const trimField = (
    current: string,
    floor: number,
    targetDesign: number,
    notice: string,
  ): string => {
    const deficit = targetDesign - remainingForDesign();
    if (deficit <= 0) return current;
    const currentBytes = Buffer.byteLength(current, "utf8");
    if (currentBytes <= floor) return current;
    return clipUtf8WithNotice(
      current,
      Math.max(floor, currentBytes - deficit),
      notice,
    );
  };

  // Reclaim from carried-over prose only when the wave view would otherwise
  // overflow WORKFLOW_LIMITS.context or starve buildWaveContext.
  if (remainingForDesign() < MIN_WAVE_DESIGN_BYTES) {
    waveDecisions = trimField(
      waveDecisions,
      WAVE_DECISIONS_FLOOR_BYTES,
      MIN_WAVE_DESIGN_BYTES,
      WAVE_DECISIONS_TRUNCATION_NOTICE,
    );
    if (waveAssumptions) {
      waveAssumptions = trimField(
        waveAssumptions,
        WAVE_ASSUMPTIONS_FLOOR_BYTES,
        MIN_WAVE_DESIGN_BYTES,
        WAVE_ASSUMPTIONS_TRUNCATION_NOTICE,
      );
    }
    waveAcceptance = trimField(
      waveAcceptance,
      WAVE_ACCEPTANCE_FLOOR_BYTES,
      MIN_WAVE_DESIGN_BYTES,
      WAVE_ACCEPTANCE_TRUNCATION_NOTICE,
    );
  }

  // Hard cap: when fixed agreement fields (e.g. large goal + outcomes) still
  // leave tight or negative headroom, reclaim further so agreementText never
  // exceeds WORKFLOW_LIMITS.context.
  if (remainingForDesign() < 256) {
    waveDecisions = trimField(
      waveDecisions,
      0,
      256,
      WAVE_DECISIONS_TRUNCATION_NOTICE,
    );
    if (waveAssumptions) {
      waveAssumptions = trimField(
        waveAssumptions,
        0,
        256,
        WAVE_ASSUMPTIONS_TRUNCATION_NOTICE,
      );
    }
    const rem = remainingForDesign();
    if (rem < 256) {
      const accBytes = Buffer.byteLength(waveAcceptance, "utf8");
      const totalAccAndDesign = accBytes + rem;
      if (totalAccAndDesign <= 0) {
        waveAcceptance = "";
      } else if (rem < 0) {
        const accCap =
          totalAccAndDesign >= 2
            ? Math.max(1, Math.floor(totalAccAndDesign / 2))
            : totalAccAndDesign;
        waveAcceptance = clipUtf8WithNotice(
          waveAcceptance,
          accCap,
          WAVE_ACCEPTANCE_TRUNCATION_NOTICE,
        );
      } else {
        const accFloor = Math.min(
          accBytes,
          Math.max(1, Math.floor(totalAccAndDesign / 2)),
        );
        waveAcceptance = trimField(
          waveAcceptance,
          accFloor,
          256,
          WAVE_ACCEPTANCE_TRUNCATION_NOTICE,
        );
      }
    }
  }

  const designBudget = Math.max(0, remainingForDesign());
  const waveDesign = buildWaveContext(
    ledger,
    waveIndex,
    baseCommit,
    contract,
    latestDoneDetail,
    { maxBytes: designBudget, fullSpecPath: options?.fullSpecPath },
  );
  return {
    ...p,
    plan: {
      ...p.plan,
      design: waveDesign,
      decisions: waveDecisions,
      ...(p.plan.assumptions !== undefined
        ? { assumptions: waveAssumptions }
        : {}),
      acceptance: waveAcceptance,
    },
  };
}

/** Temporarily bind a wave-scoped proposal view onto `live.proposal` so
 * `WorkflowRunner.worker` injects only the clean per-wave context, always
 * restoring the immutable original proposal on exit. */
async function withWaveProposal<T>(
  live: Live,
  waveProposal: WorkflowProposal,
  fn: () => Promise<T>,
): Promise<T> {
  const mutable = live as { proposal?: WorkflowProposal };
  const original = mutable.proposal;
  mutable.proposal = waveProposal;
  try {
    return await fn();
  } finally {
    mutable.proposal = original;
  }
}

export interface RollingWaveDeps {
  store: WorkflowStore;
  runner: WorkflowRunner;
  merge: WorkflowMerge;
  planner: WorkflowPlanner;
  verifier: WorkflowVerifier;
  knowledge: WorkflowKnowledge;
  lander: WorkflowLander;
  policy?: PolicyEvaluator;
  assertStartable(
    live: Live,
    p: WorkflowProposal,
    stage: string,
  ): Promise<void>;
}

export class RollingWaveOrchestrator {
  readonly policy: PolicyEvaluator;

  constructor(private readonly deps: RollingWaveDeps) {
    this.policy = deps.policy ?? new PolicyEvaluator();
  }

  private get store() {
    return this.deps.store;
  }
  private get runner() {
    return this.deps.runner;
  }
  private get merge() {
    return this.deps.merge;
  }
  private get planner() {
    return this.deps.planner;
  }
  private get verifier() {
    return this.deps.verifier;
  }
  private get knowledge() {
    return this.deps.knowledge;
  }
  private get lander() {
    return this.deps.lander;
  }

  /** Execute an admitted delivery through the unified single engine:
   * - Single-milestone small tasks degenerate naturally to 1 Wave without extra
   *   route planning overhead when `!parallel && !roleModels?.planning`.
   * - Multi-milestone local-merge Epics run the rolling wave-by-wave loop on
   *   the target branch's latest merged HEAD with PolicyEvaluator & checkpoints. */
  async run(live: Live, p: WorkflowProposal): Promise<void> {
    const plan = p.plan;
    const contract = plan.contract;
    if (!contract && !live.epic) {
      await this.implementSingleWave(live, p);
      return;
    }

    const git = plan.delivery === "local-merge";
    const delivery = live.delivery;
    if (git && !delivery) throw new ContractError("stale");

    live.executionId ??= randomUUID();

    // Initialize durable cadence-epic/2 ledger on first execution (resumed runs
    // already carry live.epic, which may be historical v1 or v2).
    let ledger = live.epic;
    if (!ledger && contract) {
      const targetBranch =
        delivery?.view.binding.target.branch ??
        contract.targetBranch ??
        "working-copy";
      let baseCommit = delivery?.view.binding.target.head ?? ZERO_OID;
      if (!git) {
        try {
          baseCommit = await gitHead(this.store.cwd);
        } catch {
          baseCommit = ZERO_OID;
        }
      }
      const orchestrationMode =
        plan.delivery === "local-merge" &&
        plan.continueFrom === undefined &&
        contract.milestones.length > 1
          ? "rolling-epic"
          : "single-wave";
      live.activeAgreement = {
        revision: 1,
        agreementDigest: p.digest,
        contractDigest: contract.contractDigest,
        proposal: p,
        contract,
      };
      ledger = createInitialEpicLedgerV2({
        runId: live.run.id,
        contract,
        agreementDigest: p.digest,
        targetBranch,
        baseCommit,
        orchestrationMode,
        activeExecutionId: live.executionId,
      });
      ledger = saveEpicLedger(this.store, ledger, live, { contract });
    } else if (ledger && isEpicLedgerV2(ledger) && !live.activeAgreement) {
      const targetRev =
        live.resumeCandidate?.seal?.agreementRevision ??
        ledger.contractRevision;
      live.activeAgreement = this.resolveWaveAgreement(
        live,
        ledger,
        p,
        targetRev,
      );
    }
    if (!ledger) {
      await this.implementSingleWave(live, p);
      return;
    }

    if (!isMultiWaveEpic(plan, ledger)) {
      await this.runSingleWaveEpic(live, p, ledger);
      return;
    }

    await this.runMultiWaveEpic(live, p, ledger);
  }

  /** Resolve the verified ActiveWaveAgreement for `revision`, falling back to
   * the admitted proposal only when unit tests invoke `RollingWaveOrchestrator`
   * directly without persisted `proposals/<id>.json`. */
  private resolveWaveAgreement(
    live: Live,
    ledger: EpicLedgerV2,
    fallbackProposal: WorkflowProposal,
    revision: number,
  ): ActiveWaveAgreement {
    try {
      return loadRevisionAgreement(this.store, live.run.id, ledger, revision);
    } catch (error) {
      if (
        revision === 1 &&
        fallbackProposal.plan.contract &&
        fallbackProposal.digest === ledger.revisions[0]?.agreementDigest &&
        fallbackProposal.plan.contract.contractDigest ===
          ledger.revisions[0]?.contractDigest &&
        error instanceof ContractError &&
        error.code === "unavailable"
      ) {
        return {
          revision: 1,
          agreementDigest: fallbackProposal.digest,
          contractDigest: fallbackProposal.plan.contract.contractDigest,
          proposal: fallbackProposal,
          contract: fallbackProposal.plan.contract,
        };
      }
      throw error;
    }
  }

  /** Persist a legacy v1 ledger (strict — never swallows oversize or validation
   * failures). v2 ledgers MUST mutate through `mutateEpic`. */
  private persistV1Ledger(ledger: EpicLedger, live: Live): EpicLedger {
    if (isEpicLedgerV2(ledger)) {
      throw new ContractError("invalid");
    }
    if (
      live.epic?.spentBudgetUsd !== undefined &&
      (ledger.spentBudgetUsd === undefined ||
        live.epic.spentBudgetUsd > ledger.spentBudgetUsd)
    ) {
      ledger.spentBudgetUsd = live.epic.spentBudgetUsd;
    }
    return saveEpicLedger(this.store, ledger, live);
  }

  /** Record the start of a new wave attempt for a v2 Epic (monotonic `attemptNo`,
   * `usedMilestoneIds`, `WaveDetailV2.attemptHistory`, and `epic.json` summary). */
  private startV2WaveAttempt(
    live: Live,
    waveIndex: number,
    baseCommit: string,
    agreement: ActiveWaveAgreement,
    initialStatus: "planning" | "executing" = "planning",
  ): { ledger: EpicLedgerV2; detail: WaveDetailV2; attemptNo: number } {
    const cur = live.epic;
    if (!cur || !isEpicLedgerV2(cur)) throw new ContractError("invalid");
    const waveSummary = cur.waves[waveIndex];
    if (!waveSummary) throw new ContractError("invalid");
    const detail = ensureWaveDetail(
      this.store,
      live.run.id,
      waveSummary.milestoneId,
      live.waveDetail,
    );
    const attemptNo =
      Math.max(waveSummary.attemptNo, detail.latestAttemptNo) + 1;
    const now = Date.now();
    detail.latestAttemptNo = attemptNo;
    detail.attemptHistory = [
      ...detail.attemptHistory,
      {
        attemptNo,
        executionId: live.executionId ?? randomUUID(),
        contractRevision: agreement.revision,
        agreementDigest: agreement.agreementDigest,
        outcome: "running" as const,
        startedAt: now,
      },
    ].slice(-MAX_ATTEMPT_HISTORY);
    const savedDetail = saveWaveDetail(this.store, live.run.id, detail, live);
    const updated = mutateEpic(
      this.store,
      live.run.id,
      { live, contract: agreement.contract },
      (draft) => {
        flushPendingCost(live, draft);
        const target = draft.waves[waveIndex];
        if (!target) throw new ContractError("invalid");
        target.attemptNo = attemptNo;
        target.contractRevision = agreement.revision;
        target.agreementDigest = agreement.agreementDigest;
        target.baseCommit = baseCommit;
        target.status = initialStatus;
        target.startedAt ??= now;
        draft.currentWave = waveIndex;
        draft.status = "active";
        draft.activeExecutionId = live.executionId ?? draft.activeExecutionId;
        if (!draft.usedMilestoneIds.includes(target.milestoneId)) {
          draft.usedMilestoneIds.push(target.milestoneId);
        }
      },
    );
    return { ledger: updated, detail: savedDetail, attemptNo };
  }

  private settleV2AttemptOutcome(
    live: Live,
    milestoneId: string,
    attemptNo: number,
    outcome: "completed" | "paused" | "failed" | "canceled",
    checkpointCommit?: string | null,
  ): void {
    const detail = ensureWaveDetail(
      this.store,
      live.run.id,
      milestoneId,
      live.waveDetail,
    );
    const entry = [...detail.attemptHistory]
      .reverse()
      .find((a) => a.attemptNo === attemptNo);
    if (entry) {
      entry.outcome = outcome;
      entry.settledAt = Date.now();
      if (checkpointCommit !== undefined) {
        entry.checkpointCommit = checkpointCommit;
      }
      saveWaveDetail(this.store, live.run.id, detail, live);
    }
  }

  /** 1-Wave degeneration path for single-milestone tasks with an immutable GoalContract. */
  private async runSingleWaveEpic(
    live: Live,
    p: WorkflowProposal,
    initialLedger: EpicLedger,
  ): Promise<void> {
    const waveIndex = 0;
    const getLedger = () => live.epic ?? initialLedger;
    const initialWave = getLedger().waves[waveIndex];
    const breakerEnabled = isEpicCircuitBreakerEnabled(p.plan, getLedger());
    const git = p.plan.delivery === "local-merge";

    if (
      initialWave &&
      (initialWave.status === "done" || initialWave.status === "merged")
    ) {
      const doneLedger = getLedger();
      if (isEpicLedgerV2(doneLedger)) {
        mutateEpic(
          this.store,
          live.run.id,
          { live, contract: live.activeAgreement?.contract, saveState: true },
          (draft) => {
            draft.status = "completed";
            draft.currentWave = draft.waves.length;
            draft.activePause = null;
            draft.pauseRequest = null;
            draft.sealedCandidate = null;
            draft.activeExecutionId = null;
          },
        );
      } else {
        doneLedger.status = "completed";
        doneLedger.currentWave = doneLedger.waves.length;
        doneLedger.activeBreaker = null;
        this.persistV1Ledger(doneLedger, live);
      }
      return;
    }

    const capOverride = isEpicLedgerV2(getLedger())
      ? live.capOverrideWaveIndex === waveIndex
      : Boolean(
          (initialWave as WaveRecord | undefined)?.breaker?.reason ===
            "budget-or-wave-cap" &&
            (initialWave as WaveRecord | undefined)?.breaker?.resolution
              ?.action === "resume",
        );

    const preLedger = getLedger();
    const activeAgreement = isEpicLedgerV2(preLedger)
      ? this.resolveWaveAgreement(
          live,
          preLedger,
          p,
          live.resumeCandidate?.seal?.agreementRevision ??
            preLedger.contractRevision,
        )
      : undefined;
    if (activeAgreement) live.activeAgreement = activeAgreement;
    const activeProposal = activeAgreement?.proposal ?? p;
    const activeContract = activeContractOf(
      live,
      preLedger,
      activeProposal.plan.contract,
    );

    // Pre-execution policy check (enforces local branch, forbidden commands,
    // unauthorized installs, wave/budget caps before any edits).
    const preCheck = this.policy.evaluateWavePlan({
      contract: activeContract,
      plan: activeProposal.plan,
      route: {
        action: "plan",
        reason: "",
        tasks: [
          {
            id: "deliver",
            title:
              activeContract.milestones[0]?.title ??
              activeProposal.plan.goal.slice(0, 128),
            instructions: activeProposal.plan.goal,
            writes: activeProposal.plan.areas?.length
              ? [...activeProposal.plan.areas]
              : ["README.md"],
            after: [],
          },
        ],
      },
      waveIndex,
      completedWaves: completedWaveIds(preLedger),
      targetBranch: preLedger.targetBranch,
      spentBudgetUsd: preLedger.spentBudgetUsd,
      capOverride,
    });
    if (!preCheck.approved) {
      return await this.pauseWithBreaker(
        live,
        preLedger,
        waveIndex,
        preCheck.breaker,
        live.delivery?.view.worktreeRoot,
      );
    }

    let currentAttemptNo = 0;
    {
      const activeLedger = getLedger();
      if (isEpicLedgerV2(activeLedger) && activeAgreement) {
        const started = this.startV2WaveAttempt(
          live,
          waveIndex,
          activeLedger.waves[waveIndex]?.baseCommit ?? ZERO_OID,
          activeAgreement,
          "executing",
        );
        currentAttemptNo = started.attemptNo;
      } else if (!isEpicLedgerV2(activeLedger)) {
        const activeWave = activeLedger.waves[waveIndex];
        if (activeWave) {
          activeWave.status = "executing";
          activeWave.startedAt ??= Date.now();
          activeLedger.status = "active";
          activeLedger.currentWave = 0;
          this.persistV1Ledger(activeLedger, live);
        }
      }
    }

    try {
      await this.implementSingleWave(
        live,
        activeProposal,
        getLedger(),
        capOverride,
      );
    } catch (error) {
      const currentLedger = getLedger();
      const singleWaveLanded = Boolean(
        live.delivery?.view.integration.status === "applied" &&
          live.delivery.view.integration.after,
      );
      if (
        this.store.o.owner.state !== "idle" ||
        (error instanceof WorkflowFailure && error.outcome === "unknown")
      ) {
        if (isEpicLedgerV2(currentLedger) && currentAttemptNo > 0) {
          const mid = currentLedger.waves[waveIndex]?.milestoneId;
          if (mid)
            this.settleV2AttemptOutcome(live, mid, currentAttemptNo, "failed");
        }
        throw error;
      }
      if (!singleWaveLanded && live.abort.signal.aborted) {
        if (isEpicLedgerV2(currentLedger) && currentAttemptNo > 0) {
          const mid = currentLedger.waves[waveIndex]?.milestoneId;
          if (mid)
            this.settleV2AttemptOutcome(
              live,
              mid,
              currentAttemptNo,
              "canceled",
            );
        }
        throw error;
      }
      if (
        !singleWaveLanded &&
        isEpicLedgerV2(currentLedger) &&
        isPauseNowAborted(live)
      ) {
        return await this.pauseMidWave(
          live,
          currentLedger,
          waveIndex,
          currentAttemptNo,
          live.delivery?.view.worktreeRoot,
        );
      }
      if (
        !singleWaveLanded &&
        error instanceof WorkflowFailure &&
        (error.outcome === "canceled" || error.outcome === "timeout")
      ) {
        if (isEpicLedgerV2(currentLedger) && currentAttemptNo > 0) {
          const mid = currentLedger.waves[waveIndex]?.milestoneId;
          if (mid)
            this.settleV2AttemptOutcome(live, mid, currentAttemptNo, "failed");
        }
        throw error;
      }
      if (!singleWaveLanded) {
        if (error instanceof PolicyBreakerSignal) {
          return await this.pauseWithBreaker(
            live,
            currentLedger,
            waveIndex,
            error.breaker,
            live.delivery?.view.worktreeRoot,
          );
        }
        const structured = extractStructuredEscalation(error);
        if (structured) {
          const breaker = createCircuitBreaker({
            id: `breaker-w${waveIndex}-${structured.reason}-${Date.now().toString(36)}`,
            reason: structured.reason,
            waveIndex,
            taskId: structured.taskId,
            summary: `${completedSummaryPrefix(currentLedger)}Wave ${waveIndex} paused (${structured.reason}): ${structured.summary}`,
            completedWaves: completedWaveIds(currentLedger),
            evidence: structured.evidence,
          });
          return await this.pauseWithBreaker(
            live,
            currentLedger,
            waveIndex,
            breaker,
            live.delivery?.view.worktreeRoot,
          );
        }
        const currentWave = currentLedger.waves[waveIndex];
        if (breakerEnabled && currentWave) {
          const breaker = this.classifyExecutionFailure(
            currentLedger,
            waveIndex,
            error,
            capOverride,
            activeContract,
            live.waveDetail,
          );
          return await this.pauseWithBreaker(
            live,
            currentLedger,
            waveIndex,
            breaker,
            live.delivery?.view.worktreeRoot,
          );
        }
        if (isEpicLedgerV2(currentLedger)) {
          const mid = currentLedger.waves[waveIndex]?.milestoneId;
          if (mid && currentAttemptNo > 0)
            this.settleV2AttemptOutcome(live, mid, currentAttemptNo, "failed");
          mutateEpic(
            this.store,
            live.run.id,
            { live, contract: activeContract, saveState: true },
            (draft) => {
              if (draft.waves[waveIndex])
                draft.waves[waveIndex].status = "paused";
              draft.status = "failed";
              draft.activeExecutionId = null;
            },
          );
        } else {
          if (currentWave) currentWave.status = "blocked";
          currentLedger.status = "failed";
          this.persistV1Ledger(currentLedger, live);
        }
        throw error;
      }
    }

    // Mark Wave 0 completed and pin wave checkpoint ref under protected
    // settlement so post-branch-move Cancel/pause-now never loses witness (T32).
    const finalLedger = getLedger();
    const merged = live.run.mergedCommit;
    let checkpointRef: string | null = null;
    if (git && merged && finalLedger.waves[waveIndex]) {
      checkpointRef = await this.runner.gitStep(
        live,
        this.store.cwd,
        "epic-checkpoint-wave-0",
        async (runGit) =>
          pinWaveCheckpoint(
            this.store.cwd,
            finalLedger.epicId,
            0,
            merged,
            runGit,
          ),
        { protectedSettlement: true },
      );
    }
    if (isEpicLedgerV2(finalLedger)) {
      const mid = finalLedger.waves[waveIndex]?.milestoneId;
      if (mid && currentAttemptNo > 0) {
        this.settleV2AttemptOutcome(
          live,
          mid,
          currentAttemptNo,
          "completed",
          merged ?? null,
        );
      }
      mutateEpic(
        this.store,
        live.run.id,
        { live, contract: activeContract, saveState: true },
        (draft) => {
          flushPendingCost(live, draft);
          const w = draft.waves[waveIndex];
          if (w) {
            if (checkpointRef && merged) {
              w.checkpointCommit = merged;
              w.checkpointRef = checkpointRef;
            }
            if (live.waveDetail?.verifierVerdict) {
              w.verdictSummary = {
                verdict: live.waveDetail.verifierVerdict.verdict,
                attempt: live.waveDetail.verifierVerdict.attempt,
              };
            }
            w.status = "done";
            w.settledAt = Date.now();
          }
          draft.currentWave = draft.waves.length;
          draft.status = live.abort.signal.aborted ? "canceled" : "completed";
          draft.activePause = null;
          draft.pauseRequest = null;
          draft.sealedCandidate = null;
          draft.activeExecutionId = null;
        },
      );
      if (live.abort.signal.aborted) {
        throw new WorkflowFailure(
          "canceled",
          "Cancellation requested after wave 0 landed and checkpointed.",
        );
      }
      return;
    }

    const finalWave = finalLedger.waves[waveIndex];
    if (finalWave) {
      if (checkpointRef && merged) {
        finalWave.checkpointCommit = merged;
        finalWave.checkpointRef = checkpointRef;
        finalWave.status = "merged";
        this.persistV1Ledger(finalLedger, live);
      }
      const settledLedger = getLedger();
      if (!isEpicLedgerV2(settledLedger)) {
        const settledWave = settledLedger.waves[waveIndex];
        if (settledWave) {
          settledWave.status = "done";
          settledWave.settledAt = Date.now();
        }
        settledLedger.currentWave = settledLedger.waves.length;
        settledLedger.status = "completed";
        settledLedger.activeBreaker = null;
        this.persistV1Ledger(settledLedger, live);
      }
      return;
    }
    finalLedger.currentWave = finalLedger.waves.length;
    finalLedger.status = "completed";
    finalLedger.activeBreaker = null;
    this.persistV1Ledger(finalLedger, live);
  }

  /** Multi-wave rolling loop: executes wave `currentWave..N-1` sequentially,
   * reading target branch's latest merged HEAD before each wave, injecting only
   * clean per-wave context, checking PolicyEvaluator, landing each wave,
   * pinning `refs/cadence/epics/<epicId>/wave-<n>`, and cleaning temp checkpoints. */
  private async runMultiWaveEpic(
    live: Live,
    p: WorkflowProposal,
    initialLedger: EpicLedger,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const integration = delivery.view.worktreeRoot;
    const getLedger = () => live.epic ?? initialLedger;

    // Resolve initial agreement for worktree provisioning & baseline checks.
    const initialAgreement = isEpicLedgerV2(initialLedger)
      ? this.resolveWaveAgreement(
          live,
          initialLedger,
          p,
          live.resumeCandidate?.seal?.agreementRevision ??
            initialLedger.contractRevision,
        )
      : undefined;
    if (initialAgreement) live.activeAgreement = initialAgreement;
    const bootProposal = initialAgreement?.proposal ?? p;
    const bootPlan = bootProposal.plan;

    try {
      // Prepare integration worktree once for this active execution slice.
      delivery.prepareHome();
      if (protectedAssets(live).length)
        delivery.retainUntilRemoved(live.run.id);
      await this.runner.gitStep(
        live,
        this.store.cwd,
        "worktree-integration",
        (run) => delivery.create(run),
      );
      await assertWorktree(this.store.cwd, integration);
      await this.store.provisionLinks(
        live,
        integration,
        bootProposal,
        "candidate",
      );
      await this.store.provisionLinks(
        live,
        integration,
        bootProposal,
        "worktree",
      );
      await this.runner.setup(live, integration, bootProposal, "candidate");
      await this.runner.setup(live, integration, bootProposal);

      const baselineSteps: WorkflowStep[] = [];
      if (
        (await this.runner.checks(
          live,
          integration,
          bootPlan,
          true,
          baselineSteps,
        )) !== "passed"
      ) {
        const currentLedger = getLedger();
        const failures = baselineSteps.filter(
          (s) => s.status !== "completed" && s.status !== "not-run",
        );
        const breaker = createCircuitBreaker({
          id: `breaker-w${currentLedger.currentWave}-baseline-${Date.now().toString(36)}`,
          reason: "out-of-contract",
          waveIndex: currentLedger.currentWave,
          summary:
            "Agreed baseline precondition failed before rolling-wave planning.",
          completedWaves: completedWaveIds(currentLedger),
          evidence: failures.map((s) => s.id),
        });
        return await this.pauseWithBreaker(
          live,
          currentLedger,
          currentLedger.currentWave,
          breaker,
          integration,
        );
      }

      await this.runner.unchangedHead(
        integration,
        delivery.view.binding.target.head,
      );
      await assertWorkflowScope(
        integration,
        this.store.scope(live, bootProposal),
        this.store.confirmedLinks(live, integration),
      );
      live.knowledge.managed = await this.knowledge.storeDeliverable(
        live,
        integration,
      );
      const baselineResidue = new Set(await worktreeResidue(integration));
      const deliveredAll = new Set<string>(live.delivered);
      // Reuse the landing diff. Hints never grant scope or carry receipts.
      let previousFiles: string[] | undefined;

      for (
        let waveIndex = getLedger().currentWave;
        waveIndex < getLedger().waves.length;
        waveIndex++
      ) {
        this.store.assertRunning(live);
        let startLedger = getLedger();
        if (isEpicLedgerV2(startLedger)) {
          const fresh = readEpicLedger(this.store, live.run.id);
          if (fresh && isEpicLedgerV2(fresh)) {
            live.epic = fresh;
            startLedger = fresh;
          }
        }
        const startWave = startLedger.waves[waveIndex];
        // Never re-execute waves that already merged/completed!
        if (startWave.status === "done" || startWave.status === "merged")
          continue;

        // Clean between-wave control boundary: honor graceful `pause-after-wave`
        // requests and `milestoneId`-bound wave breakpoints BEFORE starting the
        // next wave, keeping the next wave cleanly `pending` without retries or seals.
        if (isEpicLedgerV2(startLedger)) {
          const targetMid = startLedger.waves[waveIndex].milestoneId;
          if (startLedger.pauseRequest?.mode === "after-wave") {
            return await this.pauseBetweenWaves(
              live,
              startLedger,
              waveIndex,
              "user-pause",
              "pause-after-wave",
              integration,
            );
          }
          if (startLedger.breakpoints.includes(targetMid)) {
            return await this.pauseBetweenWaves(
              live,
              startLedger,
              waveIndex,
              "breakpoint",
              "breakpoint-hit",
              integration,
            );
          }
        }

        // Bind this wave's effective agreement (supports R1 resumed seal
        // coexisting with R2 Epic contract, with subsequent waves picking up R2).
        let waveBaseProposal = p;
        let waveContract: GoalContract;
        if (isEpicLedgerV2(startLedger)) {
          const targetRev =
            live.resumeCandidate?.seal?.agreementRevision ??
            startLedger.contractRevision;
          const agreement = this.resolveWaveAgreement(
            live,
            startLedger,
            p,
            targetRev,
          );
          const changed = live.activeAgreement?.revision !== agreement.revision;
          live.activeAgreement = agreement;
          if (changed && protectedAssets(live).length)
            delivery.retainUntilRemoved(live.run.id);
          waveBaseProposal = agreement.proposal;
          waveContract = agreement.contract;
        } else {
          waveContract = startLedger.contract;
        }

        const capOverride = isEpicLedgerV2(startLedger)
          ? live.capOverrideWaveIndex === waveIndex
          : Boolean(
              (startWave as WaveRecord).breaker?.reason ===
                "budget-or-wave-cap" &&
                (startWave as WaveRecord).breaker?.resolution?.action ===
                  "resume",
            );

        // Pre-wave PolicyEvaluator check (wave cap, budget cap, pre-existing violation limits).
        const preWaveDetail = isEpicLedgerV2(startLedger)
          ? readWaveDetail(
              this.store,
              live.run.id,
              startLedger.waves[waveIndex].milestoneId,
            )
          : undefined;
        const preTransition = this.policy.evaluateWaveTransition({
          ledger: ledgerWithPendingCost(live, startLedger),
          waveIndex,
          contract: waveContract,
          waveDetail: preWaveDetail,
          capOverride,
        });
        if (!preTransition.approved) {
          return await this.pauseWithBreaker(
            live,
            startLedger,
            waveIndex,
            preTransition.breaker,
            integration,
          );
        }

        // Observe the target branch's latest merged HEAD from Git.
        const observedHead = await this.merge.branchHead(live);
        if (!observedHead) {
          const currentLedger = getLedger();
          const breaker = createCircuitBreaker({
            id: `breaker-w${waveIndex}-branch-gone-${Date.now().toString(36)}`,
            reason: "out-of-contract",
            waveIndex,
            summary: `${completedSummaryPrefix(currentLedger)}Target branch ${currentLedger.targetBranch} no longer exists.`,
            completedWaves: completedWaveIds(currentLedger),
            evidence: [`targetBranch=${currentLedger.targetBranch}`],
          });
          return await this.pauseWithBreaker(
            live,
            currentLedger,
            waveIndex,
            breaker,
            integration,
          );
        }
        const latestHead: string = observedHead;

        // Align the integration worktree & per-wave live state cleanly onto latestHead.
        await this.alignWaveWorktree(
          live,
          integration,
          latestHead,
          baselineResidue,
        );

        let currentAttemptNo = 0;
        {
          const planningLedger = getLedger();
          if (isEpicLedgerV2(planningLedger) && live.activeAgreement) {
            const started = this.startV2WaveAttempt(
              live,
              waveIndex,
              latestHead,
              live.activeAgreement,
              "planning",
            );
            currentAttemptNo = started.attemptNo;
          } else if (!isEpicLedgerV2(planningLedger)) {
            const planningWave = planningLedger.waves[waveIndex];
            planningWave.baseCommit = latestHead;
            planningWave.status = "planning";
            planningWave.startedAt ??= Date.now();
            planningLedger.currentWave = waveIndex;
            planningLedger.status = "active";
            this.persistV1Ledger(planningLedger, live);
          }
        }

        // Load latest completed wave's detail once for context summary (v2).
        let latestDoneDetail: WaveDetailV2 | undefined;
        if (isEpicLedgerV2(getLedger())) {
          const doneWaves = getLedger().waves.filter(
            (w) => w.status === "done",
          );
          const lastDone = doneWaves.at(-1);
          if (lastDone && "milestoneId" in lastDone) {
            try {
              latestDoneDetail = readWaveDetail(
                this.store,
                live.run.id,
                lastDone.milestoneId,
              );
            } catch {
              latestDoneDetail = undefined;
            }
          }
        }

        // Bounded wave execution & retry loop.
        for (;;) {
          this.store.assertRunning(live);
          let waveProposal = buildWaveProposal(
            waveBaseProposal,
            getLedger(),
            waveIndex,
            latestHead,
            waveContract,
            latestDoneDetail,
          );
          if (
            waveContract.spec.trim() &&
            (waveProposal.plan.design.includes("[Global Spec truncated") ||
              waveProposal.plan.design.includes("Global Spec: [Omitted") ||
              waveProposal.plan.design.includes(
                "[Rolling-wave context truncated",
              ))
          ) {
            const fullSpecPath = materializeContractSpecFile(
              live,
              integration,
              waveContract,
            );
            if (fullSpecPath) {
              waveProposal = buildWaveProposal(
                waveBaseProposal,
                getLedger(),
                waveIndex,
                latestHead,
                waveContract,
                latestDoneDetail,
                { fullSpecPath },
              );
            }
          }
          try {
            await withWaveProposal(live, waveProposal, async () => {
              // 1. Plan ONLY current wave's DAG via planner.planRoute.
              live.routing.planned = live.resumeCandidate?.route;
              if (!live.routing.planned)
                await this.planner.planRoute(
                  live,
                  integration,
                  waveProposal,
                  previousFiles,
                );
              const route = live.routing.planned as RoutePlan | undefined;
              if (!route) {
                throw new WorkflowFailure(
                  "failed",
                  `Wave ${waveIndex} planner did not produce a route.`,
                );
              }
              this.store.persist(
                this.store.path(
                  live.run.id,
                  `waves/wave-${waveIndex}.route.json`,
                ),
                route,
              );

              // 2. Deterministic PolicyEvaluator gate on the planned wave.
              const evalLedger = getLedger();
              const planEval = this.policy.evaluateWavePlan({
                contract: waveContract,
                plan: waveProposal.plan,
                route,
                waveIndex,
                completedWaves: completedWaveIds(evalLedger),
                targetBranch: evalLedger.targetBranch,
                spentBudgetUsd: ledgerWithPendingCost(live, evalLedger)
                  .spentBudgetUsd,
                capOverride,
              });
              if (!planEval.approved) {
                throw new PolicyBreakerSignal(planEval.breaker);
              }

              // Preserve completed task evidence on seal recovery. Only a new
              // plan creates new pending tasks.
              if (!live.resumeCandidate) {
                const buildTasks = (
                  prevTasks: readonly WaveTaskLedger[],
                  retries: number,
                ): WaveTaskLedger[] => {
                  const priorTasks =
                    retries > 0
                      ? new Map(prevTasks.map((prev) => [prev.id, prev]))
                      : undefined;
                  return route.tasks.map((task): WaveTaskLedger => {
                    const prev = priorTasks?.get(task.id);
                    return {
                      id: task.id,
                      title: task.title,
                      stage: task.stage ?? 1,
                      after: [...task.after],
                      writeScope: task.writeScope
                        ? {
                            allow: [...task.writeScope.allow],
                            ...(task.writeScope.denyHotspots
                              ? {
                                  denyHotspots: [
                                    ...task.writeScope.denyHotspots,
                                  ],
                                }
                              : {}),
                          }
                        : {
                            allow: [...task.writes],
                            ...(task.denyHotspots
                              ? { denyHotspots: [...task.denyHotspots] }
                              : {}),
                          },
                      ...(task.acceptance
                        ? { acceptance: structuredClone(task.acceptance) }
                        : {}),
                      state: "pending",
                      retries: prev ? prev.retries : 0,
                      scopeViolations: prev ? prev.scopeViolations : 0,
                      evidence: prev ? [...prev.evidence] : [],
                    };
                  });
                };

                const planDigest = hash(canonicalJson(route));
                if (isEpicLedgerV2(evalLedger)) {
                  const wSummary = evalLedger.waves[waveIndex];
                  const detail = ensureWaveDetail(
                    this.store,
                    live.run.id,
                    wSummary.milestoneId,
                    live.waveDetail,
                  );
                  detail.planDigest = planDigest;
                  detail.tasks = buildTasks(detail.tasks, wSummary.retries);
                  saveWaveDetail(this.store, live.run.id, detail, live);
                  wSummary.status = "executing";
                  wSummary.taskCount = detail.tasks.length;
                  wSummary.completedTaskCount = 0;
                } else {
                  const execWave = evalLedger.waves[waveIndex];
                  execWave.planDigest = planDigest;
                  execWave.tasks = buildTasks(execWave.tasks, execWave.retries);
                  execWave.status = "executing";
                  this.persistV1Ledger(evalLedger, live);
                }

                // 4. Execute & verify the current wave.
                live.run.stage = "Implement";
                this.store.save(live);
                await this.planner.assignments(live, integration, waveProposal);
              } else {
                await this.verifyPausedCandidate(
                  live,
                  integration,
                  waveProposal,
                );
              }

              // Re-read live.epic & live.waveDetail so verifierVerdict /
              // scopeViolations / specDispute attached during assignments /
              // verification are preserved and checked.
              const postLedger = getLedger();
              if (isEpicLedgerV2(postLedger)) {
                if (postLedger.waves[waveIndex]) {
                  postLedger.waves[waveIndex].status = "integrating";
                }
              } else {
                postLedger.waves[waveIndex].status = "integrating";
                this.persistV1Ledger(postLedger, live);
              }

              // 5. Post-execution policy check (catches verifier escalation,
              // scope violation counters, or spec disputes attached by Phase B).
              // Skip wave/budget caps here so an already-verified wave lands first;
              // the next wave's preTransition enforces caps before spending more.
              const postEval = this.policy.evaluateWaveTransition({
                ledger: ledgerWithPendingCost(live, getLedger()),
                waveIndex,
                contract: waveContract,
                waveDetail: live.waveDetail,
                capOverride,
                enforceCaps: false,
              });
              if (!postEval.approved) {
                throw new PolicyBreakerSignal(postEval.breaker);
              }

              // 6. Land current wave onto local target branch.
              live.run.stage = "Deliver";
              this.store.save(live);
              await this.lander.land(live, integration, waveProposal);
            });
            break;
          } catch (error) {
            const errLedger = getLedger();
            const waveAlreadyLanded = Boolean(
              live.delivery?.view.integration.status === "applied" &&
                live.delivery.view.integration.after,
            );
            // Quarantine or unknown process closure NEVER converts to paused (T20).
            if (
              this.store.o.owner.state !== "idle" ||
              (error instanceof WorkflowFailure && error.outcome === "unknown")
            ) {
              live.run.mergedCommit ??= latestCompletedWaveCommit(errLedger);
              if (isEpicLedgerV2(errLedger) && currentAttemptNo > 0) {
                const mid = errLedger.waves[waveIndex]?.milestoneId;
                if (mid)
                  this.settleV2AttemptOutcome(
                    live,
                    mid,
                    currentAttemptNo,
                    "failed",
                  );
              }
              throw error;
            }
            // If target branch ALREADY moved, break to protected post-move
            // checkpointing even when terminal Cancel or pause-now fired (T17, T32).
            if (
              waveAlreadyLanded &&
              (live.abort.signal.aborted || isPauseNowAborted(live))
            ) {
              break;
            }
            // Terminal Cancel ALWAYS takes precedence over pause-now (T18).
            if (live.abort.signal.aborted) {
              live.run.mergedCommit ??= latestCompletedWaveCommit(errLedger);
              if (isEpicLedgerV2(errLedger) && currentAttemptNo > 0) {
                const mid = errLedger.waves[waveIndex]?.milestoneId;
                if (mid)
                  this.settleV2AttemptOutcome(
                    live,
                    mid,
                    currentAttemptNo,
                    "canceled",
                  );
              }
              throw error;
            }
            // Mid-wave immediate pause (`pause-now`): converge cleanly without
            // retry penalty, preserving any verified immutable seal (T15, T16).
            // Checked BEFORE `WorkflowFailure("canceled")` because interrupted
            // workers/checks legitimately settle with outcome `"canceled"`.
            if (isEpicLedgerV2(errLedger) && isPauseNowAborted(live)) {
              return await this.pauseMidWave(
                live,
                errLedger,
                waveIndex,
                currentAttemptNo,
                integration,
              );
            }
            if (
              error instanceof WorkflowFailure &&
              (error.outcome === "canceled" || error.outcome === "timeout")
            ) {
              live.run.mergedCommit ??= latestCompletedWaveCommit(errLedger);
              if (isEpicLedgerV2(errLedger) && currentAttemptNo > 0) {
                const mid = errLedger.waves[waveIndex]?.milestoneId;
                if (mid)
                  this.settleV2AttemptOutcome(
                    live,
                    mid,
                    currentAttemptNo,
                    "failed",
                  );
              }
              throw error;
            }
            // A retry cannot resolve competing copies. Keep both checkouts
            // and let the outer asset breaker settle this attempt as paused.
            if (error instanceof AssetRetention) throw error;
            if (error instanceof PolicyBreakerSignal) {
              return await this.pauseWithBreaker(
                live,
                errLedger,
                waveIndex,
                error.breaker,
                integration,
              );
            }
            const structured = extractStructuredEscalation(error);
            if (structured) {
              const breaker = createCircuitBreaker({
                id: `breaker-w${waveIndex}-${structured.reason}-${Date.now().toString(36)}`,
                reason: structured.reason,
                waveIndex,
                taskId: structured.taskId,
                summary: `${completedSummaryPrefix(errLedger)}Wave ${waveIndex} paused (${structured.reason}): ${structured.summary}`,
                completedWaves: completedWaveIds(errLedger),
                evidence: structured.evidence,
              });
              return await this.pauseWithBreaker(
                live,
                errLedger,
                waveIndex,
                breaker,
                integration,
              );
            }
            // Immediate red-line escalations (non-retryable).
            if (
              (error instanceof WorkflowFailure &&
                error.message.startsWith("Route planning blocked:")) ||
              live.resumeCandidate ||
              error instanceof Unlandable ||
              error instanceof ConflictRepair
            ) {
              const breaker = this.classifyExecutionFailure(
                errLedger,
                waveIndex,
                error,
                capOverride,
                waveContract,
                live.waveDetail,
              );
              return await this.pauseWithBreaker(
                live,
                errLedger,
                waveIndex,
                breaker,
                integration,
              );
            }

            // Retryable verification/execution failure: increment retry counter and check PolicyEvaluator.
            if (isEpicLedgerV2(errLedger)) {
              const mid = errLedger.waves[waveIndex].milestoneId;
              const detail = ensureWaveDetail(
                this.store,
                live.run.id,
                mid,
                live.waveDetail,
              );
              for (const task of detail.tasks) {
                const runTask = live.run.tasks?.find((rt) => rt.id === task.id);
                if (runTask?.state === "failed" || task.state === "failed") {
                  task.state = "failed";
                  task.retries += 1;
                }
              }
              if (currentAttemptNo > 0) {
                const entry = [...detail.attemptHistory]
                  .reverse()
                  .find((a) => a.attemptNo === currentAttemptNo);
                if (entry) {
                  entry.outcome = "failed";
                  entry.settledAt = Date.now();
                }
              }
              saveWaveDetail(this.store, live.run.id, detail, live);
              mutateEpic(
                this.store,
                live.run.id,
                { live, contract: waveContract },
                (draft) => {
                  flushPendingCost(live, draft);
                  const target = draft.waves[waveIndex];
                  if (target) target.retries += 1;
                },
              );
            } else {
              const errWave = errLedger.waves[waveIndex];
              errWave.retries += 1;
              for (const task of errWave.tasks) {
                const runTask = live.run.tasks?.find((rt) => rt.id === task.id);
                if (runTask?.state === "failed" || task.state === "failed") {
                  task.state = "failed";
                  task.retries += 1;
                }
              }
              this.persistV1Ledger(errLedger, live);
            }

            const retryEval = this.policy.evaluateWaveTransition({
              ledger: getLedger(),
              waveIndex,
              contract: waveContract,
              waveDetail: live.waveDetail,
              capOverride,
              evidence: [describeError(error)],
            });
            if (!retryEval.approved) {
              return await this.pauseWithBreaker(
                live,
                getLedger(),
                waveIndex,
                retryEval.breaker,
                integration,
              );
            }

            // Retry wave cleanly from latestHead (allocating a fresh monotonic attemptNo on v2!).
            await this.alignWaveWorktree(
              live,
              integration,
              latestHead,
              baselineResidue,
            );
            if (isEpicLedgerV2(getLedger()) && live.activeAgreement) {
              const restarted = this.startV2WaveAttempt(
                live,
                waveIndex,
                latestHead,
                live.activeAgreement,
                "planning",
              );
              currentAttemptNo = restarted.attemptNo;
            }
          }
        }

        // Wave landed on target branch: verify the per-wave landing witness via
        // `delivery.view.integration` (reset to pending/after=null by
        // alignWaveWorktree before each wave) so a prior wave's preserved
        // `live.run.mergedCommit` can never be mistaken for a fresh landing.
        const integrationAfter =
          live.delivery?.view.integration.status === "applied"
            ? live.delivery.view.integration.after
            : null;
        const landedCommit =
          integrationAfter && integrationAfter === live.run.mergedCommit
            ? integrationAfter
            : null;
        if (!landedCommit) throw new ContractError("quarantine");
        const mergedLedger = getLedger();
        // Post-branch-move wave checkpoint runs under protectedSettlement so
        // pause-now or terminal Cancel never orphans a landed commit (T17, T32).
        const checkpointRef = await this.runner.gitStep(
          live,
          this.store.cwd,
          `epic-checkpoint-wave-${waveIndex}`,
          async (runGit) =>
            pinWaveCheckpoint(
              this.store.cwd,
              mergedLedger.epicId,
              waveIndex,
              landedCommit,
              runGit,
            ),
          { protectedSettlement: true },
        );

        const landed = await committedPaths(
          integration,
          latestHead,
          landedCommit,
        );
        for (const path of landed) deliveredAll.add(path);
        if (waveIndex + 1 < mergedLedger.waves.length) {
          previousFiles = [];
          const secrets = this.store.secrets();
          for (const path of landed) {
            if (previousFiles.length === 16) break;
            if (
              Buffer.byteLength(path) <= 160 &&
              workflowBoundary(path) &&
              !path.startsWith(".cadence/") &&
              sanitizeText(path, secrets) === path
            )
              previousFiles.push(path);
          }
        }

        const landedAssets = await assetEvidence(
          live,
          integration,
          this.store,
          landedCommit,
        );
        let waveMilestoneLabel: string;
        if (isEpicLedgerV2(mergedLedger)) {
          const mid = mergedLedger.waves[waveIndex].milestoneId;
          waveMilestoneLabel = mid;
          const detail = ensureWaveDetail(
            this.store,
            live.run.id,
            mid,
            live.waveDetail,
          );
          for (const task of detail.tasks) {
            if (task.state !== "completed") task.state = "completed";
            task.commit ??= landedCommit;
          }
          if (currentAttemptNo > 0) {
            const entry = [...detail.attemptHistory]
              .reverse()
              .find((a) => a.attemptNo === currentAttemptNo);
            if (entry) {
              entry.outcome = "completed";
              entry.settledAt = Date.now();
              entry.checkpointCommit = landedCommit;
            }
          }
          const savedDetail = saveWaveDetail(
            this.store,
            live.run.id,
            detail,
            live,
          );
          live.latestDoneWaveDetail = savedDetail;
          mutateEpic(
            this.store,
            live.run.id,
            { live, contract: waveContract },
            (draft) => {
              flushPendingCost(live, draft);
              const w = draft.waves[waveIndex];
              if (w) {
                w.checkpointCommit = landedCommit;
                w.checkpointRef = checkpointRef;
                w.status = "done";
                w.settledAt = Date.now();
                w.taskCount = savedDetail.tasks.length;
                w.completedTaskCount = savedDetail.tasks.filter(
                  (t) => t.state === "completed",
                ).length;
                if (savedDetail.verifierVerdict) {
                  w.verdictSummary = {
                    verdict: savedDetail.verifierVerdict.verdict,
                    attempt: savedDetail.verifierVerdict.attempt,
                  };
                }
              }
              draft.currentWave = waveIndex + 1;
              draft.sealedCandidate = null;
            },
          );
          // Clear one-wave resume note & cap override once the wave succeeds.
          delete live.resumeNote;
          if (live.capOverrideWaveIndex === waveIndex) {
            delete live.capOverrideWaveIndex;
          }
          // Bound checkpoints.json across 64 waves: once accumulated temp refs
          // exceed a small window, clean them under repo lease without creating
          // a redundant WorkflowStep on every wave.
          if (delivery.confirmedCheckpoints().length >= 8) {
            await delivery.resetWaveCheckpoints({
              deleteCheckpointRefs: async (refs) => {
                const deleted: string[] = [];
                await this.runner.withGitLease(
                  live,
                  async () => {
                    for (const { ref, oid } of refs) {
                      const res = await gitRun(this.store.cwd, [
                        "update-ref",
                        "-d",
                        ref,
                        oid,
                      ]);
                      if (res.code === 0) deleted.push(ref);
                    }
                  },
                  { protectedSettlement: true },
                );
                return deleted;
              },
            });
          }
        } else {
          const mergedWave = mergedLedger.waves[waveIndex];
          mergedWave.checkpointCommit = landedCommit;
          mergedWave.checkpointRef = checkpointRef;
          mergedWave.status = "merged";
          this.persistV1Ledger(mergedLedger, live);

          const doneLedger = getLedger();
          if (!isEpicLedgerV2(doneLedger)) {
            const doneWave = doneLedger.waves[waveIndex];
            waveMilestoneLabel = doneWave.milestoneIds.join(", ");
            for (const task of doneWave.tasks) {
              if (task.state !== "completed") task.state = "completed";
              task.commit ??= landedCommit;
            }
            doneWave.status = "done";
            doneWave.settledAt = Date.now();
            doneLedger.currentWave = waveIndex + 1;
            this.persistV1Ledger(doneLedger, live);
          } else {
            waveMilestoneLabel = "";
          }
        }
        this.runner.checkpoint(
          live,
          `epic-wave-${waveIndex}-done`,
          `Wave ${waveIndex} (${waveMilestoneLabel}) merged at ${landedCommit.slice(0, 12)} (${checkpointRef}).${landedAssets ? `\n${landedAssets}` : ""}`,
        );

        // Post-wave settlement gate: honor terminal Cancel (T32) or pause-now
        // that arrived during uninterruptible landing/checkpointing (T17).
        if (this.store.o.owner.state !== "idle") {
          throw new WorkflowFailure(
            "unknown",
            "Owner left idle state while settling landed wave.",
          );
        }
        if (live.abort.signal.aborted) {
          throw new WorkflowFailure(
            "canceled",
            `Cancellation requested while wave ${waveIndex} was landing; landed commit ${landedCommit.slice(0, 12)} and checkpoint ${checkpointRef} were preserved.`,
          );
        }
        const postDoneLedger = getLedger();
        if (
          isEpicLedgerV2(postDoneLedger) &&
          isPauseNowAborted(live) &&
          waveIndex + 1 < postDoneLedger.waves.length
        ) {
          return await this.pauseBetweenWaves(
            live,
            postDoneLedger,
            waveIndex + 1,
            "user-pause",
            "pause-now",
            integration,
          );
        }
      }

      // All waves completed!
      if (live.abort.signal.aborted) {
        throw new WorkflowFailure(
          "canceled",
          "Cancellation requested before final Epic completion settled.",
        );
      }
      const completedLedger = getLedger();
      const finalPlan = live.activeAgreement?.proposal.plan ?? bootPlan;
      if (isEpicLedgerV2(completedLedger)) {
        mutateEpic(
          this.store,
          live.run.id,
          { live, contract: live.activeAgreement?.contract, saveState: true },
          (draft) => {
            draft.status = "completed";
            draft.activePause = null;
            draft.pauseRequest = null;
            draft.sealedCandidate = null;
            draft.activeExecutionId = null;
          },
        );
      } else {
        completedLedger.status = "completed";
        completedLedger.activeBreaker = null;
        this.persistV1Ledger(completedLedger, live);
      }
      this.store.recordDelivered(live, [...deliveredAll].sort());
      this.store.assertOwnerForSettlement(live);
      await this.cleanupMergedDelivery(live, integration, {
        protectedSettlement: isPauseNowAborted(live),
      });
      this.store.writePrivateReport(
        live,
        finalPlan,
        [...live.delivered].sort(),
        true,
      );
    } catch (error) {
      // Catch pause-now arriving during initial worktree provisioning / baseline
      // checks before entering the wave loop.
      const latest = getLedger();
      if (
        error instanceof AssetRetention &&
        !live.abort.signal.aborted &&
        !isPauseNowAborted(live) &&
        this.store.o.owner.state === "idle"
      ) {
        return await this.pauseWithBreaker(
          live,
          latest,
          latest.currentWave,
          createCircuitBreaker({
            id: `breaker-w${latest.currentWave}-asset-${Date.now().toString(36)}`,
            reason: "conflict-or-scope",
            waveIndex: latest.currentWave,
            summary: error.detail,
            completedWaves: completedWaveIds(latest),
            evidence: ["Stopped before discarding declared output."],
          }),
          integration,
        );
      }
      if (
        !(error instanceof EpicPaused) &&
        isEpicLedgerV2(latest) &&
        isPauseNowAborted(live) &&
        !live.abort.signal.aborted &&
        this.store.o.owner.state === "idle" &&
        !(error instanceof WorkflowFailure && error.outcome === "unknown")
      ) {
        return await this.pauseMidWave(
          live,
          latest,
          Math.min(latest.currentWave, Math.max(0, latest.waves.length - 1)),
          0,
          integration,
        );
      }
      throw error;
    } finally {
      live.run.mergedCommit ??= latestCompletedWaveCommit(getLedger());
    }
  }

  /** Restore only the owner's sealed tree. Fresh verification also handles a
   * moved target through the normal candidate replay and conflict path. */
  private async verifyPausedCandidate(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
  ) {
    const sealed = live.resumeCandidate!;
    const delivery = live.delivery!;
    live.run.stage = "Finish";
    live.run.phase = "verifying";
    live.run.scope = sealed.scope;
    await assertCommittedScope(
      cwd,
      sealed.base,
      sealed.oid,
      this.store.scope(live, p),
    );
    await this.runner.gitStep(
      live,
      cwd,
      "restore-paused-candidate",
      async (git) => {
        await delivery.assertTip();
        await detachedCheckout(live, cwd, this.store, sealed.oid, git);
        if ((await gitHead(cwd)) !== sealed.oid)
          throw new ContractError("stale");
        await delivery.pinCheckpoint(sealed.oid, "delivery", git);
        delivery.restored(sealed.oid, sealed.base);
      },
    );
    for (const path of await committedPaths(cwd, sealed.base, sealed.oid)) {
      live.delivered.add(path);
    }
    const runner = observeRunner(this.store, live, live, cwd, p);
    // For v2 seals, prefer the immutable baseline stored inside waves/seal-*.json
    // so overwrites of acceptance-baseline.json on earlier/later waves never corrupt resume.
    let previous: RecordedBaseline;
    if (sealed.seal?.baseline) {
      const stored = sealed.seal.baseline as RecordedBaseline;
      const recomputed = recordBaseline(
        p.digest,
        stored.runner,
        stored.tests,
        stored.frozenFiles,
      );
      if (
        recomputed.digest !== stored.digest ||
        canonicalJson(stored.runner) !== canonicalJson(runner)
      ) {
        throw new ContractError("stale");
      }
      previous = stored;
    } else {
      previous = readAcceptanceBaseline(
        this.store,
        live.run.id,
        p.digest,
        runner,
        "resume",
      );
    }
    assertInputs(cwd, previous.frozenFiles);
    live.routing.acceptance = recordBaseline(
      p.digest,
      runner,
      previous.tests,
      freezeInputs(cwd, previous.tests),
    );
    this.store.persist(
      this.store.path(live.run.id, "acceptance-baseline.json"),
      live.routing.acceptance,
    );
    await this.verifier.verifyAndRepair(live, cwd, p);
    delete live.resumeCandidate;
  }

  /** Align the integration worktree and per-wave live sub-states cleanly onto
   * `targetHead` without carrying forward stale state or transcripts from an
   * earlier wave or failed attempt. */
  private async alignWaveWorktree(
    live: Live,
    integration: string,
    targetHead: string,
    baselineResidue: ReadonlySet<string>,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");

    // Clean any leftover retained child worktrees from a prior wave/attempt.
    await this.cleanupChildWorktrees(live, integration);
    if (delivery.view.artifacts) {
      delivery.view.artifacts = delivery.view.artifacts.filter(
        (a) => a.state !== "removed",
      );
    }

    const currentHead = await gitHead(integration);
    const currentResidue = await worktreeResidue(integration);
    if (
      currentHead !== targetHead ||
      currentResidue.some((entry) => !baselineResidue.has(entry)) ||
      delivery.candidateBase() !== targetHead
    ) {
      await this.runner.gitStep(
        live,
        integration,
        "wave-align-head",
        async (git) => {
          await guardAssetCleanup(live, integration, this.store, targetHead);
          await git(["checkout", "--force", "--detach", targetHead]);
          await this.store.cleanAddedResidue(
            live,
            integration,
            baselineResidue,
          );
        },
      );
      delivery.moved(targetHead);
    } else if (
      delivery.view.candidate !== null ||
      delivery.view.acceptance !== null
    ) {
      delivery.moved(targetHead);
    }
    delivery.view.binding.target.head = targetHead;
    delivery.view.integration = {
      status: "pending",
      before: targetHead,
      after: null,
      reason: "",
    };

    // Preserve the latest already-merged wave's commit on live.run.mergedCommit
    // (null before any wave lands) while resetting all per-wave in-memory state.
    live.run.mergedCommit = latestCompletedWaveCommit(live.epic);
    live.landing.landed = this.merge.markLane(delivery.view);
    live.landing.ticket = undefined;
    live.landing.merging = undefined;
    live.landing.branchOnly = undefined;
    live.landing.reconciled = undefined;
    live.landing.rules = undefined;
    live.routing.planned = undefined;
    live.routing.acceptance = undefined;
    live.routing.ownerContext = [];
    live.verification.integrationRepair = false;
    live.verification.conflictRepair = false;
    live.verification.accepted = undefined;
    delete live.waveDetail;
    delete live.run.tasks;
    delete live.run.scope;
    delete live.run.verification;
    this.store.save(live);
  }

  private classifyExecutionFailure(
    ledger: EpicLedger,
    waveIndex: number,
    error: unknown,
    capOverride: boolean,
    contract?: GoalContract,
    waveDetail?: WaveDetailV2,
  ): CircuitBreakerRecord {
    const detail = describeError(error);
    if (
      error instanceof WorkflowFailure &&
      error.message.startsWith("Route planning blocked:")
    ) {
      const ev = this.policy.evaluateWaveTransition({
        ledger,
        waveIndex,
        contract,
        waveDetail,
        capOverride,
        outOfContractDetail: error.message,
        evidence: error.step ? [error.step] : [],
      });
      if (!ev.approved) return ev.breaker;
      return createCircuitBreaker({
        id: `breaker-w${waveIndex}-out-of-contract-${Date.now().toString(36)}`,
        reason: "out-of-contract",
        waveIndex,
        summary: `${completedSummaryPrefix(ledger)}${error.message}`,
        completedWaves: completedWaveIds(ledger),
        evidence: error.step ? [error.step] : [error.message],
      });
    }
    if (error instanceof Unlandable || error instanceof ConflictRepair) {
      const ev = this.policy.evaluateWaveTransition({
        ledger,
        waveIndex,
        contract,
        waveDetail,
        capOverride,
        conflictDetail: detail,
      });
      if (!ev.approved) return ev.breaker;
      return createCircuitBreaker({
        id: `breaker-w${waveIndex}-conflict-or-scope-${Date.now().toString(36)}`,
        reason: "conflict-or-scope",
        waveIndex,
        summary: `${completedSummaryPrefix(ledger)}Wave ${waveIndex} hit an unresolvable conflict: ${detail}`,
        completedWaves: completedWaveIds(ledger),
        evidence: [detail],
      });
    }
    return createCircuitBreaker({
      id: `breaker-w${waveIndex}-retry-limit-${Date.now().toString(36)}`,
      reason: "retry-limit",
      waveIndex,
      summary: `${completedSummaryPrefix(ledger)}Wave ${waveIndex} paused after failure: ${detail}`,
      completedWaves: completedWaveIds(ledger),
      evidence: [detail],
    });
  }

  /** Capture an immutable v2 seal file when pausing in `Finish` with a
   * confirmed delivery checkpoint (independent of mutable `run.scope` or
   * `acceptance-baseline.json`). */
  private captureV2SealOnPause(
    live: Live,
    ledger: EpicLedgerV2,
    waveIndex: number,
  ) {
    const d = live.delivery;
    const wave = ledger.waves[waveIndex];
    const agreement = live.activeAgreement;
    if (
      !d ||
      !wave ||
      !agreement ||
      (live.run.stage !== "Finish" && live.run.stage !== "Deliver") ||
      !d.view.candidate ||
      d.view.integration.status !== "pending" ||
      !d.view.workspace?.candidateBase ||
      d.view.candidate === d.view.workspace.candidateBase ||
      d.view.workspace.head !== d.view.candidate
    ) {
      return null;
    }
    const checkpoint = d.lastConfirmedDeliveryCheckpoint();
    if (!checkpoint || checkpoint.oid !== d.view.candidate) return null;
    const attemptNo = Math.max(1, wave.attemptNo);
    const { pointer } = writeSealedCandidate(this.store, live.run.id, {
      milestoneId: wave.milestoneId,
      attemptNo,
      checkpointSeq: checkpoint.seq,
      checkpointRef: checkpoint.ref,
      oid: d.view.candidate,
      base: d.view.workspace.candidateBase,
      agreementRevision: agreement.revision,
      agreementDigest: agreement.agreementDigest,
      contractDigest: agreement.contractDigest,
      scope: [...(live.run.scope ?? [])],
      ...(live.routing.planned ? { route: live.routing.planned } : {}),
      ...(live.routing.acceptance ? { baseline: live.routing.acceptance } : {}),
    });
    return pointer;
  }

  /** Pause cleanly between completed wave `waveIndex - 1` and pending wave
   * `waveIndex` on user graceful pause, post-landing immediate pause, or
   * breakpoint hit. Leaves the next wave strictly `"pending"` with zero
   * retries, zero budget penalty, and no seal. */
  private async pauseBetweenWaves(
    live: Live,
    ledger: EpicLedgerV2,
    waveIndex: number,
    kind: "user-pause" | "breakpoint",
    reason: "pause-after-wave" | "pause-now" | "breakpoint-hit",
    integration: string,
  ): Promise<never> {
    // Between waves, the previous wave is already merged & checkpointed and the
    // next wave has not started — remove the clean integration worktree now so
    // pause/resume cycles never leak detached worktrees across slices.
    if (live.delivery?.view.integration.status === "applied") {
      await this.cleanupMergedDelivery(live, integration, {
        protectedSettlement: isPauseNowAborted(live),
      });
    }
    const wave = ledger.waves[waveIndex];
    const completed = completedWaveIds(ledger);
    const options: PauseState["options"] = completed.length
      ? ["resume", "rollback-wave", "abort"]
      : ["resume", "abort"];
    const summary =
      kind === "breakpoint"
        ? `${completedSummaryPrefix(ledger)}Paused at breakpoint before wave ${waveIndex} (${wave.milestoneId}: ${wave.title}).`
        : reason === "pause-now"
          ? `${completedSummaryPrefix(ledger)}Paused before wave ${waveIndex} (${wave.milestoneId}: ${wave.title}) after completing the in-progress landing.`
          : `${completedSummaryPrefix(ledger)}Paused before wave ${waveIndex} (${wave.milestoneId}: ${wave.title}) per user pause-after-wave request.`;
    const evidence =
      kind === "breakpoint"
        ? [`breakpoint=${wave.milestoneId}`, `nextWave=${waveIndex}`]
        : [
            `pauseRequest=${ledger.pauseRequest?.commandId ?? "user"}`,
            `mode=${reason}`,
            `nextWave=${waveIndex}`,
          ];
    const pauseState = createPauseState({
      id: `${kind === "breakpoint" ? "breakpoint" : "pause"}-w${waveIndex}-${Date.now().toString(36)}`,
      kind,
      reason,
      waveMilestoneId: wave.milestoneId,
      waveIndex,
      summary,
      completedWaves: completed,
      evidence,
      options,
    });
    const updated = mutateEpic(
      this.store,
      live.run.id,
      { live, contract: live.activeAgreement?.contract, saveState: true },
      (draft) => {
        flushPendingCost(live, draft);
        draft.status = "paused";
        draft.currentWave = waveIndex;
        draft.activePause = pauseState;
        draft.pauseRequest = null;
        draft.sealedCandidate = null;
        draft.activeExecutionId = null;
        if (kind === "breakpoint") {
          draft.breakpoints = draft.breakpoints.filter(
            (id) => id !== wave.milestoneId,
          );
        }
        const target = draft.waves[waveIndex];
        if (target && target.status !== "done") {
          target.status = "pending";
        }
      },
    );
    throw new EpicPaused(pauseStateToBreaker(pauseState), updated, pauseState);
  }

  /** Converge cleanly to `paused` after mid-wave `pause-now` once all started
   * workers have closed with confirmed identity. Never increments retries,
   * never grants capOverride, preserves any already-sealed verified candidate,
   * and cleans temporary worktrees without deleting active seal refs. */
  private async pauseMidWave(
    live: Live,
    ledger: EpicLedgerV2,
    waveIndex: number,
    currentAttemptNo: number,
    integration?: string,
  ): Promise<never> {
    if (this.store.o.owner.state !== "idle") {
      throw new WorkflowFailure(
        "unknown",
        "Owner is no longer idle while converging pause-now.",
      );
    }
    if (live.abort.signal.aborted) {
      throw new WorkflowFailure(
        "canceled",
        "Terminal cancellation arrived before pause-now converged.",
      );
    }
    live.run.mergedCommit ??= latestCompletedWaveCommit(ledger);
    const wave = ledger.waves[waveIndex];
    const milestoneId = wave?.milestoneId ?? "m1";
    const sealPointer = this.captureV2SealOnPause(live, ledger, waveIndex);
    if (currentAttemptNo > 0) {
      this.settleV2AttemptOutcome(
        live,
        milestoneId,
        currentAttemptNo,
        "paused",
      );
    }

    // Remove temporary child & interrupted integration worktrees cleanly under
    // protected settlement while keeping any active sealed checkpoint ref pinned.
    // Fall back to `.cadence-retain` only if removal cannot be confirmed.
    let worktreeCleaned = false;
    if (integration && live.delivery?.view.workspace?.state === "ready") {
      try {
        await this.cleanupChildWorktrees(live, integration, {
          protectedSettlement: true,
        });
        worktreeCleaned = await live.delivery.cleanupPausedWorktree(
          async (path) => {
            await this.runner.withGitLease(
              live,
              async () => {
                this.store.assertOwnerForSettlement(live);
                await this.runner.recordGitStep(
                  live,
                  this.store.cwd,
                  "cleanup-paused-worktree",
                  async (git, answer) => {
                    await guardAssetCleanup(
                      live,
                      path,
                      this.store,
                      sealPointer ?? undefined,
                    );
                    this.store.unlinkLinks(live, path);
                    this.store.assertOwnerForSettlement(live);
                    await removeRegisteredWorktree({
                      path,
                      allowedParentRoot: live.delivery!.home,
                      force: true,
                      git,
                      answer,
                    });
                  },
                  undefined,
                  true,
                );
              },
              { protectedSettlement: true },
            );
          },
          {
            retainRef: sealPointer?.checkpointRef ?? null,
            deleteCheckpointRefs: async (refs) => {
              const deleted: string[] = [];
              await this.runner.withGitLease(
                live,
                async () => {
                  for (const { ref, oid } of refs) {
                    const res = await gitRun(this.store.cwd, [
                      "update-ref",
                      "-d",
                      ref,
                      oid,
                    ]);
                    if (res.code === 0) deleted.push(ref);
                  }
                },
                { protectedSettlement: true },
              );
              return deleted;
            },
          },
        );
      } catch {
        worktreeCleaned = false;
      }
      if (!worktreeCleaned) {
        if (live.delivery.view.cleanup.status !== "retained")
          live.delivery.view.cleanup = {
            status: "retained",
            reason:
              "Paused worktree retained because immediate cleanup was not confirmed.",
          };
        const home = dirname(integration);
        const marker = join(home, ".cadence-retain");
        if (
          dirname(home) === this.store.worktreeRoot &&
          safeDirectory(home) &&
          !existsSync(marker)
        ) {
          try {
            writeFileSync(marker, live.run.id, { flag: "wx", mode: 0o600 });
          } catch {
            /* Best-effort retention marker. */
          }
        }
      }
    }

    // Re-check raw owner/abort signals after async cleanup (T18, T20).
    if (this.store.o.owner.state !== "idle") {
      throw new WorkflowFailure(
        "unknown",
        "Owner left idle state during pause-now worktree settlement.",
      );
    }
    if (live.abort.signal.aborted) {
      throw new WorkflowFailure(
        "canceled",
        "Terminal cancellation arrived while settling pause-now.",
      );
    }

    const completed = completedWaveIds(ledger);
    const options: PauseState["options"] = completed.length
      ? ["resume", "rollback-wave", "abort"]
      : ["resume", "abort"];
    const pauseState = createPauseState({
      id: `pause-now-w${waveIndex}-${Date.now().toString(36)}`,
      kind: "user-pause",
      reason: "pause-now",
      waveMilestoneId: milestoneId,
      waveIndex,
      summary: `${completedSummaryPrefix(ledger)}Paused immediately during wave ${waveIndex} (${milestoneId}: ${wave?.title ?? ""}) per user request.${sealPointer ? " Verified candidate seal preserved." : ""}`,
      completedWaves: completed,
      evidence: [
        `pauseRequest=${ledger.pauseRequest?.commandId ?? "user"}`,
        "mode=pause-now",
        ...(sealPointer ? [`seal=${sealPointer.oid.slice(0, 12)}`] : []),
      ],
      options,
    });
    const updated = mutateEpic(
      this.store,
      live.run.id,
      {
        bumpControlRevision: true,
        live,
        contract: live.activeAgreement?.contract,
        saveState: true,
      },
      (draft) => {
        flushPendingCost(live, draft);
        draft.status = "paused";
        draft.currentWave = waveIndex;
        draft.activePause = pauseState;
        draft.pauseRequest = null;
        draft.activeExecutionId = null;
        draft.sealedCandidate = sealPointer;
        const target = draft.waves[waveIndex];
        if (target && target.status !== "done") {
          target.status = currentAttemptNo > 0 ? "paused" : "pending";
        }
      },
    );
    throw new EpicPaused(pauseStateToBreaker(pauseState), updated, pauseState);
  }

  /** Pause retains unreported edits. Settlement releases ownership, not files. */
  private async pauseWithBreaker(
    live: Live,
    ledger: EpicLedger,
    waveIndex: number,
    breaker: CircuitBreakerRecord,
    integration?: string,
    pauseKind: PauseKind = "breaker",
  ): Promise<never> {
    live.run.mergedCommit ??= latestCompletedWaveCommit(ledger);

    // Mark the retained worktree home BEFORE throwing EpicPaused so self-heal
    // never sweeps a paused worktree if the process exits before state.json writes.
    if (integration && live.delivery?.view.workspace?.state === "ready") {
      if (live.delivery.view.cleanup.status !== "retained")
        live.delivery.view.cleanup = {
          status: "retained",
          reason:
            "Paused worktree retained for diagnosis. Resume uses the sealed candidate, not unreported edits.",
        };
      const home = dirname(integration);
      const marker = join(home, ".cadence-retain");
      if (
        dirname(home) === this.store.worktreeRoot &&
        safeDirectory(home) &&
        !existsSync(marker)
      ) {
        try {
          writeFileSync(marker, live.run.id, { flag: "wx", mode: 0o600 });
        } catch {
          /* Best-effort early marker; state.json also marks cleanup retained. */
        }
      }
    }

    if (isEpicLedgerV2(ledger)) {
      const wave = ledger.waves[waveIndex];
      const milestoneId = wave?.milestoneId ?? "m1";
      const pauseState = breakerToPauseState(breaker, milestoneId, pauseKind);
      const sealPointer = this.captureV2SealOnPause(live, ledger, waveIndex);
      if (wave && wave.attemptNo > 0) {
        this.settleV2AttemptOutcome(
          live,
          milestoneId,
          wave.attemptNo,
          "paused",
        );
      }
      const saved = mutateEpic(
        this.store,
        live.run.id,
        {
          bumpControlRevision: true,
          live,
          contract: live.activeAgreement?.contract,
        },
        (draft) => {
          flushPendingCost(live, draft);
          const target = draft.waves[waveIndex];
          if (target && target.status !== "done") {
            target.status =
              pauseKind === "user-pause" || pauseKind === "breakpoint"
                ? "pending"
                : "paused";
          }
          if (target && live.waveDetail?.verifierVerdict) {
            target.verdictSummary = {
              verdict: live.waveDetail.verifierVerdict.verdict,
              attempt: live.waveDetail.verifierVerdict.attempt,
            };
          }
          draft.status = "paused";
          draft.currentWave = waveIndex;
          draft.activeExecutionId = null;
          draft.pauseRequest = null;
          draft.activePause = pauseState;
          if (sealPointer) {
            draft.sealedCandidate = sealPointer;
          }
        },
      );
      throw new EpicPaused(breaker, saved, pauseState);
    }

    const wave: WaveRecord | undefined = ledger.waves[waveIndex];
    if (wave && wave.status !== "done" && wave.status !== "merged") {
      wave.status = "blocked";
      wave.breaker = breaker;
    }
    ledger.status = "blocked";
    ledger.currentWave = waveIndex;
    ledger.activeBreaker = breaker;
    const saved = this.persistV1Ledger(ledger, live);
    throw new EpicPaused(breaker, saved);
  }

  private async cleanupChildWorktrees(
    live: Live,
    _integration: string,
    options: { protectedSettlement?: boolean } = {},
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery?.view.artifacts?.length) return;
    const protectedSettlement = Boolean(options.protectedSettlement);
    for (const artifact of [...delivery.view.artifacts]) {
      if (artifact.state === "removed") continue;
      await delivery.forceRemoveChild(artifact.path, async (path) => {
        await this.runner.withGitLease(
          live,
          async () => {
            if (protectedSettlement) this.store.assertOwnerForSettlement(live);
            else this.store.assertRunning(live);
            await this.runner.recordGitStep(
              live,
              this.store.cwd,
              `cleanup-wave-child-${artifact.id}`,
              async (git, answer) => {
                await guardAssetCleanup(live, path, this.store);
                this.store.unlinkLinks(live, path);
                if (protectedSettlement)
                  this.store.assertOwnerForSettlement(live);
                else this.store.assertRunning(live);
                await removeRegisteredWorktree({
                  path,
                  allowedParentRoot: delivery.home,
                  force: true,
                  git,
                  answer,
                });
              },
              undefined,
              protectedSettlement,
            );
          },
          { protectedSettlement },
        );
      });
    }
  }

  private async cleanupMergedDelivery(
    live: Live,
    integration: string,
    options: { protectedSettlement?: boolean } = {},
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("invalid");
    const protectedSettlement = Boolean(options.protectedSettlement);
    await delivery.cleanup(
      (path, check) =>
        this.runner.withGitLease(
          live,
          async () => {
            if (protectedSettlement) this.store.assertOwnerForSettlement(live);
            else this.store.assertRunning(live);
            await check();
            if (protectedSettlement) this.store.assertOwnerForSettlement(live);
            else this.store.assertRunning(live);
            await this.runner.recordGitStep(
              live,
              this.store.cwd,
              "remove-merged-worktree",
              async (git, answer) => {
                await removeRegisteredWorktree({
                  path,
                  allowedParentRoot: delivery.home,
                  force: false,
                  git,
                  answer,
                });
              },
              undefined,
              protectedSettlement,
            );
          },
          { protectedSettlement },
        ),
      {
        prepareCleanup: async () => {
          await guardAssetCleanup(
            live,
            integration,
            this.store,
            delivery.view.candidate ?? undefined,
          );
          this.store.unlinkLinks(live, integration);
        },
        secrets: () => this.store.secrets(),
        deleteCheckpointRefs: async (refs) => {
          const deleted: string[] = [];
          await this.runner.gitStep(
            live,
            this.store.cwd,
            "cleanup-checkpoint-refs",
            async (git) => {
              for (const { ref, oid } of refs) {
                try {
                  await git(["update-ref", "-d", ref, oid]);
                  deleted.push(ref);
                } catch {
                  /* Retain refs if exact-OID deletion fails. */
                }
              }
            },
            { protectedSettlement },
          );
          return deleted;
        },
      },
    );
    if (delivery.view.cleanup.status === "retained") {
      live.notes.push(
        `Landed; kept the delivery worktree at ${integration}: ${delivery.view.cleanup.reason}`,
      );
    }
  }

  /** Original single-wave implementation path (used both directly for legacy
   * plans and as the 1-Wave degeneration target for single-milestone Epics). */
  async implementSingleWave(
    live: Live,
    p: WorkflowProposal,
    ledger?: EpicLedger,
    capOverride = false,
  ): Promise<void> {
    const plan = p.plan;
    const git = plan.delivery === "local-merge";
    const delivery = live.delivery;
    if (git && !delivery) throw new ContractError("stale");
    const base = delivery?.view.binding.target.head ?? "";
    const integration = delivery?.view.worktreeRoot ?? this.store.cwd;
    if (plan.setup.some((c) => c.placement === "target")) {
      if (git || delivery) throw new ContractError("forbidden");
      await this.runner.setup(live, this.store.cwd, p, "target");
      await this.deps.assertStartable(live, p, "after target setup");
    }
    if (delivery) {
      delivery.prepareHome();
      if (protectedAssets(live).length)
        delivery.retainUntilRemoved(live.run.id);
      await this.runner.gitStep(
        live,
        this.store.cwd,
        "worktree-integration",
        (run) => delivery.create(run),
      );
      await assertWorktree(this.store.cwd, integration);
      await this.store.provisionLinks(live, integration, p, "candidate");
      await this.store.provisionLinks(live, integration, p, "worktree");
    }
    await this.runner.setup(live, integration, p, "candidate");
    await this.runner.setup(live, integration, p);
    const baseline = async () => {
      const checks: WorkflowStep[] = [];
      if (
        (await this.runner.checks(live, integration, plan, true, checks)) !==
        "passed"
      ) {
        const failures = checks.filter(
          (s) => s.status !== "completed" && s.status !== "not-run",
        );
        throw new AttemptFailure(
          "An agreed starting precondition failed before route planning. The fixed acceptance tests have not run.",
          failures.map((s) => s.id),
        );
      }
    };
    await baseline();
    if (git) {
      await this.runner.unchangedHead(integration, base);
      await assertWorkflowScope(
        integration,
        this.store.scope(live, p),
        this.store.confirmedLinks(live, integration),
      );
      if (live.seed)
        await restoreContinuation(this.store, this.runner, live, p);
    }
    live.knowledge.managed = await this.knowledge.storeDeliverable(
      live,
      integration,
    );
    if (git && (plan.parallel || live.run.roleModels?.planning)) {
      if (live.resumeCandidate)
        live.routing.planned = live.resumeCandidate.route;
      else await this.planner.planRoute(live, integration, p);
      if (ledger && live.routing.planned) {
        const latestLedger = live.epic ?? ledger;
        const evalContract = activeContractOf(
          live,
          latestLedger,
          plan.contract,
        );
        const evalResult = this.policy.evaluateWavePlan({
          contract: evalContract,
          plan,
          route: live.routing.planned,
          waveIndex: 0,
          completedWaves: [],
          targetBranch: latestLedger.targetBranch,
          spentBudgetUsd: latestLedger.spentBudgetUsd,
          capOverride,
        });
        if (!evalResult.approved)
          throw new PolicyBreakerSignal(evalResult.breaker);
      }
    }
    if (live.resumeCandidate) {
      await this.verifyPausedCandidate(live, integration, p);
    } else {
      live.run.stage = "Implement";
      this.store.save(live);
      await this.planner.assignments(live, integration, p);
    }
    if (live.epic) {
      const latestLedger = live.epic;
      const evalContract = activeContractOf(live, latestLedger, plan.contract);
      const postLedger = isEpicLedgerV2(latestLedger)
        ? latestLedger
        : this.persistV1Ledger(latestLedger, live);
      const postEval = this.policy.evaluateWaveTransition({
        ledger: postLedger,
        waveIndex: 0,
        contract: evalContract,
        waveDetail: live.waveDetail,
        capOverride,
        enforceCaps: false,
      });
      if (!postEval.approved) {
        throw new PolicyBreakerSignal(postEval.breaker);
      }
    }
    live.run.stage = "Deliver";
    this.store.save(live);
    if (!git) {
      this.store.writePrivateReport(
        live,
        plan,
        [...live.delivered].sort(),
        false,
      );
      return;
    }
    if (!delivery) throw new ContractError("invalid");
    this.store.writePrivateReport(
      live,
      plan,
      [
        ...new Set([
          ...(await committedPaths(
            integration,
            delivery.candidateBase(),
            await delivery.assertTip(),
          )),
          ...(await assertWorkflowScope(
            integration,
            this.store.scope(live, p),
            this.store.confirmedLinks(live, integration),
          )),
        ]),
      ].sort(),
      false,
    );
    // In this run's turn on its target branch, take in whatever the
    // branch gained, verify that exact commit and move the branch to it.
    try {
      await this.lander.land(live, integration, p);
    } catch (error) {
      if (!(await this.lander.deliverOnBranch(live, integration, error)))
        throw error;
      return;
    }
    const candidate = live.run.mergedCommit;
    if (!candidate) throw new ContractError("quarantine");
    // During repair this set tracks edits for the curator. After delivery it
    // describes a commit, not every path a worker ever touched and reverted.
    this.store.recordDelivered(
      live,
      await committedPaths(integration, delivery.candidateBase(), candidate),
    );
    if (live.abort.signal.aborted) {
      throw new WorkflowFailure(
        "canceled",
        "Delivery canceled during landing; landed commit preserved.",
      );
    }
    const landedAssets = await assetEvidence(
      live,
      integration,
      this.store,
      candidate,
    );
    if (landedAssets)
      this.runner.checkpoint(live, "landed-assets", landedAssets);
    await this.cleanupMergedDelivery(live, integration, {
      protectedSettlement: isPauseNowAborted(live),
    });
    this.store.writePrivateReport(live, plan, [...live.delivered].sort(), true);
  }
}
