# Provenance pins and generated outputs

## Pins and build identity

### Refresh destination hashes, not upstream pins or package membership, for a content-only edit

Kind: contract

Why: The reuse test hashes tracked local `destinations` (source adaptations, tests and `web/src` components, client modules, stylesheets and `zh.ts`, never gitignored build outputs) and checks the shape of referenced upstream digests; the pack audit compares shipped paths (including built outputs inside the tarball) separately.
`node scripts/sync-provenance.mjs` rewrites only those hashes in place; adding or removing an entry (and `newIntegrationFiles`, package members) stays a hand edit, and a `web/src` edit committed without it fails on stale hashes.

Anchors: `test/service-package.test.ts#reuse provenance pins every current adaptation and integration body, including builders and tests`, `provenance/webui-reuse.json#destinations`, `scripts/sync-provenance.mjs#refreshDestinations`, `scripts/pack-check.mjs#expectedMembers`

Source: this delivery, 2026-11-20

### The repository declares its pin refresher; bundles stay gitignored

Kind: contract

Why: The operator, service and Web bundles (`src/{operator-cli,service-cli,service-host,model-preview}.mjs`, `src/native-build.ts`, `web/dist/`) are gitignored and rebuilt by `bun run build` / `bun run verify`, never committed to Git.
`.cadence/derived.json` declares `node scripts/sync-provenance.mjs` refreshing `provenance/webui-reuse.json`; an agreement omitting `build` binds to it so pin values recompute on all three sides before merge.
The refresher leaves an absent file's pin as is (exit 0) for older tables; a missing pinned file is the package test's failure.

Anchors: `.cadence/derived.json#build`, `scripts/sync-provenance.mjs#repositoryHash`, `src/service/workflow-derived.ts#readDerived`, `test/sync-provenance.test.mjs`

Source: this delivery, 2026-11-24

### A shared contract change affects both service and Web builds

Kind: pitfall

Why: A change to a DTO under `src/service/contracts`, the worker protocol, or the shared client/wire transport outside that directory changes `contractIdentity`, which feeds the owner bundle, the native client's generated identity and the browser manifest.

Anchors: `scripts/build-identity.mjs#contractIdentity`, `scripts/build-service.mjs#nativeIdentity`, `scripts/build-identity.mjs#browserIdentity`, `src/service-assets.ts#contractHash`

Source: this delivery, 2026-11-20
