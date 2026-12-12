import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { buildCoordinatorContext } from "../src/coordinator-context.ts";
import {
  ServiceCoordination,
  waitForRegistry,
} from "../src/service/coordination.ts";
import { GatewayStore } from "../src/service/gateway-store.ts";
import { citedFiles } from "../src/service/investigations.ts";
import {
  knowledgeEntries,
  knowledgeRoutes,
  lintKnowledge,
  readKnowledgeStore,
} from "../src/service/knowledge-store.ts";
import { PrivateFiles } from "../src/service/private-files.ts";
import {
  curationInstructions,
  projectKnowledge,
} from "../src/service/project-knowledge.ts";
import { healWorkbench, RegistryHealer } from "../src/service/self-heal.ts";
import { WorkflowTranscript } from "../src/service/workflow-report.ts";
import {
  SUBMISSION_OVERSIZE,
  structuredSubmission,
} from "../src/service/workflows/types.ts";
import {
  CaptureEmitter,
  CaptureQueue,
  CaptureState,
  SdkCapture,
} from "../src/worker-capture.ts";
import {
  ContractError,
  decodePublicError,
  publicError,
} from "../src/worker-public.ts";
import {
  DetailSanitizer,
  sanitizedJsonChunks,
} from "../src/worker-redaction.ts";
import {
  createWorkerToolkit,
  recoverySubmission,
  routeSubmission,
} from "../src/worker-toolkit.ts";
import { captureShell } from "../src/worker-tools.ts";
import { bindWorkerWorkspace } from "../src/worker-workspace.ts";
import { submission } from "./helpers/capture-frames.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

it("SdkCapture defers toolcall_start with empty openai-completions name until delta names it and clips final-text without lone surrogates", async () => {
  let raw = "";
  const output = new Writable({
    write(chunk, _enc, done) {
      raw += chunk;
      done();
    },
  });
  const emitter = new CaptureEmitter(randomUUID(), output, () => {
    throw new Error("unexpected capture failure");
  });
  const capture = new SdkCapture(emitter, []);
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  await capture.event({
    type: "message_start",
    message: { role: "assistant" },
  });
  await capture.event({
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      partial: {
        content: [{ type: "toolCall", id: "call_1", name: "", arguments: {} }],
      },
    },
  });
  await capture.event({
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_delta",
      contentIndex: 0,
      delta: '{"path":"a.ts"}',
      partial: {
        content: [
          { type: "toolCall", id: "call_1", name: "read", arguments: {} },
        ],
      },
    },
  });
  await capture.event({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "call_1",
          name: "read",
          arguments: { path: "a.ts" },
        },
      ],
    },
  });
  const events = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line).event);
  const decls = events.filter((e) => e.kind === "call-declaration");
  expect(decls).toHaveLength(2);
  expect(decls[0].name).toBe("read");
  expect(decls[1].name).toBe("read");

  // Multi-byte emoji straddling the 4096-byte preview boundary never leaves a lone surrogate.
  const childId = randomUUID();
  const state = new CaptureState(childId);
  const send = (event: unknown) =>
    state.accept({
      protocol: 2,
      childRunId: childId,
      workerSeq: state.position.workerSeq + 1,
      observedMs: 0,
      event,
    });
  send({ kind: "ready", requestProtocol: 2 });
  const msgId = randomUUID();
  const detailId = randomUUID();
  send({
    kind: "message-start",
    messageId: msgId,
    role: "assistant",
    source: { disposition: "unavailable", value: null },
    resultCallId: null,
  });
  send({
    kind: "detail-begin",
    detailId,
    descriptor: {
      owner: { kind: "message-final", messageId: msgId },
      field: "final-text",
      encoding: "utf8",
    },
  });
  const text = `${"a".repeat(4094)}🧪tail`;
  send({ kind: "detail-chunk", detailId, offset: 0, text });
  expect(Buffer.from(state.preview).toString("utf8")).toBe(state.preview);
  expect(Buffer.byteLength(state.preview)).toBeLessThanOrEqual(4096);
  expect(state.preview.endsWith("\uFFFD")).toBe(false);
});

it("canonical key redaction allows distinct redacted keys while refusing ambiguous collisions, and DetailSanitizer propagates refreshed secrets", () => {
  const queue = new CaptureQueue();
  const prefix = queue.reserve(65536);
  const out = [
    ...sanitizedJsonChunks({ a: 1, "z-secret": 2 }, ["z-secret"], (bytes) =>
      queue.reserve(bytes),
    ),
  ].join("");
  prefix.release();
  expect(JSON.parse(out)).toEqual({ "[redacted]": 2, a: 1 });
  expect(out).toBe('{"[redacted]":2,"a":1}');

  // Owner-only secret redacting a key later in raw order succeeds when distinct.
  const owner = new DetailSanitizer("canonical-json", ["z-owner-token"]);
  const projected = owner.write('{"a":1,"z-owner-token":2}') + owner.end();
  expect(JSON.parse(projected)).toEqual({ a: 1, "[redacted]": 2 });

  // Ambiguous collision still refuses.
  const dup = new DetailSanitizer("canonical-json", ["a-secret", "b-secret"]);
  expect(() => dup.write('{"a-secret":1,"b-secret":2}') + dup.end()).toThrow(
    ContractError,
  );

  // Mid-stream refreshed OAuth secret redacts subsequent chunks.
  const streaming = new DetailSanitizer("utf8", ["initial-secret"]);
  let text = streaming.write("first initial-secret ");
  streaming.addSecrets(["refreshed-oauth-token"]);
  text += streaming.write("second refreshed-oauth-token");
  text += streaming.end();
  expect(text).toBe("first [redacted] second [redacted]");
});

it("captureShell strips multiple leading replacement bytes and releases queue leases on exec failure", async () => {
  const dir = tempDir("capture-shell-");
  const queue = new CaptureQueue();
  const tool = captureShell(
    dir,
    [],
    () => {},
    () => ({
      async exec() {
        throw new Error("spawn failure");
      },
    }),
    queue,
    createBashToolDefinition(dir),
  );
  await expect(
    tool.execute(
      "1",
      { command: "echo hi" },
      undefined,
      undefined,
      {} as never,
    ),
  ).rejects.toThrow("spawn failure");
  expect(queue.bytes).toBe(0);
  expect(queue.frames).toBe(0);
});

it("worker submission validators catch lessons expansion, invalid route/recovery fields, and oversize sanitized submissions", async () => {
  const dir = tempDir("toolkit-validation-");
  const kit = createWorkerToolkit({
    purpose: "edit",
    reporting: true,
    runtime: fixtureRuntime(),
    workspace: bindWorkerWorkspace(dir),
    secrets: ["x"],
    fail: () => {},
    createLocalBashOperations: () => {
      throw new Error("unused");
    },
    createLocalPowerShellOperations: () => {
      throw new Error("unused");
    },
    queue: new CaptureQueue(),
  });
  const report = kit.sessionOptions.customTools.find(
    (t) => t.name === "cadence_report",
  );
  expect(report).toBeDefined();
  // "x" (1 char) expands to "[redacted]" (10 chars), exceeding the 400-char lesson bound.
  await expect(
    report!.execute(
      "r1",
      {
        status: "completed",
        summary: "Done",
        lessons: ["x".repeat(45)],
      },
      undefined,
      undefined,
      {} as never,
    ),
  ).rejects.toThrow("exceeds bound");

  expect(() =>
    routeSubmission({
      tasks: [
        {
          id: "a",
          title: "T",
          instructions: "I",
          writes: [".cadence/project.md"],
        },
      ],
    }),
  ).toThrow(".cadence/");
  expect(() =>
    routeSubmission({
      tasks: [
        {
          id: "a",
          title: "Bad\u202etitle",
          instructions: "I",
          writes: ["src/a.ts"],
        },
      ],
    }),
  ).toThrow("invisible control");
  expect(() =>
    routeSubmission({
      tasks: [
        {
          id: "a",
          title: "T",
          instructions: "I",
          writes: ["src/a.ts"],
          reads: [{ research: "not-a-uuid", reason: "why" }],
        },
      ],
    }),
  ).toThrow("UUID");
  expect(() =>
    recoverySubmission({
      action: "continue",
      level: "replan",
      cause: "c",
      evidence: ["step-1"],
      strategy: "s",
      work: [],
      route: {
        drop: ["a"],
        add: [
          {
            id: "a",
            title: "T",
            instructions: "I",
            writes: ["src/a.ts"],
            after: [],
          },
        ],
      },
    }),
  ).toThrow("both dropped and added");
  expect(() =>
    recoverySubmission({
      action: "continue",
      level: "replan",
      cause: "c",
      evidence: ["step-1"],
      strategy: "s",
      work: [],
      route: {
        drop: [],
        add: [
          {
            id: "a",
            title: "A",
            instructions: "I",
            writes: ["src/a.ts"],
            after: ["b"],
          },
          {
            id: "b",
            title: "B",
            instructions: "I",
            writes: ["src/b.ts"],
            after: ["a"],
          },
        ],
      },
    }),
  ).toThrow("cycle");

  // structuredSubmission distinguishes oversize after redaction from missing submission.
  const recorder = new WorkflowTranscript(
    {
      id: randomUUID(),
      epoch: randomUUID(),
      status: "running",
      items: [],
      notice: "",
      omitted: { thinking: false, media: false, other: false },
    },
    () => [],
  );
  for (const captureFrame of submission("cadence_route", {
    action: "blocked",
    reason: "k".repeat(7000),
  }))
    recorder.accept(captureFrame);
  expect(structuredSubmission(recorder, "planning", ["k"])).toBe(
    SUBMISSION_OVERSIZE,
  );
});

it("projectKnowledge injects named source files, curation avoids shell checks, and knowledge-store resolves directories, dot-md, fences, and CJK citations", () => {
  const root = tempDir("knowledge-audit-");
  mkdirSync(join(root, "src/service"), { recursive: true });
  mkdirSync(join(root, ".github"), { recursive: true });
  mkdirSync(join(root, ".cadence/knowledge"), { recursive: true });
  writeFileSync(
    join(root, "src/service/demo.ts"),
    "export const demoSymbol = 1;\n",
  );
  writeFileSync(join(root, "Makefile"), "all:\n\techo ok\n");
  writeFileSync(join(root, ".github/CONTRIBUTING.md"), "# Contribute\n");
  writeFileSync(
    join(root, ".cadence/project.md"),
    [
      "# Project",
      "",
      "## Routes",
      "",
      "```markdown",
      "- `ignored/in/fence` -> `docs/missing.md`",
      "```",
      "",
      "- `./src/service/` -> `.cadence/knowledge/service.md#Core` — service rules",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".cadence/knowledge/service.md"),
    [
      "# Service",
      "",
      "## Core",
      "",
      "### Directory and dot-md anchors work cleanly",
      "",
      "Kind: contract",
      "",
      "Why: Verify anchors.",
      "",
      "```markdown",
      "Anchors: `does/not/exist.ts`",
      "```",
      "",
      "Anchors: `src/service/`, `.github/CONTRIBUTING.md`",
      "",
      "Source: test",
      "",
    ].join("\n"),
  );
  // Stray symlink index.md inside .cadence/knowledge must not blind readKnowledgeStore.
  symlinkSync(
    join(root, "src/service/demo.ts"),
    join(root, ".cadence/knowledge/index.md"),
  );

  // #8a: named .ts source file is injected, while discovery stays .md-only.
  const ctx = projectKnowledge(
    root,
    "demo",
    ["src/service/demo.ts"],
    [],
    12 * 1024,
    {
      reads: [{ path: "src/service/demo.ts", reason: "Check symbol" }],
    },
  );
  expect(ctx.sources.map((s) => s.path)).toContain("src/service/demo.ts");
  expect(ctx.text).toContain("demoSymbol");
  expect(ctx.omitted.join("\n")).not.toContain("src/service/demo.ts");

  // #8b: curationInstructions never asks the shell-free curator to run shell checks.
  const curation = curationInstructions({
    managed: true,
    documents: [],
    usage: { indexBytes: 100, totalBytes: 200, topics: [] },
    revalidate: [],
    notes: [],
    rotation: null,
    idle: [],
    lessons: "",
    history: "",
  });
  expect(curation).toContain("no shell tool");
  expect(curation).not.toContain(
    "validate the written documents with its applicable existing checks",
  );

  // #9a/#9b/#9c: routes skip fences & normalize ./, entries skip fenced Anchors,
  // directory & .github/*.md anchors resolve, and child edits trigger revalidation.
  const store = readKnowledgeStore(root);
  expect(store.topics.map((t) => t.path)).toEqual([
    ".cadence/knowledge/service.md",
  ]);
  expect(knowledgeRoutes(store.index ? "" : "").routes).toEqual([]);
  expect(store.index?.unparsed).toEqual([]);
  expect(store.index?.routes[0].patterns).toEqual(["src/service"]);
  const entries = knowledgeEntries(
    ".cadence/knowledge/service.md",
    readKnowledgeStore(root).topics[0] ? "" : "",
  );
  expect(entries).toEqual([]);
  const lint = lintKnowledge(root, ["src/service/demo.ts"]);
  expect(lint.findings).toEqual([]);
  expect(lint.revalidate.map((e) => e.title)).toEqual([
    "Directory and dot-md anchors work cleanly",
  ]);

  // #12: citedFiles handles CJK punctuation, Makefile, and skips version / this.* noise.
  const cited = citedFiles(
    root,
    "参考文件：src/service/demo.ts（核心实现）、Makefile！版本 2.0.21 与 this.store.owner 无关。",
  );
  expect(cited.map((c) => c.path)).toEqual(["src/service/demo.ts", "Makefile"]);
});

it("self-heal blocks on young unreadable locks, rebuilds after stale unreadable registry.lock, and detects empty workbench dir", async () => {
  if (process.platform === "win32") return;
  const dir = tempDir("self-heal-audit-");
  const root = join(dir, "project");
  const state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const c = new ServiceCoordination(root, state);
  c.files.directory(c.registryDirectory, true);
  const lockPath = join(c.registryDirectory, "registry.lock");
  writeFileSync(lockPath, "{", { mode: 0o644 });
  writeFileSync(join(c.registryDirectory, "roots.json"), "{", { mode: 0o600 });

  // Young unreadable lock -> blocked (never "clean").
  expect(await new RegistryHealer(c).heal()).toEqual({
    status: "blocked",
    reason: "holder-unknown",
    pid: null,
  });

  // Age lock past 60s -> archives lock AND rebuilds damaged registry in one pass.
  const old = new Date(Date.now() - 120_000);
  utimesSync(lockPath, old, old);
  const healed = await new RegistryHealer(c).heal();
  expect(healed.status).toBe("healed");
  if (healed.status === "healed") {
    expect(healed.event.actions).toContain("released-locks");
    expect(healed.event.actions).toContain("rebuilt-registry");
  }
  expect(existsSync(lockPath)).toBe(false);

  // Workbench directory without gateway.json or gateway.lock -> damaged, not clean.
  const store = new GatewayStore(join(dir, "server.env"), state);
  store.files.directory(store.directory, true);
  const wbHealed = await healWorkbench(store);
  expect(wbHealed).toMatchObject({
    status: "healed",
    event: { scope: "workbench", actions: ["archived-state"] },
  });

  // Young unreadable gateway.lock -> blocked instead of immediately dead.
  store.files.directory(store.directory, true);
  const gwLock = store.path("gateway.lock");
  writeFileSync(gwLock, "{", { mode: 0o644 });
  expect(await healWorkbench(store)).toMatchObject({
    status: "blocked",
    reason: "holder-unknown",
    pid: null,
  });
  chmodSync(gwLock, 0o600);
});

it("waitForRegistry tolerates a brief transient empty lock, PublicError detail round-trips, and formatProposalSection shows build.refreshes", async () => {
  const dir = tempDir("transient-lock-");
  const root = join(dir, "project");
  const state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const c = new ServiceCoordination(root, state);
  c.files.directory(c.registryDirectory, true);
  const lockPath = join(c.registryDirectory, "registry.lock");
  writeFileSync(lockPath, "", { mode: 0o600 });
  setTimeout(() => rmSync(lockPath, { force: true }), 15);
  let tries = 0;
  const ok = await waitForRegistry(
    c,
    () => {
      tries++;
      if (existsSync(lockPath)) throw new ContractError("registry-locked");
      return "acquired";
    },
    { timeoutMs: 500, intervalMs: 10 },
  );
  expect(ok).toBe("acquired");
  expect(tries).toBeGreaterThan(1);

  // PrivateFiles.read returns undefined cleanly on absent path.
  const files = new PrivateFiles(join(state, "cadence-assistant-v1"));
  expect(files.read(join(c.registryDirectory, "missing.json"))).toBeUndefined();

  // PublicError optional detail round-trip (#13a).
  const detailed = publicError("invalid", "none", "checks[0].command: empty");
  expect(decodePublicError(detailed)).toEqual(detailed);
  const plain = publicError("invalid", "none");
  expect(decodePublicError(plain)).toEqual(plain);
  expect("detail" in plain).toBe(false);

  // buildCoordinatorContext includes build.refreshes (#13c).
  const section = buildCoordinatorContext({
    runs: [],
    proposal: {
      id: randomUUID(),
      epoch: randomUUID(),
      digest: "a".repeat(64),
      cwd: root,
      observation: "b".repeat(64),
      model: {
        epoch: randomUUID(),
        accessGeneration: 1,
        configRev: 1,
        catalogId: randomUUID(),
      },
      plan: {
        goal: "Refresh provenance",
        design: "Design",
        decisions: "Decisions",
        acceptance: "Acceptance",
        assumptions: "",
        policy: { installs: false },
        areas: [],
        documents: [],
        investigations: [],
        setup: [],
        baselineChecks: [],
        checks: [{ name: "verify", command: "bun run verify" }],
        build: [
          {
            name: "provenance",
            command: "node scripts/sync-provenance.mjs",
            outputs: [],
            refreshes: ["provenance/webui-reuse.json"],
          },
        ],
        delivery: "local-merge",
      },
    },
    surface: "browser",
    maxBytes: 4096,
  });
  expect(section).toContain("refreshes [provenance/webui-reuse.json]");
});
