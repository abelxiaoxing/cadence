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
  ROUTE_PLAN_BYTES,
  revisedRoute,
} from "../workflow-controller.ts";
import { EvidenceLedger } from "../workflow-evidence.ts";
import {
  assertWorkflowCommit,
  assertWorkflowScope,
  gitHead,
  gitRun,
  sourceIdentityAsync,
  WorkflowRefusal,
} from "../workflow-git.ts";
import { assertBaseline } from "./acceptance.ts";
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

const FULL_TEST_SUITES = new Map([
  ["node --test", "node"],
  ["vitest run", "vitest"],
  ["node_modules/.bin/vitest run", "vitest"],
  ["./node_modules/.bin/vitest run", "vitest"],
  ["node node_modules/vitest/vitest.mjs run", "vitest"],
]);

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
        ? `Recorded investigations already injected into context (you may cite their UUIDs in assignment reads and supportingReads): ${plan.investigations.join(", ")}`
        : "",
      plan.version === 6
        ? 'Include required acceptance for the integrated user behavior (task:null) through its real entry point and each independently testable task (task:id). For node:test an overall row looks like {"task":null,"runner":"node","file":"test/cli.test.mjs","name":"prints the expected result","expectation":"CLI emits the agreed output","inputs":[],"red":"unexpected CLI result"}. Use the project\'s own paths, names and assertion messages. Create a separate row with the task id for the task\'s test. If using Vitest choose runner=vitest. inputs are extra files frozen byte-for-byte: only immutable test fixtures or runner helpers, never code under test or documentation to be updated. Behavior-preserving cases start green. Reuse existing cases, or specify cases the test author must add before implementation. Keep documentation of a behavior in the same assignment unless it has its own independent acceptance. For a command-only concern, reference an approved focused check that proves it. A full suite runs separately after integration, even if fast. For new behavior, each task:null row is a named integrated case; never repeat a repository gate there.'
        : "",
      `Inspect structurally first, then submit the complete route by calling the cadence_route tool once. Trust paths, line ranges and symbols already confirmed in the injected recorded investigations — only run 1–2 batched parallel grep/read turns for genuinely unconfirmed boundaries or shared-type callers/deep-equality assertions, and converge within roughly 6–12 batched turns instead of re-auditing every target file (Stage 3 implementation workers perform deep line-level reads deeply). If acceptance distinguishes inputs that become identical after a lossy projection, trace the producer before setting write scope. Put the decision where the distinguishing information still exists and test both inputs through that producer; a consumer cannot reconstruct them from a preview. Decompose assignments by independently verifiable user outcome, NOT by repository directory or architectural layer: a single user-visible behavior spanning data sampling, state/wiring, UI rendering, localization and its regression tests defaults to ONE cohesive implementation assignment (even across 4–8 files in multiple subdirectories) so one implementation owner owns that behavior end-to-end. Split into parallel write assignments ONLY when multiple distinct user outcomes or independent defects can be verified separately, their write paths are strictly disjoint, and merging them does not require re-deciding the same behavior across module boundaries. When multiple distinct defects touch the same file, split each defect into its own focused assignment and chain only tasks sharing that file via after while keeping disjoint defects parallel (after: []). Keep each source change and its directly coupled fast unit/regression test files in the SAME assignment (never split into a serial src -> test chain; omit @module-tag slow test files unless explicitly targeted). Whenever an assignment changes a shared type, interface, state shape or method signature, include every directly affected caller and fast test file in writes so workers never hit out-of-scope test failures. Include concise structured evidence entries in cadence_route.evidence (locator facts for unchanged/out-of-scope files you confirmed irrelevant so later workers can reuse those facts, plus baseline behavior facts or counterexamples with exact refs and dependsOn). Its parameters state the required shape and bounds: assignment IDs are lowercase letters, digits and hyphens starting with a letter; at most ${WORKFLOW_LIMITS.tasks} assignments, 16 supporting reads, 16 documents and 16 evidence entries; instructions reference files, sections and recorded investigations instead of pasting code; keep task reads focused on the specific recorded investigation UUID(s) and relevant .cadence/knowledge/ or docs/ card(s) needed by THAT assignment (do not attach unrelated investigations or pack large source/test files that the worker will already open via read from writes/instructions). A refused call names the field to fix: correct it and call the tool again. Your final answer may then be a brief summary and carries no JSON. If the agreement cannot be fulfilled inside the repository, submit {"action":"blocked","reason":"Concrete evidence-based explanation"} through the same tool.`,
    ]
      .filter(Boolean)
      .join("\n");

    // The same read-only gate serves the live tool and the independently retained
    // final result. Passing preflight never admits a route or changes run state.
    const validate = async (reply: string, secrets: readonly string[]) => {
      this.store.assertRunning(live);
      if (!reply.trim())
        throw new InvalidRoute(
          "The worker closed without a retained, validated route result; no work was dispatched.",
        );
      if (reply === SUBMISSION_OVERSIZE)
        throw new InvalidRoute(
          `The cadence_route submission exceeded ${ROUTE_PLAN_BYTES} bytes after sanitization; shorten instructions and cite files instead of pasting them`,
        );
      const route = decodeRoutePlan(reply, {
        secrets,
        agreementDocuments: agreementDocs,
        requireAcceptance: plan.version === 6,
        buildOutputs,
      });
      if (route.action === "blocked") return { route, scope: [] };
      if (plan.version === 6 && plan.acceptanceKind !== "command") {
        const integrated = route.required!.filter(
          (probe) => probe.task === null,
        );
        if (
          !integrated.some(
            (probe) =>
              probe.file && (plan.acceptanceKind === "preserve" || probe.red),
          )
        )
          throw new InvalidRoute(
            "required: supply a named integration test row (task:null, runner, file, name, expectation, inputs)" +
              (plan.acceptanceKind === "preserve"
                ? ""
                : " with red set to the expected assertion message substring"),
          );
        if (
          plan.acceptanceKind !== "preserve" &&
          integrated.some((probe) => probe.check)
        )
          throw new InvalidRoute(
            "required: use named cases for the integrated behavior (task:null). Remove the duplicate command row. The owner runs the authorized repository gates after implementation.",
          );
        if (
          route.tasks.length > 1 &&
          integrated.some(
            (probe) =>
              probe.file &&
              route.required!.some(
                (other) =>
                  other.task !== null &&
                  other.file === probe.file &&
                  other.name === probe.name,
              ),
          )
        )
          throw new InvalidRoute(
            "required: use an independent integrated case for the combined delivery",
          );
      }
      const fixedCases = new Set(route.required?.map((probe) => probe.file));
      const mutableOutputs = new Set([
        ...route.tasks.flatMap((t) => t.writes),
        ...agreementDocs,
        ...route.documents,
        ...buildOutputs,
        ...refreshed,
      ]);
      for (const [index, probe] of (route.required ?? []).entries()) {
        const conflict = probe.inputs.find(
          (path) => !fixedCases.has(path) && mutableOutputs.has(path),
        );
        if (conflict)
          throw new InvalidRoute(
            `required[${index}].inputs: ${conflict} is a planned output. Pin only immutable test fixtures and runner helpers. Use [] if none are needed.`,
          );
        if (!probe.check) continue;
        const check = plan.checks.find(
          (check) => check.name === probe.check && check.tier !== "heavy",
        );
        if (!check)
          throw new InvalidRoute(
            `required[${index}].check must be the name of an approved fast check: ${
              plan.checks
                .filter((c) => c.tier !== "heavy")
                .map((c) => c.name)
                .join(", ") || "(none)"
            }. A named test uses file, name and runner instead. The owner runs repository gates separately.`,
          );
        // A bare runner also discovers other assignments' red cases. It
        // cannot independently verify this assignment during preparation.
        const command = check.command.trim().replace(/\s+/gu, " ");
        const suiteRunner = FULL_TEST_SUITES.get(command);
        const checkRoot = this.store.cwdRelative(live).replaceAll("\\", "/");
        if (
          suiteRunner &&
          route.required?.some(
            (probe) =>
              probe.red &&
              probe.file &&
              (probe.runner ?? "vitest") === suiteRunner &&
              (!checkRoot || workflowCovers([checkRoot], probe.file)),
          )
        )
          throw new InvalidRoute(
            `required[${index}].check: "${check.name}" runs the suite containing required red cases. Use a focused check for this task or include its documentation with the behavior assignment. The owner still runs the full suite after integration.`,
          );
      }
      const allReadings = [
        ...route.tasks.flatMap((t) =>
          (t.reads ?? []).map((r, i) => ({
            label: `task ${t.id} reads[${i}]`,
            reading: r,
          })),
        ),
        ...route.supportingReads.map((r, i) => ({
          label: `supportingReads[${i}]`,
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
          ...(route.required ?? []).flatMap((r) => [
            ...(r.file ? [r.file] : []),
            ...r.inputs.filter(
              (path) =>
                !path.startsWith(".cadence/") &&
                /(?:^|\/)(?:fixtures|__fixtures__)\//u.test(path),
            ),
          ]),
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
      return { route, scope: nextScope };
    };
    const { result, step } = await this.runner.worker(
      live,
      integration,
      "route-plan",
      this.runner.boundedPrompt(baseSections, "", "", PROMPT_BYTES),
      true,
      p.model,
      undefined,
      "planning",
      undefined,
      async (reply, secrets) => {
        try {
          await validate(reply, secrets);
          return null;
        } catch (error) {
          if (error instanceof InvalidRoute) return error.message;
          throw error;
        }
      },
    );
    this.runner.success(result, step);
    try {
      const { route, scope } = await validate(
        result.text,
        this.store.secrets(),
      );
      this.store.assertRunning(live);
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
      const { supportingReads, ...data } = route;
      this.store.write(this.store.path(live.run.id, "route.json"), {
        version: plan.version === 6 ? 2 : 1,
        ...data,
        ...(plan.version === 6
          ? { supportingReads }
          : { reviewReads: supportingReads }),
      });
      if (route.evidence?.length) {
        let head: string | null = null;
        try {
          head = await gitHead(integration);
        } catch {
          head = null;
        }
        live.verification.evidenceLedger ??= new EvidenceLedger();
        live.verification.evidenceLedger.recordClaims({
          cwd: integration,
          sourceStep: step.id,
          sourceRole: "planning",
          candidate: head,
          targetBase: live.delivery?.candidateBase() ?? null,
          claims: route.evidence,
          secrets: this.store.secrets(),
        });
        this.store.keep(
          this.store.path(live.run.id, "evidence.json"),
          live.verification.evidenceLedger.snapshot(),
        );
      }
      live.routing.planned = {
        required: route.required,
        tasks: route.tasks,
        supportingReads: route.supportingReads,
        documents: route.documents,
      };
      live.run.scope = scope;
      live.run.tasks = workflowOrder(route.tasks).map((t) => ({
        id: t.id,
        title: t.title,
        after: [...t.after],
        state: "queued",
      }));
      this.store.save(live);
    } catch (error) {
      if (!(error instanceof InvalidRoute)) throw error;
      step.status = "failed";
      step.text = diagnosticText(error.message, 1024, this.store.secrets());
      this.store.save(live);
      throw new WorkflowFailure("failed", step.text, step.id);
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
    const acceptanceTasks = new Map(tasks.map((task) => [task.id, task.id]));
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
        for (const task of route.add)
          acceptanceTasks.set(task.id, task.accepts ?? task.id);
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
    const attempt = async (
      cwd: string,
      task: WorkflowTask,
      before: string[],
    ) => {
      let receipt:
        | Awaited<ReturnType<WorkflowVerifier["checkAssignment"]>>
        | undefined;
      await this.verifier.runAssignment(live, cwd, p, `assignment ${task.id}`, {
        initial: async () => {
          if (p.plan.version === 6) assertBaseline(this.store, live, cwd, p);
          live.run.phase = "implementing";
          this.store.save(live);
          const handoffEvidence = await this.verifier.evidenceBrief(
            live,
            cwd,
            "implementation",
            3072,
          );
          await this.verifier.editAttempt(
            live,
            cwd,
            p,
            task.id,
            this.runner.assignment(
              task,
              before,
              cwd !== integration,
              handoffEvidence,
            ),
            owned.get(cwd) ?? task.writes,
          );
        },
        continueWork: async (handoff) => {
          live.run.phase = "implementing";
          this.store.save(live);
          const allowed = owned.get(cwd) ?? task.writes;
          const handoffEvidence = await this.verifier.evidenceBrief(
            live,
            cwd,
            "implementation",
            3072,
          );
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
              handoffEvidence,
            ),
            allowed,
            "implementation",
            undefined,
            `continue-${task.id}-${handoff.revision}`,
          );
        },
        ...(p.plan.version === 6
          ? {
              checkIncomplete: true,
              postCheck: async () => {
                receipt = await this.verifier.checkAssignment(
                  live,
                  cwd,
                  p,
                  acceptanceTasks.get(task.id) ?? task.id,
                );
              },
            }
          : {}),
        scope: () => owned.get(cwd) ?? task.writes,
      });
      if (p.plan.version === 6 && !receipt) throw new ContractError("stale");
      return receipt;
    };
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
                await this.store.provisionLinks(live, child, p, "worktree");
                await this.runner.setup(
                  live,
                  child,
                  p,
                  this.verifier.runGate.bind(this.verifier),
                );
                const receipt = await attempt(child, task, before);
                // After a sibling's failure nothing more is integrated; this
                // assignment's work stays in its retained worktree, not in
                // the candidate.
                if (failure) {
                  mark(task.id, "queued");
                  return;
                }
                await this.integrateChild(
                  live,
                  integration,
                  child,
                  task,
                  receipt,
                );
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
    receipt?: { source: string; scope: string[] },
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
    if (
      receipt &&
      receipt.source !==
        (await sourceIdentityAsync(child, receipt.scope, live.abort.signal))
    )
      throw new ContractError("stale");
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
