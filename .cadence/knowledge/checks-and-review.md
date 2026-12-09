# Checks, recovery, review and scratch ownership

## Verification stages and evidence reuse

### Stage 4 pre-review runs only on slow heavy gates; otherwise checks run first

Kind: contract

Why: `shouldRunStage4PreReview` runs Stage 4 pre-review only when fast and heavy checks both exist and observed heavy timing >= `HEAVY_PRE_REVIEW_MS` (180s); otherwise Stage 5 runs deterministic checks first on `C0` before review.
Zero-edit Stage 6 `learn()` reuses exact `C0` evidence when HEAD, tree, revision and source digest match; post-repair review receives prior failure excerpts separately to catch weakened tests.
No check ever runs in the user's checkout.

Anchors: `src/service/workflow-triage.ts#shouldRunStage4PreReview`, `src/service/workflows/verifier.ts#sealAndCheckC0`, `test/workflow-evidence-handoff.test.ts`

Source: internalized from engineering/checks-review.md, 2026-11-22

### A merged candidate is held to what landed beside it

Kind: contract

Why: A run takes its lane's `LandingLog` mark with its baseline; when it absorbs the branch, `siblingChecks` adds the checks of every delivery that landed since on a source file this delivery also changes (same command once, still an ancestor of the new base), and they gate the round like its own.
The review is told which files both changed and which a worker reconciled, and reads what the branch gained through the `changes` tool's `frontier` scope (`frontierBase..base`).
Paths a declared build writes do not count as overlap.

Anchors: `src/service/workflows/merge.ts#siblingChecks`, `src/service/merge-queue.ts#LandingLog`, `src/service/workflows/verifier.ts#frontierBrief`, `src/change-tools.ts#createChangeTools`, `test/merge-queue-delivery.test.ts`

Source: this delivery, 2026-11-24

### Cause-based failure triage and settled cleanup gate recovery

Kind: pitfall

Why: `triageCheckFailure` routes settled nonzero failures whose localized paths stay inside approved scope straight to `DirectCheckRepair` (including `heavy` gates), while out-of-scope files, unlocalized heavy failures, and settled timeouts escalate to diagnosis.
Nonzero worker exits require settled cleanup diagnostics, and timed-out shell checks recover only once POSIX process groups settle (`ESRCH`); unsettled closures never replay.

Anchors: `src/service/workflow-triage.ts#triageCheckFailure`, `src/subagent-process.ts#runProcess`, `src/service/workflows/verifier.ts#throwFailedChecks`, `test/workflow-evidence-handoff.test.ts`

Source: internalized from engineering/checks-review.md, 2026-11-22

## Adaptive recovery, deviations and review verdicts

### Structured submissions arrive through tools and are decoded strictly

Kind: contract

Why: Diagnosis submits through `cadence_recovery`, route planning through `cadence_route`, and review through `cadence_review` (which refuses rejecting verdicts with empty `blockingIssues` or duplicate issue IDs); `WorkflowTranscript.submission(tool)` retains the latest successful tool result beyond transcript bounds.
`decodeRecoveryDecision` and `decodeRoutePlan` enforce closed objects via `parseWireJson`; `RecoveryKernel` validates `record()` atomically inside its bounded objection loop.

Anchors: `src/service/workflow-controller.ts#decodeRecoveryDecision`, `src/service/workflow-report.ts#WorkflowTranscript`, `test/workflow-controller.test.ts`, `test/workflow-revision.test.ts`, `test/worker-structure.test.mjs`

Source: engineering/checks-review.md, updated 2026-11-26

### Structured evidence handoff and owner work context

Kind: contract

Why: `EvidenceLedger` (`runs/<id>/evidence.json`) hashes cited refs and `dependsOn`: identical blobs reuse `locator` facts, while `behavior` facts recheck if refs, delta callers/inputs/tests, `AGENTS.md`, target base, or incomplete/unknown deps change.
Implementer `observations` reject approval verdicts (`decodeEvidenceClaims`) and stay unverified; `bindCandidate` rebinds only implementer observations.
`owner-context.json` accumulates `repair-*` entries chronologically so repairs continue without full rediscovery; sequential `cadence_recovery.work` defaults to one cohesive repair item.

Anchors: `src/evidence-handoff.ts#decodeEvidenceClaims`, `src/service/workflow-evidence.ts#EvidenceLedger`, `src/service/workflows/store.ts#recordOwnerWork`, `test/workflow-evidence-handoff.test.ts`

Source: this delivery, 2026-12-03

### Distinguish a stalled repair from new cases under the same requirement

Kind: contract

Why: `verifiedCases` cites previously open case IDs and current candidate evidence.
After a targeted repair, verifying all prior cases on a different candidate while finding distinct new ones advances that family's repair fingerprint, not its failure count; multiple distinct open families hitting one explicit acceptance source after repair trigger `auditSources` diagnosis.
Omission, a renamed issue, or a green check alone never establishes progress; widening scope at the repair floor does not spend an architectural attempt, nor does fixing a sibling alongside an escalated family.

Anchors: `src/service/workflow-review-ledger.ts#recordReview`, `src/service/workflow-controller.ts#VerificationGate`, `test/workflow-review-ledger.test.ts`, `test/workflow-evidence-handoff.test.ts`

### Deviations require independent Agent review confirmation and never silence all checks

Kind: contract

Why: V5 `policy.strictAcceptance` refuses every deviation at the owner, stops at a deviation-only recovery floor, and never sets a check aside.
Otherwise a declared check is set aside only by a recorded deviation naming it (`waived` in the acceptance record); it still runs and shows as failed, and a candidate whose every check was set aside is never accepted.
Automatic review must confirm each deviation is necessary and minimal.
The verdict comes from `cadence_review` or the retained complete selected message, never a clipped preview; neither is human review.

Anchors: `src/service/workflows/store.ts#deviationBrief`, `src/service/workflows/runner.ts#reviewSubmitted`, `src/service/workflows/verifier.ts#throwFailedChecks`, `src/service/contracts/workflow.ts#WORKFLOW_DEVIATIONS`

Source: internalized from engineering/checks-review.md, 2026-11-22

## Owner-managed temporary scratch environment

### RunEnvironment owns workspace-specific TMPDIR pools and never sweeps foreign roots

Kind: contract

Why: Admitted deliveries lazily allocate random `0700` workspace scratch directories under `<stateHome>/cadence-tmp-v1/` on the workspace's disk filesystem and inject `TMPDIR`/`TEMP`/`TMP` into workers, checks and Git commands.
Only completed work with confirmed settlement unlinks its own identity-checked roots; failure, cancellation or uncertain closure retains them, and unsuitable state-homes fail concretely without falling back to `/tmp` or `$HOME`.

Anchors: `src/service/run-environment.ts#RUN_TEMP_DIRECTORY`, `test/run-environment.test.ts`, `test/workflow-lifecycle.test.ts`

Source: internalized from engineering/checks-review.md, 2026-11-22
