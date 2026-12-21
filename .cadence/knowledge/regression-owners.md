# Regression Owners

## Core Workflow and Service Suites

### Test-based delivery

The generated owner fixture exercises scoped approval and model binding through real SDK workers.
The acceptance suite covers owner-observed red and green commands, protected inputs, mismatched receipts and this repository's own test command under a managed `node_modules` link.
Delivery and landing fixtures run real checks in Git worktrees against frozen inputs, integrated behavior, moving targets, user edits and grouped member receipts.

Anchors: `test/service-workflow-context.test.ts`, `test/workflow-test-acceptance.test.ts`, `test/workflow-test-delivery.test.ts`, `test/workflow-test-landing.test.ts`, `test/workflow-replay-boundaries.test.ts`, `test/workflow-continuation.test.ts`, `test/workflow-continuation-delivery.test.ts`

### Outcome coverage, landing and retained records

Use the fast Engineer and delivery regressions for session lifetime, bounded corrections, changed inputs and substituted receipts.
Delivery-runtime and merge-queue fixtures own moving-branch and exact candidate assertions.
Use the contract and admission suites for the separation of saved records from executable agreements.

Anchors: `test/engineer-session.test.ts`, `test/workflow-delivery.test.ts`, `test/workflow-assignments.test.ts`, `test/workflow-delivery-runtime.test.ts`, `test/workflow-runtime.test.ts`, `test/workflow-planning.test.ts`, `test/workflow-links.test.ts`, `test/merge-queue-delivery.test.ts`

### Gateway, owner lifetimes, self-heal and maintenance

Multi-project gateway preparation, concurrent Send queueing, owner overlap protection, startup self-heal of provably dead holders, checkout, landing-queue and host-capacity ordering and OS service maintenance (`install`/`restart`/`stop`/`uninstall`/`upgrade`) are covered by the gateway, owner and maintenance suites.

Anchors: `test/gateway-prepare.test.ts`, `test/gateway-send.test.ts`, `test/gateway-availability.test.ts`, `test/service-owner.test.ts`, `test/self-heal.test.ts`, `test/checkout-gate.test.ts`, `test/merge-queue.test.ts`, `test/host-capacity.test.ts`, `test/service-maintenance.test.ts`

## Runtime, Client and Packaging Suites

### Coordinator, workers, capture and history

Pair the owner test for a design submission's completed command and current leaf with the Web test for inline disclosure, grant expiry and revalidation.
A component fixture can supply a matching proposal but cannot prove the owner would certify it.
Pair `test/worker-generation.test.ts` and `test/worker-recovery.test.ts` with the SDK coverage in `test/worker-model.test.mjs` and `test/worker-transports.test.mjs`.
`test/service-workflow.test.ts` covers planning, capture and interrupted tool drafts.

Anchors: `test/workbench-cadence-control.test.ts#a design result binds its exact leaf`, `test/web/current-plan-entry.test.tsx#presents only the submitted turn's certified result inline`, `test/cadence-mode.test.ts`, `test/plan-revalidation.test.ts`, `test/worker-toolkit.test.mjs`, `test/worker-capture.test.ts`, `test/pi-sessions.test.ts`, `test/conversation-records.test.ts`, `test/runtime-timeline.test.ts`, `test/service-history-projection.test.ts`

### WebUI rendering, streaming and theme suites

Web suites own streaming Markdown/timeline SSR, plan restoration and theme tokens.
Drop unused `web/src/i18n/zh.ts` keys with their last production reference or locale fails.
`AgentDock` heading: workflow and stale-banner.
Shared reads, elapsed updates, counts, review folds, Escape, focus and scroll: `test/web/chat-interaction-work.test.tsx`.
Paging and Agent reads: workflow-pages and chat-timeline; the latter covers conditional saves and folds.
Design Send draft isolation: `test/web/conversation-entry-presentation.test.tsx`.
Theme cases split by input; see web-theme-tokens.
Card-only approval, design notices, phrase and detached refusals, recovery: current-plan-entry.

Anchors: `test/web/workflow.test.tsx`, `test/web/stale-banner.test.tsx`, `test/web/locale.test.tsx`, `test/web/chat-timeline.test.tsx`, `test/web/current-plan-entry.test.tsx`, `test/web/stream-markdown.test.tsx`, `test/web/theme.test.tsx`, `test/web/theme-shipped.test.tsx`

### Packaging and release audits

Packaging closure, npm release metadata and standalone independence are owned by the packaging suites.

Anchors: `test/service-package.test.ts`, `test/package-audit.test.mjs`, `test/npm-release.test.mjs`, `test/independence.test.ts`

### Status bar, sign-in return and sidebar history suites

The status-bar forms and the sign-in-return guard, appended history pages with the sidebar's "Earlier" trigger, and compact `PageControls`; the contracts are in browser-status-and-history.

Anchors: `test/web/statusbar.test.tsx`, `test/web/entry-recovery.test.tsx`, `test/web/conversation-history.test.tsx`, `test/web/presentation.test.tsx`

### Web suites run only through web/vitest.config.ts, which declares no tags

The root config includes `test/**/*.test.{ts,mjs}` only, so `vitest run test/web/<file>.tsx` finds no test file; the Web config lists no `slow` tag, so adding `--tags-filter` there is rejected.
For an exact file use `node scripts/test-file.mjs <file>`: the launcher initializes one Vitest configuration, looks up its absolute module ID rather than a substring filter and runs just that specification.
A failed import can be red even before any case executes; no matching file or an entirely skipped module cannot supply a witness.

Anchors: `vitest.config.ts#include`, `web/vitest.config.ts#include`, `package.json#test:web`, `scripts/test-file.mjs`, `test/test-file.test.mjs`

### Web copy tests pin the Chinese value as often as the English key

Suites that render in zh (`test/web/workflow.test.tsx`, `model-picker`, `plan-proposal-presentation`, `service-dialog`, `context-usage`, `conversation-inputs`) assert `zh.ts` values with `toContain`, so searching `test/web` for the English key alone misses them; rewording either side of a `zh.ts` entry updates those exact-copy assertions in the same change with behaviour assertions untouched, then runs each touched file with `bun run test:web <file>`.

Anchors: `test/web/model-picker.test.tsx#%s explains the execution state instead of a model catalog error`, `test/web/plan-proposal-presentation.test.tsx`, `test/web/service-dialog.test.tsx`
