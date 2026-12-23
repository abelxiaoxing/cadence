/** Atomic delivery admission, cancellation, active roster, history, and view projections. */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { captureChanges } from "../../task-diff.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import {
  describeWorkerRuntime,
  unattendedRuntime,
  type WorkerRuntime,
} from "../../worker-model.ts";
import { sanitizeData, sanitizeText } from "../../worker-redaction.ts";
import { managedActivity } from "../contracts/activity.ts";
import { ContractError, canonicalJson, decodeId } from "../contracts/core.ts";
import { type ChoiceVersion, modelLabel } from "../contracts/models.ts";
import type { WorkbenchResult } from "../contracts/workbench.ts";
import {
  type DeliveryPlacement,
  decodeDeliveryObservation,
  decodeWorkflowPlan,
  deliveryOutcomes,
  effectiveVerificationMode,
  type FrozenTestDefect,
  type ProposalInput,
  WorkflowInputError,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowRequest,
  type WorkflowRun,
  workflowWrites,
} from "../contracts/workflow.ts";
import type { AcceptedWorkResult } from "../owner.ts";
import { hash } from "../private-files.ts";
import { RepositoryCoordination } from "../repository-coordination.ts";
import { RUN_ENVIRONMENT_POLICY } from "../run-environment.ts";
import { UnacceptedConversationCommand } from "../workbench-send-refusal.ts";
import { proposalDigest } from "../workflow-acceptance.ts";
import { deliveryObservation, WorkflowDelivery } from "../workflow-delivery.ts";
import {
  DERIVED_FILE,
  PROJECT_CONFIG,
  projectChecks,
  projectConfig,
  readDerived,
} from "../workflow-derived.ts";
import {
  contentsIdentity,
  deliveryTarget,
  WorkflowRefusal,
  workflowObservation,
} from "../workflow-git.ts";
import {
  discoverManagedLinks,
  validateManagedLinks,
} from "../workflow-links.ts";
import {
  type ObservedSeed,
  observeContinuationSeed,
  selectAmendment,
  sourceAgreement,
} from "../workflow-seed.ts";
import type { WorkflowMerge } from "./merge.ts";
import { readAcceptedWorkflow, WorkflowReader } from "./reader.ts";
import type { WorkflowResearch } from "./research.ts";
import { bindRoles } from "./role-models.ts";
import type { WorkflowStore } from "./store.ts";
import {
  clipBytes,
  type Live,
  OWNER_RUNTIME,
  RECORD_BYTES,
  runtimeSummary,
  UnacceptedWorkflowCommand,
} from "./types.ts";

const PROSE_PLAN_FIELDS = new Set([
  "goal",
  "design",
  "decisions",
  "acceptance",
  "assumptions",
  "outcomes",
]);

function executablePlanFields(plan: ProposalInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(plan)) {
    if (!PROSE_PLAN_FIELDS.has(key)) out[key] = value;
  }
  return out;
}

/** Reject any known secret, control char, URL credential or sensitive key
 * anywhere in an agreement, and reject any heuristic match in executable/bound
 * fields so commands, paths, amendments and policies are never silently altered. */
function assertAgreementClean(
  plan: ProposalInput,
  secrets: readonly string[],
): void {
  if (
    sanitizeData(plan, secrets, { heuristics: false }) !== canonicalJson(plan)
  )
    throw new ContractError("forbidden");
  const bound = executablePlanFields(plan);
  if (sanitizeData(bound, secrets) !== canonicalJson(bound))
    throw new ContractError("forbidden");
}

function assertProposalClean(
  proposal: WorkflowProposal,
  secrets: readonly string[],
): void {
  if (
    sanitizeData(proposal, secrets, { heuristics: false }) !==
    canonicalJson(proposal)
  )
    throw new ContractError("forbidden");
  const bound = {
    ...proposal,
    plan: executablePlanFields(proposal.plan),
  };
  if (sanitizeData(bound, secrets) !== canonicalJson(bound))
    throw new ContractError("forbidden");
}

function assertExecutableAcceptance(plan: WorkflowPlan) {
  const outcomes = deliveryOutcomes(plan);
  if (
    effectiveVerificationMode(plan) === "red-green" &&
    outcomes.some((row) => row.kind === "behavior") &&
    !plan.testFile &&
    !plan.testFiles &&
    !plan.checks.some((c) => c.tier !== "heavy")
  )
    throw new WorkflowRefusal(
      "invalid",
      "checks: red-green behavior requires an approved fast check or a project testFile or testFiles command.",
    );
  if (
    outcomes.some((row) => row.kind === "preserve") &&
    !plan.baselineChecks.length
  )
    throw new WorkflowRefusal(
      "invalid",
      "baselineChecks: preserve requires an explicit check of existing behavior that passes before editing.",
    );
}
export interface AdmittedWorkflowEvent {
  runId: string;
  kind: "research" | "delivery";
  conversationId?: string;
  consumedDesign?: { id: string; revision: number };
  dismissedDesign?: { id: string; revision: number };
}
export interface WorkflowCommandOptions {
  definite?: boolean;
  /** Optional submitted design consumed by this delivery admission. */
  consumedDesign?: { id: string; revision: number };
  /** Optional finished discuss-only design dismissed on delivery admission. */
  dismissedDesign?: { id: string; revision: number };
  /** Validated on new admissions (never on receipt lookup), before persisting
   * records or registering work. */
  validateAdmission?(): void;
  /** After every admission check, before persisting records or registering work.
   * Never called on receipt lookup. */
  beforeAdmission?(): void;
}

export class WorkflowQueries {
  private readonly reader: WorkflowReader;
  onAdmitted?: (event: AdmittedWorkflowEvent) => void;

  constructor(
    private readonly store: WorkflowStore,
    private readonly research: WorkflowResearch,
    private readonly merge: WorkflowMerge,
    private readonly onExecute: (
      live: Live,
      request: WorkflowRequest,
    ) => Promise<AcceptedWorkResult>,
  ) {
    this.reader = new WorkflowReader({
      root: store.root,
      files: {
        read: (...args) => store.files.read(...args),
        directory: (...args) => store.files.directory(...args),
      },
      secrets: () => store.secrets(),
      assertCurrent: () => store.o.owner?.lease?.assert(),
      liveRun: (id) => store.active.get(id)?.run,
      liveTranscript: (id, childRunId) =>
        store.active.get(id)?.transcripts?.get(childRunId),
      resolveView: (id) => this.view(id),
    });
  }

  private observation(
    plan: WorkflowPlan,
    runtime: WorkerRuntime,
    cwd: string,
    amendment?: FrozenTestDefect,
  ) {
    if (plan.delivery === "local-merge") {
      const root = this.store.cwd
        .replaceAll("\\", "/")
        .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const checkoutPath = new RegExp(
        root + "(?=$|[/\\s\"';&|)<>])",
        process.platform === "win32" ? "iu" : "u",
      );
      for (const stage of [
        "setup",
        "baselineChecks",
        "checks",
        "build",
      ] as const) {
        for (const [i, step] of (plan[stage] ?? []).entries()) {
          if (checkoutPath.test(step.command.replaceAll("\\", "/")))
            throw new WorkflowRefusal(
              "invalid",
              stage +
                "[" +
                i +
                "].command: use the isolated worktree, not the original checkout path",
            );
        }
      }
    }
    const source = workflowObservation(this.store.cwd, plan);
    if (plan.delivery === "local-merge" && plan.links?.length)
      validateManagedLinks(
        this.store.cwd,
        plan.links,
        workflowWrites(plan),
        true,
      );
    // Target placement follows the named branch. Only a continuation binds
    // a separate, proven starting commit in its source projection.
    const placement = (): DeliveryPlacement => {
      const { head: _head, ...target } = deliveryTarget(this.store.cwd, source);
      return { target };
    };
    const delivery = plan.delivery === "local-merge" ? placement() : undefined;
    const seed =
      plan.continueFrom && delivery
        ? observeContinuationSeed(this.store, plan, delivery, cwd, amendment)
        : undefined;
    const continuation = seed?.projection;
    return {
      source,
      delivery,
      seed,
      continuation,
      digest: hash(
        canonicalJson({
          runtime,
          environment: RUN_ENVIRONMENT_POLICY,
          source: { branch: source.branch, identity: source.identity },
          delivery: delivery ?? null,
          ...(continuation ? { continuation } : {}),
          working:
            plan.delivery === "working-copy"
              ? captureChanges(this.store.cwd).fingerprint
              : null,
        }),
      ),
    };
  }

  proposal(id: string): WorkflowProposal {
    return this.store.readProposal(id);
  }

  /** Validate and construct an immutable execution agreement without writing
   * anything to disk yet (all field/policy/Git/syntax refusals stay effect-free). */
  private buildAgreement(
    commandId: string,
    request: ProposalInput,
    model: ChoiceVersion,
  ) {
    this.store.floor();
    let amendment: FrozenTestDefect | undefined;
    const secrets = this.store.secrets();
    let input: WorkflowPlan;
    if ("goal" in request) input = request;
    else {
      const original = sourceAgreement(
        this.store,
        decodeId(request.continueFrom),
      ).plan;
      const {
        runnerInputs: _runner,
        testFile: _file,
        testFiles: _batch,
        ...terms
      } = original;
      input = {
        ...terms,
        continueFrom: request.continueFrom,
        checks: [...terms.checks, ...(request.checks ?? [])],
      };
    }
    if (input.continueFrom)
      amendment = selectAmendment(
        this.store,
        input.continueFrom,
        "goal" in request ? undefined : request.amendment,
      );
    assertAgreementClean(input, secrets);
    const inputPlan = decodeWorkflowPlan(input);
    const checks = projectChecks(this.store.cwd, inputPlan.checks);
    if (sanitizeData(checks, secrets) !== canonicalJson(checks))
      throw new WorkflowRefusal(
        "forbidden",
        `${PROJECT_CONFIG}: checks contain protected text`,
      );
    const sanitized = decodeWorkflowPlan({ ...inputPlan, checks });
    if (sanitized.testFiles !== undefined)
      throw new WorkflowRefusal(
        "invalid",
        "testFiles: only the owner can bind the batch command",
      );
    if (sanitized.testFile !== undefined)
      throw new WorkflowRefusal(
        "invalid",
        "testFile: only the owner can bind the project command",
      );
    if (sanitized.runnerInputs !== undefined)
      throw new WorkflowRefusal(
        "invalid",
        "runnerInputs: only the owner can bind project inputs",
      );
    const config = projectConfig(this.store.cwd);
    for (const field of [
      config.testFiles ? "testFiles" : "testFile",
      "runnerInputs",
    ] as const) {
      const value = config[field];
      if (!value) continue;
      if (sanitizeData(value, secrets) !== canonicalJson(value))
        throw new WorkflowRefusal(
          "forbidden",
          `${field} contains protected text`,
        );
      sanitized[field] = value;
    }
    decodeWorkflowPlan(sanitized);
    for (const [i, id] of (sanitized.investigations ?? []).entries()) {
      if (!this.research.investigated(id))
        throw new WorkflowRefusal(
          "invalid",
          `investigations[${i}]: "${id}" is not a recorded investigation in this project`,
        );
    }
    assertExecutableAcceptance(sanitized);
    if (Array.isArray(sanitized.build) && sanitized.build.length === 0) {
      let declared: ReturnType<typeof readDerived> = [];
      try {
        declared = readDerived(this.store.cwd);
      } catch {
        // An invalid/unusable .cadence/derived.json may still be bypassed via explicit build: [].
      }
      if (declared.length)
        throw new WorkflowRefusal(
          "invalid",
          `build: ${PROJECT_CONFIG} or ${DERIVED_FILE} declares ${declared.map((b) => b.name).join(", ")}; omit build (or pass null) to bind repository-declared derived builds automatically instead of overriding them to empty [], or declare explicit replacement build steps`,
        );
    }
    const built =
      sanitized.build === undefined
        ? this.withDerived(sanitized, secrets)
        : sanitized;
    const plan: WorkflowPlan =
      built.links === undefined
        ? {
            ...built,
            links:
              built.delivery === "local-merge" && !built.policy?.installs
                ? discoverManagedLinks(
                    this.store.cwd,
                    workflowWrites(built),
                  ).filter((l) => sanitizeText(l.path, secrets) === l.path)
                : [],
          }
        : built;
    // The POSIX runner invokes /bin/sh -c. Ask the same shell to parse only;
    // no expansion, redirection or command may run before admission.
    if (process.platform !== "win32") {
      for (const field of [
        "setup",
        "baselineChecks",
        "checks",
        "build",
      ] as const) {
        for (const [index, step] of (plan[field] ?? []).entries()) {
          const parsed = spawnSync("/bin/sh", ["-n", "-c", step.command], {
            cwd: this.store.cwd,
            env: {},
            stdio: "ignore",
          });
          if (parsed.error || parsed.signal || parsed.status === null)
            throw new WorkflowRefusal(
              "unavailable",
              "Could not check /bin/sh command syntax.",
            );
          if (parsed.status !== 0)
            throw new WorkflowRefusal(
              "invalid",
              `${field}[${index}].command: invalid /bin/sh syntax; check quoting and shell operators`,
            );
        }
      }
    }
    const selected = this.store.model(model);
    const cwd = this.store.contexts.capture(model).cwd;
    const runtime = unattendedRuntime(
      this.store.o.models.workerSettings(cwd, selected),
    );
    const observed = this.observation(plan, runtime, cwd, amendment);
    const { source, digest, delivery, continuation, seed } = observed;
    const roleModels = bindRoles(this.store);
    if (continuation && roleModels?.planning)
      throw new WorkflowRefusal(
        "invalid",
        "continueFrom: incompatible with an explicit planning model",
      );
    const proposal: WorkflowProposal = {
      ...(roleModels ? { roleModels } : {}),
      ...(delivery ? { delivery } : {}),
      ...(continuation ? { continuation } : {}),
      id: commandId,
      epoch: this.store.o.owner.lease.registration.epoch,
      model,
      plan,
      cwd,
      checkoutRoot: this.store.cwd,
      observation: digest,
      display: {
        runtime: sanitizeText(runtimeSummary(runtime), secrets),
        model: sanitizeText(modelLabel(selected), secrets),
        branch: sanitizeText(source.branch, secrets),
      },
      digest: proposalDigest(plan, delivery, roleModels, continuation),
    };
    assertProposalClean(proposal, secrets);
    return { proposal, source, runtime, seed };
  }

  /** An agreement that leaves `build` out takes the repository's own
   * declaration; it is bound into the immutable execution agreement. */
  private withDerived(
    plan: WorkflowPlan,
    secrets: readonly string[],
  ): WorkflowPlan {
    const build = readDerived(this.store.cwd);
    if (!build.length) return { ...plan, build };
    if (sanitizeData(build, secrets) !== canonicalJson(build))
      throw new WorkflowRefusal(
        "invalid",
        `${DERIVED_FILE}: holds text that matches a known secret; pass build explicitly`,
      );
    try {
      return decodeWorkflowPlan({ ...plan, build });
    } catch (error) {
      if (!(error instanceof WorkflowInputError)) throw error;
      throw new WorkflowRefusal("invalid", `${DERIVED_FILE}: ${error.message}`);
    }
  }

  projectDelivery(run: WorkflowRun): WorkflowRun {
    return run.delivery
      ? {
          ...run,
          delivery: decodeDeliveryObservation(
            JSON.parse(sanitizeData(run.delivery, this.store.secrets())),
          ),
        }
      : run;
  }

  activity() {
    const secrets = this.store.active.size
      ? (this.store.o.secrets?.() ?? [])
      : [];
    return [...this.store.active.values()].map((live) =>
      managedActivity({
        id: live.run.id,
        source: "workflow",
        execution: live.execution,
        root: this.store.o.coordination.store.root,
        epoch: live.run.epoch,
        now: Date.now(),
        title: live.run.goal ? sanitizeText(live.run.goal, secrets) : null,
        executionCwd: live.run.delivery?.worktreeRoot ?? null,
        phase: live.abort.signal.aborted
          ? "stopping"
          : live.run.status === "queued"
            ? "queued"
            : live.run.phase === "finished"
              ? "settling"
              : live.run.phase,
      }),
    );
  }

  activeRuns(): WorkbenchResult & { kind: "workflow-active" } {
    this.store.o.owner.lease.assert();
    const secrets = this.store.secrets();
    return {
      kind: "workflow-active",
      // Identity, attribution and state only: the list must stay complete
      // however many runs are live (a missing run reads as never accepted),
      // so each entry is small. `view` gives the whole run.
      runs: [...this.store.active.values()].map(({ run }) =>
        this.reader.projectSummary(run, secrets),
      ),
    };
  }

  /** Bounded readonly listing. Progress is not an empty or complete page. */
  history(
    after: string | null,
    scan?: string,
  ): Extract<
    WorkbenchResult,
    { kind: "workflow-history" | "workflow-history-progress" }
  > {
    return this.reader.history(after, scan);
  }

  closeHistory(): void {
    this.reader.closeHistory();
  }

  async join(id: string): Promise<void> {
    await this.store.active.get(id)?.original;
  }

  view(id: string, before?: number): WorkbenchResult {
    return this.reader.view(id, before);
  }

  transcript(id: string, stepId: string, page?: number): WorkbenchResult {
    return this.reader.transcript(id, stepId, page);
  }

  detail(id: string, stepId: string): WorkbenchResult {
    return this.reader.detail(id, stepId);
  }

  agreement(id: string): WorkbenchResult {
    return this.reader.agreement(id);
  }

  /** Cancel is an observation plus a stop request; it stays available while the
   * owner is quarantined or stopping (which have already requested stops). */
  private cancel(commandId: string, epoch: string, runId: string) {
    this.store.o.owner.lease.assert();
    if (epoch !== this.store.o.owner.lease.registration.epoch)
      throw new ContractError("stale");
    this.store.active
      .get(runId)
      ?.abort.abort({ source: "user", reason: "cancel", target: runId });
    return { ...this.view(runId), commandId } as WorkbenchResult;
  }

  /** `definite` is for callers whose own command identity is this one (the
   * native workflow route): a refusal is then reported as having had no effect
   * only when that is provable. Callers that already recorded evidence for
   * this identity (browser approval) must not request it. */
  command(
    commandId: string,
    epoch: string,
    r: WorkflowRequest,
    options: WorkflowCommandOptions = {},
  ): WorkbenchResult {
    if (r.action === "cancel") return this.cancel(commandId, epoch, r.runId);
    if (!options.definite)
      return this.admit(
        commandId,
        epoch,
        r,
        options.beforeAdmission ?? (() => {}),
        options.consumedDesign,
        options.dismissedDesign,
        options.validateAdmission,
      );
    let effects = true;
    try {
      effects =
        this.store.o.owner.state !== "idle" || this.attempted(commandId);
      return this.admit(
        commandId,
        epoch,
        r,
        () => {
          effects = true;
          options.beforeAdmission?.();
        },
        options.consumedDesign,
        options.dismissedDesign,
        options.validateAdmission,
      );
    } catch (error) {
      if (
        !effects &&
        !(error instanceof UnacceptedConversationCommand) &&
        this.store.o.owner.state === "idle"
      ) {
        if (error instanceof WorkflowInputError)
          throw new UnacceptedWorkflowCommand("invalid", error.message);
        if (error instanceof ContractError)
          throw new UnacceptedWorkflowCommand(
            error.code,
            error instanceof WorkflowRefusal ? error.detail : undefined,
          );
      }
      throw error;
    }
  }

  /** Any earlier record of this command identity makes a refusal uncertain:
   * a retry must observe the original, never be reported as unattempted. */
  private attempted(commandId: string) {
    const id = decodeId(commandId);
    if (this.store.active.has(id)) return true;
    return (
      this.store.files.directory(join(this.store.root, "runs", id)) ||
      !!this.store.files.read(
        join(this.store.root, "proposals", `${id}.json`),
        RECORD_BYTES,
      )
    );
  }

  private admit(
    commandId: string,
    epoch: string,
    r: Exclude<WorkflowRequest, { action: "cancel" }>,
    effect: () => void,
    consumedDesign?: { id: string; revision: number },
    dismissedDesign?: { id: string; revision: number },
    validateAdmission?: () => void,
  ): WorkbenchResult {
    this.store.current();
    if (epoch !== this.store.o.owner.lease.registration.epoch)
      throw new ContractError("stale");
    const secrets = this.store.secrets();
    if (
      r.action === "research" &&
      r.roots?.some((p) => sanitizeText(p, secrets) !== p)
    )
      throw new ContractError("forbidden");
    const request: WorkflowRequest =
      r.action === "research"
        ? {
            ...r,
            goal: clipBytes(sanitizeText(r.goal, secrets), 8192),
            questions: r.questions.map((q) =>
              clipBytes(sanitizeText(q, secrets), 8192),
            ),
          }
        : r;
    // A receipt lookup observes the same admitted original, never starts it again.
    const acceptedPath = this.store.path(commandId, "accepted.json");
    const prior = this.store.files.read(acceptedPath, RECORD_BYTES);
    if (prior) {
      const saved = readAcceptedWorkflow(
        this.store.files,
        this.store.root,
        commandId,
      );
      if (
        !saved ||
        saved.epoch !== epoch ||
        canonicalJson(saved.request) !== canonicalJson(request)
      )
        throw new ContractError("conflict");
      return { ...this.view(commandId), commandId } as WorkbenchResult;
    }
    if (request.action === "deliver")
      assertAgreementClean(request.plan, secrets);
    if (this.store.files.directory(dirname(acceptedPath)))
      throw new ContractError("quarantine");
    validateAdmission?.();
    let proposal: WorkflowProposal | undefined;
    let seed: ObservedSeed | undefined;
    let delivery: WorkflowRun["delivery"];
    let declared: string | undefined;
    let runtime: WorkerRuntime;
    if (request.action === "deliver") {
      // Independent conversations can work in isolated candidates. One
      // conversation still has only one accepted implementation at a time.
      const conversation = request.model.conversation?.id;
      if (
        [...this.store.active.values()].some(
          (live) =>
            live.proposal &&
            live.execution.version.conversation?.id === conversation,
        )
      )
        throw new WorkflowRefusal(
          "conflict",
          "This conversation already has an active delivery queued or running. Wait for it to finish or start a separate conversation for another task.",
        );
      const built = this.buildAgreement(commandId, request.plan, request.model);
      proposal = built.proposal;
      runtime = built.runtime;
      seed = built.seed;
      const writes = workflowWrites(proposal.plan);
      const publicGoal = clipBytes(
        sanitizeText(proposal.plan.goal, secrets),
        8192,
      );
      if (proposal.delivery) {
        delivery = deliveryObservation(
          {
            // The baseline: the seed base when continuing, otherwise the target branch head at admission.
            target: {
              ...proposal.delivery.target,
              head: seed ? seed.projection.base : built.source.head,
            },
          },
          this.store.worktreeRoot,
          commandId,
          publicGoal,
        );
        if (sanitizeData(delivery, secrets) !== canonicalJson(delivery))
          throw new ContractError("forbidden");
      }
      if (proposal.plan.delivery === "working-copy")
        declared = contentsIdentity(this.store.cwd, writes);
    } else if (request.action === "research") {
      const selected = this.store.model(request.model);
      runtime = unattendedRuntime(
        this.store.o.models.workerSettings(
          this.store.contexts.capture(request.model).cwd,
          selected,
        ),
      );
      this.store.floor();
    } else throw new ContractError("invalid");
    const execution = this.store.contexts.capture(
      proposal?.model ??
        (request.action === "research"
          ? request.model
          : (() => {
              throw new ContractError("invalid");
            })()),
    );
    const roleModels = proposal ? proposal.roleModels : bindRoles(this.store);
    const adjustments = Object.entries(roleModels ?? {}).flatMap(([role, b]) =>
      b.selected &&
      b.selected.thinking !== b.requested.thinking &&
      (request.action !== "research" || role === "research")
        ? [
            `${role}: ${b.selected.provider}/${b.selected.model} · requested thinking ${b.requested.thinking}, using ${b.selected.thinking}.`,
          ]
        : [],
    );
    const run: WorkflowRun = {
      ...(proposal ? { stage: "Prepare" as const } : {}),
      ...(roleModels ? { roleModels: structuredClone(roleModels) } : {}),
      ...(delivery ? { delivery } : {}),
      execution,
      id: commandId,
      epoch,
      goal: proposal
        ? clipBytes(sanitizeText(proposal.plan.goal, secrets), 8192)
        : request.action === "research"
          ? request.goal
          : "",
      diagnostics: {
        acceptedAt: Date.now(),
        acquiredAt: null,
        settledAt: null,
        owner: {
          ...OWNER_RUNTIME,
          entry: diagnosticText(OWNER_RUNTIME.entry, 4096, secrets),
        },
      },
      status: "queued",
      phase: request.action === "research" ? "research" : "planning",
      steps: [],
      stepsBefore: 0,
      revision: 0,
      notice: adjustments.length ? this.store.notice(...adjustments) : "",
      mergedCommit: null,
      humanReviewed: false,
    };
    const abort = new AbortController();
    let begin!: () => void;
    let fail!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      begin = resolve;
      fail = reject;
    });
    const live: Live = {
      runtime,
      execution,
      run,
      abort,
      original: ready.then(() => this.onExecute(live, request)),
      proposal,
      ...(seed ? { seed } : {}),
      declared,
      delivered: new Set(),
      notes: adjustments,
      routing: {},
      verification: {},
      knowledge: {},
      landing: {},
    };
    effect();
    // Construction reserves no Git or filesystem resources.
    if (live.run.delivery) {
      live.landing.landed = this.merge.markLane(live.run.delivery);
      live.delivery = new WorkflowDelivery(
        live.run.delivery,
        new RepositoryCoordination(
          this.store.o.coordination,
          this.store.cwd,
          live.run.epoch,
          live.run.id,
          () => this.store.o.owner.lease.assert(),
          () => this.store.o.owner.quarantine(),
        ),
        () => this.store.save(live),
        {
          recordCheckpoints: (entries) => {
            this.store.persist(
              this.store.path(live.run.id, "checkpoints.json"),
              {
                checkpoints: entries,
              },
            );
          },
          recordBranchUpdate: (entry) => {
            this.store.persist(
              this.store.path(live.run.id, "branch-update.json"),
              entry,
            );
          },
          managedLinks: (cwd) => this.store.confirmedLinks(live, cwd),
        },
      );
    }
    this.store.active.set(commandId, live);
    try {
      this.store.o.owner.trackConversation(live.original, () =>
        abort.abort({ source: "service", reason: "stop", target: commandId }),
      );
    } catch (error) {
      // The owner refused the conversation: roll the admission back so the
      // original settles as a rejection instead of pending forever.
      this.store.active.delete(commandId);
      fail(error);
      void live.original.catch(() => {});
      throw error;
    }
    try {
      if (proposal) {
        this.store.write(
          join(this.store.root, "proposals", `${decodeId(commandId)}.json`),
          proposal,
        );
      }
      this.store.write(acceptedPath, {
        epoch,
        request,
        ...(proposal
          ? { proposalId: proposal.id, digest: proposal.digest }
          : {}),
        execution,
        acceptedAt: run.diagnostics?.acceptedAt,
      });
      this.store.write(this.store.path(commandId, "runtime.json"), {
        identity: hash(canonicalJson(runtime)),
        ...(roleModels ? { roleModels } : {}),
        summary: describeWorkerRuntime(runtime),
      });
      live.file = this.store.write(
        this.store.path(commandId, "state.json"),
        run,
      );
    } catch (e) {
      abort.abort();
      begin();
      throw e;
    }
    this.onAdmitted?.({
      runId: commandId,
      kind: request.action === "research" ? "research" : "delivery",
      conversationId: execution.version.conversation?.id,
      ...(consumedDesign ? { consumedDesign } : {}),
      ...(dismissedDesign ? { dismissedDesign } : {}),
    });
    begin();
    return {
      kind: "workflow",
      commandId,
      response: {
        type: "run",
        run: this.reader.projectRun(run, secrets, true),
      },
    };
  }
}
