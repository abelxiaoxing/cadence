/** Uncommitted checkout carry-over, private WIP stash backup snapshots, and isolated child-worktree text reconciliation. */
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "../../task-types.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import { isEpicLedgerV2 } from "../contracts/epic.ts";
import { clipUnits, type WorkflowProposal } from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { conflictMarkers } from "../workflow-derived.ts";
import {
  gitRun,
  gitText,
  removeRegisteredWorktree,
  safeWorkflowFile,
} from "../workflow-git.ts";
import {
  type Carried,
  carriedNotice,
  fingerprint,
  type HiddenFlag,
  parseMergeTree,
  planFusion,
  wipBackupRef,
} from "../workflow-landing.ts";
import { guardAssetCleanup } from "./asset-evidence.ts";
import { waveLandingWitness } from "./epic-store.ts";
import type { WorkflowMerge } from "./merge.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  CONFLICT_BYTES,
  type LandingOutcome,
  type LandingSync,
  type Live,
  literal,
  type MoveResult,
  objectId,
  pathList,
  type Reconciled,
  type Reconciliation,
  settledExit,
  type TreeEntry,
  treeEntry,
  Unlandable,
  WorkflowFailure,
} from "./types.ts";

interface CarryOverLandingCallbacks {
  advanceOwn(
    live: Live,
    candidate: string,
    git: (args: string[]) => Promise<unknown>,
  ): Promise<void>;
  move(
    live: Live,
    candidate: string,
    before: string,
    landing: { kind: "ref" } | { kind: "fast-forward"; worktree: string },
    changed: readonly string[],
    options?: { record?: Record<string, unknown>; settle?: boolean },
  ): Promise<MoveResult>;
  settleLanding(
    live: Live,
    before: string,
    candidate: string,
    changed: readonly string[],
    sync: LandingSync,
  ): Promise<void>;
  notLanded(
    worktree: string | null,
    moved: "moved" | { refused: string },
  ): LandingOutcome;
}

export class WorkflowCarryOver {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
    private readonly merge: WorkflowMerge,
  ) {}

  /** Lands the candidate in a worktree that has uncommitted changes to files
   * the landing changes. Those files are saved first, under a private
   * reference Git's own `stash apply` restores; then each is carried over
   * onto the new commit by what `planFusion` says can be done with it. Only
   * the files concerned are ever written; everything else in the worktree is
   * left exactly as it is. Called under the worktree's permit and the
   * repository lease, so nothing here waits on a worker: text both changed
   * is returned as a request, and comes back in `reconciled`. */
  async carryOver(
    live: Live,
    p: WorkflowProposal,
    candidate: string,
    landing: { worktree: string; paths: string[] },
    changed: readonly string[],
    hidden: readonly { path: string; flag: HiddenFlag }[],
    callbacks: CarryOverLandingCallbacks,
    reconciled?: Reconciled,
  ): Promise<LandingOutcome> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const target = delivery.view.binding.target;
    const before = delivery.candidateBase();
    const { worktree, paths: overlap } = landing;
    // A file where the other side has a directory is not a change to a file.
    const structural = overlap.filter((path) => !changed.includes(path));
    if (structural.length)
      throw new Unlandable(
        `${worktree} has uncommitted files where this delivery has a directory of the same name, or the other way round: ${pathList(structural)}`,
      );
    const step = this.runner.step(live, "carry-uncommitted", "git");
    const lines: string[] = [];
    let last: RunResult | undefined;
    const git = async (
      cwd: string,
      args: string[],
      options: {
        index?: string;
        answer?: boolean;
        uninterruptible?: boolean;
      } = {},
    ) => {
      const result = await this.runner.run(
        live,
        cwd,
        { git: args },
        {
          uninterruptible: options.uninterruptible ?? false,
          landing: true,
          index: options.index,
        },
      );
      last = result;
      lines.push(
        `git ${args[0]}: ${result.outcome}${result.exitCode === null ? "" : ` (exit ${result.exitCode})`}`,
      );
      if (result.exitCode !== 0 && result.output) lines.push(result.output);
      if (!options.answer || !settledExit(result))
        this.runner.success(result, step);
      return result;
    };
    const index = join(delivery.home, `index-${randomUUID()}`);
    const flagged = hidden.filter((entry) => overlap.includes(entry.path));
    const flags = async (set: boolean) => {
      for (const flag of ["assume-unchanged", "skip-worktree"] as const) {
        const paths = flagged
          .filter((entry) => entry.flag === flag)
          .map((entry) => entry.path);
        if (paths.length)
          await git(
            worktree,
            ["update-index", `--${set ? "" : "no-"}${flag}`, "--", ...paths],
            { answer: true, uninterruptible: true },
          );
      }
    };
    let failed = false;
    try {
      // For the duration the hidden bytes are ordinary changes Git can see;
      // the flags are put back whatever happens.
      await flags(false);
      const snapshot = await this.snapshotUncommitted(live, git, {
        worktree,
        before,
        index,
        overlap,
      });
      const merge = async (tree: string) => {
        const merged = await gitRun(worktree, [
          "merge-tree",
          "--write-tree",
          "-z",
          "-X",
          "no-renames",
          "--merge-base",
          before,
          candidate,
          tree,
        ]);
        // Exit 1 says that something could not be merged, which is an answer.
        if (merged.code !== 0 && merged.code !== 1)
          throw new ContractError("unavailable");
        return parseMergeTree(merged.stdout);
      };
      const inWorktree = await merge(snapshot.merge),
        inIndex = await merge(snapshot.indexTree);
      const plan = planFusion(
        overlap,
        inWorktree.conflicts,
        p.plan.build ?? [],
      );
      // Binary files and files larger than CONFLICT_BYTES (8 MiB) cannot be
      // text-reconciled with conflict markers; classify them as `kept` so the
      // user's uncommitted version is preserved rather than overwritten.
      const blobNotTextReconcilable = async (oid: string): Promise<boolean> => {
        const sizeRes = await gitRun(worktree, ["cat-file", "-s", oid]);
        if (sizeRes.code !== 0) return true;
        const size = Number(sizeRes.stdout.trim());
        if (!Number.isFinite(size) || size > CONFLICT_BYTES) return true;
        const blobRes = await gitRun(worktree, ["cat-file", "blob", oid]);
        if (blobRes.code !== 0) return true;
        return blobRes.stdout.includes("\0");
      };
      const worktreeConflicts = new Map(
        inWorktree.conflicts.map((entry) => [entry.path, entry]),
      );
      if (plan.reconcile.length) {
        /** `.gitattributes` may declare a path binary or explicitly
         * unmergeable (`-merge`): marked text is not something a worker can
         * settle there, so the user's version stands. */
        const attrRefused = async (path: string): Promise<boolean> => {
          const attrs = await gitRun(worktree, [
            "check-attr",
            "binary",
            "merge",
            "--",
            path,
          ]);
          if (attrs.code !== 0) return true;
          return attrs.stdout
            .split("\n")
            .some(
              (line) =>
                line.endsWith(": binary: set") ||
                line.endsWith(": merge: unset"),
            );
        };
        /** The merged tree's marked text for a path; empty when it holds none. */
        const mergedText = async (path: string) =>
          (await gitRun(worktree, ["show", `${inWorktree.tree}:${path}`]))
            .stdout;
        const textReconcile: string[] = [];
        for (const path of plan.reconcile) {
          const entry = worktreeConflicts.get(path);
          // An add/add conflict has no base, but both regular text blobs and
          // Git's actual markers are enough to reconcile in the isolated copy.
          if (
            !entry?.ours ||
            !entry.theirs ||
            (await blobNotTextReconcilable(entry.ours.oid)) ||
            (await blobNotTextReconcilable(entry.theirs.oid)) ||
            (await attrRefused(path)) ||
            !conflictMarkers(await mergedText(path)).length
          ) {
            plan.kept.push(path);
          } else {
            textReconcile.push(path);
          }
        }
        plan.reconcile = textReconcile;
        plan.kept.sort();
      }
      // Handle paths where the staged index conflicted with the candidate while
      // the worktree merge did not conflict (e.g., staged edits with a clean
      // worktree or distinct unstaged edits). Never silently drop staged edits.
      const keptFromIndex = new Set<string>();
      /** A staged deletion whose on-disk bytes stand and whose deletion is
       * re-applied to the index once the fast-forward has run. */
      const stagedDeletedKept = new Set<string>();
      const stagedOnlyLost: string[] = [];
      for (const entry of inIndex.conflicts) {
        if (worktreeConflicts.has(entry.path)) continue;
        const [wtEntry, baseEntry, idxEntry] = await Promise.all([
          treeEntry(worktree, snapshot.worktreeTree, entry.path),
          treeEntry(worktree, before, entry.path),
          treeEntry(worktree, snapshot.indexTree, entry.path),
        ]);
        const wtUnchangedFromBase =
          wtEntry?.mode === baseEntry?.mode && wtEntry?.oid === baseEntry?.oid;
        const idxChangedFromBase =
          idxEntry?.mode !== baseEntry?.mode ||
          idxEntry?.oid !== baseEntry?.oid;
        if (wtUnchangedFromBase && idxChangedFromBase) {
          plan.merged = plan.merged.filter((item) => item !== entry.path);
          if (!plan.kept.includes(entry.path)) {
            plan.kept.push(entry.path);
            plan.kept.sort();
          }
          // A staged modification keeps the index bytes; a staged deletion
          // keeps the on-disk bytes the worktree merge holds, with the
          // deletion itself restored to the index after the move.
          if (idxEntry === null) stagedDeletedKept.add(entry.path);
          else keptFromIndex.add(entry.path);
        } else if (
          wtEntry?.mode !== idxEntry?.mode ||
          wtEntry?.oid !== idxEntry?.oid
        ) {
          stagedOnlyLost.push(entry.path);
        }
      }
      if (plan.submodules.length)
        throw new Unlandable(
          `${worktree} and this delivery both moved a submodule pointer: ${pathList(plan.submodules)}`,
        );
      const key = hash(
        canonicalJson([
          before,
          candidate,
          snapshot.worktreeTree,
          snapshot.indexTree,
          snapshot.merge,
        ]),
      );
      if (plan.reconcile.length && reconciled?.key !== key)
        return {
          kind: "reconcile",
          request: {
            key,
            worktree,
            wip: snapshot.wip,
            candidate,
            paths: plan.reconcile,
          },
        };
      // What each file becomes: the merge, with every path Git could not
      // merge set to what was decided for it.
      await git(worktree, ["read-tree", inWorktree.tree], { index });
      const place = async (path: string, entry: TreeEntry | null) =>
        git(
          worktree,
          entry
            ? [
                "update-index",
                "--add",
                "--cacheinfo",
                `${entry.mode},${entry.oid},${path}`,
              ]
            : ["update-index", "--force-remove", "--", path],
          { index },
        );
      for (const path of plan.landed)
        await place(path, await treeEntry(worktree, candidate, path));
      for (const path of plan.kept)
        await place(
          path,
          await treeEntry(
            worktree,
            keptFromIndex.has(path) ? snapshot.indexTree : snapshot.merge,
            path,
          ),
        );
      for (const path of plan.reconcile) {
        const file = reconciled?.files.get(path);
        const mode = (await treeEntry(worktree, candidate, path))?.mode;
        if (!file || !mode) throw new ContractError("stale");
        await place(path, { mode, oid: file.oid });
      }
      const fused = objectId(await git(worktree, ["write-tree"], { index }));
      // Written since the snapshot: whoever is editing is not interrupted.
      if (fingerprint(worktree, overlap) !== snapshot.still)
        return {
          kind: "wait",
          reason: `files with uncommitted changes in ${worktree} are still being edited`,
        };
      // Point of no return: from here on nothing cancels mid-carry-over so
      // the checkout never loses the user's uncommitted files or flags.
      this.store.assertRunning(live);
      const ref = snapshot.backupRef;
      const members = live.landing.together?.members;
      const witness = waveLandingWitness(
        live,
        members?.[0]?.commit ?? candidate,
        candidate,
      );
      await callbacks.advanceOwn(live, candidate, (args) =>
        git(this.store.cwd, args, { uninterruptible: true }),
      );
      this.store.persist(this.store.path(live.run.id, "landing.json"), {
        branch: target.branch,
        before,
        after: candidate,
        worktree,
        backup: { ref, oid: snapshot.backup },
        ...witness,
        wipPending: true,
        status: "intent",
      });
      delivery.view.integration = {
        status: "applying",
        before,
        after: null,
        reason: "",
      };
      this.store.save(live);
      // The files concerned go back to the branch's head, so that Git's own
      // fast-forward runs over them; if it does not, they come back as they were.
      const undo = async () => {
        const restored = await git(
          worktree,
          ["stash", "apply", "--index", snapshot.backup],
          { answer: true, uninterruptible: true },
        );
        if (restored.exitCode !== 0)
          live.notes.push(
            `${worktree}: the uncommitted changes to ${pathList(overlap)} were set aside for a landing that did not happen and could not be put back automatically. They are in ${ref}: git stash apply --index ${ref}`,
          );
      };
      let moved: MoveResult;
      let settled = false;
      const wipSync: LandingSync = {
        mode: "wip",
        worktree,
        backup: { ref, oid: snapshot.backup },
        fused: [...overlap].sort(),
      };
      try {
        const restoreTracked: string[] = [];
        const removeAdded: string[] = [];
        for (const path of snapshot.tracked)
          ((await treeEntry(worktree, before, path))
            ? restoreTracked
            : removeAdded
          ).push(path);
        // A staged deletion matches no `git restore` pathspec when the file is
        // ignored, and one unmatched path would fail the whole command; those
        // files are restored with plumbing instead, so Git's fast-forward runs
        // over clean files.
        const stagedDeleted = new Set(snapshot.stagedDeletedOnDisk);
        const toRestore = restoreTracked.filter(
          (path) => !stagedDeleted.has(path),
        );
        if (toRestore.length)
          await git(
            worktree,
            [
              "restore",
              "--source=HEAD",
              "--staged",
              "--worktree",
              "--",
              ...toRestore.map(literal),
            ],
            { uninterruptible: true },
          );
        for (const path of snapshot.stagedDeletedOnDisk) {
          const entry = await treeEntry(worktree, before, path);
          if (!entry) continue;
          await git(
            worktree,
            [
              "update-index",
              "--add",
              "--cacheinfo",
              `${entry.mode},${entry.oid},${path}`,
            ],
            { uninterruptible: true },
          );
          await git(worktree, ["checkout-index", "--force", "--", path], {
            uninterruptible: true,
          });
        }
        if (removeAdded.length)
          await git(
            worktree,
            ["update-index", "--force-remove", "--", ...removeAdded],
            { uninterruptible: true },
          );
        for (const path of [...removeAdded, ...snapshot.untracked])
          rmSync(join(worktree, path), { force: true });
        // Until the files are written back the record says where they are,
        // and followers wait to settle until the final WIP sync is written.
        moved = await callbacks.move(
          live,
          candidate,
          before,
          { kind: "fast-forward", worktree },
          changed,
          {
            record: {
              backup: { ref, oid: snapshot.backup },
              status: "carrying",
            },
            settle: false,
          },
        );
        if (moved !== "landed") {
          await undo();
          return callbacks.notLanded(worktree, moved);
        }
        const present: string[] = [],
          absent: string[] = [];
        for (const path of overlap)
          ((await treeEntry(worktree, fused, path)) ? present : absent).push(
            path,
          );
        if (present.length)
          await git(worktree, ["checkout-index", "--force", "--", ...present], {
            index,
            uninterruptible: true,
          });
        for (const path of absent)
          rmSync(join(worktree, path), { force: true });
        // Staged stays staged where both the staged and the unstaged state
        // merged; where either did not, the file is one uncommitted change.
        // Update the real index via plumbing so both-deleted or newly-added
        // paths never trip porcelain pathspec matching.
        const collapsed = new Set([
          ...inIndex.conflicts.map((entry) => entry.path),
          ...plan.landed,
          ...plan.kept,
          ...plan.reconcile,
        ]);
        for (const path of snapshot.tracked) {
          if (collapsed.has(path)) continue;
          const targetEntry = await treeEntry(worktree, inIndex.tree, path);
          const landedEntry = await treeEntry(worktree, candidate, path);
          if (
            targetEntry?.mode === landedEntry?.mode &&
            targetEntry?.oid === landedEntry?.oid
          )
            continue;
          await git(
            worktree,
            targetEntry
              ? [
                  "update-index",
                  "--add",
                  "--cacheinfo",
                  `${targetEntry.mode},${targetEntry.oid},${path}`,
                ]
              : ["update-index", "--force-remove", "--", path],
            { uninterruptible: true },
          );
        }
        // A staged deletion kept above was restored over HEAD so Git's own
        // fast-forward could run over the path; now that it ran, the
        // deletion stands again.
        for (const path of stagedDeletedKept)
          await git(worktree, ["update-index", "--force-remove", "--", path], {
            uninterruptible: true,
          });
        const settledFile = (path: string) =>
          reconciled?.files.get(path)?.settled;
        const carried: Record<Carried, string[]> = {
          merged: plan.merged,
          landed: plan.landed,
          kept: plan.kept,
          fused: plan.reconcile.filter((path) => settledFile(path)),
          marked: plan.reconcile.filter((path) => !settledFile(path)),
        };
        delivery.view.integration.sync = wipSync;
        const confirmed = {
          branch: target.branch,
          worktree,
          backup: { ref, oid: snapshot.backup },
          wipPending: false,
          status: "confirmed",
        };
        this.store.persist(this.store.path(live.run.id, "landing.json"), {
          ...confirmed,
          before,
          after: candidate,
          ...witness,
        });
        for (const member of members?.slice(1) ?? []) {
          this.store.persist(
            this.store.path(member.live.run.id, "landing.json"),
            {
              ...confirmed,
              before: member.parent,
              after: member.commit,
              ...waveLandingWitness(member.live, member.commit, candidate),
            },
          );
        }
        live.notes.push(carriedNotice(worktree, carried, ref));
        if (stagedOnlyLost.length)
          live.notes.push(
            `${worktree}: separate staged index changes to ${pathList(stagedOnlyLost)} conflicted with the delivery while worktree edits merged cleanly; the merged worktree version is in place and the original staged index content is preserved in ${ref} (git show ${ref}^2:<file>).`,
          );
        this.store.save(live);
        await callbacks.settleLanding(
          live,
          before,
          candidate,
          changed,
          wipSync,
        );
        settled = true;
        return { kind: "landed" };
      } catch (error) {
        if (delivery.view.integration.status !== "applied") {
          await undo();
          // Pre-move failure never moved the branch: restore integration status
          // from "applying" back to "pending" so deliverOnBranch is not blocked.
          if (delivery.view.integration.status === "applying") {
            delivery.view.integration.status = "pending";
            this.store.save(live);
          }
        } else if (!settled) {
          delivery.view.integration.sync = wipSync;
          live.notes.push(
            `${worktree}: the branch moved to ${candidate.slice(0, 12)}, but writing back uncommitted changes to ${pathList(overlap)} did not finish. As they were before: ${ref} (git stash apply --index ${ref}).`,
          );
          this.store.save(live);
          await callbacks
            .settleLanding(live, before, candidate, changed, wipSync)
            .catch(() => {});
        }
        throw error;
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        await flags(true);
      } finally {
        rmSync(index, { force: true });
        rmSync(`${index}.lock`, { force: true });
        if (last && step.status === "running")
          this.runner.finishStep(
            live,
            step,
            failed
              ? {
                  ...last,
                  outcome:
                    last.outcome === "completed" ? "failed" : last.outcome,
                }
              : last.outcome === "failed"
                ? { ...last, outcome: "completed" }
                : last,
            lines.join("\n"),
          );
        this.runner.closeStep(live, step);
      }
    }
  }

  /** The uncommitted state of the files a landing is about to write, saved
   * before anything is touched. The backup is a commit in stash format that
   * holds exactly those files (their staged state, their worktree state and,
   * as its third parent, the untracked ones), under a private reference: the
   * user's own stash list is not involved. Trees are composed in a private
   * index; the worktree and its index are only read. */
  async snapshotUncommitted(
    live: Live,
    git: (
      cwd: string,
      args: string[],
      options?: { index?: string; answer?: boolean },
    ) => Promise<RunResult>,
    at: { worktree: string; before: string; index: string; overlap: string[] },
  ): Promise<{
    backup: string;
    backupRef: string;
    worktreeTree: string;
    indexTree: string;
    /** The worktree state with the untracked files in it: what is merged. */
    merge: string;
    /** That state as a commit on the branch's head. */
    wip: string;
    tracked: string[];
    untracked: string[];
    /** Tracked, index-deleted files that stay on disk. */
    stagedDeletedOnDisk: string[];
    still: string;
  }> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const { worktree, before, index, overlap } = at;
    const still = fingerprint(worktree, overlap);
    const others = (
      await gitText(worktree, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ...overlap.map(literal),
      ])
    )
      .split("\0")
      .filter(Boolean);
    // A file removed from the index with `git rm --cached` stays on disk and
    // exists in `before` (HEAD) though not in the index. `--exclude-standard`
    // hides it from `others` when it is ignored, so the index and the disk are
    // the facts. Keep such files in `tracked` so their staged deletion AND
    // on-disk bytes are both preserved.
    const inIndex = new Set(
      (
        await gitText(worktree, [
          "ls-files",
          "-z",
          "--",
          ...overlap.map(literal),
        ])
      )
        .split("\0")
        .filter(Boolean),
    );
    const stagedDeletedOnDisk: string[] = [];
    for (const path of overlap)
      if (
        !inIndex.has(path) &&
        (await treeEntry(worktree, before, path)) &&
        existsSync(join(worktree, path))
      )
        stagedDeletedOnDisk.push(path);
    const untracked = others.filter(
      (path) => !stagedDeletedOnDisk.includes(path),
    );
    const tracked = overlap.filter((path) => !untracked.includes(path));
    // Nothing when no tracked file has changed.
    const created = (await git(worktree, ["stash", "create"])).output;
    const stash = created.trim()
      ? objectId({ output: created } as RunResult)
      : "";
    const tree = async (
      base: string | null,
      source: string | null,
      add: readonly string[],
      remove: readonly string[] = [],
    ) => {
      rmSync(index, { force: true });
      if (base) await git(worktree, ["read-tree", base], { index });
      if (source && tracked.length)
        for (const path of tracked) {
          const entry = await treeEntry(worktree, source, path);
          const inBase = base ? await treeEntry(worktree, base, path) : null;
          if (entry?.mode === inBase?.mode && entry?.oid === inBase?.oid)
            continue;
          await git(
            worktree,
            entry
              ? [
                  "update-index",
                  "--add",
                  "--cacheinfo",
                  `${entry.mode},${entry.oid},${path}`,
                ]
              : ["update-index", "--force-remove", "--", path],
            { index },
          );
        }
      if (remove.length)
        await git(
          worktree,
          ["update-index", "--force-remove", "--", ...remove],
          {
            index,
          },
        );
      if (add.length)
        await git(worktree, ["add", "--force", "--", ...add.map(literal)], {
          index,
        });
      return objectId(await git(worktree, ["write-tree"], { index }));
    };
    const worktreeTree = await tree(
      before,
      stash ? `${stash}^{tree}` : null,
      stagedDeletedOnDisk,
    );
    const indexTree = await tree(
      before,
      stash ? `${stash}^2^{tree}` : null,
      [],
      stagedDeletedOnDisk,
    );
    const untrackedTree = untracked.length
      ? await tree(null, null, untracked)
      : null;
    const merge = untracked.length
      ? await tree(worktreeTree, null, untracked)
      : worktreeTree;
    const branch = delivery.view.binding.target.branch.replace(
      /^refs\/heads\//u,
      "",
    );
    const label = `uncommitted changes in ${worktree} before Cadence landed "${clipUnits(live.run.goal, 80)}"`;
    const commit = async (tree: string, parents: string[], message: string) =>
      objectId(
        await git(worktree, [
          "commit-tree",
          tree,
          ...parents.flatMap((parent) => ["-p", parent]),
          "-m",
          message,
        ]),
      );
    const indexCommit = await commit(
      indexTree,
      [before],
      `index on ${branch}: ${label}`,
    );
    const backup = await commit(
      worktreeTree,
      [
        before,
        indexCommit,
        ...(untrackedTree
          ? [
              await commit(
                untrackedTree,
                [],
                `untracked files on ${branch}: ${label}`,
              ),
            ]
          : []),
      ],
      `On ${branch}: ${label}`,
    );
    const wip = await commit(merge, [before], "your uncommitted changes");
    // Recorded before the reference is written, and again once it is read back.
    // v2 Epics generate a unique backupId per carry-over so multiple waves on
    // the same runId never overwrite earlier backups or suffer Git ref-dir clashes.
    const backupId =
      live.epic && isEpicLedgerV2(live.epic) ? randomUUID() : undefined;
    const ref = wipBackupRef(live.run.id, backupId);
    const current = (
      await gitRun(this.store.cwd, ["rev-parse", "--verify", "--quiet", ref])
    ).stdout.trim();
    if (current !== backup) {
      const record = (status: "intent" | "confirmed") =>
        this.store.persist(this.store.backupRecord(live.run.id, backupId), {
          ref,
          oid: backup,
          repository: this.store.cwd,
          worktree,
          at: Date.now(),
          status,
        });
      record("intent");
      await git(this.store.cwd, [
        "update-ref",
        ref,
        backup,
        current || "0".repeat(backup.length),
      ]);
      if (
        (
          await gitText(this.store.cwd, ["rev-parse", "--verify", ref])
        ).trim() !== backup
      )
        throw new ContractError("stale");
      record("confirmed");
    }
    return {
      backup,
      backupRef: ref,
      worktreeTree,
      indexTree,
      merge,
      wip,
      tracked,
      untracked,
      stagedDeletedOnDisk,
      still,
    };
  }

  /** Reconciles text that the commit about to land and the user's
   * uncommitted changes both changed, in a worktree of this run's own: the
   * candidate, with those changes replayed onto it. One worker is asked,
   * once; a file it leaves a marked line in goes back to the user as Git
   * wrote it, with both versions. Nothing in the user's worktree is read or
   * written here. */
  async reconcileUncommitted(
    live: Live,
    p: WorkflowProposal,
    request: Reconciliation,
  ): Promise<Reconciled> {
    const delivery = live.delivery;
    if (!delivery) throw new ContractError("stale");
    const id = `uncommitted-${randomUUID().slice(0, 8)}`;
    const child = delivery.childPath(id);
    live.run.notice = this.store.notice(
      `Reconciling uncommitted changes in ${request.worktree} with the delivery before it lands: ${pathList(request.paths)}.`,
    );
    this.store.save(live);
    await this.runner.gitStep(live, this.store.cwd, `worktree-${id}`, (git) =>
      delivery.createChild(id, git),
    );
    const files = new Map<string, { oid: string; settled: boolean }>();
    try {
      const marked = new Map<string, { lines: string[]; oid: string }>();
      await this.runner.gitStep(
        live,
        child,
        "replay-uncommitted",
        async (git, attempt) => {
          // Exit 1 with unmerged paths is the expected answer.
          const picked = await attempt([
            "cherry-pick",
            "--no-commit",
            "-X",
            "no-renames",
            request.wip,
          ]);
          if (picked.exitCode !== 0 && picked.exitCode !== 1)
            this.runner.success(picked);
          for (const path of request.paths)
            marked.set(path, {
              lines: conflictMarkers(this.merge.conflictText(child, path)),
              oid: objectId(await git(["hash-object", "-w", "--", path])),
            });
        },
      );
      try {
        const prompt = `Reconcile uncommitted changes with a delivered change
${request.worktree} has uncommitted changes of the user's to these files, which this delivery also changed and has just verified: ${request.paths.join(", ")}.
In this checkout Git put the user's changes on top of the delivered commit and, where it could not merge them, wrote both versions between markers: after "<<<<<<<" the delivered text, after "|||||||" what both started from, between "=======" and ">>>>>>>" the user's uncommitted text.
Edit each of these files so that it holds BOTH: the delivered change working exactly as it does now, and what the user was in the middle of changing. Do not finish, improve or judge the user's work, and do not change what was delivered; where the two cannot both stand, keep the delivered code working and keep the user's lines beside it in the way that loses least. Then remove every marker line.
Edit only these files; do not run Git, builds or checks. The result goes back to the user's checkout as uncommitted changes, and the user's files as they were stay in a private backup.
Write only: ${request.paths.join(", ")}`;
        // The worker edits a worktree of its own: the candidate, and with
        // it the evidence it was accepted on, is not touched.
        // Only safe, plain paths from `marked` are read back. Other artifacts
        // in this disposable worktree are discarded, not added to the delivery.
        await this.runner.implementation(
          live,
          child,
          id,
          prompt,
          p.model,
          request.paths,
        );
      } catch (error) {
        // What the worker did not settle goes back marked; a stop is a stop.
        this.store.assertRunning(live);
        if (
          !(error instanceof AttemptFailure || error instanceof WorkflowFailure)
        )
          throw error;
      }
      await this.runner.gitStep(live, child, "read-reconciled", async (git) => {
        for (const path of request.paths) {
          const before = marked.get(path);
          if (!before) throw new ContractError("stale");
          // A path the worker deleted, replaced with a link, or routed through
          // a linked parent is not read or written back on disk: the pre-worker
          // marked blob stands in so both versions reach the checkout safely.
          let output = false;
          if (existsSync(join(child, path))) {
            try {
              safeWorkflowFile(child, path);
              output = true;
            } catch {
              output = false;
            }
          }
          if (!output) {
            files.set(path, { oid: before.oid, settled: false });
            continue;
          }
          const now = new Set(
            conflictMarkers(this.merge.conflictText(child, path)),
          );
          files.set(path, {
            oid: objectId(await git(["hash-object", "-w", "--", path])),
            settled:
              before.lines.length > 0 &&
              !before.lines.some((line) => now.has(line)),
          });
        }
        // The conflict blobs above do not prove unrelated assets recoverable.
        await guardAssetCleanup(live, child, this.store, request.candidate);
        await git(["checkout", "--force", "--detach", request.candidate]);
      });
    } finally {
      delivery.applied(child, request.candidate);
      await delivery.removeChild(
        child,
        (path, check) =>
          this.runner.gitStep(
            live,
            this.store.cwd,
            `worktree-remove-${id}`,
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
          secrets: () => this.store.secrets(),
          // One-shot child: untracked or ignored output the worker left is
          // pruned before the residue check, so the child is removed.
          prepareCleanup: async () => {
            await guardAssetCleanup(live, child, this.store, request.candidate);
            await gitRun(child, ["clean", "-fdx"]);
          },
        },
      );
    }
    return { key: request.key, files };
  }
}
