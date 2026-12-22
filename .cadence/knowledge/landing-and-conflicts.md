# Replay, conflicts and landing

## Onto the branch as it is now

### Candidates are sealed on their own base and replayed onto the branch's real head

Local delivery runs detached in `<stateHome>/cadence-worktrees-v1/<project-hash>/<run-id>/integration`, pinning intermediate commits under private `refs/cadence/runs/<run-id>/checkpoints/<n>` refs.
`candidate` seals one commit on the commit the work stands on, reads `refs/heads/<B>` from Git and, when it moved, has `absorb` bring that commit onto the new head; the builds rerun and the result is sealed there.
The merge base is the sealed commit's parent, so a rewritten history is followed too.
Under lease, residue retains the worktree without a remove step; exact-OID checkpoint deletion follows confirmed removal, never deleting `taskBranch`.

Anchors: `src/service/workflow-delivery.ts#WorkflowDelivery`, `src/service/workflows/merge.ts#candidate`, `src/service/workflows/merge.ts#absorb`, `test/task-worktree.test.ts`, `test/merge-queue-delivery.test.ts`

### A landing moves the branch to the verified commit and verifies nothing in the user's checkout

An agreement binds its target branch, not a commit or uncommitted bytes, so one delivery landing never invalidates another concurrent delivery; a run takes the branch's head at admission.
In its `MergeQueue` turn `land` re-reads the branch: unchanged lands the accepted commit as is, moved gets one replay-and-verify attempt, and a failure there steps aside to repair with the same ticket.
`planLanding` picks compare-and-swap of the ref when no worktree has the branch checked out, Git's fast-forward where one has, and a wait while the branch is being rebased; `AGENTS.md` changes taken in are put before later reviews.

Anchors: `src/service/workflows/lander.ts#land`, `src/service/workflow-landing.ts#planLanding`, `src/service/workflow-landing.ts#observeTarget`, `test/workflow-landing.test.ts`

### Deliveries ready together land as one chain, verified once at its last commit

`landTogether` takes consecutive compatible `MergeQueue.join` offers; `takeAlong` replays, rebuilds and commits each twin on its predecessor under its own goal, stopping at non-derived conflicts.
`landGroup` runs the members’ required cases with their own baselines and the combined repository gates at the last commit, halving on failure; `move` holds the followers against cancellation, writes each record, and ends their wait with their own commit.
Every member keeps its own commit, task branch and `acceptance.group`.
Incompatible environments or acceptance inputs fall back to individual turns.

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
Ordinary repair retains that original delta even before the red witness.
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

`snapshotUncommitted` saves exactly the overlapping files as a stash-format commit under `refs/cadence/wip-backup/<run-id>` (untracked ones as its third parent), reading the worktree and index but never writing them.
A file removed with `git rm --cached` that stays on disk is found from index and disk presence, not `--exclude-standard` (which hides ignored ones); its bytes are force-added and its deletion kept in the index tree.

Anchors: `src/service/workflows/carryover.ts#snapshotUncommitted`, `test/task-worktree.test.ts`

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
