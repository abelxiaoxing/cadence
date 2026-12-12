# Checks and recovery

## Evidence

### Every required obligation needs a matching receipt

The owner binds every integrated case to approved outcomes before editing.
New behavior needs an observed assertion failure; preservation requires a green named baseline.
A focused command can record a nonzero baseline, never a nonzero final result.
Each initial assignment also has required cases.
Changing the route does not edit this baseline.
Only missing inputs can be authored; an empty author scope skips the model call.
Runner manifests compare the selected scripts, allowing only narrowly equivalent direct Node entry points; the owner records wiring changes separately.

Anchors: `src/service/workflow-acceptance.ts#bindOutcomes`, `src/service/workflows/acceptance.ts#prepareAcceptance`, `src/service/workflows/planner.ts#planRoute`, `test/workflow-obligations.test.ts`

### Mixed baselines need explicit, independent cases

A planner can fill an unused optional `red` field with a blank string.
Normalize that to absence before SDK coercion and again when decoding the retained route; never invent a failure marker or trim a nonblank substring.
Absence requires a passing baseline and cannot prove a new behavior.
With multiple tasks, an integrated case must not reuse an assignment’s file and full test name.
Report all repeated integrated row indices together: each refusal costs a full route resubmission.

Anchors: `src/route-session.ts#routeAssertion`, `src/worker-toolkit.ts#prepareRouteArguments`, `src/service/workflow-acceptance.ts#decodeRequired`, `test/route-session.test.ts#corrects ten copied cases`

### Check the candidate that will be delivered

A process exit alone cannot prove a named case.
Compatible cases can share a runner invocation; every name must appear exactly once and satisfy the expected outcome.
A check step belongs to one execution, candidate and revision; repository gates match by command, working directory, tier and timeout, not position or display name.
The behavior checkpoint runs required cases and fast gates before the single cleanup and any knowledge edits.
The final candidate needs all gates, even if an unchanged checkpoint supplies some receipts.
An overlapping delivery still in the branch adds its own fixed obligations, not just repository commands.
A group proves each member on the one tip that lands.

Anchors: `src/service/workflows/verifier.ts#verifyCandidate`, `src/service/workflows/acceptance.ts#assertAcceptanceSteps`, `src/service/workflows/merge.ts#overlappingDeliveries`, `src/service/workflows/lander.ts#landGroup`, `test/workflow-test-landing.test.ts`

## Recovery

### Recover only a settled failure

Use `DirectCheckRepair` for localized in-scope failures; escalate ambiguous failures and recurrence to readonly diagnosis.
`RecoveryKernel` validates the response and records scope expansion before dispatch; concurrently held files, fixed inputs and user edits remain protected.
A replan may replace queued tasks, never lower an obligation or authorize a waiver.
Uncertain process closure cannot grant another execution.
Review verdicts and ledgers are historical, never inputs to current execution.

Anchors: `src/service/workflow-triage.ts#triageCheckFailure`, `src/service/workflow-controller.ts#decodeRecoveryDecision`, `src/service/workflows/recovery.ts#decisionGuard`, `test/workflow-recovery-gate.test.ts`, `test/workflow-revision.test.ts`

### Handoff is not approval

`EvidenceLedger` hashes cited refs and dependencies: unchanged blobs can reuse locating facts, but behavioral facts need rechecking after relevant changes or unknown dependencies.
Implementation observations are unverified; only those entries can be rebound at sealing.
`owner-context.json` keeps settled work summaries for subsequent recovery without repeating discovery.

Anchors: `src/evidence-handoff.ts#decodeEvidenceClaims`, `src/service/workflow-evidence.ts#EvidenceLedger`, `src/service/workflows/store.ts#recordOwnerWork`, `test/workflow-evidence-handoff.test.ts`
