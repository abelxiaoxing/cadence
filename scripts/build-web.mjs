// Real Vite outputs, private parallel double build, exact body/reference closure. No installs.

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assetMime,
  decodeAssetManifest,
  loadWebAssets,
  PUBLIC_PWA_PATHS,
  webBuildBase,
} from "../src/service-assets.ts";
import { auditNotices } from "./audit-notices.mjs";
import { browserIdentity, digest, inputFiles } from "./build-identity.mjs";
import { publishedWebIdentity, publishWebOutput } from "./web-output.ts";

const root = resolve(import.meta.dirname, "..");
const inputs = (at) => inputFiles(root, at);
const sourceIdentity = () => browserIdentity(root);
const identity = sourceIdentity();
const MAX_LOG_BYTES = 4 * 1024 * 1024;

function runProduce(run, name) {
  return new Promise((resolveRun) => {
    const env = Object.fromEntries(
      ["PATH", "SystemRoot", "WINDIR"]
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    );
    const home = join(run, `${name}-home`);
    const buildTemp = join(run, `${name}-tmp`);
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(buildTemp, { mode: 0o700 });
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: buildTemp,
      TMP: buildTemp,
      TEMP: buildTemp,
      NODE_ENV: "production",
      NO_COLOR: "1",
      TZ: "UTC",
    });
    const args = [fileURLToPath(import.meta.url), "--produce", join(run, name)];
    const child = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let bytes = 0;
    let overflow = false;
    const capture = (chunk) => {
      bytes += chunk.length;
      if (bytes <= MAX_LOG_BYTES) chunks.push(chunk);
      else if (!overflow) {
        overflow = true;
        child.kill();
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    let settled = false;
    const finish = (exit, signal, extra = "") => {
      if (settled) return;
      settled = true;
      const log = `${Buffer.concat(chunks).toString("utf8")}${extra}`;
      writeFileSync(join(run, `${name}.log`), log, { mode: 0o600 });
      resolveRun({
        name,
        executable: process.execPath,
        args,
        exit: overflow ? 1 : exit,
        signal,
      });
    };
    child.on("error", (error) => finish(1, null, `\n${error}`));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

if (process.argv[2] === "--produce") {
  const outDir = process.argv[3];
  if (!outDir || existsSync(outDir)) throw new Error("fresh-output-required");
  const { build } = await import("vite");
  const { default: config } = await import("../web/vite.config.ts");
  const outputs = await build({
    ...config,
    configFile: false,
    base: webBuildBase(identity.buildId),
    cacheDir: join(dirname(outDir), `${basename(outDir)}-vite-cache`),
    define: { __CADENCE_BUILD__: JSON.stringify(identity) },
    build: { ...config.build, outDir, write: false },
  });
  if (Array.isArray(outputs) || !("output" in outputs))
    throw new Error("single-build-required");
  const emitted = outputs.output.map((o) => ({
    name: o.fileName,
    type: o.type,
    sha256: o.type === "asset" ? digest(Buffer.from(o.source)) : undefined,
    imports: o.type === "chunk" ? o.imports : [],
    modules:
      o.type === "chunk"
        ? Object.entries(o.modules)
            .filter(([, module]) => module.renderedLength > 0)
            .map(([name]) => relative(root, name).replaceAll("\\", "/"))
            .sort()
        : [],
  }));
  const bodies = new Map();
  const references = new Map();
  for (const output of outputs.output) {
    const name = output.fileName;
    assetMime(name); // reviewed finite names, not expected-members derived from output
    if (bodies.has(name)) throw new Error("asset-collision");
    const body = Buffer.from(
      output.type === "chunk" ? output.code : output.source,
    );
    if (
      (output.type === "chunk" && output.map) ||
      (/\.(?:js|css|html)$/.test(name) &&
        (body.includes(root) ||
          /sourceMappingURL=/.test(body.toString("utf8"))))
    )
      throw new Error("nonportable-output");
    bodies.set(name, body);
    const refs = new Set(
      output.type === "chunk"
        ? [...output.imports, ...output.dynamicImports]
        : [],
    );
    const text = body.toString("utf8");
    const raw = name.endsWith(".css")
      ? [...text.matchAll(/url\(\s*["']?([^\s"')]+)["']?\s*\)/g)].map(
          (m) => m[1],
        )
      : name === "index.html"
        ? [...text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1])
        : name.endsWith(".webmanifest")
          ? (JSON.parse(text).icons ?? [])
              .map((icon) => icon?.src)
              .filter((src) => typeof src === "string")
          : [];
    if (name.endsWith(".js") && text.includes("assets/vis-timeline.css"))
      refs.add("assets/vis-timeline.css");
    for (const ref of raw) {
      if (/^(?:data:|https?:|\/\/|#)/.test(ref))
        throw new Error("nonlocal-asset-reference");
      refs.add(
        ref.startsWith(webBuildBase(identity.buildId))
          ? ref.slice(webBuildBase(identity.buildId).length)
          : ref === "/assets/start.js" || PUBLIC_PWA_PATHS.has(ref)
            ? ref.slice(1)
            : posix.join(posix.dirname(name), ref),
      );
    }
    references.set(name, [...refs].sort());
  }
  auditNotices(root, emitted, bodies);
  console.log(JSON.stringify({ emitted }));
  const manifest = decodeAssetManifest({
    schema: "cadence-web-assets/1",
    ...identity,
    assets: [...bodies]
      .sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([name, body]) => ({
        name,
        bytes: body.length,
        sha256: digest(body),
        references: references.get(name),
      })),
  });
  // Every KaTeX WOFF2 face must survive; legacy WOFF/TTF fallbacks are stripped.
  const fonts = readdirSync(
    fileURLToPath(
      new URL("../node_modules/katex/dist/fonts/", import.meta.url),
    ),
  )
    .filter((name) => name.endsWith(".woff2"))
    .sort();
  if (
    fonts.length !== 20 ||
    fonts.some((name) => !bodies.has(`assets/${name}`))
  )
    throw new Error("font-closure-incomplete");
  mkdirSync(outDir, { mode: 0o755 });
  chmodSync(outDir, 0o755);
  const assetsDir = join(outDir, "assets");
  mkdirSync(assetsDir, { mode: 0o755 });
  chmodSync(assetsDir, 0o755);
  for (const [name, body] of bodies) {
    const dest = join(outDir, name);
    writeFileSync(dest, body, { flag: "wx", mode: 0o644 });
    chmodSync(dest, 0o644);
  }
  const manifestPath = join(outDir, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: "wx",
    mode: 0o644,
  });
  chmodSync(manifestPath, 0o644);
  loadWebAssets(outDir);
} else {
  if (
    process.argv.length > 3 ||
    (process.argv[2] && process.argv[2] !== "--check")
  )
    throw new Error("build-arguments");
  const temp = resolve(tmpdir());
  if (
    process.env.TMPDIR !== temp ||
    process.env.TEMP !== temp ||
    process.env.TMP !== temp ||
    lstatSync(temp).isSymbolicLink() ||
    (process.platform !== "win32" && (lstatSync(temp).mode & 0o077) !== 0)
  )
    throw new Error("explicit-private-disk-temp-required");
  const target = join(root, "web/dist");
  // Existing output must already be an intact owned closure, not a backup target
  // for unknown/dirty/partial bytes. Check again after both builds, before rename.
  const prior = publishedWebIdentity(target);
  const run = mkdtempSync(join(temp, "web-build-"));
  // Successful builds/checks leave no temp; failures retain referenced evidence.
  process.on("exit", (code) => {
    if (code === 0) rmSync(run, { recursive: true, force: true });
  });
  const results = await Promise.all(
    ["first", "second"].map((name) => runProduce(run, name)),
  );
  const commands = results.map(({ executable, args, exit, signal }) => ({
    executable,
    args,
    exit,
    signal,
  }));
  writeFileSync(join(run, "commands.json"), JSON.stringify(commands, null, 2));
  const failed = results.find((result) => result.exit !== 0);
  if (failed) throw new Error(`web-build-failed: ${run}/${failed.name}.log`);
  const first = join(run, "first"),
    second = join(run, "second");
  const a = inputs(first),
    b = inputs(second);
  const normalized = (tuples, base) =>
    tuples.map(([name, hash]) => [relative(base, resolve(root, name)), hash]);
  if (
    JSON.stringify(normalized(a, first)) !==
    JSON.stringify(normalized(b, second))
  )
    throw new Error(`web-build-not-reproducible: ${run}`);
  if (JSON.stringify(identity) !== JSON.stringify(sourceIdentity()))
    throw new Error("build-source-changed");
  if (process.argv[2] === "--check") {
    loadWebAssets(target);
    if (
      JSON.stringify(normalized(inputs(target), target)) !==
      JSON.stringify(normalized(a, first))
    )
      throw new Error(`web-build-stale: ${run}`);
  } else {
    publishWebOutput(first, target, join(run, "previous-dist"), prior);
  }
  console.log(
    JSON.stringify({
      kind: "web-build",
      mode: process.argv[2] === "--check" ? "check" : "publish",
      run,
      ...identity,
      files: normalized(a, first),
    }),
  );
}
