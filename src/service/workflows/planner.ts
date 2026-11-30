/** Stage 2 readonly route planning and Stage 3 parallel child worktree scheduling & integration. */
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError } from "../contracts/core.ts";
import {
  WORKFLOW_LIMITS,
  type WorkflowProposal,
  type WorkflowTask,
  type WorkflowTaskState,
  workflowBuildPaths,
  workflowCovers,
  workflowDocuments,
  workflowOrder,
  workflowWrites,
} from "../contracts/workflow.ts";
import {
  decodeRoutePlan,
  InvalidRoute,
  PLAN_OBJECTIONS,
  ROUTE_PLAN_BYTES,
  revisedRoute,
} from "../workflow-controller.ts";
import {
  assertWorkflowCommit,
  assertWorkflowScope,
  gitHead,
  gitRun,
  WorkflowRefusal,
} from "../workflow-git.ts";
import type { WorkflowResearch } from "./research.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  type Live,
  PROMPT_BYTES,
  SUBMISSION_OVERSIZE,
  WorkflowFailure,
} from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

/** Default cap on concurrent Stage 3 assignment workers so local and
 * rate-limited inference backends stay responsive instead of saturating. */
export const MAX_PARALLEL_ASSIGNMENTS = 4;

export class WorkflowPlanner {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
    private readonly research: WorkflowResearch,
    private readonly verifier: WorkflowVerifier,
    private readonly maxParallel = MAX_PARALLEL_ASSIGNMENTS,
  ) {}

  /** Stage 2 post-approval route planning for V5 agreements: a dedicated
   * readonly `route-planner` worker inspects the isolated candidate and produces
   * a validated RoutePlan (`tasks`, `reviewReads`, `documents`) before any edit. */
  async planRoute(
    live: Live,
    integration: string,
    p: WorkflowProposal,
  ): Promise<void> {
    const plan = p.plan;
    live.run.phase = "planning";
    this.store.save(live);
    const agreementDocs = workflowDocuments(plan);
    const buildOutputs = workflowBuildPaths(plan.build ?? []);
    const refreshed = (plan.build ?? []).flatMap((b) => b.refreshes ?? []);
    const linkPaths = (plan.links ?? []).map((l) => l.path);
    const baseSections = [
      `Plan the execution route for this approved delivery agreement in ${integration}.`,
      `Delivery mode: ${plan.delivery}. ${live.delivery ? `Assignments that neither depend on one another nor write the same path run side by side (up to ${this.maxParallel} at a time).` : "Assignments run one after another in the working copy."}`,
      plan.areas?.length
        ? `Advisory focus areas: ${plan.areas.join(", ")}`
        : "",
      agreementDocs.length
        ? `Agreement documents to update: ${agreementDocs.join(", ")}`
        : "",
      plan.build?.length
        ? `Declared builds (owner runs after edits; writes: ${buildOutputs.join(", ")}${refreshed.length ? `; in ${refreshed.join(", ")} the builds only recompute values, so an assignment still adds or removes the entries its change needs` : ""}): ${plan.build.map((b) => `${b.name} (${b.command})`).join("; ")}`
        : "",
      `Declared acceptance checks (owner runs after edits): ${plan.checks.map((c) => `${c.name}: ${c.command}`).join("; ")}`,
      linkPaths.length
        ? `Owner-managed dependency links (MUST NOT appear in task writes): ${linkPaths.join(", ")}`
        : "",
      plan.investigations?.length
        ? `Recorded investigations already injected into context (you may cite their UUIDs in reads/reviewReads): ${plan.investigations.join(", ")}`
        : "",
      `Inspect structurally first, then submit the complete route by calling the cadence_route tool once. Trust paths, line ranges and symbols already confirmed in the injected recorded investigations — only run 1–2 batched parallel grep/read turns for genuinely unconfirmed boundaries or shared-type callers/deep-equality assertions, and converge within roughly 6–12 batched turns instead of re-auditing every target file (Stage 3 implementation workers perform deep line-level reads in parallel). If acceptance distinguishes inputs that become identical after a lossy projection, trace the producer before setting write scope. Put the decision where the distinguishing information still exists and test both inputs through that producer; a consumer cannot reconstruct them from a preview. Target one distinct defect or cohesive concern per assignment (typically 2–6 files); do NOT bundle multiple independent defects or 8+ files into a single mega-assignment just because they share a source file. When multiple distinct defects touch the same file, split each defect into its own focused assignment and chain only the tasks sharing that file via after (e.g. def-a -> def-b -> def-c) while keeping disjoint defects running in parallel (after: []). Keep each source module and its directly coupled fast unit/regression test files in the SAME assignment (use 1 cohesive assignment for a single-module change rather than a serial src -> test chain; omit @module-tag slow test files from writes unless the agreement explicitly targets them). Whenever an assignment changes a shared type, interface, state shape or method signature, ensure every directly affected caller and fast test file is in writes (same assignment or dependent after task) so workers never hit out-of-scope test failures. Its parameters state the required shape and bounds: assignment IDs are lowercase letters, digits and hyphens starting with a letter; at most ${WORKFLOW_LIMITS.tasks} assignments, 16 review reads and 16 documents; instructions reference files, sections and recorded investigations instead of pasting code; keep task reads focused on the specific recorded investigation UUID(s) and relevant .cadence/knowledge/ or docs/ card(s) needed by THAT assignment (do not attach unrelated investigations or pack large source/test files that the worker will already open via read from writes/instructions). A refused call names the field to fix: correct it and call the tool again. Your final answer may then be a brief summary and carries no JSON. If the agreement cannot be fulfilled inside the repository, submit {"action":"blocked","reason":"Concrete evidence-based explanation"} through the same tool.`,
    ]
      .filter(Boolean)
      .join("\n");

    let objection: string | undefined;
    for (let attempt = 0; ; attempt++) {
      this.store.assertRunning(live);
      const prompt = this.runner.boundedPrompt(
        baseSections,
        objection
          ? `\n\nYour previous route plan could not be accepted; fix this exact issue and submit the complete plan again through cadence_route:\n${objection}`
          : "",
        "",
        PROMPT_BYTES,
      );
      const { result, step } = await this.runner.worker(
        live,
        integration,
        attempt === 0 ? "route-plan" : `route-plan-${attempt + 1}`,
        prompt,
        true,
        p.model,
        undefined,
        "planning",
      );
      this.runner.success(result, step);
      try {
        if (!result.text.trim())
          throw new InvalidRoute(
            "No cadence_route submission arrived: call the cadence_route tool with the complete route plan instead of replying with JSON text",
          );
        if (result.text === SUBMISSION_OVERSIZE)
          throw new InvalidRoute(
            `The cadence_route submission exceeded ${ROUTE_PLAN_BYTES} bytes after sanitization; shorten instructions and cite files instead of pasting them`,
          );
        const route = decodeRoutePlan(result.text, {
          secrets: this.store.secrets(),
          agreementDocuments: agreementDocs,
          buildOutputs,
        });
        if (route.action === "blocked") {
          step.status = "blocked";
          step.text = diagnosticText(route.reason, 1024, this.store.secrets());
          this.store.save(live);
          throw new WorkflowFailure(
            "failed",
            `Route planning blocked: ${route.reason}`,
            step.id,
          );
        }
        const allReadings = [
          ...route.tasks.flatMap((t) =>
            (t.reads ?? []).map((r, i) => ({
              label: `task ${t.id} reads[${i}]`,
              reading: r,
            })),
          ),
          ...route.reviewReads.map((r, i) => ({
            label: `reviewReads[${i}]`,
            reading: r,
          })),
        ];
        for (const { label, reading } of allReadings) {
          if (
            "research" in reading &&
            !this.research.investigated(reading.research)
          )
            throw new InvalidRoute(
              `${label} references "${reading.research}", which is not a recorded investigation in this project${plan.investigations?.length ? `; recorded investigations linked by the agreement: ${plan.investigations.join(", ")}` : ""}`,
            );
        }
        const plannedWrites = [
          ...new Set([
            ...route.tasks.flatMap((t) => t.writes),
            ...route.documents,
            ...workflowWrites(plan),
          ]),
        ];
        if (linkPaths.length) {
          const linkOverlap = plannedWrites.filter(
            (w) =>
              workflowCovers(linkPaths, w) ||
              linkPaths.some((l) => workflowCovers([w], l)),
          );
          if (linkOverlap.length)
            throw new InvalidRoute(
              `Planned write paths overlap owner-managed dependency links (${linkPaths.join(", ")}): ${linkOverlap.join(", ")}`,
            );
        }
        if (plan.delivery === "local-merge" && plannedWrites.length) {
          const ignored = await gitRun(integration, [
            "check-ignore",
            "--",
            ...plannedWrites,
          ]);
          if (ignored.code === 0) {
            const matched = ignored.stdout
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean);
            throw new InvalidRoute(
              `Planned write paths are ignored by Git and cannot be delivered by local merge: ${(matched.length ? matched : plannedWrites).slice(0, 16).join(", ")}`,
            );
          }
          if (ignored.code !== 1)
            throw new WorkflowRefusal(
              "unavailable",
              `Could not check Git ignore rules for planned write paths (git check-ignore exited ${ignored.code}).`,
            );
        }
        const nextScope = [
          ...new Set([...(live.run.scope ?? []), ...plannedWrites]),
        ];
        if (nextScope.length > WORKFLOW_LIMITS.scope)
          throw new InvalidRoute(
            `Combined write scope (${nextScope.length} entries) exceeds the ${WORKFLOW_LIMITS.scope}-entry run limit; use coarser directory paths or fewer writes`,
          );
        this.store.write(this.store.path(live.run.id, "route.json"), {
          version: 1,
          ...route,
        });
        live.routing.planned = {
          tasks: route.tasks,
          reviewReads: route.reviewReads,
          documents: route.documents,
        };
        live.run.scope = nextScope;
        live.run.tasks = workflowOrder(route.tasks).map((t) => ({
          id: t.id,
          title: t.title,
          after: [...t.after],
          state: "queued",
        }));
        this.store.save(live);
        return;
      } catch (error) {
        if (!(error instanceof InvalidRoute)) throw error;
        if (attempt >= PLAN_OBJECTIONS)
          throw new WorkflowFailure(
            "failed",
            `Route planning could not produce a valid route after ${attempt + 1} attempts: ${error.message}`,
            step.id,
          );
        objection = error.message;
      }
    }
  }

  /** Runs the current route's assignments until none is left: the agreement's,
   * as plan revisions left the ones that had not started. With nothing else
   * running and exactly one assignment able to start, it runs in the
   * candidate, as a serial plan always has. When several can start, each gets
   * its own worktree at the candidate's current commit; the owner commits its
   * work there and picks that commit onto the candidate. Assignments that run
   * together never own the same path, so a pick cannot conflict; whether
   * their results fit together is what the combined checks and review decide
   * afterwards. */
  async assignments(
    live: Live,
    integration: string,
    p: WorkflowProposal,
  ): Promise<void> {
    const tasks = workflowOrder(live.routing.planned?.tasks ?? p.plan.tasks);
    const delivery = live.delivery;
    const states = new Map<string, WorkflowTaskState>(
      tasks.map((t) => [
        t.id,
        { id: t.id, title: t.title, after: [...t.after], state: "queued" },
      ]),
    );
    live.run.tasks = [...states.values()];
    const mark = (id: string, state: WorkflowTaskState["state"]) => {
      (states.get(id) as WorkflowTaskState).state = state;
      this.store.save(live);
    };
    /** Wakes the loop below when a revision changed what can start. */
    let revised: (() => void) | undefined;
    live.routing.route = {
      tasks,
      revise: (route, revision) => {
        const change = revisedRoute([...states.values()], route);
        for (const id of change.superseded) {
          Object.assign(states.get(id) as WorkflowTaskState, {
            state: "superseded",
            revision,
          });
          tasks.splice(
            tasks.findIndex((t) => t.id === id),
            1,
          );
        }
        for (const task of change.rewritten) {
          tasks[tasks.findIndex((t) => t.id === task.id)] = task;
          Object.assign(states.get(task.id) as WorkflowTaskState, {
            title: task.title,
            after: [...task.after],
            revision,
          });
        }
        for (const task of change.added) {
          tasks.push(task);
          states.set(task.id, {
            id: task.id,
            title: task.title,
            after: [...task.after],
            state: "queued",
            revision,
          });
        }
        live.run.tasks = [...states.values()];
        revised?.();
        const named = (label: string, ids: string[]) =>
          ids.length ? `${label}: ${ids.join(", ")}.` : "";
        return [
          named("Assignments dropped", change.superseded),
          named(
            "Assignments rewritten",
            change.rewritten.map((t) => t.id),
          ),
          named(
            "Assignments added",
            change.added.map((t) => t.id),
          ),
        ]
          .filter(Boolean)
          .join(" ");
      },
    };
    const owned = new Map<string, string[]>();
    live.routing.owned = owned;
    const done: string[] = [];
    const running = new Map<string, Promise<void>>();
    let failure: { error: unknown } | undefined;
    /** Whether a running assignment owns a path this one would write. */
    const contended = (task: WorkflowTask) => {
      const taken = [...owned.values()].flat();
      return (
        task.writes.some((path) => workflowCovers(taken, path)) ||
        taken.some((path) => workflowCovers(task.writes, path))
      );
    };
    const ready = () =>
      tasks.filter(
        (t) =>
          states.get(t.id)?.state === "queued" &&
          t.after.every((id) => done.includes(id)) &&
          !contended(t),
      );
    const attempt = (cwd: string, task: WorkflowTask, before: string[]) =>
      this.verifier.runAssignment(live, cwd, p, `assignment ${task.id}`, {
        initial: async () => {
          live.run.phase = "implementing";
          this.store.save(live);
          await this.verifier.editAttempt(
            live,
            cwd,
            p,
            task.id,
            this.runner.assignment(task, before, cwd !== integration),
            owned.get(cwd) ?? task.writes,
          );
        },
        continueWork: async (handoff) => {
          live.run.phase = "implementing";
          this.store.save(live);
          const allowed = owned.get(cwd) ?? task.writes;
          await this.verifier.editAttempt(
            live,
            cwd,
            p,
            task.id,
            this.runner.assignmentContinuation(
              live,
              task,
              before,
              cwd !== integration,
              handoff,
              allowed,
            ),
            allowed,
            "implementation",
            undefined,
            `continue-${task.id}-${handoff.revision}`,
          );
        },
        scope: () => owned.get(cwd) ?? task.writes,
      });
    this.store.save(live);
    for (;;) {
      const next = failure ? [] : ready();
      // Without worktrees (direct working-copy delivery) nothing can run beside.
      if (!running.size && next.length && (!delivery || next.length === 1)) {
        const task = next[0];
        this.store.assertRunning(live);
        mark(task.id, "running");
        owned.set(integration, [...task.writes]);
        try {
          await attempt(integration, task, done);
        } catch (error) {
          mark(task.id, "failed");
          throw error;
        } finally {
          owned.delete(integration);
        }
        done.push(task.id);
        mark(task.id, "completed");
        continue;
      }
      if (delivery && next.length) {
        // A child starts from the candidate's commit, so what earlier
        // assignments left there is committed before the first one forks.
        if (!running.size)
          await this.runner.commit(
            live,
            integration,
            this.store.scope(live, p),
            "Cadence: assignments so far",
            await delivery.assertTip(),
            "commit-assignments",
          );
        for (const task of next) {
          if (running.size >= this.maxParallel) break;
          // One started earlier in this pass may now own a path of this one.
          if (contended(task)) continue;
          mark(task.id, "running");
          const child = delivery.childPath(task.id);
          owned.set(child, [...task.writes]);
          const before = [...done];
          running.set(
            task.id,
            (async () => {
              try {
                await this.runner.gitStep(
                  live,
                  this.store.cwd,
                  `worktree-${task.id}`,
                  (git) => delivery.createChild(task.id, git),
                );
                this.store.provisionLinks(live, child, p, "worktree");
                await this.runner.setup(
                  live,
                  child,
                  p,
                  this.verifier.runGate.bind(this.verifier),
                );
                await attempt(child, task, before);
                // After a sibling's failure nothing more is integrated; this
                // assignment's work stays in its retained worktree, not in
                // the candidate.
                if (failure) {
                  mark(task.id, "queued");
                  return;
                }
                await this.integrateChild(live, integration, child, task);
                done.push(task.id);
                mark(task.id, "completed");
              } catch (error) {
                failure ??= { error };
                mark(task.id, "failed");
              } finally {
                owned.delete(child);
                running.delete(task.id);
              }
            })(),
          );
        }
      }
      if (!running.size) break;
      // Every started assignment is joined before the stage fails or ends.
      await Promise.race([
        ...running.values(),
        new Promise<void>((resolve) => {
          revised = resolve;
        }),
      ]);
    }
    live.routing.owned = undefined;
    live.routing.route = undefined;
    if (failure) throw failure.error;
    if (tasks.some((t) => states.get(t.id)?.state !== "completed"))
      throw new ContractError("corrupt-selected");
  }

  /** Commits one assignment's work in its own worktree, picks that commit onto
   * the candidate and removes the worktree when nothing is left in it. */
  private async integrateChild(
    live: Live,
    integration: string,
    child: string,
    task: WorkflowTask,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const writes = live.routing.owned?.get(child) ?? task.writes;
    const commit = await this.runner.commit(
      live,
      child,
      writes,
      `Cadence: assignment ${task.id}`,
      await delivery.assertTip(child),
      `commit-${task.id}`,
    );
    if (commit)
      await this.runner.gitStep(
        live,
        integration,
        `integrate-${task.id}`,
        async (git) => {
          const before = await delivery.assertTip();
          // No worker edits the candidate while assignments run beside it.
          await assertWorkflowScope(
            integration,
            [],
            this.store.confirmedLinks(live, integration),
          );
          await git(["cherry-pick", "--no-edit", commit]);
          const picked = await gitHead(integration);
          await assertWorkflowCommit(integration, before, picked, writes);
          delivery.update(picked);
          delivery.applied(child, picked);
          await delivery.pinCheckpoint(picked, "dev", git, integration);
        },
      );
    else if (delivery.resources?.mutate)
      await delivery.resources.mutate(
        delivery.view.binding.target.repository,
        live.abort.signal,
        async () => {
          delivery.applied(child, await delivery.assertTip());
        },
        () =>
          this.store.o.owner.state === "idle" ||
          this.store.o.owner.state === "stopping",
      );
    else delivery.applied(child, await delivery.assertTip());
    await delivery.removeChild(
      child,
      (path, check) =>
        this.runner.gitStep(
          live,
          this.store.cwd,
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
  }
}
