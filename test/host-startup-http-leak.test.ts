/** Regression: a post-owner startup failure must not leak the bound HTTP
 * listener. `http.listen()` runs before the try block in createServiceHost,
 * so the owner branch of its catch must close the listener just like the
 * non-owner branch does. A models.json that passes the pre-bind Pi check but
 * is refused by the Pi SDK in models.load() (a provider with models but no
 * baseUrl) fails after ServiceOwner creation, on a fixed port. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { networkKeys } from "../src/sdk-network.ts";
import { createServiceHost, type HostLifetime } from "../src/service/host.ts";
import {
  type HostInput,
  StartupRefusal,
  startupReport,
} from "../src/service/runtime.ts";
import { sourceContract } from "./helpers/source-build.ts";

beforeEach(() => {
  for (const key of networkKeys) vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

/** The package's fixed public closure plus exactly 20 KaTeX faces. */
const WEB_ASSETS = [
  "index.html",
  "assets/start.js",
  "assets/app.webmanifest",
  "assets/icon.svg",
  "assets/icon-192.png",
  "assets/icon-512.png",
  "assets/icon-maskable-512.png",
  "assets/apple-touch-icon.png",
  "assets/cadence.js",
  "assets/cadence.css",
  "assets/react.js",
  "assets/rolldown-runtime.js",
  "assets/markdown.js",
  "assets/katex.js",
  "assets/highlight-extra.js",
  "assets/prism.js",
  "assets/legacy-history.js",
  "assets/overlays.js",
  "assets/timeline-client.js",
  "assets/vis-timeline.js",
  "assets/vis-timeline.css",
  "assets/KaTeX_AMS-Regular.woff2",
  "assets/KaTeX_Caligraphic-Bold.woff2",
  "assets/KaTeX_Caligraphic-Regular.woff2",
  "assets/KaTeX_Fraktur-Bold.woff2",
  "assets/KaTeX_Fraktur-Regular.woff2",
  "assets/KaTeX_Main-Bold.woff2",
  "assets/KaTeX_Main-BoldItalic.woff2",
  "assets/KaTeX_Main-Italic.woff2",
  "assets/KaTeX_Main-Regular.woff2",
  "assets/KaTeX_Math-BoldItalic.woff2",
  "assets/KaTeX_Math-Italic.woff2",
  "assets/KaTeX_SansSerif-Bold.woff2",
  "assets/KaTeX_SansSerif-Italic.woff2",
  "assets/KaTeX_SansSerif-Regular.woff2",
  "assets/KaTeX_Script-Regular.woff2",
  "assets/KaTeX_Size1-Regular.woff2",
  "assets/KaTeX_Size2-Regular.woff2",
  "assets/KaTeX_Size3-Regular.woff2",
  "assets/KaTeX_Size4-Regular.woff2",
  "assets/KaTeX_Typewriter-Regular.woff2",
];

/** A self-consistent minimal build the real loadWebAssets accepts. */
function writeWebAssets(directory: string, contractHash: string): void {
  const sourceHash = createHash("sha256")
    .update("fixture-source")
    .digest("hex");
  const buildId = createHash("sha256")
    .update(JSON.stringify({ sourceHash, contractHash }))
    .digest("hex");
  for (const name of WEB_ASSETS) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `fixture-${name}\n`, { mode: 0o600 });
  }
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      schema: "cadence-web-assets/1",
      sourceHash,
      contractHash,
      buildId,
      assets: WEB_ASSETS.map((name) => ({
        name,
        bytes: Buffer.byteLength(`fixture-${name}\n`),
        sha256: createHash("sha256").update(`fixture-${name}\n`).digest("hex"),
        references: [],
      })),
    }),
    { mode: 0o600 },
  );
}

function writeAgentDir(agentDir: string): void {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      fixture: { type: "api_key", key: "fabricated-host-lifetime-key" },
    }),
    { mode: 0o600 },
  );
  // Passes Cadence's closed pre-bind Pi check (no baseUrl is not a schema
  // violation), but the Pi SDK refuses it in ModelRuntime.create when
  // models.load() runs after the owner has been created.
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        custom: {
          api: "openai-completions",
          models: [{ id: "m" }],
        },
      },
    }),
    { mode: 0o600 },
  );
}

function hostInput(
  workspace: string,
  stateHome: string,
  agentDir: string,
  port: number,
): HostInput {
  return {
    workspace,
    stateHome,
    environmentToken: null,
    config: {
      schema: "cadence-service-host/1",
      cwd: workspace,
      agentDir,
      tokenSource: "generated",
      tokenFile: null,
      http: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    },
  };
}

function recordingLifetime(): HostLifetime {
  return {
    successor: () => {},
    exit: () => {},
  };
}

/** Reserve a port, release it, and hand back the now-free fixed port. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

/** True only when something is still accepting TCP connections on the port. */
async function canConnect(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

it("a post-owner startup failure closes the bound HTTP listener", {
  timeout: 30_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-startup-http-leak-"));
  try {
    const workspace = join(dir, "project"),
      stateHome = join(dir, "state"),
      agentDir = join(dir, "agent"),
      web = join(dir, "web");
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(stateHome, { mode: 0o700 });
    writeAgentDir(agentDir);
    writeWebAssets(web, sourceContract);
    const port = await freePort();
    expect(port).toBeGreaterThan(0);

    const error = await createServiceHost(
      hostInput(workspace, stateHome, agentDir, port),
      { contractHash: sourceContract, deferRuntime: true, webDirectory: web },
      recordingLifetime(),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StartupRefusal);
    expect(startupReport(error)).toMatchObject({
      status: "quarantined",
      stage: "pi-runtime",
    });
    // The listener bound before the try block must have been closed by
    // the owner-branch catch; a leaked ServiceHttpServer still accepts.
    expect(await canConnect(port)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
