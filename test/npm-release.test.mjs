import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import {
  assertReleaseCheckout,
  assertUnpublished,
  auditedArchive,
  auditReleaseImports,
  confirmationReport,
  confirmPublished,
  observePublished,
  registryVersion,
  releaseArchive,
  releaseVersion,
  withRegistryFetcher,
} from "../scripts/npm-release.mjs";
import { header } from "./helpers/tar-fixture.mjs";

const name = "@abelxiaoxing/cadence";
const version = "2.0.39";
const pkg = {
  name,
  version,
  repository: { url: "git+https://github.com/abelxiaoxing/cadence.git" },
};
const env = {
  GITHUB_REPOSITORY: "abelxiaoxing/cadence",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: `refs/tags/v${version}`,
  GITHUB_SHA: "a".repeat(40),
};
const event = {
  ref: env.GITHUB_REF,
  created: true,
  deleted: false,
  forced: false,
};
const roots = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), "cadence-release-test-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it("admits only an exact stable release tag for this public package", () => {
  expect(releaseVersion(pkg, env, event)).toBe(version);
});
it.each([
  [{}, { GITHUB_REPOSITORY: "another/cadence" }, {}],
  [{}, { GITHUB_EVENT_NAME: "workflow_dispatch" }, {}],
  [{}, { GITHUB_EVENT_NAME: "pull_request" }, {}],
  [{}, { GITHUB_REF: "refs/heads/main" }, {}],
  [{}, { GITHUB_SHA: "main" }, {}],
  [{}, {}, { ref: "refs/tags/v2.0.40" }],
  [{}, {}, { created: false }],
  [{}, {}, { deleted: true }],
  [{}, {}, { forced: true }],
  [{}, {}, { forced: undefined }],
  [{ version: "2.0.40" }, {}, {}],
  [{ name: "another-package" }, {}, {}],
  [
    { repository: { url: "git+https://github.com/another/cadence.git" } },
    {},
    {},
  ],
  [{ private: true }, {}, {}],
  [{ publishConfig: { registry: "https://other.invalid" } }, {}, {}],
])(
  "refuses mismatched identity, trigger or publication overrides %#",
  (p, e, hook) => {
    expect(() =>
      releaseVersion({ ...pkg, ...p }, { ...env, ...e }, { ...event, ...hook }),
    ).toThrow("npm-release-");
  },
);
it.each([
  "2.0.39-beta.1",
  "2.0.39+build",
  "02.0.39",
  "2.0",
  "2.0.39\n",
  "$(echo bad)",
])("never treats %s as a stable latest release", (value) => {
  const ref = `refs/tags/v${value}`;
  expect(() =>
    releaseVersion(
      { ...pkg, version: value },
      { ...env, GITHUB_REF: ref },
      { ...event, ref },
    ),
  ).toThrow("stable-tag-version-mismatch");
});

function git(root, ...args) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      ...args,
    ],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}
function repositoryFixture(annotated) {
  const root = temp();
  const upstream = join(root, "upstream");
  mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  writeFileSync(join(upstream, "package.json"), JSON.stringify(pkg));
  git(upstream, "add", "package.json");
  // commit-tree creates only this fabricated fixture's objects, without hooks.
  const tree = git(upstream, "write-tree");
  const first = git(upstream, "commit-tree", tree, "-m", "fixture base");
  const second = git(
    upstream,
    "commit-tree",
    tree,
    "-p",
    first,
    "-m",
    "fixture release",
  );
  git(upstream, "update-ref", "refs/heads/main", second);
  const args = annotated ? ["-a", "-m", "fixture tag"] : [];
  git(upstream, "tag", ...args, `v${version}`, second);
  const checkout = join(root, "checkout");
  git(root, "clone", "-q", "--no-local", upstream, checkout);
  return { upstream, checkout, first, second };
}
it.each([false, true])(
  "binds actual Git ancestry and tag identity (annotated=%s)",
  (annotated) => {
    const f = repositoryFixture(annotated);
    const context = { ...env, GITHUB_SHA: f.second };
    expect(assertReleaseCheckout(f.checkout, context)).toBe(f.second);
    if (annotated)
      expect(
        assertReleaseCheckout(f.checkout, {
          ...context,
          GITHUB_SHA: git(f.checkout, "rev-parse", env.GITHUB_REF),
        }),
      ).toBe(f.second);
    expect(() =>
      assertReleaseCheckout(f.checkout, { ...context, GITHUB_SHA: f.first }),
    ).toThrow("checkout-mismatch");
    writeFileSync(join(f.checkout, "extra.txt"), "user work");
    expect(() => assertReleaseCheckout(f.checkout, context)).toThrow(
      "dirty-checkout",
    );
  },
);
it("refuses a tag whose commit is not on main", () => {
  const f = repositoryFixture(false);
  git(f.upstream, "update-ref", "refs/heads/main", f.first);
  // A fresh clone observes the actual rewritten upstream, not a stale tracking ref.
  const checkout = join(temp(), "outside-main");
  git(f.upstream, "clone", "-q", "--no-local", f.upstream, checkout);
  git(checkout, "switch", "--detach", `v${version}`);
  expect(() =>
    assertReleaseCheckout(checkout, { ...env, GITHUB_SHA: f.second }),
  ).toThrow();
});
it("does not force-fetch a moved tag", () => {
  const f = repositoryFixture(false);
  git(f.upstream, "update-ref", env.GITHUB_REF, f.first);
  expect(() =>
    assertReleaseCheckout(f.checkout, { ...env, GITHUB_SHA: f.second }),
  ).toThrow();
  expect(git(f.checkout, "rev-parse", env.GITHUB_REF)).toBe(f.second);
});

it("refuses duplicates and downgrades, comparing semver parts numerically", () => {
  expect(() =>
    assertUnpublished("2.10.0", { name, version: "2.9.9" }, null),
  ).not.toThrow();
  expect(() =>
    assertUnpublished(version, { name, version: "2.0.38" }, { name, version }),
  ).toThrow("already-published");
  for (const latest of [version, "2.0.40", "3.0.0"])
    expect(() =>
      assertUnpublished(version, { name, version: latest }, null),
    ).toThrow("not-newer");
  expect(() =>
    assertUnpublished(version, { name: "other", version: "2.0.38" }, null),
  ).toThrow("registry-package");
  expect(() =>
    assertUnpublished(version, { name, version: "2.1.0-beta.1" }, null),
  ).toThrow("invalid-latest");
});
it("only an explicit candidate-version 404 means unused; auth, server and malformed responses fail closed", async () => {
  const missing = vi.fn(async () => new Response("{}", { status: 404 }));
  await expect(registryVersion(version, true, missing)).resolves.toBeNull();
  await expect(registryVersion("latest", false, missing)).rejects.toThrow(
    "http-404",
  );
  for (const status of [401, 403, 429, 500]) {
    const response = new Response("{}", { status });
    await expect(
      registryVersion(version, true, async () => response),
    ).rejects.toThrow(`http-${status}`);
    expect(response.bodyUsed).toBe(true);
  }
  for (const body of [
    {},
    { name: "other", version },
    { name, version: "2.0.38" },
  ])
    await expect(
      registryVersion(version, true, async () => Response.json(body)),
    ).rejects.toThrow("registry-version-identity");
  const ok = vi.fn(async () => Response.json({ name, version }));
  await expect(registryVersion(version, false, ok)).resolves.toEqual({
    name,
    version,
  });
  expect(ok.mock.calls[0][0]).toBe(
    `https://registry.npmjs.org/@abelxiaoxing%2fcadence/${version}`,
  );
  expect(ok.mock.calls[0][1]).toMatchObject({
    redirect: "error",
    cache: "no-store",
  });
  expect(ok.mock.calls[0][1]).not.toHaveProperty("headers.Authorization");
});

const digest = (algorithm, bytes, encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);
function archiveFixture() {
  const root = temp();
  mkdirSync(join(root, "agents"));
  mkdirSync(join(root, "provenance"));
  const roles = ["design-explorer", "implementation-worker", "route-planner"];
  const bodies = { "notice.txt": "fixture notice" };
  let pins = "agents:\n";
  for (const role of roles) {
    bodies[`agents/${role}.md`] = role;
    pins += `  - path: agents/${role}.md\n    role: ${role}\n    sha256: ${digest("sha256", role)}\n`;
  }
  for (const [path, body] of Object.entries(bodies))
    writeFileSync(join(root, path), body);
  writeFileSync(
    join(root, "provenance/package-members.json"),
    JSON.stringify(Object.keys(bodies).map((path) => `package/${path}`)),
  );
  writeFileSync(join(root, "provenance/adapted-modules.yaml"), pins);
  writeFileSync(
    join(root, "provenance/bundled-notices.json"),
    JSON.stringify({
      noticeFile: "notice.txt",
      noticeSha256: digest("sha256", bodies["notice.txt"]),
      fonts: [],
    }),
  );
  const directory = temp();
  const bytes = gzipSync(
    Buffer.concat([
      ...Object.entries(bodies).map(([path, body]) =>
        header(`package/${path}`, 48, body),
      ),
      Buffer.alloc(1024),
    ]),
  );
  writeFileSync(join(directory, `abelxiaoxing-cadence-${version}.tgz`), bytes);
  return { root, directory, bytes };
}
it("audits exact source bytes and the transport digest, not only a tarball filename", () => {
  const f = archiveFixture();
  const artifact = releaseArchive(f.root, f.directory, version);
  expect(artifact.sha256).toBe(digest("sha256", f.bytes));
  expect(artifact.shasum).toBe(digest("sha1", f.bytes));
  expect(
    releaseArchive(f.root, f.directory, version, artifact.sha256).integrity,
  ).toBe(`sha512-${digest("sha512", f.bytes, "base64")}`);
  expect(() =>
    releaseArchive(f.root, f.directory, version, "0".repeat(64)),
  ).toThrow("transport-digest");
  expect(() => releaseArchive(f.root, f.directory, version, "")).toThrow(
    "transport-digest",
  );
  writeFileSync(join(f.root, "notice.txt"), "tampered");
  expect(() => releaseArchive(f.root, f.directory, version)).toThrow(
    "body-drift",
  );
  writeFileSync(join(f.directory, "extra.tgz"), "unreviewed");
  expect(() => releaseArchive(f.root, f.directory, version)).toThrow(
    "archive-file-set",
  );
});
it("sourceOnly release audits require the bound transport digest from prepare", () => {
  const f = archiveFixture();
  expect(() =>
    releaseArchive(f.root, f.directory, version, undefined, {
      sourceOnly: true,
    }),
  ).toThrow("transport-digest-required");
  const expected = digest("sha256", f.bytes);
  expect(
    releaseArchive(f.root, f.directory, version, expected, {
      sourceOnly: true,
    }).sha256,
  ).toBe(expected);
});
it("full prepare audits also verify shipped relative runtime import closure", async () => {
  const writeTar = (files) => {
    const file = join(temp(), `abelxiaoxing-cadence-${version}.tgz`);
    writeFileSync(
      file,
      gzipSync(
        Buffer.concat([
          ...Object.entries(files).map(([name, body]) =>
            header(`package/${name}`, 48, body),
          ),
          Buffer.alloc(1024),
        ]),
      ),
    );
    return file;
  };
  await expect(
    auditReleaseImports(
      writeTar({
        "src/entry.mjs": 'import "./present.mjs";\n',
        "src/present.mjs": "export const ok = true;\n",
      }),
    ),
  ).resolves.toBeUndefined();
  await expect(
    auditReleaseImports(
      writeTar({
        "src/entry.mjs": 'import "./missing.mjs";\n',
      }),
    ),
  ).rejects.toThrow("package-import-missing");
});
it("confirmation reads the version and digests of one already audited tarball", () => {
  const f = archiveFixture();
  const sha256 = digest("sha256", f.bytes);
  expect(auditedArchive(f.directory, sha256)).toMatchObject({
    version,
    sha256,
    shasum: digest("sha1", f.bytes),
    integrity: `sha512-${digest("sha512", f.bytes, "base64")}`,
  });
  expect(() => auditedArchive(f.directory, "0".repeat(64))).toThrow(
    "transport-digest",
  );
  for (const file of [`abelxiaoxing-cadence-${version}-beta.1.tgz`, "x.tgz"]) {
    const directory = temp();
    writeFileSync(join(directory, file), f.bytes);
    expect(() => auditedArchive(directory)).toThrow("archive-file-set");
  }
  expect(() => auditedArchive(temp())).toThrow("archive-file-set");
  writeFileSync(join(f.directory, "extra.tgz"), "unreviewed");
  expect(() => auditedArchive(f.directory)).toThrow("archive-file-set");
});

function registryFixture(overrides = {}) {
  const bytes = Buffer.from("audited release bytes");
  const artifact = {
    shasum: digest("sha1", bytes),
    integrity: `sha512-${digest("sha512", bytes, "base64")}`,
  };
  const tarball = `https://registry.npmjs.org/${name}/-/cadence-${version}.tgz`;
  const metadata = {
    name,
    version,
    dist: { shasum: artifact.shasum, integrity: artifact.integrity, tarball },
  };
  const fetcher = vi.fn(async (url) => {
    if (url.endsWith(".tgz")) throw new Error("tarball read");
    if (url.endsWith("/latest"))
      return Response.json({ name, version: overrides.latest ?? version });
    return overrides.missing
      ? new Response("{}", { status: 404 })
      : Response.json({ ...metadata, ...overrides.metadata });
  });
  return { artifact, metadata, fetcher };
}
it("uses undici EnvHttpProxyAgent only when proxy env is set without Node env-proxy opt-in", async () => {
  const baseFetch = vi.fn(async () => Response.json({ ok: true }));
  const loadUndici = vi.fn();
  for (const [envInput, execArgv] of [
    [{}, []],
    [{ HTTPS_PROXY: "http://127.0.0.1:7890", NODE_USE_ENV_PROXY: "1" }, []],
    [{ https_proxy: "http://127.0.0.1:7890" }, ["--use-env-proxy"]],
  ]) {
    await withRegistryFetcher(
      async (fetcher) => {
        expect(fetcher).toBe(baseFetch);
      },
      { env: envInput, execArgv, baseFetch, loadUndici },
    );
  }
  expect(loadUndici).not.toHaveBeenCalled();

  const close = vi.fn(async () => {});
  const undiciFetch = vi.fn(async () => Response.json({ ok: true }));
  const instances = [];
  class FakeEnvHttpProxyAgent {
    constructor() {
      this.close = close;
      instances.push(this);
    }
  }
  const loader = vi.fn(async () => ({
    EnvHttpProxyAgent: FakeEnvHttpProxyAgent,
    fetch: undiciFetch,
  }));
  await expect(
    withRegistryFetcher(
      async (fetcher) => {
        await fetcher("https://registry.npmjs.org/test", { cache: "no-store" });
        throw new Error("boom");
      },
      {
        env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
        execArgv: [],
        baseFetch,
        loadUndici: loader,
      },
    ),
  ).rejects.toThrow("boom");
  expect(loader).toHaveBeenCalledOnce();
  expect(undiciFetch).toHaveBeenCalledWith("https://registry.npmjs.org/test", {
    cache: "no-store",
    dispatcher: instances[0],
  });
  expect(close).toHaveBeenCalledOnce();

  await withRegistryFetcher(
    async (fetcher) => {
      expect(fetcher).toBe(baseFetch);
    },
    {
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      execArgv: [],
      baseFetch,
      loadUndici: async () => {
        throw new Error("module not found");
      },
    },
  );
});

it("confirms both registry digests and latest from metadata alone, without any write request", async () => {
  const f = registryFixture();
  await expect(confirmPublished(version, f.artifact, f.fetcher)).resolves.toBe(
    "confirmed",
  );
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  for (const [url, options] of f.fetcher.mock.calls) {
    expect(url).not.toMatch(/\.tgz$/);
    expect(options.method).toBeUndefined();
  }
});
it("one observation says whether the version is public as latest yet", async () => {
  await expect(
    observePublished(
      version,
      registryFixture().artifact,
      registryFixture().fetcher,
    ),
  ).resolves.toBe(true);
  for (const overrides of [{ missing: true }, { latest: "2.0.38" }]) {
    const f = registryFixture(overrides);
    await expect(
      observePublished(version, f.artifact, f.fetcher),
    ).resolves.toBe(false);
  }
});
function fakeObservationClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}
it.each(["version", "latest"])(
  "one immediate check returns pending without polling when %s is still processing",
  async (phase) => {
    fakeObservationClock();
    const f = registryFixture({
      missing: phase === "version",
      latest: "2.0.38",
    });
    await expect(
      confirmPublished(version, f.artifact, f.fetcher),
    ).resolves.toBe("pending");
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    for (const [, options] of f.fetcher.mock.calls) {
      expect(options.method).toBeUndefined();
      expect(options.body).toBeUndefined();
      expect(options.headers).toBeUndefined();
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each(["headers", "json-body"])(
  "the per-request timeout aborts a stalled %s and joins the original read",
  async (phase) => {
    fakeObservationClock();
    const f = registryFixture();
    let signal,
      aborted = false;
    const fetcher = vi.fn((_, options) => {
      signal = options.signal;
      if (phase === "headers")
        return new Promise((_, reject) =>
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(signal.reason);
            },
            { once: true },
          ),
        );
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  controller.error(signal.reason);
                },
                { once: true },
              );
            },
          }),
        ),
      );
    });
    const outcome = confirmPublished(version, f.artifact, fetcher).catch(
      (error) => error,
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal.aborted).toBe(false);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await outcome).name).toBe("TimeoutError");
    expect(aborted).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each(["digest", "url"])(
  "a %s mismatch refuses before reading stale latest",
  async (kind) => {
    fakeObservationClock();
    const good = registryFixture();
    const dist = {
      ...good.metadata.dist,
      ...(kind === "digest"
        ? { shasum: "wrong" }
        : { tarball: "https://other.invalid/pkg.tgz" }),
    };
    const f = registryFixture({ metadata: { dist }, latest: "2.0.38" });
    await expect(
      confirmPublished(version, f.artifact, f.fetcher),
    ).rejects.toThrow(kind === "digest" ? "digest-mismatch" : "tarball-url");
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each([401, 403, 429, 500])(
  "confirmation does not disguise HTTP %s as propagation",
  async (status) => {
    fakeObservationClock();
    const f = registryFixture();
    const response = new Response("refused", { status });
    const fetcher = vi.fn(async () => response);
    await expect(
      confirmPublished(version, f.artifact, fetcher),
    ).rejects.toThrow(`registry-http-${status}`);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(response.bodyUsed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("does not detach a request or accept its late response after abort", async () => {
  fakeObservationClock();
  const f = registryFixture();
  let settled = false;
  const fetcher = vi.fn(
    (_, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            setTimeout(() => resolve(Response.json(f.metadata)), 10);
          },
          { once: true },
        );
      }),
  );
  const outcome = confirmPublished(version, f.artifact, fetcher).catch(
    (error) => {
      settled = true;
      return error;
    },
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(settled).toBe(false);
  expect(fetcher).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10);
  expect((await outcome).name).toBe("TimeoutError");
  expect(settled).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["shasum", "integrity", "url", "latest"])(
  "refuses a published %s mismatch without repairing the registry",
  async (kind) => {
    const f = registryFixture();
    const dist =
      kind === "shasum"
        ? { shasum: "0".repeat(40) }
        : kind === "integrity"
          ? { integrity: "sha512-wrong" }
          : kind === "url"
            ? { tarball: "https://other.invalid/package.tgz" }
            : {};
    const bad = registryFixture({
      metadata: { dist: { ...f.metadata.dist, ...dist } },
      ...(kind === "latest" ? { latest: "2.0.40" } : {}),
    });
    await expect(
      confirmPublished(version, bad.artifact, bad.fetcher),
    ).rejects.toThrow("npm-release-");
    expect(bad.fetcher.mock.calls.length).toBeLessThanOrEqual(2);
  },
);
it.each(["success", "failure", undefined])(
  "the report keeps the %s publish receipt and fails only on errors or an unsucceeded pending publish",
  (outcome) => {
    const sha = "a".repeat(64);
    const confirmed = confirmationReport(outcome, version, sha, "confirmed");
    expect(confirmed.failed).toBe(false);
    expect(confirmed.text).toContain(`${name}@${version}`);
    const pending = confirmationReport(outcome, version, sha, "pending");
    expect(pending.failed).toBe(outcome !== "success");
    expect(pending.text).toContain("still processing");
    const failed = confirmationReport(
      outcome,
      version,
      sha,
      new Error("npm-release-published-digest-mismatch"),
    );
    expect(failed.failed).toBe(true);
    expect(failed.text).toContain("published-digest-mismatch");
    for (const { text } of [pending, failed]) {
      expect(text).toContain(`npm-release.mjs check <that directory> ${sha}`);
      expect(text).toContain("Do not rerun npm publish or the publish job");
    }
    if (outcome === "success")
      expect(pending.text).toContain("npm publish succeeded");
    else {
      for (const { text } of [confirmed, pending, failed])
        expect(text).not.toContain("npm publish succeeded");
      expect(pending.text).toContain(
        outcome === "failure" ? "npm publish failed" : "outcome is unknown",
      );
    }
  },
);

it("the parsed workflow isolates OIDC, pins actions and transports only the audited artifact", () => {
  const root = resolve(import.meta.dirname, "..");
  const file = join(root, ".github/workflows/publish.yml");
  const workflow = JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))",
        file,
      ],
      { encoding: "utf8" },
    ),
  );
  expect(workflow.on).toEqual({ push: { tags: ["v*"] } });
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.concurrency).toEqual({
    group: "npm-release",
    "cancel-in-progress": false,
  });
  const { prepare, publish } = workflow.jobs;
  expect(prepare.if).toContain("github.repository == 'abelxiaoxing/cadence'");
  expect(prepare.if).toContain("!github.event.forced");
  expect(prepare.permissions).toBeUndefined();
  expect(publish.needs).toBe("prepare");
  expect(publish["timeout-minutes"]).toBe(10);
  expect(publish.environment).toBe("npm-release");
  expect(publish.permissions).toEqual({
    contents: "read",
    "id-token": "write",
  });
  const runs = (job) =>
    job.steps
      .filter((s) => s.run)
      .map((s) => s.run)
      .join("\n");
  expect(runs(prepare)).toContain("bun run build");
  expect(runs(prepare)).not.toContain("bun run verify");
  expect(runs(prepare)).toContain("bun install --frozen-lockfile");
  expect(runs(prepare)).toContain(
    'bun pm pack --destination "$TMPDIR/release"',
  );
  expect(runs(publish)).not.toMatch(/bun |npm (install|ci|run|stage)|build:/);
  expect(runs(publish).match(/npm publish/g)).toHaveLength(1);
  expect(runs(publish)).toContain(
    "--ignore-scripts --registry https://registry.npmjs.org",
  );
  const fetchArtifact = publish.steps.find((s) =>
    s.uses?.startsWith("actions/download-artifact@"),
  );
  expect(fetchArtifact.with["artifact-ids"]).toBe(
    `\${{ needs.prepare.outputs.artifact-id }}`,
  );
  expect(fetchArtifact.with["digest-mismatch"]).toBe("error");
  expect(publish.env.RELEASE_SHA256).toBe(
    `\${{ needs.prepare.outputs.sha256 }}`,
  );
  expect(runs(publish)).toContain(
    'audit "$TMPDIR/release" "$RELEASE_SHA256" --source-only',
  );
  const index = (job, text) =>
    job.steps.findIndex((s) => (s.run ?? s.uses ?? "").includes(text));
  expect(index(prepare, "preflight")).toBeLessThan(
    index(prepare, "bun install"),
  );
  expect(index(prepare, "bun run build")).toBeLessThan(
    index(prepare, "bun pm pack"),
  );
  expect(index(prepare, "bun pm pack")).toBeLessThan(
    index(prepare, "npm-release.mjs audit"),
  );
  expect(index(prepare, "npm-release.mjs audit")).toBeLessThan(
    index(prepare, "actions/upload-artifact@"),
  );
  expect(index(publish, "preflight")).toBeLessThan(
    index(publish, "npm publish"),
  );
  expect(index(publish, "actions/download-artifact@")).toBeLessThan(
    index(publish, "npm-release.mjs audit"),
  );
  expect(index(publish, "npm-release.mjs audit")).toBeLessThan(
    index(publish, "npm publish"),
  );
  expect(index(publish, "npm publish")).toBeLessThan(
    index(publish, "npm-release.mjs confirm"),
  );
  expect(publish.steps.at(-1).if).toContain(
    "steps.publish.outcome == 'failure'",
  );
  expect(publish.steps.at(-1).env.RELEASE_PUBLISH_OUTCOME).toBe(
    `\${{ steps.publish.outcome }}`,
  );
  for (const job of [prepare, publish]) {
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(runs(job)).toContain("umask 077");
    expect(runs(job)).toContain(
      'mktemp -d "$RUNNER_TEMP/cadence-release.XXXXXXXX"',
    );
    expect(runs(job)).toContain("TMPDIR=%s\\nTEMP=%s\\nTMP=%s\\n");
    expect(runs(job)).toContain("node scripts/npm-release.mjs preflight");
    expect(job["continue-on-error"]).toBeUndefined();
    for (const step of job.steps)
      expect(step["continue-on-error"]).toBeUndefined();
    for (const step of job.steps.filter((s) => s.uses)) {
      expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
      if (step.uses.startsWith("actions/checkout@")) {
        expect(step.with.ref).toBe(`\${{ github.sha }}`);
        expect(step.with["persist-credentials"]).toBe(false);
      }
    }
  }
  expect(readFileSync(file, "utf8")).not.toMatch(
    /secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|tags-filter=slow|workflow_dispatch|pull_request/,
  );
});
