# Regression Owners

## Core Workflow and Service Suites

### Test-based delivery

The generated owner fixture exercises scoped approval and model binding through real SDK workers.
The acceptance suite covers exact named results, protected inputs and mismatched receipts.
Delivery and landing fixtures run real checks in Git worktrees against cleanup edits, integrated behavior, moving targets, user edits and grouped member receipts.

Anchors: `test/service-workflow-context.test.ts`, `test/workflow-test-acceptance.test.ts`, `test/workflow-test-delivery.test.ts`, `test/workflow-test-landing.test.ts`

### Historical V5 planning, links, delivery and review

Kind: practice

Why: `renderDelivery` reviews the sealed candidate's default and per-surface overrides.
Compare heavy launches on identical bad bytes with and without slow-gate history.
After fast fails, trace the recheck through check-only repair to the candidate that passes fast.
The 32-source fixture checks the repair prompt and combined-tip receipt, not the preview.
Use ledger for omitted or reopened cases, worker-structure for display versus trusted receipts, and delivery-runtime for C0 reuse through landing.

Anchors: `test/workflow-delivery-runtime.test.ts#renderDelivery`, `test/workflow-review-ledger.test.ts#all prior cases need independent closure`, `test/worker-structure.test.mjs#cadence_review carries independent case closure evidence`, `test/workflow-v5-planning.test.ts`, `test/workflow-links.test.ts`, `test/merge-queue-delivery.test.ts`

Source: this delivery

### Gateway, owner lifetimes, self-heal and maintenance

Multi-project gateway preparation, concurrent Send queueing, owner overlap protection, startup self-heal of provably dead holders, checkout, landing-queue and host-capacity ordering and OS service maintenance (`install`/`restart`/`stop`/`uninstall`/`upgrade`) are covered by the gateway, owner and maintenance suites.

Anchors: `test/gateway-prepare.test.ts`, `test/gateway-send.test.ts`, `test/gateway-availability.test.ts`, `test/service-owner.test.ts`, `test/self-heal.test.ts`, `test/checkout-gate.test.ts`, `test/merge-queue.test.ts`, `test/host-capacity.test.ts`, `test/service-maintenance.test.ts`

## Runtime, Client and Packaging Suites

### Coordinator, workers, capture and history

Kind: practice

Why: Pair the owner test for a design submission's completed command and current leaf with the Web test for inline disclosure, grant expiry and revalidation.
A component fixture can supply a matching proposal but cannot prove the owner would certify it.

Anchors: `test/workbench-cadence-control.test.ts#a design result binds its exact leaf`, `test/web/current-plan-entry.test.tsx#presents only the submitted turn's certified result inline`, `test/cadence-mode.test.ts`, `test/plan-revalidation.test.ts`, `test/worker-toolkit.test.mjs`, `test/worker-capture.test.ts`, `test/pi-sessions.test.ts`, `test/conversation-records.test.ts`, `test/runtime-timeline.test.ts`, `test/service-history-projection.test.ts`

Source: this delivery, owner and Web regression fixtures.

### WebUI rendering, streaming and theme suites

The Web suites own browser approvals, streaming Markdown/timeline SSR, plan restoration and theme tokens.
Each `web/src/i18n/zh.ts` key needs a production reference, or `test/web/locale.test.tsx` fails: a removed `t("…")` call drops its key in the same change.
`AgentDock` heading contract: workflow and stale-banner suites.
Theme cases split by input; see web-theme-tokens.
Plan-phrase approval, detached refusal and message recovery: `test/web/current-plan-entry.test.tsx`.

Anchors: `test/web/workflow.test.tsx`, `test/web/stale-banner.test.tsx`, `test/web/locale.test.tsx`, `test/web/chat-timeline.test.tsx`, `test/web/current-plan-entry.test.tsx`, `test/web/stream-markdown.test.tsx`, `test/web/theme.test.tsx`, `test/web/theme-shipped.test.tsx`

### Packaging and release audits

Packaging closure, npm release metadata and standalone independence are owned by the packaging suites.

Anchors: `test/service-package.test.ts`, `test/package-audit.test.mjs`, `test/npm-release.test.mjs`, `test/independence.test.ts`

### Status bar, sign-in return and sidebar history suites

The status-bar forms and the sign-in-return guard, appended history pages with the sidebar's "Earlier" trigger, and compact `PageControls`; the contracts are in browser-status-and-history.

Anchors: `test/web/statusbar.test.tsx`, `test/web/entry-recovery.test.tsx`, `test/web/conversation-history.test.tsx`, `test/web/presentation.test.tsx`

### Web suites run only through web/vitest.config.ts, which declares no tags

Kind: pitfall

Why: The root config includes `test/**/*.test.{ts,mjs}` only, so `vitest run test/web/<file>.tsx` finds no test file; the Web config lists no `slow` tag, so adding `--tags-filter` there is rejected.
Run one file with `bun run test:web <file>` or `node_modules/.bin/vitest run --config web/vitest.config.ts <file>`.

Anchors: `vitest.config.ts#include`, `web/vitest.config.ts#include`, `package.json#test:web`

Source: this delivery, 2026-12

### Web copy tests pin the Chinese value as often as the English key

Kind: pitfall

Why: Suites that render in zh (`test/web/workflow.test.tsx`, `model-picker`, `plan-proposal-presentation`, `service-dialog`, `context-usage`, `conversation-inputs`) assert `zh.ts` values with `toContain`, so searching `test/web` for the English key alone misses them; rewording either side of a `zh.ts` entry updates those exact-copy assertions in the same change with behaviour assertions untouched, then runs each touched file with `bun run test:web <file>`.

Anchors: `test/web/model-picker.test.tsx#%s explains the execution state instead of a model catalog error`, `test/web/plan-proposal-presentation.test.tsx`, `test/web/service-dialog.test.tsx`

Source: this delivery, 2026-12
