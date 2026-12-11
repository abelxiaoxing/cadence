# Checks, recovery and review

Version 6 binds real test evidence in the [delivery contract](workflow-v6-delivery.md).
Review cycles, verdicts and waivers below describe historical version 5 runs.
Cause-based triage and investigation freshness also apply to current runs.

## Verification stages and evidence reuse

### A source recheck shares the slow-gate pre-review slot; it never grants acceptance

Kind: contract

Why: Fast failure consumes repair attribution, not the pending recheck keyed to workspace, rejecting review and open source cycle.
After check-only repair, seal and run fast again on the new candidate.
With applicable non-waived fast and heavy checks and ≥180 s observed heavy time, recheck independently between fast and heavy on the same seal.
Include sibling checks, guard the source digest and fold any owed C0 pre-review into this slot without repeating fast.
A blocker leaves heavy not-run; a clear recheck neither closes families nor replaces final review.
After the candidate fence, both slots retain source-matched pointers for repair, not closure credit.

Anchors: `src/service/workflow-triage.ts#shouldRunStage4PreReview`, `src/service/workflows/verifier.ts#recurrenceRepair`, `src/service/workflows/verifier.ts#candidateChecks`

Source: this delivery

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

Why: Diagnosis and route planning require `cadence_recovery` and `cadence_route`; review prefers `cadence_review` and otherwise requires an unambiguous decision in the complete selected message, not a display excerpt.
`WorkflowTranscript.submission(tool)` retains the structured result beyond transcript bounds, but a later effectful tool invalidates it; review refuses empty rejections and duplicate issue IDs.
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

### The rejecting review selects the repair brief, not every failure step

Kind: contract

Why: Direct and diagnosed repairs get the rejecting review's open cases at dispatch, not via the recovery decision.
Group only by explicit source; passing steps give check failures no source.
Reserve the first review, candidate and case refs before budgeting evidence and closure conditions; point to sanitized cases in run scratch on overflow, never private history.
Request the shared rule and an adjacent or reverse case, not a new command; clipped or untested claims stay unverified.

Anchors: `src/service/workflow-review-ledger.ts#briefForRepair`, `src/service/workflow-controller.ts#reviewRepairInstructions`, `src/service/workflows/verifier.ts#reviewHandoff`

Source: this delivery

### Case receipts are not family confirmation

Kind: contract

Why: Independent receipts cite cases by ref, never on bytes where they failed.
Returning to failed bytes restores the case.
Text blockers, including sanitized fallbacks, get owner refs, not inferred sources or scope.
Approval and family declarations supply no receipts; a fully receipted family still needs confirmation.

Anchors: `src/service/workflow-review-reconciliation.ts#reconcileReview`

Source: this delivery

### One rule-wide handoff per open source cycle

Kind: contract

Why: After repair targets all open families of an explicit source, replacement needs different bytes, independent receipts for all old open cases and only new findings.
Match IDs, aliases, known observations and failed bytes across delivery history; renames keep attempts.
Compare failure evidence only for pre-review cycle members, including confirmed siblings.
Receipts cannot fill gaps; gaps from ended cycles do not carry forward.
Replacement shares the multi-family audit without extra diagnosis.
Log triggers apart from cases handed to a started repair or diagnosis.
Replacement can also reopen a family.
Replan on reopen or two stalled targeted repairs; sibling fixes do not count.
The cycle ends when all families close.

Anchors: `src/service/workflow-review-ledger.ts#recordReview`, `src/service/workflows/verifier.ts#visibleAudits`, `src/service/workflow-review-ledger.ts#recordAuditHandoff`

Source: this delivery

### Deviations require independent Agent review confirmation and never silence all checks

Kind: contract

Why: V5 `policy.strictAcceptance` forbids deviations and waivers; recovery stops at a deviation-only floor.
Otherwise a recorded deviation can waive a named check, but it still runs: failures stay visible and acceptance records `waived`.
Waiving all checks precludes acceptance.
Independent Agent review must confirm each deviation is necessary and minimal via `cadence_review` or the complete selected message, never a clipped preview.
Automatic acceptance never sets `humanReviewed: true`.

Anchors: `src/service/workflows/store.ts#deviationBrief`, `src/service/workflows/runner.ts#reviewReply`, `src/service/workflows/verifier.ts#strictAcceptance`, `test/workflow-verification.test.ts#still runs waived checks`

Source: internalized from engineering/checks-review.md, 2026-11-22
