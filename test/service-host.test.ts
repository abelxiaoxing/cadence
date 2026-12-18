/** ISSUE-24 host lifetime: a runtime fault that lands after an accepted explicit
 * Stop must never start a successor self-restart (and must never exit 75, which
 * a supervisor would read as a restart); a fault before any stop keeps the
 * successor + exit 75 behavior. In-process host with a recording lifetime; no
 * real subprocesses. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { networkKeys } from "../src/sdk-network.ts";
import { stopService } from "../src/service/cli.ts";
import { createServiceHost, type HostLifetime } from "../src/service/host.ts";
import type { HostInput } from "../src/service/runtime.ts";
import { sourceContract } from "./helpers/source-build.ts";

// These lifetime tests exercise a direct-route fixture, never the developer's SDK proxy.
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
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          models: [{ id: "fixed", reasoning: false }],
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
        port: 0,
        proxy: null,
      },
    },
  };
}
function recordingLifetime() {
  const successors: HostInput[] = [];
  const exits: number[] = [];
  const lifetime: HostLifetime = {
    successor: (input) => {
      successors.push(input);
    },
    exit: (code) => {
      exits.push(code);
    },
  };
  return { lifetime, successors, exits };
}
/** One fresh in-process host: workspace, state, agent dir, minimal web build. */
async function startHost() {
  const dir = mkdtempSync(join(tmpdir(), "service-host-"));
  const workspace = join(dir, "project"),
    stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    web = join(dir, "web");
  mkdirSync(workspace, { mode: 0o700 });
  mkdirSync(stateHome, { mode: 0o700 });
  writeAgentDir(agentDir);
  writeWebAssets(web, sourceContract);
  const { lifetime, successors, exits } = recordingLifetime();
  const host = await createServiceHost(
    hostInput(workspace, stateHome, agentDir),
    { contractHash: sourceContract, deferRuntime: true, webDirectory: web },
    lifetime,
  );
  return {
    dir,
    workspace,
    host,
    successors,
    exits,
    close: async () => {
      await host.http.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("a fault after an accepted explicit stop never requests a successor or exits 75", async () => {
  const started = await startHost();
  try {
    // The accepted Stop settles the owner cleanly; the stop continuation has
    // reset stopRequested by the time this join returns.
    const stopped = await stopService(started.host.coordination);
    expect(stopped).toMatchObject({ status: "stopped" });
    expect(started.host.owner.state).toBe("stopped");
    // A late fault: the owner quarantines and reports it, but the host must
    // not self-restart after an accepted explicit stop.
    started.host.owner.quarantine();
    await vi.waitFor(() =>
      expect(started.host.owner.state).toBe("quarantined"),
    );
    // endAfterFault records its lifetime calls in microtasks; let any (buggy)
    // path settle before asserting it stayed silent.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started.successors).toEqual([]);
    expect(started.exits).toEqual([]);
  } finally {
    await started.close();
  }
});

it("a fault before any stop still requests a successor and exits 75", async () => {
  const started = await startHost();
  try {
    expect(started.host.owner.state).toBe("idle");
    started.host.owner.quarantine();
    await vi.waitFor(() =>
      expect(started.host.owner.state).toBe("quarantined"),
    );
    await vi.waitFor(() => expect(started.exits).toEqual([75]));
    expect(started.successors).toHaveLength(1);
    expect(started.successors[0].workspace).toBe(started.workspace);
  } finally {
    await started.close();
  }
});
