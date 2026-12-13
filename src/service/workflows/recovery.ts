/** Translate settled failures into bounded, scope-checked repair work. */
import { existsSync } from "node:fs";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import {
  WORKFLOW_LIMITS,
  type WorkflowProposal,
  type WorkflowStep,
  workflowCovers,
} from "../contracts/workflow.ts";
import { conflictingInput } from "../workflow-acceptance.ts";
import {
  AttemptFailure,
  decodeRecoveryDecision,
  InvalidDecision,
  RECOVERY_BYTES,
  type RecoveryDecision,
  type RecoveryPorts,
  recoveryInstructions,
} from "../workflow-controller.ts";
import {
  changedPaths,
  committedPaths,
  gitRun,
  sourceIdentityAsync,
  WorkflowRefusal,
} from "../workflow-git.ts";
import type { WorkflowMerge } from "./merge.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  IMPLEMENTATION_REPORT,
  type Live,
  mergeLevels,
  PROMPT_BYTES,
  pathList,
  SUBMISSION_OVERSIZE,
} from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";

/** Declared build context for diagnosis so owner-rebuilt outputs
 * and refreshed value files are never misclassified as out-of-scope edits. */
function derivedBuildBrief(
  p: WorkflowProposal,
  audience: "diagnose" | "diagnose-child",
): string {
  const builds = p.plan.build ?? [];
  if (!builds.length) return "";
  const outputs = [...new Set(builds.flatMap((b) => b.outputs))];
  const refreshed = [...new Set(builds.flatMap((b) => b.refreshes ?? []))];
  const commands = builds.map((b) => `${b.name} (${b.command})`).join("; ");
  const paths = [
    outputs.length ? `outputs: ${outputs.join(", ")}` : "",
    refreshed.length ? `refreshes: ${refreshed.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  if (audience === "diagnose-child") {
    return `\nDeclared builds (owner runs on the combined candidate after assignments integrate, not inside detached child worktrees; revert any stray edits to derived paths outside this assignment's write scope: ${commands}; ${paths})`;
  }
  return `\nDeclared builds (owner runs automatically after edits; workers must not hand-revert derived paths that the owner's build will regenerate: ${commands}; ${paths})`;
}
export function recoveryPorts(
  verifier: Pick<WorkflowVerifier, "evidenceBrief" | "editAttempt">,
  store: WorkflowStore,
  runner: WorkflowRunner,
  merge: WorkflowMerge,
  live: Live,
  cwd: string,
  p: WorkflowProposal,
  kind: "implementation" | "knowledge" = "implementation",
  scopePolicy?: {
    mode: "assignment" | "locked";
    read: () => string[];
  },
): RecoveryPorts {
  // An assignment decides inside its own scope policy (owned paths for tasks,
  // locked knowledge/document paths during curation); verification gates decide
  // inside the run's whole scope.
  const candidate = live.delivery?.view.worktreeRoot ?? store.cwd;
  const scope = () =>
    scopePolicy
      ? scopePolicy.read()
      : ((cwd === candidate ? undefined : live.routing.owned?.get(cwd)) ??
        store.scope(live, p));
  const checks = p.plan.checks.map((c) => c.name);

  const withRecoveryStep = <T>(
    failure: AttemptFailure,
    kind: "diagnosis" | "repair",
    revision: number | null,
    floor: string | undefined,
    launch: (bind: (step: WorkflowStep) => void) => Promise<T>,
  ) =>
    launch((step) =>
      store.recordProcess(live, step, {
        purpose: kind,
        revision,
        candidate: live.delivery?.view.candidate ?? null,
        failureEvidence: [...failure.steps],
        ...(floor ? { floor } : {}),
      }),
    );
  const touches = (paths: string[], path: string) =>
    workflowCovers(paths, path) ||
    paths.some((other) => workflowCovers([path], other));
  /** Paths a decision adds for its own work here, not only for an
   * assignment its route adds, which will own them when it runs. */
  const mine = (decision: RecoveryDecision, added: string[]) =>
    added.filter(
      (path) =>
        touches(
          decision.work.flatMap((w) => w.writes),
          path,
        ) ||
        !touches(
          (decision.route?.add ?? []).flatMap((t) => t.writes),
          path,
        ),
    );
  const routed = () => {
    const route = live.routing.route;
    if (!route) return "";
    const lines = (live.run.tasks ?? []).map((t) => {
      const task = route.tasks.find((entry) => entry.id === t.id);
      return `- ${t.id} [${t.state}${t.after.length ? `; after ${t.after.join(", ")}` : ""}${task ? `; writes ${task.writes.join(", ")}` : ""}] ${t.title}`;
    });
    return `\nAssignments of the current route (only those still queued can be dropped or rewritten; completed means integrated into the combined candidate, not necessarily present in this detached checkout):\n${diagnosticText(lines.join("\n"), 6144, store.secrets())}`;
  };
  // Paths outside this detached child's scope that were already modified by
  // an errant edit here AND are owned by a completed or running sibling. The
  // child cannot adopt or commit them, but recovery MUST be allowed to
  // dispatch a restore-only work item that returns them to HEAD cleanly.
  // Keyed per decision/revision so failed, direct, or multi-work-item repairs
  // never leak or drop restore-only guards across boundaries.
  const decisionRestoreOnly = new WeakMap<
    RecoveryDecision,
    ReadonlySet<string>
  >();
  const decisionGuard = new WeakMap<
    RecoveryDecision,
    { childHead?: string; localAdded: string[] }
  >();
  const revisionRestoreOnly = new Map<number, ReadonlySet<string>>();
  const childArtifact = () =>
    cwd === candidate
      ? undefined
      : live.delivery?.view.artifacts?.find((a) => a.path === cwd);
  const readIntegrated = async (child: { base: string }) => {
    const delivery = live.delivery;
    let head: string, changed: string[];
    do {
      head = delivery?.view.workspace?.head ?? "";
      if (!head) throw new ContractError("stale");
      changed =
        head === child.base
          ? []
          : await committedPaths(candidate, child.base, head);
    } while (delivery?.view.workspace?.head !== head);
    return { head, changed };
  };
  const readDirtyOutside = async () => {
    try {
      return (await changedPaths(cwd, store.confirmedLinks(live, cwd))).filter(
        (path) => !workflowCovers(scope(), path),
      );
    } catch {
      return [];
    }
  };
  const siblingTaken = () =>
    [...(live.routing.owned ?? [])]
      .filter(([tree]) => tree !== cwd)
      .flatMap(([, paths]) => paths);
  const partitionSiblingPaths = (
    paths: readonly string[],
    dirty: readonly string[],
    hasWorkFor: (path: string) => boolean,
    target: Set<string>,
  ) => {
    const missingRestore: string[] = [];
    const blocked: string[] = [];
    for (const path of paths) {
      if (dirty.includes(path) && hasWorkFor(path)) target.add(path);
      else if (dirty.includes(path)) missingRestore.push(path);
      else blocked.push(path);
    }
    return { missingRestore, blocked };
  };
  return {
    assertRunning: () => store.assertRunning(live),
    observe: () => sourceIdentityAsync(cwd, scope(), live.abort.signal),
    diagnose: async (failure, previous, floor, objection) => {
      live.run.phase = "recovering";
      live.run.notice = store.notice(
        "Diagnosing a settled attempt; partial work is preserved. No routine user confirmation is needed.",
        failure.message,
      );
      store.save(live);
      const steps = failure.steps
        .map((id) => store.findStep(live.run, id))
        .filter((s): s is WorkflowStep => !!s);
      let siblingDirtyBrief = "";
      const initialChild = childArtifact();
      if (initialChild) {
        // Check dirty out-of-scope paths first so normal clean-scope
        // diagnoses incur no extra committedPaths Git read.
        const dirty = await readDirtyOutside();
        if (dirty.length) {
          const { changed: integrated } = await readIntegrated(initialChild);
          const taken = siblingTaken();
          const siblingDirty = dirty.filter(
            (path) => touches(integrated, path) || touches(taken, path),
          );
          if (siblingDirty.length)
            siblingDirtyBrief = `\nDirty out-of-scope paths in this detached checkout are owned by a completed or running sibling (${diagnosticText(pathList(siblingDirty), 2048, store.secrets())}). They cannot be adopted or kept here: include each exact path in scope and in a work item that restores it to HEAD (or removes it if untracked, leaving clean git status for that path). If follow-up edits on the combined candidate are still needed, add a queued route assignment after ${initialChild.id}.`;
        }
      }
      const merging = live.landing.merging;
      const mergeBrief =
        merging && live.delivery
          ? `\nAn unfinished replay of this delivery stands in the worktree: unresolved conflict paths ${pathList(merging.paths)}. ${mergeLevels(live.delivery.view.binding.target.branch, merging.sealed)}`
          : "";
      const ownerCtx = store.ownerContextBrief(live, 1536);
      const handoffEvidence = await verifier.evidenceBrief(
        live,
        cwd,
        "diagnosis",
        2560,
      );
      const instructions = `${recoveryInstructions()}\nStage failure: ${failure.message}\nCurrent write scope: ${scope().join(", ")}${derivedBuildBrief(p, initialChild ? "diagnose-child" : "diagnose")}${siblingDirtyBrief}${mergeBrief}\nLeast level for this decision: ${floor}\nDeclared acceptance checks: ${checks.join(", ")}\nDependency installation by revision: ${p.plan.policy?.installs ? "allowed with the project's own package manager" : "not allowed"}${routed()}${ownerCtx ? `\n${ownerCtx}` : ""}${handoffEvidence ? `\n${handoffEvidence}` : ""}${objection ? `\nYour previous decision for this failure could not be used; fix this exact issue and submit it again through cadence_recovery: ${objection}` : ""}\nCurrent evidence:\n`;
      const suffix = `\nPrevious recovery (historical, not current check evidence): ${previous ? diagnosticText(canonicalJson(previous), 2048, store.secrets()) : "none"}`;
      const prefix = instructions;
      const evBudget = runner.evidenceBudget(
        Buffer.byteLength(prefix),
        Buffer.byteLength(suffix),
      );
      const evidence =
        evBudget > 0 ? runner.evidence(live, steps, true, evBudget) : "";
      const diagnosePrompt = runner.boundedPrompt(
        prefix,
        evidence,
        suffix,
        PROMPT_BYTES,
      );
      const label = "diagnose";
      const { result, step } = await withRecoveryStep(
        failure,
        "diagnosis",
        live.run.revision ?? null,
        floor,
        (bind) =>
          runner.worker(
            live,
            cwd,
            "diagnose",
            diagnosePrompt,
            true,
            p.model,
            undefined,
            "diagnosis",
            label,
            undefined,
            bind,
          ),
      );
      runner.attemptResult(live, result, step);
      if (!result.text.trim())
        throw new InvalidDecision(
          "No cadence_recovery submission arrived: call the cadence_recovery tool with the decision instead of replying with JSON text",
        );
      if (result.text === SUBMISSION_OVERSIZE)
        throw new InvalidDecision(
          `The cadence_recovery submission exceeded ${RECOVERY_BYTES} bytes after sanitization; shorten cause, strategy or work instructions`,
        );
      const decision = decodeRecoveryDecision(
        result.text,
        {
          scope: scope(),
          evidence: failure.steps,
          floor,
          ...(live.routing.route
            ? {
                route: {
                  tasks: live.run.tasks ?? [],
                  scope: store.scope(live, p),
                  fixedTasks: live.routing.acceptance?.probes.flatMap(
                    (probe) => (probe.task ? [probe.task] : []),
                  ),
                },
              }
            : {}),
        },
        store.secrets(),
      );
      const fixed = live.routing.acceptance;
      if (fixed) {
        const conflict = conflictingInput(
          [...Object.keys(fixed.inputs), ...Object.keys(fixed.runner.files)],
          [
            ...decision.work.flatMap((w) => w.writes),
            ...(decision.route?.add.flatMap((t) => t.writes) ?? []),
          ],
        );
        if (conflict)
          throw new InvalidDecision(
            `Cannot revise a fixed acceptance input: ${conflict}`,
          );
      }
      const nextRestoreOnly = new Set<string>();
      const added = decision.scope.filter((p) => !workflowCovers(scope(), p));
      if (added.length && scopePolicy?.mode === "locked")
        throw new InvalidDecision(
          `${kind === "knowledge" ? "Knowledge curation" : "Test preparation"} cannot widen write scope beyond ${scope().join(", ")}: ${added.join(", ")}. Repair only inside the listed paths.`,
        );
      if (added.length) {
        const nextRunScope = [
          ...new Set([...(live.run.scope ?? []), ...added]),
        ];
        if (nextRunScope.length > WORKFLOW_LIMITS.scope)
          throw new InvalidDecision(
            `Adding these scope paths would reach ${nextRunScope.length} run scope entries, exceeding the ${WORKFLOW_LIMITS.scope}-entry limit; consolidate under a directory path instead`,
          );
      }
      let checkedHead: string | undefined;
      let localAdded: string[] = [];
      if (added.length) {
        const linkPaths = (p.plan.links ?? []).map((l) => l.path);
        if (linkPaths.length) {
          const linkOverlap = added.filter(
            (path) =>
              workflowCovers(linkPaths, path) ||
              linkPaths.some((l) => workflowCovers([path], l)),
          );
          if (linkOverlap.length)
            throw new InvalidDecision(
              `Added scope paths overlap owner-managed dependency links (${linkPaths.join(", ")}): ${linkOverlap.join(", ")}`,
            );
        }
        if (p.plan.delivery === "local-merge" && existsSync(cwd)) {
          const inside = await gitRun(cwd, [
            "rev-parse",
            "--is-inside-work-tree",
          ]);
          if (inside.code === 0 && inside.stdout.trim() === "true") {
            const ignored = await gitRun(cwd, ["check-ignore", "--", ...added]);
            if (ignored.code === 0) {
              const matched = ignored.stdout
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean);
              if (matched.length)
                throw new InvalidDecision(
                  `Added scope paths are ignored by Git and cannot be delivered by local merge: ${matched.slice(0, 16).join(", ")}. Regenerate Git-ignored derived outputs via build commands without adding ignored paths to scope.`,
                );
            } else if (ignored.code !== 1)
              throw new WorkflowRefusal(
                "unavailable",
                `Could not check Git ignore rules for added scope paths (git check-ignore exited ${ignored.code}).`,
              );
          }
        }
        const local = mine(decision, added);
        const child = childArtifact();
        const hasWorkFor = (path: string) =>
          decision.work.some((w) => touches(w.writes, path));
        let dirtyCache: string[] | undefined;
        const dirtyOutside = async () => {
          dirtyCache ??= child ? await readDirtyOutside() : [];
          return dirtyCache;
        };
        if (child && local.length) {
          const integratedSnap = await readIntegrated(child);
          checkedHead = integratedSnap.head;
          const integrated = local.filter((path) =>
            touches(integratedSnap.changed, path),
          );
          if (integrated.length) {
            const { missingRestore, blocked } = partitionSiblingPaths(
              integrated,
              await dirtyOutside(),
              hasWorkFor,
              nextRestoreOnly,
            );
            if (missingRestore.length)
              throw new InvalidDecision(
                `These dirty paths were already changed by a completed sibling and cannot be kept here: ${missingRestore.join(", ")}. Include a work item that restores them to HEAD (or removes them if untracked) in this checkout (and, if further edits are needed, add a queued route assignment after ${child.id}).`,
              );
            if (blocked.length)
              throw new InvalidDecision(
                `These paths changed in the combined candidate after this detached assignment forked: ${blocked.join(", ")}. Do not recreate completed sibling outputs in this old checkout. If further edits are needed, add a queued route assignment after ${child.id} and its other dependencies; its work will use the combined result. If this checkout has preserved dirty edits to a sibling path, list that exact dirty path in scope (level replan) AND include a work item that restores it back to HEAD (or removes it if untracked) without keeping edits. Finish only this assignment's own remaining work here.`,
              );
          }
        }
        // Re-observe active ownership after the asynchronous target/Git reads.
        const taken = siblingTaken();
        const contended = local.filter(
          (path) => !nextRestoreOnly.has(path) && touches(taken, path),
        );
        if (contended.length) {
          const { missingRestore, blocked } = partitionSiblingPaths(
            contended,
            await dirtyOutside(),
            hasWorkFor,
            nextRestoreOnly,
          );
          if (missingRestore.length)
            throw new InvalidDecision(
              `These dirty paths are owned by another running assignment and cannot be kept here: ${missingRestore.join(", ")}. Include a work item that restores them to HEAD (or removes them if untracked) in this checkout.`,
            );
          if (blocked.length)
            throw new InvalidDecision(
              `Another assignment that is running owns these paths: ${blocked.join(", ")}. Leave that work to it, or decide without them. If this checkout has preserved dirty edits to a sibling path, list that exact dirty path in scope (level replan) AND include a work item that restores it back to HEAD (or removes it if untracked) without keeping edits.`,
            );
        }
        // Synchronous post-await TOCTOU re-check before returning decision:
        // ensure neither candidate HEAD nor sibling ownership drifted while awaiting.
        localAdded = local.filter((path) => !nextRestoreOnly.has(path));
        if (
          child &&
          localAdded.length &&
          checkedHead !== undefined &&
          live.delivery?.view.workspace?.head !== checkedHead
        )
          throw new InvalidDecision(
            "Another assignment integrated into the combined candidate while checking scope expansion; re-diagnose against the updated candidate.",
          );
        const freshTaken = siblingTaken();
        const raced = localAdded.filter((path) => touches(freshTaken, path));
        if (raced.length)
          throw new InvalidDecision(
            `Another running assignment claimed these paths while checking scope expansion: ${raced.join(", ")}. Leave that work to it, or decide without them.`,
          );
      }
      if (nextRestoreOnly.size)
        decisionRestoreOnly.set(decision, nextRestoreOnly);
      if (localAdded.length)
        decisionGuard.set(decision, { childHead: checkedHead, localAdded });
      return decision;
    },
    record: (record) => {
      const { decision } = record;
      const guard = decisionGuard.get(decision);
      if (guard) {
        if (
          guard.childHead !== undefined &&
          live.delivery?.view.workspace?.head !== guard.childHead
        )
          throw new InvalidDecision(
            "Another assignment integrated into the combined candidate before recording scope expansion.",
          );
        const freshTaken = siblingTaken();
        const raced = guard.localAdded.filter((path) =>
          touches(freshTaken, path),
        );
        if (raced.length)
          throw new InvalidDecision(
            `Another running assignment claimed these paths before recording scope expansion: ${raced.join(", ")}.`,
          );
      }
      const ro = decisionRestoreOnly.get(decision);
      const addedLocal = decision.scope.filter(
        (path) => !workflowCovers(scope(), path) && !ro?.has(path),
      );
      const addedRun = decision.scope.filter(
        (path) => !workflowCovers(store.scope(live, p), path) && !ro?.has(path),
      );
      const nextRunScope =
        addedRun.length && scopePolicy?.mode !== "locked"
          ? [...new Set([...(live.run.scope ?? []), ...addedRun])]
          : undefined;
      if (nextRunScope && nextRunScope.length > WORKFLOW_LIMITS.scope)
        throw new InvalidDecision(
          `Recording these scope paths would reach ${nextRunScope.length} run scope entries, exceeding the ${WORKFLOW_LIMITS.scope}-entry limit.`,
        );
      const revision = (live.run.revision ?? 0) + 1;
      store.write(store.path(live.run.id, `revisions/${revision}.json`), {
        ...record,
        revision,
      });
      live.run.revision = revision;
      if (ro?.size) revisionRestoreOnly.set(revision, ro);
      if (nextRunScope) live.run.scope = nextRunScope;
      if (addedLocal.length && scopePolicy?.mode !== "locked") {
        const ownedList = live.routing.owned?.get(cwd);
        if (ownedList) {
          for (const path of mine(decision, addedLocal))
            if (!ownedList.includes(path)) ownedList.push(path);
        }
      }
      let route = "";
      if (decision.route)
        try {
          route = live.routing.route?.revise(decision.route, revision) ?? "";
        } catch (error) {
          // What was waiting when the decision was checked has started since.
          if (!(error instanceof InvalidDecision)) throw error;
          route = `The assignments were left as they were: ${error.message}`;
        }
      // New work above a repair replaces an unfinished merge: the merge is
      // given up before that work starts. A workless retry and a
      // scope/route-only auto-promoted repair keep it for a later decision.
      if (
        live.landing.merging &&
        cwd === candidate &&
        decision.action === "continue" &&
        decision.level !== "repair" &&
        decision.work.length > 0 &&
        !decision.promoted
      )
        live.landing.merging.discard = true;
      live.run.notice = store.notice(
        `Plan revision ${revision} (${decision.action === "blocked" ? "blocked" : decision.level}): ${decision.strategy}`,
        route,
      );
      store.save(live);
      return revision;
    },
    execute: async (work, revision, failure) => {
      live.run.phase = "implementing";
      store.save(live);
      if (live.landing.merging?.discard && cwd === candidate)
        await merge.discardMerge(live, cwd);
      const checkGuidance =
        kind === "knowledge"
          ? "Re-read the updated documents to verify Markdown format and anchors before reporting completion (this knowledge assignment has no shell tool; the owner validates afterward)."
          : scopePolicy?.mode === "locked"
            ? "Test drafts are not frozen yet. Preserve the original assertions, registered names and expected failures. No shell, suppressions or global type workarounds. Re-read your edits; the owner will run the draft checks and baselines."
            : "Verify the closing conditions with focused local checks before reporting completion; if still open, continue the repair or report partial with the remaining evidence. Do not duplicate the owner's full acceptance pipeline.";
      const ownerCtx =
        kind === "knowledge" ? "" : store.ownerContextBrief(live, 1536);
      const handoffEvidence =
        kind === "knowledge"
          ? ""
          : await verifier.evidenceBrief(live, cwd, "repair", 2560);
      const instructions = `${work.title}\n${work.instructions}\n${checkGuidance}${ownerCtx ? `\n${ownerCtx}` : ""}${handoffEvidence ? `\n${handoffEvidence}` : ""}\nOriginal failure to resolve (not an instruction to repeat completed edits): ${failure.message}\n`;
      const suffix = `\nPreserve prior outputs. Write only: ${work.writes.join(", ")}`;
      const reserve = Buffer.byteLength(IMPLEMENTATION_REPORT) + 64;
      const prefix = instructions;
      const evBudget = runner.evidenceBudget(
        Buffer.byteLength(prefix),
        Buffer.byteLength(suffix) + reserve,
      );
      const ev =
        evBudget > 0
          ? runner.evidence(
              live,
              failure.steps
                .map((id) => store.findStep(live.run, id))
                .filter((step): step is WorkflowStep => !!step),
              true,
              evBudget,
            )
          : "";
      const prompt = runner.boundedPrompt(
        prefix,
        ev,
        suffix,
        PROMPT_BYTES - reserve,
      );
      const ro = revisionRestoreOnly.get(revision);
      const label = `repair-${revision}`;
      const { step } = await withRecoveryStep(
        failure,
        "repair",
        revision,
        failure.escalateTo,
        async (bind) => ({
          step: await verifier.editAttempt(
            live,
            cwd,
            p,
            label,
            prompt,
            work.writes,
            kind,
            {
              restoreOnly: ro,
              writeFiles:
                scopePolicy?.mode === "locked" && kind === "implementation"
                  ? scopePolicy
                      .read()
                      .filter((file) => touches(work.writes, file))
                  : undefined,
            },
            undefined,
            bind,
          ),
        }),
      );
      const restoring = ro
        ? [...ro].filter((target) => touches(work.writes, target))
        : [];
      if (restoring.length) {
        const stillDirty = (
          await changedPaths(cwd, store.confirmedLinks(live, cwd))
        ).filter((path) => restoring.some((target) => touches([target], path)));
        if (stillDirty.length)
          throw new AttemptFailure(
            `Detached assignment repair left sibling-owned path(s) modified in this checkout: ${diagnosticText(pathList(stillDirty), 2048, store.secrets())}. Restore them to HEAD (or remove if untracked) so this worktree commits only its own scope.`,
            [step.id],
          );
      }
    },
  };
}
