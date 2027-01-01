# Replay, conflicts and landing

## Onto the branch as it is now

### Candidates are sealed on their own base and replayed onto the branch's real head

Local delivery runs detached under `projectWorktreeRoot`, pinning commits at `refs/cadence/runs/<allocation-id>/checkpoints/<n>` with monotonic `nextSeq` in `checkpoints.json`.
`candidate` seals one commit, reads `refs/heads/<B>` from Git, and has `absorb` replay onto the new head when moved; builds rerun and reseal.
The merge base is the sealed parent, so rewritten history is followed too.
Residue retains the worktree; exact-OID checkpoint deletion follows removal or wave landing (`resetWaveCheckpoints`), never deleting `taskBranch`.
Worktree removal tries `git worktree remove` first, with a symlink-safe `\\?\` + `prune` fallback on Windows long-path/partial-delete errors.

Anchors: `src/service/workflow-delivery.ts#WorkflowDelivery`, `src/service/workflow-git.ts#removeRegisteredWorktree`, `src/service/workflows/merge.ts#candidate`, `test/task-worktree.test.ts`

### A landing moves the branch to the verified commit and verifies nothing in the user's checkout

An agreement binds its target branch, not a commit or uncommitted bytes, so one delivery landing never invalidates another concurrent delivery; a run takes the branch's head at admission.
In its `MergeQueue` turn `land` re-reads the branch: unchanged lands the accepted commit as is, moved gets one replay-and-verify attempt, and a failure there steps aside to repair with the same ticket.
`planLanding` picks compare-and-swap of the ref when no worktree has the branch checked out, Git's fast-forward where one has, and a wait while the branch is being rebased; `AGENTS.md` changes taken in are put before later reviews.

Anchors: `src/service/workflows/lander.ts#land`, `src/service/workflow-landing.ts#planLanding`, `src/service/workflow-landing.ts#observeTarget`, `test/workflow-landing.test.ts`

### Deliveries ready together land as one chain, verified once at its last commit

`landTogether` takes consecutive compatible `MergeQueue.join` offers; `takeAlong` replays, rebuilds and commits each twin on its predecessor under its own goal, stopping at non-derived conflicts.
`landGroup` verifies members’ cases and combined gates at the tip, halving on failure; `move` holds followers against cancellation until settlement.
Every member keeps its own commit, task branch and `acceptance.group`.
Incompatible environments or acceptance inputs fall back to individual turns.
An unconfirmed individual checkout restoration retains the worktree and reports unknown; no repair or branch fallback.

Anchors: `src/service/workflows/lander.ts#landTogether`, `src/service/workflows/lander.ts#takeAlong`, `src/service/workflows/lander.ts#landGroup`, `src/service/merge-queue.ts#MergeQueue`, `test/merge-queue-delivery.test.ts`

## What Git cannot merge

### What a build derives is rebuilt or recomputed, never reconciled

`twin` replays the sealed commit with every declared `outputs` path as its parent has it (composed in a private index), so derived bytes never enter the merge and the branch's version stands until the builds rerun.
A `refreshes` file both sides changed is put in place once per side, its declared commands run, and the three results are merged: equal values leave only entries both sides changed.
That merge uses the file form of `git merge-file` on private copies, because `--object-id` aborts inside a linked worktree (Git 2.53).

Anchors: `src/service/workflows/merge.ts#twin`, `src/service/workflows/merge.ts#mergeRefreshed`, `src/service/workflow-derived.ts#classifyConflicts`, `test/workflow-derived.test.ts`

### Reconcile marked text once

`settleMerge` gives a fresh Engineer the actual conflicting paths, the branch history and Git markers.
Do not stage unresolved markers or introduce another planning cycle.
Only while markers are outstanding, authorize the conflict paths and compare against the immediate replay snapshot, not against the initial task delta.
Ordinary repair retains the original task delta.
A conflict or automatic merge that changes fixed inputs is not editable.
Before the first acceptance only, the owner may restore the exact private seal and verify it through normal Finalize for branch-only delivery.
If the replay cannot be completed, preserve the last accepted candidate on the task branch.

Anchors: `src/service/workflows/merge.ts#settleMerge`, `src/service/workflows/recovery.ts#claimRepair`, `src/service/workflow-derived.ts#conflictMarkers`

### Verified work that cannot land is delivered on the task branch, and the run completes

`live.verification.accepted` stores `{ candidate, base, record }`; `WorkflowDelivery` tracks valid bases so `deliverOnBranch` and `retainOnBranch` validate/restore `accepted.base` (supporting zero-change fallback and excluding unrelated post-`absorb` commits), set `integration.status` to `branch`, and lead with why it was not merged.
A cancellation, or a landing whose outcome is unknown, is never converted; `failed` is left to runs that never had an accepted candidate.

Anchors: `src/service/workflows/lander.ts#deliverOnBranch`, `src/service/workflow-delivery.ts#retainOnBranch`, `test/workflow-delivery-runtime.test.ts`

## Uncommitted changes in the checkout

### Uncommitted overlap is saved as a wip-backup stash commit

`snapshotUncommitted` saves overlapping files as a stash commit under `refs/cadence/wip-backup/<run-id>` (or flat `<run-id>--<backup-id>` on `cadence-epic/2` to avoid wave collisions and ref-dir conflicts), never writing the worktree.
The 30-day exact-OID expiry starts only on terminal settlement, never while `paused` or after rollback reopens a run.
A `git rm --cached` file still on disk is found from index/disk presence (not `--exclude-standard`), force-added, with its deletion kept in the index tree.

Anchors: `src/service/workflows/carryover.ts#snapshotUncommitted`, `src/service/workflows/store.ts#expireBackups`, `test/task-worktree.test.ts`, `test/epic-v2-capacity-recovery.test.ts`

### The fused write-back keeps the user's bytes and staged deletions

`planFusion` decides per file: merged, delivered version, kept as the user's, or text for a worker; `carryOver` rewrites only those paths, restored to HEAD, fast-forwarded, then written from the fused tree, staged content separately.
A reconcile candidate missing either current side, with a non-text blob, declared `binary` or `-merge`, or unmarked in the merged tree is kept.
Marked add/add pairs have both sides even though they have no base.
A staged deletion the worktree did not change keeps its disk bytes in the fused tree and is re-staged after the fast-forward, which runs over the path restored by plumbing.
A fast-forward Git refuses is undone with `git stash apply --index` and waited on; `landing.json` says `carrying` until the write-back is done.

Anchors: `src/service/workflows/carryover.ts#carryOver`, `src/service/workflow-landing.ts#planFusion`, `test/merge-queue-delivery.test.ts`, `test/task-worktree.test.ts`

### The user's text is reconciled in a child worktree, inside the landing turn

`carryOver` holds the checkout permit and repository lease, never waiting on a worker: it returns a request; `land` keeps its turn while `reconcileUncommitted` replays the uncommitted state onto the candidate in a child worktree, asking one worker once.
The result serves only the exact state it was made for (a key over the trees); a changed state, or files written since the snapshot (`fingerprint`), is waited for.
Reconciliation edits an isolated copy and cannot grant or void acceptance of the delivery itself.
Non-regular worker output (deleted, linked) lands as the marked text Git wrote; the child's untracked or ignored residue is pruned so its one-shot worktree is removed.

Anchors: `src/service/workflows/carryover.ts#reconcileUncommitted`, `src/service/workflows/lander.ts#land`, `src/service/workflow-landing.ts#fingerprint`, `test/workflow-delivery-runtime.test.ts`
