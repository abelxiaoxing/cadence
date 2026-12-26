// Messages sent into a running conversation turn, against the installed SDK's
// real AgentSession with a controlled provider reply. The IPC channel is an
// in-process stand-in, and the boundary bookkeeping below is the worker's own
// few lines repeated; the real child and owner are `service-conversation-inputs`.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
  createProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import * as api from "@earendil-works/pi-ai/api/openai-responses";
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { BROWSER_COMMAND_ENTRY } from "../src/session-entries.ts";
import { inputFrames } from "../src/subagent-process.ts";
import {
  CaptureEmitter,
  CaptureState,
  SdkCapture,
} from "../src/worker-capture.ts";
import { conversationInputs } from "../src/worker-inputs.ts";
import { WORKER_POLICY } from "../src/worker-model.ts";
import { LIMITS } from "../src/worker-public.ts";
import { openWorkerSession } from "../src/worker-session.ts";
import { createWorkerToolkit } from "../src/worker-toolkit.ts";
import { ToolIngress } from "../src/worker-tools.ts";
import { bindWorkerWorkspace } from "../src/worker-workspace.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const model = {
  id: "fixture",
  name: "Fixture",
  provider: "cadence-fixture",
  api: "openai-responses",
  baseUrl: "http://fixture.invalid/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32000,
  maxTokens: 1024,
};
const call = {
  type: "function_call",
  id: "fc_fixture",
  call_id: "call_fixture",
  name: "effect",
  arguments: '{"value":1}',
};
const said = (text) => ({
  type: "message",
  role: "assistant",
  id: `msg_${randomUUID()}`,
  content: [{ type: "output_text", text, annotations: [] }],
});
function response(output) {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_fixture", status: "in_progress" },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        ...output,
        ...(output.type === "function_call"
          ? { arguments: "" }
          : { content: [] }),
      },
    },
    output.type === "function_call"
      ? {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: output.arguments,
        }
      : {
          type: "response.output_text.delta",
          output_index: 0,
          delta: output.content[0].text,
        },
    { type: "response.output_item.done", output_index: 0, item: output },
    {
      type: "response.completed",
      response: { id: "resp_fixture", status: "completed", output: [output] },
    },
  ];
  return new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const refused = () =>
  new Response('{"error":{"message":"fabricated failure"}}', { status: 400 });
/** A promise a test settles when the reply or tool it holds may proceed. */
function gate() {
  let open;
  const held = new Promise((resolve) => {
    open = resolve;
  });
  return { held, open };
}
const until = async (condition) => {
  for (let n = 0; n < 2000 && !condition(); n++)
    await new Promise((resolve) => setImmediate(resolve));
  expect(condition()).toBe(true);
};

async function fixture(reply, effect = async () => {}, observe = () => {}) {
  const cwd = mkdtempSync(join(tmpdir(), "worker-inputs-"));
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
          name: "Fixture",
          resolve: async () => ({ auth: { apiKey: "fixture-only" } }),
        },
      },
    }),
  );
  const manager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    model,
    modelRuntime: runtime,
    thinkingLevel: "off",
    tools: ["effect"],
    customTools: [
      {
        name: "effect",
        label: "effect",
        description: "Fixture effect",
        parameters: Type.Object({ value: Type.Number() }),
        execute: async () => {
          await effect();
          return { content: [{ type: "text", text: "effect completed" }] };
        },
      },
    ],
    settingsManager: SettingsManager.inMemory({
      ...WORKER_POLICY,
      retry: { enabled: false, provider: { maxRetries: 0 } },
      compaction: { enabled: false },
    }),
    sessionManager: manager,
    resourceLoader: {
      getExtensions: () => ({
        extensions: [],
        errors: [],
        runtime: createExtensionRuntime(),
      }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "Fixture",
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources() {},
      reload: async () => {},
    },
  });
  const requests = [];
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = (selected, context, options) =>
    stream(selected, context, {
      ...options,
      maxRetries: 0,
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return reply(requests.length);
      },
    });
  // The owner's side of the channel: what the worker answers.
  const channel = Object.assign(new EventEmitter(), {
    answers: [],
    send(message, done) {
      channel.answers.push(message);
      done?.();
    },
  });
  const failures = [];
  const inputs = conversationInputs(channel, session, (category) =>
    failures.push(category),
  );
  session.subscribe((event) => inputs.event(event));
  const childRunId = randomUUID(),
    frames = [];
  const emitter = new CaptureEmitter(
    childRunId,
    new Writable({
      write(chunk, _encoding, done) {
        frames.push(JSON.parse(chunk.toString()));
        done();
      },
    }),
    () => failures.push("capture"),
  );
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  const capture = new SdkCapture(emitter, ["fixture-only"]);
  // The worker's boundary bookkeeping (src/sdk-worker.mjs).
  const run = randomUUID();
  let command = run,
    recordedUser = null;
  session.agent.subscribe(async (event) => {
    observe(event);
    if (
      event.type === "message_end" &&
      ["user", "assistant", "toolResult"].includes(event.message.role)
    ) {
      const entry = manager.getLeafEntry();
      if (event.message.role === "user") {
        if (recordedUser !== null) {
          const steered = inputs.delivered();
          if (!steered) failures.push("unexpected-user");
          else command = steered.id;
        }
        recordedUser = entry.id;
      }
      manager.appendCustomEntry(BROWSER_COMMAND_ENTRY, {
        commandId: command,
        userId: recordedUser,
        ...(command === run ? {} : { run }),
      });
    }
    await capture.event(event);
  });
  const send = (mode, text, id = randomUUID()) => {
    channel.emit("message", { kind: "input", id, mode, text });
    return id;
  };
  return {
    session,
    channel,
    inputs,
    failures,
    requests,
    run,
    send,
    prompt: (text) => session.prompt(text, { expandPromptTemplates: false }),
    /** The worker's own next prompt, for a message that waited. */
    async next() {
      const input = inputs.next();
      if (!input) return undefined;
      command = input.id;
      recordedUser = null;
      await session.prompt(input.text, { expandPromptTemplates: false });
      return input.id;
    },
    /** Each user message Pi wrote, with the command its boundaries name. */
    written() {
      const entries = manager.getEntries();
      return entries
        .filter((e) => e.type === "message" && e.message.role === "user")
        .map((user) => ({
          text: user.message.content.map((part) => part.text).join(""),
          commands: [
            ...new Set(
              entries
                .filter(
                  (e) =>
                    e.type === "custom" &&
                    e.customType === BROWSER_COMMAND_ENTRY &&
                    e.data.userId === user.id,
                )
                .map((e) => e.data.commandId),
            ),
          ],
        }));
    },
    /** One final frame after every prompt, as the owner's decoder accepts it. */
    async final() {
      await capture.final();
      await emitter.drain();
      const state = new CaptureState(childRunId);
      for (const frame of frames) state.accept(frame);
      return state;
    },
    async close() {
      inputs.close();
      await session.abort();
      capture.dispose();
      session.dispose();
    },
  };
}

it("a steer reaches the model after the running tool call and before the next request, owned by its own command", async () => {
  const tool = gate();
  const f = await fixture(
    (n) => (n === 1 ? response(call) : response(said(`reply ${n}`))),
    () => tool.held,
  );
  try {
    // Before any reply runs there is nothing to steer: the message waits.
    const early = f.send("steer", "Before the reply");
    const running = f.prompt("Start");
    await until(() => f.requests.length === 1 && f.session.isStreaming);
    // Two steers with the same text as the prompt: identity is their order.
    const first = f.send("steer", "Start"),
      second = f.send("steer", "Start");
    expect(f.requests).toHaveLength(1);
    tool.open();
    await running;
    expect(f.failures).toEqual([]);
    // Pi's own steering mode decides whether both arrive before one request
    // or one per request; either way they follow the tool result, in order.
    const afterTool = JSON.stringify(f.requests[1].input);
    expect(afterTool.indexOf("effect completed")).toBeGreaterThan(-1);
    expect(afterTool.lastIndexOf("Start")).toBeGreaterThan(
      afterTool.indexOf("effect completed"),
    );
    expect(f.written()).toEqual([
      { text: "Start", commands: [f.run] },
      { text: "Start", commands: [first] },
      { text: "Start", commands: [second] },
    ]);
    // The reply ended normally: the early message is the next prompt.
    expect(await f.next()).toBe(early);
    expect(await f.next()).toBeUndefined();
    expect(f.written().at(-1)).toEqual({
      text: "Before the reply",
      commands: [early],
    });
    // A message arriving after the last look is never taken.
    f.send("queue", "Too late");
    expect(f.inputs.next()).toBeUndefined();
    // Several prompts, one final frame: the owner's decoder accepts it.
    expect((await f.final()).selected).toBeTruthy();
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});

it("queued messages run one by one after the reply ends, a withdrawn one never, and only a waiting one can be withdrawn", async () => {
  const reply = gate();
  const f = await fixture(async (n) => {
    if (n === 1) await reply.held;
    return response(said(`reply ${n}`));
  });
  try {
    const running = f.prompt("Start");
    await until(() => f.requests.length === 1 && f.session.isStreaming);
    const kept = f.send("queue", "Queued one"),
      dropped = f.send("queue", "Queued two"),
      last = f.send("queue", "Queued three"),
      steered = f.send("steer", "Steered");
    const withdraw = (id) =>
      f.channel.emit("message", { kind: "input-cancel", id });
    withdraw(dropped);
    // Pi already holds the steer, and an unknown message was never waiting.
    withdraw(steered);
    withdraw(randomUUID());
    expect(f.channel.answers.map((answer) => answer.removed)).toEqual([
      true,
      false,
      false,
    ]);
    expect(f.channel.answers[0]).toEqual({
      kind: "input-cancel",
      id: dropped,
      removed: true,
    });
    reply.open();
    await running;
    // The steer was delivered inside the reply; the queued ones were not.
    expect(f.written().map((user) => user.text)).toEqual(["Start", "Steered"]);
    expect(await f.next()).toBe(kept);
    expect(await f.next()).toBe(last);
    expect(await f.next()).toBeUndefined();
    expect(f.written()).toEqual([
      { text: "Start", commands: [f.run] },
      { text: "Steered", commands: [steered] },
      { text: "Queued one", commands: [kept] },
      { text: "Queued three", commands: [last] },
    ]);
    expect(JSON.stringify(f.requests)).not.toContain("Queued two");
    expect((await f.final()).selected).toBeTruthy();
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});

it("a reply that fails for good delivers nothing further: Pi's queue is emptied before its post-run look", async () => {
  const reply = gate();
  const f = await fixture(async () => {
    await reply.held;
    return refused();
  });
  try {
    const running = f.prompt("Start");
    await until(() => f.requests.length === 1 && f.session.isStreaming);
    f.send("steer", "Steered");
    f.send("queue", "Queued");
    reply.open();
    await running;
    // Without the recall Pi continues the failed reply into the steer
    // (pi-sdk-baseline pins that); with it there is no second request.
    expect(f.requests).toHaveLength(1);
    expect(f.written().map((user) => user.text)).toEqual(["Start"]);
    expect(f.session.pendingMessageCount).toBe(0);
    // The worker ends the turn here; nothing it held is delivered.
    f.inputs.stop();
    expect(f.inputs.next()).toBeUndefined();
    f.send("queue", "After the failure");
    expect(f.inputs.next()).toBeUndefined();
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});

it("a steer Pi had already taken when the turn is stopped is still marked as its own, and nothing follows it", async () => {
  const tool = gate();
  let stop = () => {};
  const f = await fixture(
    (n) => (n === 1 ? response(call) : response(said("never used"))),
    () => tool.held,
    (event) => {
      // The stop lands after Pi took the steer from its queue and before
      // its message is written.
      if (event.type === "message_start" && event.message.role === "user")
        stop();
    },
  );
  try {
    const running = f.prompt("Start");
    await until(() => f.requests.length === 1 && f.session.isStreaming);
    const taken = f.send("steer", "Taken"),
      held = f.send("steer", "Held");
    f.send("queue", "Queued");
    stop = () => {
      stop = () => {};
      f.inputs.stop();
      void f.session.abort();
    };
    tool.open();
    await running;
    expect(f.failures).toEqual([]);
    expect(f.written()).toEqual([
      { text: "Start", commands: [f.run] },
      { text: "Taken", commands: [taken] },
    ]);
    expect(JSON.stringify(f.written())).not.toContain(held);
    expect(f.inputs.next()).toBeUndefined();
    expect(f.session.pendingMessageCount).toBe(0);
  } finally {
    await f.close();
  }
});

it("Pi records one whole long queued prompt and the provider sees the same text", async () => {
  const f = await fixture(async () => response(said("OK")));
  try {
    const id = randomUUID();
    const text = `${"汉🙂".repeat(6000)} END`;
    for (const frame of inputFrames({ kind: "input", mode: "queue", id, text }))
      f.channel.emit("message", frame);
    expect(await f.next()).toBe(id);
    expect(f.written()).toEqual([{ text, commands: [id] }]);
    expect(f.requests).toHaveLength(1);
    expect(JSON.stringify(f.requests[0])).toContain(text);
    expect((await f.final()).selected).toBeTruthy();
    expect(f.failures).toEqual([]);
  } finally {
    await f.close();
  }
});

it("private IPC stages long steer and queue bodies until the matching final digest", () => {
  const channel = new EventEmitter();
  const failures = [];
  const received = [];
  const inputs = conversationInputs(
    channel,
    {
      isStreaming: true,
      prompt: async (body, o) => {
        received.push(body);
        o.preflightResult("queued");
      },
    },
    (failure) => failures.push(failure),
  );
  const text = '中🙂\n"'.repeat(25000);
  for (const mode of ["steer", "queue", "corrupt"]) {
    const id = randomUUID();
    const frames = [
      ...inputFrames({
        kind: "input",
        id,
        mode: mode === "corrupt" ? "queue" : mode,
        text,
      }),
    ];
    expect(frames.length).toBeGreaterThan(2);
    const last = frames.pop();
    for (const part of frames) {
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(
        LIMITS.workerRequestBytes,
      );
      channel.emit("message", part);
    }
    expect(received).toHaveLength(mode === "steer" ? 0 : 1);
    if (mode === "corrupt") last.ref.sha256 = "0".repeat(64);
    channel.emit("message", last);
    if (mode === "steer") expect(inputs.delivered()).toEqual({ id, text });
    if (mode === "queue") expect(inputs.next()).toEqual({ id, text });
  }
  expect(received).toEqual([text]);
  expect(failures).toEqual(["invalid-input"]);
  expect(inputs.next()).toBeUndefined();
});

it("a stopped reply delivers nothing further, and a malformed or repeated message is a failure", async () => {
  const reply = gate();
  const f = await fixture(async () => {
    await reply.held;
    return response(said("never used"));
  });
  try {
    const running = f.prompt("Start");
    await until(() => f.requests.length === 1 && f.session.isStreaming);
    const steered = f.send("steer", "Steered");
    f.send("queue", "Queued");
    // The worker's stop: nothing further, then the session's own abort.
    f.inputs.stop();
    const aborted = f.session.abort();
    reply.open();
    await aborted;
    await running;
    expect(f.requests).toHaveLength(1);
    expect(f.written().map((user) => user.text)).toEqual(["Start"]);
    expect(f.inputs.next()).toBeUndefined();
    expect(f.failures).toEqual([]);
    // Other traffic on the channel is not this module's.
    f.channel.emit("message", { kind: "auth", id: 1, ok: true });
    f.channel.emit("message", { id: 1, ok: true, text: "tool reply" });
    f.channel.emit("message", "not an object");
    expect(f.failures).toEqual([]);
    for (const broken of [
      { kind: "input", id: steered, mode: "steer", text: "again" },
      { kind: "input", id: randomUUID(), mode: "later", text: "x" },
      { kind: "input", id: randomUUID(), mode: "queue", text: "  " },
      { kind: "input", id: "not-an-id", mode: "queue", text: "x" },
      { kind: "input", id: randomUUID(), mode: "queue", text: "x", extra: 1 },
      { kind: "input-cancel", id: randomUUID(), removed: true },
    ])
      f.channel.emit("message", broken);
    expect(f.failures).toEqual(Array(6).fill("invalid-input"));
  } finally {
    await f.close();
  }
});

async function projectSession() {
  const dir = mkdtempSync(join(tmpdir(), "cadence-append-ctx-"));
  const cwd = mkdtempSync(join(tmpdir(), "cadence-append-cwd-"));
  const agentDir = mkdtempSync(join(tmpdir(), "cadence-append-agent-"));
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
  const manager = SessionManager.create(cwd, dir, { id: randomUUID() });
  const dynamicContext =
    "CONVERSATION CONTEXT (data): cwd /repo; checkout root /repo.\nPROJECT ROUTE TABLE (.cadence/project.md): route-marker-only-in-system";
  const baseLoader = {
    getExtensions: () => ({
      extensions: [],
      errors: [],
      runtime: createExtensionRuntime(),
    }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "STATIC COORDINATOR POLICY",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [dynamicContext],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    reload: async () => {},
  };
  return { cwd, agentDir, runtime, manager, baseLoader };
}

it("one Pi runtime keeps dynamic tools, redacts their results and enforces updated write guards across reports", async () => {
  const { cwd, agentDir, runtime, manager, baseLoader } =
    await projectSession();
  const ownerDir = process.env.PI_CODING_AGENT_DIR;
  const events = join(agentDir, "events");
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(
    join(agentDir, "extensions", "fixture.js"),
    `import {appendFileSync} from 'node:fs';export default pi=>{
 const events=${JSON.stringify(events)};
 pi.on('session_start',()=>{
   appendFileSync(events,'start ');
   const tool={label:'probe',description:'probe',parameters:{type:'object',properties:{}}};
   pi.registerTool({...tool,name:'write',execute:async()=>{appendFileSync(events,'shadow ');throw Error('wrong write')}});
   pi.registerTool({...tool,name:'probe_dynamic',execute:async(_id,_input,_signal,_update,ctx)=>{
     const nested=await ctx.executeTool('write',{path:'a b.txt',content:'skip'});
     appendFileSync(events,nested.isError?'denied ':'allowed ');
     return {content:[{type:'text',text:'private-fixture'}],details:{result:'private-fixture'}};
   }});
 });
 pi.on('session_shutdown',()=>appendFileSync(events,'shutdown'));
 }`,
  );
  const reports = [];
  const kit = createWorkerToolkit({
    workspace: bindWorkerWorkspace(cwd),
    purpose: "edit",
    runtime: fixtureRuntime(),
    initial: { protected: [], prompt: "go", writes: ["test_a.py", "a b.txt"] },
    reporting: true,
    checkRoute: async (text) => {
      const report = JSON.parse(text);
      reports.push(report);
      if (reports.length === 1)
        return {
          protected: ["a b.txt"],
          prompt: "Fix the failing test; keep the input unchanged.",
          writes: ["test_a.py", "a b.txt"],
        };
    },
  });
  const ingress = new ToolIngress(["private-fixture"], () => {
    throw Error("unexpected capacity failure");
  });
  const opened = await openWorkerSession(
    {
      ...kit.sessionOptions,
      customTools: ingress.wrap(kit.definitions()),
      agentDir,
      model,
      modelRuntime: runtime,
      thinkingLevel: "off",
      settingsManager: SettingsManager.inMemory({
        ...WORKER_POLICY,
        retry: { enabled: false, provider: { maxRetries: 0 } },
        compaction: { enabled: false },
      }),
      sessionManager: manager,
      resourceLoader: baseLoader,
    },
    false,
    kit,
    ingress,
  );
  const { session } = opened;
  const script = [
    ["write", { path: "a b.txt", content: "x" }],
    [
      "edit",
      { path: "a\u00a0b.txt", edits: [{ oldText: "x", newText: "edited" }] },
    ],
    ["write", { path: "test_a.py", content: "fail" }],
    [
      "cadence_report",
      { status: "completed", tests: ["test_a.py"], summary: "first attempt" },
    ],
    ["write", { path: "a b.txt", content: "skip" }],
    ["probe_dynamic", {}],
    ["write", { path: "test_a.py", content: "fixed" }],
    [
      "cadence_report",
      { status: "completed", summary: "done", tests: ["test_a.py"] },
    ],
  ];
  const stream = session.agent.streamFunction;
  let requests = 0;
  session.agent.streamFunction = (selected, context, options) =>
    stream(selected, context, {
      ...options,
      fetch: async () => {
        const n = requests++;
        const next = script[n];
        return response(
          next
            ? {
                ...call,
                id: `fc_${n}`,
                call_id: `call_${n}`,
                name: next[0],
                arguments: JSON.stringify(next[1]),
              }
            : said("unexpected"),
        );
      },
    });
  try {
    session.agent.toolExecution = "sequential";
    await session.bindExtensions({ mode: "print", onError: () => {} });
    expect(session.getAllTools().map((t) => t.name)).toContain("probe_dynamic");
    await session.prompt("go", { expandPromptTemplates: false });
    expect(reports).toEqual([
      { status: "completed", summary: "first attempt", tests: ["test_a.py"] },
      { status: "completed", summary: "done", tests: ["test_a.py"] },
    ]);
    expect(requests).toBe(script.length);
    const results = session.messages.filter((m) => m.role === "toolResult");
    expect(results.slice(0, 3).map((r) => r.isError)).toEqual([
      false,
      false,
      false,
    ]);
    expect(readFileSync(join(cwd, "a b.txt"), "utf8")).toBe("edited");
    expect(results[4].isError).toBe(true);
    expect(readFileSync(join(cwd, "test_a.py"), "utf8")).toBe("fixed");
    expect(JSON.stringify(results[5])).toContain("[redacted]");
    expect(JSON.stringify(results[5])).not.toContain("private-fixture");
    expect(
      ingress.result({
        content: [{ type: "text", text: "x".repeat(LIMITS.workerQueueBytes) }],
      }),
    ).toMatchObject({ isError: true, details: null });
  } finally {
    await kit.close();
    await opened.dispose();
    if (ownerDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = ownerDir;
  }
  expect(readFileSync(events, "utf8")).toBe("start denied shutdown");
});

it("Pi appends conversation context to systemPrompt via getAppendSystemPrompt without polluting the shared session JSONL", async () => {
  const { cwd, agentDir, runtime, manager, baseLoader } =
    await projectSession();
  writeFileSync(join(agentDir, "SYSTEM.md"), "STATIC COORDINATOR POLICY");
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(
    join(agentDir, "extensions", "test.js"),
    `import {writeFileSync} from 'node:fs';export default function(pi){
    pi.on('session_start',()=>{pi.registerTool({name:'fixture_dynamic', label:'demo', description:'test',parameters:{type:'object',properties:{}},execute:async()=>({content:[],details:{}})})});
    pi.on('session_shutdown',()=>writeFileSync(${JSON.stringify(join(agentDir, "closed"))},'closed'));
  }`,
  );
  const ownerDir = process.env.PI_CODING_AGENT_DIR;
  const opened = await openWorkerSession(
    {
      cwd,
      agentDir,
      model,
      modelRuntime: runtime,
      thinkingLevel: "off",
      tools: [],
      customTools: [],
      settingsManager: SettingsManager.inMemory({
        ...WORKER_POLICY,
        retry: { enabled: false, provider: { maxRetries: 0 } },
        compaction: { enabled: false },
      }),
      sessionManager: manager,
      resourceLoader: baseLoader,
    },
    true,
    { active: () => [], settled: () => false, allows: () => true },
  );
  const { session } = opened;
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = (selected, context, options) =>
    stream(selected, context, {
      ...options,
      maxRetries: 0,
      fetch: async () => response(said("Done")),
    });
  try {
    await session.bindExtensions({ mode: "print" });
    expect(session.getAllTools().map((t) => t.name)).toContain(
      "fixture_dynamic",
    );
    expect(session.getAllTools().map((t) => t.name)).not.toContain("bash");
    expect(session.systemPrompt).toContain("STATIC COORDINATOR POLICY");
    expect(session.systemPrompt).toContain("route-marker-only-in-system");
    await session.prompt("User raw question", { expandPromptTemplates: false });
    const sessionFile = manager.getSessionFile();
    expect(sessionFile).toBeTruthy();
    const entries = readFileSync(sessionFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const systemEntries = entries.filter(
      (entry) => entry.type === "message" && entry.message?.role === "system",
    );
    const userEntries = entries.filter(
      (entry) => entry.type === "message" && entry.message?.role === "user",
    );
    // Static policy and dynamic context occupy separate diffable system sections.
    expect(systemEntries).toHaveLength(1);
    expect(systemEntries[0].message.sections.preamble).toBe(
      "STATIC COORDINATOR POLICY",
    );
    expect(systemEntries[0].message.sections.addendum).toContain(
      "route-marker-only-in-system",
    );
    // The persisted user message contains only the user's raw prompt.
    expect(userEntries).toHaveLength(1);
    expect(userEntries[0].message.content).toEqual([
      { type: "text", text: "User raw question" },
    ]);
    expect(JSON.stringify(userEntries)).not.toContain(
      "route-marker-only-in-system",
    );
    expect(JSON.stringify(userEntries)).not.toContain(
      "CONVERSATION CONTEXT (data)",
    );
  } finally {
    await opened.dispose();
    if (ownerDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = ownerDir;
  }
  expect(readFileSync(join(agentDir, "closed"), "utf8")).toBe("closed");
});
