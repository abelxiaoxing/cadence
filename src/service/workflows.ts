/** Persistent conversation workflow coordinator. Clients never own execution. */

import { ContractError } from "./contracts/core.ts";
import type { ChoiceVersion } from "./contracts/models.ts";
import { workflowRoles } from "./contracts/models.ts";
import type { WorkbenchResult } from "./contracts/workbench.ts";
import {
  type WorkflowProposal,
  type WorkflowRequest,
  type WorkflowRun,
  type WorkflowStep,
  workflowWrites,
} from "./contracts/workflow.ts";
import { HostCapacity } from "./host-capacity.ts";
import type { LandingLog, MergeQueue } from "./merge-queue.ts";
import type { AcceptedWorkResult } from "./owner.ts";
import type { FileSnapshot } from "./private-files.ts";
import { RunEnvironment } from "./run-environment.ts";
import { AcceptanceInputError } from "./workflow-acceptance.ts";
import { AttemptFailure } from "./workflow-controller.ts";
import {
  assertRepository,
  assertWorkflowScope,
  assertWorktree,
  committedPaths,
  contentsIdentityAsync,
  WorkflowRefusal,
} from "./workflow-git.ts";
import { assertBaseline, prepareAcceptance } from "./workflows/acceptance.ts";
import { WorkflowCarryOver } from "./workflows/carryover.ts";
import { WorkflowKnowledge } from "./workflows/knowledge.ts";
import { WorkflowLander } from "./workflows/lander.ts";
import { WorkflowMerge } from "./workflows/merge.ts";
import { WorkflowPlanner } from "./workflows/planner.ts";
import { polish } from "./workflows/quality.ts";
import {
  type WorkflowCommandOptions,
  WorkflowQueries,
} from "./workflows/queries.ts";
import { WorkflowResearch } from "./workflows/research.ts";
import { workerModel } from "./workflows/role-models.ts";
import { WorkflowRunner } from "./workflows/runner.ts";
import { WorkflowStore } from "./workflows/store.ts";
import {
  describeError,
  type Landed,
  type Live,
  type Offer,
  type Taken,
  UnacceptedWorkflowCommand,
  WorkflowFailure,
  type WorkflowOptions,
} from "./workflows/types.ts";
import { WorkflowVerifier } from "./workflows/verifier.ts";

export { UnacceptedWorkflowCommand };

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
  const knowledge = new WorkflowKnowledge(store, runner);
  const verifier = new WorkflowVerifier(store, runner, merge, knowledge);
  const planner = new WorkflowPlanner(store, runner, research, verifier);
  const carryOver = new WorkflowCarryOver(store, runner, merge, verifier);
  const lander = new WorkflowLander(store, runner, merge, verifier, carryOver);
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
  readonly queries: WorkflowQueries;

  constructor(private readonly o: WorkflowOptions) {
    const stack = assembleWorkflowCollaborators(
      new WorkflowStore(o),
      (live, request) => this.execute(live, request),
      { hostCapacity: o.hostCapacity },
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
    this.queries = stack.queries;
    this.store.recover();
    this.store.expireBackups();
  }

  proposal(id: string): WorkflowProposal {
    return this.queries.proposal(id);
  }

  revalidate(
    commandId: string,
    previous: WorkflowProposal,
    model: ChoiceVersion,
  ): WorkflowProposal {
    return this.queries.revalidate(commandId, previous, model);
  }

  hasGrant(
    token: string,
    proposalId: string,
    digest: string,
    now: number,
  ): boolean {
    return this.queries.hasGrant(token, proposalId, digest, now);
  }

  discardGrant(grant: string): void {
    this.queries.discardGrant(grant);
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

  transcript(id: string, stepId: string): WorkbenchResult {
    return this.queries.transcript(id, stepId);
  }

  detail(id: string, stepId: string): WorkbenchResult {
    return this.queries.detail(id, stepId);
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

  async implement(live: Live, p: WorkflowProposal): Promise<void> {
    const plan = p.plan;
    const git = plan.delivery === "local-merge";
    const delivery = live.delivery;
    if (git && !delivery) throw new ContractError("stale");
    const base = delivery?.view.binding.target.head ?? "";
    const integration = delivery?.view.worktreeRoot ?? this.store.cwd;
    const runGate = this.verifier.runGate.bind(this.verifier);

    if (plan.setup.some((c) => c.placement === "target")) {
      if (git || delivery) throw new ContractError("forbidden");
      await this.runner.setup(live, this.store.cwd, p, runGate, "target");
      await this.assertStartable(live, p, "after target setup");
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
    await this.runner.setup(live, integration, p, runGate, "candidate");
    await this.runner.setup(live, integration, p, runGate);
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
    }
    try {
      await this.planner.planRoute(live, integration, p);
      await prepareAcceptance(this.store, this.verifier, live, integration, p);
      if (delivery) {
        await this.runner.commit(
          live,
          integration,
          this.store.scope(live, p),
          "Cadence: fixed acceptance baseline",
          await delivery.assertTip(),
          "acceptance-baseline",
        );
        assertBaseline(this.store, live, integration, p);
        this.store.write(
          this.store.path(live.run.id, "acceptance-checkpoint.json"),
          {
            candidate: await delivery.assertTip(),
            baseline: live.routing.acceptance!.digest,
          },
        );
      }
      live.run.stage = "Implement";
      await this.planner.assignments(live, integration, p);
      live.run.stage = "Finish";
      live.run.phase = "verifying";
      this.store.save(live);
      await this.verifier.verifyBehavior(live, integration, p);
      await this.finishCandidate(live, integration, p);
    } finally {
      await this.runner.releaseEngineer(live);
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
    if (delivery.view.cleanup.status === "retained")
      live.notes.push(
        `Landed; kept the delivery worktree at ${integration}: ${delivery.view.cleanup.reason}`,
      );
    this.store.writePrivateReport(live, plan, [...live.delivered].sort(), true);
  }

  private async finishCandidate(live: Live, cwd: string, p: WorkflowProposal) {
    const checkpoint = live.verification.c0Checks;
    const restore = await polish(
      this.store,
      this.runner,
      this.verifier,
      live,
      cwd,
      p,
    );
    if (live.run.roleModels?.knowledge) await this.runner.releaseEngineer(live);
    await this.knowledge.learn(live, cwd, p, this.verifier);
    if (restore) {
      try {
        await this.verifier.verificationRound(live, cwd, p);
        return;
      } catch (error) {
        if (
          !(
            error instanceof AttemptFailure ||
            error instanceof AcceptanceInputError
          ) ||
          live.abort.signal.aborted
        )
          throw error;
        const restored = await restore();
        if (!restored && !(error instanceof AttemptFailure)) throw error;
        await this.verifier.verifyAndRepair(
          live,
          cwd,
          p,
          undefined,
          !restored && error instanceof AttemptFailure ? error : undefined,
        );
        return;
      }
    }
    await this.verifier.verifyAndRepair(live, cwd, p, checkpoint);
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
    if (live.delivery) assertRepository(live.delivery.view.binding.target);
    else if (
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
    try {
      this.store.assertRunning(live);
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
        let environmentFile: FileSnapshot | undefined;
        live.environment = new RunEnvironment(
          this.o.coordination.stateHome,
          this.store.cwd,
          (directories) => {
            environmentFile = this.store.write(
              this.store.path(live.run.id, "environment.json"),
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
    } catch (error) {
      outcome =
        this.o.owner.state === "quarantined"
          ? "unknown"
          : live.abort.signal.aborted
            ? "canceled"
            : error instanceof WorkflowFailure && error.outcome !== "completed"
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
    } finally {
      live.finishing = true;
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
          const retained = await live.environment.finish(
            this.o.owner.state === "idle" &&
              outcome === "completed" &&
              !live.abort.signal.aborted,
          );
          if (retained.length)
            resources = `Temporary resource paths retained or unconfirmed: ${retained.join(", ")}`;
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
      } else if (live.abort.signal.aborted && outcome === "completed") {
        outcome = "canceled";
        failure = this.store.notice(
          failure,
          "Cancellation requested before finalization settled; actual delivery is preserved.",
        );
      }
      live.run.status = outcome;
      live.run.phase = "finished";
      if (live.run.diagnostics) live.run.diagnostics.settledAt = Date.now();
      const delivered = [...live.delivered].sort();
      const integration = live.run.delivery?.integration;
      live.run.notice = this.store.notice(
        // A result that is not on its target branch says so before anything else.
        outcome === "completed" && integration?.status === "branch"
          ? integration.reason
          : "",
        failure,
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
        live.run.status = "unknown";
      }
      if (this.o.owner.state === "idle") live.barrier?.release();
      if (this.o.owner.state === "idle" || this.o.owner.state === "stopping")
        this.merge.leaveTurn(live);
      if (live.delivery) this.store.settleBackup(live);
      this.store.active.delete(live.run.id);
      // What landed is kept only for runs that are still working.
      if (live.run.delivery)
        this.merge.retainLandings(this.merge.lane(live.run.delivery));
    }
    return {
      status: this.o.owner.state === "quarantined" ? "uncertain" : "settled",
    };
  }
}
