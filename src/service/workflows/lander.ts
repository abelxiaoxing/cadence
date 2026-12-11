/** Stage 7 per-branch landing queue orchestration, batch group landing, ref/fast-forward move, settlement, and task-branch fallback. */

import { setTimeout as delay } from "node:timers/promises";
import type { RunResult } from "../../task-types.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type {
  WorkflowPlan,
  WorkflowProposal,
  WorkflowRun,
  WorkflowStep,
} from "../contracts/workflow.ts";
import { AcceptanceInputError } from "../workflow-acceptance.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { acceptanceRecord } from "../workflow-delivery.ts";
import {
  classifyConflicts,
  parseUnmerged,
  type Unmerged,
} from "../workflow-derived.ts";
import {
  assertCandidate,
  assertRepository,
  assertWorkflowScope,
  committedPaths,
  gitHead,
  gitRun,
  gitText,
  overlapping,
  sourceIdentityAsync,
  WorkflowRefusal,
  worktreeResidue,
} from "../workflow-git.ts";
import {
  hiddenChanges,
  observeTarget,
  parseMergeTree,
  planLanding,
  uncommitted,
} from "../workflow-landing.ts";
import { assertAcceptanceSteps, assertBaseline } from "./acceptance.ts";
import type { WorkflowCarryOver } from "./carryover.ts";
import type { WorkflowKnowledge } from "./knowledge.ts";
import type { WorkflowMerge } from "./merge.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  describeError,
  type ExecutableCheck,
  gone,
  LANDING_WAIT,
  type LandingOutcome,
  type LandingSync,
  type Live,
  literal,
  type Member,
  type MoveResult,
  type Offer,
  pathList,
  type Reconciled,
  SETTLE_DEBOUNCE_MS,
  settledExit,
  sources,
  type Taken,
  Unlandable,
  WorkflowFailure,
} from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

export class WorkflowLander {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
    private readonly merge: WorkflowMerge,
    private readonly verifier: WorkflowVerifier,
    private readonly knowledge: WorkflowKnowledge,
    private readonly carryOver: WorkflowCarryOver,
  ) {}

  /** Lands the accepted candidate on its target branch, in this run's turn
   * among the deliveries to that branch. The branch is read from Git each
   * time: when it is no longer where the candidate was verified, the
   * candidate takes the new head in and is verified again, once, inside the
   * turn. If that needs repair the run steps aside, repairs in its own
   * worktree and comes back first with the ticket it already has. A branch
   * that cannot take a landing just now is waited for, without a deadline. */
  async land(
    live: Live,
    integration: string,
    p: WorkflowProposal,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const { branch } = delivery.view.binding.target;
    for (let wait: number = LANDING_WAIT.first; ; ) {
      const carried = await this.merge.landingTurn(live, p);
      if (carried) return this.adoptLanding(live, integration, carried);
      let waiting: string | undefined;
      try {
        live.run.phase = "integrating";
        this.store.save(live);
        // Observe the target before spending builds, checks or reviews: a
        // branch that is gone fails over at once, and one mid-rebase/merge
        // waits without burning a full batch verification on every tick.
        const target = await observeTarget(this.store.cwd, branch);
        if (target.head === null) throw new Unlandable(gone(branch));
        if (target.busy) {
          waiting = target.busy;
        } else {
          let head: string | null = target.head;
          let landing: LandingOutcome | undefined;
          try {
            // Whoever waits behind this run and is ready too is landed with
            // it: one verification for all of them.
            landing = await this.verifier.settleAttempt(
              live,
              "target absorption",
              () => this.landTogether(live, integration, p),
            );
            head = landing ? head : await this.merge.branchHead(live);
            if (
              !landing &&
              (!delivery.view.acceptance ||
                (head !== null && head !== delivery.candidateBase()))
            )
              await this.verifier.settleAttempt(live, "target absorption", () =>
                this.verifier.verificationRound(
                  live,
                  integration,
                  p,
                  true,
                  [],
                  {},
                  {
                    previous: "",
                  },
                ),
              );
          } catch (error) {
            if (!(error instanceof AttemptFailure)) throw error;
            // Nothing else on this branch waits for a repair.
            this.merge.leaveTurn(live);
            await this.verifier.verifyAndRepair(
              live,
              integration,
              p,
              true,
              [],
              {},
              error,
            );
            continue;
          }
          if (head === null) throw new Unlandable(gone(branch));
          landing ??= await this.landAccepted(
            live,
            p,
            this.store.scope(live, p),
          );
          if (landing.kind === "landed") return;
          if (landing.kind === "wait") waiting = landing.reason;
        }
      } finally {
        this.merge.leaveTurn(live);
      }
      if (!waiting) {
        wait = LANDING_WAIT.first;
        continue;
      }
      live.run.notice = this.store.notice(
        `Waiting to land on ${branch}: ${waiting}. It is looked at again shortly; nothing is lost and nothing has to be repeated.`,
      );
      this.store.save(live);
      await this.pause(live, wait);
      wait = Math.min(wait * 2, LANDING_WAIT.most);
    }
  }

  /** Puts the accepted candidate on its target branch, with a worker asked in
   * between where uncommitted text in the checkout has to be reconciled
   * first. The turn is kept meanwhile: the branch stays where the candidate
   * was verified, so what the worker reconciles is what lands. When a
   * verified group hits a transient single-save edit in the checkout, it
   * debounces briefly (holding no checkout permit or repo lease) and tries
   * once more before discarding the group. */
  private async landAccepted(
    live: Live,
    p: WorkflowProposal,
    scope: string[],
  ): Promise<LandingOutcome> {
    const attempt = async (): Promise<LandingOutcome> => {
      const landing = await this.integrate(live, p, scope);
      if (landing.kind !== "reconcile") return landing;
      const reconciled = await this.carryOver.reconcileUncommitted(
        live,
        p,
        landing.request,
      );
      const again = await this.integrate(live, p, scope, reconciled);
      // Anything that changed in the meantime made that result stale.
      return again.kind === "reconcile"
        ? {
            kind: "wait",
            reason: `files with uncommitted changes in ${again.request.worktree} are still being edited`,
          }
        : again;
    };
    const first = await attempt();
    if (
      first.kind === "wait" &&
      live.landing.together &&
      first.reason.includes("are still being edited")
    ) {
      await delay(SETTLE_DEBOUNCE_MS, undefined, { signal: live.abort.signal });
      return attempt();
    }
    return first;
  }

  /** A run that landed before this one took it along: this delivery is on
   * the branch as `carried.commit`, verified as part of that group. Its own
   * worktree is put onto that commit when still active, so that it can be
   * removed like any other; even if canceled after being held, the landed
   * commit and acceptance record are recorded consistently. */
  async adoptLanding(live: Live, cwd: string, carried: Taken): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    let moved = false;
    if (!live.abort.signal.aborted) {
      try {
        await this.runner.gitStep(live, cwd, "follow-landing", async (git) => {
          await git(["checkout", "--detach", carried.commit]);
        });
        moved = true;
      } catch (error) {
        if (
          !(
            error instanceof WorkflowFailure ||
            (error instanceof ContractError && live.abort.signal.aborted)
          )
        )
          throw error;
      }
    }
    delivery.carried(carried.commit, carried.parent, carried.acceptance, moved);
    live.run.mergedCommit = carried.commit;
    live.verification.accepted = {
      candidate: carried.commit,
      base: carried.parent,
      record: carried.acceptance,
    };
    const group = carried.acceptance.group;
    live.notes.push(
      `Landed together with ${carried.size - 1} other deliver${carried.size === 2 ? "y" : "ies"} that became ready at the same time: this one is commit ${carried.commit}; the group was verified, as ${group?.tip ?? carried.commit}${group ? ` in run ${group.run}` : ""}.`,
    );
    this.store.save(live);
  }

  /** Those waiting behind this run that can land with it, in arrival order
   * and without a gap: accepted, built and set up exactly as this run is,
   * locked onto the same model and runtime identity, and with no check set
   * aside. The first that cannot ends the list. */
  private followers(live: Live, p: WorkflowProposal): Offer[] {
    const environment = (offerLive: Live, plan: WorkflowPlan) => {
      // Setup and build commands run relative to the conversation's directory;
      // check-only plans carry each check's own cwdRelative and can batch
      // across subdirectories safely.
      const scoped =
        plan.setup.length > 0 || (plan.build?.length ?? 0) > 0
          ? this.store.cwdRelative(offerLive)
          : "";
      return canonicalJson([
        scoped,
        plan.setup,
        plan.links ?? [],
        plan.build ?? [],
      ]);
    };
    // The identity the group's one verification and review run under: this
    // run's locked model and runtime. A follower locked onto another would
    // be checked and judged as something it is not.
    const identity = (offerLive: Live) =>
      canonicalJson([
        offerLive.execution.model,
        offerLive.run.roleModels ?? {},
        offerLive.runtime ?? null,
      ]);
    const waives = (run: WorkflowRun) =>
      (run.deviations ?? []).some((d) => d.waives.length);
    if (!live.landing.turn || waives(live.run)) return [];
    const mine = environment(live, p.plan);
    const myIdentity = identity(live);
    const ready: Offer[] = [];
    for (const { offer } of live.landing.turn.offers()) {
      const view = offer.live.delivery?.view;
      if (
        !view?.acceptance ||
        view.acceptance.candidate !== view.candidate ||
        offer.live.landing.merging ||
        offer.live.abort.signal.aborted ||
        // A follower gets only a clipped group brief. Its exact selected
        // terms must reach the reviewer in full via its own plan context.
        offer.proposal.plan.version !== p.plan.version ||
        (p.plan.version !== 6 && offer.proposal.plan.outcomes?.length) ||
        (p.plan.version === 6 && !offer.live.routing.acceptance) ||
        waives(offer.live.run) ||
        environment(offer.live, offer.proposal.plan) !== mine ||
        identity(offer.live) !== myIdentity
      )
        break;
      ready.push(offer);
    }
    return ready;
  }

  /** Lands this run's candidate together with those waiting behind it that
   * are ready too. Each is replayed onto the one before it in this run's
   * worktree, rebuilt and sealed as a commit of its own; the last of them is
   * then checked and reviewed once, for all. If that fails, half as many are
   * tried (their commits are there already), down to this run alone, which
   * goes its ordinary way, repairs included. A follower Git cannot place
   * cleanly, or that does not build, stays in the queue with everyone behind
   * it. Returns nothing when this run lands alone. */
  private async landTogether(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
  ): Promise<LandingOutcome | undefined> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const offers = this.followers(live, p);
    if (!offers.length) return;
    const participants = [live, ...offers.map((o) => o.live)];
    for (const member of participants) member.landing.modelLocked = true;
    try {
      return await this.tryJointLanding(live, cwd, p, offers, delivery);
    } finally {
      for (const member of participants) delete member.landing.modelLocked;
    }
  }

  private async tryJointLanding(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    offers: Offer[],
    delivery: NonNullable<Live["delivery"]>,
  ): Promise<LandingOutcome | undefined> {
    const scope = this.store.scope(live, p);
    // This run's own commit on the branch's head: verified alone already
    // when the branch has not moved since.
    const alone =
      delivery.view.acceptance &&
      delivery.view.acceptance.candidate === delivery.view.candidate &&
      delivery.candidateBase() === (await this.merge.branchHead(live))
        ? delivery.view.acceptance
        : null;
    const own =
      alone?.candidate ?? (await this.merge.candidate(live, cwd, p, scope));
    if (!own) throw new ContractError("stale");
    const baselineResidue = new Set(await worktreeResidue(cwd));
    const members: Member[] = [
      {
        live,
        proposal: p,
        commit: own,
        parent: delivery.candidateBase(),
        scope,
      },
    ];
    /** This run's worktree and record are its own commit's again, with any
     * untracked or ignored files created during speculation removed. A
     * landing that already moved the branch keeps what it recorded: only
     * the worktree goes back, never the landed acceptance record. */
    const leave = async () => {
      if ((await gitHead(cwd)) !== own)
        await this.runner.gitStep(live, cwd, "own-commit", async (git) => {
          await git(["checkout", "--force", "--detach", own]);
        });
      await this.store.cleanAddedResidue(live, cwd, baselineResidue);
      // update() clears the record: hold onto the one that stands.
      const settled =
        delivery.view.integration.status === "applied" &&
        live.run.mergedCommit === own
          ? delivery.view.acceptance
          : alone;
      delivery.update(own);
      delivery.view.candidate = own;
      delivery.view.acceptance = settled;
      this.store.save(live);
    };
    try {
      for (const offer of offers) {
        const parent = members[members.length - 1].commit;
        const commit = await this.takeAlong(live, cwd, p, offer, parent);
        if (!commit) break;
        members.push({
          ...offer,
          commit,
          parent,
          scope: this.store.scope(offer.live, offer.proposal),
        });
      }
      for (let size = members.length; size > 1; size = Math.ceil(size / 2)) {
        const outcome = await this.landGroup(
          live,
          cwd,
          p,
          members.slice(0, size),
        );
        if (!outcome) continue;
        if (outcome.kind !== "landed") await leave();
        return outcome;
      }
    } catch (error) {
      await leave().catch(() => {});
      throw error;
    }
    await leave();
  }

  /** Puts one follower's delivery onto the last commit of the group, in this
   * run's worktree: its sealed commit without what the builds derive is
   * picked there, the builds run, and the result is committed under the
   * follower's goal. Null, with the worktree cleanly back on that last commit,
   * when Git cannot place it cleanly, when it needs its own rule/frontier
   * review, when it does not build, or when nothing of it is left to commit. */
  private async takeAlong(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    offer: Offer,
    tip: string,
  ): Promise<string | null> {
    const delivery = live.delivery,
      theirs = offer.live.delivery;
    const sealed = theirs?.view.candidate;
    if (!delivery || !theirs || !sealed) return null;
    const parent = theirs.candidateBase();
    const builds = p.plan.build ?? [];
    const leaderBase = delivery.candidateBase();
    const leaderOrigin = delivery.view.binding.target.head;
    const offerOrigin = theirs.view.binding.target.head;
    const isRule = (path: string) =>
      path === "AGENTS.md" || path.endsWith("/AGENTS.md");
    // Scheme A: if rules changed since this follower was sealed (and the
    // leader does not already cover that rule range), or if an earlier member
    // of this batch changed rules, or if this follower started on an older
    // origin whose gained commits overlap its own source files (where the
    // leader's `changes(scope:"frontier")` cannot represent it), leave this
    // follower to take its own turn with full rule/frontier review.
    if (
      (await committedPaths(cwd, leaderBase, tip)).some(isRule) ||
      (parent !== leaderBase &&
        live.landing.rules?.from !== parent &&
        (await committedPaths(cwd, parent, leaderBase)).some(isRule))
    )
      return null;
    if (offerOrigin !== leaderBase && offerOrigin !== leaderOrigin) {
      const gained = sources(
        await committedPaths(cwd, offerOrigin, leaderBase),
        builds,
      );
      const mine = sources(await committedPaths(cwd, parent, sealed), builds);
      if (overlapping(gained, mine).length) return null;
    }
    let baselineResidue: Set<string> | undefined;
    try {
      const twin = await this.runner.gitStep(live, cwd, "take-along", (git) =>
        this.merge.twin(live, cwd, p, sealed, parent, git),
      );
      /** Values a build recomputes are no obstacle; anything else is. */
      const obstacle = (unmerged: readonly Unmerged[]) => {
        const sorted = classifyConflicts(unmerged, builds);
        return (
          sorted.text.length + sorted.other.length + sorted.derived.length > 0
        );
      };
      const fits = await gitRun(cwd, [
        "merge-tree",
        "--write-tree",
        "-z",
        "--merge-base",
        parent,
        tip,
        twin,
      ]);
      if (
        (fits.code !== 0 && fits.code !== 1) ||
        obstacle(parseMergeTree(fits.stdout).conflicts)
      )
        return null;
      baselineResidue = new Set(await worktreeResidue(cwd));
      // A zero-change follower is sealed at its own base: nothing of it is
      // left to pick, and the worktree already holds what it contributes.
      if (sealed !== parent)
        await this.runner.gitStep(
          live,
          cwd,
          "take-along",
          async (_, attempt) => {
            // Exit 1 leaves the files whose values are recomputed unmerged.
            const picked = await attempt(["cherry-pick", "--no-commit", twin]);
            if (picked.exitCode !== 0 && picked.exitCode !== 1)
              this.runner.success(picked);
          },
        );
      const unmerged = parseUnmerged(
        await gitText(cwd, ["ls-files", "--unmerged", "-z"]),
      );
      if (
        obstacle(unmerged) ||
        (await this.merge.mergeRefreshed(live, cwd, p, unmerged)).size
      )
        throw new AttemptFailure(
          "This delivery does not go onto the one before it without a decision.",
          [],
        );
      await this.runner.syncBuild(live, cwd, p, { trackDelivered: false });
      const changes = await assertWorkflowScope(
        cwd,
        this.store.scope(offer.live, offer.proposal),
        this.store.confirmedLinks(live, cwd),
      );
      if (!changes.length) {
        await this.store.cleanAddedResidue(live, cwd, baselineResidue);
        return null;
      }
      return await this.runner.gitStep(live, cwd, "take-along", async (git) => {
        await git(["add", "--", ...changes.map(literal)]);
        await git([
          "commit",
          "--no-verify",
          "-m",
          `Cadence: ${offer.proposal.plan.goal}`,
        ]);
        const commit = await gitHead(cwd);
        delivery.update(commit);
        await delivery.pinCheckpoint(commit, "delivery", git, cwd);
        return commit;
      });
    } catch (error) {
      // Not this one, then; a stop is still a stop.
      this.store.assertRunning(live);
      if (
        !(
          error instanceof AttemptFailure ||
          error instanceof WorkflowFailure ||
          error instanceof WorkflowRefusal
        )
      )
        throw error;
      await this.runner.gitStep(live, cwd, "leave-behind", async (git) => {
        await git(["checkout", "--force", "--detach", tip]);
      });
      if (baselineResidue)
        await this.store.cleanAddedResidue(live, cwd, baselineResidue);
      delivery.update(tip);
      return null;
    }
  }

  /** Verifies a group at its last commit, once for all its members (every
   * member's checks in its own directory, each `(dir, command)` once; one
   * review told what each member agreed to), and lands it. Nothing when that
   * verification does not pass or dirties the worktree: the caller tries
   * fewer. */
  private async landGroup(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    members: Member[],
  ): Promise<LandingOutcome | undefined> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const tip = members[members.length - 1].commit;
    if ((await gitHead(cwd)) !== tip)
      await this.runner.gitStep(live, cwd, "group-tip", async (git) => {
        await git(["checkout", "--detach", tip]);
      });
    const groupBaseline = new Set(await worktreeResidue(cwd));
    const restoreTip = async () => {
      await this.runner.gitStep(live, cwd, "group-reset", async (git) => {
        await git(["checkout", "--force", "--detach", tip]);
      });
      await this.store.cleanAddedResidue(live, cwd, groupBaseline);
    };
    delivery.update(tip);
    delivery.view.candidate = tip;
    live.landing.together = { members, records: new Map() };
    live.run.notice = this.store.notice(
      `Verifying ${members.length} deliveries that are ready for ${delivery.view.binding.target.branch} together, once, as commit ${tip.slice(0, 12)}.`,
    );
    this.store.save(live);
    try {
      const commands = new Set<string>();
      const checks: ExecutableCheck[] = members
        .flatMap((member) => {
          const cwdRelative = this.store.cwdRelative(member.live);
          return member.proposal.plan.checks.map((check) => ({
            ...check,
            cwdRelative,
          }));
        })
        .filter((check) => {
          const key = canonicalJson([
            check.cwdRelative ?? "",
            check.command,
            check.timeoutMs ?? null,
            check.tier ?? "fast",
          ]);
          return !commands.has(key) && commands.add(key);
        });
      const plan = { ...p.plan, checks };
      const groupScope = [
        ...new Set(members.flatMap((member) => member.scope)),
      ];
      const links = this.store.confirmedLinks(live, cwd);
      const observed: WorkflowStep[] = [],
        waived = new Set<string>();
      let review: WorkflowStep | undefined;
      let expectedGates = checks.length;
      const required = new Map<string, WorkflowStep[]>();
      const proofs = new Map<
        string,
        ReturnType<typeof assertAcceptanceSteps>
      >();
      try {
        const beforeSource = await sourceIdentityAsync(
          cwd,
          groupScope,
          live.abort.signal,
        );
        const siblings = await this.merge.siblingChecks(
          live,
          cwd,
          { ...p, plan },
          tip,
          members,
        );
        expectedGates += siblings.length;
        if (p.plan.version === 6) {
          for (const member of members) {
            required.set(
              member.live.run.id,
              await this.verifier.requiredChecks(
                live,
                cwd,
                member.proposal,
                "final",
                tip,
                member.live,
              ),
            );
          }
        }
        if (
          (await this.runner.checks(live, cwd, plan, false, observed, waived, {
            checks,
            extra: siblings,
          })) !== "passed"
        ) {
          await restoreTip();
          return;
        }
        await this.runner.unchangedHead(cwd, tip);
        await assertCandidate(cwd, tip, links);
        const checkedSource = await sourceIdentityAsync(
          cwd,
          groupScope,
          live.abort.signal,
        );
        if (beforeSource !== checkedSource)
          throw new AttemptFailure(
            "Group checks changed approved source files.",
            observed.map((s) => s.id),
          );
        if (members.some((member) => member.live.knowledge.managed)) {
          const groupChanged = await committedPaths(
            cwd,
            members[0].parent,
            tip,
          );
          this.knowledge.assertKnowledge(cwd, groupChanged, observed, false);
        }
        if (p.plan.version === 6) {
          for (const member of members) {
            assertBaseline(this.store, member.live, cwd, member.proposal);
            proofs.set(
              member.live.run.id,
              assertAcceptanceSteps(
                live,
                member.live,
                tip,
                [...required.get(member.live.run.id)!, ...observed],
                expectedGates,
              ),
            );
          }
        }
        // In full: what was reviewed before was this run's delivery alone.
        if (p.plan.version !== 6) {
          live.verification.lastReviewedCandidate = undefined;
          const reviewed = await this.verifier.review(live, cwd, p, observed);
          await this.runner.unchangedHead(cwd, tip);
          await assertCandidate(cwd, tip, links);
          if (
            checkedSource !==
            (await sourceIdentityAsync(cwd, groupScope, live.abort.signal))
          )
            throw new WorkflowRefusal(
              "stale",
              "Approved files changed during readonly review.",
            );
          if (reviewed.verdict !== "approved") {
            await restoreTip();
            return;
          }
          review = reviewed.step;
        }
      } catch (error) {
        this.store.assertRunning(live);
        if (
          error instanceof WorkflowFailure &&
          ["unknown", "canceled", "timeout"].includes(error.outcome)
        )
          throw error;
        const recoverable =
          error instanceof AttemptFailure ||
          error instanceof AcceptanceInputError ||
          (p.plan.version !== 6 &&
            (error instanceof WorkflowFailure ||
              error instanceof WorkflowRefusal));
        if (!recoverable) throw error;
        await restoreTip();
        return;
      }
      const record = async (member: Offer, commit: string) =>
        acceptanceRecord(
          commit,
          (await gitText(cwd, ["rev-parse", `${commit}^{tree}`])).trim(),
          member.proposal.digest,
          member.live.execution,
          [...(required.get(member.live.run.id) ?? []), ...observed],
          review ?? proofs.get(member.live.run.id)!,
          expectedGates + (member.live.routing.acceptance?.probes.length ?? 0),
          waived,
          { run: live.run.id, tip },
        );
      for (const member of members)
        live.landing.together.records.set(
          member.live.run.id,
          await record(member, member.commit),
        );
      // What the landing itself is held to: the commit the branch moves to.
      delivery.view.acceptance = await record({ live, proposal: p }, tip);
      const landed = await this.landAccepted(live, p, groupScope);
      if (landed.kind === "landed") {
        // This run's own delivery is its own commit, not the group's last.
        // The terminal state is persisted before the checkout moves back,
        // so a checkout that fails or is interrupted after the branch moved
        // leaves the record as it landed, not pointing at the group's tip.
        const own = members[0].commit;
        const record = live.landing.together.records.get(live.run.id);
        if (!record) throw new ContractError("stale");
        delivery.update(own);
        delivery.view.candidate = own;
        delivery.view.acceptance = record;
        delivery.view.integration.after = own;
        live.verification.accepted = {
          candidate: own,
          base: members[0].parent,
          record,
        };
        live.notes.push(
          `Landed together with ${members.length - 1} other deliver${members.length === 2 ? "y" : "ies"} that became ready at the same time; the group was verified, as commit ${tip}.`,
        );
        this.store.save(live);
        if (own !== tip)
          await this.runner.gitStep(live, cwd, "own-commit", async (git) => {
            await git(["checkout", "--detach", own]);
          });
      }
      return landed;
    } finally {
      live.landing.together = undefined;
    }
  }

  /** This run's task branch takes its own delivery before the target branch
   * is moved: in a group, the first commit of it. A follower's task branch
   * is moved only once the landing is confirmed. */
  private advanceOwn(
    live: Live,
    candidate: string,
    git: (args: string[]) => Promise<unknown>,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    return delivery.advanceTaskBranch(
      live.landing.together?.members[0].commit ?? candidate,
      git,
    );
  }

  /** Nothing could be put on the target branch. The last candidate that
   * passed its checks and review is the delivery all the same: the task
   * branch is moved to it and the run completes, saying first that it was not
   * merged, and why. Only a settled failure leads here; a cancellation, or an
   * operation whose outcome is not known, is reported as what it is. */
  async deliverOnBranch(
    live: Live,
    integration: string,
    error: unknown,
  ): Promise<boolean> {
    const delivery = live.delivery,
      accepted = live.verification.accepted;
    if (
      !delivery ||
      !accepted ||
      live.abort.signal.aborted ||
      this.store.o.owner.state !== "idle" ||
      (error instanceof WorkflowFailure && error.outcome !== "failed") ||
      !["pending", "blocked"].includes(delivery.view.integration.status)
    )
      return false;
    const { branch } = delivery.view.binding.target;
    const short = (ref: string) => ref.replace(/^refs\/heads\//u, "");
    const why = diagnosticText(
      error instanceof Unlandable ? error.message : describeError(error),
      1024,
      this.store.secrets(),
    );
    const reason = `Completed, not merged into ${short(branch)}: ${why.replace(/[.\s]+$/u, "")}. The verified result is commit ${accepted.candidate} on ${short(delivery.view.taskBranch)}; to merge it yourself: git merge ${short(delivery.view.taskBranch)}`;
    await this.runner.gitStep(
      live,
      this.store.cwd,
      "deliver-on-task-branch",
      (git) =>
        delivery.retainOnBranch(
          accepted.candidate,
          accepted.base,
          accepted.record,
          reason,
          git,
        ),
    );
    this.store.recordDelivered(
      live,
      await committedPaths(integration, accepted.base, accepted.candidate),
    );
    live.landing.merging = undefined;
    return true;
  }

  /** Looks away for a while; a cancellation ends it at once. */
  pause(live: Live, ms: number): Promise<void> {
    return delay(ms, undefined, { signal: live.abort.signal });
  }

  /** One attempt to put the accepted candidate on its target branch. Under
   * the repository lease the branch is looked at once more: if it is not
   * where the candidate was verified, or cannot take a landing just now,
   * nothing is touched and the caller is told which. */
  async integrate(
    live: Live,
    p: WorkflowProposal,
    scope: string[],
    reconciled?: Reconciled,
  ): Promise<LandingOutcome> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const target = delivery.view.binding.target;
    // A fast-forward writes the files of whichever worktree has the branch
    // checked out: that checkout is held first, in the same order as a start.
    const holder = (await observeTarget(this.store.cwd, target.branch)).holder;
    const permit = holder
      ? await this.store.o.gate.acquire(holder, live.run.id, live.abort.signal)
      : undefined;
    try {
      return await delivery.resources.mutate(
        target.repository,
        live.abort.signal,
        async () => {
          this.store.assertRunning(live);
          const candidate = await delivery.assertAccepted(
            p.digest,
            live.execution,
            scope,
          );
          if (p.plan.version === 6) {
            const members = live.landing.together?.members ?? [
              { live, proposal: p },
            ];
            for (const member of members) {
              assertBaseline(
                this.store,
                member.live,
                delivery.view.worktreeRoot,
                member.proposal,
              );
              const record =
                live.landing.together?.records.get(member.live.run.id) ??
                delivery.view.acceptance;
              if (
                record?.version !== 6 ||
                record.baseline !== member.live.routing.acceptance?.digest
              )
                throw new ContractError("stale");
            }
          }
          const state = await observeTarget(this.store.cwd, target.branch);
          // Checked out somewhere else in the meantime: look again.
          if (state.holder !== holder) return { kind: "moved" as const };
          const changed = await committedPaths(
            delivery.view.worktreeRoot,
            delivery.candidateBase(),
            candidate,
          );
          // Bytes an index flag hides from Git are uncommitted changes too.
          const hidden = state.holder
            ? await hiddenChanges(state.holder, changed)
            : [];
          const landing = planLanding(
            delivery.candidateBase(),
            state,
            state.holder
              ? [
                  ...new Set([
                    ...(await uncommitted(state.holder)),
                    ...hidden.map((entry) => entry.path),
                  ]),
                ]
              : [],
            changed,
          );
          if (landing.kind === "moved") return { kind: "moved" as const };
          if (landing.kind === "wait") return landing;
          if (landing.kind === "gone")
            throw new Unlandable(gone(target.branch));
          if (landing.kind === "overlap")
            return this.carryOver.carryOver(
              live,
              p,
              candidate,
              landing,
              changed,
              hidden,
              {
                advanceOwn: this.advanceOwn.bind(this),
                move: this.move.bind(this),
                settleLanding: this.settleLanding.bind(this),
                notLanded: this.notLanded.bind(this),
              },
              reconciled,
            );
          this.store.assertRunning(live);
          await this.advanceOwn(live, candidate, async (args) => {
            const r = await this.runner.run(live, this.store.cwd, {
              git: args,
            });
            this.runner.success(r);
            return r;
          });
          this.store.assertRunning(live);
          const before = delivery.candidateBase();
          this.store.persist(this.store.path(live.run.id, "landing.json"), {
            branch: target.branch,
            before,
            after: candidate,
            worktree: landing.kind === "ref" ? null : landing.worktree,
            status: "intent",
          });
          delivery.view.integration = {
            status: "applying",
            before,
            after: null,
            reason: "",
          };
          this.store.save(live);
          const moved = await this.move(
            live,
            candidate,
            before,
            landing,
            changed,
          );
          return moved === "landed"
            ? { kind: "landed" as const }
            : this.notLanded(
                landing.kind === "ref" ? null : landing.worktree,
                moved,
              );
        },
        () =>
          this.store.o.owner.state === "idle" ||
          this.store.o.owner.state === "stopping",
      );
    } catch (error) {
      const integration = delivery.view.integration;
      if (integration.status === "pending") integration.status = "blocked";
      if (integration.status !== "applied")
        integration.reason = diagnosticText(
          describeError(error),
          2048,
          this.store.secrets(),
        );
      this.store.save(live);
      throw error;
    } finally {
      if (permit && this.store.o.owner.state === "idle") permit.release();
    }
  }

  /** Moves the target branch to the accepted commit: by compare-and-swap of
   * the reference when no worktree has it checked out, otherwise by Git's own
   * fast-forward in that worktree, which keeps uncommitted changes to other
   * files. Never interrupted: no cancellation, timeout or output bound
   * signals Git mid-update. The branch is read back afterwards, so what is
   * reported is the actual outcome. */
  async move(
    live: Live,
    candidate: string,
    before: string,
    landing: { kind: "ref" } | { kind: "fast-forward"; worktree: string },
    /** The paths this landing changes on the branch. */
    changed: readonly string[],
    /** Options when the caller finishes worktree write-back before settling
     * followers (`carryOver` sets `settle: false` and calls `settleLanding`). */
    options: { record?: Record<string, unknown>; settle?: boolean } = {},
  ): Promise<MoveResult> {
    const record = options.record ?? { status: "confirmed" };
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const target = delivery.view.binding.target;
    const worktree = landing.kind === "ref" ? null : landing.worktree;
    // Deliveries landing with this one: from here on a cancellation of one
    // of them cannot take it out from under the branch being moved. One that
    // left already means the group is not what was verified.
    const members = live.landing.together?.members ?? [];
    const followers = members.slice(1);
    if (
      followers.length &&
      !live.landing.turn?.hold(followers.map((member) => member.live.run.id))
    ) {
      delivery.view.integration.status = "pending";
      this.store.persist(this.store.path(live.run.id, "landing.json"), {
        branch: target.branch,
        before,
        after: candidate,
        worktree,
        status: "abandoned",
      });
      return "moved";
    }
    const sync: LandingSync = {
      mode: worktree ? "fast-forward" : "ref",
      worktree,
    };
    const step = this.runner.step(live, "land", "git");
    const command = worktree
      ? "git merge --ff-only"
      : "git update-ref (compare-and-swap)";
    let result: RunResult | undefined;
    /** `undefined`: the branch could not be read back. */
    let actual: string | null | undefined;
    try {
      result = worktree
        ? await this.runner.run(
            live,
            worktree,
            { git: ["merge", "--ff-only", "--no-edit", "--quiet", candidate] },
            { uninterruptible: true, landing: true },
          )
        : await this.runner.run(
            live,
            this.store.cwd,
            { git: ["update-ref", target.branch, candidate, before] },
            { uninterruptible: true },
          );
    } finally {
      try {
        assertRepository(target);
        actual = (await observeTarget(this.store.cwd, target.branch)).head;
      } catch {
        actual = undefined;
      }
      const integration = delivery.view.integration;
      if (actual === candidate) {
        // In a group this run's own delivery is the first commit of it.
        live.run.mergedCommit = members[0]?.commit ?? candidate;
        Object.assign(integration, {
          status: "applied",
          after: candidate,
          reason: "",
          sync,
        });
        this.store.persist(this.store.path(live.run.id, "landing.json"), {
          branch: target.branch,
          before,
          after: candidate,
          worktree,
          ...record,
        });
        // What landed for each follower is on its own record before it is
        // told: whatever happens next, the record says what is on the branch.
        for (const member of followers) {
          member.live.run.mergedCommit = member.commit;
          if (member.live.delivery)
            member.live.delivery.view.integration = {
              status: "applied",
              before: member.parent,
              after: member.commit,
              reason: "",
              sync,
            };
          try {
            this.store.save(member.live);
          } catch {
            /* A storage failure has already quarantined the owner. */
          }
        }
      } else if (actual === undefined) {
        integration.status = "unknown";
        integration.reason =
          "Target identity or outcome could not be confirmed; do not replay.";
      } else {
        // Nothing of this run is on the branch: it is still to be landed,
        // and the record of this attempt says that it did not happen.
        integration.status = "pending";
        integration.after = null;
        this.store.persist(this.store.path(live.run.id, "landing.json"), {
          branch: target.branch,
          before,
          after: candidate,
          worktree,
          status: "abandoned",
        });
      }
      if (result)
        this.runner.finishStep(
          live,
          step,
          actual === undefined ? { ...result, outcome: "unknown" } : result,
          `${command}: ${result.outcome}${result.exitCode === null ? "" : ` (exit ${result.exitCode})`}; ${target.branch} at ${actual ? actual.slice(0, 12) : actual === null ? "(deleted)" : "(unreadable)"}${result.exitCode === 0 ? "" : `\n${result.output}`}`,
        );
      this.runner.closeStep(live, step);
    }
    if (actual === undefined)
      throw new WorkflowFailure(
        "unknown",
        `${target.branch} could not be read back after it was moved; whether that completed is unknown. Inspect the branch before acting; nothing will be retried.`,
      );
    if (actual === candidate) {
      if (options.settle !== false)
        await this.settleLanding(live, before, candidate, changed, sync);
      return "landed";
    }
    // Nobody was landed: whoever was held waits for its own turn again.
    if (followers.length) live.landing.turn?.letGo();
    // Somebody else moved the branch first: take that in and try again.
    if (actual !== before) return "moved";
    // Git would not fast-forward over something in that worktree (a file
    // saved after it was looked at, say): nothing was touched, and the next
    // look sees what is there now.
    if (worktree && result && settledExit(result) && result.exitCode !== 0)
      return {
        refused: diagnosticText(
          result.output.split("\n").find((line) => line.trim()) ?? "",
          256,
          this.store.secrets(),
        ),
      };
    if (result) this.runner.success(result);
    throw new WorkflowRefusal(
      "stale",
      `${command} did not leave ${target.branch} at the candidate commit; nothing is reported as merged.`,
    );
  }

  /** Records landed sibling checks, updates followers' final `sync` metadata
   * (including WIP backup details when carried over) and task branches, wakes
   * held followers, and brings along a checkout that switched onto a ref-moved
   * branch. */
  private async settleLanding(
    live: Live,
    before: string,
    candidate: string,
    changed: readonly string[],
    sync: LandingSync,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const target = delivery.view.binding.target;
    const members = live.landing.together?.members ?? [];
    const followers = members.slice(1);
    const lane = this.merge.lane(delivery.view);
    const memberPaths = new Map<string, string[]>();
    if (members.length)
      for (const member of members) {
        const paths = await committedPaths(
          delivery.view.worktreeRoot,
          member.parent,
          member.commit,
        ).catch(() => [...changed]);
        memberPaths.set(member.live.run.id, paths);
        this.merge.landings.add(lane, {
          commit: member.commit,
          paths: sources(paths, member.proposal.plan.build ?? []),
          checks: member.proposal.plan.checks,
          cwdRelative: this.store.cwdRelative(member.live),
        });
      }
    else
      this.merge.landings.add(lane, {
        commit: candidate,
        paths: sources(changed, live.proposal?.plan.build ?? []),
        checks: live.proposal?.plan.checks ?? [],
        cwdRelative: this.store.cwdRelative(live),
      });
    this.merge.retainLandings(lane);
    // Propagate the final sync record (e.g. mode:"wip" + backup ref + fused
    // files) and move each follower's task branch now that the landing settled.
    for (const member of followers) {
      if (member.live.delivery && sync.mode === "wip") {
        const ownPaths = memberPaths.get(member.live.run.id) ?? [];
        const ownFused = (sync.fused ?? []).filter((path) =>
          ownPaths.includes(path),
        );
        // What was carried over is this follower's own: a follower whose
        // commit carries none of the fused files fast-forwards plainly,
        // without the leader's fused files or backup.
        member.live.delivery.view.integration.sync = ownFused.length
          ? { ...sync, fused: ownFused }
          : { mode: "fast-forward", worktree: sync.worktree };
        if (ownFused.length && sync.backup && sync.worktree)
          member.live.notes.push(
            `${sync.worktree} had uncommitted changes to ${pathList(ownFused)} when this group landed; they were carried over onto the new commit. Earlier versions are in ${sync.backup.ref} (git stash apply --index ${sync.backup.ref}).`,
          );
        try {
          this.store.save(member.live);
        } catch {
          /* A storage failure has already quarantined the owner. */
        }
      }
      try {
        await member.live.delivery?.advanceTaskBranch(
          member.commit,
          async (args) => {
            const r = await this.runner.run(
              live,
              this.store.cwd,
              { git: args },
              { uninterruptible: true },
            );
            this.runner.success(r);
            return r;
          },
        );
      } catch {
        member.live.notes.push(
          `The task branch ${member.live.delivery?.view.taskBranch ?? ""} could not be moved to ${member.commit}; the commit is on ${target.branch}.`,
        );
      }
    }
    // Every follower's wait ends with what was done for it.
    const records = live.landing.together?.records;
    live.landing.turn?.settle(
      new Map(
        followers.flatMap((member): [string, Taken][] => {
          const acceptance = records?.get(member.live.run.id);
          return acceptance
            ? [
                [
                  member.live.run.id,
                  {
                    commit: member.commit,
                    parent: member.parent,
                    acceptance,
                    size: members.length,
                  },
                ],
              ]
            : [];
        }),
      ),
    );
    if (!sync.worktree) await this.followCheckout(live, before, candidate);
  }

  /** What a move that did not land means for the landing: tried again at
   * once when the branch moved, looked at again later when Git refused. */
  private notLanded(
    worktree: string | null,
    moved: "moved" | { refused: string },
  ): LandingOutcome {
    return moved === "moved"
      ? { kind: "moved" }
      : {
          kind: "wait",
          reason: `Git did not fast-forward ${worktree ?? "the checkout"} (${moved.refused})`,
        };
  }

  /** A worktree that switched to the branch in the instant it was moved by
   * reference alone still holds the previous commit's files. Bring it along
   * as a fast-forward would have; where its own changes prevent that, say so. */
  private async followCheckout(
    live: Live,
    before: string,
    candidate: string,
  ): Promise<void> {
    const delivery = live.delivery;
    if (!delivery) return;
    const { branch } = delivery.view.binding.target;
    const holder = (await observeTarget(this.store.cwd, branch)).holder;
    if (!holder) return;
    const result = await this.runner.run(
      live,
      holder,
      { git: ["read-tree", "-m", "-u", before, candidate] },
      { uninterruptible: true, landing: true },
    );
    if (result.exitCode === 0) {
      if (delivery.view.integration.sync)
        delivery.view.integration.sync.worktree = holder;
      this.store.save(live);
    } else
      live.notes.push(
        `${holder} switched to ${branch} while the branch was being moved, and its own changes kept its files from following: they are still at ${before.slice(0, 12)}. Once those changes are saved elsewhere, run \`git read-tree -m -u ${before} ${candidate}\` there.`,
      );
  }
}
