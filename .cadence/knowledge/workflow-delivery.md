# Code delivery

## Admission

### One immutable agreement per direct delivery

`workflowPlanInput` accepts both slim `{ goal, spec, checks?, delivery?, installs?, limits?, continueFrom? }` (auto-binding submitted `cadence_design` snapshots via `buildGoalContract` and repository checks/builds/links/concurrency) and legacy payloads; `decodeWorkflowPlan` is the sole executable schema.
`readStoredPlan` keeps historical 18-field and strict test-first records read-only without upgrading execution authority.
`WorkflowQueries.admit` seals the agreement once under deterministic `deliveryRunId` idempotency.

Anchors: `src/service/contracts/workflow.ts#decodeWorkflowPlan`, `src/service/contracts/epic.ts#buildGoalContract`, `src/service/workflows/queries.ts#admit`, `test/workflow-contract.test.ts`, `test/epic-contracts.test.ts`

### Rolling-wave Epic orchestration, PolicyEvaluator and Circuit Breaker

Single-milestone runs degenerate to 1 Wave with one Engineer unless `local-merge` sets explicit `limits.maxParallel > 1` or a `planning` role; multi-milestone `local-merge` Epics run rolling waves via `RollingWaveOrchestrator`.
Each wave plans its DAG fresh from target-branch HEAD, persists `runs/<runId>/epic.json`, and pins `refs/cadence/epics/<epicId>/wave-<n>` on merge.
`WorkflowRunner` accumulates `usage.costUsd` into `spentBudgetUsd`; `PolicyEvaluator` gates plans/transitions and trips `status: "paused"` for confirmed `workflow-resume` or `workflow-rollback`.

Anchors: `src/service/workflows/rolling-wave.ts#RollingWaveOrchestrator`, `src/service/workflows/policy-evaluator.ts#PolicyEvaluator`, `src/service/workflows/runner.ts#spentBudgetUsd`, `src/service/workflows/epic-store.ts#rollbackWave`, `test/epic-rolling-wave-resume.test.ts`

### Omission differs from an explicit empty list

An omitted build binds the repository declaration; an explicit empty build cannot suppress nonempty declared steps.
For isolated delivery without installs, omitted links discover untracked ignored dependency directories; `[]` disables discovery.
Resolve and seal all bound inputs into the immutable agreement before execution starts.
The worktree uses private dependency copies, and cleanup must check link and target identity before unlinking.

Anchors: `src/service/workflows/queries.ts#buildAgreement`, `src/service/workflow-links.ts#discoverManagedLinks`, `src/service/workflow-links.ts#unlinkManagedLinks`, `test/workflow-planning.test.ts`, `test/workflow-links.test.ts`

### Worker selection is pinned by purpose

Cadence stores roles (`coordinator`, `planning`, `implementation`, `research`), default model and favorites in `<agent-dir>/cadence/settings.json` (`servers/<name>.settings.json` for named services), with `.env` `CADENCE_MODEL_*` as read-only fallback until v2 migration.
Absent bindings inherit the conversation model; unavailable explicit bindings never do.
`planning`/`implementation`/`research` bind at admission; `coordinator` overrides Cadence Send turns without mutating conversation context.
Selected models snapshot before launch; only confirmed exact-run browser actions change future workers, and joint landing locks member models until settlement.

Anchors: `src/cadence-preferences.ts#preferencesStore`, `src/service/contracts/models.ts#workflowRoles`, `src/service/workflows/role-models.ts#coordinatorModel`, `src/service/workflows/role-models.ts#changeRole`, `test/workflow-role-models.test.ts`

## Execution

### Start with one Engineer or a 3-stage Wave DAG

After setup and preconditions a working copy or ordinary single-milestone delivery goes directly to one Engineer.
Parallel local delivery (explicit `limits.maxParallel > 1`), multi-wave Epics or an explicitly bound planning role asks a readonly planner for a Wave DAG partitioned into Stage 0 (optional serial contract/skeleton), Stage 1 (parallel disjoint `writeScope` detached worktrees bounded by `concurrency.maxWorkers` / `limits.maxParallel`), and Stage 2 (serial integration and hotspots on the integration worktree).
A retained continuation refuses route planning; a blocked route dispatches no edits.

Anchors: `src/service/workflows.ts#implement`, `src/service/workflows/engineer.ts#EngineerSession`, `src/route-session.ts#RouteSession`, `src/service/workflows/planner.ts#planRoute`, `src/service/workflow-controller.ts#decodeRoutePlan`

### Integration requires an observed assignment result

Only ready, disjoint assignments can run together, in detached worktrees based on the integration checkpoint.
Compare a child's checked source again after committing and before picking it onto the candidate.
Dependents receive the upstream summary and the actual commit diffstat after integration.
Advance the verified input snapshot with the integration tip inside the Git lease.
Capture its reference inside the child creation lease, not from scheduling completion: cleanup can outlast the integration and siblings can finish later.
After any failure join outstanding children, preserving their real outcomes.
Epic retries scope child paths per wave/retry and clear them via `forceRemoveChild`, releasing workspace leases even if already absent.

Anchors: `src/service/workflows/planner.ts#integrateChild`, `src/service/workflow-delivery.ts#forceRemoveChild`, `src/service/workflows/recovery.ts#runEngineer`, `test/workflow-assignments.test.ts`

### Progress is not authority

Understand and Agree happen before execution.
An admitted run records Prepare, Implement, Finish and Deliver as milestones; transient phases such as recovery must not move progress back or hide the point of failure.
Do not infer missing milestones from partial step pages.
In the browser require a recorded execution stage together with local delivery or its admitted execution context; research needs its phase or complete research-only evidence.
A backup ref describes carried work; neither acceptance nor cancellation overrides Git facts.
Only evidence for the final candidate authorizes landing, never a stage label, model report or completed step count.

Anchors: `src/service/contracts/workflow.ts#deliveryStages`, `src/service/workflows.ts#implement`, `web/src/components/workspace/workflow/WorkflowLine.tsx#workflowStages`, `web/src/components/workspace/workflow/WorkflowLine.tsx#WorkflowOutcome`, `test/web/workflow.test.tsx`
