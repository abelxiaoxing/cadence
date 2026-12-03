# V5 two-stage workflow and worktree delivery

## Stage 1 agreements and 3D managed dependency links

### Only version-5 agreements admit execution; earlier versions stay readonly

Kind: contract

Why: Version-5 Stage 1 agreements omit `tasks` and `reviewReads`, add `investigations` and advisory `areas`, and forbid `.cadence/` in `documents`.
Version-4 and older agreements remain readable readonly and cannot be approved; revalidation binds exact unchanged plan content into a fresh snapshot linked to its immutable predecessor.
When valid `.cadence/derived.json` declares non-empty builds, `publishProposal` refuses accidental empty `build: []` on V5 plans (omit `build` to bind repo builds or provide explicit replacements; malformed `.cadence/derived.json` still allows `[]`).

Anchors: `src/service/contracts/workflow.ts#CURRENT_WORKFLOW_PLAN_VERSION`, `src/service/workflows/queries.ts#publishProposal`, `test/workflow-contract.test.ts`, `test/workflow-v5-planning.test.ts`

Source: internalized from engineering/worktree-delivery.md, 2026-11-22

### Omitted links on local-merge without installs auto-discover ignored node_modules at proposal time

Kind: contract

Why: `discoverManagedLinks` scans plain, untracked, Git-ignored `node_modules` up to depth 2 (skipping symlinks, hidden dirs, nested `.git` repos and secret-bearing paths) and binds them into `proposal.digest`; explicit `[]` disables discovery.
Cleanup unlinks only after verifying parent/symlink `dev`, `ino` and target, refusing and retaining the worktree on any replacement or retargeting.

Anchors: `src/service/workflow-links.ts#discoverManagedLinks`, `src/service/workflow-links.ts#unlinkManagedLinks`, `test/workflow-links.test.ts`

Source: internalized from engineering/worktree-delivery.md, 2026-11-22

## Stage 2 route planning and parallel worktrees

### Readonly route-planner splits approved agreements behind deterministic owner gates

Kind: contract

Why: One readonly `route-planner` decomposes approved agreements by independently verifiable user outcome (one cohesive owner for a single cross-layer behavior; parallel writes only for disjoint separately verifiable outcomes) and submits `cadence_route` (with optional structured `evidence`) behind owner preflight gates.
SDK and owner refusals share a worker-lifetime budget; a missing call gets a reminder, not a new worker.
Only after normal closure does the owner validate the retained tool result against the candidate again (investigation IDs, links, ignored writes and scope), record the route, or stop with zero edits on `blocked`.

Anchors: `src/service/workflows/planner.ts#planRoute`, `src/route-session.ts#RouteSession`, `src/service/workflow-controller.ts#decodeRoutePlan`, `test/workflow-v5-planning.test.ts`

Source: internalized from engineering/worktree-delivery.md, updated 2026-11-26

### Parallel child worktrees never own overlapping writes or adopt sibling drift

Kind: pitfall

Why: Ready assignments with disjoint writes fork detached child worktrees from the committed candidate and cherry-pick back onto it; before widening a child's repair scope, recovery compares its fork against the candidate's current HEAD so already-integrated sibling files route to a queued follow-up instead of recreating stale copies.

Anchors: `src/service/workflows/planner.ts#integrateChild`, `src/service/repository-coordination.ts#RepositoryCoordination`, `test/workflow-recovery-regressions.test.ts`

Source: internalized from engineering/worktree-delivery.md, 2026-11-22
