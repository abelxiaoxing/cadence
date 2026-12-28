/** Outer rolling-wave Epic orchestrator: single-engine evolution where
 * single-milestone tasks naturally degenerate to 1 Wave while multi-milestone
 * Epics execute rolling wave-by-wave on the target branch's latest merged HEAD,
 * enforcing PolicyEvaluator and pausing cleanly at the 4-red-line circuit breaker. */
import { sanitizeText } from "../../worker-redaction.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type {
  CircuitBreakerRecord,
  EpicLedger,
  WaveRecord,
  WaveTaskLedger,
} from "../contracts/epic.ts";
import {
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
  worktreeResidue,
} from "../workflow-git.ts";
import { readAcceptanceBaseline } from "../workflow-seed.ts";
import { observeRunner } from "./acceptance.ts";
import { restoreContinuation } from "./continuation.ts";
import {
  createInitialEpicLedger,
  latestCompletedWaveCommit,
  pinWaveCheckpoint,
  saveEpicLedger,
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
  clipBytes,
  describeError,
  type Live,
  Unlandable,
  WorkflowFailure,
} from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

export { latestCompletedWaveCommit };

const ZERO_OID = "0".repeat(40);

/** Thrown when a rolling-wave run hits a circuit breaker and must exit its
 * active loop cleanly with `run.status = "paused"` for user decision/resume. */
export class EpicPaused extends Error {
  constructor(
    readonly breaker: CircuitBreakerRecord,
    readonly ledger: EpicLedger,
  ) {
    super(breaker.summary);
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
  if (plan.delivery !== "local-merge") return false;
  if (plan.continueFrom !== undefined) return false;
  const count = ledger?.waves.length ?? plan.contract?.milestones.length ?? 1;
  return count > 1;
}

/** Whether failures on this delivery pause via the rolling-wave circuit breaker
 * (enabled for spec/epic/multi-wave runs; ordinary legacy 1-wave deliveries
 * retain standard `"failed"` settlement for continuation compatibility). */
export function isEpicCircuitBreakerEnabled(
  plan: WorkflowPlan,
  ledger?: EpicLedger,
): boolean {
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

/** Format a concise, actionable pause notice for `run.notice`. */
export function formatPausedNotice(breaker: CircuitBreakerRecord): string {
  const completed = breaker.completedWaves.length
    ? `Completed waves: [${breaker.completedWaves.join(", ")}]`
    : "Completed waves: none";
  const evidence = breaker.evidence.length
    ? `Evidence: ${breaker.evidence.slice(0, 6).join("; ")}`
    : "";
  const options = `Decisions: ${breaker.options.join(" | ")}`;
  return [
    `Paused at wave ${breaker.waveIndex} (${breaker.reason}, breaker ${breaker.id}).`,
    breaker.summary,
    completed,
    evidence,
    options,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Build a clean, bounded per-wave context containing ONLY the Goal Contract
 * summary, structured Epic/Wave progress ledger, and latest merged HEAD
 * baseline — NEVER previous wave verbose chat transcripts. */
export function buildWaveContext(
  ledger: EpicLedger,
  waveIndex: number,
  baseCommit: string,
): string {
  const { contract } = ledger;
  const wave = ledger.waves[waveIndex];
  const milestoneById = new Map(contract.milestones.map((m) => [m.id, m]));
  const currentMilestones = (wave?.milestoneIds ?? [])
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
  lines.push(
    `Current Wave ${waveIndex} Scope (plan and implement ONLY this wave):`,
  );
  for (const m of currentMilestones) {
    lines.push(`- [${m.id}] ${m.title}: ${m.acceptance}`);
  }
  if (completed.length) {
    lines.push(
      "Completed Waves (already merged onto target branch — DO NOT redo):",
    );
    const latest = completed[completed.length - 1];
    const taskList = latest.tasks
      .filter((t) => t.state === "completed")
      .slice(0, 8)
      .map((t) => `${t.id}:${t.title}`)
      .join(", ");
    lines.push(
      `${completed.length} merged. Latest: Wave ${latest.index} [${latest.milestoneIds.join(", ")}] @ ${latest.checkpointCommit?.slice(0, 12) ?? "merged"}${taskList ? ` — ${taskList}` : ""}`,
    );
  } else {
    lines.push("Completed Waves: none yet.");
  }
  if (upcoming.length) {
    lines.push(
      `${upcoming.length} later wave(s) deferred; next: ${upcoming[0].milestoneIds.join(", ")}.`,
    );
  }
  return clipBytes(lines.join("\n"), 16384);
}

/** Construct a wave-scoped proposal view preserving `p.digest` and all bound
 * checks/builds/links/setup while giving workers clean per-wave context. */
export function buildWaveProposal(
  p: WorkflowProposal,
  ledger: EpicLedger,
  waveIndex: number,
  baseCommit: string,
): WorkflowProposal {
  const wave = ledger.waves[waveIndex];
  const milestoneById = new Map(
    ledger.contract.milestones.map((m) => [m.id, m]),
  );
  const waveMilestones = (wave?.milestoneIds ?? [])
    .map((id) => milestoneById.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  const waveAcceptance = waveMilestones.length
    ? clipBytes(
        waveMilestones
          .map((m) => `[${m.id}] ${m.title}: ${m.acceptance}`)
          .join("\n"),
        4096,
      )
    : p.plan.acceptance;
  const overhead =
    Buffer.byteLength(p.plan.goal, "utf8") +
    Buffer.byteLength(p.plan.decisions ?? "", "utf8") +
    Buffer.byteLength(p.plan.assumptions ?? "", "utf8") +
    Buffer.byteLength(waveAcceptance, "utf8") +
    1024;
  const designBudget = Math.max(1024, WORKFLOW_LIMITS.context - overhead);
  const waveDesign = clipBytes(
    buildWaveContext(ledger, waveIndex, baseCommit),
    designBudget,
  );
  return {
    ...p,
    plan: {
      ...p.plan,
      design: waveDesign,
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

    // Initialize durable EpicLedger on first execution (resumed runs already carry live.epic).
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
      ledger = createInitialEpicLedger({
        runId: live.run.id,
        contract,
        targetBranch,
        baseCommit,
      });
      ledger = this.persistLedger(ledger, live);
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

  private persistLedger(ledger: EpicLedger, live: Live): EpicLedger {
    if (
      live.epic?.spentBudgetUsd !== undefined &&
      (ledger.spentBudgetUsd === undefined ||
        live.epic.spentBudgetUsd > ledger.spentBudgetUsd)
    ) {
      ledger.spentBudgetUsd = live.epic.spentBudgetUsd;
    }
    try {
      return saveEpicLedger(this.store, ledger, live);
    } catch {
      // Minimal unit-test stores may stub file persistence; still keep in-memory ledger in sync.
      live.epic = ledger;
      return ledger;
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
      doneLedger.status = "completed";
      doneLedger.currentWave = doneLedger.waves.length;
      doneLedger.activeBreaker = null;
      this.persistLedger(doneLedger, live);
      return;
    }

    const capOverride =
      initialWave?.breaker?.reason === "budget-or-wave-cap" &&
      initialWave.breaker.resolution?.action === "resume";

    // Pre-execution policy check (enforces local branch, forbidden commands,
    // unauthorized installs, wave/budget caps before any edits).
    const preLedger = getLedger();
    const preCheck = this.policy.evaluateWavePlan({
      contract: preLedger.contract,
      plan: p.plan,
      route: {
        action: "plan",
        reason: "",
        tasks: [
          {
            id: "deliver",
            title:
              preLedger.contract.milestones[0]?.title ??
              p.plan.goal.slice(0, 128),
            instructions: p.plan.goal,
            writes: p.plan.areas?.length ? [...p.plan.areas] : ["README.md"],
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

    {
      const activeLedger = getLedger();
      const activeWave = activeLedger.waves[waveIndex];
      if (activeWave) {
        activeWave.status = "executing";
        activeWave.startedAt ??= Date.now();
        activeLedger.status = "active";
        activeLedger.currentWave = 0;
        this.persistLedger(activeLedger, live);
      }
    }

    try {
      await this.implementSingleWave(live, p, getLedger(), capOverride);
    } catch (error) {
      const currentLedger = getLedger();
      if (
        live.abort.signal.aborted ||
        this.store.o.owner.state !== "idle" ||
        (error instanceof WorkflowFailure &&
          (error.outcome === "canceled" ||
            error.outcome === "unknown" ||
            error.outcome === "timeout"))
      ) {
        throw error;
      }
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
        );
        return await this.pauseWithBreaker(
          live,
          currentLedger,
          waveIndex,
          breaker,
          live.delivery?.view.worktreeRoot,
        );
      }
      if (currentWave) currentWave.status = "blocked";
      currentLedger.status = "failed";
      this.persistLedger(currentLedger, live);
      throw error;
    }

    // Mark Wave 0 completed and pin wave checkpoint ref when merged on local branch.
    const finalLedger = getLedger();
    const finalWave = finalLedger.waves[waveIndex];
    if (finalWave) {
      const merged = live.run.mergedCommit;
      if (git && merged) {
        const checkpointRef = await this.runner.gitStep(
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
        );
        finalWave.checkpointCommit = merged;
        finalWave.checkpointRef = checkpointRef;
        finalWave.status = "merged";
        this.persistLedger(finalLedger, live);
      }
      const settledLedger = getLedger();
      const settledWave = settledLedger.waves[waveIndex];
      if (settledWave) {
        settledWave.status = "done";
        settledWave.settledAt = Date.now();
      }
      settledLedger.currentWave = settledLedger.waves.length;
      settledLedger.status = "completed";
      settledLedger.activeBreaker = null;
      this.persistLedger(settledLedger, live);
      return;
    }
    finalLedger.currentWave = finalLedger.waves.length;
    finalLedger.status = "completed";
    finalLedger.activeBreaker = null;
    this.persistLedger(finalLedger, live);
  }

  /** Multi-wave rolling loop: executes wave `currentWave..N-1` sequentially,
   * reading target branch's latest merged HEAD before each wave, injecting only
   * clean per-wave context, checking PolicyEvaluator, landing each wave, and
   * pinning `refs/cadence/epics/<epicId>/wave-<n>`. */
  private async runMultiWaveEpic(
    live: Live,
    p: WorkflowProposal,
    initialLedger: EpicLedger,
  ): Promise<void> {
    const plan = p.plan;
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const integration = delivery.view.worktreeRoot;
    // Always read live.epic as the single live source of truth so mutations
    // attached by Phase B (verifierVerdict, scopeViolations, specDispute) are
    // preserved across persistLedger() calls and evaluated accurately.
    const getLedger = () => live.epic ?? initialLedger;

    try {
      // Prepare integration worktree once for this active execution slice.
      delivery.prepareHome();
      await this.runner.gitStep(
        live,
        this.store.cwd,
        "worktree-integration",
        (run) => delivery.create(run),
      );
      await assertWorktree(this.store.cwd, integration);
      await this.store.provisionLinks(live, integration, p, "candidate");
      await this.store.provisionLinks(live, integration, p, "worktree");
      await this.runner.setup(live, integration, p, "candidate");
      await this.runner.setup(live, integration, p);

      const baselineSteps: WorkflowStep[] = [];
      if (
        (await this.runner.checks(
          live,
          integration,
          plan,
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
        this.store.scope(live, p),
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
        const startLedger = getLedger();
        const startWave = startLedger.waves[waveIndex];
        // Never re-execute waves that already merged/completed!
        if (startWave.status === "done" || startWave.status === "merged")
          continue;

        const capOverride =
          startWave.breaker?.reason === "budget-or-wave-cap" &&
          startWave.breaker.resolution?.action === "resume";

        // Pre-wave PolicyEvaluator check (wave cap, budget cap, pre-existing violation limits).
        const preTransition = this.policy.evaluateWaveTransition({
          ledger: startLedger,
          waveIndex,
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

        {
          const planningLedger = getLedger();
          const planningWave = planningLedger.waves[waveIndex];
          planningWave.baseCommit = latestHead;
          planningWave.status = "planning";
          planningWave.startedAt ??= Date.now();
          planningLedger.currentWave = waveIndex;
          planningLedger.status = "active";
          this.persistLedger(planningLedger, live);
        }

        // Bounded wave execution & retry loop.
        for (;;) {
          this.store.assertRunning(live);
          const waveProposal = buildWaveProposal(
            p,
            getLedger(),
            waveIndex,
            latestHead,
          );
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
                contract: evalLedger.contract,
                plan: waveProposal.plan,
                route,
                waveIndex,
                completedWaves: completedWaveIds(evalLedger),
                targetBranch: evalLedger.targetBranch,
                spentBudgetUsd: evalLedger.spentBudgetUsd,
                capOverride,
              });
              if (!planEval.approved) {
                throw new PolicyBreakerSignal(planEval.breaker);
              }

              // Preserve completed task evidence on seal recovery. Only a new
              // plan creates new pending tasks.
              const execWave = evalLedger.waves[waveIndex];
              if (!live.resumeCandidate) {
                const priorTasks =
                  execWave.retries > 0
                    ? new Map(execWave.tasks.map((prev) => [prev.id, prev]))
                    : undefined;
                execWave.planDigest = hash(canonicalJson(route));
                execWave.tasks = route.tasks.map((task): WaveTaskLedger => {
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
                                denyHotspots: [...task.writeScope.denyHotspots],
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
                execWave.status = "executing";
                this.persistLedger(evalLedger, live);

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

              // Re-read live.epic so verifierVerdict / scopeViolations / specDispute
              // attached during assignments/verification are preserved and checked.
              const postLedger = getLedger();
              postLedger.waves[waveIndex].status = "integrating";
              this.persistLedger(postLedger, live);

              // 5. Post-execution policy check (catches verifier escalation,
              // scope violation counters, or spec disputes attached by Phase B).
              // Skip wave/budget caps here so an already-verified wave lands first;
              // the next wave's preTransition enforces caps before spending more.
              const postEval = this.policy.evaluateWaveTransition({
                ledger: getLedger(),
                waveIndex,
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
            if (
              live.abort.signal.aborted ||
              this.store.o.owner.state !== "idle" ||
              (error instanceof WorkflowFailure &&
                (error.outcome === "canceled" ||
                  error.outcome === "unknown" ||
                  error.outcome === "timeout"))
            ) {
              live.run.mergedCommit ??= latestCompletedWaveCommit(errLedger);
              throw error;
            }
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
            const errWave = errLedger.waves[waveIndex];
            errWave.retries += 1;
            for (const task of errWave.tasks) {
              const runTask = live.run.tasks?.find((rt) => rt.id === task.id);
              if (runTask?.state === "failed" || task.state === "failed") {
                task.state = "failed";
                task.retries += 1;
              }
            }
            this.persistLedger(errLedger, live);
            const retryEval = this.policy.evaluateWaveTransition({
              ledger: getLedger(),
              waveIndex,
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

            // Retry wave cleanly from latestHead.
            await this.alignWaveWorktree(
              live,
              integration,
              latestHead,
              baselineResidue,
            );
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
        );
        const mergedWave = mergedLedger.waves[waveIndex];
        mergedWave.checkpointCommit = landedCommit;
        mergedWave.checkpointRef = checkpointRef;
        mergedWave.status = "merged";
        this.persistLedger(mergedLedger, live);

        const doneLedger = getLedger();
        const doneWave = doneLedger.waves[waveIndex];
        for (const task of doneWave.tasks) {
          if (task.state !== "completed") task.state = "completed";
          task.commit ??= landedCommit;
        }
        const landed = await committedPaths(
          integration,
          latestHead,
          landedCommit,
        );
        for (const path of landed) deliveredAll.add(path);
        if (waveIndex + 1 < doneLedger.waves.length) {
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
        doneWave.status = "done";
        doneWave.settledAt = Date.now();
        doneLedger.currentWave = waveIndex + 1;
        this.persistLedger(doneLedger, live);
        this.runner.checkpoint(
          live,
          `epic-wave-${waveIndex}-done`,
          `Wave ${waveIndex} (${doneWave.milestoneIds.join(", ")}) merged at ${landedCommit.slice(0, 12)} (${checkpointRef}).`,
        );
      }

      // All waves completed!
      const completedLedger = getLedger();
      completedLedger.status = "completed";
      completedLedger.activeBreaker = null;
      this.persistLedger(completedLedger, live);
      this.store.recordDelivered(live, [...deliveredAll].sort());
      this.store.assertRunning(live);
      await this.cleanupMergedDelivery(live, integration);
      this.store.writePrivateReport(
        live,
        plan,
        [...live.delivered].sort(),
        true,
      );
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
        await git(["checkout", "--detach", sealed.oid]);
        if ((await gitHead(cwd)) !== sealed.oid)
          throw new ContractError("stale");
        await delivery.pinCheckpoint(sealed.oid, "delivery", git);
        delivery.restored(sealed.oid, sealed.base);
      },
    );
    const runner = observeRunner(this.store, live, live, cwd, p);
    const previous = readAcceptanceBaseline(
      this.store,
      live.run.id,
      p.digest,
      runner,
      "resume",
    );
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
          await git(["checkout", "--force", "--detach", targetHead]);
        },
      );
      await this.store.cleanAddedResidue(live, integration, baselineResidue);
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
  ): CircuitBreakerRecord {
    const detail = describeError(error);
    if (
      error instanceof WorkflowFailure &&
      error.message.startsWith("Route planning blocked:")
    ) {
      const ev = this.policy.evaluateWaveTransition({
        ledger,
        waveIndex,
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

  /** Pause retains unreported edits. Settlement releases ownership, not files. */
  private async pauseWithBreaker(
    live: Live,
    ledger: EpicLedger,
    waveIndex: number,
    breaker: CircuitBreakerRecord,
    integration?: string,
  ): Promise<never> {
    const wave: WaveRecord | undefined = ledger.waves[waveIndex];
    if (wave && wave.status !== "done" && wave.status !== "merged") {
      wave.status = "blocked";
      wave.breaker = breaker;
    }
    ledger.status = "blocked";
    ledger.currentWave = waveIndex;
    ledger.activeBreaker = breaker;
    live.run.mergedCommit ??= latestCompletedWaveCommit(ledger);
    const saved = this.persistLedger(ledger, live);

    if (integration && live.delivery?.view.workspace?.state === "ready") {
      live.delivery.view.cleanup = {
        status: "retained",
        reason:
          "Paused worktree retained for diagnosis. Resume uses the sealed candidate, not unreported edits.",
      };
    }

    throw new EpicPaused(breaker, saved);
  }

  private async cleanupChildWorktrees(
    live: Live,
    _integration: string,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery?.view.artifacts?.length) return;
    for (const artifact of [...delivery.view.artifacts]) {
      if (artifact.state === "removed") continue;
      await delivery.forceRemoveChild(
        artifact.path,
        async (path) => {
          await this.runner.withGitLease(live, async () => {
            await this.runner.recordGitStep(
              live,
              this.store.cwd,
              `cleanup-wave-child-${artifact.id}`,
              async (git) => {
                await git(["worktree", "remove", "--force", path]);
              },
            );
          });
        },
        {
          prepareCleanup: () => this.store.unlinkLinks(live, artifact.path),
        },
      );
    }
  }

  private async cleanupMergedDelivery(
    live: Live,
    integration: string,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("invalid");
    await delivery.cleanup(
      (path, check) =>
        this.runner.withGitLease(live, async () => {
          this.store.assertRunning(live);
          await check();
          this.store.assertRunning(live);
          await this.runner.recordGitStep(
            live,
            this.store.cwd,
            "remove-merged-worktree",
            async (git) => {
              await git(["worktree", "remove", path]);
            },
          );
        }),
      {
        prepareCleanup: () => this.store.unlinkLinks(live, integration),
        secrets: () => this.store.secrets(),
        deleteCheckpointRefs: async (refs) => {
          const deleted: string[] = [];
          await this.runner.gitStep(
            live,
            this.store.cwd,
            "cleanup-checkpoint-refs",
            async (git) => {
              for (const { ref, oid } of refs) {
                await git(["update-ref", "-d", ref, oid]);
                deleted.push(ref);
              }
            },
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
        const evalResult = this.policy.evaluateWavePlan({
          contract: latestLedger.contract,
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
      const postLedger = this.persistLedger(live.epic, live);
      const postEval = this.policy.evaluateWaveTransition({
        ledger: postLedger,
        waveIndex: 0,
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
    this.store.assertRunning(live);
    await this.cleanupMergedDelivery(live, integration);
    this.store.writePrivateReport(live, plan, [...live.delivered].sort(), true);
  }
}
