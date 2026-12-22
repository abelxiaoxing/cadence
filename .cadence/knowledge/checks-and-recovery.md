# Checks and recovery

## Owner witnesses

### Admission binds the executable

Project `testFile` and `testFiles` are argv arrays, not model input or shell commands.
Select batch first at admission only; expand paths relative to the project without splitting arguments.
Pin local entries, referenced package scripts and runner configuration before the Engineer starts.
`runnerInputs` binds additional project-declared checkout paths including absence; do not infer whole mixed-purpose manifests from their names.
An installed entry needs a real dependency directory or the owner's confirmed link.
Validate effective commands after project binding: `red-green` behavior needs a template or fast check, `verify-green` needs at least one check, and `preserve` needs an explicit precondition.
Never promote final gates to preconditions.

Anchors: `src/service/contracts/workflow.ts#decodeTestFile`, `src/service/workflows/queries.ts#assertExecutableAcceptance`, `src/service/workflow-acceptance.ts#runnerInputs`, `test/workflow-planning.test.ts`

### Default verify-green vs strict red-green delivery

New deliveries default to `verify-green`: edit code and tests together.
The owner checks changed tests for empty files and focus/skip markers, pins declared executable tests (not helpers/fixtures) and runs them plus all gates.
Failed rounds clear candidate hashes, not test obligations.
Warm and fresh repairs keep surviving tests and require a distinct, newly declared executable replacement for each removed path.
`red-green` behavior (including historical agreements without a mode) freezes tests after red; completion reports cannot replace them.

Anchors: `src/service/contracts/workflow.ts#effectiveVerificationMode`, `src/service/workflow-acceptance.ts#executableTestPath`, `src/service/workflows/acceptance.ts#prepareVerifyGreenCandidate`, `src/service/workflows/recovery.ts#runEngineer`, `src/service/workflows/acceptance.ts#observeRed`, `test/workflow-verify-green.test.ts`

### A continuation inherits work, not execution authority

Only settled, unmerged failed/canceled single-Engineer local deliveries qualify.
A new agreement must retain every term and gate on each hop.
Validate the joined worker's blocked `defect` against frozen hashes and bytes before saving `defect.json`; bad advice must not invalidate the seed.
Only initial publication defaults to this suggestion; allow `amendment: "unchanged"` or exact alternatives.
No amendment means unchanged frozen inputs.
Bind unique non-overlapping UTF-8 replacements, reasons, source agreement, baseline and manifest.
Recheck at admission, start and both restoration stages.
Settlement reports a safe refusal before listing changed files; retained diagnostics do not confer eligibility.

Anchors: `src/service/workflow-seed.ts#sourceAgreement`, `src/service/workflow-acceptance.ts#amendedTest`, `src/service/workflows/engineer.ts#EngineerSession`, `test/workflow-continuation.test.ts`

### Restore according to the original verification mode

Check ownership, repository, detached HEAD and actual replay parent; without a recorded parent require HEAD at the initial target.
Classify the settled delta again at admission; `changes.json` is diagnostic only.
`red-green` behavior rejects tests/fixtures outside the frozen set, applies approved tests, witnesses red and freezes them before restoring implementation.
`verify-green`, `command`, and `preserve` restore tests, helpers, fixtures and code together without forcing red observation.
Check the baseline digest even when `verify-green` released all hashes; restore test paths without pinning old bytes.
Check the original runner against its baseline and extra gates against the delta, including referenced package scripts at the recorded parent.

Anchors: `src/service/workflow-seed.ts#observeContinuationSeed`, `src/service/workflows/continuation.ts#restoreContinuation`, `test/workflow-continuation-delivery.test.ts`

### One batch can discharge several file obligations

Mark expected red on first settlement only after validating the result.
A batch needs a fresh, exact-set report and a consistent exit before the original process can discharge multiple frozen file obligations; the disk record is never acceptance authority.

Anchors: `src/service/workflows/batch.ts#validateWitness`, `src/service/workflows/acceptance.ts#assertAcceptanceSteps`, `scripts/test-files.mjs`, `test/workflow-delivery.test.ts`

### Control the candidate, not the model's verdict

The Engineer reviews and documents its own work before submitting completed.
Seal the private candidate before running its tests, knowledge lint and all approved fast and heavy gates.
A passing observation is provisional until the original process settles and Finalize checks the same tip, tree inputs, scope and revision.
No post-check edit or redundant second verification is part of Finalize.
Replayed or combined tips need fresh tests for every member and every distinct gate in its correct directory.
Only live process receipts for this candidate count, not process metadata recovered from disk.

Anchors: `src/service/workflows/verifier.ts#verifyCandidate`, `src/service/workflows/verifier.ts#finalize`, `src/service/workflows/acceptance.ts#assertAcceptanceSteps`, `src/service/workflows/lander.ts#landGroup`, `test/workflow-test-landing.test.ts`

## Correction

### Bounded feedback uses one original launch

Checkpoints settle while the worker waits at its report tool.
Return only settled diagnostics, blockers first.
Stop on unchanged inputs, repeated failure or exhausted feedback.
An implementation has one local replacement on confirmed clean crash or exhausted single-assignment feedback.
A child crash never advances sibling receipt revisions.
Combination and replay share one integration repair; marked textual conflicts have their own one-shot reconciliation.
A recovery launch earns no further local replacement.
Never replay setup, cancellation, uncertain closure, authentication loss or a model retry failure as a fresh attempt.

Anchors: `src/service/workflows/engineer.ts#MAX_WARM_FEEDBACK_ROUNDS`, `src/service/workflows/recovery.ts#claimRepair`, `src/service/workflows/runner.ts#checkpoint`, `src/service/workflow-result.ts#formatStepEvidence`, `test/engineer-session.test.ts`, `test/workflow-recovery-regressions.test.ts`
