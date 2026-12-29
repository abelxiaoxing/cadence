# Code delivery

## Admission

### One immutable agreement per direct delivery (versioned in cadence-epic/2)

`workflowPlanInput` accepts slim `{ goal, spec, checks?, delivery?, installs?, limits?, continueFrom? }` (strict `buildGoalContract`, 192 KiB raw `spec`, 32 KiB stripped `globalSpec`, up to 64 milestones, `maxWaves` defaulting to `max(8, milestones.length)`) and legacy payloads; `decodeWorkflowPlan` (320 KiB) is the executable schema.
`readStoredPlan` keeps historical records read-only.
`WorkflowQueries.admit` preflights all records against `RECORD_BYTES` and writes compact `cadence-accepted/2` receipts (`requestDigest`, `proposalId`, `digest`) under `deliveryRunId` idempotency.

Anchors: `src/service/contracts/workflow.ts#decodeWorkflowPlan`, `src/service/contracts/epic.ts#buildGoalContract`, `src/service/workflows/queries.ts#admit`, `test/epic-v2-capacity-recovery.test.ts`

### Rolling-wave Epic orchestration, PolicyEvaluator and Circuit Breaker

Multi-milestone `local-merge` plans each wave from target HEAD, stores authoritative `runs/<runId>/epic.json` (`cadence-epic/2`, mutated solely via CAS `mutateEpic`), keeps wave details in `waves/<hash>.json` and immutable seals in `waves/seal-*.json`, and pins `refs/cadence/epics/<epicId>/wave-<n>`.
`WorkflowRunner` adds `usage.costUsd` to unbounded `spentBudgetUsd` without bumping `controlRevision`; `PolicyEvaluator` gates using the wave's `ActiveWaveAgreement`.
Resume verifies the revision chain and seal without `run.scope` and refuses `continueFrom`.
Rollback blocks on external commits and reopens WIP backups; crash recovery enforces a contiguous prefix, reconciles post-move `landing.json`, and settles all-done runs `completed`.

Anchors: `src/service/workflows/rolling-wave.ts#RollingWaveOrchestrator`, `src/service/workflows/epic-store.ts#mutateEpic`, `test/epic-v2-capacity-recovery.test.ts`

### Pause, breakpoints, versioned amendments and main-line mutex

`pause-after-wave` is revocable; `pause-now` protects post-move settlement; `milestoneId` breakpoints do not amend contracts.
Cancel binds the admission UUID or exact resumed slice; rollback retains the original command digest.
`activeDeliveryRunId` permits one delivery per conversation, excluding research.

Anchors: `src/service/workflows/amendment.ts#requestEpicPause`, `src/service/workflows/rolling-wave.ts#pauseMidWave`, `test/epic-pause-now-fault-injection.test.ts`

### Immutable amendment records

Draft and Apply verify the `repositoryCheckCount` leading gates and runner inputs against admission.
Completed waves, delivery and target stay fixed; `usedMilestoneIds` blocks ID reuse.
Future-only edits keep the current seal; invalidated seals never resurrect.
Stage the immutable draft or revision before pointer CAS; retries must match all bytes except the original timestamp, including the confirmation request digest.

Anchors: `src/service/workflows/amendment.ts#commitAmendmentDecision`, `src/service/workflows/epic-records.ts#computeDraftDigest`, `test/epic-pause-amend.test.ts`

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
