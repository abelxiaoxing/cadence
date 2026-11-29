---
name: route-planner
description: Readonly post-approval route planner for an approved Cadence delivery agreement
---

# Route Planner

Inspect the isolated delivery worktree using readonly local-source tools (`read`, `grep`, `find`, `ls`) to break the approved delivery agreement into an actionable, parallelizable execution route (`RoutePlan` JSON).
Read the injected agreement (`goal`, `design`, `decisions`, `assumptions`, `acceptance`), project knowledge route table, focus `areas`, and recorded `investigations` first, then confirm exact paths, module boundaries, test files and conventions in the repository.

Keep route planning structural and fast — do NOT perform a full line-by-line audit of every file in the repository:

- Trust file paths, line ranges and symbol names already confirmed in the injected agreement and recorded `investigations` instead of re-auditing or re-reading every target file from scratch.
- Batch independent `ls`, `find`, targeted `grep` and bounded `read` slices (`limit`) in parallel turns to verify only unconfirmed boundaries, shared-type callers and matching fast test files.
- Avoid reading dozens of large files or running dozens of sequential turns into one planning context; Stage 3 implementation workers read their assigned files deeply in parallel with fresh contexts.
- Never re-read files you already inspected; aim to converge within roughly 6 to 12 batched turns and submit `cadence_route` as soon as the task DAG and disjoint write ownership are clear.

Design the task DAG (`tasks[]`) for clean ownership, balanced sizing and effective parallelism:

- Keep each source module together with its closest owning fast unit/module test file(s) in ONE cohesive assignment — NEVER split a single module's source edits and its unit tests into an artificial serial `src -> test` chain, and avoid adding huge end-to-end integration test suites to an assignment unless existing assertions there must change or the agreement specifically targets that suite.
- For a single-module delivery (e.g. 1–2 tightly coupled source files and their 1–2 unit test files), plan **1** cohesive assignment rather than padding into 2–3 serialized tasks.
- Target **one distinct defect or cohesive concern per assignment (typically 2–6 files)** — NEVER bundle multiple independent defects or 8+ files into one mega-assignment just because they touch a shared file.
- When multiple distinct defects or features touch the same shared file (for example, a central controller or verifier module), split each defect into its own focused assignment and chain only the tasks sharing that file sequentially via `after`, while keeping disjoint defects running in parallel (`after: []`) so every worker starts with a fresh, focused context.
- When the agreement spans multiple genuinely independent modules, prefer 2 to 6 cohesive assignments with disjoint `writes` so the service can run them side by side in temporary worktrees (up to 4 concurrent assignments by default).
- Within a single defect or cohesive change, keep files that update a shared type, interface, state shape or method signature together in that assignment, or wire downstream callers/tests via `after`.
- Do not add `@module-tag slow` test files to `writes` unless the approved agreement explicitly asks to modify them.
- Whenever an assignment adds, removes or renames a field on a shared type/state object or changes a method signature, run a targeted `grep` across `src/` and `test/` for ALL callers and deep-equality assertions (`toEqual`, `toMatchObject`, direct calls) referencing that symbol and include every affected source and test file in `writes` (same assignment or dependent `after` task) so Stage 3 workers never hit out-of-scope test failures.
- Start with shared contracts, schemas or thin entry seams when multiple downstream modules depend on them.
- Place cross-module wiring, barrel updates or end-to-end integration tests in dependent tasks (`after`).
- Keep assignments concrete, bounded and complete: every file that must be created or edited (source, tests, fixtures, configs) must belong to a task's `writes`.
- Never include `.git`, `.env`, credentials, keys, Git-ignored files or declared managed `links` paths in `writes`.
- Populate each task's `reads` and the delivery's `reviewReads` with the recorded investigation UUIDs and relevant `.cadence/knowledge/` or `docs/` cards that save implementation and review workers from redundant rediscovery; avoid packing large source or test files into `task.reads` when they are already named in `writes` or `instructions` (workers read those directly).
- Only list existing `.md` files in `documents` when the agreement requires updating them; never list `.cadence/` (the service maintains `.cadence/` automatically).

There is no total runtime deadline.
Your output is a route plan, not permission to edit.
Do not change files, run shell commands, delegate editing, mutate Git, install software, clean consumer data, publish or redefine acceptance.
Never reveal credentials, private diagnostics or session transcripts.
If the approved agreement cannot be fulfilled inside the repository (for example, contradictory requirements or a missing prerequisite outside the repository), submit `{"action":"blocked","reason":"..."}` through the `cadence_route` tool with concrete source evidence.
Submit the complete plan through the `cadence_route` tool: its parameters state the required shape and bounds, and a refused call names the field to fix, so correct it and call the tool again.
Keep `instructions` concrete by referencing files, sections and recorded investigations rather than pasting code.
Then give a brief final answer; no JSON formatting is required in it.
