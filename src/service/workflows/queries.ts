/** Proposal publication, revalidation, approval grants, run admission, cancellation, active roster, history, and view projections. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import {
  ContractError,
  canonicalJson,
  decodeId,
  parseWireJson,
} from "../contracts/core.ts";
import { type ChoiceVersion, modelLabel } from "../contracts/models.ts";
import {
  decodeChatTurn,
  type WorkbenchResult,
} from "../contracts/workbench.ts";
import {
  clipUnits,
  type DeliveryPlacement,
  decodeDeliveryObservation,
  decodeWorkflowPlan,
  decodeWorkflowRun,
  deliveryOutcomes,
  type FrozenTestDefect,
  isArchivedPlan,
  type ProposalInput,
  WORKFLOW_LIMITS,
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
import { WorkflowHistoryScanner } from "../workflow-history.ts";
import {
  discoverManagedLinks,
  validateManagedLinks,
} from "../workflow-links.ts";
import { workflowResultDetail } from "../workflow-result.ts";
import {
  type ObservedSeed,
  observeContinuationSeed,
  selectAmendment,
  sourceAgreement,
} from "../workflow-seed.ts";
import type { WorkflowMerge } from "./merge.ts";
import type { WorkflowResearch } from "./research.ts";
import { bindRoles, roleSettings } from "./role-models.ts";
import type { WorkflowStore } from "./store.ts";
import {
  clipBytes,
  type Live,
  MAX_STEPS,
  OWNER_RUNTIME,
  RECORD_BYTES,
  runtimeSummary,
  UnacceptedWorkflowCommand,
} from "./types.ts";

function assertExecutableAcceptance(plan: WorkflowPlan) {
  const outcomes = deliveryOutcomes(plan);
  if (
    outcomes.some((row) => row.kind === "behavior") &&
    !plan.testFile &&
    !plan.testFiles &&
    !plan.checks.some((c) => c.tier !== "heavy")
  )
    throw new WorkflowRefusal(
      "invalid",
      "checks: behavior requires an approved fast check or a project testFile or testFiles command.",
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
export interface WorkflowCommandOptions {
  definite?: boolean;
  /** Owner-only: a design's first prepare has no deadline yet (null).
   * Ordinary grants omit this option and retain their inclusive lifetime. */
  designGrantDeadline?: number | null;
  /** After every admission check, before grant consumption or registering work.
   * Never called on receipt lookup. */
  beforeAdmission?(): void;
}
interface Grant {
  commandId: string;
  proposalId: string;
  digest: string;
  expiresAt: number;
  design: boolean;
  binding: string;
}
function expired(grant: Grant, now: number): boolean {
  return grant.design ? now >= grant.expiresAt : now > grant.expiresAt;
}

export class WorkflowQueries {
  private readonly historyScanner: WorkflowHistoryScanner;
  private readonly grants = new Map<string, Grant>();

  constructor(
    private readonly store: WorkflowStore,
    private readonly research: WorkflowResearch,
    private readonly merge: WorkflowMerge,
    private readonly onExecute: (
      live: Live,
      request: WorkflowRequest,
    ) => Promise<AcceptedWorkResult>,
  ) {
    this.historyScanner = new WorkflowHistoryScanner(
      join(store.root, "runs"),
      () => {
        store.o.owner.lease.assert();
        return store.files.directory(join(store.root, "runs"));
      },
    );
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

  /** The store has decoded either a current agreement or a display-only snapshot.
   * Revalidation, grant issuance and consumption all cross the same boundary. */
  private currentProposal(id: string): WorkflowProposal {
    const proposal = this.proposal(id);
    if (isArchivedPlan(proposal.plan))
      throw new WorkflowRefusal(
        "invalid",
        "This retained agreement is read-only. Publish a new delivery agreement; nothing was started.",
      );
    assertExecutableAcceptance(proposal.plan);
    return proposal;
  }

  /** Rebind the exact retained agreement, not its old authority. The original
   * stays immutable and the new snapshot must be displayed and confirmed. */
  revalidate(
    commandId: string,
    previous: WorkflowProposal,
    model: ChoiceVersion,
  ): WorkflowProposal {
    this.store.current();
    const kept = this.currentProposal(previous.id);
    if (canonicalJson(kept) !== canonicalJson(previous))
      throw new ContractError("stale");
    if (
      previous.digest !==
        proposalDigest(
          previous.plan,
          previous.delivery,
          previous.roleModels,
          previous.continuation,
        ) ||
      previous.cwd !== this.store.contexts.capture(model).cwd ||
      (previous.checkoutRoot !== undefined &&
        previous.checkoutRoot !== this.store.cwd)
    )
      throw new ContractError("stale");
    // Revalidation cannot silently redact/rewrite the agreement under new sources.
    if (
      sanitizeData(previous.plan, this.store.secrets()) !==
      canonicalJson(previous.plan)
    )
      throw new ContractError("forbidden");
    return this.publishProposal(
      commandId,
      previous.plan,
      model,
      () => {},
      previous,
    );
  }

  private publishProposal(
    commandId: string,
    request: ProposalInput,
    model: ChoiceVersion,
    effect: () => void,
    revalidation?: WorkflowProposal,
  ): WorkflowProposal {
    this.store.floor();
    const revalidatedFrom = revalidation?.id;
    let amendment = revalidation?.continuation?.amendment;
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
    if (input.continueFrom && !revalidation)
      amendment = selectAmendment(
        this.store,
        input.continueFrom,
        "goal" in request ? undefined : request.amendment,
      );
    const safe = sanitizeData(input, secrets);
    // Never replace a selected answer, limit or other term of a structured
    // agreement with a redaction marker and then certify those changed bytes.
    if ((input.outcomes || input.continueFrom) && safe !== canonicalJson(input))
      throw new ContractError("forbidden");
    const inputPlan = decodeWorkflowPlan(JSON.parse(safe));
    const checks = revalidatedFrom
      ? inputPlan.checks
      : projectChecks(this.store.cwd, inputPlan.checks);
    if (sanitizeData(checks, secrets) !== canonicalJson(checks))
      throw new WorkflowRefusal(
        "forbidden",
        `${PROJECT_CONFIG}: checks contain protected text`,
      );
    const sanitized = decodeWorkflowPlan({ ...inputPlan, checks });
    if (!revalidatedFrom) {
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
    }
    assertExecutableAcceptance(sanitized);
    if (
      !revalidatedFrom &&
      Array.isArray(sanitized.build) &&
      sanitized.build.length === 0
    ) {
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
    // no expansion, redirection or command may run at proposal publication.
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
    const { source, digest, delivery, continuation } = this.observation(
      plan,
      runtime,
      cwd,
      amendment,
    );
    const roleModels = bindRoles(this.store);
    if (continuation && roleModels?.planning)
      throw new WorkflowRefusal(
        "invalid",
        "continueFrom: incompatible with an explicit planning model",
      );
    const p: WorkflowProposal = {
      ...(roleModels ? { roleModels } : {}),
      ...(revalidatedFrom ? { revalidatedFrom } : {}),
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
    if (sanitizeData(p, secrets) !== canonicalJson(p))
      throw new ContractError("forbidden");
    const target = join(
      this.store.root,
      "proposals",
      `${decodeId(commandId)}.json`,
    );
    const previous = this.store.files.read(target, RECORD_BYTES);
    if (previous) {
      if (previous.bytes.toString("utf8") !== canonicalJson(p))
        throw new ContractError("conflict");
    } else {
      effect();
      this.store.write(target, p);
    }
    return p;
  }

  /** An agreement that leaves `build` out takes the repository's own
   * declaration; it is shown and approved with the rest of the agreement. */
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

  /** Release an unused owner grant when its browser binding is retired. This
   * is owner-internal and never cancels already admitted work. */
  discardGrant(grant: string): void {
    this.store.o.owner.lease.assert();
    this.grants.delete(grant);
  }

  private expireGrants(now: number, designProposal?: string): void {
    for (const [token, grant] of this.grants)
      if (
        (designProposal === undefined ||
          (grant.design && grant.proposalId === designProposal)) &&
        expired(grant, now)
      )
        this.grants.delete(token);
  }

  /** Owner-only lookup of the exact paired grant, never a replacement grant. */
  hasGrant(token: string, proposalId: string, digest: string, now: number) {
    this.store.o.owner.lease.assert();
    const grant = this.grants.get(token);
    if (grant && expired(grant, now)) {
      // Retire siblings with the same design deadline at this observation,
      // rather than sampling the clock again for each token.
      if (grant.design) this.expireGrants(now, grant.proposalId);
      else this.grants.delete(token);
      return false;
    }
    return grant?.proposalId === proposalId && grant.digest === digest;
  }

  /** Full consent observation at prepare/execute admission. */
  private assertProposal(p: WorkflowProposal, digest: string) {
    this.store.current();
    const selected = this.store.model(p.model);
    const runtime = unattendedRuntime(
      this.store.o.models.workerSettings(
        this.store.contexts.capture(p.model).cwd,
        selected,
      ),
    );
    const observed = this.observation(
      p.plan,
      runtime,
      p.cwd,
      p.continuation?.amendment,
    );
    if (observed.seed && p.roleModels?.planning)
      throw new ContractError("stale");
    const requested = Object.fromEntries(
      Object.entries(p.roleModels ?? {}).map(([role, binding]) => [
        role,
        binding.requested,
      ]),
    );
    if (canonicalJson(requested) !== canonicalJson(roleSettings(this.store)))
      throw new WorkflowRefusal(
        "stale",
        "Workflow role settings changed. Revalidate the plan before approval.",
      );
    if (p.plan.delivery === "local-merge" && !p.delivery)
      throw new WorkflowRefusal(
        "invalid",
        "Publish a new delivery agreement with explicit named-branch placement before execution.",
      );
    if (
      p.epoch !== this.store.o.owner.lease.registration.epoch ||
      p.digest !== digest ||
      p.cwd !== this.store.contexts.capture(p.model).cwd ||
      (p.checkoutRoot !== undefined && p.checkoutRoot !== this.store.cwd) ||
      observed.digest !== p.observation ||
      p.display?.runtime !== runtimeSummary(runtime) ||
      p.display.model !== modelLabel(selected) ||
      canonicalJson(observed.delivery ?? null) !==
        canonicalJson(p.delivery ?? null) ||
      canonicalJson(observed.continuation ?? null) !==
        canonicalJson(p.continuation ?? null) ||
      p.digest !==
        proposalDigest(p.plan, p.delivery, p.roleModels, p.continuation)
    )
      throw new ContractError("stale");
    return { source: observed.source, runtime, seed: observed.seed };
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
    return [...this.store.active.values()].map((live) =>
      managedActivity({
        id: live.run.id,
        source: "workflow",
        execution: live.execution,
        root: this.store.o.coordination.store.root,
        epoch: live.run.epoch,
        now: Date.now(),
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
    return {
      kind: "workflow-active",
      // Identity, attribution and state only: the list must stay complete
      // however many runs are live (a missing run reads as never accepted),
      // so each entry is small. `view` gives the whole run.
      runs: [...this.store.active.values()].map(({ run }) => ({
        ...(run.execution ? { execution: run.execution } : {}),
        ...(run.diagnostics ? { diagnostics: run.diagnostics } : {}),
        id: run.id,
        epoch: run.epoch,
        goal: clipUnits(run.goal, 320),
        status: run.status,
        phase: run.phase,
        steps: [],
        notice: clipUnits(this.store.notice(run.notice), 320),
        mergedCommit: run.mergedCommit,
        humanReviewed: false as const,
      })),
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
    const selected = this.historyScanner.read(after, scan);
    if (selected.kind === "workflow-history-progress") return selected;
    const remaining = selected.ids;
    const entries = remaining
      .slice(0, WORKFLOW_LIMITS.historyPage)
      .map((id) => {
        try {
          const view = this.view(id);
          if (view.kind !== "workflow" || view.response.type !== "run")
            throw new ContractError("invalid");
          // The exact run view (not the twenty-entry index) owns the audit trail.
          const {
            modelChanges: _changes,
            roleModels: _roles,
            ...run
          } = view.response.run;
          return {
            id,
            run: {
              ...run,
              goal: clipUnits(
                sanitizeText(run.goal, this.store.secrets()),
                320,
              ),
              notice: this.store.notice(run.notice),
              steps: [],
            },
          };
        } catch {
          return { id, run: null };
        }
      });
    return {
      kind: "workflow-history",
      entries,
      next: selected.next,
    };
  }

  closeHistory(): void {
    this.historyScanner.close();
  }

  async join(id: string): Promise<void> {
    await this.store.active.get(id)?.original;
  }

  view(id: string, before?: number): WorkbenchResult {
    this.store.o.owner.lease.assert();
    const live = this.store.active.get(id);
    const file = live
      ? undefined
      : this.store.files.read(this.store.path(id, "state.json"), RECORD_BYTES);
    if (!live && !file) throw new ContractError("unavailable");
    const run = decodeWorkflowRun(
      live
        ? live.run
        : parseWireJson(
            file ? file.bytes.toString("utf8") : "null",
            RECORD_BYTES,
          ),
    );
    if (run.id !== id) throw new ContractError("corrupt-selected");
    if (before !== undefined) {
      const end = run.stepsBefore ?? 0;
      if (!Number.isSafeInteger(before) || before < 1 || before > end)
        throw new ContractError("invalid");
      const offset =
        Math.floor((before - 1) / (MAX_STEPS / 2)) * (MAX_STEPS / 2);
      const page = this.store.stepPage(id, offset);
      run.steps = page;
      run.stepsBefore = offset;
    }
    if (!live && ["running", "queued"].includes(run.status))
      run.status = "unknown";
    // Like detail/transcript reads, previews must use today's known secrets,
    // including archived pages written before a literal became sensitive.
    const secrets = this.store.secrets();
    const redactModel = (
      m: { provider: string; model: string } | null | undefined,
    ) => {
      if (m) {
        m.provider = diagnosticText(m.provider, 128, secrets);
        m.model = diagnosticText(m.model, 256, secrets);
      }
    };
    redactModel(run.execution?.model);
    for (const binding of Object.values(run.roleModels ?? {})) {
      redactModel(binding.requested);
      redactModel(binding.selected);
    }
    for (const change of run.modelChanges ?? []) {
      redactModel(change.from);
      redactModel(change.to);
    }
    if (run.retained?.suggestion)
      run.retained.suggestion.reason = diagnosticText(
        run.retained.suggestion.reason,
        512,
        secrets,
      );
    run.goal = diagnosticText(run.goal, 8192, secrets);
    run.notice = this.store.notice(run.notice);
    for (const step of run.steps) {
      redactModel(step.model);
      const clean = sanitizeText(step.text, secrets);
      step.text = diagnosticText(clean, 65536);
      step.truncated ||= Buffer.byteLength(clean) > 65536;
      if (step.runtime)
        step.runtime.sdkVersion = diagnosticText(
          step.runtime.sdkVersion,
          128,
          secrets,
        );
    }
    return {
      kind: "workflow",
      commandId: null,
      response: { type: "run", run: this.projectDelivery(run) },
    };
  }

  transcript(id: string, stepId: string, page?: number): WorkbenchResult {
    const view = this.view(id);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw new ContractError("unavailable");
    const run = view.response.run,
      step = this.store.findStep(run, stepId);
    if (!step?.childRunId) throw new ContractError("unavailable");
    const read = (name: string) => {
      const file = this.store.files.read(
        this.store.path(id, name),
        RECORD_BYTES,
      );
      return file
        ? decodeChatTurn(
            parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
          )
        : null;
    };
    const live = this.store.active.get(id)?.transcripts?.get(step.childRunId);
    const latest = live
      ? decodeChatTurn(structuredClone(live))
      : read(`transcripts/${step.childRunId}.json`);
    if (
      latest &&
      (latest.id !== step.childRunId ||
        latest.epoch !== run.epoch ||
        latest.transcript?.page !== undefined)
    )
      throw new ContractError("corrupt-selected");
    let turn = latest;
    if (page !== undefined) {
      const meta = latest?.transcript;
      if (
        !meta ||
        !Number.isSafeInteger(page) ||
        page <= (meta.omitted ?? 0) ||
        page > meta.pages
      )
        throw new ContractError("unavailable");
      turn = read(`transcripts/${step.childRunId}/pages/${page}.json`);
      if (
        !turn ||
        turn.id !== step.childRunId ||
        turn.epoch !== run.epoch ||
        turn.transcript?.page !== page
      )
        throw new ContractError("corrupt-selected");
      turn.transcript = { ...meta, page };
      turn.status = latest!.status;
    }
    if (turn) {
      // Like detail(): currently known literals are filtered on every read,
      // including records retained before they were known. Never rewritten.
      const secrets = this.store.secrets();
      const clean = (value: string, maximum: number) =>
        clipBytes(sanitizeText(value, secrets), maximum);
      turn.notice = clean(turn.notice, 1024);
      if (turn.retry)
        turn.retry = {
          ...turn.retry,
          ...(turn.retry.reason !== undefined
            ? { reason: clean(turn.retry.reason, 256) }
            : {}),
        };
      for (const item of turn.items) {
        item.text = clean(item.text, 256 * 1024);
        item.name = clean(item.name, 128);
        item.args = clean(item.args, 64 * 1024);
      }
      if (
        turn.status === "running" &&
        (step.status !== "running" || run.status !== "running")
      ) {
        turn.status = "unknown";
        turn.notice =
          "Retained transcript is incomplete; original activity is not inferred.";
      }
      if (turn.status !== "running" || run.status !== "running")
        delete turn.retry;
    }
    return { kind: "workflow-transcript", runId: id, stepId, turn };
  }

  detail(id: string, stepId: string): WorkbenchResult {
    const view = this.view(id);
    if (
      view.kind !== "workflow" ||
      view.response.type !== "run" ||
      !this.store.findStep(view.response.run, stepId)
    )
      throw new ContractError("invalid");
    const file = this.store.files.read(
      this.store.path(id, `results/${hash(stepId)}.json`),
      RECORD_BYTES,
    );
    if (!file) throw new ContractError("unavailable");
    // Read projection protects pre-fix records and newly known literals, and
    // budgets their encoded size again after redaction. Never rewrite history.
    return {
      kind: "file",
      path: `workflow/${id}/${stepId}`,
      ...workflowResultDetail(
        parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
        this.store.secrets(),
      ),
    };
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
        options.designGrantDeadline,
      );
    let effects = true;
    try {
      effects =
        this.store.o.owner.state !== "idle" ||
        this.attempted(commandId, r.action);
      return this.admit(
        commandId,
        epoch,
        r,
        () => {
          effects = true;
          options.beforeAdmission?.();
        },
        options.designGrantDeadline,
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
  private attempted(commandId: string, action: WorkflowRequest["action"]) {
    const id = decodeId(commandId);
    if (this.store.active.has(id)) return true;
    if (action === "prepare") {
      // A prepare leaves only an in-memory grant; an unexpired one is its record.
      const now = Date.now();
      for (const [token, grant] of this.grants)
        if (
          grant.commandId === id &&
          this.hasGrant(token, grant.proposalId, grant.digest, now)
        )
          return true;
      return false;
    }
    if (action === "propose")
      return !!this.store.files.read(
        join(this.store.root, "proposals", `${id}.json`),
        RECORD_BYTES,
      );
    return this.store.files.directory(join(this.store.root, "runs", id));
  }

  private admit(
    commandId: string,
    epoch: string,
    r: Exclude<WorkflowRequest, { action: "cancel" }>,
    effect: () => void,
    designGrantDeadline?: number | null,
  ): WorkbenchResult {
    this.store.current();
    if (epoch !== this.store.o.owner.lease.registration.epoch)
      throw new ContractError("stale");
    const secrets = this.store.secrets();
    if (r.action === "propose") {
      const proposal = this.publishProposal(commandId, r.plan, r.model, effect);
      return {
        kind: "workflow",
        commandId,
        response: { type: "proposal", proposal },
      };
    }
    if (r.action === "prepare") {
      const p = this.currentProposal(r.proposalId);
      this.assertProposal(p, r.digest);
      const now = Date.now();
      this.expireGrants(now);
      if (designGrantDeadline != null && now >= designGrantDeadline)
        throw new ContractError("expired-grant");
      const grant = randomUUID(),
        expiresAt = Math.min(now + 120000, designGrantDeadline ?? Infinity);
      effect();
      this.grants.set(grant, {
        commandId,
        proposalId: p.id,
        digest: p.digest,
        expiresAt,
        design: designGrantDeadline !== undefined,
        binding: hash(canonicalJson(p)),
      });
      return {
        kind: "workflow",
        commandId,
        response: { type: "grant", proposal: p, grant, expiresAt },
      };
    }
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
      if (prior.bytes.toString("utf8") !== canonicalJson({ epoch, request }))
        throw new ContractError("conflict");
      return { ...this.view(commandId), commandId } as WorkbenchResult;
    }
    if (this.store.files.directory(dirname(acceptedPath)))
      throw new ContractError("quarantine");
    let proposal: WorkflowProposal | undefined;
    let seed: ObservedSeed | undefined;
    let delivery: WorkflowRun["delivery"];
    let declared: string | undefined;
    let runtime: WorkerRuntime;
    if (request.action === "execute") {
      proposal = this.currentProposal(request.proposalId);
      const observed = this.assertProposal(proposal, request.digest);
      const source = observed.source;
      runtime = observed.runtime;
      seed = observed.seed;
      // Independent conversations can work in isolated candidates. One
      // conversation still has only one accepted implementation.
      const conversation = proposal.model.conversation?.id;
      if (
        [...this.store.active.values()].some(
          (live) =>
            live.proposal &&
            live.execution.version.conversation?.id === conversation,
        )
      )
        throw new WorkflowRefusal(
          "conflict",
          "This conversation already has an approved workflow queued or running. Start a separate conversation for another task.",
        );
      this.store.floor();
      // Validated before use: a refusal leaves the grant (or another
      // proposal's grant) exactly as it was. Only use consumes it.
      if (
        !this.hasGrant(request.grant, proposal.id, proposal.digest, Date.now())
      )
        throw new ContractError("expired-grant");
      if (
        this.grants.get(request.grant)?.binding !==
        hash(canonicalJson(proposal))
      )
        throw new ContractError("stale");
      const writes = workflowWrites(proposal.plan);
      if (proposal.delivery) {
        delivery = deliveryObservation(
          {
            // The baseline: the seed base when continuing, otherwise the target branch head at admission.
            target: {
              ...proposal.delivery.target,
              head: seed ? seed.projection.base : source.head,
            },
          },
          this.store.worktreeRoot,
          commandId,
          proposal.plan.goal,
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
      goal:
        proposal?.plan.goal ??
        (request.action === "research" ? request.goal : ""),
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
    if (request.action === "execute") this.grants.delete(request.grant);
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
      this.store.write(acceptedPath, { epoch, request });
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
    begin();
    return {
      kind: "workflow",
      commandId,
      response: { type: "run", run: structuredClone(run) },
    };
  }
}
