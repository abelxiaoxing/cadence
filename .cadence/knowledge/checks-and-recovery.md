# Checks and recovery

## Owner witnesses

### Admission binds the executable

Project `testFile` and `testFiles` are argv arrays, not model input or shell commands.
Select batch first at admission only; expand paths relative to the project without splitting arguments.
Pin local entries, referenced package scripts and runner configuration before the Engineer starts.
`runnerInputs` binds additional project-declared checkout paths including absence; do not infer whole mixed-purpose manifests from their names.
An installed entry needs a real dependency directory or the owner's confirmed link.
Require at least one final check and an explicit precondition for any `preserve` outcome.
Only `baselineChecks` run after setup and before editing; never promote final gates to preconditions.

Anchors: `src/service/contracts/workflow.ts#decodeTestFile`, `src/service/workflows/queries.ts#assertExecutableAcceptance`, `src/service/workflow-acceptance.ts#runnerInputs`, `test/workflow-planning.test.ts`

### Candidate hashes bind a verification attempt, not an editing phase

The Engineer edits code, tests, helpers and fixtures together within scope.
The owner rejects empty changed tests and new focus/skip markers, pins declared executable tests (not helpers or fixtures) and runs them through the configured runner plus all gates.
Failed rounds clear candidate hashes, not test obligations.
Warm and fresh repairs keep surviving tests and require a distinct, newly declared executable replacement for each removed path.
Only new declarations need write permission.
Prior tests locked by a later task remain immutable and still participate in fresh verification.

Anchors: `src/service/workflow-acceptance.ts#executableTestPath`, `src/service/workflows/acceptance.ts#prepareCandidate`, `src/service/workflows/acceptance.ts#runDeclaredTests`, `src/service/workflows/recovery.ts#runEngineer`, `test/workflow-candidate.test.ts`

### A continuation inherits work, not execution authority

Only settled, unmerged failed/canceled single-Engineer local deliveries qualify.
A new agreement must retain every term and gate on each hop.
Never continue a historical strict test-first agreement.
Bind the source agreement, acceptance digest, replay parent and manifest; recheck ownership, repository and detached HEAD before restoring.
Without a recorded parent require HEAD at the initial target.
Classify the settled delta again at admission; `changes.json` is diagnostic only.
Check the original runner against its baseline and extra gates against the delta, including referenced package scripts at the recorded parent.
Restore tests, helpers, fixtures and code together in a fresh worktree, retaining test obligations without pinning old bytes.

Anchors: `src/service/workflow-seed.ts#observeContinuationSeed`, `src/service/workflows/continuation.ts#restoreContinuation`, `test/workflow-continuation.test.ts`, `test/workflow-continuation-delivery.test.ts`

### One batch can discharge several file obligations

Require a fresh, exact-set report, nonempty passes for every requested file and a successful exit from the original process; the disk record alone is never acceptance authority.

Anchors: `src/service/workflows/batch.ts#validateWitness`, `src/service/workflows/acceptance.ts#assertAcceptanceSteps`, `scripts/test-files.mjs`, `test/workflow-delivery.test.ts`

### Control the candidate, not the model's verdict

The Engineer reviews and documents work before reporting completion.
Seal the candidate before tests, knowledge lint and all fast, integration and heavy gates (evaluating `outputAssertions` `mustMatch`/`mustNotMatch`; child worktrees skip `scope: "integration-only"` checks while Phase 2 runs all gates).
Only live receipts for that candidate count.
After the original worker closes, Finalize confirms tip, inputs, scope and revision without editing or rerunning checks.
Report unexpected paths; never ignore or delete them automatically.
Only attributable, in-scope changes in a controlled workspace allow repair feedback.
On replay or grouped tips, rerun every member's tests and each distinct gate in its directory.

Anchors: `src/service/workflows/verifier.ts#verifyCandidate`, `src/service/workflows/verifier.ts#finalize`, `src/service/workflows/runner.ts#evaluateOutputAssertions`, `src/service/workflows/lander.ts#landGroup`, `test/workflow-test-landing.test.ts`

### Write-scope guard, protected tests and independent Verifier

Check per-task `writeScope` against `git diff` before acceptance and integration; repeated violations escalate.
Locked `protectedTestPaths` cannot change without an audited `amend-spec`; unresolved disputes escalate.
Red probes require argv, the expected exit and matching output; ambiguous failures prove nothing.
After Phase 2 gates, a fresh readonly Verifier checks contract, diff and logs via `cadence_verdict` (one retry on a clean missing submission) with bounded repair (`maxVerifierRepairs`).
An unchanged `verifierRepair` retains verified acceptance for re-review without rerunning checks; any edit re-seals and re-verifies.

Anchors: `src/service/workflows/write-scope-guard.ts#evaluateWriteScope`, `src/service/workflows/protected-tests.ts#lockProtectedTests`, `src/service/workflows/independent-verifier.ts#verifyWithIndependentReviewer`, `src/service/workflows/recovery.ts#runEngineer`, `test/protected-tests-verifier.test.ts`

### Visual evidence belongs to the existing independent review

Only active milestone acceptance declares local review paths.
The pinned verifier checks image support, prices and direct local HTTP before inference.
Its guarded read binds source bytes to decoded previews, matching the current batch, call IDs and image blocks in Pi's HTTP encoding to a successful transport and assistant turn.
The owner rechecks file identity and supplies actual check IDs.
Missing evidence escalates; an observation is not a gate or human approval.
Replays and joint tips cannot inherit changed pixels.

Anchors: `src/worker-visual.ts#VisualReview`, `src/service/workflows/independent-verifier.ts#runIndependentVerifier`, `src/service/workflows/visual-evidence.ts#assertVisualLanding`, `test/visual-review.test.mjs`, `test/visual-review-process.test.mjs`

### Asset references are checkout observations, not copies

Resolve declared assets from the active contract, current checkout and exact Epic checkpoint pins.
Guard all declared paths before disposal, not only the bounded prompt sample.
A path or Git entry alone cannot prove recoverability of the on-disk bytes.
Retain the allocation on uncertainty; don't transfer unverified residue into a fresh checkout.

Anchors: `src/service/workflows/asset-declarations.ts#declaredAssets`, `src/service/workflows/asset-evidence.ts#guardAssetCleanup`, `src/service/workflow-delivery.ts#retainUntilRemoved`, `test/asset-evidence.test.ts`, `test/epic-pause-now-fault-injection.test.ts`

## Correction

### Bounded feedback uses one original launch

The report tool awaits owner feedback: checkpoint, failures, observed delta and prior authorized amendments.
Stop on unchanged inputs, repeated failure or exhausted feedback.
An implementation has one local replacement on confirmed clean crash or exhausted single-assignment feedback.
A child crash never advances sibling receipt revisions.
Combination and replay share one integration repair; marked textual conflicts have their own one-shot reconciliation.
A recovery launch earns no further local replacement.
Never replay setup, cancellation, uncertain closure, authentication loss or a model retry failure as a fresh attempt.

Anchors: `src/service/workflows/engineer.ts#MAX_WARM_FEEDBACK_ROUNDS`, `src/service/workflows/recovery.ts#claimRepair`, `src/service/workflows/runner.ts#checkpoint`, `src/service/workflow-result.ts#formatStepEvidence`, `test/engineer-session.test.ts`, `test/workflow-recovery-regressions.test.ts`
