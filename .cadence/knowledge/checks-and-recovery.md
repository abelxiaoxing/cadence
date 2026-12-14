# Checks and recovery

## Owner witnesses

### The approval binds the executable

Project `testFile` is an argv array, not model input or a shell command.
Resolve it on publication only; replace `{file}`, `{dir}` and `{stem}` relative to the executing project directory without splitting arguments.
Pin local entries, referenced package scripts and runner configuration before the Engineer starts.
Use only confirmed links for private dependency copies and refuse paths that escape their roots.

Anchors: `src/service/contracts/workflow.ts#decodeTestFile`, `src/service/workflows/queries.ts#publishProposal`, `src/service/workflow-acceptance.ts#runnerInputs`, `test/workflow-planning.test.ts`

### Two reports for behavior, one for command work

At baseline compare the working delta, not the model's description, and accept only the reported tests and fixtures.
Check newly added lines for focus and skip markers, including extensions to existing tests.
Observe red without committing, then keep SHA-256 identities through implementation, replay and landing.
Use the approved fast checks when there is no per-file command; the final gate must include them.
This is a process witness, not a framework parser or proof of individual assertion semantics.
Expected red never changes the native failure status.
Historical named-case receipts retain their original meaning.

Anchors: `src/service/workflows/acceptance.ts#freezeDraft`, `src/service/workflows/acceptance.ts#observeRed`, `src/service/workflow-acceptance.ts#freezeInputs`, `test/workflow-test-acceptance.test.ts`, `test/workflow-delivery.test.ts`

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

A checkpoint is a separately settled step while the original worker is waiting at its report tool.
Send only settled failed-step evidence back to that session, prioritizing blocking diagnostics before clipping.
Stop unchanged inputs, repeated failure or exhausted feedback without scheduling another unchanged check.
A fresh Engineer can repair a combined failure, exhausted single assignment or confirmed clean crash once; marked textual replay conflicts have their own one-shot reconciliation.
Never replay setup, cancellation, uncertain closure, authentication loss or a model retry failure as a fresh attempt.

Anchors: `src/service/workflows/engineer.ts#MAX_WARM_FEEDBACK_ROUNDS`, `src/service/workflows/recovery.ts#claimRepair`, `src/service/workflows/runner.ts#checkpoint`, `src/service/workflow-result.ts#formatStepEvidence`, `test/engineer-session.test.ts`, `test/workflow-recovery-regressions.test.ts`
