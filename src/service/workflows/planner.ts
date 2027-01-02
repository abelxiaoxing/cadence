/** A planner selects a DAG only. Each independent tree has its own witnesses. */
import { existsSync } from "node:fs";
import { buildWaveRoutePrompt } from "../../route-session.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import {
  DEFAULT_EPIC_LIMITS,
  isEpicLedgerV2,
  projectEpicLedger,
  type WaveStatus,
  type WaveStatusV2,
  type WaveTaskLedger,
  type WriteScope,
} from "../contracts/epic.ts";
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
  removeRegisteredWorktree,
  sourceIdentityAsync,
  WorkflowRefusal,
} from "../workflow-git.ts";
import { assertBaseline, observeRunner } from "./acceptance.ts";
import { assetEvidence, guardAssetCleanup } from "./asset-evidence.ts";
import {
  ensureWaveDetail,
  projectStoreEpic,
  saveWaveDetail,
} from "./epic-store.ts";
import { shouldRunIndependentVerifier } from "./independent-verifier.ts";
import { type AssignmentReceipt, runEngineer } from "./recovery.ts";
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
import type { WorkflowVerifier } from "./verifier.ts";
import {
  concreteAllowPrefixes,
  effectiveWriteScope,
  evaluateWriteScope,
  matchesScopePattern,
  patternsOverlap,
  scopesOverlap,
  verifyWriteScope,
  WriteScopeTracker,
} from "./write-scope-guard.ts";

export const MAX_PARALLEL_ASSIGNMENTS = 4;
const intersects = (a: string[], b: string[]) =>
  a.some((path) => workflowCovers(b, path)) ||
  b.some((path) => workflowCovers(a, path));

function hasTransitiveDependency(
  tasksById: Map<string, WorkflowTask>,
  fromId: string,
  targetId: string,
): boolean {
  const visited = new Set<string>();
  const stack = [...(tasksById.get(fromId)?.after ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === targetId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const dep of tasksById.get(id)?.after ?? []) stack.push(dep);
  }
  return false;
}

function scopeWithAmendments(
  base: WriteScope,
  amended: readonly string[] = [],
): WriteScope {
  if (!amended.length) return base;
  const allow = [...new Set([...base.allow, ...amended])];
  const denyHotspots = base.denyHotspots?.filter(
    (rule) => !amended.some((path) => matchesScopePattern(rule, path)),
  );
  return {
    allow,
    ...(denyHotspots?.length ? { denyHotspots } : {}),
  };
}

function extendRunScope(live: Live, paths: readonly string[]): void {
  if (!paths.length || !live.run.scope) return;
  const merged = [...new Set([...live.run.scope, ...paths])].sort();
  const mergedBytes = scopeEncodedBytes(merged);
  if (
    merged.length > WORKFLOW_LIMITS.scope ||
    mergedBytes > WORKFLOW_LIMITS.scopeBytes
  )
    throw new WorkflowRefusal(
      "invalid",
      `Amended write scope (${merged.length} files, ${mergedBytes} bytes) exceeds delivery scope limit (${WORKFLOW_LIMITS.scope} files / ${WORKFLOW_LIMITS.scopeBytes} bytes).`,
    );
  live.run.scope = merged;
}

export class WorkflowPlanner {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
    private readonly verifier: WorkflowVerifier,
    private readonly maxParallel = MAX_PARALLEL_ASSIGNMENTS,
  ) {}

  private syncWaveStatus(live: Live, status: WaveStatus): void {
    if (!live.epic) return;
    if (isEpicLedgerV2(live.epic)) {
      const wave = live.epic.waves[live.epic.currentWave];
      if (!wave) return;
      const v2Status: WaveStatusV2 =
        status === "blocked" ? "paused" : status === "merged" ? "done" : status;
      wave.status = v2Status;
      live.epic.updatedAt = Date.now();
      live.run.epic = projectStoreEpic(this.store, live.epic, { live });
      return;
    }
    const wave = live.epic.waves[live.epic.currentWave];
    if (!wave) return;
    wave.status = status;
    live.epic.updatedAt = Date.now();
    live.run.epic = projectEpicLedger(live.epic);
  }

  private syncEpicTask(
    live: Live,
    task: WorkflowTask,
    routeHotspots: readonly string[],
    state: WaveTaskLedger["state"],
    updates: Partial<
      Pick<WaveTaskLedger, "commit" | "worktreePath" | "scopeViolations">
    > = {},
  ): void {
    if (!live.epic) return;
    if (isEpicLedgerV2(live.epic)) {
      const wave = live.epic.waves[live.epic.currentWave];
      if (!wave) return;
      const detail = ensureWaveDetail(
        this.store,
        live.run.id,
        wave.milestoneId,
        live.waveDetail,
      );
      let entry = detail.tasks.find((t) => t.id === task.id);
      if (!entry) {
        entry = {
          id: task.id,
          title: task.title,
          stage: task.stage ?? 1,
          after: [...task.after],
          writeScope: effectiveWriteScope(task, routeHotspots),
          ...(task.acceptance ? { acceptance: task.acceptance } : {}),
          state,
          retries: 0,
          scopeViolations: 0,
          evidence: [],
        };
        detail.tasks.push(entry);
      }
      entry.state = state;
      if (updates.commit !== undefined) entry.commit = updates.commit;
      if (updates.worktreePath !== undefined)
        entry.worktreePath = updates.worktreePath;
      if (updates.scopeViolations !== undefined)
        entry.scopeViolations = Math.max(
          entry.scopeViolations,
          updates.scopeViolations,
        );
      detail.updatedAt = Date.now();
      live.waveDetail = detail;
      if (state === "completed" || state === "failed") {
        saveWaveDetail(this.store, live.run.id, detail, live);
      }
      wave.taskCount = detail.tasks.length;
      wave.completedTaskCount = detail.tasks.filter(
        (t) => t.state === "completed",
      ).length;
      live.run.epic = projectStoreEpic(this.store, live.epic, { live });
      return;
    }
    const wave = live.epic.waves[live.epic.currentWave];
    if (!wave) return;
    let entry = wave.tasks.find((t) => t.id === task.id);
    if (!entry) {
      entry = {
        id: task.id,
        title: task.title,
        stage: task.stage ?? 1,
        after: [...task.after],
        writeScope: effectiveWriteScope(task, routeHotspots),
        ...(task.acceptance ? { acceptance: task.acceptance } : {}),
        state,
        retries: 0,
        scopeViolations: 0,
        evidence: [],
      };
      wave.tasks.push(entry);
    }
    entry.state = state;
    if (updates.commit !== undefined) entry.commit = updates.commit;
    if (updates.worktreePath !== undefined)
      entry.worktreePath = updates.worktreePath;
    if (updates.scopeViolations !== undefined)
      entry.scopeViolations = Math.max(
        entry.scopeViolations,
        updates.scopeViolations,
      );
    live.epic.updatedAt = Date.now();
    live.run.epic = projectEpicLedger(live.epic);
  }

  async planRoute(
    live: Live,
    integration: string,
    p: WorkflowProposal,
    previousFiles?: readonly string[],
  ) {
    const { plan } = p;
    live.run.phase = "planning";
    this.syncWaveStatus(live, "planning");
    this.store.save(live);
    const reserved = [
      ...(plan.links ?? []).map((l) => l.path),
      ...workflowBuildPaths(plan.build ?? []),
    ];
    let head: string | undefined;
    try {
      head = await gitHead(integration);
    } catch {
      head = live.delivery?.view.binding.target.head;
    }
    const branch =
      live.delivery?.view.binding.target.branch ?? live.epic?.targetBranch;

    const validate = async (text: string, secrets: readonly string[]) => {
      this.store.assertRunning(live);
      const route = decodeRoutePlan(text, {
        secrets,
        agreementDocuments: plan.documents,
        buildOutputs: reserved,
      });
      if (route.action === "blocked") return route;
      const concreteWrites = [
        ...new Set(route.tasks.flatMap((t) => concreteAllowPrefixes(t))),
      ];
      if (intersects(concreteWrites, reserved))
        throw new InvalidRoute(
          "tasks.writes: exclude managed links and generated outputs",
        );
      if (concreteWrites.length) {
        const ignored = await gitRun(integration, [
          "check-ignore",
          "--",
          ...concreteWrites,
        ]);
        if (ignored.code === 0)
          throw new InvalidRoute(
            "tasks.writes: ignored paths cannot be delivered: " +
              ignored.stdout.trim(),
          );
        if (ignored.code !== 1) throw new ContractError("unavailable");
      }
      // Enforce 3-stage ordering monotonicity and task writeScope consistency.
      const tasksById = new Map(route.tasks.map((t) => [t.id, t]));
      const hotspots = route.hotspots ?? [];
      for (const task of route.tasks) {
        const stage = task.stage ?? 1;
        for (const dep of task.after) {
          const depStage = tasksById.get(dep)?.stage ?? 1;
          if (depStage > stage) {
            throw new InvalidRoute(
              `tasks(${task.id}): stage ${stage} task cannot depend on later stage ${depStage} task "${dep}"`,
            );
          }
        }
        if (task.writeScope || task.denyHotspots?.length || hotspots.length) {
          const scope = effectiveWriteScope(task, hotspots);
          const denyHotspots = scope.denyHotspots ?? [];
          const conflicting = task.writes.filter(
            (w) =>
              denyHotspots.some((deny) => matchesScopePattern(deny, w)) ||
              !scope.allow.some((allow) => patternsOverlap(allow, w)),
          );
          if (conflicting.length) {
            throw new InvalidRoute(
              `tasks(${task.id}): writes conflict with writeScope/denyHotspots (${conflicting.join(", ")})`,
            );
          }
        }
      }
      // 'writes' is the scope even when no explicit allow list was supplied.
      if (live.epic || plan.contract) {
        const stage1 = route.tasks.filter((t) => (t.stage ?? 1) === 1);
        for (let i = 0; i < stage1.length; i++) {
          for (let j = i + 1; j < stage1.length; j++) {
            const a = stage1[i];
            const b = stage1[j];
            if (
              hasTransitiveDependency(tasksById, a.id, b.id) ||
              hasTransitiveDependency(tasksById, b.id, a.id)
            )
              continue;
            if (
              scopesOverlap(
                effectiveWriteScope(a, hotspots),
                effectiveWriteScope(b, hotspots),
              )
            ) {
              throw new InvalidRoute(
                `Stage 1 parallel tasks "${a.id}" and "${b.id}" have overlapping writeScope; split writes, add an "after" dependency, or move shared files to stage 2`,
              );
            }
          }
        }
      }
      return route;
    };
    const wave = live.epic?.waves[live.epic.currentWave];
    const hadRetryResume =
      live.epic && !isEpicLedgerV2(live.epic)
        ? Boolean(
            live.epic.waves[live.epic.currentWave]?.breaker?.reason ===
              "retry-limit" &&
              live.epic.waves[live.epic.currentWave]?.breaker?.resolution
                ?.action === "resume",
          )
        : Boolean(live.resumeNote?.action === "resume");
    const last =
      wave && (wave.retries || hadRetryResume)
        ? live.run.steps.findLast((s) => s.kind === "planning")
        : undefined;
    const activeContract =
      live.activeAgreement?.contract ??
      (live.epic && !isEpicLedgerV2(live.epic)
        ? live.epic.contract
        : undefined) ??
      plan.contract;
    const assets = await assetEvidence(live, integration, this.store);
    const assetsPrefix = assets ? `${assets}\n` : "";
    const routePromptBudget = Math.max(
      4096,
      PROMPT_BYTES - Buffer.byteLength(assetsPrefix, "utf8"),
    );
    const routePromptInput = {
      previousFiles,
      previousRefusal:
        last?.status === "failed" &&
        (!wave?.startedAt || (last.timing?.createdAt ?? 0) >= wave.startedAt)
          ? diagnosticText(last.text, 512, this.store.secrets())
          : undefined,
      plan,
      reserved,
      head,
      branch,
      contract: activeContract,
      epic: live.epic,
      maxBytes: routePromptBudget,
    };
    let routePrompt = buildWaveRoutePrompt(routePromptInput);
    if (
      activeContract?.spec.trim() &&
      (routePrompt.includes("[Specification truncated") ||
        routePrompt.includes("[Specification omitted"))
    ) {
      const fullSpecPath = materializeContractSpecFile(
        live,
        integration,
        activeContract,
      );
      if (fullSpecPath) {
        routePrompt = buildWaveRoutePrompt({
          ...routePromptInput,
          fullSpecPath,
        });
      }
    }
    const prompt = this.runner.boundedPrompt(
      `${assetsPrefix}${routePrompt}`,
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
    const file = this.store.write(
      this.store.path(live.run.id, "route.json"),
      route,
    );
    if (live.epic?.waves.length === 1) {
      if (isEpicLedgerV2(live.epic)) {
        const detail = ensureWaveDetail(
          this.store,
          live.run.id,
          live.epic.waves[0].milestoneId,
          live.waveDetail,
        );
        detail.planDigest = file.identity;
        saveWaveDetail(this.store, live.run.id, detail, live);
      } else {
        live.epic.waves[0].planDigest = file.identity;
      }
    }
    this.store.save(live);
  }

  async assignments(live: Live, cwd: string, p: WorkflowProposal) {
    const route = live.routing.planned;
    const tasks = workflowOrder(route?.tasks ?? []);
    const { delivery } = live;
    const routeHotspots = route?.hotspots ?? [];
    const activeContract =
      live.activeAgreement?.contract ??
      (live.epic && !isEpicLedgerV2(live.epic)
        ? live.epic.contract
        : undefined) ??
      p.plan.contract;
    const maxScopeViolations =
      activeContract?.limits.maxScopeViolations ??
      p.plan.limits?.maxScopeViolations ??
      DEFAULT_EPIC_LIMITS.maxScopeViolations;
    const scopeTracker = new WriteScopeTracker(maxScopeViolations);
    const effectiveMaxParallel = Math.max(
      1,
      Math.min(
        this.maxParallel,
        activeContract?.limits.maxParallel ??
          p.plan.limits?.maxParallel ??
          this.maxParallel,
      ),
    );

    live.run.phase = "implementing";
    this.syncWaveStatus(live, "executing");

    if (!delivery || tasks.length <= 1) {
      const single = tasks[0];
      if (single) {
        this.syncEpicTask(live, single, routeHotspots, "running");
        this.store.save(live);
      }
      try {
        await runEngineer(
          this.store,
          this.runner,
          this.verifier,
          live,
          cwd,
          p,
          {
            task: single,
            route,
            scopeTracker,
          },
        );
        if (single) {
          this.syncEpicTask(live, single, routeHotspots, "completed", {
            scopeViolations: scopeTracker.count(single.id),
          });
          this.store.save(live);
        }
      } catch (error) {
        if (single) {
          this.syncEpicTask(live, single, routeHotspots, "failed", {
            scopeViolations: scopeTracker.count(single.id),
          });
          this.store.save(live);
        }
        throw error;
      }
      if (shouldRunIndependentVerifier(live, p)) {
        await this.verifier.runIndependentReviewAndRepair(live, cwd, p);
      }
      return;
    }

    const runner = observeRunner(this.store, live, live, cwd, p);
    const plannedScope = [
      ...new Set(tasks.flatMap((t) => concreteAllowPrefixes(t))),
    ].sort();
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
    const tasksById = new Map(tasks.map((t) => [t.id, t]));
    for (const task of tasks) {
      this.syncEpicTask(live, task, routeHotspots, "pending");
    }
    const mark = (
      id: string,
      state: WorkflowTaskState["state"],
      updates: Partial<Pick<WaveTaskLedger, "commit" | "worktreePath">> = {},
    ) => {
      states.find((s) => s.id === id)!.state = state;
      const task = tasksById.get(id);
      if (task) {
        const epicState: WaveTaskLedger["state"] =
          state === "queued"
            ? "pending"
            : state === "superseded"
              ? "canceled"
              : state;
        this.syncEpicTask(live, task, routeHotspots, epicState, {
          ...updates,
          scopeViolations: scopeTracker.count(id),
        });
      }
      this.store.save(live);
    };

    // Validate 3-stage dependency monotonicity even when a route was pre-seeded.
    for (const task of tasks) {
      const stage = task.stage ?? 1;
      for (const dep of task.after) {
        const depStage = tasksById.get(dep)?.stage ?? 1;
        if (depStage > stage) {
          throw new WorkflowRefusal(
            "invalid",
            `Stage ${stage} task "${task.id}" cannot depend on later stage ${depStage} task "${dep}".`,
          );
        }
      }
    }

    const stage0 = tasks.filter((t) => (t.stage ?? 1) === 0);
    const stage1 = tasks.filter((t) => (t.stage ?? 1) === 1);
    const stage2 = tasks.filter((t) => (t.stage ?? 1) === 2);

    const done = new Map<
      string,
      {
        summary: string;
        stat: string;
        assets: string;
        fixed: RecordedBaseline;
      }
    >();
    // Advance alongside HEAD inside the same Git lease. `done` is for scheduling:
    // child cleanup may still be pending after its commit has been integrated.
    const integrated = { frozen: {} as Record<string, string> };

    const formatUpstream = (
      task: WorkflowTask,
      implicitUpstream: readonly string[] = [],
    ): string => {
      const orderedIds = [...new Set([...implicitUpstream, ...task.after])];
      return orderedIds
        .filter((id) => done.has(id))
        .map((id) => {
          const entry = done.get(id)!;
          return [
            `Upstream ${id} (integration diffstat): ${entry.stat}`,
            entry.assets,
            `Worker summary (not evidence): ${entry.summary}`,
          ]
            .filter(Boolean)
            .join("\n");
        })
        .join("\n");
    };

    const runDetachedTask = async (
      task: WorkflowTask,
      implicitUpstream: readonly string[],
      hasFailed: () => boolean,
    ) => {
      const childScope = live.epic
        ? {
            waveIndex: live.epic.currentWave,
            retry: live.epic.waves[live.epic.currentWave]?.retries ?? 0,
          }
        : undefined;
      const child = childScope
        ? delivery.childPath(task.id, childScope)
        : delivery.childPath(task.id);
      const upstream = formatUpstream(task, implicitUpstream);
      const inheritedFrozen = await this.runner.gitStep(
        live,
        this.store.cwd,
        `worktree-${task.id}`,
        async (git) => {
          await (childScope
            ? delivery.createChild(task.id, git, childScope)
            : delivery.createChild(task.id, git));
          return integrated.frozen;
        },
      );
      mark(task.id, "running", { worktreePath: child });
      await this.store.provisionLinks(live, child, p, "worktree");
      await this.runner.setup(live, child, p);
      const receipt = await runEngineer(
        this.store,
        this.runner,
        this.verifier,
        live,
        child,
        p,
        { task, upstream, inheritedFrozen, route, scopeTracker },
      );
      if (hasFailed()) {
        mark(task.id, "queued");
        return;
      }
      if (canonicalJson(receipt.fixed.runner) !== canonicalJson(runner))
        throw new Error("Assignment runner differs from integration");
      const { stat, commit, assets } = await this.integrateChild(
        live,
        cwd,
        child,
        task,
        receipt,
        inheritedFrozen,
        integrated,
        routeHotspots,
        scopeTracker,
      );
      done.set(task.id, {
        stat,
        assets,
        fixed: receipt.fixed,
        summary: receipt.summary,
      });
      mark(task.id, "completed", commit ? { commit } : {});
    };

    // Phase 0 (optional serial contract/skeleton): integrate each verified
    // contract/skeleton commit onto the integration checkpoint BEFORE any
    // Stage 1 task begins.
    for (const task of stage0) {
      this.store.assertRunning(live);
      mark(task.id, "running");
      try {
        await runDetachedTask(task, [], () => false);
      } catch (error) {
        mark(task.id, isDispatchAborted(live) ? "superseded" : "failed");
        throw error;
      }
    }

    // Phase 1 (parallel multi-worktree dev): run ready, pairwise-disjoint
    // Stage 1 tasks concurrently (bounded by `effectiveMaxParallel`) in
    // isolated detached worktrees. Join every original sibling on failure or
    // pause-now, and never let a pause/cancel error mask an unknown closure.
    if (stage1.length) {
      const stage0Ids = stage0.map((t) => t.id);
      const pending = new Set(stage1);
      const running = new Map<WorkflowTask, Promise<void>>();
      let failure: { error: unknown } | undefined;
      let loopError: unknown;
      try {
        while (!failure && pending.size) {
          for (const task of pending) {
            if (running.size >= effectiveMaxParallel) break;
            const taskScope = effectiveWriteScope(task, routeHotspots);
            if (
              task.after.some((id) => !done.has(id)) ||
              [...running.keys()].some((other) => {
                const otherScope = effectiveWriteScope(other, routeHotspots);
                return (
                  scopesOverlap(otherScope, taskScope) ||
                  intersects(other.writes, task.writes)
                );
              })
            )
              continue;
            this.store.assertRunning(live);
            mark(task.id, "running");
            pending.delete(task);
            running.set(
              task,
              runDetachedTask(task, stage0Ids, () => Boolean(failure))
                .catch((error) => {
                  // Preserve unknown/quarantine errors above earlier pause/cancel errors.
                  if (
                    !failure ||
                    (error instanceof WorkflowFailure &&
                      error.outcome === "unknown")
                  ) {
                    failure = { error };
                  }
                  mark(
                    task.id,
                    isDispatchAborted(live) ? "superseded" : "failed",
                  );
                })
                .finally(() => running.delete(task)),
            );
          }
          if (!running.size) throw new ContractError("stale");
          await Promise.race(running.values());
        }
      } catch (error) {
        loopError = error;
      } finally {
        await Promise.allSettled([...running.values()]);
      }
      if (
        failure &&
        failure.error instanceof WorkflowFailure &&
        failure.error.outcome === "unknown"
      ) {
        throw failure.error;
      }
      if (this.store.o?.owner?.state === "quarantined") {
        throw new WorkflowFailure(
          "unknown",
          "Owner quarantined while settling parallel assignment workers.",
        );
      }
      if (failure) throw failure.error;
      if (loopError) throw loopError;
    }

    // Phase 2 (optional serial integration): execute sequentially on the
    // integration worktree/checkpoint after ALL Stage 0 and Stage 1 tasks
    // have integrated, wiring shared entrypoints and hotspot files.
    if (stage2.length) {
      this.syncWaveStatus(live, "integrating");
      this.store.save(live);
      const priorIds = [...stage0, ...stage1].map((t) => t.id);
      for (const task of stage2) {
        this.store.assertRunning(live);
        mark(task.id, "running", { worktreePath: cwd });
        try {
          const preBase = await delivery.assertTip(cwd);
          const upstream = formatUpstream(task, priorIds);
          const receipt = await runEngineer(
            this.store,
            this.runner,
            this.verifier,
            live,
            cwd,
            p,
            {
              task,
              upstream,
              inheritedFrozen: integrated.frozen,
              route,
              scopeTracker,
              stageMode: "integration-task",
              baseOid: preBase,
            },
          );
          if (canonicalJson(receipt.fixed.runner) !== canonicalJson(runner))
            throw new Error("Assignment runner differs from integration");
          const amended = receipt.amendedPaths ?? [];
          const taskScope = scopeWithAmendments(
            effectiveWriteScope(task, routeHotspots),
            amended,
          );
          const links = this.store.confirmedLinks(live, cwd);
          let verifiedChanged: string[] = [];
          if (existsSync(cwd)) {
            const scopeCheck = await verifyWriteScope(cwd, preBase, taskScope, {
              ignoredUntracked: links,
            });
            scopeTracker.assertOrRecord(task.id, scopeCheck, live, {
              immediateEscalation: true,
            });
            verifiedChanged = scopeCheck.changed;
          }
          extendRunScope(live, amended);
          const commitAllowed = concreteAllowPrefixes(task, [
            ...verifiedChanged,
            ...amended,
          ]);
          const commit = await this.runner.commit(
            live,
            cwd,
            commitAllowed,
            `Cadence: integration ${task.id}`,
            preBase,
            `commit-${task.id}`,
          );
          if (commit && existsSync(cwd)) {
            const commitScopeCheck = await verifyWriteScope(
              cwd,
              preBase,
              taskScope,
              { targetRef: commit, ignoredUntracked: links },
            );
            scopeTracker.assertOrRecord(task.id, commitScopeCheck, live, {
              immediateEscalation: true,
            });
          }
          for (const [file, digest] of Object.entries(
            receipt.fixed.frozenFiles,
          )) {
            if (
              Object.hasOwn(integrated.frozen, file) &&
              integrated.frozen[file] !== digest
            )
              throw new Error(`Conflicting frozen input: ${file}`);
          }
          integrated.frozen = {
            ...integrated.frozen,
            ...receipt.fixed.frozenFiles,
          };
          assertInputs(cwd, integrated.frozen);
          const stat = commit
            ? diagnosticText(
                await gitText(cwd, ["diff", "--stat", preBase, commit, "--"]),
                2048,
                this.store.secrets(),
              )
            : "No changed files";
          const assets = await assetEvidence(
            live,
            cwd,
            this.store,
            commit ?? preBase,
            taskScope.allow,
          );
          if (assets) this.runner.checkpoint(live, `${task.id}-assets`, assets);
          done.set(task.id, {
            stat,
            assets,
            fixed: receipt.fixed,
            summary: receipt.summary,
          });
          priorIds.push(task.id);
          mark(task.id, "completed", commit ? { commit } : {});
        } catch (error) {
          mark(task.id, "failed");
          throw error;
        }
      }
    }

    const tests = new Set<string>();
    for (const { id } of tasks) {
      const { fixed } = done.get(id)!;
      for (const file of fixed.tests) tests.add(file);
    }
    live.routing.acceptance = recordBaseline(
      p.digest,
      runner,
      [...tests],
      integrated.frozen,
    );
    assertBaseline(this.store, live, cwd, p);
    this.store.write(
      this.store.path(live.run.id, "acceptance-baseline.json"),
      live.routing.acceptance,
    );
    live.run.stage = "Finish";
    this.syncWaveStatus(live, "verifying");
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
    routeHotspots: readonly string[],
    scopeTracker: WriteScopeTracker,
  ) {
    const delivery = live.delivery!;
    const base = await delivery.assertTip(child);
    const amended = receipt.amendedPaths ?? [];
    const taskScope = scopeWithAmendments(
      effectiveWriteScope(task, routeHotspots),
      amended,
    );
    const childLinks = this.store.confirmedLinks(live, child);
    let verifiedChanged: string[] = [];
    if (existsSync(child)) {
      const preCommitScope = await verifyWriteScope(child, base, taskScope, {
        ignoredUntracked: childLinks,
      });
      scopeTracker.assertOrRecord(task.id, preCommitScope, live, {
        immediateEscalation: true,
      });
      verifiedChanged = preCommitScope.changed;
    }
    extendRunScope(live, amended);
    const commitAllowed = concreteAllowPrefixes(task, [
      ...verifiedChanged,
      ...amended,
    ]);
    const commit = await this.runner.commit(
      live,
      child,
      commitAllowed,
      `Cadence: assignment ${task.id}`,
      base,
      `commit-${task.id}`,
    );
    if (commit && existsSync(child)) {
      const postCommitScope = await verifyWriteScope(child, base, taskScope, {
        targetRef: commit,
        ignoredUntracked: childLinks,
      });
      scopeTracker.assertOrRecord(task.id, postCommitScope, live, {
        immediateEscalation: true,
      });
    }
    if (
      receipt.source !==
      (await sourceIdentityAsync(child, receipt.scope, dispatchSignal(live)))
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
    const applied = await this.runner.gitStep(
      live,
      cwd,
      `integrate-${task.id}`,
      async (git) => {
        const before = await delivery.assertTip();
        let applied = before;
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
          await guardAssetCleanup(live, cwd, this.store, {
            overwriteWith: commit,
          });
          await git(["cherry-pick", "--no-edit", commit]);
          const picked = await gitHead(cwd);
          const pickedFiles = await assertWorkflowCommit(
            cwd,
            before,
            picked,
            commitAllowed,
          );
          const pickedScope = evaluateWriteScope(pickedFiles, taskScope);
          scopeTracker.assertOrRecord(task.id, pickedScope, live, {
            immediateEscalation: true,
          });
          delivery.update(picked);
          applied = picked;
          delivery.applied(child, picked);
          await delivery.pinCheckpoint(picked, "dev", git, cwd);
        } else delivery.applied(child, before);
        integrated.frozen = {
          ...integrated.frozen,
          ...receipt.fixed.frozenFiles,
        };
        assertInputs(cwd, integrated.frozen);
        return applied;
      },
    );
    const assets = await assetEvidence(
      live,
      child,
      this.store,
      applied,
      taskScope.allow,
    );
    if (assets) this.runner.checkpoint(live, `${task.id}-assets`, assets);
    await delivery.removeChild(
      child,
      (path, check) =>
        this.runner.gitStep(
          live,
          cwd,
          `worktree-remove-${task.id}`,
          async (git, answer) => {
            await check();
            await removeRegisteredWorktree({
              path,
              allowedParentRoot: delivery.home,
              force: false,
              git,
              answer,
            });
          },
        ),
      {
        prepareCleanup: async () => {
          await guardAssetCleanup(live, child, this.store, applied);
          this.store.unlinkLinks(live, child);
        },
        secrets: () => this.store.secrets(),
      },
    );
    return { stat, commit, assets };
  }
}
