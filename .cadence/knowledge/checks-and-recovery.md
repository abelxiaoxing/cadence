# Checks and recovery

## Evidence

### Every required obligation needs a matching receipt

The owner binds every integrated case to approved outcomes before editing.
New behavior needs an observed assertion failure; preservation requires a green named baseline.
A focused command can record a nonzero baseline, never a nonzero final result.
Replanning preserves the original assignment baselines.
Skip authoring when no inputs are missing.
Allow only equivalent direct Node script spellings; record wiring changes separately.
Hash literal CLI entries even in private copies, using the executing worktree's confirmed links for every member and rejecting escapes.

Anchors: `src/service/workflow-acceptance.ts#bindOutcomes`, `src/service/workflow-acceptance.ts#dependencyEntry`, `src/service/workflows/acceptance.ts#prepareAcceptance`, `test/workflow-test-acceptance.test.ts`, `test/workflow-obligations.test.ts`

### Project commands can supply real named case evidence

`runner: project` requires an approved fast command and a fixed test file.
A fresh report path is private to each invocation, not a reusable workspace artifact.
The owner observes exact suite, name, assertion and process exit just as for the native adapters.
A plain command receipt is never a behavioral proof, and a report-producing observation cannot substitute for the same gate run without reporting enabled.

Anchors: `src/service/workflows/acceptance.ts#runRequired`, `src/service/workflow-acceptance.ts#caseOutcome`, `test/workflow-obligations.test.ts`

### Run draft checks before committing to the bytes

A valid red or green test can still fail formatting or strict typing, and a frozen test cannot be repaired later.
Bind local test tools at publication only; revalidation cannot discover new ones.
The shell-free author can correct draft errors only within the missing-file scope.
Only the formatter may edit new test sources, never fixtures or reused files.
Run the project compiler for the matching tests, including tests outside a runner config's directory.
Freeze the resulting bytes for the real baseline; draft checks are not case or final gate receipts.

Anchors: `src/service/workflows/test-draft.ts#draftChecks`, `src/service/workflows/verifier.ts#prepareDraft`, `test/workflow-planning.test.ts`, `test/workflow-obligations.test.ts`

### Mixed baselines need explicit, independent cases

A planner can fill an unused optional `red` field with a blank string.
Normalize that to absence before SDK coercion and again when decoding the retained route; never invent a failure marker or trim a nonblank substring.
Absence requires a passing baseline and cannot prove a new behavior.
A Node case's `tsconfig` belongs to fixed inputs, not to the Vitest `config` flag; reject other nonempty Node runner configs.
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

### Select diagnostics before budgeting model evidence

Triage and recovery share a projection of the recorded check, not its status preview.
Remove nonblocking diagnostic blocks, not individual hint lines attached to an error.
Preserve warning-only failures, strict warning policies, missing-diagnostic notices and unrecognized output.
Prefer failures over successful step headers even when the latter alone would fill the prompt.
Never use the excerpt to compute a receipt or failure fingerprint, change a native outcome, rewrite history or repeat a command.

Anchors: `src/service/workflow-diagnostics.ts#blockingDiagnostics`, `src/service/workflow-result.ts#formatStepEvidence`, `src/service/workflows/verifier.ts#settleAttempt`, `test/workflow-evidence.test.ts`, `test/workflow-recovery-regressions.test.ts`

### Recover only a settled failure

Use `DirectCheckRepair` for localized in-scope failures; escalate ambiguous failures and recurrence to readonly diagnosis.
`RecoveryKernel` validates the response and records scope expansion before dispatch; concurrently held files, fixed inputs and user edits remain protected.
A replan may replace queued tasks, never lower an obligation or authorize a waiver.
Uncertain process closure cannot grant another execution.
Review verdicts and ledgers are historical, never inputs to current execution.

Anchors: `src/service/workflow-triage.ts#triageCheckFailure`, `src/service/workflow-controller.ts#decodeRecoveryDecision`, `src/service/workflows/recovery.ts#decisionGuard`, `test/workflow-recovery-gate.test.ts`, `test/workflow-revision.test.ts`

### Handoff is not approval

`owner-context.json` pairs concise worker summaries with each assignment's observed file delta, never the run-wide union of delivered paths.
Actual upstream commits and owner checks remain authoritative.
Old model observations are not revived as proof.

Anchors: `src/service/workflows/verifier.ts#scoped`, `src/service/workflows/store.ts#recordOwnerWork`, `test/workflow-evidence-handoff.test.ts`
