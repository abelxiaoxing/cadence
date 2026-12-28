# Reuse and Distribution

## Emitted licenses

The browser's pi-web-ui adaptations retain `Copyright (c) 2026 xing-shuyin` and the complete original MIT text in `licenses/pi-web-ui-MIT.txt`.
Ordinary conversations reuse its stable rendering-identity, Markdown prefix/tail and user-intent scrolling patterns; `web/src/components/StreamMarkdown.tsx` adapts the already pinned prefix renderer without its character-paced snapshot replay.
Cadence's shared segmenter now uses the existing Markdown syntax parser to preserve container and document-reference semantics, exact source slices and source-position keys; ordinary chat uses the same safe renderer before and after settlement, while the separate workflow renderer retains its pacer/preview policy.
Cadence supplies capture-to-Pi ownership correlation, finite reads, read-time activity-name sanitation and separate runtime observations rather than importing the upstream executor or position-based association.
`provenance/webui-reuse.json` pins current adaptation/integration bodies; existing upstream source and license pins stay unchanged and do not claim that a current upstream working file is the originally pinned revision.
Controlled capture/reader tests, semantic HTML SSR comparisons and component-tree identity assertions are not mounted React DOM, real-browser interaction or performance qualification; regression ownership and evidence limits are in `.cadence/knowledge/regression-owners.md` and `.cadence/knowledge/verification-and-builds.md`.
The browser adaptation sources ship inside the canonical browser assets, not as new standalone package members.

`licenses/bundled-web.txt` contains full original notices with stable labeled boundaries: React/DOM/scheduler; react-icons and the selected Feather family; unified/Markdown/HTML utilities; highlight.js; KaTeX code; vis-timeline and the versions actually embedded by its standalone build.
KaTeX's 20 emitted WOFF2 fonts retain their original bytes and separate SIL OFL1.1 plus reserved-family copyright notices; legacy WOFF/TTF fallbacks are stripped at build time.
The vis bundle includes its own Babel/core-js/moment/vis-data/vis-util and other dependencies; project-resolved package versions are not substituted for those embedded versions.
Both offered license texts are retained where supplied; extra notices do not imply extra runtime dependencies.

Repository `provenance/bundled-notices.json` binds rendered module bodies, exact source artifacts, per-module output chunks, font bodies and exact notice byte ranges/digests.
Provisioned official notice bodies were reused locally; builds never download licenses or dependencies.
`build:web:check` checks the actual rendered module set against that reviewed policy as well as deterministic output bytes and local asset references.

## Runtime/package closure

Only the native extension's explicit import closure, maintained SDK worker/shared JS capture modules, generated management/host/operator executables, Agents, independent skills/configuration, documentation, notices and complete built assets ship.
Service/worker execution uses ordinary Node with exact production `undici` and `ws` and the Pi SDK (`pi-coding-agent`, `pi-ai`) from the exact optional dependency versions in `package.json`, because Pi's installer omits peers; no source-tree or TypeScript fallback, SDK bundle or consumer compilation.
Pi's package installer omits peers and aliases only its own packages and Typebox, so every other runtime import reachable from `src/index.ts` must be a production dependency; otherwise Pi fails to load the extension at startup.
The retired shell-local controller is not a shipped competing executor.

`provenance/package-members.json` is a reviewed source/import/asset policy, not generated from the archive being tested.
The real pack audit rejects missing/extra/duplicate/linked/special/unsafe members, altered bodies, pin/notice/font drift and linked extraction roots/ancestors.
The pack gate also parses each shipped module and rejects a relative runtime import the archive does not contain, so a module left out of `files` cannot reach an installed Pi.
Extracted tests use tar-only package bodies and explicitly linked existing fixture peers; they never fill missing package files from source.
No version bump, dependency install or publication is implied by this redesign.

## Folder-first browser entry

The browser opens directly on conversations.
Open recent folders from the folder button in the message box on desktop or from the title menu on mobile.
First use asks for a folder in that same interface; later visits restore the last available selection, while complete conversation links keep their own destination.
`web/src/Workbench.tsx` composes directory routing and the shared conversation shell without importing the upstream session/execution service.
The Cadence-owned gateway uses the existing authentication, public codecs, private-files discipline and independently coordinated project owners.
Initial folder setup never initializes an SDK session, manufactures a checkout, creates `~/cadence`, or repairs a missing project directory.
A technical service-process cwd is not a model/tool workspace.
The built same-origin routing covers both HTTP requests and WebSockets, while browser authority and project consent remain distinct from native management capability.
New Linux manager tests exercise the no-workspace default; macOS/Windows generated-definition tests are not native-platform execution qualification.

## Maintainer releases from any computer

`.github/workflows/publish.yml` publishes through GitHub Actions and npm Trusted Publishing (OIDC).
Only tag pushes trigger this workflow; there is no branch, pull-request, GitHub Release or manual-dispatch trigger.
Creating and pushing a stable `vMAJOR.MINOR.PATCH` tag is an explicit publication action; a local tag alone does nothing.
The workflow is repository-owned, not tied to the developer's computer or Pi session.
An agent can perform the release steps after an explicit user release request, using authorized GitHub access; it needs no npm token.
The workflow does not install Cadence globally, restart a service, deploy an application or create a GitHub Release.

### One-time setup

1. Review, commit and push the workflow and its helper/tests to `abelxiaoxing/cadence` on `main` before creating a release tag.
2. In GitHub repository **Settings → Environments**, create `npm-release` and restrict deployment to selected tags matching `v*`.
   For deliberately unattended publishing, this dedicated environment must not require approval on every run; review existing organization/environment policies rather than silently removing protections.
   Protect `main` and workflow changes, and use repository rulesets to restrict release-tag creation to trusted maintainers and prevent tag updates/deletion.
   A maintainer allowed to change the publishing workflow or create an eligible release tag is being entrusted with npm publication.
3. In the npm package **Settings → Trusted publishing**, add a GitHub Actions publisher with these exact values:

   | Field             | Value                                                         |
   | ----------------- | ------------------------------------------------------------- |
   | Organization/user | `abelxiaoxing`                                                |
   | Repository        | `cadence`                                                     |
   | Workflow filename | `publish.yml` (not its full path)                             |
   | Environment       | `npm-release`                                                 |
   | Allowed actions   | Enable direct **`npm publish`**, not only `npm stage publish` |

   Complete the maintainer authentication requested by npm for this one-time trust configuration.
   Existing trust connections must be reviewed; do not revoke another publisher incidentally.
4. No `NPM_TOKEN` or `NODE_AUTH_TOKEN` secret is required.
   Account 2FA can remain enabled, including npm's **Require two-factor authentication and disallow tokens** setting: it restricts traditional tokens, not this OIDC publisher.
   Stage-only permission still requires a human to approve each version and is not the unattended route.
   After a successful migration, separately review whether old automation tokens are still needed; this workflow never revokes them.

This lane requires GitHub-hosted runners; npm does not currently support self-hosted runners for this trust flow.
See npm's [Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers) for current platform and permission requirements.
The workflow pins its runtimes and third-party actions; review pin updates together with the normal verification gate.

### Release a new version

From a clean `main` checkout on any authorized computer:

1. Explicitly choose an unused stable version newer than npm's current `latest` and update `package.json`.
   Configure the external private disk-backed temporary directory required by the repository's verification instructions.
2. Run `bun run verify` (which rebuilds and verifies the gitignored operator/service/Web outputs without committing generated bytes), review the candidate, and make the explicitly authorized release commit.
   There is no additional slow/browser/paid-model/service-manager release gate.
3. Push that commit to `main`, then create and push its matching annotated tag:

   ```sh
   git push origin main
   version=$(node -p "require('./package.json').version")
   git tag -a "v$version" -m "Release $version" HEAD
   git push origin "refs/tags/v$version"
   ```

   These commands publish the selected version; do not use the current already-published version as a test.
   Do not force-move a release tag, and never delete or replay a tag once the `publish` job has run or publication is pending/confirmed.
   If `prepare` fails before `publish` runs and the registry confirms the version is still unpublished (`404`), an authorized maintainer may delete the failed tag locally and on `origin`, push the fix to `main`, and push a fresh annotated tag for the same version.
4. Follow **Actions → Publish npm**.
   A successful dispatch or artifact upload is not proof of npm publication.
   The final step checks that the registry records the audited artifact's `shasum` and `integrity` for the version and that `latest` names it.
   Because npm clients verify every downloaded tarball against that `integrity`, the match binds what users install to the audited bytes.

The tag must name the checked-out event commit, match `package.json`, and already belong to `main`.
Pre-release/build-metadata tags, forks, moved/deleted tags, dirty checkouts, existing versions and versions behind the observed `latest` are refused.
This stable-release lane owns registry, access and dist-tag options; `package.json` must not add a competing `publishConfig`.

The preparation job has no OIDC permission.
Full verification (`bun run verify` and local live checks) runs locally before tagging.
On its disposable runner, `prepare` installs the frozen lockfile, runs `bun run build` for the gitignored operator/service/Web outputs, packs a real Bun tarball, and audits every package member, body, Agent pin, notice, WOFF2 font and relative runtime import closure.
A fresh publish job installs no project dependencies and builds nothing.
It downloads the immutable artifact by ID, checks its SHA-256 and binds every tracked source body, Agent pin, notice, WOFF2 font, Web asset manifest/identity and native contract identity against the clean tagged source (`--source-only`), then calls `npm publish` once with lifecycle scripts disabled.
Only that job receives the OIDC permission.
No profile, private-state directory or local credential file is copied into either job.

Releases are serialized without cancelling an in-progress publish.
GitHub can replace a pending run when another is queued, so push one release tag at a time and inspect each run's outcome.
There is no automatic retry of `npm publish`, version bump, unpublish, dist-tag repair or staged-package approval.
After a failed or interrupted publish, inspect npm before retrying: the registry may have accepted the request despite a lost client reply.
Confirmation makes bounded readonly metadata observations for propagation and does not convert a failed publish command into a successful command receipt.
The live-ref/latest checks are not a transaction with other maintainers; an external publication can still race and must be investigated rather than overwritten.

### Delayed or pending publication

npm acknowledges `npm publish` and then processes the package asynchronously before its version and `latest` become publicly visible.
The confirmation step performs one immediate readonly metadata check (bounded by the per-request timeout in `scripts/npm-release.mjs`) without blocking the runner in a polling loop.
A candidate-version 404 and a lagging `latest` mean npm is still processing.
Digest, identity or tarball-URL mismatches and a newer `latest` refuse immediately; other HTTP, transport, per-request timeout and malformed-response failures are not treated as propagation.
Each request is bounded by its timeout, aborted on expiry and awaited through settlement.

If npm is still processing when that check runs, a successful publish ends the job with a **pending** warning rather than a failure: no mismatch was observed, but registry visibility is not yet confirmed and the version is not safe to reuse.
After a failed or unknown publish outcome, pending still fails the job.
Confirm a pending publication later with one readonly observation of that run's audited artifact while it is retained; the digest is the run's `RELEASE_SHA256`, printed in its summary:

```sh
gh run download <run-id> --repo abelxiaoxing/cadence -n npm-package -D <empty directory>
node scripts/npm-release.mjs check <that directory> <sha256>
```

`check` exits 0 once the registry shows the version as `latest` with the audited digests, and 1 while it is still pending; mismatches refuse.
Do not rerun the publish job or workflow, replay `npm publish`, move/delete its tag, or repair registry state automatically.
A later matching observation confirms publication, but does not rewrite the earlier run's outcome or turn an originally failed publish command into a successful receipt.
