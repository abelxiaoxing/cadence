# Project knowledge

## Routes

- `src/coordinator-status.ts` -> `.cadence/knowledge/runtime-reliability.md` - reliability
- `src/service/contracts/workflow.ts`, `src/service/workflows.ts`, `src/service/workflows/`, `src/service/workflow-links.ts`, `src/route-session.ts`, `agents/route-planner.md` -> `.cadence/knowledge/workflow-delivery.md` - delivery
- `src/service/workflow-acceptance.ts`, `src/service/workflows/acceptance.ts`, `src/service/workflows/verifier.ts`, `src/service/workflows/engineer.ts`, `src/service/workflows/recovery.ts`, `src/service/workflow-controller.ts`, `src/service/workflow-diagnostics.ts`, `src/service/workflow-result.ts` -> `.cadence/knowledge/checks-and-recovery.md` - evidence
- `src/service/workflow-git.ts`, `src/service/workflow-delivery.ts`, `src/service/workflow-landing.ts`, `src/service/workflow-derived.ts`, `src/service/workflows/merge.ts`, `src/service/workflows/lander.ts`, `src/service/workflows/carryover.ts` -> `.cadence/knowledge/landing-and-conflicts.md` - replay, WIP
- `src/service/knowledge-store.ts`, `src/service/project-knowledge.ts`, `src/service/investigations.ts`, `src/service/workflows/knowledge.ts` -> `.cadence/knowledge/project-knowledge-store.md` - knowledge
- `src/cadence-instructions.ts`, `src/coordinator-context.ts`, `src/coordinator-tools.ts`, `src/cadence-mode.ts`, `src/native-command-input.ts`, `src/service/conversation-workflow.ts`, `src/service/contracts/design.ts`, `web/src/components/workspace/chat/plan-disclosure.ts` -> `.cadence/knowledge/coordinator-and-clients.md` - consent
- `src/worker-session.ts`, `src/worker-toolkit.ts`, `src/worker-tools.ts`, `src/research-tools.ts`, `src/sdk-worker-entry.ts` -> `.cadence/knowledge/worker-tools-and-sdk.md` - tools
- `src/worker-capture.ts`, `src/service/pi-sessions.ts`, `src/service/conversation-records.ts`, `src/service/workflow-report.ts`, `src/service/workflows/store.ts` -> `.cadence/knowledge/history-and-redaction.md` - retained facts
- `src/service/gateway.ts`, `src/service/checkout-gate.ts`, `src/service/merge-queue.ts`, `src/service/host-capacity.ts`, `src/service/self-heal.ts` -> `.cadence/knowledge/lifetimes-and-recovery.md` - owner, queue
- `src/worker-public.ts`, `src/worker-model.ts`, `src/service/contracts/` -> `.cadence/knowledge/resource-ceilings.md` - bounds
- `web/src/components/workspace/`, `web/src/client/`, `web/src/transcript/`, `web/src/rich/`, `web/src/i18n/` -> `.cadence/knowledge/browser-shell.md` - chat
- `web/src/app/`, `web/src/layout/`, `web/src/navigation/time-groups.ts`, `web/src/client/activity.ts`, `web/src/client/project-route.ts`, `web/src/client/use-conversation-history.ts`, `web/src/components/workspace/WorkspaceNotice.tsx` -> `.cadence/knowledge/browser-status-and-history.md` - status
- `web/src/optical-tokens.css`, `web/src/styles.css`, `web/src/styles/`, `web/src/timeline/`, `test/web/theme.test.tsx` -> `.cadence/knowledge/web-theme-tokens.md` - CSS
- `src/service/run-environment.ts`, `scripts/`, `test/no-fsync.mjs` -> `.cadence/knowledge/verification-and-builds.md` - verify, temp
- `test/` -> `.cadence/knowledge/regression-owners.md` - coverage
- `test/research-tools.test.mjs`, `test/service-autostart.test.ts` -> `.cadence/knowledge/controlled-fixtures.md` - OS fixtures
- `test/web/`, `web/src/optics/prism-shader.ts` -> `.cadence/knowledge/web-test-fixtures.md` - web fixtures
- `provenance/`, `scripts/sync-provenance.mjs`, `.cadence/config.json` -> `.cadence/knowledge/provenance-pins.md` - digests
- `src/index.ts`, `src/service/`, `package.json`, `agents/` -> `.cadence/knowledge/architecture-packaging.md` - SDK
- `src/service/http.ts`, `src/service/auth.ts`, `src/service/auth-form.ts` -> `docs/remote-access.md#Explicit Personal HTTPS Access` - login
- `web/src/components/workspace/PlanCard.tsx`, `web/src/components/workspace/CadenceModeButton.tsx` -> `docs/conversation-mode.md#Restore a saved plan without sending a message` - revalidation
- `provenance/bundled-notices.json`, `licenses/` -> `docs/reuse-and-distribution.md#Emitted licenses` - notices
