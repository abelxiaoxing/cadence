/** Atomic delivery admission, cancellation, active roster, history, and view projections. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { captureChanges } from "../../task-diff.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import {
  describeWorkerRuntime,
  unattendedRuntime,
  type WorkerRuntime,
} from "../../worker-model.ts";
import { sanitizeData, sanitizeText } from "../../worker-redaction.ts";
import { readBounded, safeDirectory } from "../../workspace.ts";
import { managedActivity } from "../contracts/activity.ts";
import {
  ContractError,
  canonicalJson,
  closed,
  decodeId,
  parseWireJson,
} from "../contracts/core.ts";
import {
  buildGoalContract,
  type EpicLedger,
  normalizeEpicLimits,
  type SubmittedDesignSnapshot,
} from "../contracts/epic.ts";
import {
  type ChoiceVersion,
  type ExecutionContext,
  modelLabel,
} from "../contracts/models.ts";
import type { WorkbenchResult } from "../contracts/workbench.ts";
import {
  currentAgreementTerms,
  type DeliveryPlacement,
  decodeContinuationInput,
  decodeDeliveryObservation,
  decodeWorkflowPlan,
  decodeWorkflowRun,
  deliveryOutcomes,
  isArchivedPlan,
  isHistoricalTestFirst,
  type ProposalInput,
  WORKFLOW_LIMITS,
  type WorkflowCheck,
  WorkflowInputError,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowRequest,
  type WorkflowRun,
  workflowPlanInput,
  workflowWrites,
} from "../contracts/workflow.ts";
import { assertConversationDirectory } from "../conversation-contexts.ts";
import type { AcceptedWorkResult } from "../owner.ts";
import { hash } from "../private-files.ts";
import { RepositoryCoordination } from "../repository-coordination.ts";
import { RUN_ENVIRONMENT_POLICY } from "../run-environment.ts";
import { UnacceptedConversationCommand } from "../workbench-send-refusal.ts";
import { proposalDigest } from "../workflow-acceptance.ts";
import { decodeRoutePlan } from "../workflow-controller.ts";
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
  gitAnswer,
  gitRead,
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
  sourceAgreement,
} from "../workflow-seed.ts";
import {
  latestCompletedWaveCommit,
  readEpicLedger,
  sanitizeEpicProjection,
  saveEpicLedger,
  syncEpicStateFile,
  validateRollbackTarget,
} from "./epic-store.ts";
import type { WorkflowMerge } from "./merge.ts";
import { readAcceptedWorkflow, WorkflowReader } from "./reader.ts";
import type { WorkflowResearch } from "./research.ts";
import { bindRoles, selector } from "./role-models.ts";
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
  "spec",
  "design",
  "decisions",
  "acceptance",
  "assumptions",
  "outcomes",
]);

const PROSE_CONTRACT_FIELDS = new Set([
  "goal",
  "spec",
  "milestones",
  "nonGoals",
  "submittedDesign",
]);

function executablePlanFields(plan: ProposalInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(plan)) {
    if (PROSE_PLAN_FIELDS.has(key)) continue;
    if (
      key === "contract" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const boundContract: Record<string, unknown> = {};
      for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) {
        if (!PROSE_CONTRACT_FIELDS.has(ck)) boundContract[ck] = cv;
      }
      out[key] = boundContract;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Pure readonly probe of `package.json` verification scripts used ONLY when
 * a slim `{ goal, spec }` input omits `checks` and `.cadence/config.json`
 * declares no checks. Never executes commands or writes disk. */
function probeRepositoryChecks(root: string): WorkflowCheck[] {
  try {
    const raw = readBounded(join(root, "package.json"), 64 * 1024);
    if (!raw) return [];
    const pkg = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(raw),
    ) as {
      scripts?: Record<string, unknown>;
    };
    const scripts = pkg?.scripts;
    if (!scripts || typeof scripts !== "object") return [];
    const runner =
      existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))
        ? "bun"
        : "npm";
    const candidates: [string, string][] = [
      ["verify", `${runner} run verify`],
      ["check", `${runner} run check`],
      ["test", runner === "bun" ? "bun test" : "npm test"],
      ["typecheck", `${runner} run typecheck`],
    ];
    for (const [name, command] of candidates) {
      const script = scripts[name];
      if (
        typeof script === "string" &&
        script.trim() &&
        !/no test specified/iu.test(script)
      ) {
        return [{ name, command, tier: "fast" }];
      }
    }
    return [];
  } catch {
    return [];
  }
}

function isSlimSpecRequest(request: ProposalInput): boolean {
  if (!("goal" in request)) return false;
  const raw = request as unknown as Record<string, unknown>;
  if (typeof raw.spec !== "string") return false;
  if (
    raw.design === undefined ||
    raw.decisions === undefined ||
    raw.acceptance === undefined ||
    raw.assumptions === undefined ||
    raw.setup === undefined ||
    raw.baselineChecks === undefined ||
    raw.checks === undefined ||
    raw.delivery === undefined ||
    raw.areas === undefined ||
    raw.documents === undefined ||
    raw.investigations === undefined ||
    raw.policy === undefined ||
    raw.installs !== undefined
  )
    return true;
  if (
    Array.isArray(raw.checks) &&
    raw.checks.some((entry) => typeof entry === "string")
  )
    return true;
  return false;
}

/** Reject any known secret, control char, URL credential or sensitive key
 * anywhere in an agreement, and reject any heuristic match in executable/bound
 * fields so commands, paths and policies are never silently altered. */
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
  if (
    deliveryOutcomes(plan).some((row) => row.kind === "preserve") &&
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
  /** Optional submitted design answer snapshot to freeze onto the GoalContract. */
  submittedDesign?: SubmittedDesignSnapshot;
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

  private observation(plan: WorkflowPlan, runtime: WorkerRuntime, cwd: string) {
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
        ? observeContinuationSeed(this.store, plan, delivery, cwd)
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

  private expandSlimDeliverPlan(
    request: ProposalInput,
    secrets: readonly string[],
    submittedDesign?: SubmittedDesignSnapshot,
  ): WorkflowPlan {
    assertAgreementClean(request, secrets);
    const raw = request as unknown as Record<string, unknown>;
    const omittedChecks = raw.checks === undefined;
    return workflowPlanInput(request, {
      ...(submittedDesign ? { submittedDesign } : {}),
      projectChecks: (extra) => {
        const bound = projectChecks(this.store.cwd, extra);
        if (bound.length || !omittedChecks) return bound;
        return probeRepositoryChecks(this.store.cwd);
      },
    });
  }

  /** Validate and construct an immutable execution agreement without writing
   * anything to disk yet (all field/policy/Git/syntax refusals stay effect-free). */
  private buildAgreement(
    commandId: string,
    request: ProposalInput,
    model: ChoiceVersion,
    submittedDesign?: SubmittedDesignSnapshot,
  ) {
    this.store.floor();
    const secrets = this.store.secrets();
    let input: WorkflowPlan;
    let isContinuation = false;
    let continuationHadContract = false;
    if ("goal" in request) {
      input = isSlimSpecRequest(request)
        ? this.expandSlimDeliverPlan(request, secrets, submittedDesign)
        : request;
      if (input.continueFrom) {
        isContinuation = true;
        try {
          continuationHadContract = Boolean(
            sourceAgreement(this.store, input.continueFrom).plan.contract,
          );
        } catch {
          continuationHadContract = false;
        }
      }
    } else {
      isContinuation = true;
      const { continueFrom, checks } = decodeContinuationInput(request);
      const original = sourceAgreement(this.store, continueFrom).plan;
      continuationHadContract = Boolean(original.contract);
      const {
        agreementVersion: _version,
        runnerInputs: _runner,
        testFile: _file,
        testFiles: _batch,
        ...terms
      } = currentAgreementTerms(original);
      input = {
        ...terms,
        continueFrom,
        checks: [...terms.checks, ...(checks ?? [])],
      };
    }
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
    const plan: WorkflowProposal["plan"] = {
      ...built,
      agreementVersion: 1,
      links:
        built.links ??
        (built.delivery === "local-merge" && !built.policy?.installs
          ? discoverManagedLinks(this.store.cwd, workflowWrites(built)).filter(
              (l) => sanitizeText(l.path, secrets) === l.path,
            )
          : []),
    };
    // Freeze the immutable GoalContract before sealing the agreement digest.
    // For continuations whose source predates `contract`, preserve exact term equality.
    if (!isContinuation || continuationHadContract) {
      const observedBranch =
        plan.delivery === "local-merge"
          ? (() => {
              try {
                return workflowObservation(this.store.cwd, plan).branch;
              } catch {
                return plan.contract?.targetBranch;
              }
            })()
          : undefined;
      const baseLimits = normalizeEpicLimits(
        plan.limits ?? plan.contract?.limits,
      );
      const maxWorkers = config.concurrency?.maxWorkers;
      const effectiveLimits =
        maxWorkers !== undefined
          ? {
              ...baseLimits,
              maxParallel: Math.min(baseLimits.maxParallel, maxWorkers),
            }
          : baseLimits;
      const effectiveDesign = submittedDesign ?? plan.contract?.submittedDesign;
      const fallbackSpec = clipBytes(
        [
          plan.design,
          plan.acceptance ? `## Acceptance\n${plan.acceptance}` : "",
          plan.decisions ? `## Non-Goals\n${plan.decisions}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        32768,
      );
      const frozenContract = buildGoalContract({
        goal: plan.goal,
        spec: plan.spec ?? plan.contract?.spec ?? fallbackSpec,
        delivery: plan.delivery,
        installs: Boolean(plan.policy?.installs),
        ...(observedBranch ? { targetBranch: observedBranch } : {}),
        limits: effectiveLimits,
        ...(plan.contract?.milestones?.length
          ? { milestones: plan.contract.milestones }
          : {}),
        ...(plan.contract?.nonGoals?.length
          ? { nonGoals: plan.contract.nonGoals }
          : {}),
        ...(effectiveDesign ? { submittedDesign: effectiveDesign } : {}),
      });
      plan.contract = frozenContract;
      if (plan.limits !== undefined || maxWorkers !== undefined) {
        plan.limits = effectiveLimits;
      }
    }
    // Owner-bound links, frozen GoalContract and schema marker must fit the stored plan.
    canonicalJson(plan, WORKFLOW_LIMITS.bytes);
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
    const observed = this.observation(plan, runtime, cwd);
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

  detail(
    id: string,
    stepId: string,
    page?: number,
    pageSize?: number,
  ): WorkbenchResult {
    return this.reader.detail(id, stepId, page, pageSize);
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
    if (r.action === "resume") return this.resume(commandId, epoch, r);
    if (r.action === "rollback-wave") return this.rollback(commandId, epoch, r);
    if (!options.definite)
      return this.admit(
        commandId,
        epoch,
        r,
        options.beforeAdmission ?? (() => {}),
        options.consumedDesign,
        options.dismissedDesign,
        options.validateAdmission,
        options.submittedDesign,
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
        options.submittedDesign,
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

  /** Only a confirmed delivery seal can replace planning and assignments.
   * Check it before consuming the breaker. A dev checkpoint is not a seal. */
  private pausedCandidate(
    run: WorkflowRun,
    ledger: EpicLedger,
  ): Live["resumeCandidate"] {
    const d = run.delivery;
    const wave = ledger.waves[ledger.currentWave];
    if (
      run.stage !== "Finish" ||
      !d?.candidate ||
      d.integration.status !== "pending" ||
      d.candidate === d.workspace?.candidateBase
    )
      return;
    const base = d.workspace?.candidateBase;
    const oid = d.candidate;
    const allocation = decodeId(basename(dirname(d.worktreeRoot)));
    const ref = `refs/cadence/runs/${allocation}/checkpoints/${d.checkpointCount}`;
    const journal = this.store.files.read(
      this.store.path(run.id, "checkpoints.json"),
      RECORD_BYTES,
    );
    if (!journal) throw new ContractError("stale");
    const { checkpoints } = closed(
      parseWireJson(journal.bytes.toString("utf8"), RECORD_BYTES),
      ["checkpoints"],
    );
    if (!Array.isArray(checkpoints))
      throw new ContractError("corrupt-selected");
    const last = closed(checkpoints.at(-1), [
      "seq",
      "kind",
      "ref",
      "oid",
      "status",
    ]);
    if (
      !base ||
      d.workspace?.head !== oid ||
      d.lastCheckpoint !== oid ||
      last.seq !== d.checkpointCount ||
      last.kind !== "delivery" ||
      last.status !== "confirmed" ||
      last.ref !== ref ||
      last.oid !== oid ||
      gitAnswer(this.store.cwd, [
        "rev-parse",
        "--verify",
        "--quiet",
        ref,
      ])?.trim() !== oid ||
      gitRead(this.store.cwd, ["show", "-s", "--format=%P", oid]).trim() !==
        base
    )
      throw new WorkflowRefusal(
        "stale",
        "The paused delivery checkpoint changed; cannot resume it.",
      );
    const candidate: NonNullable<Live["resumeCandidate"]> = {
      oid,
      base,
      scope: run.scope ?? [],
    };
    if (wave.planDigest) {
      const file = this.store.files.read(
        this.store.path(run.id, "route.json"),
        RECORD_BYTES,
      );
      if (!file || file.identity !== wave.planDigest)
        throw new ContractError("stale");
      candidate.route = decodeRoutePlan(file.bytes.toString("utf8"), {
        stored: true,
      });
    } else if (ledger.waves.length > 1 || wave.tasks.length) {
      throw new WorkflowRefusal(
        "stale",
        "No bound route for the paused candidate. Use Retry wave to replan.",
      );
    }
    return candidate;
  }

  /** Resolve an active circuit breaker on a paused rolling-wave run and resume
   * execution in-place from `currentWave` (or retry/rollback/abort) without
   * ever re-executing already-completed/merged waves. */
  private resume(
    commandId: string,
    epoch: string,
    r: Extract<WorkflowRequest, { action: "resume" }>,
  ): WorkbenchResult {
    this.store.current();
    if (epoch !== this.store.o.owner.lease.registration.epoch)
      throw new ContractError("stale");
    const runId = decodeId(r.runId);
    if (this.store.active.has(runId))
      throw new WorkflowRefusal(
        "conflict",
        `Run ${runId} is currently active; wait for it to pause before resuming.`,
      );
    const statePath = this.store.path(runId, "state.json");
    const stateSnap = this.store.files.read(statePath, RECORD_BYTES);
    if (!stateSnap)
      throw new WorkflowRefusal("unavailable", `Run ${runId} was not found.`);
    const savedRun = decodeWorkflowRun(
      parseWireJson(stateSnap.bytes.toString("utf8"), RECORD_BYTES),
    );
    if (savedRun.id !== runId) throw new ContractError("corrupt-selected");
    const ledger = readEpicLedger(this.store, runId);
    if (!ledger)
      throw new WorkflowRefusal(
        "unavailable",
        `Run ${runId} has no rolling-wave epic ledger.`,
      );
    if (savedRun.status !== "paused" && ledger.status !== "blocked")
      throw new WorkflowRefusal(
        "conflict",
        `Run ${runId} is not paused (status: ${savedRun.status}).`,
      );
    const activeBreaker = ledger.activeBreaker;
    if (!activeBreaker)
      throw new WorkflowRefusal(
        "conflict",
        `Run ${runId} has no active circuit breaker to resolve.`,
      );
    if (activeBreaker.id !== r.breakerId)
      throw new WorkflowRefusal(
        "stale",
        `Breaker id "${r.breakerId}" does not match active breaker "${activeBreaker.id}".`,
      );
    if (!activeBreaker.options.includes(r.decision))
      throw new WorkflowRefusal(
        "invalid",
        `Decision "${r.decision}" is not allowed for breaker "${activeBreaker.id}" (allowed: ${activeBreaker.options.join(", ")}).`,
      );

    const resolvedBreaker = {
      ...activeBreaker,
      resolvedAt: Date.now(),
      resolution: {
        action: r.decision,
        ...(r.note === undefined ? {} : { note: r.note }),
        commandId: decodeId(commandId),
      },
    };
    const nextLedger: EpicLedger = structuredClone(ledger);
    const breakerWave = nextLedger.waves[activeBreaker.waveIndex];
    if (breakerWave) breakerWave.breaker = resolvedBreaker;
    nextLedger.activeBreaker = null;

    const secrets = this.store.secrets();

    if (r.decision === "abort") {
      nextLedger.status = "canceled";
      const persisted = saveEpicLedger(this.store, nextLedger);
      const updatedRun = syncEpicStateFile(this.store, runId, persisted, {
        status: "canceled",
        phase: "finished",
        mergedCommit:
          savedRun.mergedCommit ?? latestCompletedWaveCommit(persisted),
        notice: this.store.notice(
          `Aborted at wave ${activeBreaker.waveIndex} per user decision on breaker ${activeBreaker.id}.${r.note ? ` Note: ${r.note}` : ""}`,
        ),
      });
      this.store.o.onWorkflowChanged?.({
        conversationId: updatedRun.execution?.version.conversation?.id,
        runId,
        immediate: true,
      });
      return {
        kind: "workflow",
        commandId,
        response: {
          type: "run",
          run: this.reader.projectRun(updatedRun, secrets, false),
        },
      };
    }

    if (r.decision === "rollback-wave") {
      const priorCompleted = activeBreaker.completedWaves.filter(
        (idx) => idx < activeBreaker.waveIndex,
      );
      if (!priorCompleted.length)
        throw new WorkflowRefusal(
          "invalid",
          "No completed wave checkpoint precedes the blocked wave to roll back to.",
        );
      const targetWave = Math.max(...priorCompleted);
      validateRollbackTarget(this.store, runId, targetWave);
      const persisted = saveEpicLedger(this.store, nextLedger);
      return this.launchRollback(
        commandId,
        epoch,
        runId,
        targetWave,
        savedRun,
        stateSnap,
        persisted,
      );
    }

    // "resume" or "retry-wave": continue in-place from currentWave (never re-running completed waves).
    const accepted = readAcceptedWorkflow(
      this.store.files,
      this.store.root,
      runId,
    );
    const proposalId = accepted?.proposalId ?? runId;
    const storedProposal = this.store.readProposal(proposalId);
    if (
      isArchivedPlan(storedProposal.plan) ||
      isHistoricalTestFirst(storedProposal.plan) ||
      accepted?.digest !== storedProposal.digest ||
      storedProposal.digest !==
        proposalDigest(
          storedProposal.plan,
          storedProposal.delivery,
          storedProposal.roleModels,
          storedProposal.continuation,
        ) ||
      storedProposal.plan.contract?.contractDigest !==
        ledger.contract.contractDigest ||
      activeBreaker.waveIndex !== ledger.currentWave
    )
      throw new ContractError("stale");
    const resumeCandidate =
      r.decision === "resume"
        ? this.pausedCandidate(savedRun, ledger)
        : undefined;
    const { execution, runtime } = this.resolveResumedContext(
      storedProposal,
      savedRun,
      epoch,
    );
    const resumedProposal: WorkflowProposal = {
      ...storedProposal,
      epoch,
      model: execution.version,
    };

    if (breakerWave) {
      breakerWave.status = "pending";
      breakerWave.retries = 0;
      delete breakerWave.verifierVerdict;
      breakerWave.tasks = breakerWave.tasks.map((task) => {
        const clearDispute = Boolean(
          task.specDispute &&
            (!task.specDispute.resolution ||
              task.specDispute.resolution.verdict === "escalate"),
        );
        const { specDispute, ...rest } = task;
        return {
          ...rest,
          ...(!clearDispute && specDispute ? { specDispute } : {}),
          state:
            task.state === "failed" || task.state === "blocked"
              ? ("pending" as const)
              : task.state,
          retries: 0,
          scopeViolations: 0,
        };
      });
      if (r.decision === "retry-wave") {
        nextLedger.currentWave = activeBreaker.waveIndex;
      }
    }
    nextLedger.status = "active";

    // Prepare a fresh isolated delivery allocation on the target branch's latest HEAD
    // so worktree paths and taskBranch never collide with pre-pause Wave 0 artifacts.
    let freshDelivery: WorkflowRun["delivery"];
    let declared: string | undefined;
    const publicGoal = clipBytes(
      sanitizeText(resumedProposal.plan.goal, secrets),
      8192,
    );
    if (resumedProposal.plan.delivery === "local-merge") {
      const source = workflowObservation(this.store.cwd, resumedProposal.plan);
      const target = deliveryTarget(this.store.cwd, source);
      if (
        target.branch !== ledger.targetBranch ||
        target.repositoryIdentity !==
          savedRun.delivery?.binding.target.repositoryIdentity
      )
        throw new WorkflowRefusal(
          "stale",
          "Return to the original repository and target branch before resuming.",
        );
      freshDelivery = deliveryObservation(
        { target },
        this.store.worktreeRoot,
        randomUUID(),
        publicGoal,
      );
      if (sanitizeData(freshDelivery, secrets) !== canonicalJson(freshDelivery))
        throw new ContractError("forbidden");
    } else {
      declared = contentsIdentity(
        this.store.cwd,
        workflowWrites(resumedProposal.plan),
      );
    }

    // A new allocation replaces the old path in state.json. Keep the previous
    // allocation discoverable by self-heal even after this run moves on.
    if (savedRun.delivery?.cleanup.status === "retained") {
      const home = dirname(savedRun.delivery.worktreeRoot);
      const marker = join(home, ".cadence-retain");
      if (
        dirname(home) === this.store.worktreeRoot &&
        safeDirectory(home) &&
        !existsSync(marker)
      )
        writeFileSync(marker, runId, { flag: "wx", mode: 0o600 });
    }
    const persistedLedger = saveEpicLedger(this.store, nextLedger);
    const run: WorkflowRun = {
      ...savedRun,
      epoch,
      execution,
      ...(freshDelivery ? { delivery: freshDelivery } : {}),
      mergedCommit:
        savedRun.mergedCommit ?? latestCompletedWaveCommit(persistedLedger),
      status: "queued",
      phase: "planning",
      stage: "Prepare",
      epic: sanitizeEpicProjection(persistedLedger, secrets),
      notice: this.store.notice(
        `Resuming wave ${persistedLedger.currentWave} (${r.decision} on breaker ${activeBreaker.id}).${r.note ? ` Note: ${r.note}` : ""}`,
      ),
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
      original: ready.then(() => this.onExecute(live, r)),
      proposal: resumedProposal,
      resumeCandidate,
      declared,
      delivered: new Set(savedRun.changedFiles ?? []),
      notes: [],
      epic: persistedLedger,
      routing: {},
      verification: {},
      knowledge: {},
      landing: {},
    };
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
              { checkpoints: entries },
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

    this.store.active.set(runId, live);
    try {
      this.store.o.owner.trackConversation(live.original, () =>
        abort.abort({ source: "service", reason: "stop", target: runId }),
      );
    } catch (error) {
      this.store.active.delete(runId);
      fail(error);
      void live.original.catch(() => {});
      throw error;
    }
    try {
      live.file = this.store.write(statePath, run, stateSnap);
    } catch (error) {
      this.store.active.delete(runId);
      abort.abort();
      begin();
      throw error;
    }
    this.store.notifyChanged(live);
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

  /** Trigger a lease-protected per-wave rollback on a paused/settled Epic run. */
  private rollback(
    commandId: string,
    epoch: string,
    r: Extract<WorkflowRequest, { action: "rollback-wave" }>,
  ): WorkbenchResult {
    this.store.current();
    if (epoch !== this.store.o.owner.lease.registration.epoch)
      throw new ContractError("stale");
    const runId = decodeId(r.runId);
    const { ledger } = validateRollbackTarget(this.store, runId, r.waveIndex);
    const statePath = this.store.path(runId, "state.json");
    const stateSnap = this.store.files.read(statePath, RECORD_BYTES);
    if (!stateSnap)
      throw new WorkflowRefusal("unavailable", `Run ${runId} was not found.`);
    const savedRun = decodeWorkflowRun(
      parseWireJson(stateSnap.bytes.toString("utf8"), RECORD_BYTES),
    );
    if (savedRun.id !== runId) throw new ContractError("corrupt-selected");
    return this.launchRollback(
      commandId,
      epoch,
      runId,
      r.waveIndex,
      savedRun,
      stateSnap,
      ledger,
    );
  }

  private launchRollback(
    commandId: string,
    epoch: string,
    runId: string,
    waveIndex: number,
    savedRun: WorkflowRun,
    stateSnap: NonNullable<ReturnType<WorkflowStore["files"]["read"]>>,
    ledger: EpicLedger,
  ): WorkbenchResult {
    const secrets = this.store.secrets();
    const execution: ExecutionContext = savedRun.execution ?? {
      cwd: this.store.cwd,
      checkoutRoot: this.store.cwd,
      model: null,
      version: {
        epoch,
        accessGeneration: 1,
        configRev: 1,
        catalogId: randomUUID(),
      },
    };
    const run: WorkflowRun = {
      ...savedRun,
      epoch,
      status: "running",
      phase: "integrating",
      epic: sanitizeEpicProjection(ledger, secrets),
      notice: this.store.notice(
        `Rolling back to wave ${waveIndex} checkpoint.`,
      ),
    };
    const abort = new AbortController();
    let begin!: () => void;
    let fail!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      begin = resolve;
      fail = reject;
    });
    const request: Extract<WorkflowRequest, { action: "rollback-wave" }> = {
      action: "rollback-wave",
      runId,
      waveIndex,
    };
    const live: Live = {
      runtime: undefined as unknown as WorkerRuntime,
      execution,
      run,
      abort,
      original: ready.then(() => this.onExecute(live, request)),
      delivered: new Set(savedRun.changedFiles ?? []),
      notes: [],
      epic: ledger,
      routing: {},
      verification: {},
      knowledge: {},
      landing: {},
    };
    this.store.active.set(runId, live);
    try {
      this.store.o.owner.trackConversation(live.original, () =>
        abort.abort({ source: "service", reason: "stop", target: runId }),
      );
    } catch (error) {
      this.store.active.delete(runId);
      fail(error);
      void live.original.catch(() => {});
      throw error;
    }
    try {
      live.file = this.store.write(
        this.store.path(runId, "state.json"),
        run,
        stateSnap,
      );
    } catch (error) {
      this.store.active.delete(runId);
      abort.abort();
      begin();
      throw error;
    }
    this.store.notifyChanged(live);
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

  /** A selection ID belongs to one owner. Rebind the admitted selectors,
   * including confirmed role changes, before consuming the paused breaker. */
  private resolveResumedContext(
    proposal: WorkflowProposal,
    run: WorkflowRun,
    epoch: string,
  ) {
    const saved = run.execution;
    if (
      !saved?.model ||
      saved.cwd !== proposal.cwd ||
      saved.checkoutRoot !== this.store.cwd
    )
      throw new ContractError("stale");
    assertConversationDirectory(
      this.store.cwd,
      saved.cwd,
      this.store.secrets(),
    );
    const { models } = this.store.o;
    const restarted = saved.version.epoch !== epoch;
    const model = restarted
      ? models.retainSelection(selector(saved.model))
      : saved.model;
    const execution = restarted
      ? { ...saved, version: { ...saved.version, epoch }, model }
      : saved;
    for (const binding of Object.values(run.roleModels ?? {})) {
      if (!binding.selected) throw new ContractError("unavailable");
      if (restarted)
        binding.selected = models.retainSelection(selector(binding.selected));
      else models.assertCurrent(binding.selected);
    }
    const runtime = unattendedRuntime(
      models.workerSettings(execution.cwd, model),
    );
    return { execution, runtime };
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
    r: Extract<WorkflowRequest, { action: "research" | "deliver" }>,
    effect: () => void,
    consumedDesign?: { id: string; revision: number },
    dismissedDesign?: { id: string; revision: number },
    validateAdmission?: () => void,
    submittedDesign?: SubmittedDesignSnapshot,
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
        : r.action === "deliver" && isSlimSpecRequest(r.plan)
          ? {
              ...r,
              plan: this.expandSlimDeliverPlan(
                r.plan,
                secrets,
                submittedDesign,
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
      const built = this.buildAgreement(
        commandId,
        request.plan,
        request.model,
        submittedDesign,
      );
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
