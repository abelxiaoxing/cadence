# Checks and recovery

## Owner witnesses

### The approval binds the executable

Project `testFile` and `testFiles` are argv arrays, not model input or shell commands.
Select batch first at publication only; expand paths relative to the project without splitting arguments.
Pin local entries, referenced package scripts and runner configuration before the Engineer starts.
`runnerInputs` binds additional project-declared checkout paths including absence; do not infer whole mixed-purpose manifests from their names.
An installed entry needs a real dependency directory or the owner's confirmed link.
Validate effective commands after project binding and at admission: each behavior needs a template or fast check, each preserve needs an explicit precondition.
Never promote final gates to preconditions.

Anchors: `src/service/contracts/workflow.ts#decodeTestFile`, `src/service/workflows/queries.ts#publishProposal`, `src/service/workflow-acceptance.ts#runnerInputs`, `test/workflow-planning.test.ts`

### Two reports for behavior, one for command work

At baseline compare the working delta, not the model's description, and accept only the reported tests and fixtures.
Check newly added lines for focus and skip markers, including extensions to existing tests.
Observe red without committing, then keep SHA-256 identities through implementation, replay and landing.
Use the approved fast checks when there is no per-file command; the final gate must include them.
This is a process witness, not a framework parser or proof of individual assertion semantics.
`requireTestCommand` stops on runner unavailability before marking red or requesting repair.
Expected red never changes the native failure status.
Historical named-case receipts retain their original meaning.

Anchors: `src/service/workflows/acceptance.ts#freezeDraft`, `src/service/workflows/acceptance.ts#observeRed`, `src/service/workflow-acceptance.ts#freezeInputs`, `test/workflow-test-acceptance.test.ts`, `test/workflow-delivery.test.ts`

### A continuation inherits work, not execution authority

Only settled, unmerged failed/canceled single-Engineer local deliveries qualify.
Require new approval retaining every term and gate on each hop.
Validate the joined worker's blocked `defect` against frozen hashes and bytes before saving `defect.json`; bad advice must not invalidate the seed.
Only initial publication defaults to this suggestion; allow `amendment: "unchanged"` or exact alternatives.
Absence in a published plan binds unchanged inputs, even on revalidation.
Bind unique non-overlapping UTF-8 replacements, reasons, source agreement, baseline and manifest.
Recheck at grant, admission, start and both restoration stages.
Settlement reports a safe refusal before listing changed files; retained diagnostics do not confer eligibility.

Anchors: `src/service/workflow-seed.ts#sourceAgreement`, `src/service/workflow-acceptance.ts#amendedTest`, `src/service/workflows/engineer.ts#EngineerSession`, `test/workflow-continuation.test.ts`

### Restore only after an independent red witness

Check ownership, repository, detached HEAD and actual replay parent; without a recorded parent require HEAD at the initial target.
Classify the settled delta again at publication; `changes.json` is diagnostic only.
Behavior rejects tests/fixtures outside the frozen set; command and preserve restore them as ordinary work.
Check the original runner against its baseline and extra gates against the delta, including referenced package scripts at the recorded parent.
Reject malformed or non-object package manifests on script lookup without quoting parser errors.
After one setup in the normal candidate, pin the runner, apply approved tests, witness red and freeze for behavior, then restore implementation and verify inputs before the Engineer starts.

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
