# Cadence

## Routes

- `src/coordinator-status.ts` `src/coordinator-deliver-normalize.ts` `src/worker-providers.ts` -> `.cadence/knowledge/runtime-reliability.md` - guard
- `src/service/contracts/workflow.ts` `src/service/workflows.ts` `src/service/workflows/` `src/service/workflow-links.ts` `src/route-session.ts` `agents/route-planner.md` -> `.cadence/knowledge/workflow-delivery.md` - epic
- `src/service/workflow-acceptance.ts` `src/service/workflow-seed.ts` `src/service/workflows/acceptance.ts` `src/service/workflows/verifier.ts` `src/service/workflows/engineer.ts` `src/service/workflows/recovery.ts` `src/service/workflow-controller.ts` `src/service/workflow-diagnostics.ts` `src/service/workflow-result.ts` -> `.cadence/knowledge/checks-and-recovery.md` - check
- `src/service/workflow-git.ts` `src/service/workflow-delivery.ts` `src/service/workflow-landing.ts` `src/service/workflow-derived.ts` `src/service/workflows/merge.ts` `src/service/workflows/lander.ts` `src/service/workflows/carryover.ts` -> `.cadence/knowledge/landing-and-conflicts.md` - land
- `src/service/knowledge-store.ts` `src/service/project-knowledge.ts` `src/service/investigations.ts` `src/service/workflows/knowledge.ts` -> `.cadence/knowledge/project-knowledge-store.md` - kb
- `src/cadence-instructions.ts` `src/coordinator-context.ts` `src/coordinator-tools.ts` `src/cadence-mode.ts` `src/native-workflow-summary.ts` `src/service/conversation-workflow.ts` `src/service/contracts/design.ts` -> `.cadence/knowledge/coordinator-and-clients.md` - mode
- `src/worker-session.ts` `src/worker-toolkit.ts` `src/worker-tools.ts` `src/tool-image-budget.ts` `src/research-tools.ts` `src/sdk-worker-entry.ts` -> `.cadence/knowledge/worker-tools-and-sdk.md` - tool
- `src/worker-capture.ts` `src/service/pi-sessions.ts` `src/service/conversation-records.ts` `src/service/workflow-report.ts` `src/service/workflows/store.ts` `src/service/workflows/reader.ts` -> `.cadence/knowledge/history-and-redaction.md` - log
- `src/worker-retry.ts` `src/service/gateway.ts` `src/service/checkout-gate.ts` `src/service/merge-queue.ts` `src/service/host-capacity.ts` `src/service/owner-control.ts` `src/service/self-heal.ts` -> `.cadence/knowledge/lifetimes-and-recovery.md` - host
- `src/worker-public.ts` `src/worker-model.ts` `src/worker-context.ts` `src/service/contracts/` -> `.cadence/knowledge/resource-ceilings.md` - cap
- `web/src/` -> `.cadence/knowledge/web-architecture.md` - web
- `web/src/components/workspace/` `web/src/client/` `web/src/transcript/` `web/src/rich/` `web/src/i18n/` -> `.cadence/knowledge/browser-shell.md` - ui
- `web/src/app/` `web/src/layout/` `web/src/navigation/` `web/src/client/activity.ts` -> `.cadence/knowledge/browser-status-and-history.md` - bar
- `src/service/workbench-stream.ts` `web/src/client/conversation-cache.ts` -> `.cadence/knowledge/browser-live.md` - sse
- `web/src/optical-tokens.css` `web/src/styles.css` `web/src/styles/` `web/src/timeline/` `test/web/theme.test.tsx` -> `.cadence/knowledge/web-theme-tokens.md` - css
- `src/service/run-environment.ts` `scripts/` `test/no-fsync.mjs` -> `.cadence/knowledge/verification-and-builds.md` - gate
- `test/` -> `.cadence/knowledge/regression-owners.md` - test
- `test/research-tools.test.mjs` `test/service-autostart.test.ts` -> `.cadence/knowledge/controlled-fixtures.md` - stub
- `test/web/` `web/src/optics/prism-shader.ts` -> `.cadence/knowledge/web-test-fixtures.md` - stub
- `provenance/` `scripts/sync-provenance.mjs` `.cadence/config.json` -> `.cadence/knowledge/provenance-pins.md` - pin
- `src/index.ts` `src/service/` `package.json` `agents/` -> `.cadence/knowledge/architecture-packaging.md` - pkg
- `src/service/http.ts` `src/service/auth.ts` `src/service/auth-form.ts` -> `docs/remote-access.md#Explicit Personal HTTPS Access` - auth
- `web/src/components/workspace/DesignCard.tsx` `web/src/components/workspace/CadenceModeButton.tsx` -> `docs/conversation-mode.md#Design alignment and direct delivery` - ui
- `provenance/bundled-notices.json` `licenses/` -> `docs/reuse-and-distribution.md#Emitted licenses` - oss
