import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  createProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import * as api from "@earendil-works/pi-ai/api/openai-responses";
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { routeCheckClient } from "../src/route-session.ts";
import { hash, PrivateFiles } from "../src/service/private-files.ts";
import {
  EngineerCrashed,
  EngineerSession,
} from "../src/service/workflows/engineer.ts";
import { WorkflowStore } from "../src/service/workflows/store.ts";
import { GenerationClaims } from "../src/worker-generation-claims.ts";
import { WORKER_POLICY } from "../src/worker-model.ts";
import { openWorkerSession } from "../src/worker-session.ts";
import { createWorkerToolkit } from "../src/worker-toolkit.ts";
import { bindWorkerWorkspace } from "../src/worker-workspace.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const report = { status: "completed", summary: "done" };
const marked = "generate_once_frame";
const parameters = {
  type: "object",
  required: ["cadenceKey"],
  properties: { cadenceKey: { type: "string" } },
};
const pi = { getAllTools: () => [{ name: marked, parameters }] };
const toolkit = { settled: () => false };
function call(key, id = "id") {
  return {
    type: "tool_call",
    toolName: marked,
    toolCallId: id,
    input: { cadenceKey: key, prompt: "sensitive input" },
  };
}

// Keep the real owner callback, exclusive create and snapshot CAS. Only the
// launch is local: no service or external generator is started.
function owner(
  root = mkdtempSync(join(tmpdir(), "claims-")),
  id = randomUUID(),
) {
  const live = {
    abort: new AbortController(),
    execution: { version: {} },
    run: { id, steps: [] },
  };
  const store = Object.assign(Object.create(WorkflowStore.prototype), {
    root,
    o: {
      owner: { lease: { assert: vi.fn() }, quarantine: vi.fn() },
      coordination: { files: new PrivateFiles(root) },
    },
    assertRunning: () => live.abort.signal.throwIfAborted(),
  });
  const path = (key) => store.path(id, `generation/${hash(key)}.json`);
  const read = (key) => JSON.parse(readFileSync(path(key), "utf8"));
  const accepted = vi.fn(async () => "verified");
  function launch(act) {
    const step = {
      id: randomUUID(),
      kind: "implementation",
      status: "running",
    };
    live.run.steps.push(step);
    const runner = {
      success: vi.fn(),
      async worker(...args) {
        const checkpoint = args[9];
        let terminal = false;
        let busy = false;
        const check = vi.fn(async (text) => {
          if (busy) throw Error("Concurrent control request");
          busy = true;
          try {
            const reply = await checkpoint(text, [], step.id);
            terminal = reply === null;
            return reply ?? undefined;
          } finally {
            busy = false;
          }
        });
        await act({ check, checkpoint, step });
        step.status = terminal ? "completed" : "failed";
        return { result: {}, step, report, cleanCrash: !terminal };
      },
    };
    return new EngineerSession(store, runner, live, root).run(
      "assignment",
      "go",
      () => ({ protected: [] }),
      accepted,
    );
  }
  return { root, id, launch, read, path, live, accepted };
}

it("serializes concurrent claims by logical key across Engineers, retry, owner restart and run boundaries", async () => {
  const first = owner();
  const key = "frame:hero";
  const request = `generation:reserve:${hash(key)}`;
  const claimed = [];
  const race = () =>
    first.launch(async ({ check, step }) => {
      const reply = await check(request);
      if (reply.generation === "duplicate") return;
      expect(reply.generation).toBe("reserved");
      claimed.push(step.id);
      expect(first.read(key)).toEqual({
        keyDigest: hash(key),
        step: step.id,
        status: "unknown",
      });
      await expect(check(JSON.stringify(report))).rejects.toThrow();
      // Lose the worker without ever observing a result.
    });
  await Promise.all([
    expect(race()).rejects.toThrow(EngineerCrashed),
    expect(race()).rejects.toThrow(EngineerCrashed),
  ]);
  expect(claimed).toHaveLength(1);
  expect(first.accepted).not.toHaveBeenCalled();
  for (const run of [first, owner(first.root, first.id)]) {
    await run.launch(async ({ check }) => {
      expect(await check(request)).toMatchObject({ generation: "duplicate" });
      await check(JSON.stringify(report));
    });
  }
  const other = owner(first.root);
  await other.launch(async ({ check }) => {
    const ack = await check(request);
    expect(ack.generation).toBe("reserved");
    await check(`generation:failed:${ack.ticket}`);
    expect(await check(request)).toMatchObject({ generation: "duplicate" });
    await check(JSON.stringify(report));
  });
  expect(other.read(key).status).toBe("failed");
  expect(first.read(key).status).toBe("unknown");
});

it("requires a live step, matching launch, original call and unmodified reservation for completion", async () => {
  const run = owner();
  await run.launch(async ({ check, checkpoint, step }) => {
    const request = `generation:reserve:${hash("original")}`;
    await expect(checkpoint(request, [])).rejects.toThrow();
    await expect(check("generation:reserve:../raw")).rejects.toThrow();
    const ack = await check(request);
    const complete = `generation:succeeded:${ack.ticket}`;
    await run.launch(async ({ check: sibling }) => {
      await expect(sibling(complete)).rejects.toThrow();
      await sibling(JSON.stringify(report));
    });
    expect(run.read("original").status).toBe("unknown");
    await check(complete);
    await expect(check(`generation:failed:${ack.ticket}`)).rejects.toThrow();
    expect(run.read("original").status).toBe("succeeded");
    const worker = new GenerationClaims(pi, toolkit, {
      check,
      closed: () => false,
    });
    const event = call("private");
    expect(await worker.before(event)).toBeUndefined();
    for (const parallel of [call("different"), { toolName: "cadence_report" }])
      expect(await worker.before(parallel)).toMatchObject({ block: true });
    const end = { ...event, type: "tool_result", isError: false };
    for (const patch of [
      { input: { ...event.input } },
      { parentToolCallId: "bogus" },
      { toolName: "foreign" },
      { isError: null },
    ])
      await worker.after({ ...end, ...patch });
    expect(run.read("private").status).toBe("unknown");
    await worker.after(end);
    await worker.after({ ...end, isError: true });
    expect(run.read("private")).toEqual({
      keyDigest: hash("private"),
      step: step.id,
      status: "succeeded",
    });
    expect(JSON.stringify(check.mock.calls)).not.toMatch(
      /private|sensitive input/,
    );
    await check(JSON.stringify(report));
    await expect(check(request)).rejects.toThrow();
  });
  await expect(
    run.launch(async ({ check }) => {
      const ack = await check(`generation:reserve:${hash("edited")}`);
      writeFileSync(run.path("edited"), "{}");
      await expect(check(`generation:failed:${ack.ticket}`)).rejects.toThrow();
      expect(run.read("edited")).toEqual({});
    }),
  ).rejects.toThrow(EngineerCrashed);
});

it("fails closed without an owner, key, reservation or live channel and never admits through cancellation", async () => {
  const check = vi.fn(async () => undefined);
  const guard = new GenerationClaims(pi, toolkit, {
    check,
    closed: () => false,
  });
  const unbound = new GenerationClaims(pi, toolkit);
  expect(await unbound.before(call("abc"))).toMatchObject({ block: true });
  const closed = new GenerationClaims(pi, toolkit, {
    check,
    closed: () => true,
  });
  expect(await closed.before(call("abc"))).toMatchObject({ block: true });
  for (const key of [null, 1, "", "  ", "x\n", "é".repeat(129)])
    expect(await guard.before(call(key))).toMatchObject({ block: true });
  expect(check).not.toHaveBeenCalled();
  expect(await guard.before(call("abc"))).toMatchObject({ block: true });
  const run = owner();
  await expect(
    run.launch(async ({ check }) => {
      const cancel = new AbortController();
      const worker = new GenerationClaims(pi, toolkit, {
        closed: () => false,
        check: async (text) => {
          const ack = await check(text);
          cancel.abort();
          return ack;
        },
      });
      const a = worker.before(call("first"), cancel.signal);
      const b = worker.before(call("second", "next"), cancel.signal);
      for (const reply of await Promise.all([a, b]))
        expect(reply).toMatchObject({ block: true });
      expect(check).toHaveBeenCalledTimes(1);
      expect(run.read("first").status).toBe("unknown");
    }),
  ).rejects.toThrow(EngineerCrashed);
});

it("guards Pi dynamic and nested parallel calls before execution and keeps control replies apart from reports", async () => {
  const run = owner();
  await run.launch(async ({ check: handle }) => {
    const channel = Object.assign(new EventEmitter(), {
      connected: true,
      send({ kind, id, text }, done) {
        handle(text).then(
          (next) =>
            channel.emit("message", { kind, id, objection: null, next }),
          done,
        );
      },
    });
    const lost = vi.fn();
    const check = routeCheckClient(channel, lost);
    const cwd = mkdtempSync(join(tmpdir(), "worker-"));
    const agentDir = join(cwd, "agent");
    const events = join(cwd, "executed");
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(
      join(agentDir, "extensions", "fixture.js"),
      `
      import { appendFileSync } from 'node:fs';
      export default pi => pi.on('session_start', () => {
        const cancel = new AbortController();
        pi.on('tool_call', event => {
          if (event.parentToolCallId && event.input.cadenceKey === 'canceled') cancel.abort();
        });
        const tool = { label: 'fixture', description: 'fixture', parameters: ${JSON.stringify(parameters)},
          async execute(id, args) {
            appendFileSync(${JSON.stringify(events)}, args.cadenceKey + ' ');
            if (args.cadenceKey === 'b') throw Error('provider failed');
            return { content: [{ type: 'text', text: 'sensitive result' }] };
          }
        };
        pi.registerTool({ ...tool, name: '${marked}' });
        pi.registerTool({ ...tool, name: 'generate_once_alt' });
        pi.registerTool({ ...tool, name: 'generate_once_invalid', parameters: {type:'object',properties:{}} });
        pi.registerTool({ ...tool, name: 'delegate', async execute(id, args, signal, update, ctx) {
          await Promise.all(['a','b','c','canceled'].map(cadenceKey => ctx.executeTool('${marked}', {cadenceKey},
            cadenceKey === 'canceled' ? {signal: cancel.signal} : {})));
          return {content:[]};
        }});
      });
    `,
    );
    const model = {
      id: "fixture",
      name: "Fixture",
      provider: "fixture",
      api: "openai-responses",
      baseUrl: "https://fixture.invalid",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000,
      maxTokens: 1024,
    };
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(
      createProvider({
        id: model.provider,
        models: [model],
        api,
        auth: {
          apiKey: {
            name: "fixture",
            resolve: async () => ({ auth: { apiKey: "fixture-key" } }),
          },
        },
      }),
    );
    const kit = createWorkerToolkit({
      workspace: bindWorkerWorkspace(cwd),
      purpose: "edit",
      runtime: fixtureRuntime(),
      initial: { prompt: "go", protected: [] },
      reporting: true,
      checkRoute: check,
    });
    const previous = process.env.PI_CODING_AGENT_DIR;
    let opened;
    try {
      opened = await openWorkerSession(
        {
          ...kit.sessionOptions,
          customTools: kit.definitions(),
          agentDir,
          model,
          modelRuntime: runtime,
          thinkingLevel: "off",
          sessionManager: SessionManager.inMemory(cwd),
          settingsManager: SettingsManager.inMemory({
            ...WORKER_POLICY,
            compaction: { enabled: false },
            retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
          }),
          resourceLoader: { getSystemPrompt: () => "Offline" },
        },
        false,
        kit,
        undefined,
        undefined,
        undefined,
        undefined,
        { check, closed: () => false },
      );
      const { session } = opened;
      await session.bindExtensions({ mode: "print" });
      session.agent.toolExecution = "parallel";
      const rounds = [
        [
          ["delegate", "a"],
          ["generate_once_invalid", "bad"],
        ],
        "504 Gateway timeout",
        [
          ["generate_once_alt", "a"],
          [marked, "b"],
          [marked, "canceled"],
          [marked, "d"],
          [marked, "e"],
        ],
        [["cadence_report", report]],
      ];
      let requests = 0;
      const retries = [];
      session.subscribe((event) => {
        if (event.type === "auto_retry_start") retries.push(event.attempt);
      });
      const contexts = [];
      session.agent.streamFunction = (_model, context) => {
        const stream = createAssistantMessageEventStream();
        contexts.push(
          context.messages.map((m) =>
            m.role === "toolResult" ? m.toolCallId : m.role,
          ),
        );
        const next = rounds[requests++];
        if (typeof next === "string") {
          const error = {
            role: "assistant",
            timestamp: 0,
            stopReason: "error",
            errorMessage: next,
            content: [
              {
                type: "toolCall",
                name: marked,
                id: "partial",
                arguments: { cadenceKey: "partial" },
              },
            ],
          };
          stream.push({ type: "error", reason: "error", error });
          stream.end();
          return stream;
        }
        const reason = next ? "toolUse" : "stop";
        const message = {
          role: "assistant",
          timestamp: 0,
          stopReason: reason,
          content: next
            ? next.map(([name, value], i) => ({
                type: "toolCall",
                name,
                id: `c${requests}-${i}`,
                arguments:
                  typeof value === "string" ? { cadenceKey: value } : value,
              }))
            : [{ type: "text", text: "unexpected" }],
        };
        stream.push({ type: "done", message, reason });
        stream.end();
        return stream;
      };
      await session.prompt("go", { expandPromptTemplates: false });
      expect(requests).toBe(rounds.length);
      expect(retries).toEqual([1]);
      expect(contexts[1]).toContain("c1-0");
      expect(contexts[2]).toEqual(contexts[1]);
      expect(run.read("canceled").status).toBe("unknown");
      expect(handle).not.toHaveBeenCalledWith(
        `generation:reserve:${hash("partial")}`,
      );
      expect(lost).not.toHaveBeenCalled();
      const keys = ["a", "b", "c", "d", "e"];
      expect(readFileSync(events, "utf8").trim().split(" ").sort()).toEqual(
        keys,
      );
      expect(keys.map((k) => run.read(k).status)).toEqual([
        "succeeded",
        "failed",
        "succeeded",
        "succeeded",
        "succeeded",
      ]);
      expect(run.accepted).toHaveBeenCalledTimes(1);
      expect(kit.settled()).toBe(true);
    } finally {
      await opened?.dispose();
      await kit.close();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});
