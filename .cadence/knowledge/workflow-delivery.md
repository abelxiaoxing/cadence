# Code delivery

## Approval

### One agreement, no route before approval

`workflowPlanInput` resolves explicit choices and fills defaults; `decodeWorkflowPlan` is the only executable schema.
It takes outcomes, limits, checks and delivery terms, never a version selector, assignments or permission to skip a gate.
`readStoredPlan` applies that decoder to current records and keeps historical snapshots intact for display.
`currentProposal` gates revalidation, grant issuance and admission: never strip retired fields to obtain an executable plan.
Revalidation changes the binding, not the plan or consent.
Approval binds explicit pre-edit checks separately from final gates; a prior digest with implicit preconditions cannot be rebound.

Anchors: `src/service/contracts/workflow.ts#decodeWorkflowPlan`, `src/service/workflows/queries.ts#currentProposal`, `test/workflow-contract.test.ts`, `test/workflow-admission.test.ts`

### Omission differs from an explicit empty list

An omitted build binds the repository declaration; an explicit empty build cannot suppress nonempty declared steps.
For isolated delivery without installs, omitted links discover untracked ignored dependency directories; `[]` disables discovery.
Publish the resolved inputs before computing the digest.
The worktree uses private dependency copies, and cleanup must check link and target identity before unlinking.

Anchors: `src/service/workflows/queries.ts#publishProposal`, `src/service/workflow-links.ts#discoverManagedLinks`, `src/service/workflow-links.ts#unlinkManagedLinks`, `test/workflow-planning.test.ts`, `test/workflow-links.test.ts`

### Worker selection is pinned by purpose

An absent binding inherits the conversation model; an unavailable explicit binding never does.
The service snapshots the selected model and worker settings before launch.
Only a confirmed browser action for the exact run and revision can change a future worker.
A joint landing locks member models until it settles.

Anchors: `src/service/contracts/models.ts#workflowRoles`, `src/service/workflows/role-models.ts#changeRole`, `src/service/workflows/runner.ts#worker`, `test/workflow-role-models.test.ts`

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
