# Replay, conflicts and landing

## Onto the branch as it is now

### Candidates are sealed on their own base and replayed onto the branch's real head

Kind: contract

Why: Local delivery runs detached in `<stateHome>/cadence-worktrees-v1/<project-hash>/<run-id>/integration`, pinning intermediate commits under private `refs/cadence/runs/<run-id>/checkpoints/<n>` refs.
`candidate` seals one commit on the commit the work stands on, reads `refs/heads/<B>` from Git and, when it moved, has `absorb` bring that commit onto the new head; the builds rerun and the result is sealed there.
The merge base is the sealed commit's parent, so a rewritten history is followed too.
Under lease, residue retains the worktree without a remove step; exact-OID checkpoint deletion follows confirmed removal, never deleting `taskBranch`.

Anchors: `src/service/workflow-delivery.ts#WorkflowDelivery`, `src/service/workflows/merge.ts#candidate`, `src/service/workflows/merge.ts#absorb`, `test/task-worktree.test.ts`, `test/merge-queue-delivery.test.ts`

Source: this delivery, 2026-11-24

### A landing moves the branch to the verified commit and verifies nothing in the user's checkout

Kind: contract

Why: An agreement binds its target branch, not a commit or uncommitted bytes, so one delivery landing never invalidates another's plan card; a run takes the branch's head at admission.
In its `MergeQueue` turn `land` re-reads the branch: unchanged lands the accepted commit as is, moved gets one replay-and-verify attempt, and a failure there steps aside to repair with the same ticket.
`planLanding` picks compare-and-swap of the ref when no worktree has the branch checked out, Git's fast-forward where one has, and a wait while the branch is being rebased; `AGENTS.md` changes taken in are put before later reviews.

Anchors: `src/service/workflows/lander.ts#land`, `src/service/workflow-landing.ts#planLanding`, `src/service/workflow-landing.ts#observeTarget`, `test/workflow-landing.test.ts`

Source: this delivery, 2026-11-24

### Deliveries ready together land as one chain, verified once at its last commit

Kind: contract

Why: A waiter offers itself with `MergeQueue.join`; the holder's `landTogether` takes the unbroken run of offers that are accepted and built and set up like it, and `takeAlong` replays each one's twin onto the commit before it, rebuilds and commits it under its own goal (recomputed values are no obstacle; any other clash ends the chain there).
`landGroup` runs the members' checks once and one review at the last commit, halving on failure; `move` holds the followers against cancellation, writes each record, and ends their wait with their own commit.
Every member keeps its own commit, task branch and `acceptance.group`.

Anchors: `src/service/workflows/lander.ts#landTogether`, `src/service/workflows/lander.ts#takeAlong`, `src/service/workflows/lander.ts#landGroup`, `src/service/merge-queue.ts#MergeQueue`, `test/merge-queue-delivery.test.ts`

Source: this delivery, 2026-11-24

## What Git cannot merge

### What a build derives is rebuilt or recomputed, never reconciled

Kind: contract

Why: `twin` replays the sealed commit with every declared `outputs` path as its parent has it (composed in a private index), so derived bytes never enter the merge and the branch's version stands until the builds rerun.
A `refreshes` file both sides changed is put in place once per side, its declared commands run, and the three results are merged: equal values leave only entries both sides changed.
That merge uses the file form of `git merge-file` on private copies, because `--object-id` aborts inside a linked worktree (Git 2.53).

Anchors: `src/service/workflows/merge.ts#twin`, `src/service/workflows/merge.ts#mergeRefreshed`, `src/service/workflow-derived.ts#classifyConflicts`, `test/workflow-derived.test.ts`

Source: this delivery, 2026-11-24

### An unfinished replay stays in the worktree, and each recovery level means something for it

Kind: contract

Why: `settleMerge` hands marked text files to a worker through `ConflictRepair`, whose first answer needs no diagnosis, and paths no marker settles (deleted on one side, links, submodules) to a decision; a file is staged only when every labelled line Git wrote is gone.
The failure text tells whoever decides that `repair` reconciles in place while `replan` or `deviate` gives the merge up: `discardMerge` puts the worktree back on the branch's head before that work starts.

Anchors: `src/service/workflows/merge.ts#settleMerge`, `src/service/workflow-controller.ts#ConflictRepair`, `src/service/workflows/merge.ts#discardMerge`, `src/service/workflow-derived.ts#conflictMarkers`

Source: this delivery, 2026-11-24

### Verified work that cannot land is delivered on the task branch, and the run completes

Kind: contract

Why: `live.verification.accepted` stores `{ candidate, base, record }`; `WorkflowDelivery` tracks valid bases so `deliverOnBranch` and `retainOnBranch` validate/restore `accepted.base` (supporting zero-change fallback and excluding unrelated post-`absorb` commits), set `integration.status` to `branch`, and lead with why it was not merged.
A cancellation, or a landing whose outcome is unknown, is never converted; `failed` is left to runs that never had an accepted candidate.

Anchors: `src/service/workflows/lander.ts#deliverOnBranch`, `src/service/workflow-delivery.ts#retainOnBranch`, `test/workflow-delivery-runtime.test.ts`

Source: this delivery, 2026-11-24

## Uncommitted changes in the checkout

### Uncommitted overlap is saved as a wip-backup stash commit

Kind: contract

Why: `snapshotUncommitted` saves exactly the overlapping files as a stash-format commit under `refs/cadence/wip-backup/<run-id>` (untracked ones as its third parent), reading the worktree and index but never writing them.
A file removed with `git rm --cached` that stays on disk is found from index and disk presence, not `--exclude-standard` (which hides ignored ones); its bytes are force-added and its deletion kept in the index tree.

Anchors: `src/service/workflows/carryover.ts#snapshotUncommitted`, `test/task-worktree.test.ts`

Source: this delivery, 2026-11-24

### The fused write-back keeps the user's bytes and staged deletions

Kind: contract

Why: `planFusion` decides per file: merged, delivered version, kept as the user's, or text for a worker; `carryOver` rewrites only those paths, restored to HEAD, fast-forwarded, then written from the fused tree, staged content separately.
A reconcile candidate missing a side, with a non-text blob, declared `binary` or `-merge`, or unmarked in the merged tree is kept.
A staged deletion the worktree did not change keeps its disk bytes in the fused tree and is re-staged after the fast-forward, which runs over the path restored by plumbing.
A fast-forward Git refuses is undone with `git stash apply --index` and waited on; `landing.json` says `carrying` until the write-back is done.

Anchors: `src/service/workflows/carryover.ts#carryOver`, `src/service/workflow-landing.ts#planFusion`, `test/merge-queue-delivery.test.ts`, `test/task-worktree.test.ts`

Source: this delivery, updated 2026-11-27

### The user's text is reconciled in a child worktree, inside the landing turn

Kind: contract

Why: `carryOver` holds the checkout permit and repository lease, never waiting on a worker: it returns a request; `land` keeps its turn while `reconcileUncommitted` replays the uncommitted state onto the candidate in a child worktree, asking one worker once.
The result serves only the exact state it was made for (a key over the trees); a changed state, or files written since the snapshot (`fingerprint`), is waited for.
The worker runs without `editAttempt`, which would void the candidate's acceptance.
Non-regular worker output (deleted, linked) lands as the marked text Git wrote; the child's untracked or ignored residue is pruned so its one-shot worktree is removed.

Anchors: `src/service/workflows/carryover.ts#reconcileUncommitted`, `src/service/workflows/lander.ts#land`, `src/service/workflow-landing.ts#fingerprint`, `test/workflow-delivery-runtime.test.ts`

Source: this delivery, updated 2026-11-27
