/** The same verifier serves a parked Engineer, a replay and a group tip.
 * Only the owner publishes acceptance, after the original editor has closed. */
import { randomUUID } from "node:crypto";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type { VerifierVerdict } from "../contracts/epic.ts";
import type { WorkflowProposal, WorkflowStep } from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { acceptanceRecord } from "../workflow-delivery.ts";
import {
  assertCandidate,
  assertCommittedScope,
  CandidateAdditions,
  committedPaths,
  gitText,
  sourceIdentityAsync,
} from "../workflow-git.ts";
import {
  assertAcceptanceSteps,
  assertBaseline,
  gateKey,
  receiptBinding,
  runDeclaredTests,
} from "./acceptance.ts";
import {
  shouldRunIndependentVerifier,
  verifyWithIndependentReviewer,
} from "./independent-verifier.ts";
import type { WorkflowKnowledge } from "./knowledge.ts";
import type { WorkflowMerge } from "./merge.ts";
import type { SpecDisputeAdjudicator } from "./protected-tests.ts";
import { runEngineer } from "./recovery.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  dispatchSignal,
  type ExecutableCheck,
  type Live,
  type Member,
  type Offer,
  Unlandable,
} from "./types.ts";
import { assertVisualLanding } from "./visual-evidence.ts";

export class WorkflowVerifier {
  private readonly store: WorkflowStore;
  private readonly runner: WorkflowRunner;
  private readonly merge: WorkflowMerge;
  readonly knowledge: WorkflowKnowledge;
  /** Optional adjudication hook used when a Builder submits `status: "spec_dispute"`. */
  specDisputeAdjudicator?: SpecDisputeAdjudicator;
  constructor(
    store: WorkflowStore,
    runner: WorkflowRunner,
    merge: WorkflowMerge,
    knowledge: WorkflowKnowledge,
  ) {
    this.store = store;
    this.runner = runner;
    this.merge = merge;
    this.knowledge = knowledge;
  }

  async verifyCandidate(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    head: string | null,
    scope: string[],
    options: { group?: Member[] } = {},
  ) {
    const members: Offer[] = options.group ?? [{ live, proposal: p }];
    const owners = new Map(members.map((m) => [m.live.run.id, m]));
    if (head)
      for (const { member } of await this.merge.overlappingDeliveries(
        live,
        cwd,
        p,
        head,
        options.group,
      ))
        owners.set(member.live.run.id, member);
    const links = this.store.confirmedLinks(live, cwd);
    const source = await sourceIdentityAsync(cwd, scope, dispatchSignal(live));
    const candidate = head ?? source;
    const required = new Map<string, WorkflowStep[]>();
    const gates = new Map<string, ExecutableCheck>();
    for (const { live: owner, proposal } of owners.values()) {
      if (owner.run.deviations?.length) throw new ContractError("stale");
      assertBaseline(this.store, owner, cwd, proposal, live);
      for (const c of proposal.plan.checks) {
        const gate = { ...c, cwdRelative: this.store.cwdRelative(owner) };
        gates.set(gateKey(gate), gate);
      }
    }
    if ([...owners.values()].some((m) => m.live.knowledge.managed)) {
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
      this.knowledge.assertKnowledge(cwd, [...changed]);
    }
    for (const [id, { live: owner, proposal }] of owners) {
      required.set(
        id,
        await runDeclaredTests(
          this.store,
          this.runner,
          live,
          owner,
          cwd,
          proposal,
          candidate,
        ),
      );
    }
    const allGates = [...gates.values()],
      observed: WorkflowStep[] = [];
    const verdict = await this.runner.checks(
      live,
      cwd,
      p.plan,
      false,
      observed,
      {
        checks: allGates,
        process: {
          purpose: "acceptance",
          binding: receiptBinding(live),
          candidate,
          revision: live.run.revision ?? null,
        },
      },
    );
    this.store.assertRunning(live);
    if (head) await assertCandidate(cwd, head, links);
    if (
      source !== (await sourceIdentityAsync(cwd, scope, dispatchSignal(live)))
    )
      throw new ContractError("stale");
    if (verdict !== "passed")
      throw new AttemptFailure(
        "Repository checks failed",
        observed.filter((s) => s.status === "failed").map((s) => s.id),
      );
    const proofs = new Map<string, ReturnType<typeof assertAcceptanceSteps>>();
    for (const [id, { live: owner, proposal }] of owners) {
      if (options.group || !shouldRunIndependentVerifier(owner, proposal))
        await assertVisualLanding(owner, cwd);
      assertBaseline(this.store, owner, cwd, proposal, live);
      proofs.set(
        id,
        assertAcceptanceSteps(
          live,
          owner,
          candidate,
          [...required.get(id)!, ...observed],
          allGates,
          proposal.plan.testFiles || proposal.plan.testFile
            ? owner.routing.acceptance!.tests
            : [],
        ),
      );
    }
    return {
      steps: [...[...required.values()].flat(), ...observed],
      source,
      proofs,
      owners,
    };
  }

  /** Seal privately before checking: the real OID (not a future lookalike
   * tree) is what the tests and all repository gates observe. */
  async observe(live: Live, cwd: string, p: WorkflowProposal) {
    const delivery = live.delivery;
    const revision = live.run.revision ?? 0;
    const scope = this.store.scope(live, p);
    delete live.run.verification;
    if (!live.landing.merging) assertBaseline(this.store, live, cwd, p);
    const head = delivery
      ? await this.merge.candidate(live, cwd, p, scope)
      : null;
    if (delivery) {
      if (!head) throw new ContractError("stale");
      await assertCandidate(cwd, head, this.store.confirmedLinks(live, cwd));
      await assertCommittedScope(cwd, delivery.candidateBase(), head, scope);
    } else await this.runner.syncBuild(live, cwd, p);
    const base = delivery?.candidateBase();
    try {
      const evidence = await this.verifyCandidate(live, cwd, p, head, scope);
      return { head, base, scope, revision, ...evidence };
    } catch (error) {
      // Only the isolated, single-owner verification round can ask its
      // Engineer to account for new files. Never adopt them during landing.
      if (
        error instanceof CandidateAdditions &&
        !live.landing.branchOnly &&
        !p.plan.parallel
      ) {
        assertBaseline(this.store, live, cwd, p);
        throw new AttemptFailure(
          `${error.detail}. Inspect these files. Leave required source files in place without staging them: the owner includes them on resubmission. Do not hide them with ignore rules. Keep disposable output outside the checkout. Report completed again for full verification.`,
          [],
        );
      }
      if (live.landing.branchOnly && error instanceof AttemptFailure)
        throw new Unlandable(
          `${live.landing.branchOnly}. The original candidate also failed verification: ${error.message}`,
        );
      throw error;
    }
  }

  async finalize(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    verified: Awaited<ReturnType<WorkflowVerifier["observe"]>>,
  ) {
    const { head, base, scope, revision, steps, source, proofs, owners } =
      verified;
    const delivery = live.delivery;
    if (
      revision !== (live.run.revision ?? 0) ||
      canonicalJson(scope) !== canonicalJson(this.store.scope(live, p)) ||
      (delivery &&
        (delivery.candidateBase() !== base || delivery.view.candidate !== head))
    )
      throw new ContractError("stale");
    for (const [id, { live: owner, proposal }] of owners) {
      assertBaseline(this.store, owner, cwd, proposal, live);
      if (proofs.get(id)?.baseline !== owner.routing.acceptance!.digest)
        throw new ContractError("stale");
    }
    if (head)
      await assertCandidate(cwd, head, this.store.confirmedLinks(live, cwd));
    if (
      source !== (await sourceIdentityAsync(cwd, scope, dispatchSignal(live)))
    )
      throw new ContractError("stale");
    const tree = head
      ? (await gitText(cwd, ["rev-parse", `${head}^{tree}`])).trim()
      : "";
    this.store.assertRunning(live);
    const id = randomUUID(),
      ids = steps.map((s) => s.id),
      proof = proofs.get(live.run.id)!;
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
      testFileCount: proof.testFileCount,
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
      delivery.view.acceptance = record;
      live.verification.accepted = {
        candidate: head,
        base: delivery.candidateBase(),
        record,
      };
    }
    this.store.save(live);
  }
  async verificationRound(live: Live, cwd: string, p: WorkflowProposal) {
    await this.finalize(live, cwd, p, await this.observe(live, cwd, p));
  }
  /** Launch the independent fresh-context readonly Verifier after tests & gates
   * pass and drive bounded repair rounds up to `limits.maxVerifierRepairs`. */
  async runIndependentReviewAndRepair(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    options: { maxRepairs?: number; baseCommit?: string | null } = {},
  ): Promise<VerifierVerdict> {
    return verifyWithIndependentReviewer({
      store: this.store,
      runner: this.runner,
      live,
      cwd,
      proposal: p,
      maxRepairs: options.maxRepairs,
      baseCommit: options.baseCommit,
      repair: async (repairFailure) => {
        await runEngineer(this.store, this.runner, this, live, cwd, p, {
          failure: repairFailure,
          verifierRepair: true,
          route: live.routing.planned,
        });
      },
    });
  }

  /** A replay cannot silently re-run a failed gate; pass its actual failure. */
  async verifyAndRepair(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    failure?: AttemptFailure,
  ) {
    if (!failure) {
      try {
        await this.verificationRound(live, cwd, p);
      } catch (error) {
        if (!(error instanceof AttemptFailure)) throw error;
        failure = error;
      }
    }
    if (failure) {
      // This path is entered only for combined work or replay on a new tip.
      await runEngineer(this.store, this.runner, this, live, cwd, p, {
        failure,
        route: live.routing.planned,
      });
    }
    if (shouldRunIndependentVerifier(live, p)) {
      await this.runIndependentReviewAndRepair(live, cwd, p);
    }
  }
}
