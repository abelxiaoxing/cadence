# Project knowledge

## Routes

- `src/index.ts`, `src/service/`, `package.json`, `agents/` -> `.cadence/knowledge/architecture-packaging.md` - SDK isolation, release, pins
- `src/service/workflows.ts`, `src/service/workflows/`, `src/service/workflow-git.ts`, `src/service/workflow-links.ts`, `src/service/workflow-acceptance.ts` -> `.cadence/knowledge/workflow-v6-delivery.md` - tests, planning, links
- `src/service/workflow-landing.ts`, `src/service/workflow-derived.ts`, `src/service/workflows/lander.ts`, `src/service/workflows/carryover.ts` -> `.cadence/knowledge/landing-and-conflicts.md` - WIP carryover
- `src/service/workflows/verifier.ts`, `src/evidence-handoff.ts`, `src/service/workflow-delivery.ts`, `src/service/workflow-controller.ts`, `src/service/workflow-evidence.ts`, `src/service/workflow-triage.ts`, `src/service/workflow-review-ledger.ts`, `src/service/workflow-review-reconciliation.ts` -> `.cadence/knowledge/checks-and-review.md` - triage, evidence, case receipts
- `src/service/gateway.ts`, `src/service/checkout-gate.ts`, `src/service/merge-queue.ts`, `src/service/host-capacity.ts`, `src/service/self-heal.ts` -> `.cadence/knowledge/lifetimes-and-recovery.md` - prepare, gate, queue, load
- `src/worker-toolkit.ts`, `src/worker-tools.ts`, `src/research-tools.ts`, `src/change-tools.ts`, `src/sdk-worker-entry.ts` -> `.cadence/knowledge/worker-tools-and-sdk.md` - tools, settings, cancel
- `src/worker-capture.ts`, `src/service/pi-sessions.ts`, `src/service/conversation-records.ts`, `src/service/workflow-report.ts` -> `.cadence/knowledge/history-and-redaction.md` - Pi sessions
- `src/coordinator-context.ts`, `src/cadence-mode.ts`, `src/native-command-input.ts`, `src/service/conversation-workflow.ts`, `web/src/components/workspace/chat/plan-disclosure.ts` -> `.cadence/knowledge/coordinator-and-clients.md` - Send, memory, consent, panel
- `web/src/components/workspace`, `web/src/client/`, `web/src/rich/stream-markdown.ts`, `web/src/i18n/zh.ts` -> `.cadence/knowledge/browser-shell.md` - Send lifetimes, copy
- `web/src/components/workspace/WorkspaceNotice.tsx`, `web/src/app/AppStatusBar.tsx`, `web/src/client/project-route.ts`, `web/src/client/use-conversation-history.ts` -> `.cadence/knowledge/browser-status-and-history.md` - status, sign-in, paging
- `src/service/knowledge-store.ts`, `src/service/project-knowledge.ts`, `src/service/investigations.ts` -> `.cadence/knowledge/project-knowledge-store.md` - limits, investigations, Stage 6
- `src/worker-public.ts`, `src/worker-model.ts`, `src/service/contracts/workflow.ts` -> `.cadence/knowledge/resource-ceilings.md` - no deadlines, storage floor
- `src/service/run-environment.ts`, `scripts/verify.mjs`, `scripts/build-web.mjs`, `scripts/tsc-check.mjs`, `test/no-fsync.mjs` -> `.cadence/knowledge/verification-and-builds.md` - verify, TMPDIR, web builds, slow tags
- `test/` -> `.cadence/knowledge/regression-owners.md` - suite ownership
- `provenance/webui-reuse.json`, `provenance/package-members.json`, `scripts/sync-provenance.mjs`, `.cadence/derived.json` -> `.cadence/knowledge/provenance-pins.md` - hashes and membership
- `test/research-tools.test.mjs`, `test/service-autostart.test.ts` -> `.cadence/knowledge/controlled-fixtures.md` - long socket paths, cgroups
- `test/web/workspace-states.test.tsx` -> `.cadence/knowledge/web-test-fixtures.md` - mock catalog versions: UUID v4
- `web/src/optical-tokens.css`, `web/src/styles.css`, `web/src/styles`, `web/src/timeline`, `test/web/theme.test.tsx` -> `.cadence/knowledge/web-theme-tokens.md` - source vs shipped CSS, swatches
- `src/service/http.ts`, `src/service/auth.ts`, `src/service/auth-form.ts` -> `docs/remote-access.md#Explicit Personal HTTPS Access` - login and redirects
- `web/src/components/workspace/WorkflowPanel.tsx`, `web/src/components/workspace/CadenceModeButton.tsx` -> `docs/conversation-mode.md#Restore a saved plan without sending a message` - deferred mode, plan approval
- `provenance/bundled-notices.json`, `licenses/` -> `docs/reuse-and-distribution.md#Emitted licenses` - package notices
