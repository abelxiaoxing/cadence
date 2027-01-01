/** Persistent conversation workflow coordinator. Clients never own execution. */

import { ContractError } from "./contracts/core.ts";
import {
  type CircuitBreakerRecord,
  type EpicLedger,
  isEpicLedgerV2,
  type PauseState,
} from "./contracts/epic.ts";
import { workflowRoles } from "./contracts/models.ts";
import type { WorkbenchResult } from "./contracts/workbench.ts";
import {
  type WorkflowProposal,
  type WorkflowRequest,
  type WorkflowRun,
  workflowWrites,
} from "./contracts/workflow.ts";
import { HostCapacity } from "./host-capacity.ts";
import type { LandingLog, MergeQueue } from "./merge-queue.ts";
import type { AcceptedWorkResult } from "./owner.ts";
import type { FileSnapshot } from "./private-files.ts";
import { RunEnvironment } from "./run-environment.ts";
import { projectConfig } from "./workflow-derived.ts";
import {
  assertRepository,
  contentsIdentityAsync,
  WorkflowRefusal,
} from "./workflow-git.ts";
import { recordRetainedDelta } from "./workflow-seed.ts";
import { WorkflowCarryOver } from "./workflows/carryover.ts";
import { assertSeedCurrent } from "./workflows/continuation.ts";
import {
  rollbackWave as executeRollbackWave,
  latestCompletedWaveCommit,
  mutateEpic,
  projectStoreEpic,
} from "./workflows/epic-store.ts";
import { WorkflowKnowledge } from "./workflows/knowledge.ts";
import { WorkflowLander } from "./workflows/lander.ts";
import { WorkflowMerge } from "./workflows/merge.ts";
import {
  MAX_PARALLEL_ASSIGNMENTS,
  WorkflowPlanner,
} from "./workflows/planner.ts";
import {
  type AdmittedWorkflowEvent,
  type DeliveryLaneGuard,
  type SettledWorkflowEvent,
  type WorkflowCommandOptions,
  WorkflowQueries,
} from "./workflows/queries.ts";
import { boundChangedFiles } from "./workflows/reader.ts";
import { WorkflowResearch } from "./workflows/research.ts";
import { workerModel } from "./workflows/role-models.ts";
import {
  EpicPaused,
  formatPausedNotice,
  RollingWaveOrchestrator,
} from "./workflows/rolling-wave.ts";
import { WorkflowRunner } from "./workflows/runner.ts";
import { WorkflowStore } from "./workflows/store.ts";
import {
  describeError,
  type Landed,
  type Live,
  type Offer,
  RECORD_BYTES,
  type Taken,
  UnacceptedWorkflowCommand,
  WorkflowFailure,
  type WorkflowOptions,
} from "./workflows/types.ts";
import { WorkflowVerifier } from "./workflows/verifier.ts";

export { UnacceptedWorkflowCommand };

/** Resolve effective maxParallel from `.cadence/config.json#concurrency.maxWorkers`,
 * optional explicit caller override, and optional contract limit. */
export function resolveEffectiveMaxParallel(
  cwd: string,
  options: { override?: number; contractMaxParallel?: number } = {},
): number {
  let configured: number | undefined;
  try {
    configured = projectConfig(cwd).concurrency?.maxWorkers;
  } catch {
    /* Invalid or unreadable .cadence/config.json is validated at admission; fall back here. */
  }
  const candidates = [
    options.override,
    configured,
    options.contractMaxParallel,
  ].filter(
    (n): n is number =>
      typeof n === "number" && Number.isSafeInteger(n) && n >= 1,
  );
  return candidates.length
    ? Math.max(1, Math.min(16, Math.min(...candidates)))
    : MAX_PARALLEL_ASSIGNMENTS;
}

/** Assemble the acyclic workflow collaborator DAG once (shared by Workflows and unit test stacks). */
export function assembleWorkflowCollaborators(
  store: WorkflowStore,
  onExecute: (
    live: Live,
    request: WorkflowRequest,
  ) => Promise<AcceptedWorkResult>,
  options: {
    hostCapacity?: HostCapacity;
    queue?: MergeQueue<Offer, Taken>;
    landings?: LandingLog<Landed>;
    maxParallel?: number;
    assertStartable?: (
      live: Live,
      p: WorkflowProposal,
      stage: string,
    ) => Promise<void>;
  } = {},
) {
  const research = new WorkflowResearch(store);
  const runner = new WorkflowRunner(
    store,
    research,
    options.hostCapacity ?? new HostCapacity(),
  );
  const merge = new WorkflowMerge(
    store,
    runner,
    options.queue,
    options.landings,
  );
  const knowledge = new WorkflowKnowledge(store);
  const verifier = new WorkflowVerifier(store, runner, merge, knowledge);
  const effectiveMaxParallel = resolveEffectiveMaxParallel(store.cwd, {
    override: options.maxParallel ?? store.o?.maxParallel,
  });
  const planner = new WorkflowPlanner(
    store,
    runner,
    verifier,
    effectiveMaxParallel,
  );
  const carryOver = new WorkflowCarryOver(store, runner, merge);
  const lander = new WorkflowLander(store, runner, merge, verifier, carryOver);
  const rollingWave = new RollingWaveOrchestrator({
    store,
    runner,
    merge,
    planner,
    verifier,
    knowledge,
    lander,
    assertStartable: options.assertStartable ?? (async () => {}),
  });
  const queries = new WorkflowQueries(store, research, merge, onExecute);
  return {
    store,
    research,
    runner,
    merge,
    knowledge,
    verifier,
    planner,
    carryOver,
    lander,
    rollingWave,
    queries,
  };
}

export class Workflows {
  readonly store: WorkflowStore;
  readonly research: WorkflowResearch;
  readonly runner: WorkflowRunner;
  readonly merge: WorkflowMerge;
  readonly knowledge: WorkflowKnowledge;
  readonly verifier: WorkflowVerifier;
  readonly planner: WorkflowPlanner;
  readonly carryOver: WorkflowCarryOver;
  readonly lander: WorkflowLander;
  readonly rollingWave: RollingWaveOrchestrator;
  readonly queries: WorkflowQueries;
  /** Runs settled from interrupted live state at this startup, for optional
   * conversation-index repair after ConversationWorkflow initializes. */
  readonly recoveredRuns: readonly { runId: string; conversationId: string }[];

  constructor(private readonly o: WorkflowOptions) {
    const stack = assembleWorkflowCollaborators(
      new WorkflowStore(o),
      (live, request) => this.execute(live, request),
      {
        hostCapacity: o.hostCapacity,
        maxParallel: o.maxParallel,
        assertStartable: (live, proposal, stage) =>
          this.assertStartable(live, proposal, stage),
      },
    );
    this.store = stack.store;
    this.research = stack.research;
    this.runner = stack.runner;
    this.merge = stack.merge;
    this.knowledge = stack.knowledge;
    this.verifier = stack.verifier;
    this.planner = stack.planner;
    this.carryOver = stack.carryOver;
    this.lander = stack.lander;
    this.rollingWave = stack.rollingWave;
    this.queries = stack.queries;
    this.recoveredRuns = this.store.recover();
    this.store.expireBackups();
  }

  proposal(id: string): WorkflowProposal {
    return this.queries.proposal(id);
  }

  setOnAdmitted(handler: (event: AdmittedWorkflowEvent) => void): void {
    this.queries.onAdmitted = handler;
  }

  setOnSettled(handler: (event: SettledWorkflowEvent) => void): void {
    this.queries.onSettled = handler;
  }

  setLaneGuard(guard: DeliveryLaneGuard): void {
    this.queries.laneGuard = guard;
  }

  activity() {
    return this.queries.activity();
  }

  activeRuns(): WorkbenchResult & { kind: "workflow-active" } {
    return this.queries.activeRuns();
  }

  history(
    after: string | null,
    scan?: string,
  ): Extract<
    WorkbenchResult,
    { kind: "workflow-history" | "workflow-history-progress" }
  > {
    return this.queries.history(after, scan);
  }

  closeHistory(): void {
    this.queries.closeHistory();
  }

  join(id: string): Promise<void> {
    return this.queries.join(id);
  }

  view(id: string, before?: number): WorkbenchResult {
    return this.queries.view(id, before);
  }

  transcript(id: string, stepId: string, page?: number): WorkbenchResult {
    return this.queries.transcript(id, stepId, page);
  }

  detail(
    id: string,
    stepId: string,
    page?: number,
    pageSize?: number,
  ): WorkbenchResult {
    return this.queries.detail(id, stepId, page, pageSize);
  }

  agreement(id: string, revision?: number, page?: number): WorkbenchResult {
    return this.queries.agreement(id, revision, page);
  }

  wave(id: string, milestoneId: string): WorkbenchResult {
    return this.queries.wave(id, milestoneId);
  }

  revisions(id: string, page?: number, pageSize?: number): WorkbenchResult {
    return this.queries.revisions(id, page, pageSize);
  }

  amendment(id: string): WorkbenchResult {
    return this.queries.amendment(id);
  }

  command(
    commandId: string,
    epoch: string,
    r: WorkflowRequest,
    options: WorkflowCommandOptions = {},
  ): WorkbenchResult {
    return this.queries.command(commandId, epoch, r, options);
  }

  investigated(id: string): boolean {
    return this.research.investigated(id);
  }

  investigationSummary(id: string) {
    return this.research.investigationSummary(id);
  }

  rollbackWave(runId: string, waveIndex: number): Promise<EpicLedger> {
    return executeRollbackWave(this.store, runId, waveIndex);
  }

  async implement(live: Live, p: WorkflowProposal): Promise<void> {
    await this.rollingWave.run(live, p);
  }

  /** What still has to hold when admitted work starts. An isolated delivery
   * takes its target branch as it finds it; a working-copy delivery edits the
   * exact files the approval observed. */
  async assertStartable(
    live: Live,
    p: WorkflowProposal,
    _stage: string,
  ): Promise<void> {
    this.store.current();
    if (!live.execution.model) throw new ContractError("stale");
    this.o.models.assertCurrent(live.execution.model);
    if (
      p.epoch !== this.o.owner.lease.registration.epoch ||
      p.cwd !== live.execution.cwd
    )
      throw new ContractError("stale");
    if (live.delivery) {
      assertRepository(live.delivery.view.binding.target);
      if (live.seed || p.continuation) assertSeedCurrent(this.store, live, p);
    } else if (
      (await contentsIdentityAsync(this.store.cwd, workflowWrites(p.plan))) !==
      live.declared
    )
      throw new WorkflowRefusal(
        "stale",
        "Declared targets changed between approval and start; nothing was edited.",
      );
  }

  async execute(
    live: Live,
    request: WorkflowRequest,
  ): Promise<AcceptedWorkResult> {
    let failure = "";
    let outcome: WorkflowRun["status"] = "unknown";
    let pausedBreaker: CircuitBreakerRecord | PauseState | undefined;
    let rollbackNote = "";
    try {
      this.store.assertRunning(live);
      if (request.action === "rollback-wave") {
        const rolled = await executeRollbackWave(
          this.store,
          request.runId,
          request.waveIndex,
          {
            signal: live.abort.signal,
            live,
            allowActiveRunId: true,
            ...live.rollback,
          },
        );
        const targetWave = rolled.waves[request.waveIndex];
        live.run.mergedCommit = targetWave?.checkpointCommit ?? null;
        live.run.epic = projectStoreEpic(this.store, rolled, { live });
        rollbackNote = `Rolled back ${rolled.targetBranch} to wave ${request.waveIndex} checkpoint (${targetWave?.checkpointCommit?.slice(0, 12) ?? "unknown"}, ${targetWave?.checkpointRef ?? ""}). Completed waves 0..${request.waveIndex} preserved; waves after ${request.waveIndex} reset to pending.`;
        outcome =
          request.waveIndex + 1 < rolled.waves.length ? "paused" : "completed";
      } else {
        for (const role of workflowRoles)
          if (
            live.run.roleModels?.[role] &&
            (request.action !== "research" || role === "research")
          )
            workerModel(this.store, live, role);
        // Research is readonly and an isolated delivery works beside the
        // checkout: neither holds it. A working-copy delivery edits it in place
        // and holds it for its whole run.
        if (live.proposal?.plan.delivery === "working-copy")
          await this.runner.checkoutAccess(live, true);
        if (live.run.diagnostics) live.run.diagnostics.acquiredAt = Date.now();
        if (live.proposal) {
          await this.assertStartable(live, live.proposal, "start preflight");
          const envPath = this.store.path(live.run.id, "environment.json");
          let environmentFile: FileSnapshot | undefined = this.store.files.read(
            envPath,
            RECORD_BYTES,
          );
          live.environment = new RunEnvironment(
            this.o.coordination.stateHome,
            this.store.cwd,
            (directories) => {
              environmentFile = this.store.write(
                envPath,
                { directories },
                environmentFile,
              );
            },
            () => {
              this.o.owner.lease.assert();
              if (this.o.owner.state !== "idle" || live.abort.signal.aborted)
                throw new ContractError("unavailable");
            },
          );
        }
        live.run.status = "running";
        this.store.save(live);
        if (request.action === "research") {
          await this.research.investigate(live, request, this.runner);
        } else if (live.proposal) await this.implement(live, live.proposal);
        else throw new ContractError("invalid");
        if (this.o.owner.state === "quarantined")
          throw new WorkflowFailure(
            "unknown",
            "Original operation or cleanup settlement is unknown; delivery is not reported as completed.",
          );
        if (live.abort.signal.aborted)
          throw new WorkflowFailure(
            "canceled",
            "Cancellation requested before delivery settled.",
          );
        if (live.run.deviations?.length)
          throw new ContractError("corrupt-selected");
        outcome = "completed";
      }
    } catch (error) {
      if (
        error instanceof EpicPaused &&
        this.o.owner.state === "idle" &&
        !live.abort.signal.aborted
      ) {
        outcome = "paused";
        pausedBreaker = error.pause ?? error.breaker ?? undefined;
        live.epic = error.ledger;
        live.run.epic = projectStoreEpic(this.store, error.ledger, { live });
      } else if (
        live.rollback &&
        error instanceof WorkflowRefusal &&
        this.o.owner.state === "idle" &&
        !live.abort.signal.aborted &&
        (live.rollback.priorStatus === "paused" ||
          live.rollback.priorStatus === "completed")
      ) {
        // Pre-move refusal is not a failed delivery. In particular a paused
        // delivery still owns its lane; only a committed rollback can reopen it.
        outcome = live.rollback.priorStatus;
        rollbackNote = `Rollback refused: ${describeError(error)}`;
      } else {
        outcome =
          this.o.owner.state === "quarantined" ||
          (error instanceof WorkflowFailure && error.outcome === "unknown")
            ? "unknown"
            : live.abort.signal.aborted
              ? "canceled"
              : error instanceof WorkflowFailure &&
                  error.outcome !== "completed"
                ? error.outcome
                : "failed";
        failure = describeError(error);
        const integration = live.run.delivery?.integration;
        if (
          error instanceof WorkflowRefusal &&
          integration?.status === "pending"
        ) {
          integration.status = "blocked";
          integration.reason = this.store.notice(failure);
        }
      }
    } finally {
      live.finishing = true;
      if (live.epic) {
        live.run.mergedCommit ??= latestCompletedWaveCommit(live.epic);
      }
      let retentionNotice = "";
      if (
        live.environment &&
        (outcome === "failed" || outcome === "canceled") &&
        !live.run.mergedCommit &&
        (this.o.owner.state === "idle" || this.o.owner.state === "stopping")
      ) {
        try {
          if (live.delivery?.view.workspace?.state === "ready")
            await recordRetainedDelta(this.store, live);
          else if (live.workingCopyDelta)
            this.store.recordDelivered(live, await live.workingCopyDelta());
        } catch (error) {
          // Only deliberate refusals have public details. Filesystem and parser
          // errors can contain private paths or file contents.
          if (live.delivery) {
            const reason =
              error instanceof WorkflowRefusal
                ? error.detail
                : error instanceof ContractError && error.code === "stale"
                  ? "The retained worktree or its inputs changed."
                  : "The retained worktree could not be safely verified.";
            retentionNotice = "Continuation unavailable. " + reason;
          } else
            retentionNotice =
              "Working-copy changes could not be fully confirmed.";
        }
      }
      if (
        live.delivery &&
        live.environment &&
        (this.o.owner.state === "idle" || this.o.owner.state === "stopping")
      ) {
        try {
          live.delivery.finish();
        } catch {
          this.o.owner.quarantine();
          outcome = "unknown";
        }
      }
      let resources = "";
      if (live.environment) {
        // Keep both the live projection and durable checkpoint nonterminal
        // through asynchronous cleanup. A crash here must recover as unknown.
        live.run.notice = this.store.notice(
          "Finalizing the run's temporary resources; the outcome is not yet settled.",
          failure,
        );
        try {
          this.store.saveSettlement(live);
        } catch {
          this.o.owner.quarantine();
          outcome = "unknown";
          failure = this.store.notice(
            failure,
            "Workflow settlement could not be recorded; temporary resources are retained.",
          );
        }
        try {
          const remove =
            this.o.owner.state === "idle" &&
            (outcome === "completed" || outcome === "paused") &&
            !live.abort.signal.aborted;
          const retained = await live.environment.finish(remove);
          if (retained.length)
            resources = `${remove ? "Temporary resource cleanup unconfirmed" : "Temporary resources retained for diagnosis"}: ${retained.join(", ")}`;
        } catch {
          this.o.owner.quarantine();
          outcome = "unknown";
          resources =
            "Temporary-resource recording did not settle; remaining directories are retained.";
        }
      }
      // Stop/Cancel/quarantine can arrive while the original cleanup awaits.
      // Preserve any actual merge, but never publish the pre-await outcome.
      if (this.o.owner.state === "quarantined") {
        outcome = "unknown";
        failure = this.store.notice(
          failure,
          "Owner settlement is unconfirmed; delivery is not reported as completed.",
        );
      } else if (
        live.abort.signal.aborted &&
        (outcome === "completed" || outcome === "paused")
      ) {
        outcome = "canceled";
        failure = this.store.notice(
          failure,
          "Cancellation requested before finalization settled; actual delivery is preserved.",
        );
      }
      live.run.status = outcome;
      live.run.phase = "finished";
      if (live.epic) {
        if (
          isEpicLedgerV2(live.epic) &&
          (this.o.owner.state === "idle" ||
            this.o.owner.state === "stopping") &&
          (live.epic.activeExecutionId === (live.executionId ?? null) ||
            (outcome === "canceled" && live.epic.status !== "canceled")) &&
          (live.epic.activeExecutionId !== null ||
            (live.pendingCostUsd ?? 0) > 0 ||
            (outcome === "canceled" && live.epic.status !== "canceled") ||
            (outcome === "failed" && live.epic.status !== "failed"))
        ) {
          try {
            const flushDelta = live.pendingCostUsd ?? 0;
            live.pendingCostUsd = 0;
            mutateEpic(
              this.store,
              live.run.id,
              { live, contract: live.activeAgreement?.contract },
              (draft) => {
                if (flushDelta > 0) {
                  draft.spentBudgetUsd = Number(
                    (draft.spentBudgetUsd + flushDelta).toFixed(6),
                  );
                }
                draft.activeExecutionId = null;
                draft.pauseRequest = null;
                if (outcome === "canceled") {
                  draft.status = "canceled";
                  draft.activePause = null;
                } else if (outcome === "failed") {
                  draft.status = "failed";
                }
              },
            );
          } catch {
            /* Preserve honest state settlement even if epic.json CAS sees a newer control change. */
          }
        }
        live.run.epic = projectStoreEpic(this.store, live.epic, { live });
      }
      if (live.run.diagnostics) live.run.diagnostics.settledAt = Date.now();
      const delivered = [...live.delivered].sort();
      if (live.proposal) {
        const summary = boundChangedFiles(delivered, this.store.secrets());
        live.run.changedFiles = summary.changedFiles;
        if (summary.changedFilesTotal !== undefined)
          live.run.changedFilesTotal = summary.changedFilesTotal;
        else delete live.run.changedFilesTotal;
      }
      const integration = live.run.delivery?.integration;
      live.run.notice = this.store.notice(
        // A result that is not on its target branch says so before anything else.
        outcome === "completed" && integration?.status === "branch"
          ? integration.reason
          : "",
        outcome === "paused" && pausedBreaker
          ? formatPausedNotice(pausedBreaker)
          : "",
        rollbackNote,
        failure,
        retentionNotice,
        delivered.length
          ? `${outcome === "completed" ? "Changed files" : "Changed files so far"}: ${delivered.join(", ")}`
          : "",
        ...live.notes,
        resources,
      );
      try {
        this.store.saveSettlement(live);
        if (live.proposal || live.run.modelChanges?.length)
          this.store.writePrivateReport(
            live,
            live.proposal?.plan,
            delivered,
            !!live.run.mergedCommit,
          );
      } catch {
        this.o.owner.quarantine();
        outcome = "unknown";
        live.run.status = outcome;
      }
      if (this.o.owner.state === "idle") live.barrier?.release();
      if (this.o.owner.state === "idle" || this.o.owner.state === "stopping")
        this.merge.leaveTurn(live);
      // Only terminal outcomes start the 30-day WIP backup expiry clock.
      // Paused or unknown runs MUST retain their WIP backups indefinitely.
      if (
        live.delivery &&
        (outcome === "completed" ||
          outcome === "failed" ||
          outcome === "canceled")
      ) {
        this.store.settleBackup(live);
      }
      this.store.active.delete(live.run.id);
      const isDeliveryRun = Boolean(
        live.proposal || live.epic || request.action === "rollback-wave",
      );
      const settledConvId = live.execution?.version?.conversation?.id;
      if (isDeliveryRun) {
        if (outcome === "paused") {
          this.store.trackDeliveryLane(settledConvId, live.run.id);
          if (settledConvId)
            this.queries.laneGuard?.acquire(settledConvId, live.run.id);
        } else {
          this.store.releaseDeliveryLane(settledConvId, live.run.id);
          this.queries.onSettled?.({
            runId: live.run.id,
            conversationId: settledConvId,
            status: outcome,
          });
        }
      }
      this.store.notifyChanged(live);
      // What landed is kept only for runs that are still working.
      if (live.run.delivery)
        this.merge.retainLandings(this.merge.lane(live.run.delivery));
    }
    return {
      status: this.o.owner.state === "quarantined" ? "uncertain" : "settled",
    };
  }
}
