// Actual compiled bodies/filesystem/HTTP; no browser DOM or whole-owner acceptance.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import {
  browserIdentity,
  contractIdentity,
} from "../../scripts/build-identity.mjs";
import {
  publishedWebIdentity,
  publishWebOutput,
} from "../../scripts/web-output.ts";
import { ServiceHttpServer } from "../../src/service/http.ts";
import {
  ASSET_MEMBER_BYTES,
  ASSET_TOTAL_BYTES,
  assetMime,
  decodeAssetManifest,
  loadWebAssets,
  PUBLIC_PWA_ASSETS,
  PUBLIC_PWA_PATHS,
} from "../../src/service-assets.ts";
import * as store from "../../src/workspace.ts";
import { stripLegacyKatexFonts } from "../../web/build-katex-fonts";
import { extractVisStyles } from "../../web/build-vis-style";
import {
  type Fixture,
  httpFixture,
  request,
} from "../helpers/service-http-fixture.ts";

const fixtures: Fixture[] = [],
  servers: ServiceHttpServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.close();
  for (const f of fixtures.splice(0)) await f.server.close();
});
const source = resolve("web/dist");
it("shared plan proposal bytes participate in independently compiled build provenance", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-build-inputs-"));
  for (const name of [
    "src/abort-scope.ts",
    "src/worker-public.ts",
    "src/image-content.ts",
    "src/service-contract.ts",
    "src/service-client.ts",
    "src/service-http-client.ts",
    "src/service-wire.ts",
    "src/service/contracts",
  ]) {
    mkdirSync(dirname(join(dir, name)), { recursive: true, mode: 0o700 });
    cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  const before = contractIdentity(dir);
  expect(before).toBe(contractIdentity(resolve(".")));
  const proposal = join(dir, "src/service/contracts/workflow.ts");
  writeFileSync(
    proposal,
    `${readFileSync(proposal, "utf8")}\n// changed input\n`,
  );
  expect(contractIdentity(dir)).not.toBe(before);
  const afterPlan = contractIdentity(dir);
  const image = join(dir, "src/image-content.ts");
  writeFileSync(
    image,
    `${readFileSync(image, "utf8")}\n// changed image bound\n`,
  );
  expect(contractIdentity(dir)).not.toBe(afterPlan);

  for (const name of [
    "web/src",
    "web/index.html",
    "web/vite.config.ts",
    "web/build-katex-fonts.ts",
    "web/build-vis-style.ts",
    "scripts/build-web.mjs",
    "scripts/build-identity.mjs",
    "scripts/audit-notices.mjs",
    "scripts/web-output.ts",
    "provenance/bundled-notices.json",
    "licenses/bundled-web.txt",
    "src/service-assets.ts",
    "package.json",
    "bun.lock",
  ]) {
    mkdirSync(dirname(join(dir, name)), { recursive: true, mode: 0o700 });
    cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  const beforeHelper = browserIdentity(dir);
  const helper = join(dir, "src/abort-scope.ts");
  writeFileSync(
    helper,
    `${readFileSync(helper, "utf8")}\n// changed cancellation behavior\n`,
  );
  const afterHelper = browserIdentity(dir);
  expect(afterHelper.sourceHash).toBe(beforeHelper.sourceHash);
  expect(afterHelper.contractHash).not.toBe(beforeHelper.contractHash);
  expect(afterHelper.buildId).not.toBe(beforeHelper.buildId);
});
it("loads exact compiled closure and all 20 WOFF2 KaTeX fonts, keeping lazy assets out of initial HTML", () => {
  const { manifest, assets } = loadWebAssets(source);
  const fonts = manifest.assets.filter((a) =>
    /\.(woff2|woff|ttf)$/.test(a.name),
  );
  expect(fonts).toHaveLength(20);
  expect(fonts.every((f) => f.name.endsWith(".woff2"))).toBe(true);
  for (const font of fonts) {
    const body = readFileSync(
      join("node_modules/katex/dist/fonts", font.name.slice("assets/".length)),
    );
    expect(font.sha256).toBe(createHash("sha256").update(body).digest("hex"));
  }
  const base = `/ui/${manifest.buildId}/assets/`;
  const paths = new Set(assets.map((a) => a.path));
  const html = new TextDecoder().decode(
    assets.find((a) => a.path === "/app")?.bytes,
  );
  const urls = Array.from(
    html.matchAll(/(?:src|href)="([^"]+)"/g),
    ([, url]) => url,
  );
  expect(urls[0]).toBe("/assets/start.js");
  expect(
    urls
      .slice(1)
      .every(
        (url) =>
          (url.startsWith(base) || PUBLIC_PWA_PATHS.has(url)) && paths.has(url),
      ),
  ).toBe(true);
  expect(urls).not.toContain(`${base}vis-timeline.css`);
  expect(urls).not.toContain(`${base}highlight-extra.js`);
  expect(urls).not.toContain(`${base}katex.js`);
  expect(urls).not.toContain(`${base}prism.js`);
  expect(urls).not.toContain(`${base}legacy-history.js`);
  expect(urls).not.toContain(`${base}overlays.js`);
  expect(paths.has(`${base}vis-timeline.css`)).toBe(true);
  expect(paths.has(`${base}highlight-extra.js`)).toBe(true);
  expect(paths.has(`${base}katex.js`)).toBe(true);
  expect(paths.has(`${base}prism.js`)).toBe(true);
  expect(paths.has(`${base}legacy-history.js`)).toBe(true);
  expect(paths.has(`${base}overlays.js`)).toBe(true);
  expect(urls).toContain("/assets/app.webmanifest");
  expect(urls).toContain("/assets/icon.svg");
  expect(urls).toContain("/assets/apple-touch-icon.png");
  expect(html).not.toContain('crossorigin="use-credentials"');
  expect(html).toContain("interactive-widget=resizes-content");
  expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
  expect(html).toContain(
    'name="apple-mobile-web-app-status-bar-style" content="default"',
  );
  expect(html).toContain('name="theme-color"');
  for (const file of manifest.assets.filter(
    (file) =>
      file.name !== "index.html" &&
      file.name !== "assets/start.js" &&
      !PUBLIC_PWA_ASSETS.has(file.name),
  ))
    expect(paths.has(`/ui/${manifest.buildId}/${file.name}`)).toBe(true);
  for (const name of PUBLIC_PWA_ASSETS)
    expect(paths.has(`/${name}`)).toBe(true);
  for (const a of manifest.assets)
    for (const ref of a.references)
      expect(manifest.assets.some((b) => b.name === ref)).toBe(true);
  expect(new Set(manifest.assets.map((a) => a.name)).size).toBe(
    manifest.assets.length,
  );
});
it("refuses unknown names, collision, missing reference, size overflow, changed body, and linked root", () => {
  const { manifest } = loadWebAssets(source);
  expect(() => assetMime("assets/fonts/x.woff2")).toThrow();
  expect(() => assetMime("assets/KaTeX_Main-Regular.woff")).toThrow();
  expect(() => assetMime("assets/KaTeX_Main-Regular.ttf")).toThrow();
  expect(() => assetMime("../secret.js")).toThrow();
  expect(() =>
    decodeAssetManifest({
      ...manifest,
      assets: [...manifest.assets, manifest.assets[0]],
    }),
  ).toThrow();
  expect(() =>
    decodeAssetManifest({
      ...manifest,
      assets: manifest.assets.map((a, i) =>
        i ? a : { ...a, references: ["https://evil.test/script.js"] },
      ),
    }),
  ).toThrow();
  expect(() =>
    decodeAssetManifest({
      ...manifest,
      assets: manifest.assets.map((a, i) =>
        i ? a : { ...a, bytes: ASSET_MEMBER_BYTES + 1 },
      ),
    }),
  ).toThrow();
  expect(() =>
    decodeAssetManifest({
      ...manifest,
      assets: manifest.assets.map((a) => ({ ...a, bytes: ASSET_MEMBER_BYTES })),
    }),
  ).toThrow();
  expect(ASSET_TOTAL_BYTES).toBe(64 * 1024 * 1024);
  const dir = mkdtempSync(join(tmpdir(), "web-assets-"));
  cpSync(source, join(dir, "copy"), { recursive: true });
  writeFileSync(join(dir, "copy/assets/cadence.js"), "altered");
  expect(() => loadWebAssets(join(dir, "copy"))).toThrow("asset-body-refused");
  symlinkSync(source, join(dir, "alias"), "dir");
  expect(() => loadWebAssets(join(dir, "alias"))).toThrow();
});
it("serves compiled flat fonts/JS/CSS behind auth with exact MIME and explicit CSP policy", async () => {
  const f = await httpFixture();
  fixtures.push(f);
  const { manifest, assets } = loadWebAssets(source);
  const server = new ServiceHttpServer({
    policy: {
      schema: "cadence-service-http/1",
      host: "127.0.0.1",
      port: 0,
      proxy: null,
    },
    auth: f.auth,
    adapters: f.adapters,
    build: {
      contractHash: manifest.contractHash,
      assets: {
        buildId: manifest.buildId,
        sourceHash: manifest.sourceHash,
        contractHash: manifest.contractHash,
      },
    },
    assets,
  });
  servers.push(server);
  const origin = await server.listen();
  server.admit();
  for (const asset of assets) {
    const response = await fetch(`${origin}${asset.path}`, {
      headers: { "X-Cadence-Local": f.local },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(asset.contentType);
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.byteLength).toBe(asset.bytes.byteLength);
    expect(createHash("sha256").update(received).digest("hex")).toBe(
      createHash("sha256").update(asset.bytes).digest("hex"),
    );
  }
  const response = await request(origin, "/app", {
    headers: { "x-cadence-local": f.local },
  });
  expect(response.headers["content-security-policy"]).toContain(
    "script-src 'self'",
  );
  expect(response.headers["content-security-policy"]).toContain(
    "manifest-src 'self'",
  );
  expect(response.headers["content-security-policy"]).toContain(
    "style-src-elem 'self'; style-src-attr 'unsafe-inline'",
  );
  expect(response.headers["content-security-policy"]).not.toContain(
    "unsafe-eval",
  );
  expect(response.headers["referrer-policy"]).toBe("no-referrer");
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers.pragma).toBe("no-cache");
  expect(response.headers.expires).toBe("0");
  expect(response.headers["cdn-cache-control"]).toBe("no-store");
  expect(response.headers["cloudflare-cdn-cache-control"]).toBe("no-store");
  expect(response.headers["x-accel-expires"]).toBe("0");
  expect(response.headers.vary).toBe("Cookie");
  expect(response.headers["x-cadence-web-build"]).toBe(manifest.buildId);
  const busted = await request(origin, `/app?v=${manifest.buildId}`, {
    headers: { "x-cadence-local": f.local },
  });
  expect(busted.status).toBe(200);
  expect(busted.headers["x-cadence-web-build"]).toBe(manifest.buildId);
  const startJs = await request(origin, "/assets/start.js", {
    headers: { "x-cadence-local": f.local },
  });
  expect(startJs.status).toBe(200);
  expect(startJs.headers["cache-control"]).toBe("no-store");
  expect(startJs.headers["cloudflare-cdn-cache-control"]).toBe("no-store");
  expect(startJs.headers["content-encoding"]).toBeUndefined();
  const cadenceUrl = `/ui/${manifest.buildId}/assets/cadence.js`;
  const cadenceManifest = manifest.assets.find(
    (entry) => entry.name === "assets/cadence.js",
  );
  expect(cadenceManifest).toBeDefined();
  if (!cadenceManifest) throw new Error("missing cadence.js manifest entry");
  const rawCadence = await request(origin, cadenceUrl, {
    headers: { "x-cadence-local": f.local },
  });
  expect(rawCadence.status).toBe(200);
  expect(rawCadence.headers["cache-control"]).toBe(
    "private, max-age=31536000, immutable",
  );
  expect(rawCadence.headers.pragma).toBeUndefined();
  expect(rawCadence.headers.expires).toBeUndefined();
  expect(rawCadence.headers["cdn-cache-control"]).toBe("no-store");
  expect(rawCadence.headers["cloudflare-cdn-cache-control"]).toBe("no-store");
  expect(rawCadence.headers["surrogate-control"]).toBe("no-store");
  expect(rawCadence.headers["x-accel-expires"]).toBe("0");
  expect(rawCadence.headers.vary).toBe("Accept-Encoding");
  expect(rawCadence.headers["content-encoding"]).toBeUndefined();
  const identityEtag = rawCadence.headers.etag as string;
  expect(identityEtag).toBe(`"${cadenceManifest.sha256}"`);

  const gzipCadence = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "gzip",
    },
  });
  expect(gzipCadence.status).toBe(200);
  expect(gzipCadence.headers["content-encoding"]).toBe("gzip");
  expect(gzipCadence.headers.vary).toBe("Accept-Encoding");
  expect(gzipCadence.headers["cache-control"]).toBe(
    "private, max-age=31536000, immutable",
  );
  expect(gzipCadence.headers.pragma).toBeUndefined();
  expect(gzipCadence.headers.expires).toBeUndefined();
  const gzipEtag = gzipCadence.headers.etag as string;
  expect(gzipEtag).toBe(`"${cadenceManifest.sha256}-gzip"`);
  expect(
    createHash("sha256").update(gunzipSync(gzipCadence.raw)).digest("hex"),
  ).toBe(cadenceManifest.sha256);

  // Representation-isolated If-None-Match: identity ETag must NOT 304 a gzip request.
  const crossRep = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "gzip",
      "if-none-match": identityEtag,
    },
  });
  expect(crossRep.status).toBe(200);
  expect(crossRep.headers["content-encoding"]).toBe("gzip");
  expect(crossRep.headers.etag).toBe(gzipEtag);

  // Matching gzip ETag (including weak W/ prefix in comma list) returns 304 without body.
  const hit304 = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "gzip",
      "if-none-match": `"other", W/${gzipEtag}`,
    },
  });
  expect(hit304.status).toBe(304);
  expect(hit304.headers.etag).toBe(gzipEtag);
  expect(hit304.headers.vary).toBe("Accept-Encoding");
  expect(hit304.headers["cache-control"]).toBe(
    "private, max-age=31536000, immutable",
  );
  expect(hit304.headers["content-encoding"]).toBeUndefined();
  expect(hit304.raw.byteLength).toBe(0);

  // Brotli negotiation takes priority over gzip with its own isolated ETag.
  const brCadence = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "gzip, br",
    },
  });
  expect(brCadence.status).toBe(200);
  expect(brCadence.headers["content-encoding"]).toBe("br");
  expect(brCadence.headers.vary).toBe("Accept-Encoding");
  const brEtag = brCadence.headers.etag as string;
  expect(brEtag).toBe(`"${cadenceManifest.sha256}-br"`);
  expect(
    createHash("sha256")
      .update(brotliDecompressSync(brCadence.raw))
      .digest("hex"),
  ).toBe(cadenceManifest.sha256);

  // Cross-representation isolation: gzip ETag must not 304 a br request.
  const brCross = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "br, gzip",
      "if-none-match": gzipEtag,
    },
  });
  expect(brCross.status).toBe(200);
  expect(brCross.headers["content-encoding"]).toBe("br");
  expect(brCross.headers.etag).toBe(brEtag);

  // Matching br ETag returns 304; explicit br;q=0 falls back to gzip.
  const br304 = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "br, gzip",
      "if-none-match": brEtag,
    },
  });
  expect(br304.status).toBe(304);
  expect(br304.headers.etag).toBe(brEtag);
  expect(br304.raw.byteLength).toBe(0);

  const brRefused = await request(origin, cadenceUrl, {
    headers: {
      "x-cadence-local": f.local,
      "accept-encoding": "br;q=0, gzip",
    },
  });
  expect(brRefused.status).toBe(200);
  expect(brRefused.headers["content-encoding"]).toBe("gzip");
  expect(brRefused.headers.etag).toBe(gzipEtag);

  // Pre-compressed WOFF2 font is never double-gzipped.
  const fontRes = await request(
    origin,
    `/ui/${manifest.buildId}/assets/KaTeX_Main-Regular.woff2`,
    {
      headers: {
        "x-cadence-local": f.local,
        "accept-encoding": "gzip",
      },
    },
  );
  expect(fontRes.status).toBe(200);
  expect(fontRes.headers["content-encoding"]).toBeUndefined();
  expect(fontRes.headers["cache-control"]).toBe(
    "private, max-age=31536000, immutable",
  );
  for (const old of [
    "/assets/cadence.js",
    `/ui/${"0".repeat(64)}/assets/cadence.js`,
  ])
    expect(
      (await request(origin, old, { headers: { "x-cadence-local": f.local } }))
        .status,
    ).not.toBe(200);
  for (const pwaPath of PUBLIC_PWA_PATHS) {
    const first = await request(origin, pwaPath);
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, no-cache");
    const etag = first.headers.etag;
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const cached = await request(origin, pwaPath, {
      headers: { "if-none-match": etag as string },
    });
    expect(cached.status).toBe(304);
  }
  expect((await request(origin, "/assets/start.js")).status).toBe(401);
  expect(
    (await request(origin, `/ui/${manifest.buildId}/assets/cadence.js`)).status,
  ).toBe(401);
  expect(
    (await request(origin, "/assets/KaTeX_Main-Regular.woff2")).status,
  ).toBe(401);
  expect(
    (
      await request(origin, "/assets/fonts/KaTeX_Main-Regular.woff2", {
        headers: { "x-cadence-local": f.local },
      })
    ).status,
  ).not.toBe(200);
});

it("strips legacy WOFF and TTF fallbacks from reviewed KaTeX CSS while keeping all 20 WOFF2 faces", () => {
  const original = readFileSync(
    "node_modules/katex/dist/katex.min.css",
    "utf8",
  );
  const stripped = stripLegacyKatexFonts(original);
  expect(stripped.match(/\.woff2\)\s*format\("woff2"\)/g)).toHaveLength(20);
  expect(stripped).not.toMatch(
    /\.(?:woff|ttf)\b|format\("(?:woff|truetype)"\)/,
  );
  expect(() => stripLegacyKatexFonts(`${original}\n`)).toThrow(
    "unreviewed-katex-css",
  );
});

it("externalizes all 15 pinned vendor style literals without evaluating JS", () => {
  const original = readFileSync(
    "node_modules/vis-timeline/standalone/esm/vis-timeline-graph2d.mjs",
    "utf8",
  );
  const { code, css } = extractVisStyles(original);
  expect(css).toContain(".vis-timeline");
  expect(css).toContain(".vis-configuration");
  expect([...code.matchAll(/styleInject\(/g)]).toHaveLength(1); // unused function definition only
  expect(() => extractVisStyles(`${original}\n`)).toThrow(
    "unreviewed-vis-body",
  );
});

function inventory(directory: string): unknown {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [
      entry.name,
      entry.isDirectory()
        ? inventory(join(directory, entry.name))
        : createHash("sha256")
            .update(readFileSync(join(directory, entry.name)))
            .digest("hex"),
    ]);
}
it.each(["extra", "dirty", "partial", "trimmed-manifest"])(
  "publication refuses and preserves %s prior output before moving anything",
  (fault) => {
    const dir = mkdtempSync(join(tmpdir(), "web-publish-")),
      target = join(dir, "dist"),
      run = join(dir, "run");
    mkdirSync(run, { mode: 0o700 });
    cpSync(source, target, { recursive: true });
    const expected = publishedWebIdentity(target);
    if (fault === "extra")
      writeFileSync(join(target, "foreign.txt"), "user bytes");
    if (fault === "dirty")
      writeFileSync(join(target, "assets/cadence.js"), "user bytes");
    if (fault === "partial" || fault === "trimmed-manifest")
      unlinkSync(join(target, "assets/KaTeX_Main-Regular.woff2"));
    if (fault === "trimmed-manifest") {
      const path = join(target, "manifest.json"),
        manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.assets = manifest.assets.filter(
        (a: { name: string }) => a.name !== "assets/KaTeX_Main-Regular.woff2",
      );
      for (const asset of manifest.assets)
        asset.references = asset.references.filter(
          (name: string) => name !== "assets/KaTeX_Main-Regular.woff2",
        );
      writeFileSync(path, JSON.stringify(manifest));
    }
    const before = inventory(target),
      backup = join(run, "previous-dist");
    expect(() => publishedWebIdentity(target)).toThrow();
    expect(() => publishWebOutput(source, target, backup, expected)).toThrow();
    expect(inventory(target)).toEqual(before);
    expect(existsSync(backup)).toBe(false);
  },
);
it("a failed candidate leaves the prior published tree untouched; exact output may publish", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-publish-")),
    target = join(dir, "dist"),
    bad = join(dir, "bad"),
    run = join(dir, "run");
  mkdirSync(run, { mode: 0o700 });
  cpSync(source, target, { recursive: true });
  cpSync(source, bad, { recursive: true });
  writeFileSync(join(bad, "assets/cadence.js"), "bad build");
  const expected = publishedWebIdentity(target),
    before = inventory(target),
    backup = join(run, "previous-dist");
  expect(() => publishWebOutput(bad, target, backup, expected)).toThrow();
  expect(inventory(target)).toEqual(before);
  expect(existsSync(backup)).toBe(false);
  publishWebOutput(source, target, backup, expected);
  expect(inventory(target)).toEqual(before);
  expect(inventory(backup)).toEqual(before);
});
it("refuses leaf/ancestor/hard links, query names, and an inconsistent build identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-unsafe-")),
    target = join(dir, "dist");
  cpSync(source, target, { recursive: true });
  unlinkSync(join(target, "assets/cadence.js"));
  symlinkSync(
    join(source, "assets/cadence.js"),
    join(target, "assets/cadence.js"),
  );
  expect(() => loadWebAssets(target)).toThrow();
  unlinkSync(join(target, "assets/cadence.js"));
  linkSync(join(target, "assets/react.js"), join(target, "assets/cadence.js"));
  expect(() => loadWebAssets(target)).toThrow();
  symlinkSync(dir, join(dir, "alias"), "dir");
  expect(() => loadWebAssets(join(dir, "alias/dist"))).toThrow();
  const { manifest } = loadWebAssets(source);
  expect(() =>
    decodeAssetManifest({ ...manifest, buildId: "0".repeat(64) }),
  ).toThrow();
  expect(() => assetMime("assets/cadence.js?extra")).toThrow();
});
it("loads exact bodies hard-linked into a package manager's store (Bun's default install)", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-store-")),
    target = join(dir, "dist"),
    store = join(dir, "store");
  cpSync(source, target, { recursive: true });
  mkdirSync(join(store, "assets"), { recursive: true });
  const { manifest, identity } = loadWebAssets(source);
  for (const name of ["manifest.json", ...manifest.assets.map((a) => a.name)])
    linkSync(join(target, name), join(store, name));
  expect(loadWebAssets(target).identity).toBe(identity);
});
it("detects ordinary read-time replacement, not just matching returned body hashes (injected interleaving)", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-read-change-")),
    target = join(dir, "dist");
  cpSync(source, target, { recursive: true });
  const original = store.readBounded;
  const read = vi
    .spyOn(store, "readBounded")
    .mockImplementation((path, bound, packaged) => {
      const bytes = original(path, bound, packaged);
      if (path === join(target, "assets/cadence.js")) {
        unlinkSync(path);
        writeFileSync(path, bytes ?? ""); // identical returned bytes, different selected incarnation
      }
      return bytes;
    });
  expect(() => loadWebAssets(target)).toThrow("asset-read-changed");
  expect(read).toHaveBeenCalled();
});
