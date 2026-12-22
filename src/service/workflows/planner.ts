/** A planner selects a DAG only. Each independent tree has its own witnesses. */
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import {
  scopeEncodedBytes,
  WORKFLOW_LIMITS,
  type WorkflowProposal,
  type WorkflowTask,
  type WorkflowTaskState,
  workflowBuildPaths,
  workflowCovers,
  workflowOrder,
} from "../contracts/workflow.ts";
import {
  assertInputs,
  type RecordedBaseline,
  recordBaseline,
} from "../workflow-acceptance.ts";
import { decodeRoutePlan, InvalidRoute } from "../workflow-controller.ts";
import {
  assertWorkflowCommit,
  assertWorkflowScope,
  gitHead,
  gitRun,
  gitText,
  sourceIdentityAsync,
  WorkflowRefusal,
} from "../workflow-git.ts";
import { assertBaseline, observeRunner } from "./acceptance.ts";
import { type AssignmentReceipt, runEngineer } from "./recovery.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import { type Live, WorkflowFailure } from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

export const MAX_PARALLEL_ASSIGNMENTS = 4;
const intersects = (a: string[], b: string[]) =>
  a.some((path) => workflowCovers(b, path)) ||
  b.some((path) => workflowCovers(a, path));
export class WorkflowPlanner {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
    private readonly verifier: WorkflowVerifier,
    private readonly maxParallel = MAX_PARALLEL_ASSIGNMENTS,
  ) {}
  async planRoute(live: Live, integration: string, p: WorkflowProposal) {
    const { plan } = p;
    live.run.phase = "planning";
    this.store.save(live);
    const reserved = [
      ...(plan.links ?? []).map((l) => l.path),
      ...workflowBuildPaths(plan.build ?? []),
    ];
    const validate = async (text: string, secrets: readonly string[]) => {
      this.store.assertRunning(live);
      const route = decodeRoutePlan(text, {
        secrets,
        agreementDocuments: plan.documents,
        buildOutputs: reserved,
      });
      if (route.action === "blocked") return route;
      const writes = route.tasks.flatMap((t) => t.writes);
      if (intersects(writes, reserved))
        throw new InvalidRoute(
          "tasks.writes: exclude managed links and generated outputs",
        );
      const ignored = await gitRun(integration, [
        "check-ignore",
        "--",
        ...writes,
      ]);
      if (ignored.code === 0)
        throw new InvalidRoute(
          "tasks.writes: ignored paths cannot be delivered: " +
            ignored.stdout.trim(),
        );
      if (ignored.code !== 1) throw new ContractError("unavailable");
      return route;
    };
    const prompt = this.runner.boundedPrompt(
      "Plan the execution route for this approved delivery agreement. Include test, fixture and document paths in each parallel write scope. Use after for dependencies. A single task is fine.\n" +
        JSON.stringify({
          areas: plan.areas,
          documents: plan.documents,
          checks: plan.checks,
          testFile: plan.testFile,
          testFiles: plan.testFiles,
          reserved,
        }),
      "",
    );
    const { step, result } = await this.runner.worker(
      live,
      integration,
      "route-plan",
      prompt,
      true,
      p.model,
      undefined,
      "planning",
      undefined,
      async (text, secrets) => {
        try {
          await validate(text, secrets);
          return null;
        } catch (e) {
          if (e instanceof InvalidRoute) return e.message;
          throw e;
        }
      },
    );
    this.runner.success(result, step);
    const route = await validate(result.text, this.store.secrets());
    if (route.action === "blocked") {
      step.status = "blocked";
      step.text = route.reason;
      this.store.save(live);
      throw new WorkflowFailure(
        "failed",
        "Route planning blocked: " + route.reason,
        step.id,
      );
    }
    live.routing.planned = route;
    this.store.write(this.store.path(live.run.id, "route.json"), route);
    this.store.save(live);
  }
  async assignments(live: Live, cwd: string, p: WorkflowProposal) {
    const tasks = workflowOrder(live.routing.planned?.tasks ?? []);
    const { delivery } = live;
    live.run.phase = "implementing";
    if (!delivery || tasks.length <= 1) {
      await runEngineer(this.store, this.runner, this.verifier, live, cwd, p, {
        task: tasks[0],
      });
      return;
    }
    const runner = observeRunner(this.store, live, live, cwd, p);
    const plannedScope = [...new Set(tasks.flatMap((t) => t.writes))];
    const plannedScopeBytes = scopeEncodedBytes(plannedScope);
    if (
      plannedScope.length > WORKFLOW_LIMITS.scope ||
      plannedScopeBytes > WORKFLOW_LIMITS.scopeBytes
    )
      throw new WorkflowRefusal(
        "invalid",
        `Planned write scope (${plannedScope.length} files, ${plannedScopeBytes} bytes) exceeds delivery scope limit (${WORKFLOW_LIMITS.scope} files / ${WORKFLOW_LIMITS.scopeBytes} bytes).`,
      );
    live.run.scope = plannedScope;
    const states: WorkflowTaskState[] = tasks.map(({ id, title, after }) => ({
      id,
      title,
      after,
      state: "queued",
    }));
    live.run.tasks = states;
    const mark = (id: string, state: WorkflowTaskState["state"]) => {
      states.find((s) => s.id === id)!.state = state;
      this.store.save(live);
    };
    const done = new Map<
      string,
      { summary: string; stat: string; fixed: RecordedBaseline }
    >();
    // Advance alongside HEAD inside the same Git lease. `done` is for scheduling:
    // child cleanup may still be pending after its commit has been integrated.
    const integrated = { frozen: {} as Record<string, string> };
    const pending = new Set(tasks);
    const running = new Map<WorkflowTask, Promise<void>>();
    let failure: { error: unknown } | undefined;
    const integrate = async (task: WorkflowTask) => {
      const child = delivery.childPath(task.id);
      const upstream = task.after
        .map((id) => {
          const entry = done.get(id)!;
          return `Upstream ${id} (already integrated): ${entry.summary}\n${entry.stat}`;
        })
        .join("\n");
      const inheritedFrozen = await this.runner.gitStep(
        live,
        this.store.cwd,
        `worktree-${task.id}`,
        async (git) => {
          await delivery.createChild(task.id, git);
          return integrated.frozen;
        },
      );
      await this.store.provisionLinks(live, child, p, "worktree");
      await this.runner.setup(live, child, p);
      const receipt = await runEngineer(
        this.store,
        this.runner,
        this.verifier,
        live,
        child,
        p,
        { task, upstream, inheritedFrozen },
      );
      if (failure) {
        mark(task.id, "queued");
        return;
      }
      if (canonicalJson(receipt.fixed.runner) !== canonicalJson(runner))
        throw new Error("Assignment runner differs from integration");
      const stat = await this.integrateChild(
        live,
        cwd,
        child,
        task,
        receipt,
        inheritedFrozen,
        integrated,
      );
      done.set(task.id, {
        stat,
        fixed: receipt.fixed,
        summary: receipt.summary,
      });
      mark(task.id, "completed");
    };
    // Launch only ready, mutually disjoint work. Join every original on failure.
    try {
      while (!failure && pending.size) {
        for (const task of pending) {
          if (running.size >= this.maxParallel) break;
          if (
            task.after.some((id) => !done.has(id)) ||
            [...running.keys()].some((other) =>
              intersects(other.writes, task.writes),
            )
          )
            continue;
          this.store.assertRunning(live);
          mark(task.id, "running");
          pending.delete(task);
          running.set(
            task,
            integrate(task)
              .catch((error) => {
                failure ??= { error };
                mark(task.id, "failed");
              })
              .finally(() => running.delete(task)),
          );
        }
        if (!running.size) throw new ContractError("stale");
        await Promise.race(running.values());
      }
    } finally {
      await Promise.allSettled([...running.values()]);
    }
    if (failure) throw failure.error;
    const tests = new Set<string>(),
      red: string[] = [];
    for (const { id } of tasks) {
      const { fixed } = done.get(id)!;
      for (const file of fixed.tests) tests.add(file);
      if (fixed.redExcerpt) red.push(fixed.redExcerpt);
    }
    live.routing.acceptance = recordBaseline(
      p.digest,
      runner,
      [...tests],
      integrated.frozen,
      diagnosticText(red.join("\n"), 4096, this.store.secrets()),
    );
    assertBaseline(this.store, live, cwd, p);
    this.store.write(
      this.store.path(live.run.id, "acceptance-baseline.json"),
      live.routing.acceptance,
    );
    live.run.stage = "Finish";
    this.store.save(live);
    await this.verifier.verifyAndRepair(live, cwd, p);
  }
  private async integrateChild(
    live: Live,
    cwd: string,
    child: string,
    task: WorkflowTask,
    receipt: AssignmentReceipt,
    inheritedFrozen: Record<string, string>,
    integrated: { frozen: Record<string, string> },
  ) {
    const delivery = live.delivery!;
    const base = await delivery.assertTip(child);
    const commit = await this.runner.commit(
      live,
      child,
      task.writes,
      `Cadence: assignment ${task.id}`,
      base,
      `commit-${task.id}`,
    );
    if (
      receipt.source !==
      (await sourceIdentityAsync(child, receipt.scope, live.abort.signal))
    )
      throw new ContractError("stale");
    assertInputs(child, inheritedFrozen);
    assertBaseline(
      this.store,
      live,
      child,
      live.proposal!,
      live,
      receipt.fixed,
    );
    const stat = commit
      ? diagnosticText(
          await gitText(child, ["diff", "--stat", base, commit, "--"]),
          2048,
          this.store.secrets(),
        )
      : "No changed files";
    await this.runner.gitStep(
      live,
      cwd,
      `integrate-${task.id}`,
      async (git) => {
        const before = await delivery.assertTip();
        for (const [file, digest] of Object.entries(
          receipt.fixed.frozenFiles,
        )) {
          if (
            Object.hasOwn(integrated.frozen, file) &&
            integrated.frozen[file] !== digest
          )
            throw new Error(`Conflicting frozen input: ${file}`);
        }
        await assertWorkflowScope(
          cwd,
          [],
          this.store.confirmedLinks(live, cwd),
        );
        if (commit) {
          await git(["cherry-pick", "--no-edit", commit]);
          const picked = await gitHead(cwd);
          await assertWorkflowCommit(cwd, before, picked, task.writes);
          delivery.update(picked);
          delivery.applied(child, picked);
          await delivery.pinCheckpoint(picked, "dev", git, cwd);
        } else delivery.applied(child, before);
        integrated.frozen = {
          ...integrated.frozen,
          ...receipt.fixed.frozenFiles,
        };
        assertInputs(cwd, integrated.frozen);
      },
    );
    await delivery.removeChild(
      child,
      (path, check) =>
        this.runner.gitStep(
          live,
          cwd,
          `worktree-remove-${task.id}`,
          async (git) => {
            await check();
            await git(["worktree", "remove", path]);
          },
        ),
      {
        prepareCleanup: () => this.store.unlinkLinks(live, child),
        secrets: () => this.store.secrets(),
      },
    );
    return stat;
  }
}
