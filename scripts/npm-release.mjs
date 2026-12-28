// Repository-only release checks. Publishing itself stays one explicit CI step.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { archiveBodies, auditPackage } from "./package-audit.mjs";

const repository = "abelxiaoxing/cadence";
const packageName = "@abelxiaoxing/cadence";
const registry = "https://registry.npmjs.org";
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const stableVersion = (value) =>
  typeof value === "string" && versionPattern.exec(value)?.[0] === value;
// Post-publish confirmation makes one immediate readonly check bounded by this
// per-request timeout; npm often processes OIDC publishes asynchronously, so
// pending visibility exits cleanly without blocking the runner in a poll loop.
const requestTimeoutMs = 30_000;
const refuse = (reason) => {
  throw new Error(`npm-release-${reason}`);
};
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const hash = (algorithm, bytes, encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);

export function releaseVersion(pkg, env, event) {
  if (
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_EVENT_NAME !== "push" ||
    event.created !== true ||
    event.deleted !== false ||
    event.forced !== false ||
    env.GITHUB_SHA?.length !== 40 ||
    !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA)
  )
    refuse("tag-creation-required");
  const version = env.GITHUB_REF?.replace(/^refs\/tags\/v/, "");
  if (
    !stableVersion(version) ||
    env.GITHUB_REF !== `refs/tags/v${version}` ||
    event.ref !== env.GITHUB_REF ||
    pkg.version !== version
  )
    refuse("stable-tag-version-mismatch");
  if (
    pkg.name !== packageName ||
    pkg.private ||
    pkg.repository?.url !== `git+https://github.com/${repository}.git` ||
    pkg.publishConfig !== undefined
  )
    refuse("package-identity-or-publish-config");
  return version;
}

/** Refresh exact refs without force; accept lightweight and annotated tags. */
export function assertReleaseCheckout(root, env) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(
    "fetch",
    "--no-tags",
    "origin",
    "refs/heads/main:refs/remotes/origin/main",
    `${env.GITHUB_REF}:${env.GITHUB_REF}`,
  );
  const commit = git("rev-parse", "HEAD");
  if (
    commit !== git("rev-parse", "--verify", `${env.GITHUB_SHA}^{commit}`) ||
    commit !== git("rev-parse", "--verify", `${env.GITHUB_REF}^{commit}`)
  )
    refuse("checkout-mismatch");
  git("merge-base", "--is-ancestor", commit, "refs/remotes/origin/main");
  if (git("status", "--porcelain", "--untracked-files=normal"))
    refuse("dirty-checkout");
  return commit;
}

function newerThan(version, latest) {
  if (!stableVersion(latest)) refuse("invalid-latest-version");
  const a = version.split(".").map(BigInt);
  const b = latest.split(".").map(BigInt);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function assertUnpublished(version, latest, existing) {
  if (latest?.name !== packageName) refuse("registry-package-identity");
  if (existing !== null) refuse("version-already-published");
  if (!newerThan(version, latest.version))
    refuse("version-not-newer-than-latest");
}

const hasProxyEnv = (env) =>
  Boolean(env.HTTPS_PROXY?.trim() || env.https_proxy?.trim());

/** Use built-in fetch when direct or when Node's env-proxy mode is already on.
 * Locally, when HTTPS_PROXY/https_proxy is set without --use-env-proxy, load
 * undici's EnvHttpProxyAgent dynamically so `node scripts/npm-release.mjs check`
 * works out of the box while CI's dependency-free publish job stays zero-dep. */
export async function withRegistryFetcher(run, options = {}) {
  const {
    env = process.env,
    execArgv = process.execArgv,
    baseFetch = fetch,
    loadUndici = () => import("undici"),
  } = options;
  if (
    !hasProxyEnv(env) ||
    env.NODE_USE_ENV_PROXY === "1" ||
    execArgv.includes("--use-env-proxy")
  )
    return run(baseFetch);
  let api;
  try {
    api = await loadUndici();
  } catch {
    return run(baseFetch);
  }
  if (
    typeof api?.EnvHttpProxyAgent !== "function" ||
    typeof api?.fetch !== "function"
  )
    return run(baseFetch);
  const dispatcher = new api.EnvHttpProxyAgent();
  try {
    return await run((url, init) => api.fetch(url, { ...init, dispatcher }));
  } finally {
    await dispatcher.close();
  }
}

// Await the original fetch/body operation, not a Promise.race that abandons it.
// The request timer stays owned through body consumption and is always cleared.
async function request(url, fetcher, consume) {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("Registry request timed out", "TimeoutError"),
      ),
    requestTimeoutMs,
  );
  try {
    const response = await fetcher(url, {
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    try {
      const value = await consume(response);
      controller.signal.throwIfAborted();
      return value;
    } finally {
      if (response.body && !response.bodyUsed) await response.body.cancel();
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function registryVersion(
  version,
  missing = false,
  fetcher = fetch,
) {
  return request(
    `${registry}/${packageName.replace("/", "%2f")}/${encodeURIComponent(version)}`,
    fetcher,
    async (response) => {
      if (!response.ok) {
        if (missing && response.status === 404) return null;
        refuse(`registry-http-${response.status}`);
      }
      const value = await response.json();
      if (
        value?.name !== packageName ||
        !stableVersion(value.version) ||
        (version !== "latest" && value.version !== version)
      )
        refuse("registry-version-identity");
      return value;
    },
  );
}

const archiveName = (version) => `abelxiaoxing-cadence-${version}.tgz`;

/** The one release tarball in `directory` and the digests npm records for it. */
function readArchive(directory, name, expectedSha256) {
  const entries = readdirSync(directory);
  if (entries.length !== 1 || (name ?? entries[0]) !== entries[0])
    refuse("archive-file-set");
  const archive = join(directory, entries[0]);
  const stat = lstatSync(archive);
  if (!stat.isFile() || stat.nlink !== 1) refuse("archive-not-regular");
  const bytes = readFileSync(archive);
  const sha256 = hash("sha256", bytes);
  if (
    expectedSha256 !== undefined &&
    (expectedSha256.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(expectedSha256) ||
      expectedSha256 !== sha256)
  )
    refuse("transport-digest-mismatch");
  return {
    archive,
    sha256,
    shasum: hash("sha1", bytes),
    integrity: `sha512-${hash("sha512", bytes, "base64")}`,
  };
}

/** Reuse the independently enumerated member/body/pin/notice audit, on both jobs.
 * The OIDC publish job runs without builds (`sourceOnly: true`), requiring a
 * bound transport digest from `prepare` while still auditing all tracked source
 * bodies, pins, notices, fonts, web asset manifest/identity and native build. */
export function releaseArchive(
  root,
  directory,
  version,
  expectedSha256,
  options = {},
) {
  const sourceOnly = options?.sourceOnly === true;
  if (sourceOnly && expectedSha256 === undefined)
    refuse("transport-digest-required");
  const artifact = readArchive(directory, archiveName(version), expectedSha256);
  auditPackage(
    artifact.archive,
    root,
    json(join(root, "provenance/package-members.json")),
    root,
    { sourceOnly },
  );
  return artifact;
}

/** Verify shipped relative runtime imports when devDependencies are installed
 * (`prepare`); `publish` runs `--source-only` without `node_modules`. */
export async function auditReleaseImports(archive) {
  const { assertImportClosure } = await import("./import-closure.mjs");
  assertImportClosure(archiveBodies(archive));
}
/** An already audited release tarball, named by its version, for confirmation. */
export function auditedArchive(directory, expectedSha256) {
  const [entry] = readdirSync(directory);
  const version = /^abelxiaoxing-cadence-(.+)\.tgz$/.exec(entry ?? "")?.[1];
  if (!stableVersion(version)) refuse("archive-file-set");
  return { version, ...readArchive(directory, entry, expectedSha256) };
}

/** One readonly look at the registry: true once the version is public with the
 * audited digests and is `latest`, false while npm is still processing it.
 * npm clients verify every downloaded tarball against `dist.integrity`, so a
 * matching integrity binds what users install to the audited bytes. */
export async function observePublished(version, artifact, fetcher = fetch) {
  const published = await registryVersion(version, true, fetcher);
  // Reject definite corruption before a stale/stalled latest can hide it.
  if (published) {
    if (
      published.dist?.shasum !== artifact.shasum ||
      published.dist?.integrity !== artifact.integrity
    )
      refuse("published-digest-mismatch");
    if (
      published.dist.tarball !==
      `${registry}/${packageName}/-/cadence-${version}.tgz`
    )
      refuse("published-tarball-url");
  }
  const latest = await registryVersion("latest", false, fetcher);
  if (newerThan(latest.version, version)) refuse("latest-moved-ahead");
  return published !== null && latest.version === version;
}

/** One immediate readonly check right after `npm publish` without polling:
 * returns "confirmed" when the registry already serves the audited digests as
 * `latest`, or "pending" while npm is still processing asynchronously. */
export async function confirmPublished(version, artifact, fetcher = fetch) {
  return (await observePublished(version, artifact, fetcher))
    ? "confirmed"
    : "pending";
}

const receipt = (outcome) =>
  outcome === "success"
    ? "npm publish succeeded"
    : outcome === "failure"
      ? "npm publish failed"
      : "The npm publish outcome is unknown";
const recovery = (sha256) =>
  `Recheck later with one readonly observation of this run's audited artifact: download it (gh run download <run-id> -n npm-package -D <empty directory>), then run node scripts/npm-release.mjs check <that directory> ${sha256}. Do not rerun npm publish or the publish job, move/delete the tag, or repair dist-tags automatically.`;

/** What the confirmation step reports, and whether it fails the job. Only a
 * successful publish may end pending without failing. */
export function confirmationReport(outcome, version, sha256, result) {
  const id = `${packageName}@${version}`;
  if (result instanceof Error)
    return {
      failed: true,
      text: `${receipt(outcome)}; registry confirmation failed.\n${result.message}\n${recovery(sha256)}`,
    };
  if (result === "confirmed")
    return {
      failed: false,
      text:
        outcome === "success"
          ? `Registry confirmed ${id} as latest with the audited integrity; SHA-256 ${sha256}.`
          : `${receipt(outcome)}, yet the registry shows ${id} as latest with the audited integrity; SHA-256 ${sha256}.`,
    };
  return {
    failed: outcome !== "success",
    text: `${receipt(outcome)}; npm is still processing ${id}, so registry visibility and latest are pending.\n${recovery(sha256)}`,
  };
}

async function main() {
  const [command, directory, expectedSha256, flag, ...extra] =
    process.argv.slice(2);
  const sourceOnly = flag === "--source-only";
  if (
    extra.length ||
    (flag !== undefined &&
      (!sourceOnly || command !== "audit" || !expectedSha256)) ||
    !["preflight", "audit", "confirm", "check"].includes(command) ||
    (command === "preflight" && directory !== undefined) ||
    (command !== "preflight" && !directory) ||
    (command === "confirm" && !expectedSha256)
  )
    throw new Error(
      "Usage: npm-release.mjs preflight | audit <directory> [sha256 [--source-only]] | confirm <directory> <sha256> | check <directory> [sha256]",
    );
  const env = process.env;
  if (command === "check") {
    const artifact = auditedArchive(directory, expectedSha256);
    const id = `${packageName}@${artifact.version}`;
    if (
      await withRegistryFetcher((fetcher) =>
        observePublished(artifact.version, artifact, fetcher),
      )
    )
      console.log(`Registry shows ${id} as latest with the audited integrity.`);
    else {
      console.log(`${id} is not yet public as latest; no mismatch observed.`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "confirm") {
    const artifact = auditedArchive(directory, expectedSha256);
    const result = await withRegistryFetcher((fetcher) =>
      confirmPublished(artifact.version, artifact, fetcher),
    ).catch((error) => error);
    const outcome = env.RELEASE_PUBLISH_OUTCOME;
    const report = confirmationReport(
      outcome,
      artifact.version,
      artifact.sha256,
      result,
    );
    if (report.failed) console.error(report.text);
    else if (result === "pending")
      console.log(
        `::warning title=npm publication pending::${report.text.replaceAll("\n", "%0A")}`,
      );
    else console.log(report.text);
    if (env.GITHUB_STEP_SUMMARY)
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${report.text}\n`);
    if (report.failed) process.exitCode = 1;
    return;
  }
  const root = resolve(import.meta.dirname, "..");
  const version = releaseVersion(
    json(join(root, "package.json")),
    env,
    env.GITHUB_EVENT_PATH ? json(env.GITHUB_EVENT_PATH) : {},
  );
  if (command === "preflight") {
    const commit = assertReleaseCheckout(root, env);
    await withRegistryFetcher(async (fetcher) => {
      assertUnpublished(
        version,
        await registryVersion("latest", false, fetcher),
        await registryVersion(version, true, fetcher),
      );
    });
    console.log(
      `Release preflight: v${version}, commit ${commit}, unpublished`,
    );
    return;
  }
  const artifact = releaseArchive(root, directory, version, expectedSha256, {
    sourceOnly,
  });
  if (!sourceOnly) await auditReleaseImports(artifact.archive);
  if (env.GITHUB_OUTPUT)
    appendFileSync(
      env.GITHUB_OUTPUT,
      `archive=${artifact.archive}\nsha256=${artifact.sha256}\n`,
    );
  console.log(`Audited ${packageName}@${version}: sha256 ${artifact.sha256}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  let code = 0;
  try {
    await main();
    code = Number(process.exitCode ?? 0);
  } catch (error) {
    console.error(error);
    code = 1;
  }
  // Flush stdio then exit explicitly so a stalled libuv DNS worker (e.g. WSL
  // TCP DNS timeout) cannot keep the CLI alive indefinitely after failure.
  await Promise.all([
    new Promise((done) => process.stdout.write("", done)),
    new Promise((done) => process.stderr.write("", done)),
  ]);
  process.exit(code);
}
