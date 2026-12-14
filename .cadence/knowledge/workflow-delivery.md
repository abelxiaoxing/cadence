# Code delivery

## Approval

### One agreement, no route before approval

`workflowPlanInput` resolves explicit choices and fills defaults; `decodeWorkflowPlan` is the only executable schema.
It takes outcomes, limits, checks and delivery terms, never a version selector, assignments or permission to skip a gate.
`readStoredPlan` applies that decoder to current records and keeps historical snapshots intact for display.
`currentProposal` gates revalidation, grant issuance and admission: never strip retired fields to obtain an executable plan.
Revalidation changes the binding, not the plan or consent.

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

### Preparation separates the route from the baseline

Setup and starting preconditions precede readonly planning.
One Engineer stays parked at sequential owner checkpoints through draft, implementation, cleanup and required documentation.
Explicit role bindings and independent worktrees can require separate workers.
The same worker corrects refused fields and settled local errors.
No product writes before overall and assignment baselines.
A blocked route dispatches no edits.
Join the native original and recheck candidate identity before accepting or integrating its result.
The route owns tasks, write paths, dependencies and supporting reads; fixed cases and runner inputs belong to the owner, not the implementation scope.

Anchors: `src/service/workflows/engineer.ts#EngineerSession`, `src/route-session.ts#RouteSession`, `src/service/workflows/planner.ts#planRoute`, `src/service/workflow-controller.ts#decodeRoutePlan`, `src/service/workflows/acceptance.ts#prepareAcceptance`

### Integration requires an observed assignment result

Only ready, disjoint assignments can run together, in detached worktrees based on the integration checkpoint.
Compare a child's checked source again after committing and before picking it onto the candidate.
A direct working copy runs sequentially.
After any failure join outstanding children, preserving their real outcomes.

Anchors: `src/service/workflows/planner.ts#integrateChild`, `src/service/workflows/verifier.ts#checkAssignment`, `test/workflow-assignments.test.ts`

### Progress is not authority

Understand and Agree happen before execution.
An admitted run records Prepare, Implement, Finish and Deliver as milestones; transient phases such as recovery must not move progress back or hide the point of failure.
Do not infer missing milestones from partial step pages.
Only evidence for the final candidate authorizes landing, never a stage label, model report or completed step count.

Anchors: `src/service/contracts/workflow.ts#deliveryStages`, `src/service/workflows.ts#finishCandidate`, `web/src/components/workspace/WorkflowPanel.tsx#workflowStages`, `test/web/workflow.test.tsx`
