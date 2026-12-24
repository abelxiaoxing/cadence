# Code delivery

## Admission

### One immutable agreement per direct delivery

`workflowPlanInput` resolves explicit choices and fills defaults (including `verificationMode: "verify-green"`); `decodeWorkflowPlan` is the only executable schema.
It takes outcomes, limits, checks and delivery terms, never a version selector, assignments or permission to skip a gate.
`readStoredPlan` applies that decoder to current records and keeps historical snapshots intact for display.
`WorkflowQueries.admit` validates and seals the agreement once under deterministic `deliveryRunId` idempotency; saved historical formats and pre-upgrade `archivedProposal` are read-only and never upgraded into execution authority.

Anchors: `src/service/contracts/workflow.ts#decodeWorkflowPlan`, `src/service/workflows/queries.ts#admit`, `test/workflow-contract.test.ts`, `test/workflow-admission.test.ts`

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

### Start with one Engineer

After setup and preconditions a working copy or ordinary single delivery goes directly to the Engineer.
Only isolated delivery with `parallel` or an explicitly bound planning role asks a readonly planner for a DAG.
A retained continuation refuses both; see `checks-and-recovery.md` for owner-only preparation before the Engineer.
The planner can correct a refused submission in-session; a blocked route dispatches no edits.
Tasks contain only identity, title, instructions, writes and dependencies.
Only detached children have a task write allowlist; all Engineers respect protected paths and owner checkpoints.

Anchors: `src/service/workflows.ts#implement`, `src/service/workflows/engineer.ts#EngineerSession`, `src/route-session.ts#RouteSession`, `src/service/workflows/planner.ts#planRoute`, `src/service/workflow-controller.ts#decodeRoutePlan`

### Integration requires an observed assignment result

Only ready, disjoint assignments can run together, in detached worktrees based on the integration checkpoint.
Compare a child's checked source again after committing and before picking it onto the candidate.
Dependents receive the upstream summary and the actual commit diffstat after integration.
Advance the immutable frozen file set with the integration tip inside the Git lease.
Capture its reference inside the child creation lease, not from scheduling completion: cleanup can outlast the integration and siblings can finish later.
After any failure join outstanding children, preserving their real outcomes.

Anchors: `src/service/workflows/planner.ts#integrateChild`, `src/service/workflows/recovery.ts#runEngineer`, `test/workflow-assignments.test.ts`

### Progress is not authority

Understand and Agree happen before execution.
An admitted run records Prepare, Implement, Finish and Deliver as milestones; transient phases such as recovery must not move progress back or hide the point of failure.
Do not infer missing milestones from partial step pages.
In the browser require a recorded execution stage together with local delivery or its admitted execution context; research needs its phase or complete research-only evidence.
A backup ref describes carried work; neither acceptance nor cancellation overrides Git facts.
Only evidence for the final candidate authorizes landing, never a stage label, model report or completed step count.

Anchors: `src/service/contracts/workflow.ts#deliveryStages`, `src/service/workflows.ts#implement`, `web/src/components/workspace/workflow/WorkflowLine.tsx#workflowStages`, `web/src/components/workspace/workflow/WorkflowLine.tsx#WorkflowOutcome`, `test/web/workflow.test.tsx`
