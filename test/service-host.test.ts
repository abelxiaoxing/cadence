/** ISSUE-24 host lifetime: a runtime fault that lands after an accepted explicit
 * Stop must never start a successor self-restart (and must never exit 75, which
 * a supervisor would read as a restart); a fault before any stop keeps the
 * successor + exit 75 behavior. In-process host with a recording lifetime; no
 * real subprocesses. */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { networkKeys } from "../src/sdk-network.ts";
import { startupGuidance, stopService } from "../src/service/cli.ts";
import { createServiceHost, type HostLifetime } from "../src/service/host.ts";
import { RecoveryLog } from "../src/service/recovery-log.ts";
import {
  type HostInput,
  readHostConfig,
  StartupRefusal,
  startupReport,
} from "../src/service/runtime.ts";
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
    stateHome,
    agentDir,
    web,
    host,
    successors,
    exits,
    restart: async () => {
      const next = recordingLifetime();
      const saved = readHostConfig(host.coordination);
      const reopened = await createServiceHost(
        saved
          ? {
              workspace,
              stateHome,
              environmentToken: null,
              config: saved,
            }
          : hostInput(workspace, stateHome, agentDir),
        { contractHash: sourceContract, deferRuntime: true, webDirectory: web },
        next.lifetime,
      );
      return { host: reopened, ...next };
    },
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

it("genuine unconfirmed conversation closure refuses before owner registration without quarantine-looping", async () => {
  const started = await startHost();
  try {
    const c = started.host.coordination;
    expect((await stopService(c)).status).toBe("stopped");
    const sessionId = randomUUID();
    const cmdId = randomUUID();
    const cmdDir = join(
      c.directory,
      "conversation-commands-v1",
      "commands",
      cmdId,
    );
    const sessionsDir = join(
      c.directory,
      "conversation-commands-v1",
      "sessions",
    );
    mkdirSync(cmdDir, { recursive: true, mode: 0o700 });
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(cmdDir, "state.json"),
      JSON.stringify({
        status: "unknown",
        notice: "unconfirmed",
        omitted: { thinking: false, media: false, other: false },
        user: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(sessionsDir, `${sessionId}.json`),
      JSON.stringify({
        schema: "cadence-session-commands/1",
        id: sessionId,
        commands: [cmdId],
      }),
      { mode: 0o600 },
    );

    const error = await started.restart().catch((e) => e);
    expect(error).toBeInstanceOf(StartupRefusal);
    expect(startupReport(error)).toEqual({
      status: "refused",
      error: "quarantine",
      stage: "service",
    });
    // Nothing was registered or left quarantined on disk.
    expect(c.inspect().status).toBe("stopped");
    expect(existsSync(c.path("owner.lock"))).toBe(false);
  } finally {
    await started.close();
  }
});

it("damaged conversation-commands index and schema-invalid history-v2 archive and start cleanly", async () => {
  const started = await startHost();
  let reopened: Awaited<ReturnType<typeof started.restart>> | undefined;
  try {
    const c = started.host.coordination;
    expect((await stopService(c)).status).toBe("stopped");
    const badSession = join(
      c.directory,
      "conversation-commands-v1",
      "sessions",
      `${randomUUID()}.json`,
    );
    mkdirSync(dirname(badSession), { recursive: true, mode: 0o700 });
    writeFileSync(badSession, "{truncated-json", { mode: 0o600 });
    // Valid JSON that fails HistoryFormat schema validation (ContractError("invalid")).
    writeFileSync(
      join(c.directory, "history-v2", "format.json"),
      JSON.stringify({
        schema: "cadence-history-store/999",
        storeId: randomUUID(),
        workspaceId: randomUUID(),
        rootIdentity: "0".repeat(64),
      }),
      { mode: 0o600 },
    );

    reopened = await started.restart();
    expect(reopened.host.owner.state).toBe("idle");
    expect(existsSync(badSession)).toBe(false);
    const events = new RecoveryLog(c.files).events();
    const actions = events.flatMap((e) => e.actions);
    expect(actions).toContain("archived-history");
    expect(actions).toContain("archived-state");
    expect(
      readdirSync(join(c.files.namespace, "recovery-archive-v1")).length,
    ).toBeGreaterThanOrEqual(1);
  } finally {
    if (reopened) await reopened.host.http.close();
    await started.close();
  }
});

it("startupGuidance distinguishes persistent state refusals from transient quarantined restarts", () => {
  const input = hostInput("/tmp/project", "/tmp/state", "/tmp/agent");
  const invalidQuarantined = startupGuidance(
    { status: "quarantined", error: "invalid", stage: "service" },
    input,
  );
  expect(invalidQuarantined).toContain(
    "persisted service state failed validation",
  );
  expect(invalidQuarantined).not.toContain(
    "the next start recovers its registration automatically",
  );
  const preBindQuarantine = startupGuidance(
    { status: "refused", error: "quarantine", stage: "service" },
    input,
  );
  expect(preBindQuarantine).toContain("unconfirmed worker closure");
  const transientQuarantined = startupGuidance(
    { status: "quarantined", error: "unavailable", stage: "service" },
    input,
  );
  expect(transientQuarantined).toContain(
    "the next start recovers its registration automatically",
  );
});
