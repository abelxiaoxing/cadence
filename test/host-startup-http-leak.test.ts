/** Host startup failure after owner acquisition must close the HTTP listener.
 * A models.json that passes the pre-bind Pi check but is refused by the SDK
 * during models.load() fails inside createServiceHost after http.listen()
 * and owner creation. With no lifetime, the refusal must still release the
 * fixed port so an in-process retry can bind it. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { networkKeys } from "../src/sdk-network.ts";
import { createServiceHost } from "../src/service/host.ts";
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

const PORT = 18777;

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

function hostInput(
  workspace: string,
  stateHome: string,
  agentDir: string,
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
        port: PORT,
        proxy: null,
      },
    },
  };
}

async function connectErrorCode(): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: PORT });
    socket.once("connect", () => {
      socket.destroy();
      resolve(null);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code ?? "error");
    });
  });
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "host-startup-http-leak-"));
  const workspace = join(dir, "project"),
    stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    web = join(dir, "web");
  mkdirSync(workspace, { mode: 0o700 });
  mkdirSync(stateHome, { mode: 0o700 });
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
  // Passes checkPiSources (pre-bind) but the SDK refuses it in
  // models.load(): a provider defining models with no baseUrl.
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        custom: { api: "openai-completions", models: [{ id: "m" }] },
      },
    }),
    { mode: 0o600 },
  );
  writeWebAssets(web, sourceContract);
  return {
    dir,
    input: hostInput(workspace, stateHome, agentDir),
    options: {
      contractHash: sourceContract,
      deferRuntime: true as const,
      webDirectory: web,
    },
  };
}

it("post-owner startup refusal closes the HTTP listener on a fixed port", async () => {
  const fixtures: ReturnType<typeof makeFixture>[] = [];
  try {
    const first = makeFixture();
    fixtures.push(first);
    const refused = await createServiceHost(first.input, first.options).catch(
      (error) => error,
    );
    expect(refused).toBeInstanceOf(StartupRefusal);
    expect(startupReport(refused)).toMatchObject({
      status: "quarantined",
      stage: "pi-runtime",
    });

    // The refused host must not leave the listener bound.
    expect(await connectErrorCode()).toBe("ECONNREFUSED");

    // A retry on the same fixed port (fresh state, so only the port can
    // block it) must reach the same post-owner refusal, not fail at
    // http.listen() with EADDRINUSE / an unbound bind error.
    const second = makeFixture();
    fixtures.push(second);
    const retried = await createServiceHost(second.input, second.options).catch(
      (error) => error,
    );
    expect(retried).toBeInstanceOf(StartupRefusal);
    expect(startupReport(retried)).toMatchObject({
      status: "quarantined",
      stage: "pi-runtime",
    });
    expect(await connectErrorCode()).toBe("ECONNREFUSED");
  } finally {
    for (const fixture of fixtures)
      rmSync(fixture.dir, { recursive: true, force: true });
  }
});
