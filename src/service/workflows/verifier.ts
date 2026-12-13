import { randomUUID } from "node:crypto";
import type { RunResult } from "../../task-types.ts";
import {
  ContractError,
  canonicalJson,
  parseWireJson,
} from "../contracts/core.ts";
import {
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowStep,
  workflowBoundary,
  workflowCovers,
} from "../contracts/workflow.ts";
import { KNOWLEDGE_SCOPE } from "../knowledge-store.ts";
import { hash } from "../private-files.ts";
import {
  assertInputs,
  conflictingInput,
  freezeInputs,
  type RequiredProbe,
} from "../workflow-acceptance.ts";
import {
  type AssignmentLifecycle,
  AssignmentRunner,
  AttemptFailure,
  DirectCheckRepair,
  VerificationGate,
} from "../workflow-controller.ts";
import { acceptanceRecord } from "../workflow-delivery.ts";
import { recordedCommand } from "../workflow-diagnostics.ts";
import {
  assertCandidate,
  assertCommittedScope,
  changedPaths,
  committedPaths,
  gitHead,
  gitText,
  safeWorkflowFile,
  snapshotChanges,
  sourceIdentityAsync,
  WorkflowRefusal,
  workingSnapshot,
} from "../workflow-git.ts";
import {
  extractLocalizedFailurePaths,
  type FailedCheckDiagnostic,
  triageCheckFailure,
} from "../workflow-triage.ts";
import {
  assertAcceptanceSteps,
  assertBaseline,
  gateKey,
  receiptBinding,
  runRequired,
} from "./acceptance.ts";
import type { WorkflowKnowledge } from "./knowledge.ts";
import type { WorkflowMerge } from "./merge.ts";
import { recoveryPorts } from "./recovery.ts";
import type { CheckVerdict, WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import { draftChecks } from "./test-draft.ts";
import {
  type C0CheckEvidence,
  type ExecutableCheck,
  type Live,
  type Member,
  type Offer,
  outsideScopeGuidance,
  RECORD_BYTES,
  WorkflowFailure,
} from "./types.ts";
export class WorkflowVerifier {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
    private readonly merge: WorkflowMerge,
    private readonly knowledge: WorkflowKnowledge,
  ) {}

  requiredChecks(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    selection: { task: string } | "baseline" | "final",
    candidate?: string,
    owner = live,
  ) {
    return runRequired(
      this.store,
      this.runner,
      live,
      cwd,
      p,
      selection,
      candidate,
      owner,
      (step) =>
        this.throwFailedChecks(
          live,
          cwd,
          live.proposal ?? p,
          "fast-failed",
          [step],
          "A required approved command failed on the candidate.",
        ),
    );
  }

  /** Test authors have no shell. Run the approved local tools while their
   * scope is still locked to missing files, never against a frozen baseline. */
  async prepareDraft(
    live: Live,
    cwd: string,
    files: string[],
    probes: RequiredProbe[],
    tools: NonNullable<WorkflowPlan["testTools"]>,
  ) {
    if (live.routing.acceptance) throw new ContractError("stale");
    const head = live.delivery ? await live.delivery.assertTip(cwd) : null;
    const steps: string[] = [];
    for (const { name, args, files: targets, format } of draftChecks(
      cwd,
      tools,
      files,
      probes,
      this.store.confirmedLinks(live, cwd),
    )) {
      for (const file of targets) safeWorkflowFile(cwd, file);
      const before = freezeInputs(cwd, files);
      const command = `node ${args.map((a) => JSON.stringify(a)).join(" ")}`;
      const { step, result } = await this.scoped(
        live,
        format ? targets : [],
        () =>
          this.runner.check(
            live,
            cwd,
            { name, command, cwdRelative: "" },
            name,
            {
              purpose: "test-draft",
              candidate: null,
              binding: hash(canonicalJson(before)),
              revision: live.run.revision ?? null,
            },
            args,
          ),
        cwd,
        undefined,
        undefined,
        true,
        true,
      );
      if (head) await this.runner.unchangedHead(cwd, head);
      if (!format) assertInputs(cwd, before);
      steps.push(step.id);
      if (
        result.closed &&
        result.outcome === "failed" &&
        !result.signal &&
        result.exitCode !== null &&
        result.exitCode !== 0
      ) {
        const locations = extractLocalizedFailurePaths(
          result.output || result.text,
          cwd,
          command,
        );
        if (
          locations.length &&
          locations.every((file) => targets.includes(file))
        ) {
          const repair = DirectCheckRepair.from(
            "test preparation",
            `${name} failed before freezing. Correct only the new test sources, keeping every assertion, expected failure and exact case name. No suppressions, global type patches or config edits. The owner reruns the tools and checks.`,
            [step.id],
            `draft:${name}`,
            locations,
            this.store.secrets(),
            locations,
          );
          if (repair) throw repair;
        }
      }
      this.runner.success(result, step);
    }
    return steps;
  }

  async checkAssignment(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    task: string,
  ) {
    const scope = this.store.scope(live, p);
    const source = await sourceIdentityAsync(cwd, scope, live.abort.signal);
    const steps = await this.requiredChecks(live, cwd, p, { task });
    assertAcceptanceSteps(live, live, source, steps, [], task);
    return { source, scope };
  }

  /** Deterministically evaluate the run's structured evidence handoff ledger
   * against the current checkout/candidate and render a compact bounded brief. */
  async evidenceBrief(
    live: Live,
    cwd: string,
    audience: "implementation" | "repair" | "diagnosis",
    maxBytes = 3584,
  ): Promise<string> {
    const ledger = live.verification.evidenceLedger;
    if (!ledger?.size) return "";
    let currentCandidate: string | null = live.delivery?.view.candidate ?? null;
    if (!currentCandidate) {
      try {
        currentCandidate = await gitHead(cwd);
      } catch {
        currentCandidate = null;
      }
    }
    const targetBase = live.delivery?.candidateBase() ?? null;
    let dirty: string[] | null = null;
    try {
      dirty = await changedPaths(cwd, this.store.confirmedLinks(live, cwd));
    } catch {
      dirty = null;
    }
    const deltas = new Map<string | null, readonly string[] | "unknown">();
    const sources = new Set(
      ledger.snapshot().entries.map((entry) => entry.candidate),
    );
    for (const from of sources) {
      if (dirty === null) {
        deltas.set(from, "unknown");
        continue;
      }
      if (from === currentCandidate) {
        deltas.set(from, dirty);
        continue;
      }
      if (from && currentCandidate) {
        try {
          const committed = await committedPaths(cwd, from, currentCandidate);
          deltas.set(from, [...new Set([...committed, ...dirty])]);
        } catch {
          deltas.set(from, "unknown");
        }
      } else {
        deltas.set(from, "unknown");
      }
    }
    return ledger.briefFor(
      audience,
      {
        cwd,
        candidate: currentCandidate,
        targetBase,
        changedSince: (from) => deltas.get(from) ?? "unknown",
        rulesChanged: Boolean(live.landing.rules),
      },
      this.store.secrets(),
      maxBytes,
    );
  }

  /** Working-copy edits are attributed per worker. Actual edits are preserved,
   * never reverted. Paths outside the write scope but inside the repository
   * boundary are a settled fact recovery decides about (adopt or restore);
   * protected paths, or an attempt no step can be cited for, refuse the run. */
  async scoped<T>(
    live: Live,
    allowed: string[],
    work: () => Promise<T>,
    cwd = this.store.cwd,
    cite: (value: T) => string[] = () => [],
    restoreOnly?: ReadonlySet<string>,
    trackDelivered = true,
    strictScope = false,
  ): Promise<T> {
    const before = await workingSnapshot(cwd, allowed);
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await work() };
    } catch (error) {
      outcome = { ok: false, error };
    }
    const after = await workingSnapshot(cwd, [
      ...allowed,
      ...before.paths.keys(),
    ]);
    const changed = snapshotChanges(before.paths, after.paths);
    let outside = changed.filter((p) => !workflowCovers(allowed, p));
    const isolatedWorktree = Boolean(live.delivery && cwd !== this.store.cwd);
    if (outside.length && isolatedWorktree) {
      // In an isolated Cadence delivery worktree (which starts clean at HEAD),
      // restoring a previously preserved out-of-scope repository file back to
      // exact HEAD clears the breach rather than re-flagging the restoration as
      // a new out-of-scope edit. Protected paths and still-dirty paths stay refused.
      const dirtyAfter = new Set(
        await changedPaths(cwd, this.store.confirmedLinks(live, cwd)),
      );
      outside = outside.filter(
        (p) => !workflowBoundary(p) || dirtyAfter.has(p),
      );
    }
    if (trackDelivered) {
      for (const p of changed)
        if (workflowCovers(allowed, p) && !restoreOnly?.has(p)) {
          live.delivered.add(p);
        }
    }
    if (outside.length) {
      if (strictScope)
        throw new WorkflowRefusal(
          "forbidden",
          "Editing step changed paths outside its authority: " +
            outside.join(", "),
        );
      const detail = `Working-copy edits outside the write scope were preserved, not reverted: ${outside.slice(0, 32).join(", ")}${outside.length > 32 ? ` and ${outside.length - 32} more` : ""}`;
      const steps = outcome.ok
        ? cite(outcome.value)
        : outcome.error instanceof AttemptFailure
          ? outcome.error.steps
          : [];
      if (
        !steps.length ||
        outside.some((p) => !workflowBoundary(p)) ||
        (!outcome.ok && !(outcome.error instanceof AttemptFailure))
      )
        throw new WorkflowRefusal("forbidden", detail);
      const detachedChild = Boolean(
        live.delivery &&
          cwd !== this.store.cwd &&
          cwd !== live.delivery.view?.worktreeRoot,
      );
      throw new AttemptFailure(
        `${detail}. ${outsideScopeGuidance(detachedChild)}${outcome.ok ? "" : ` The attempt also failed: ${(outcome.error as Error).message}`}`,
        steps,
      );
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  gate(live: Live, cwd: string, p: WorkflowProposal): VerificationGate {
    live.verification.gates ??= new Map();
    const existing = live.verification.gates.get(cwd);
    if (existing) return existing;
    const gate = new VerificationGate(
      recoveryPorts(this, this.store, this.runner, this.merge, live, cwd, p),
    );
    live.verification.gates.set(cwd, gate);
    return gate;
  }

  /** Translates only settled native failures into AttemptFailure. Scope,
   * authority, storage, Stop and unknown originals propagate without recovery. */
  async settleAttempt<T>(
    live: Live,
    stage: string,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof WorkflowFailure &&
        ["failed", "timeout"].includes(error.outcome) &&
        !live.abort.signal.aborted &&
        this.store.o.owner.state === "idle"
      ) {
        const step = error.step
          ? this.store.findStep(live.run, error.step)
          : undefined;
        if (step && ["failed", "timeout"].includes(step.status)) {
          // A timed-out check may only enter diagnosis/replan when its entire
          // POSIX process group is confirmed settled (ESRCH); otherwise retain
          // timeout/unknown without retrying.
          if (
            step.kind === "check" &&
            error.outcome === "timeout" &&
            live.verification.groupSettled?.get(step.id) !== true
          )
            throw error;
          const file = this.store.files.read(
            this.store.path(live.run.id, `results/${hash(step.id)}.json`),
            RECORD_BYTES,
          );
          const record = file
            ? (parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES) as {
                operation?: unknown;
                result?: RunResult;
              })
            : undefined;
          // Check previews can contain the same raw noise twice. Both
          // recovery prompts already receive the step's selected evidence.
          throw new AttemptFailure(
            step.kind === "check"
              ? `Operation ${error.outcome}: ${step.id} (exit ${step.exitCode ?? "unknown"}).`
              : error.message,
            [step.id],
            hash(
              canonicalJson({
                stage,
                operation: record?.operation ?? null,
                outcome: error.outcome,
                exitCode: step.exitCode,
                // Complete retained diagnostic, never the status preview.
                output: record?.result?.output ?? "",
              }),
            ),
            step.kind === "check" && error.outcome === "timeout"
              ? "replan"
              : undefined,
          );
        }
      }
      throw error;
    }
  }

  async runGate<T>(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    stage: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.gate(live, cwd, p).verify(stage, () =>
      this.settleAttempt(live, stage, work),
    );
  }

  async runAssignment(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    stage: string,
    lifecycle: AssignmentLifecycle,
    kind: "implementation" | "knowledge" = "implementation",
    locked = false,
  ): Promise<void> {
    const scopePolicy =
      kind === "knowledge" || locked
        ? { mode: "locked" as const, read: () => [...lifecycle.scope()] }
        : {
            mode: "assignment" as const,
            read: () => live.routing.owned?.get(cwd) ?? [...lifecycle.scope()],
          };
    const runner = new AssignmentRunner(
      recoveryPorts(
        this,
        this.store,
        this.runner,
        this.merge,
        live,
        cwd,
        p,
        kind,
        scopePolicy,
      ),
    );
    const postCheck = lifecycle.postCheck;
    await runner.run(stage, {
      checkIncomplete: lifecycle.checkIncomplete,
      initial: () => this.settleAttempt(live, stage, lifecycle.initial),
      continueWork: (handoff) =>
        this.settleAttempt(live, stage, () => lifecycle.continueWork(handoff)),
      ...(postCheck
        ? {
            postCheck: () => this.settleAttempt(live, stage, postCheck),
          }
        : {}),
      scope: lifecycle.scope,
    });
  }

  async editAttempt(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    id: string,
    prompt: string,
    allowed: string[],
    kind: WorkflowStep["kind"] = "implementation",
    options?: { restoreOnly?: ReadonlySet<string>; writeFiles?: string[] },
    stepLabel?: string,
    onStep?: (step: WorkflowStep) => void,
  ): Promise<WorkflowStep> {
    const fixed = live.routing.acceptance;
    if (fixed) {
      const conflict = conflictingInput(
        [...Object.keys(fixed.inputs), ...Object.keys(fixed.runner.files)],
        allowed,
      );
      if (conflict)
        throw new WorkflowRefusal(
          "forbidden",
          `Cannot dispatch writes to fixed input ${conflict}`,
        );
    }
    const head = live.delivery ? await gitHead(cwd) : null;
    if (live.delivery) {
      live.delivery.view.acceptance = null;
      this.store.save(live);
    }
    try {
      return await this.scoped(
        live,
        allowed,
        () =>
          this.runner.implementation(
            live,
            cwd,
            id,
            prompt,
            p.model,
            kind,
            stepLabel,
            onStep,
            options?.writeFiles,
          ),
        cwd,
        (step) => [step.id],
        options?.restoreOnly,
        true,
        kind === "quality" || !live.routing.acceptance,
      );
    } finally {
      if (head) await this.runner.unchangedHead(cwd, head);
    }
  }

  /** One execution path for an intermediate checkpoint, a single final candidate,
   * a replay, and the tip of a chain. Always match receipts before recording. */
  async verifyCandidate(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    head: string | null,
    scope: string[],
    options: {
      group?: Member[];
      behavior?: boolean;
      reuse?: C0CheckEvidence;
    } = {},
  ) {
    const members: Offer[] = options.group ?? [{ live, proposal: p }];
    const siblings = head
      ? await this.merge.overlappingDeliveries(
          live,
          cwd,
          p,
          head,
          options.group,
        )
      : [];
    const owners = new Map(members.map((m) => [m.live.run.id, m]));
    for (const { member } of siblings) owners.set(member.live.run.id, member);
    const required = new Map<string, WorkflowStep[]>();
    const gates = new Map<string, ExecutableCheck>();
    const commands = new Set<string>();
    const addGate = (c: ExecutableCheck) => {
      if (!options.behavior || c.tier !== "heavy") gates.set(gateKey(c), c);
    };
    const identities: string[] = [];
    for (const [id, { live: owner, proposal }] of owners) {
      const fixed = owner.routing.acceptance;
      if (!fixed || owner.run.deviations?.length)
        throw new ContractError("stale");
      assertBaseline(this.store, owner, cwd, proposal, live);
      identities.push(
        canonicalJson([
          id,
          proposal.digest,
          fixed.digest,
          owner.run.revision ?? null,
          hash(canonicalJson(owner.execution)),
        ]),
      );
      const cwdRelative = this.store.cwdRelative(owner);
      for (const c of proposal.plan.checks) {
        const gate = { ...c, cwdRelative };
        if (fixed.probes.some((probe) => probe.check === c.name))
          commands.add(gateKey(gate));
        addGate(gate);
      }
    }
    // An approved focused command already run as a mandatory probe is the same gate.
    for (const key of commands) gates.delete(key);
    const allGates = [...gates.values()];
    const links = this.store.confirmedLinks(live, cwd);
    const source = await sourceIdentityAsync(cwd, scope, live.abort.signal);
    const candidate = head ?? source;
    const saved = options.reuse;
    const reuse =
      saved &&
      (saved.source === source ||
        (!!head && saved.scope.length < scope.length)) &&
      saved.candidate === candidate &&
      canonicalJson(saved.members) === canonicalJson(identities) &&
      saved.gates.every((c) => gates.has(gateKey(c)))
        ? saved
        : undefined;
    for (const [id, { live: owner, proposal }] of owners) {
      const steps =
        reuse?.required.get(id) ??
        (await this.requiredChecks(
          live,
          cwd,
          proposal,
          "final",
          head ?? undefined,
          owner,
        ));
      required.set(id, steps);
    }
    const observed = [...(reuse?.observed ?? [])];
    const pending = allGates.filter(
      (c) => !reuse?.gates.some((g) => gateKey(g) === gateKey(c)),
    );
    const checked = pending.length
      ? await this.runner.checks(live, cwd, p.plan, false, observed, {
          checks: pending,
          process: {
            purpose: "acceptance",
            binding: receiptBinding(live),
            candidate,
            revision: live.run.revision ?? null,
          },
        })
      : "passed";
    this.store.assertRunning(live);
    if (head) await assertCandidate(cwd, head, links);
    if (source !== (await sourceIdentityAsync(cwd, scope, live.abort.signal)))
      throw new AttemptFailure(
        "Checks changed approved source files; verify the resulting candidate, never reuse earlier source evidence.",
        observed.map((s) => s.id),
      );
    if (checked !== "passed")
      this.throwFailedChecks(
        live,
        cwd,
        p,
        checked,
        observed,
        "Acceptance checks failed on this candidate.",
      );
    const steps = [...[...required.values()].flat(), ...observed];
    if (!options.behavior && members.some((m) => m.live.knowledge.managed)) {
      const changed = new Set([
        ...live.delivered,
        ...(head && live.delivery
          ? await committedPaths(
              cwd,
              options.group?.[0].parent ?? live.delivery.candidateBase(),
              head,
            )
          : []),
      ]);
      this.knowledge.assertKnowledge(cwd, [...changed], steps, !options.group);
    }
    const proofs = new Map<string, ReturnType<typeof assertAcceptanceSteps>>();
    for (const [id, { live: owner, proposal }] of owners) {
      assertBaseline(this.store, owner, cwd, proposal, live);
      proofs.set(
        id,
        assertAcceptanceSteps(
          live,
          owner,
          candidate,
          [...required.get(id)!, ...observed],
          allGates,
        ),
      );
    }
    return {
      steps,
      required,
      observed,
      gates: allGates,
      members: identities,
      source,
      proofs,
    };
  }

  private async round(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    git: boolean,
    behavior: boolean,
    reuse?: C0CheckEvidence,
  ) {
    const delivery = live.delivery;
    if (git !== !!delivery) throw new ContractError("stale");
    assertBaseline(this.store, live, cwd, p);
    const scope = this.store.scope(live, p);
    const before = delivery ? await delivery.assertTip() : null;
    const links = this.store.confirmedLinks(live, cwd);
    const revision = live.run.revision ?? 0;
    const prior = delivery?.view.acceptance;
    if (
      !behavior &&
      before &&
      delivery &&
      prior?.candidate === before &&
      live.run.verification &&
      live.verification.verifiedRevision === revision &&
      prior.baseline === live.routing.acceptance?.digest &&
      canonicalJson(prior.checks) ===
        canonicalJson(live.run.verification.steps) &&
      (await this.merge.branchHead(live)) === delivery.candidateBase() &&
      !(await changedPaths(cwd, links)).length &&
      live.run.verification.source ===
        (await sourceIdentityAsync(cwd, scope, live.abort.signal))
    ) {
      await delivery.assertAccepted(p.digest, live.execution, scope);
      return;
    }
    if (
      reuse &&
      (reuse !== live.verification.c0Checks ||
        live.knowledge.wrote ||
        reuse.revision !== revision ||
        reuse.base !== delivery?.candidateBase() ||
        !reuse.scope.every((path) => scope.includes(path)) ||
        !scope.every(
          (path) =>
            reuse!.scope.includes(path) ||
            (delivery &&
              live.knowledge.managed &&
              KNOWLEDGE_SCOPE.some((k) => k === path)),
        ) ||
        (delivery &&
          (before !== reuse.candidate ||
            delivery.view.candidate !== before ||
            (await changedPaths(cwd, links)).length ||
            (await gitText(cwd, ["rev-parse", "HEAD^{tree}"])).trim() !==
              reuse.tree)) ||
        reuse.source !==
          (await sourceIdentityAsync(cwd, reuse.scope, live.abort.signal)))
    )
      reuse = undefined;
    live.verification.c0Checks = undefined;
    delete live.run.verification;
    let head: string | null = null;
    if (delivery) {
      head = reuse
        ? reuse.candidate
        : await this.merge.candidate(live, cwd, p, scope);
      if (!head) throw new ContractError("stale");
      await assertCandidate(cwd, head, links);
      await assertCommittedScope(cwd, delivery.candidateBase(), head, scope);
      if (live.verification.evidenceLedger) {
        live.verification.evidenceLedger.bindCandidate(before, head, cwd);
        this.store.keep(
          this.store.path(live.run.id, "evidence.json"),
          live.verification.evidenceLedger.snapshot(),
        );
      }
    } else if (!reuse) await this.runner.syncBuild(live, cwd, p);
    const base = delivery?.candidateBase();
    const evidence = await this.verifyCandidate(live, cwd, p, head, scope, {
      behavior,
      reuse,
    });
    const { steps, source, proofs, ...checkpoint } = evidence;
    if (
      revision !== (live.run.revision ?? 0) ||
      canonicalJson(scope) !== canonicalJson(this.store.scope(live, p)) ||
      (delivery &&
        (delivery.candidateBase() !== base || delivery.view.candidate !== head))
    )
      throw new ContractError("stale");
    const tree = head
      ? (await gitText(cwd, ["rev-parse", `${head}^{tree}`])).trim()
      : "";
    if (head) await assertCandidate(cwd, head, links);
    if (source !== (await sourceIdentityAsync(cwd, scope, live.abort.signal)))
      throw new ContractError("stale");
    this.store.assertRunning(live);
    if (behavior) {
      live.verification.c0Checks = {
        ...checkpoint,
        scope,
        steps,
        source,
        revision,
        candidate: head ?? source,
        base,
        tree,
      };
      return;
    }
    const proof = proofs.get(live.run.id)!;
    const id = randomUUID(),
      ids = steps.map((s) => s.id);
    this.store.write(this.store.path(live.run.id, `verification/${id}.json`), {
      id,
      ...proof,
      agreement: p.digest,
      cwd,
      source,
      candidate: head,
      scope,
      steps: ids,
      context: hash(canonicalJson(live.execution)),
      revision,
      epoch: live.run.epoch,
      at: Date.now(),
    });
    live.run.verification = {
      id,
      source,
      steps: ids,
      caseCount: proof.caseCount,
    };
    if (head && delivery) {
      const record = acceptanceRecord(
        head,
        tree,
        p.digest,
        live.execution,
        steps,
        proof,
      );
      live.verification.verifiedRevision = revision;
      delivery.view.acceptance = record;
      live.verification.accepted = {
        candidate: head,
        base: delivery.candidateBase(),
        record,
      };
    }
    this.store.save(live);
  }

  verifyBehavior(live: Live, cwd: string, p: WorkflowProposal) {
    return this.runGate(live, cwd, p, "behavior verification", () =>
      this.round(live, cwd, p, !!live.delivery, true),
    );
  }
  verificationRound(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    reuse?: C0CheckEvidence,
  ) {
    return this.round(live, cwd, p, !!live.delivery, false, reuse);
  }
  verifyAndRepair(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    reuse?: C0CheckEvidence,
    first?: AttemptFailure,
  ) {
    return this.runGate(live, cwd, p, "verification", async () => {
      if (first) {
        const failure = first;
        first = undefined;
        throw failure;
      }
      await this.verificationRound(live, cwd, p, reuse);
    });
  }
  private readCheckDiagnostic(live: Live, step: WorkflowStep) {
    try {
      const file = this.store.files.read(
        this.store.path(live.run.id, `results/${hash(step.id)}.json`),
        RECORD_BYTES,
      );
      if (!file) return { output: step.text ?? "" };
      const record = parseWireJson(
        file.bytes.toString("utf8"),
        RECORD_BYTES,
      ) as {
        operation?: unknown;
        result?: { output?: unknown; text?: unknown };
      };
      const raw =
        typeof record?.result?.output === "string" && record.result.output
          ? record.result.output
          : typeof record?.result?.text === "string"
            ? record.result.text
            : (step.text ?? "");
      return { output: raw, command: recordedCommand(record.operation) };
    } catch {
      return { output: step.text ?? "" };
    }
  }

  private throwFailedChecks(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    verdict: Exclude<CheckVerdict, "passed">,
    checks: readonly WorkflowStep[],
    message: string,
  ): never {
    const failedSteps = checks.filter(
      (s) => s.status !== "completed" && s.status !== "not-run",
    );
    const identity = `check:${failedSteps
      .map((s) => s.id.replace(/-[0-9a-f-]{36}$/u, ""))
      .sort()
      .join(",")}`;
    const fixed = live.routing.acceptance!;
    const frozen = [
      ...Object.keys(fixed.inputs),
      ...Object.keys(fixed.runner.files),
    ];
    const candidateScope = this.store
      .scope(live, p)
      .filter((path) => !conflictingInput(frozen, [path]));
    const failedDiagnostics: FailedCheckDiagnostic[] = failedSteps.map(
      (step) => ({
        name: step.id.replace(/-[0-9a-f-]{36}$/u, ""),
        status: step.status,
        exitCode: step.exitCode,
        ...this.readCheckDiagnostic(live, step),
      }),
    );
    const triage = triageCheckFailure({
      verdict,
      failedChecks: failedDiagnostics,
      candidateScope,
      cwd,
    });
    if (triage.route === "direct-repair" && failedSteps.length) {
      const direct = DirectCheckRepair.from(
        "acceptance checks",
        message,
        checks.map((s) => s.id),
        identity,
        candidateScope,
        this.store.secrets(),
        triage.inScope,
      );
      if (direct) throw direct;
    }
    if (triage.reason === "out-of-scope-implicated") {
      throw new AttemptFailure(
        `${message} Settled check diagnostics implicate files outside the current write scope (${triage.outOfScope.slice(0, 8).join(", ")}). Diagnose against the approved behavior and request a scoped replan rather than weakening acceptance, assertions or time budgets.`,
        checks.map((s) => s.id),
        identity,
      );
    }
    throw new AttemptFailure(
      verdict === "heavy-failed"
        ? `${message} Diagnose the heavy gate against the approved behavior before editing. If a failing fixture has stale preconditions outside the current scope, request the necessary scoped revision rather than weakening behavior, assertions or time budgets.`
        : message,
      checks.map((s) => s.id),
      identity,
    );
  }
}
