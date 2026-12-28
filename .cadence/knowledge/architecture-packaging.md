# Architecture and packaging

## Module ownership and SDK isolation

### Gateway and service management stay strictly SDK-free

`build-service.mjs` bundles the gateway separately and refuses any Pi SDK import in its transitive closure.
The explicit `setup lsp` command runs its Pi package manager in a separate CLI child, outside Send, resource discovery and delivery.
No language server installer in the owner.
Model preview runs in the isolated `src/model-preview.mjs` child over a fixed private pipe returning credential-free `ModelPreview` only, without creating owners, sessions or project state.

Anchors: `scripts/build-service.mjs#gateway`, `src/service/gateway.ts`, `src/service/model-preview-process.ts`, `src/setup-lsp-entry.ts#prepareLsp`, `src/service/maintenance.ts#insideUnit`

### Ordinary conversations never acquire the workflow checkout gate

`Workbench` passes `CheckoutGate` to `Workflows`, not to `Conversations`.
Ordinary turns in separate Pi sessions behave like separate Pi terminals (they can overwrite one another), while a workflow holds the checkout only while it writes its working files.

Anchors: `src/service/workbench.ts`, `src/service/checkout-gate.ts#CheckoutGate`, `src/service/workflows.ts`

### Legacy task execution is retired while history persistence remains readonly

`TaskActions`, `TaskScheduler`, `ActionAdmission`, `TaskController` and the retired `HistoryWriter` task-write engine are deleted and checked absent in `service-host.mjs`. `host.ts` wires the minimal readonly `RetainedHistory` for quarantine inspection, receipt lookup, commit notification and Stop; retained task/check/Review evidence remains readonly without reconstructing execution.

Anchors: `test/service-package.test.ts`, `src/service/host.ts`, `src/history/retained.ts`

## Packaging, dependencies and release automation

### Extension peers stay external while standalone owners load optional SDK pins

Pi loads `src/index.ts` and omits peer dependencies, supplying only its own packages and Typebox; any other extension runtime import must be an exact production dependency (`undici`, `ws`).
Standalone owners/workers import `pi-coding-agent` and `pi-ai` from optional dependencies, and `pack-check` verifies the real tarball import closure.

Anchors: `package.json`, `scripts/pack-check.mjs`, `scripts/package-audit.mjs`, `src/index.ts`

### Managed Pi releases stay isolated from bundled APIs and offline discovery

SDK-bearing processes prefer `<agentDir>/install/current-version` via `loadPiSdk` after verifying owned regular files, `realpathSync` package bounds and the full required SDK surface; once active, `loadPiAiApi` never falls through to bundled `pi-ai`.
Discovery reads `models-store.json` readonly without network or disk writes in `model-preview.mjs`; live-owner network refreshes run only via POST `WorkbenchCommand` (`reload-models`).
`ALLOWED_CLOUD_AUTH_ENV` permits Vertex/Bedrock credential paths, and workers accept only Pi 1.11's `"started"` `preflightResult` disposition.

Anchors: `src/service/pi-sdk-paths.ts#resolveManagedPiRelease`, `src/service/pi-sdk.ts#loadPiSdk`, `src/service/pi-sdk.ts#loadPiAiApi`, `src/worker-redaction.ts#ALLOWED_CLOUD_AUTH_ENV`, `test/pi-sdk.test.ts`

### Publish npm releases only through the GitHub Actions OIDC workflow

Local `npm publish` or token fallbacks bypass clean-checkout artifact auditing and Trusted Publishing.
Full verification (`bun run verify` and local live checks) runs locally before tagging; `.github/workflows/publish.yml` and `scripts/npm-release.mjs` isolate OIDC by building, packing and auditing package members/import closure in `prepare`, then verifying `--source-only`, publishing and performing one immediate readonly registry check in `publish` (delayed visibility ends pending for manual `npm-release.mjs check`, never blocks in a polling loop or replays publication).

Anchors: `.github/workflows/publish.yml`, `scripts/npm-release.mjs`, `docs/reuse-and-distribution.md`

### Shipped agent profiles carry instructions, never execution authority

`agents/{design-explorer,route-planner,implementation-worker}.md` are adapted private extension resources pinned by SHA-256 in `provenance/adapted-modules.yaml` and checked by `check-agents.mjs` and `package-audit.mjs`; `agents/independent-verifier.md` is Cadence's native readonly verifier profile shipped alongside them.
The package ships no install hooks.

Anchors: `src/agent-registry.ts`, `provenance/adapted-modules.yaml`, `scripts/check-agents.mjs`, `agents/route-planner.md`, `agents/independent-verifier.md`
