import { randomUUID } from "node:crypto";
import fs, {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import {
  SessionManager,
  type SessionShutdownEvent,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CADENCE_MODE_ENTRY,
  CadenceUserInput,
  DIALOG_SETTLE_MS,
  exiting,
  registerCadenceMode,
  restoreCadenceMode,
  transcriptText,
} from "../src/cadence-mode.ts";
import * as identity from "../src/conversation-identity.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { plan } from "./helpers/workflow-plan.ts";

const injected = vi.hoisted(() => ({
  client: null as any,
  epoch: "",
  detach: vi.fn(),
  /** When set, the connection starts unattached and attach() runs this. */
  attach: null as null | ((connection: any) => Promise<void>),
  attaches: 0,
  forgotten: 0,
}));
vi.mock("../src/native-client.ts", () => ({
  departure: async (p: Promise<void>) => p,
  projectStopCommand: (workspace: string) =>
    `cadence stop --workspace ${JSON.stringify(workspace)}`,
  NativeConnection: class {
    client = injected.attach ? undefined : injected.client;
    session = injected.attach ? undefined : { epoch: injected.epoch };
    forgetSuperseded() {
      injected.forgotten++;
      return false;
    }
    detach() {
      injected.detach();
      return Promise.resolve();
    }
    async attach() {
      injected.attaches++;
      if (injected.attach) await injected.attach(this);
      else {
        this.client = injected.client;
        this.session = { epoch: injected.epoch };
      }
      return this.client;
    }
  },
}));
// This harness models an external terminal, not the workflow running the tests.
beforeEach(() => vi.stubEnv("CADENCE_SUBAGENT_CHILD", undefined));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  injected.attach = null;
  injected.attaches = 0;
  injected.forgotten = 0;
});
const ok = (value: unknown) => ({ kind: "ok", value });
const refusal = (code: string, effect: string) => ({
  kind: "error",
  error: { code, effect, recovery: "operator" },
});
function host(
  entries: any[] = [],
  earlierMessageEnd?: (event: any) => unknown,
) {
  const root = mkdtempSync(join(tmpdir(), "cadence-mode-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  // Private state lives outside the project, as the owner requires.
  vi.stubEnv("XDG_STATE_HOME", mkdtempSync(join(tmpdir(), "cadence-state-")));
  const handlers = new Map<string, any[]>(),
    tools = new Map<string, any>(),
    commands = new Map<string, any>(),
    raw = new Set<any>();
  const messages: any[] = [],
    user: string[] = [],
    sets: string[][] = [];
  let active = ["read", "write", "bash"],
    editor = "";
  const epoch = randomUUID(),
    version = {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    };
  const model = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions",
    thinking: "off",
    sourceSelectionId: randomUUID(),
  };
  const run = {
    id: randomUUID(),
    epoch,
    goal: "goal",
    status: "completed",
    phase: "finished",
    steps: [] as any[],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
  const proposal = {
    id: randomUUID(),
    epoch,
    digest: "a".repeat(64),
    observation: "b".repeat(64),
    model: version,
    cwd: root,
    plan: plan(),
  };
  const effects: string[] = [];
  const redact = vi.fn((p: ReturnType<typeof plan>) => p);
  /** Run IDs the owner knows; others read as unavailable. */
  const known = new Set<string>();
  const live = new Set<string>();
  /** A one-shot refusal for the next command with this action. */
  const refuse = new Map<string, unknown>();
  injected.epoch = epoch;
  injected.client = {
    models: vi.fn(async (_signal: unknown, location: unknown) =>
      ok({
        version: {
          ...version,
          ...(location ? { conversation: location } : {}),
        },
        selected: model,
        status: "complete",
        entries: [],
        withheld: 0,
        remembered: null,
      }),
    ),
    chooseModel: vi.fn(async () => ok({})),
    workbenchCommand: vi.fn(async (c: any) => {
      if (c.kind === "restore-model")
        return ok({ kind: "accepted", commandId: c.commandId });
      effects.push(c.request.action);
      const refused = refuse.get(c.request.action);
      if (refused) {
        refuse.delete(c.request.action);
        return refused;
      }
      if (c.request.action === "execute" || c.request.action === "research") {
        run.id = c.commandId;
        known.add(run.id);
      }
      if (c.request.action === "propose") {
        proposal.id = c.commandId;
        proposal.model = c.request.model;
        proposal.plan = redact(structuredClone(c.request.plan));
      }
      const r =
        c.request.action === "propose"
          ? { type: "proposal", proposal: structuredClone(proposal) }
          : c.request.action === "prepare"
            ? {
                type: "grant",
                proposal,
                grant: randomUUID(),
                expiresAt: Date.now() + 120000,
              }
            : { type: "run", run };
      return ok({ kind: "workflow", commandId: c.commandId, response: r });
    }),
    workbenchRead: vi.fn(async (r: any) => {
      if (r.kind === "conversation-context")
        return ok({
          kind: r.kind,
          context: { ...r.location, revision: 0, model: null },
        });
      if (r.kind === "workflow-active")
        return ok({
          kind: "workflow-active",
          runs: [...live].map((id) => ({ ...run, id, steps: [] })),
        });
      if (r.kind === "workflow-transcript")
        return ok({
          kind: "workflow-transcript",
          runId: r.id,
          stepId: r.stepId,
          turn: {
            id: randomUUID(),
            epoch,
            status: "completed",
            items: [
              {
                id: "m",
                role: "assistant",
                text: "looked",
                name: "",
                args: "",
                error: false,
              },
              {
                id: "t",
                role: "tool",
                text: "file body",
                name: "read",
                args: '{"path":"a"}',
                error: false,
              },
            ],
            notice: "",
            omitted: { thinking: false, media: false, other: false },
          },
        });
      if (!known.has(r.id) && r.id !== run.id)
        return refusal("unavailable", "none");
      return ok({
        kind: "workflow",
        commandId: null,
        response: { type: "run", run: { ...run, id: r.id } },
      });
    }),
  };
  const notices: string[] = [];
  const pi: any = {
    on: (name: string, fn: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    registerTool: (t: any) => {
      tools.set(t.name, t);
      active.push(t.name);
    },
    registerCommand: (n: string, c: any) => commands.set(n, c),
    getActiveTools: () => active,
    setActiveTools: (v: string[]) => {
      sets.push(v);
      active = v;
    },
    appendEntry: (customType: string, data: any) =>
      entries.push({
        id: randomUUID().slice(0, 8),
        parentId: entries.at(-1)?.id ?? null,
        type: "custom",
        customType,
        data: structuredClone(data),
      }),
    sendMessage: (m: any) => messages.push(m),
    sendUserMessage: (text: string) => user.push(text),
    exec: vi.fn(async () => ({
      code: 0,
      killed: false,
      stdout: "",
      stderr: "",
    })),
  };
  let idle = true;
  const queued: string[] = [];
  const sessionId = randomUUID();
  const ctx: any = {
    cwd: root,
    mode: "tui",
    hasUI: true,
    model: { provider: "fixture", id: "fixed", api: "openai-completions" },
    thinkingLevel: "off",
    isIdle: () => idle,
    isProjectTrusted: () => true,
    hasPendingMessages: () => queued.length > 0,
    sessionManager: {
      getBranch: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getLeafEntry: () => entries.at(-1),
      getEntry: (id: string) => entries.find((entry) => entry.id === id),
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
    },
    ui: {
      onTerminalInput: (f: any) => {
        raw.add(f);
        return () => raw.delete(f);
      },
      getEditorText: () => editor,
      addAutocompleteProvider() {},
      setStatus: vi.fn(),
      notify: vi.fn((text: string) => notices.push(text)),
      select: vi.fn(async () => undefined),
    },
  };
  if (earlierMessageEnd) pi.on("message_end", earlierMessageEnd);
  registerCadenceMode(pi);
  const emit = async (name: string, event: any = {}) => {
    const result = [];
    let current = event;
    for (const h of handlers.get(name) ?? []) {
      const value = await h(current, ctx);
      result.push(value);
      if (name === "message_end" && value?.message)
        current = { ...event, message: value.message };
    }
    // AgentSession applies the runner's final replacement to the original
    // object, then passes that original to SessionManager.appendMessage.
    if (current !== event) Object.assign(event.message, current.message);
    return result;
  };
  const enter = (text: string) => {
    editor = text;
    for (const fn of raw) fn("\r");
  };
  const call = (name: string, input: object = {}) =>
    tools.get(name).execute("call", input, undefined, undefined, ctx);
  const start = async () => {
    await emit("session_start");
    enter("/cadence");
    await commands.get("cadence").handler("", ctx);
  };
  const startUser = async (text: string, source = "interactive") => {
    if (source === "interactive") enter(text);
    await emit("input", { text, source });
    await emit("before_agent_start", {
      messageType: "user",
      prompt: text,
      systemPrompt: "BASE",
    });
    const message = {
      role: "user" as const,
      content: text,
      timestamp: Date.now(),
    };
    await emit("message_start", { message });
    return message;
  };
  return {
    root,
    pi,
    ctx,
    entries,
    tools,
    commands,
    messages,
    user,
    effects,
    notices,
    sets,
    known,
    live,
    refuse,
    emit,
    enter,
    async followUp(text: string) {
      await emit("input", {
        source: "interactive",
        text,
        streamingBehavior: "followUp",
      });
      queued.push(text);
    },
    withdrawFollowUp: () => queued.shift(),
    async deliverFollowUp() {
      const text = queued.shift();
      if (!text) throw Error("no pending follow-up");
      const message = {
        role: "user" as const,
        content: text,
        timestamp: Date.now(),
      };
      await emit("message_start", { message });
      return message;
    },
    async reopen(
      shutdown: SessionShutdownEvent["reason"],
      start: SessionStartEvent["reason"],
      between?: () => void,
    ) {
      await emit("session_shutdown", { reason: shutdown });
      between?.();
      handlers.clear();
      tools.clear();
      commands.clear();
      registerCadenceMode(pi);
      await emit("session_start", { reason: start });
    },
    startUser,
    async send(text: string, source = "interactive") {
      await startUser(text, source);
    },
    redact,
    call,
    start,
    raw: () => [...raw],
    busy: (value: boolean) => {
      idle = !value;
    },
    active: () => active,
    setActive: (v: string[]) => {
      active = v;
    },
    proposal,
    run,
    last: () => entries.at(-1)?.data,
  };
}
/** Use Pi's real append parent and reopen leaf, with independent views of one file. */
function fileHost(
  newSession = false,
  earlierMessageEnd?: (event: any) => unknown,
) {
  const h = host([], earlierMessageEnd);
  const dir = mkdtempSync(join(tmpdir(), "cadence-pi-sessions-"));
  let manager = SessionManager.create(h.root, dir);
  if (!newSession)
    manager.appendMessage({
      role: "user",
      content: "hello",
      timestamp: Date.now(),
    });
  const file = manager.getSessionFile()!;
  const assistant = (
    text: string,
  ): Parameters<SessionManager["appendMessage"]>[0] => {
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-completions",
      provider: "fixture",
      model: "fixed",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } },
    };
  };
  h.ctx.sessionManager = manager;
  h.pi.appendEntry = (type: string, data: unknown) =>
    manager.appendCustomEntry(type, structuredClone(data));
  const finishUser = async (
    message: Awaited<ReturnType<typeof h.startUser>>,
    beforeAppend?: () => void,
  ) => {
    await h.emit("message_end", { message });
    beforeAppend?.();
    manager.appendMessage(message);
    return message;
  };
  return {
    ...h,
    file,
    get manager() {
      return manager;
    },
    open: (path = file) => SessionManager.open(path, dir, h.root),
    finishUser,
    async deliverFollowUp() {
      return finishUser(await h.deliverFollowUp());
    },
    async send(text: string, source = "interactive") {
      const user = await finishUser(await h.startUser(text, source));
      await h.emit("context", { messages: [user] });
    },
    async deliverUser(text: string, beforeAppend?: () => void) {
      return finishUser(await h.startUser(text), beforeAppend);
    },
    replaceFile() {
      const retained = join(dir, "original.jsonl");
      renameSync(file, retained);
      copyFileSync(retained, file);
      return () => renameSync(retained, file);
    },
    async navigate(newLeafId: string) {
      const oldLeafId = manager.getLeafId();
      await h.emit("session_before_tree");
      manager.branch(newLeafId); // /tree without a generated summary.
      await h.emit("session_tree", { oldLeafId, newLeafId });
    },
    reply(text = "Please review the choices.") {
      return manager.appendMessage(assistant(text));
    },
    async deliverReply() {
      const message = assistant("Calling the tool.");
      await h.emit("message_end", { message });
      return manager.appendMessage(message);
    },
    use(view: SessionManager) {
      manager = view;
      h.ctx.sessionManager = view;
    },
    last: () => {
      const saved = manager
        .getBranch()
        .findLast(
          (e) => e.type === "custom" && e.customType === CADENCE_MODE_ENTRY,
        );
      return saved?.type === "custom" ? (saved.data as any) : undefined;
    },
  };
}
/** The user picks `choice` with a typed Enter after the dialog settled. */
function typedChoice(
  h: ReturnType<typeof host>,
  choice: string,
  settled = true,
) {
  h.ctx.ui.select.mockImplementation(async () => {
    const opened = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(
      opened + (settled ? DIALOG_SETTLE_MS + 1 : 1),
    );
    for (const fn of h.raw()) fn("\r");
    vi.mocked(Date.now).mockRestore();
    return choice;
  });
}

it("one raw /cadence enables all subsequent turns, completion does not exit, and ordinary load is inert", async () => {
  const h = host();
  await h.emit("session_start");
  expect(h.active()).toEqual(["read", "write", "bash"]);
  await h.commands.get("cadence").handler("goal", h.ctx);
  expect(h.user).toEqual([]);
  h.enter("/cadence goal ");
  await h.commands.get("cadence").handler("goal", h.ctx);
  expect(h.user).toEqual(["goal"]);
  expect(h.pi.exec).not.toHaveBeenCalled();
  expect(h.messages[0].content).toContain("exit cadence");
  expect(h.commands.get("cadence").description).toContain("/cadence exit");
  for (const message of [
    "clarify behavior",
    "another question",
    "next goal after completion",
  ]) {
    h.enter(message);
    await h.emit("input", { text: message, source: "interactive" });
    const [r] = await h.emit("before_agent_start", { systemPrompt: "BASE" });
    expect(r.systemPrompt).toMatch(/^BASE\n\n/);
    expect(r.systemPrompt).toContain(
      "stays enabled for this entire conversation",
    );
    expect(r.systemPrompt).toContain("/cadence exit");
    expect(r.message.content).not.toContain("CADENCE CONVERSATION MODE");
  }
  expect(h.active()).toContain("cadence_plan");
  const status = h.tools.get("cadence_status");
  for (const name of [
    "cadence_design",
    "cadence_research",
    "cadence_status",
    "cadence_knowledge",
  ])
    expect(h.tools.get(name).constrainedSampling).toEqual({
      type: "json_schema",
      strict: "prefer",
    });
  for (const field of ["before", "page"])
    expect(status.parameters.properties[field]).not.toHaveProperty("minimum");
  const nativePlan = h.tools.get("cadence_plan");
  expect(nativePlan.constrainedSampling).toBeUndefined();
  expect(() =>
    nativePlan.prepareArguments({ ...plan(), policy: { installs: "true" } }),
  ).toThrow(/Invalid coordinator input: policy.installs/);
  const empty = {
    runId: "",
    stepId: "",
    before: 0,
    design: false,
    proposal: false,
    transcript: false,
  };
  expect(status.prepareArguments(empty)).toEqual({});
  expect(
    status.prepareArguments({ ...empty, stepId: "s", transcript: true }),
  ).toEqual({ stepId: "s", transcript: true });
  expect(() => status.prepareArguments({ transcript: true })).toThrow(/stepId/);
  expect(() =>
    status.prepareArguments({ proposal: true, design: true }),
  ).toThrow();
  expect(() => status.prepareArguments({ before: -1 })).toThrow(/before/);
  expect(h.active()).not.toContain("write");
  expect((await h.emit("tool_call", { toolName: "write" }))[0].block).toBe(
    true,
  );
  h.enter("退出 Cadence ");
  await h.emit("input", { text: "退出 Cadence", source: "interactive" });
  expect(h.active()).toEqual(["read", "write", "bash"]);
  expect(h.effects).not.toContain("cancel");
  await h.emit("session_shutdown");
});
it("counts native business validation failures without misclassifying a service refusal", async () => {
  const h = host();
  await h.start();
  await h.send("plan");
  h.refuse.set("propose", refusal("stale", "none"));
  await expect(h.call("cadence_plan", plan())).rejects.toThrow(/^stale$/);
  h.refuse.set("propose", {
    kind: "error",
    error: {
      code: "invalid",
      effect: "none",
      detail: "build: declared build missing",
    },
  });
  await expect(h.call("cadence_plan", plan())).rejects.toThrow(
    /^Invalid coordinator input: build:/,
  );
  for (const [name, args] of [
    ["cadence_design", { questions: [] }],
    ["cadence_research", { goal: "g", questions: [] }],
    ["cadence_plan", { ...plan(), goal: "" }],
  ] as const) {
    const error = await h.call(name, args).catch((e: Error) => e);
    expect(error.message).toMatch(
      /^Invalid coordinator input: (questions|goal):/,
    );
    await h.emit("turn_end", {
      toolResults: [
        {
          toolName: name,
          isError: true,
          content: [{ type: "text", text: error.message }],
        },
      ],
    });
  }
  expect(h.active()).toEqual([]);
  await h.emit("session_shutdown");
});

it("a native Pi loop withdraws tools after pre-hook refusals, then restores only the coordinated loadout", async () => {
  const h = host();
  await h.start();
  const active = () => h.active().map((name) => h.tools.get(name));
  const before = vi.fn(async () => undefined);
  let requests = 0;
  // Mirror AgentSession's extension boundary and its next-turn tool refresh;
  // model, credentials, service and user terminal are not involved.
  const agent = new Agent({
    initialState: { tools: active() },
    beforeToolCall: before,
    async finishTurn(turn) {
      await h.emit("turn_end", turn);
      return undefined;
    },
    prepareNextTurnWithContext: ({ context }) => ({
      context: { ...context, tools: active() },
    }),
    streamFn: () => {
      const stream = createAssistantMessageEventStream();
      const stop = ++requests > 5 || !h.active().includes("cadence_status");
      const reason = stop ? "stop" : "toolUse";
      const message = {
        role: "assistant",
        timestamp: Date.now(),
        stopReason: reason,
        content: stop
          ? [{ type: "text", text: "Stopped" }]
          : [
              {
                type: "toolCall",
                name: "cadence_status",
                id: `bad-${requests}`,
                arguments: { transcript: true },
              },
            ],
      } as AssistantMessage;
      stream.push({ type: "done", message, reason });
      stream.end();
      return stream;
    },
  });
  await agent.prompt("observe");
  expect(requests).toBe(4);
  expect(before).not.toHaveBeenCalled();
  expect(h.active()).toEqual([]);
  expect(
    (await h.emit("tool_call", { toolName: "cadence_status" }))[0],
  ).toMatchObject({ block: true, terminate: true });
  await h.emit("agent_settled", { aborted: false });
  expect(h.active()).toContain("cadence_status");
  expect(h.active()).not.toContain("write");
  expect(h.effects).not.toContain("cancel");
  await h.emit("session_shutdown");
});

it("exit is honored while busy and from RPC or /cadence exit, never from extension text", async () => {
  expect(exiting(" exit cadence. ")).toBe(true);
  expect(exiting("please exit cadence")).toBe(false);
  const h = host();
  await h.start();
  h.busy(true);
  expect(
    await h.emit("input", { text: "exit cadence", source: "extension" }),
  ).toEqual([undefined]);
  expect(h.last().enabled).toBe(true);
  // Typed while a turn runs: no raw evidence needed, nothing is canceled.
  expect(
    await h.emit("input", {
      text: "exit cadence",
      source: "interactive",
      streamingBehavior: "steer",
    }),
  ).toEqual([{ action: "handled" }]);
  expect(h.last().enabled).toBe(false);
  expect(h.active()).toEqual(["read", "write", "bash"]);
  h.busy(false);
  await h.start();
  await h.commands.get("cadence").handler(" exit ", h.ctx);
  expect(h.last().enabled).toBe(false);
  expect(h.effects).not.toContain("cancel");
});
it("exact user approval starts once without a dialog; model/extension text cannot approve", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  await h.emit("input", { text: "按计划实施", source: "extension" });
  await h.call("cadence_start");
  expect(h.effects).not.toContain("execute");
  expect(h.effects).not.toContain("prepare");
  h.ctx.ui.select.mockClear();
  h.enter("按计划实施");
  await h.emit("input", { text: "按计划实施", source: "interactive" });
  await h.call("cadence_start");
  expect(h.effects.filter((v) => v === "execute")).toHaveLength(1);
  expect(h.ctx.ui.select).not.toHaveBeenCalled();
  await expect(h.call("cadence_start")).rejects.toThrow("No current plan");
  expect(
    (await h.emit("before_agent_start", { systemPrompt: "" }))[0].systemPrompt,
  ).toContain("CADENCE CONVERSATION MODE");
  expect(JSON.stringify(h.entries)).not.toContain('"grant"');
  await h.emit("session_shutdown");
});
it("the Start dialog defaults to not starting, needs a settled typed Enter and prepares only after consent", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  // A stray Enter selects the first, safe choice.
  h.ctx.ui.select.mockImplementation(async (_t: string, o: string[]) => o[0]);
  expect((await h.call("cadence_start")).content[0].text).toContain(
    "Not started",
  );
  // Choosing Start with a type-ahead Enter (before the dialog settled) or a
  // pasted Enter is not consent.
  typedChoice(h, "Start this exact plan", false);
  await h.call("cadence_start");
  h.ctx.ui.select.mockImplementation(async () => {
    for (const fn of h.raw()) fn("\x1b[200~\r\x1b[201~");
    return "Start this exact plan";
  });
  await h.call("cadence_start");
  expect(h.effects).toEqual(["propose"]);
  typedChoice(h, "Start this exact plan");
  await h.call("cadence_start");
  expect(h.effects).toEqual(["propose", "prepare", "execute"]);
  const [, options] = h.ctx.ui.select.mock.calls.at(-1);
  expect(options[0]).toMatch(/do not start/);
  // Cancel is guarded the same way.
  h.ctx.ui.select.mockImplementation(async (_t: string, o: string[]) => o[0]);
  expect((await h.call("cadence_cancel")).content[0].text).toContain(
    "not requested",
  );
  typedChoice(h, "Request cancellation");
  await h.call("cadence_cancel");
  expect(h.effects.at(-1)).toBe("cancel");
  await h.emit("session_shutdown");
});
it("an exit while the cancel confirm is open sends no cancel request: the stale generation refuses cleanly", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  typedChoice(h, "Start this exact plan");
  await h.call("cadence_start");
  expect(h.effects.at(-1)).toBe("execute");
  const runId = h.last().runId;
  // The user exits Cadence while the confirm dialog is still open, then
  // picks Request cancellation: the consent is stale, no cancel is sent.
  h.ctx.ui.select.mockImplementation(async () => {
    const opened = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(opened + DIALOG_SETTLE_MS + 1);
    expect(h.last().runId).toBe(runId);
    await h.emit("input", { text: "exit cadence", source: "interactive" });
    for (const fn of h.raw()) fn("\r");
    vi.mocked(Date.now).mockRestore();
    return "Request cancellation";
  });
  await expect(h.call("cadence_cancel")).rejects.toThrow("stale");
  expect(h.effects).not.toContain("cancel");
  for (const [c] of injected.client.workbenchCommand.mock.calls)
    expect(c.request.action).not.toBe("cancel");
  await h.emit("session_shutdown");
});
it("an aborted signal while the cancel confirm is open sends no cancel request", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  typedChoice(h, "Start this exact plan");
  await h.call("cadence_start");
  expect(h.effects.at(-1)).toBe("execute");
  const controller = new AbortController();
  h.ctx.ui.select.mockImplementation(async () => {
    const opened = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(opened + DIALOG_SETTLE_MS + 1);
    controller.abort();
    for (const fn of h.raw()) fn("\r");
    vi.mocked(Date.now).mockRestore();
    return "Request cancellation";
  });
  const tool = h.tools.get("cadence_cancel");
  await expect(
    tool.execute("call", {}, controller.signal, undefined, h.ctx),
  ).rejects.toThrow("stale");
  expect(h.effects).not.toContain("cancel");
  for (const [c] of injected.client.workbenchCommand.mock.calls)
    expect(c.request.action).not.toBe("cancel");
  await h.emit("session_shutdown");
});
it("a navigation picker retires terminal consent even when the send stays live", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  const command = injected.client.workbenchCommand.getMockImplementation();
  injected.client.workbenchCommand.mockImplementationOnce(
    async (c: unknown) => {
      const grant = await command(c);
      await h.emit("session_before_switch");
      return grant;
    },
  );
  typedChoice(h, "Start this exact plan");
  await expect(h.call("cadence_start")).rejects.toThrow("stale");
  expect(h.effects).toEqual(["propose", "prepare"]);
  await h.emit("session_shutdown");
});

it("a lost execution reply retains the attempted ID and consumes the proposal rather than replaying Start", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  h.enter("按计划实施");
  await h.emit("input", { text: "按计划实施", source: "interactive" });
  h.refuse.set("execute", refusal("unavailable", "uncertain"));
  await expect(h.call("cadence_start")).rejects.toThrow("unavailable");
  await expect(h.call("cadence_start")).rejects.toThrow("No current plan");
  expect(h.last()).toMatchObject({
    enabled: true,
    runId: expect.any(String),
    proposal: null,
  });
  expect(h.effects.filter((e) => e === "execute")).toHaveLength(1);
  await h.emit("session_shutdown");
});
it("a definite refusal restores the previous state: no phantom run, the plan stays approvable", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  h.enter("按计划实施");
  await h.emit("input", { text: "按计划实施", source: "interactive" });
  h.refuse.set("execute", refusal("expired-grant", "none"));
  await expect(h.call("cadence_start")).rejects.toThrow("expired-grant");
  expect(h.last()).toMatchObject({ runId: null });
  typedChoice(h, "Start this exact plan");
  await h.call("cadence_start");
  expect(h.effects.filter((e) => e === "execute")).toHaveLength(2);
  // Research refused before acceptance leaves the previous run in place.
  const settled = h.run.id;
  h.refuse.set("research", refusal("forbidden", "none"));
  await expect(
    h.call("cadence_research", { goal: "g", questions: ["q"] }),
  ).rejects.toThrow("forbidden");
  expect(h.last().runId).toBe(settled);
  await h.call("cadence_plan", plan());
  await h.emit("session_shutdown");
});
it("an uncertain attempt is forgotten only after a reachable owner proves it absent", async () => {
  const h = host();
  await h.start();
  h.refuse.set("research", refusal("forbidden", "uncertain"));
  await expect(
    h.call("cadence_research", { goal: "g", questions: ["q"] }),
  ).rejects.toThrow("forbidden");
  const attempted = h.last().runId;
  expect(attempted).toEqual(expect.any(String));
  // Listed as active: never forgotten.
  h.live.add(attempted);
  h.run.id = randomUUID();
  await expect(h.call("cadence_status")).rejects.toThrow("unavailable");
  expect(h.last().runId).toBe(attempted);
  h.live.clear();
  expect((await h.call("cadence_status")).content[0].text).toContain(
    "never accepted",
  );
  expect(h.last().runId).toBeNull();
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  expect(h.effects.filter((e) => e === "research")).toHaveLength(2);
  await h.emit("session_shutdown");
});
it("an unknown outcome blocks new work until it is explicitly observed, and is never called completed", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  h.run.status = "unknown";
  const hint = await h.call("cadence_status", {
    runId: h.run.id,
    continuation: true,
  });
  expect(JSON.parse(hint.content[0].text)).toMatchObject({
    candidate: false,
    status: "unknown",
  });
  await expect(h.call("cadence_plan", plan())).rejects.toThrow(
    "unknown outcome",
  );
  const text = (await h.call("cadence_status")).content[0].text;
  expect(text).toContain("Outcome unknown");
  expect(text).not.toMatch(/Cadence completed/);
  await h.call("cadence_plan", plan());
  expect(h.effects).toContain("propose");
  await h.emit("session_shutdown");
});
it("a plan is shown through its own tool result, never injected mid-tool; owner redaction is shown", async () => {
  const h = host();
  await h.start();
  const before = h.messages.length;
  h.redact.mockImplementationOnce((p) => ({
    ...p,
    design: "Use [redacted] here.",
  }));
  const out = await h.call("cadence_plan", plan());
  expect(h.messages).toHaveLength(before);
  expect(out.details.plan).toContain("[redacted]");
  expect(out.content[0].text).toContain("redacted");
  const rendered = h.tools
    .get("cadence_plan")
    .renderResult(out, { expanded: false }, {}, {});
  expect(rendered.render(100).join("\n")).toContain("Plan identity");
  await h.emit("session_shutdown");
});
it("a result finishing while Pi is busy is appended only once Pi settles", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const h = host();
  await h.start();
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  h.run.status = "running";
  await h.call("cadence_status");
  h.run.status = "completed";
  h.busy(true);
  const before = h.messages.length;
  await vi.advanceTimersByTimeAsync(2000);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  expect(h.messages).toHaveLength(before);
  expect(h.notices.at(-1)).toContain("completed");
  h.busy(false);
  await h.emit("agent_settled");
  expect(h.messages.at(-1).customType).toBe("cadence-workflow-result");
  await h.emit("session_shutdown");
});
it("older injected context is filtered; a disabled mode leaves none", async () => {
  const h = host();
  await h.start();
  const context = (customType: string) => ({
    role: "custom",
    customType,
    content: "x",
  });
  const messages = [
    context("cadence-mode-ready"),
    { role: "user", content: "a" },
    context("cadence-mode-context"),
    { role: "user", content: "b" },
    context("cadence-mode-context"),
  ];
  const [kept] = await h.emit("context", { messages });
  expect(kept.messages).toEqual([messages[1], messages[3], messages[4]]);
  await h.commands.get("cadence").handler("exit", h.ctx);
  const [none] = await h.emit("context", { messages });
  expect(none.messages).toEqual([messages[1], messages[3]]);
  await h.emit("session_shutdown");
});
it("a saved mode is inert outside the trusted terminal and can be left without one", async () => {
  const h = host([
    {
      type: "custom",
      customType: CADENCE_MODE_ENTRY,
      data: {
        enabled: true,
        cwd: "",
        runId: null,
        proposal: null,
        previousTools: ["read", "write", "bash"],
      },
    },
  ]);
  h.entries[0].data.cwd = h.ctx.cwd;
  h.ctx.mode = "rpc";
  await h.emit("session_start");
  expect(h.active()).toEqual(["read", "write", "bash"]);
  expect(await h.emit("tool_call", { toolName: "write" })).toEqual([undefined]);
  expect(await h.emit("before_agent_start", { systemPrompt: "" })).toEqual([
    undefined,
  ]);
  await expect(h.call("cadence_status")).rejects.toThrow("forbidden");
  expect(
    await h.emit("input", { text: "exit cadence", source: "rpc" }),
  ).toEqual([{ action: "handled" }]);
  expect(h.last().enabled).toBe(false);
});
it("tree navigation never resets tools in a session that does not show Cadence tools", async () => {
  const h = host();
  await h.emit("session_start");
  h.setActive(["read"]);
  h.sets.length = 0;
  await h.emit("session_before_tree");
  await h.emit("session_tree");
  expect(h.sets).toEqual([]);
  expect(h.active()).toEqual(["read"]);
  await h.emit("session_shutdown");
});
it("branch navigation and a new conversation restore normal tools without copying active mode", async () => {
  const h = host();
  await h.start();
  await h.emit("session_before_tree");
  h.entries.length = 0;
  await h.emit("session_tree");
  expect(h.active()).toEqual(["read", "write", "bash"]);
  expect(await h.emit("before_agent_start", { systemPrompt: "" })).toEqual([
    undefined,
  ]);
  h.enter("/cadence");
  await h.commands.get("cadence").handler("", h.ctx);
  await h.emit("session_before_switch");
  h.entries.length = 0;
  await h.emit("session_start");
  expect(h.active()).toEqual(["read", "write", "bash"]);
  await h.emit("session_shutdown");
});
it("active-branch restore retains mode but never an approval, proposal or implicit execution", () => {
  const state = {
    enabled: true,
    cwd: "/project",
    runId: randomUUID(),
    proposal: { grant: "untrusted" },
    previousTools: ["read"],
  };
  const restored = restoreCadenceMode(
    [{ type: "custom", customType: CADENCE_MODE_ENTRY, data: state }],
    "/project",
  );
  expect(restored).toMatchObject({
    enabled: true,
    proposal: null,
    previousTools: ["read"],
  });
  expect(restoreCadenceMode([], "/project").enabled).toBe(false);
  expect(
    restoreCadenceMode(
      [{ type: "custom", customType: CADENCE_MODE_ENTRY, data: state }],
      "/other",
    ).enabled,
  ).toBe(false);
});
it("raw evidence is one-use, expires, cannot originate in paste and ignores surrounding whitespace", () => {
  const latch = new CadenceUserInput();
  latch.input("\r", "/cadence", true, 1);
  expect(latch.consume("/cadence", 1501)).toBe(false);
  latch.input("\x1b[200~", "/cadence", true);
  latch.input("\r", "/cadence", true);
  expect(latch.consume("/cadence")).toBe(false);
  latch.input("\x1b[201~", "/cadence", true);
  latch.input("\r", "/cadence", true);
  expect(latch.consume("/cadence")).toBe(true);
  expect(latch.consume("/cadence")).toBe(false);
  latch.input("\r", " /cadence  goal ", true);
  expect(latch.consumeCommand(" goal")).toBe(true);
  latch.openDialog(10);
  latch.input("\r", "", true, 10 + DIALOG_SETTLE_MS - 1);
  expect(latch.closeDialog()).toBe(false);
  latch.openDialog(10);
  latch.input("\r", "", true, 10 + DIALOG_SETTLE_MS);
  expect(latch.closeDialog()).toBe(true);
});
it("a dead or half-made attachment is replaced on the next call and on /cadence", async () => {
  const h = host();
  await h.start();
  injected.client.workbenchRead.mockResolvedValueOnce(
    refusal("unavailable", "none"),
  );
  injected.client.workbenchRead.mockResolvedValueOnce(
    refusal("unavailable", "none"),
  );
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  const attaches = injected.attaches;
  await expect(h.call("cadence_status")).rejects.toThrow("unavailable");
  await h.call("cadence_status");
  expect(injected.attaches).toBe(attaches + 1);
  expect(injected.forgotten).toBe(1);
  h.enter("/cadence");
  await h.commands.get("cadence").handler("", h.ctx);
  await h.call("cadence_status");
  expect(injected.attaches).toBe(attaches + 2);
  await h.emit("session_shutdown");
});
it("a restarted owner on the same port (forbidden old capability) triggers the registry check", async () => {
  const h = host();
  await h.start();
  injected.client.workbenchRead.mockResolvedValueOnce(
    refusal("forbidden", "none"),
  );
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  const forgotten = injected.forgotten;
  await expect(h.call("cadence_status")).rejects.toThrow("forbidden");
  await h.call("cadence_status");
  expect(injected.forgotten).toBe(forgotten + 1);
  await h.emit("session_shutdown");
});
it("a model-selecting call never inherits an attach-only connection", async () => {
  let release!: () => void;
  injected.attach = (connection) =>
    new Promise<void>((resolve) => {
      release = () => {
        connection.client = injected.client;
        connection.session = { epoch: injected.epoch };
        resolve();
      };
    });
  const h = host();
  await h.start();
  // The owner has no selected model until one is chosen.
  let selected: object | null = null;
  injected.client.models.mockImplementation(async () =>
    ok({
      version: { epoch: injected.epoch, accessGeneration: 1, configRev: 1 },
      selected,
      status: "complete",
      entries: [],
      withheld: 0,
      remembered: null,
    }),
  );
  const command = injected.client.workbenchCommand.getMockImplementation();
  injected.client.workbenchCommand.mockImplementation(async (r: any) => {
    if (r.kind === "restore-model") selected = r.choice;
    return command(r);
  });
  // The model picker attaches without selecting a model.
  const picking = h.call("cadence_model");
  const planning = h.call("cadence_plan", plan());
  await new Promise((r) => setImmediate(r));
  release();
  const settled = await Promise.allSettled([picking, planning]);
  expect(settled.map((s) => s.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(
    injected.client.workbenchCommand.mock.calls.filter(
      ([c]: any[]) => c.kind === "restore-model",
    ),
  ).toHaveLength(1);
  expect(injected.client.chooseModel).not.toHaveBeenCalled();
  expect(injected.attaches).toBe(1);
  await h.emit("session_shutdown");
});
it("an unreadable preference does not block planning, and an explicit model choice rewrites it", async () => {
  const h = host();
  const file = join(h.root, "agent", "cadence", "settings.json");
  mkdirSync(join(h.root, "agent", "cadence"), { recursive: true });
  writeFileSync(file, "{not json");
  await h.start();
  const initialCatalog = await injected.client.models();
  injected.client.models.mockResolvedValueOnce(
    ok({ ...initialCatalog.value, selected: null }),
  );
  await h.call("cadence_plan", plan());
  expect(h.notices.join("\n")).toContain("unreadable");
  expect(readFileSync(file, "utf8")).toBe("{not json");
  injected.client.models.mockImplementation(async () =>
    ok({
      version: { epoch: injected.epoch, accessGeneration: 1, configRev: 1 },
      selected: null,
      status: "complete",
      entries: [
        {
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          eligibility: "candidate",
          thinking: [{ level: "off", selectable: true }],
        },
      ],
      withheld: 0,
      remembered: null,
    }),
  );
  // An untyped (stray) selection changes nothing.
  h.ctx.ui.select.mockResolvedValueOnce("fixture/fixed (openai-completions)");
  expect((await h.call("cadence_model")).content[0].text).toBe(
    "Model unchanged.",
  );
  expect(readFileSync(file, "utf8")).toBe("{not json");
  const picks = ["fixture/fixed (openai-completions)", "off"];
  typedChoice(h, "");
  const typed = h.ctx.ui.select.getMockImplementation();
  h.ctx.ui.select.mockImplementation(async (...args: unknown[]) => {
    await typed?.(...args);
    return picks.shift();
  });
  await h.call("cadence_model");
  expect(JSON.parse(readFileSync(file, "utf8")).model).toEqual({
    provider: "fixture",
    model: "fixed",
    api: "openai-completions",
    thinking: "off",
  });
  await h.emit("session_shutdown");
});
it("a saved model whose thinking level was narrowed is restored at the nearest selectable level with a notice", async () => {
  const h = host();
  await h.start();
  const saved = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions",
    thinking: "high",
  };
  injected.client.models.mockImplementation(async () =>
    ok({
      version: { epoch: injected.epoch, accessGeneration: 1, configRev: 1 },
      selected: null,
      status: "complete",
      entries: [
        {
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          eligibility: "candidate",
          thinking: [
            { level: "off", selectable: true },
            { level: "low", selectable: true },
            { level: "medium", selectable: true },
            { level: "high", selectable: false },
          ],
        },
      ],
      withheld: 0,
      remembered: null,
    }),
  );
  injected.client.workbenchRead.mockResolvedValueOnce(
    ok({
      kind: "conversation-context",
      context: {
        id: h.ctx.sessionManager.getSessionId(),
        cwd: h.ctx.cwd,
        revision: 0,
        model: saved,
      },
    }),
  );
  await h.call("cadence_plan", plan());
  const restore = injected.client.workbenchCommand.mock.calls.find(
    ([c]: any[]) => c.kind === "restore-model",
  );
  expect(restore?.[0].choice).toEqual({ ...saved, thinking: "medium" });
  expect(h.notices.join("\n")).toContain("no longer available");
  expect(h.notices.join("\n")).toContain("medium");
  await h.emit("session_shutdown");
});
it("a saved model absent from the catalog falls back to the current Pi model, or the no-model error", async () => {
  const h = host();
  await h.start();
  const saved = {
    provider: "fixture",
    model: "gone",
    api: "openai-completions",
    thinking: "high",
  };
  injected.client.models.mockImplementation(async () =>
    ok({
      version: { epoch: injected.epoch, accessGeneration: 1, configRev: 1 },
      selected: null,
      status: "complete",
      entries: [
        {
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          eligibility: "candidate",
          thinking: [{ level: "off", selectable: true }],
        },
      ],
      withheld: 0,
      remembered: null,
    }),
  );
  const savedContext = () =>
    ok({
      kind: "conversation-context",
      context: {
        id: h.ctx.sessionManager.getSessionId(),
        cwd: h.ctx.cwd,
        revision: 0,
        model: saved,
      },
    });
  injected.client.workbenchRead.mockResolvedValueOnce(savedContext());
  await h.call("cadence_plan", plan());
  const restore = injected.client.workbenchCommand.mock.calls.find(
    ([c]: any[]) => c.kind === "restore-model",
  );
  expect(restore?.[0].choice).toEqual({
    provider: "fixture",
    model: "fixed",
    api: "openai-completions",
    thinking: "off",
  });
  expect(h.notices.join("\n")).not.toContain("no longer available");
  // Without a current Pi model the existing error stays.
  injected.client.workbenchRead.mockResolvedValueOnce(savedContext());
  h.ctx.model = null;
  await expect(h.call("cadence_plan", plan())).rejects.toThrow(
    "Choose a Pi model before entering Cadence.",
  );
  await h.emit("session_shutdown");
});
it("on-demand owner startup treats a killed launch as failure and tells the user once how to stop it", async () => {
  injected.attach = async (connection) => {
    connection.client = injected.client;
    connection.session = { epoch: injected.epoch };
  };
  const h = host();
  await h.start();
  h.pi.exec.mockResolvedValueOnce({
    code: 0,
    killed: true,
    stdout: "",
    stderr: "",
  });
  await expect(h.call("cadence_status")).resolves.toBeDefined();
  // No run yet: status needs no owner. Research does.
  await expect(
    h.call("cadence_research", { goal: "g", questions: ["q"] }),
  ).rejects.toThrow("startup deadline");
  expect(h.pi.exec.mock.calls[0][0]).toBe(
    process.versions.bun ? "node" : process.execPath,
  );
  expect(h.pi.exec.mock.calls[0][1]).toContain("project");
  h.pi.exec.mockResolvedValue({
    code: 0,
    killed: false,
    stdout: `${JSON.stringify({ status: "alive", workspace: "/w" })}\n`,
    stderr: "",
  });
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  const told = h.notices.filter((n) => n.includes("background project owner"));
  expect(told).toEqual([
    expect.stringContaining('cadence stop --workspace "/w"'),
  ]);
  await h.emit("session_shutdown");
});
it("a step transcript is bounded readable text", () => {
  expect(transcriptText(null)).toContain("No retained transcript");
  const text = transcriptText({
    id: randomUUID(),
    epoch: randomUUID(),
    status: "completed",
    items: [
      {
        id: "t",
        role: "tool",
        text: "x".repeat(10_000),
        name: "read",
        args: "{}",
        error: true,
      },
    ],
    notice: "",
    omitted: { thinking: false, media: false, other: false },
  });
  expect(text).toContain("tool read (error)");
  expect(text.length).toBeLessThan(5000);
});

it("concurrent native mutations refuse before sending and release the guard after refusal", async () => {
  const h = host();
  await h.start();
  let ready!: () => void;
  const contacted = new Promise<void>((r) => {
    ready = r;
  });
  let release!: () => void;
  injected.client.models.mockImplementationOnce(async () => {
    ready();
    await new Promise<void>((r) => {
      release = r;
    });
    throw new Error("fixture unavailable");
  });
  const first = h.call("cadence_research", { goal: "first", questions: ["q"] });
  const observed = expect(first).rejects.toThrow("fixture unavailable");
  await contacted;
  for (const [tool, args] of [
    ["cadence_research", { goal: "second", questions: ["q"] }],
    ["cadence_plan", plan()],
    ["cadence_start", {}],
  ] as const)
    await expect(h.call(tool, args)).rejects.toThrow("already in progress");
  expect(h.effects).toEqual([]);
  await expect(h.call("cadence_status")).resolves.toBeDefined();
  release();
  await observed;
  await h.call("cadence_research", { goal: "after refusal", questions: ["q"] });
  expect(h.effects).toEqual(["research"]);
  await h.emit("session_shutdown");
});

it("status selects an exact older run and step without replacing current identity", async () => {
  const h = host();
  await h.start();
  const runs = new Map<string, any>();
  injected.client.workbenchCommand.mockImplementation(async (c: any) => {
    const run = {
      ...h.run,
      id: c.commandId,
      status: "timeout",
      steps: [
        {
          id: `research-${c.commandId}`,
          childRunId: randomUUID(),
          kind: "research",
          status: "timeout",
          text: "timeout",
          exitCode: null,
          truncated: false,
        },
      ],
    };
    runs.set(run.id, run);
    return ok({
      kind: "workflow",
      commandId: c.commandId,
      response: { type: "run", run },
    });
  });
  injected.client.workbenchRead.mockImplementation(async (r: any) => {
    const run = runs.get(r.id);
    if (!run) return refusal("unavailable", "none");
    if (r.kind === "workflow-transcript")
      return ok({ kind: r.kind, runId: r.id, stepId: r.stepId, turn: null });
    if (r.kind === "workflow-detail")
      return ok({
        kind: "file",
        path: `workflow/${r.id}/${r.stepId}`,
        text: "retained timeout",
        limited: false,
      });
    return ok({
      kind: "workflow",
      commandId: null,
      response: { type: "run", run },
    });
  });
  const a = await h.call("cadence_research", {
    goal: "first",
    questions: ["q"],
  });
  await h.call("cadence_research", { goal: "second", questions: ["q"] });
  const [first, second] = [...runs.values()];
  expect(a.details).toEqual({
    runId: first.id,
    steps: [
      { stepId: first.steps[0].id, childRunId: first.steps[0].childRunId },
    ],
  });
  await expect(
    h.call("cadence_status", { stepId: first.steps[0].id, transcript: true }),
  ).rejects.toThrow(`selected run ${second.id}`);
  for (const transcript of [true, false]) {
    await h.call("cadence_status", {
      runId: first.id,
      stepId: first.steps[0].id,
      transcript,
    });
    expect(injected.client.workbenchRead).toHaveBeenLastCalledWith({
      kind: transcript ? "workflow-transcript" : "workflow-detail",
      id: first.id,
      stepId: first.steps[0].id,
    });
    expect(h.last().runId).toBe(second.id);
  }
  await h.emit("session_shutdown");
});

it("navigation retires only the old mutation claim: fresh Cancel and planning remain usable", async () => {
  const h = host();
  await h.start();
  (h.run as any).status = "running";
  const original = injected.client.workbenchCommand.getMockImplementation()!;
  let accepted!: () => void, releaseResearch!: () => void;
  let proposed!: () => void, releasePlan!: () => void;
  const received = new Promise<void>((r) => {
    accepted = r;
  });
  const planning = new Promise<void>((r) => {
    proposed = r;
  });
  injected.client.workbenchCommand.mockImplementation(async (c: any) => {
    if (c.request.action === "cancel") (h.run as any).status = "canceled";
    const response = await original(c);
    if (c.request.action === "research") {
      accepted();
      await new Promise<void>((r) => {
        releaseResearch = r;
      });
    } else if (c.request.action === "propose") {
      proposed();
      await new Promise<void>((r) => {
        releasePlan = r;
      });
    }
    return response;
  });
  const research = h.call("cadence_research", {
    goal: "pending reply",
    questions: ["q"],
  });
  const stale = expect(research).rejects.toThrow("stale");
  await received;
  const runId = h.last().runId;
  await h.emit("session_before_tree");
  await h.emit("session_tree");
  typedChoice(h, "Request cancellation");
  await h.call("cadence_cancel");
  expect(injected.client.workbenchCommand.mock.calls.at(-1)[0].request).toEqual(
    { action: "cancel", runId },
  );
  const next = h.call("cadence_plan", plan());
  await planning;
  releaseResearch();
  await stale;
  // Old finally must not release the new generation's claim.
  await expect(h.call("cadence_plan", plan())).rejects.toThrow(
    "already in progress",
  );
  releasePlan();
  await next;
  expect(h.effects).toEqual(["research", "cancel", "propose"]);
  await h.emit("session_shutdown");
});

it("a mutation resumed after navigation cannot dispatch into the new generation", async () => {
  const h = host();
  await h.start();
  const models = injected.client.models.getMockImplementation()!;
  let release!: () => void,
    reached!: () => void,
    calls = 0;
  const waiting = new Promise<void>((r) => {
    reached = r;
  });
  injected.client.models.mockImplementation(async () => {
    const value = await models();
    if (++calls === 2) {
      reached();
      await new Promise<void>((r) => {
        release = r;
      });
    }
    return value;
  });
  const old = h.call("cadence_research", {
    goal: "not sent",
    questions: ["q"],
  });
  const stale = expect(old).rejects.toThrow("stale");
  await waiting;
  await h.emit("session_before_tree");
  await h.emit("session_tree");
  await h.call("cadence_plan", plan());
  release();
  await stale;
  expect(h.effects).toEqual(["propose"]);
  expect(h.last().runId).toBeNull();
  await h.emit("session_shutdown");
});

it("native sessions own their model scope; tree navigation keeps it but a fork cannot approve its parent's proposal", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  const scope = injected.client.models.mock.calls.at(-1)[1];
  expect(scope.cwd).toBe(h.root);
  expect(scope.id).toBe(h.ctx.sessionManager.getSessionId());
  await h.emit("session_before_tree");
  await h.emit("session_tree");
  await h.call("cadence_plan", plan());
  expect(injected.client.models.mock.calls.at(-1)[1]).toEqual(scope);
  await h.emit("session_before_switch");
  const fork = randomUUID();
  h.ctx.sessionManager.getSessionId = () => fork;
  await h.emit("session_start", { reason: "fork" });
  const before = h.effects.length;
  await expect(h.call("cadence_start")).rejects.toThrow("No current plan");
  expect(h.effects).toHaveLength(before);
  await h.call("cadence_plan", plan());
  const next = injected.client.models.mock.calls.at(-1)[1];
  expect(next.cwd).toBe(scope.cwd);
  expect(next.id).not.toBe(scope.id);
  await h.emit("session_shutdown");
});

const omittedPlan = () => {
  const { investigations: _omit, ...agreement } = plan();
  return agreement;
};
const batch = { questions: designQuestionsFixture };
const submit =
  "Prepare result and execution scope (use recommendations for unanswered questions)";
async function submitDesignCommand(
  h: ReturnType<typeof host>,
  beforeDelivery?: () => void,
) {
  // The command reattaches to the fixture owner, then Pi delivers its summary
  // as extension input within the original sendUserMessage dispatch.
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
    status: "unavailable",
    epoch: injected.epoch,
  });
  let delivered: Promise<void> | undefined;
  h.pi.sendUserMessage = (text: string) => {
    h.user.push(text);
    delivered = Promise.resolve().then(() => {
      beforeDelivery?.();
      return h.send(text, "extension");
    });
  };
  h.ctx.ui.select.mockResolvedValueOnce(submit);
  h.enter("/cadence design");
  await h.commands.get("cadence").handler("design", h.ctx);
  expect(delivered).toBeDefined();
  await delivered;
}
function research(h: ReturnType<typeof host>, ...answers: (string | null)[]) {
  h.run.steps = answers.map((answer, i) => ({
    kind: "research",
    id: `research-${i + 1}-${randomUUID()}`,
    childRunId: randomUUID(),
    status: answer ? "completed" : "failed",
    text: "preview is not evidence",
    exitCode: answer ? 0 : 1,
    truncated: false,
    ...(answer ? { investigation: answer } : {}),
  }));
  return h.call("cadence_research", {
    goal: "goal",
    questions: answers.map((_, i) => `q${i}`),
  });
}

it("publishes the whole native agreement with this send's recorded answers, without approval or copied IDs", async () => {
  const h = host();
  await h.start();
  await h.send("investigate the goal");
  const first = randomUUID(),
    second = randomUUID();
  await research(h, first, null);
  await h.emit("turn_end");
  await research(h, first, second);
  const out = await h.call("cadence_plan", omittedPlan());
  const expected = { ...plan(), investigations: [first, second] };
  expect(
    injected.client.workbenchCommand.mock.calls.at(-1)[0].request.plan,
  ).toEqual(expected);
  expect(h.proposal.plan).toEqual(expected);
  expect(out.details.plan).toContain(`${first}\n${second}`);
  expect(out.details.redacted).toBe(false);
  expect(
    (await h.call("cadence_status", { proposal: true })).content[0].text,
  ).toContain(out.details.plan);
  expect(h.effects).toEqual(["research", "research", "propose"]);
  // Explicit low-level input still goes to the owner's exact validator as-is.
  const other = first.slice(0, -1) + (first.endsWith("a") ? "b" : "a");
  h.refuse.set("propose", refusal("invalid", "none"));
  await expect(
    h.call("cadence_plan", { ...plan(), investigations: [other] }),
  ).rejects.toThrow("invalid");
  expect(
    injected.client.workbenchCommand.mock.calls.at(-1)[0].request.plan
      .investigations,
  ).toEqual([other]);
  expect(
    (await h.call("cadence_status", { proposal: true })).content[0].text,
  ).toContain(out.details.plan);
  await h.call("cadence_plan", plan());
  expect(h.proposal.plan.investigations).toEqual([]);
  await h.emit("agent_settled");
  await h.send("another goal");
  await research(h, null);
  await h.call("cadence_plan", omittedPlan());
  expect(h.proposal.plan.investigations).toEqual([]);
  await h.emit("session_shutdown");
});

function choicesPlan(h: ReturnType<typeof host>) {
  const current = restoreCadenceMode(
    h.ctx.sessionManager.getBranch(),
    h.ctx.cwd,
  );
  return {
    ...omittedPlan(),
    ...(current.design?.submitted
      ? {
          outcomes: [
            {
              result: "Apply the selected surface and motion",
              conditions: ["Local checkout only"],
              forQuestions: current.design.answers.map((a) => a.question),
            },
          ],
        }
      : {}),
  };
}
it("native selections request a plan and only cadence_plan can publish the agreement", async () => {
  const h = fileHost();
  await h.start();
  await h.send("choose theme");
  h.ctx.ui.select.mockResolvedValueOnce(submit);
  await expect(
    h.call("cadence_design", {
      agreement: omittedPlan(),
      questions: designQuestionsFixture.map((q) => ({
        ...q,
        options: q.options.map((o) => ({
          ...o,
          outcome: { result: `Apply ${o.label}`, conditions: [q.acceptance] },
        })),
      })),
    }),
  ).rejects.toThrow(/Invalid coordinator input: agreement:.*cadence_plan/);
  const selection = await h.call("cadence_design", batch);
  expect(selection.content[0].text).toContain("Publish the final plan");
  expect(injected.client.workbenchCommand).not.toHaveBeenCalled();
  const shown = await h.call("cadence_plan", {
    ...choicesPlan(h),
    policy: { installs: true },
  });
  expect(shown.content[0].text).toContain("Plan identity:");
  expect(shown.details.summary).toMatch(/install.*allowed/i);
  expect(h.proposal.plan.outcomes?.[0].choices).toEqual([
    "Where should glass appear? — Frames",
    "Which motion? — Quiet",
  ]);
  expect(
    injected.client.workbenchCommand.mock.calls.map(
      ([c]: [{ request: { action: string } }]) => c.request.action,
    ),
  ).toEqual(["propose"]);
  await h.emit("session_shutdown");
});

it("a native design keeps the recorded answers from multiple full research batches until plan validation", async () => {
  const h = fileHost();
  await h.start();
  await h.send("research for the design");
  const ids = Array.from({ length: 33 }, () => randomUUID());
  await research(h, ...ids.slice(0, 17));
  await research(h, ...ids.slice(17));
  await h.call("cadence_design", batch);
  const card = h.last().design.id;
  await h.reopen("quit", "startup", () => h.use(h.open()));
  await h.send("use your recommendations");
  expect(h.last().design).toMatchObject({
    id: card,
    submitted: true,
    investigations: ids,
  });
  await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
    "investigations: has 33 entries",
  );
  expect(h.last().design.investigations).toEqual(ids);
  await h.emit("session_shutdown");
});

it.each(["command", "recommendations", "tool"])(
  "carries research through %s design submission; a refused publication does not consume it",
  async (path) => {
    const h = host();
    await h.start();
    await h.send("research for the design");
    const original = randomUUID(),
      additional = randomUUID();
    await research(h, original);
    if (path === "tool") h.ctx.ui.select.mockResolvedValueOnce(submit);
    await h.call("cadence_design", batch);
    const saved = h.last().design;
    expect(saved.investigations).toEqual([original]);
    if (path !== "tool") {
      await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
        "Design choices are open",
      );
      await h.emit("agent_settled");
      if (path === "command") {
        await submitDesignCommand(h);
        expect(h.user).toHaveLength(1);
      } else await h.send("use your recommendations");
    }
    expect(h.last().design.submitted).toBe(true);
    await h.call("cadence_status", { design: true });
    if (path === "command") await research(h, additional);
    h.refuse.set("propose", refusal("invalid", "none"));
    await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
      "invalid",
    );
    expect(h.last().design.investigations).toEqual([original]);
    const expected = path === "command" ? [original, additional] : [original];
    const out = await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(expected);
    expect(out.details.plan).toContain(expected.join("\n"));
    expect(h.last().design).toMatchObject({ id: saved.id, submitted: true });
    expect(h.last().design.investigations).toBeUndefined();
    expect(h.effects).not.toContain("prepare");
    expect(h.effects.filter((v) => v === "research")).toHaveLength(
      expected.length,
    );
    await h.emit("agent_settled");
    await h.send("use your recommendations");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it("an old submitted design, its exact summary and an extension input are not confirmations", async () => {
  const h = host();
  await h.start();
  await h.send("goal");
  await research(h, randomUUID());
  h.ctx.ui.select.mockResolvedValueOnce(submit);
  await h.call("cadence_design", batch);
  const summary = (await h.call("cadence_status", { design: true })).content[0]
    .text;
  for (const source of ["interactive", "extension"]) {
    await h.send(summary, source);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
  }
  const old = h.last().design.id;
  await h.call("cadence_design", batch);
  expect(h.last().design.id).not.toBe(old);
  await h.send("use your recommendations");
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  await h.emit("session_shutdown");
});

it.each(["tree", "fork"])(
  "a %s can see the ancestor's draft but cannot submit its research handoff",
  async (path) => {
    const h = host();
    await h.start();
    await h.send("ancestor");
    await research(h, randomUUID());
    await h.call("cadence_design", batch);
    const id = h.last().design.id;
    if (path === "tree") {
      await h.emit("session_before_tree");
      await h.emit("session_tree");
    } else {
      await h.emit("session_before_fork");
      const fork = randomUUID();
      h.ctx.sessionManager.getSessionId = () => fork;
      await h.emit("session_start", { reason: "fork" });
    }
    await h.send("use your recommendations");
    expect(h.last().design).toMatchObject({ id, submitted: true });
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it.each([
  "same leaf",
  "different session",
  "different leaf",
  "tree then reload",
])("reload restores only a current design checkpoint: %s", async (scenario) => {
  const h = host();
  await h.start();
  await h.send("design a change");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  if (scenario === "tree then reload") {
    await h.reopen("reload", "reload");
    await h.emit("session_before_tree");
    await h.emit("session_tree");
  }
  await h.reopen("reload", "reload", () => {
    if (scenario === "different session") {
      const other = randomUUID();
      h.ctx.sessionManager.getSessionId = () => other;
    } else if (scenario === "different leaf") {
      h.entries.push({
        type: "branch_summary",
        id: "deadbeef",
        parentId: h.ctx.sessionManager.getLeafId(),
      });
    }
  });
  expect(h.effects).toEqual(["research"]);
  await h.send("use your recommendations");
  h.refuse.set("propose", refusal("invalid", "none"));
  await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
    "invalid",
  );
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual(
    scenario === "same leaf" ? [id] : [],
  );
  expect(h.effects).toEqual(["research", "propose", "propose"]);
  await h.emit("session_shutdown");
});

it.each(["startup", "resume", "reload"] as const)(
  "%s at the saved leaf retains the unconsumed design, not its submission or approval",
  async (reason) => {
    const h = fileHost();
    await h.start();
    await h.send("design a change");
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    const draft = h.last().design;
    // The tool result advances Pi past the entry that saved the card.
    h.manager.appendMessage({
      role: "toolResult",
      toolName: "cadence_design",
      toolCallId: "call",
      content: [{ type: "text", text: "Draft saved" }],
      isError: false,
      timestamp: Date.now(),
    });
    await h.emit("agent_settled");
    const messages = [...h.messages];
    if (reason === "resume") {
      await h.emit("session_before_switch", { reason });
      // /resume can open the same file before the outgoing runtime shuts down.
      const opened = h.open();
      await h.reopen(reason, reason, () => h.use(opened));
    } else if (reason === "reload") {
      await h.reopen(reason, reason); // Pi retains its in-memory view on reload.
    } else {
      // A rename after settlement advances the leaf before normal terminal quit.
      h.manager.appendSessionInfo("design");
      await h.reopen("quit", reason, () => h.use(h.open()));
    }
    expect(h.effects).toEqual(["research"]);
    expect(h.messages).toEqual(messages);
    expect(h.user).toEqual([]);
    await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
      "Design choices are open",
    );
    await h.send("use your recommendations");
    expect(h.last().design).toMatchObject({ id: draft.id, submitted: true });
    h.refuse.set("propose", refusal("invalid", "none"));
    await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
      "invalid",
    );
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan).toEqual({
      ...plan(),
      investigations: [id],
      outcomes: [
        {
          result: "Apply the selected surface and motion",
          conditions: ["Local checkout only"],
          choices: [
            "Where should glass appear? — Frames",
            "Which motion? — Quiet",
          ],
        },
      ],
    });
    expect(h.effects).toEqual(["research", "propose", "propose"]);
    await h.reopen("quit", "startup", () => h.use(h.open()));
    await h.send("use your recommendations");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it.each(["original file", "in memory", "submit on sibling"])(
  "returning through /tree to the exact design reply restores its one-use handoff (%s)",
  async (scenario) => {
    const h = fileHost();
    if (scenario === "in memory") h.use(SessionManager.inMemory(h.root));
    await h.start();
    await h.send("design A");
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    const draft = h.last().design;
    const atDraft = h.manager.getLeafId()!;
    const reply = h.reply();
    await h.emit("agent_settled");
    // Leave from a renamed session, then select the reply itself, not its name.
    h.manager.appendLabelChange(reply, "design");
    h.manager.appendSessionInfo("Review A");
    await h.navigate(atDraft);
    if (scenario === "in memory") await h.reopen("reload", "reload");
    const confirm = async (expected: string[]) => {
      await h.send("use your recommendations");
      expect(h.last().design).toMatchObject({
        id: draft.id,
        revision: draft.revision + 1,
      });
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual(expected);
      await h.emit("agent_settled");
    };
    if (scenario === "submit on sibling" || scenario === "in memory")
      await confirm([]);
    await h.navigate(reply);
    await confirm([id]);
    await h.navigate(reply);
    await confirm([]);
    await h.emit("session_shutdown");
  },
);

it.each([
  "discussion",
  "queued discussion",
  "thinking level",
  "after-turn annotation",
  "reopened discussion",
])(
  "returning to the original design reply after %s retains its answers once",
  async (after) => {
    const h = fileHost();
    await h.start();
    await h.send("design A");
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    const reply = h.reply();
    if (after === "after-turn annotation") {
      await h.emit("turn_end", {
        messageEntryId: reply,
        toolResultEntryIds: [],
      });
      h.manager.appendCustomEntry("fixture-annotation", {});
    }
    if (after !== "queued discussion") await h.emit("agent_settled");
    if (after === "thinking level") h.manager.appendThinkingLevelChange("high");
    else if (after !== "after-turn annotation") {
      const clarification = "Explain the recommendation";
      if (after === "queued discussion") {
        await h.followUp(clarification);
        await h.deliverFollowUp();
      } else await h.send(clarification);
      h.reply("The recommended option meets the acceptance criteria.");
      await h.emit("agent_settled");
    }
    if (after === "reopened discussion")
      await h.reopen("quit", "startup", () => h.use(h.open()));
    await h.navigate(reply);
    await h.send("use your recommendations");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.navigate(reply);
    await h.send("use your recommendations");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it.each(["original", "replaced", "reload"])(
  "a live persistent manager without file birth time keeps only the original design reply (%s)",
  async (scenario) => {
    const identify = identity.sessionFileSource;
    vi.spyOn(identity, "sessionFileSource").mockImplementation((path, st) =>
      identify(path, { ...st, birthtimeNs: 0n }),
    );
    const h = fileHost();
    await h.start();
    await h.send("design A");
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    const fork = h.manager.getLeafId()!;
    const reply = h.reply();
    await h.emit("agent_settled");
    h.manager.appendLabelChange(reply, "A");
    await h.navigate(fork);
    h.reply(); // A distinct assistant reply descending from the same draft.
    const sibling = h.manager.appendLabelChange(reply, "also marked from here");
    await h.navigate(sibling);
    const publish = async (expected: string[]) => {
      await h.send("use your recommendations");
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual(expected);
      await h.emit("agent_settled");
    };
    await publish([]); // The label's target is not its position.
    if (scenario === "reload") await h.reopen("reload", "reload");
    if (scenario === "replaced") {
      const original = join(h.root, "retained");
      renameSync(h.file, original);
      copyFileSync(original, h.file);
      await h.navigate(reply);
      await publish([]);
      renameSync(original, h.file);
    }
    await h.navigate(reply);
    await publish([id]);
    await h.navigate(reply);
    await publish([]);
    await h.emit("session_shutdown");
  },
);

it("two branches of an in-memory session keep independent one-use design positions", async () => {
  const h = fileHost();
  h.use(SessionManager.inMemory(h.root));
  await h.start();
  const fork = h.manager.getLeafId()!;
  const design = async (goal: string) => {
    await h.send(goal);
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    const draft = h.last().design.id;
    const reply = h.reply();
    await h.emit("agent_settled");
    return { id, draft, reply };
  };
  const a = await design("A");
  await h.navigate(fork);
  const b = await design("B");
  for (const [branch, expected] of [
    [a, [a.id]],
    [b, [b.id]],
    [a, []],
    [b, []],
  ] as const) {
    await h.navigate(branch.reply);
    await h.send("use your recommendations");
    expect(h.last().design.id).toBe(branch.draft);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(expected);
    await h.emit("agent_settled");
  }
  await h.emit("session_shutdown");
});

it("a session renamed after quit still submits the bookmarked design", async () => {
  const h = fileHost();
  await h.start();
  await h.send("design A");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  const draft = h.last().design;
  await h.emit("agent_settled");
  const saved = h.manager.getLeafId();
  await h.reopen("quit", "startup", () => {
    const web = h.open();
    expect(web.getLeafId()).toBe(saved);
    web.appendSessionInfo("Review");
    const renamed = web.appendSessionInfo("Final name");
    h.use(h.open());
    expect(h.manager.getLeafId()).toBe(renamed);
  });
  await h.send("use your recommendations");
  expect(h.last().design.id).toBe(draft.id);
  h.refuse.set("propose", refusal("invalid", "none"));
  await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
    "invalid",
  );
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([id]);
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  await h.emit("session_shutdown");
});

it("witnesses Pi's first exclusive create, not a later copy or an unrelated open", async () => {
  const h = fileHost(true);
  const message = {
    role: "user" as const,
    content: "first",
    timestamp: Date.now(),
  };
  const opened = fs.openSync;
  const accept = vi.fn();
  const stop = identity.witnessFirstAppend(h.manager, message, accept);
  try {
    fs.closeSync(fs.openSync(h.file, "wx")); // Not this manager's append.
    await Promise.resolve();
    expect(accept).not.toHaveBeenCalled();
    unlinkSync(h.file);
    const id = h.manager.appendMessage(message);
    h.replaceFile(); // Before any context, subsequent read, or microtask.
    await Promise.resolve();
    const original = join(h.file, "..", "original.jsonl");
    const st = statSync(original, { bigint: true });
    const location = fs.realpathSync(h.file);
    const key =
      identity.sessionFileSource(location, st) ??
      identity.liveFileKey(location, st);
    expect(accept).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key }),
      id,
    );
    expect(fs.openSync).toBe(opened);
    accept.mock.calls[0][0].release?.();
  } finally {
    stop?.();
  }
});

it("an unflushed delivery or a rolled-back Pi append cannot issue a witness or keep its hook", async () => {
  const a = fileHost(true),
    b = fileHost(true);
  const before = fs.openSync;
  const missing = {
    role: "user" as const,
    content: "not delivered",
    timestamp: 1,
  };
  const failing = {
    ...missing,
    toJSON() {
      throw Error("fixture write failed");
    },
  };
  const accept = vi.fn();
  const stopA = identity.witnessFirstAppend(a.manager, missing, accept);
  const stopB = identity.witnessFirstAppend(b.manager, failing, accept);
  try {
    stopA?.();
    expect(fs.openSync).not.toBe(before); // B still awaits its append.
    a.manager.appendMessage(missing);
    const previous = b.manager.getLeafId();
    expect(() => b.manager.appendMessage(failing)).toThrow(
      "fixture write failed",
    );
    expect(b.manager.getLeafId()).toBe(previous);
    await Promise.resolve();
    expect(accept).not.toHaveBeenCalled();
    expect(fs.openSync).toBe(before);
  } finally {
    stopA?.();
    stopB?.();
  }
});

it("a generation-less writer acquires a separate read pin only on the still-open instance", () => {
  const h = fileHost(true);
  const writer = fs.openSync(h.file, "wx");
  const identify = () => undefined;
  try {
    const opened = vi.spyOn(fs, "openSync");
    const proof = identity.writerFileProof(h.file, writer, identify)!;
    const pin = opened.mock.results.at(-1)!.value;
    expect(pin).not.toBe(writer);
    h.replaceFile();
    expect(identity.writerFileProof(h.file, writer, identify)).toBeUndefined();
    const rejected = opened.mock.results.at(-1)!.value;
    expect(() => fs.fstatSync(rejected)).toThrow();
    expect(fs.fstatSync(pin).ino).toEqual(fs.fstatSync(writer).ino);
    proof.release!();
    expect(() => fs.fstatSync(pin)).toThrow();
  } finally {
    fs.closeSync(writer);
  }
});

it.each(["agent_settled", "session_shutdown"])(
  "an undelivered first append drops the native hook on %s",
  async (end) => {
    const h = fileHost(true);
    await h.start();
    const original = fs.openSync;
    const message = await h.startUser("not persisted");
    await h.emit("message_end", { message });
    expect(fs.openSync).not.toBe(original);
    await h.emit(end, { reason: "reload" });
    expect(fs.openSync).toBe(original);
    if (end !== "session_shutdown") await h.emit("session_shutdown");
  },
);

it("binds a new persistent session when Pi materializes its first delivered message", async () => {
  const h = fileHost(true);
  await h.start();
  const user = await h.deliverUser("first send");
  await h.emit("context", { messages: [user] });
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  await h.reopen("quit", "startup", () => h.use(h.open()));
  await h.send("use your recommendations");
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([id]);
  await h.emit("session_shutdown");
});

it("a prior message_end extension can replace the user message before Pi's first append", async () => {
  const replace = vi.fn(({ message }) => ({ message: { ...message } }));
  const h = fileHost(true, replace);
  await h.start();
  for (const goal of ["first", "next"]) {
    await h.send(goal);
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.emit("agent_settled");
  }
  expect(replace).toHaveBeenCalledTimes(2);
  await h.emit("session_shutdown");
});

it("an extension-replaced submission can consume the design only if Pi delivers the submission", async () => {
  let redirect = false;
  const h = fileHost(false, ({ message }) => ({
    message: {
      ...message,
      content: redirect ? "different goal" : message.content,
    },
  }));
  await h.start();
  await h.send("design A");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  for (const expected of [[], [id]]) {
    redirect = expected.length === 0;
    await h.send("use your recommendations");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(expected);
    await h.emit("agent_settled");
  }
  await h.emit("session_shutdown");
});

it.each([false, true])(
  "an idle custom trigger binds only on the file that received it (append on copy: %s)",
  async (onCopy) => {
    const h = fileHost();
    await h.start();
    await h.emit("agent_start");
    const message = {
      role: "custom",
      customType: "fixture-goal",
      content: "A".repeat(9000),
      display: false,
      timestamp: Date.now(),
    };
    await h.emit("message_start", { message });
    await h.emit("message_end", { message });
    const restore = onCopy ? h.replaceFile() : undefined;
    h.manager.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
    );
    restore?.();
    await h.emit("context", { messages: [message] });
    await h.deliverReply();
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(onCopy ? [] : [id]);
    await h.emit("session_shutdown");
  },
);

it.each(["copy at message_end", "copy only during append"])(
  "a confirmation written away from its original file cannot consume the design (%s)",
  async (when) => {
    const h = fileHost();
    await h.start();
    await h.send("design A");
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    await h.emit("agent_settled");
    const prompt = "use your recommendations";
    const deliverOnCopy = async (text: string) => {
      const user = await h.startUser(text);
      let restore!: () => void;
      const replace = () => {
        restore = h.replaceFile();
      };
      if (when === "copy at message_end") replace();
      await h.finishUser(
        user,
        when === "copy only during append" ? replace : undefined,
      );
      const entry = h.manager.getLeafId()!;
      expect(h.open().getEntry(entry)).toMatchObject({ message: user });
      if (when === "copy only during append") restore();
      await h.emit("context", { messages: [user] });
      if (when === "copy at message_end") restore();
      expect(h.open().getEntry(entry)).toBeUndefined();
    };
    await deliverOnCopy(prompt);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("agent_settled");
    await h.send(prompt);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("agent_settled");
    await deliverOnCopy("a new goal");
    await research(h, randomUUID());
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.call("cadence_design", batch);
    expect(h.last().design.investigations).toBeUndefined();
    await h.emit("session_shutdown");
  },
);

it.each(["copy before context", "missing at context"])(
  "a new session never adopts a copy at its first read or strands the next Send (%s)",
  async (scenario) => {
    const h = fileHost(true);
    await h.start();
    const first = await h.deliverUser("first goal");
    const retained = join(h.root, "retained");
    renameSync(h.file, retained);
    if (scenario === "copy before context") copyFileSync(retained, h.file);
    await h.emit("context", { messages: [first] });
    if (scenario === "copy before context") {
      await h.emit("message_start", { message: { role: "assistant" } });
      await research(h, randomUUID());
      await h.call("cadence_plan", choicesPlan(h));
      expect.soft(h.proposal.plan.investigations).toEqual([]);
      h.ctx.ui.select.mockResolvedValueOnce(submit);
      await h.call("cadence_design", batch);
      expect.soft(h.last().design.investigations).toBeUndefined();
    }
    renameSync(retained, h.file);
    if (scenario === "copy before context") {
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual([]);
    } else {
      const answer = randomUUID();
      await research(h, answer);
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual([answer]);
      expect(h.effects).toEqual(["research", "propose"]);
    }
    await h.emit("agent_settled");

    const second = await h.deliverUser("another goal");
    await h.emit("context", { messages: [second] });
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.emit("session_shutdown");
  },
);

it("an existing file can verify the appended design submission after a context read gap", async () => {
  const h = fileHost();
  await h.start();
  await h.send("design A");
  const design = randomUUID();
  await research(h, design);
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  const confirmation = await h.deliverUser("use your recommendations");
  const restore = h.replaceFile();
  await h.emit("context", { messages: [confirmation] });
  restore();
  const current = randomUUID();
  await research(h, current);
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([design, current]);
  await h.emit("session_shutdown");
});

it.each(["context", "assistant start", "custom tool start", "reload on copy"])(
  "a new session keeps its first file across a temporary replacement (%s)",
  async (boundary) => {
    const h = fileHost(true);
    await h.start();
    if (boundary === "custom tool start") {
      // No user message: only the first assistant append creates this file.
      await h.emit("agent_start");
      await h.emit("context", { messages: [] });
      await h.emit("message_start", { message: { role: "assistant" } });
      await h.deliverReply();
      await h.emit("tool_execution_start", { toolName: "cadence_research" });
    } else {
      const user = await h.deliverUser("first send");
      if (boundary === "context") await h.emit("context", { messages: [user] });
      else await h.emit("message_start", { message: { role: "assistant" } });
    }
    const restore = h.replaceFile();
    if (boundary === "reload on copy") {
      await h.reopen("reload", "reload");
      await h.deliverUser("send on the copy");
    }
    if (boundary === "context")
      await h.emit("message_start", { message: { role: "assistant" } });
    if (boundary !== "custom tool start")
      await h.emit("tool_execution_start", { toolName: "cadence_research" });
    await research(h, randomUUID());
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    h.ctx.ui.select.mockResolvedValueOnce(submit);
    await h.call("cadence_design", batch);
    expect(h.last().design.investigations).toBeUndefined();
    await h.emit("agent_settled");

    restore(); // Same manager, new delivery on its original file.
    const user = await h.deliverUser("another goal");
    await h.emit("context", { messages: [user] });
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.emit("session_shutdown");
  },
);

it("a file occupying a fresh session's path at delivery cannot claim that Send", async () => {
  const h = fileHost(true);
  await h.start();
  writeFileSync(h.file, "not Pi's first append");
  const user = await h.deliverUser("first send", () => unlinkSync(h.file));
  await h.emit("context", { messages: [user] });
  await research(h, randomUUID());
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  await h.emit("agent_settled");
  await h.deliverUser("new send");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([id]);
  await h.emit("session_shutdown");
});

it.each(["sibling", "unbound entry", "legacy checkpoint"])(
  "reopening a %s restores design choices without borrowing their investigations",
  async (scenario) => {
    const h = fileHost();
    await h.start();
    await h.send("design a change");
    await research(h, randomUUID());
    await h.call("cadence_design", batch);
    const draft = h.last().design;
    const atDraft = h.open();
    const saved = h.last();
    h.reply(); // The unbound entry precedes the reply, not just its display name.
    h.manager.appendSessionInfo("Review");
    await h.emit("agent_settled");
    await h.reopen("quit", "startup", () => {
      if (scenario === "legacy checkpoint")
        atDraft.appendCustomEntry(CADENCE_MODE_ENTRY, {
          ...saved,
          reload: {
            session: atDraft.getSessionId(),
            from: atDraft.getLeafId(),
          },
        });
      if (scenario === "sibling")
        atDraft.branchWithSummary(atDraft.getLeafId(), "sibling");
      h.use(atDraft);
    });
    await h.send("use your recommendations");
    expect(h.last().design).toMatchObject({ id: draft.id, submitted: true });
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    expect(h.effects).toEqual(["research", "propose"]);
    await h.emit("session_shutdown");
  },
);

it.each(["startup", "resume", "reload then resume"] as const)(
  "%s opens the browser continuation, not the stale terminal's design",
  async (path) => {
    const h = fileHost();
    await h.start();
    const beforeDesign = h.manager.getLeafId()!;
    await h.send("A");
    await research(h, randomUUID());
    await h.call("cadence_design", batch);
    await h.emit("agent_settled");
    const web = h.open();
    web.branch(beforeDesign);
    const b = web.appendMessage({
      role: "user",
      content: "B",
      timestamp: Date.now(),
    });
    const continued = readFileSync(h.file);
    expect(h.manager.getEntry(b)).toBeUndefined();
    if (path === "reload then resume") await h.reopen("reload", "reload");
    const reason = path === "startup" ? "startup" : "resume";
    if (reason === "resume") await h.emit("session_before_switch", { reason });
    const opened = reason === "resume" ? h.open() : undefined;
    await h.reopen(reason === "resume" ? "resume" : "quit", reason, () =>
      h.use(opened ?? h.open()),
    );
    expect(h.manager.getLeafId()).toBe(b);
    expect(readFileSync(h.file)).toEqual(continued);
    expect(
      (await h.call("cadence_status", { design: true })).content[0].text,
    ).toBe("No current design choices.");
    await h.send("use your recommendations");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it("an imported copy with the same header and leaf cannot take or replay the original file's handoff", async () => {
  const h = fileHost();
  await h.start();
  await h.send("design a change");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  const draft = h.last().design.id;
  await h.emit("agent_settled");
  const copy = join(h.root, "imported.jsonl");
  const backup = join(h.root, "retained.jsonl");
  await h.reopen("quit", "startup", () => {
    copyFileSync(h.file, copy);
    copyFileSync(copy, backup);
    const imported = h.open(copy);
    expect(imported.getSessionId()).toBe(h.manager.getSessionId());
    expect(imported.getLeafId()).toBe(h.manager.getLeafId());
    h.use(imported);
  });
  for (const file of [copy, h.file, backup]) {
    if (file !== copy) {
      await h.emit("session_before_switch", { reason: "resume" });
      const incoming = h.open(file);
      await h.reopen("resume", "resume", () => h.use(incoming));
    }
    await h.send("use your recommendations");
    expect(h.last().design).toMatchObject({ id: draft, submitted: true });
    if (file === h.file) {
      h.refuse.set("propose", refusal("invalid", "none"));
      await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
        "invalid",
      );
    }
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(file === h.file ? [id] : []);
  }
  await h.emit("session_shutdown");
});

it("an import recycling a deleted inode cannot take the native bookmark", async () => {
  const h = fileHost();
  const identify = identity.sessionFileSource;
  let birthtimeNs = 1000n;
  vi.spyOn(identity, "sessionFileSource").mockImplementation((path) =>
    identify(path, { dev: 1n, ino: 2n, birthtimeNs }),
  );
  await h.start();
  await h.send("design A");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  const draft = h.last().design;
  await h.emit("agent_settled");
  await h.reopen("quit", "startup", () => {
    const bytes = readFileSync(h.file);
    unlinkSync(h.file);
    writeFileSync(h.file, bytes);
    birthtimeNs++;
    const imported = h.open();
    expect(imported.getLeafId()).toBe(h.manager.getLeafId());
    h.use(imported);
  });
  await h.send("use your recommendations");
  expect(h.last().design.id).toBe(draft.id);
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  await h.emit("session_shutdown");
});

it.each([
  "recommendations",
  "command",
  "command before dispatch",
  "recommendation before delivery",
  "delivery only",
])(
  "a submission on a replacement file cannot spend the original's answers after the file returns (%s)",
  async (path) => {
    const h = fileHost();
    await h.start();
    await h.send("design A");
    const id = randomUUID();
    await research(h, id);
    await h.call("cadence_design", batch);
    h.reply();
    await h.emit("agent_settled");
    const retained = join(h.root, "original.jsonl");
    const replace = () => {
      renameSync(h.file, retained);
      copyFileSync(retained, h.file);
    };
    const restore = () => renameSync(retained, h.file);
    const prompt = "按你推荐的来";
    if (path !== "delivery only") replace();
    if (path.startsWith("command")) {
      await submitDesignCommand(
        h,
        path === "command before dispatch" ? restore : undefined,
      );
    } else {
      h.enter(prompt);
      await h.emit("input", { text: prompt, source: "interactive" });
      if (path === "recommendation before delivery") restore();
      await h.emit("before_agent_start", {
        messageType: "user",
        prompt,
        systemPrompt: "BASE",
      });
      if (path === "delivery only") replace();
      const message = {
        role: "user" as const,
        content: prompt,
        timestamp: Date.now(),
      };
      await h.emit("message_start", { message });
      await h.finishUser(message);
      await h.emit("context", { messages: [message] });
    }
    expect(h.last().design.submitted).toBe(true);
    if (
      path !== "command before dispatch" &&
      path !== "recommendation before delivery"
    )
      restore();
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("agent_settled");
    await h.send(prompt);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it.each([false, true])(
  "the replacement file gets neither current answers nor a design handoff (confirmed: %s)",
  async (confirmed) => {
    const h = fileHost();
    await h.start();
    await h.send("goal A");
    const original = randomUUID(),
      current = randomUUID();
    if (confirmed) {
      await research(h, original);
      await h.call("cadence_design", batch);
      await h.emit("agent_settled");
      await h.send("按你推荐的来");
    }
    await research(h, current);
    const restore = h.replaceFile();
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    restore();
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(
      confirmed ? [original, current] : [current],
    );
    await h.emit("session_shutdown");
  },
);

it.each(["delivery", "research", "both", "custom delivery"])(
  "a Send on a replacement during %s cannot bind those answers to the original plan or design",
  async (when) => {
    const h = fileHost();
    await h.start();
    let restore = when === "research" ? undefined : h.replaceFile();
    if (when === "custom delivery") await h.emit("agent_start");
    else await h.send("investigate");
    if (when === "delivery" || when === "custom delivery") {
      restore?.();
      restore = undefined;
    }
    if (when === "research") restore = h.replaceFile();
    await research(h, randomUUID());
    restore?.();
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.call("cadence_design", batch);
    expect(h.last().design.investigations).toBeUndefined();
    await h.emit("session_shutdown");
  },
);

it.each(["before dispatch", "after dispatch"])(
  "a pending research call can bind to the original only if admitted there (file replaced %s)",
  async (when) => {
    const h = fileHost();
    await h.start();
    await h.send("goal A");
    const id = randomUUID();
    const boundary =
      when === "before dispatch"
        ? injected.client.models
        : injected.client.workbenchCommand;
    const respond = boundary.getMockImplementation();
    let restore!: () => void;
    boundary.mockImplementationOnce(async (...args: unknown[]) => {
      const reply = await respond(...args);
      restore = h.replaceFile();
      return reply;
    });
    await research(h, id);
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    restore();
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(
      when === "after dispatch" ? [id] : [],
    );
    await h.emit("session_shutdown");
  },
);

it.each(["current answers", "design handoff"])(
  "rechecks the original file before sending a plan with %s to the owner",
  async (source) => {
    const h = fileHost();
    await h.start();
    await h.send("goal A");
    const id = randomUUID();
    await research(h, id);
    if (source === "design handoff") {
      await h.call("cadence_design", batch);
      await h.emit("agent_settled");
      await h.send("按你推荐的来");
    }
    let restore!: () => void;
    const models = injected.client.models.getMockImplementation();
    injected.client.models.mockImplementationOnce((...args: unknown[]) => {
      restore = h.replaceFile();
      return models(...args);
    });
    await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
      "stale",
    );
    expect(h.effects).toEqual(["research"]);
    restore();
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    await h.emit("session_shutdown");
  },
);

it("opening an import at the outgoing manager's path cannot take its design bookmark", async () => {
  const h = fileHost();
  await h.start();
  await h.send("design a change");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  const draft = h.last().design.id;
  await h.emit("agent_settled");
  const retained = join(h.root, "original.jsonl");
  renameSync(h.file, retained);
  copyFileSync(retained, h.file);
  expect(statSync(h.file).ino).not.toEqual(statSync(retained).ino);
  const imported = h.open(); // Pi opens the destination before shutting down the old runtime.
  expect(imported.getSessionId()).toBe(h.manager.getSessionId());
  expect(imported.getLeafId()).toBe(h.manager.getLeafId());
  await h.reopen("resume", "resume", () => h.use(imported));
  await h.send("use your recommendations");
  expect(h.last().design.id).toBe(draft);
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  renameSync(retained, h.file);
  await h.reopen("resume", "resume", () => h.use(h.open()));
  await h.send("use your recommendations");
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([id]);
  await h.emit("session_shutdown");
});

it.each(["switch", "fork", "tree"])(
  "canceling a proposed %s keeps the delivered send and its confirmed design",
  async (operation) => {
    for (const confirmed of [false, true]) {
      const h = host();
      await h.start();
      await h.send("A");
      const id = randomUUID();
      await research(h, id);
      if (confirmed) {
        await h.call("cadence_design", batch);
        await h.emit("agent_settled");
        await h.send("use your recommendations");
      }
      await h.emit(`session_before_${operation}`);
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual([id]);
      await h.emit("session_shutdown");
    }
  },
);

it.each([false, true])(
  "pending research returns after a switch attempt (committed: %s)",
  async (committed) => {
    const h = host();
    await h.start();
    await h.send("A");
    const command = injected.client.workbenchCommand.getMockImplementation();
    let release!: () => void;
    injected.client.workbenchCommand.mockImplementationOnce(
      async (c: unknown) => {
        const reply = await command(c);
        await new Promise<void>((r) => {
          release = r;
        });
        return reply;
      },
    );
    const id = randomUUID();
    const pending = research(h, id);
    await vi.waitFor(() => expect(release).toBeDefined());
    await h.emit("session_before_switch");
    if (committed) {
      await h.reopen("resume", "resume");
      await h.send("B");
    }
    release();
    if (committed) await expect(pending).rejects.toThrow("stale");
    else await pending;
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual(committed ? [] : [id]);
    await h.emit("session_shutdown");
  },
);

it.each(["current research", "confirmed design", "withdrawn follow-up"])(
  "pending follow-up does not retire %s",
  async (scenario) => {
    const h = host();
    const id = randomUUID();
    await h.start();
    await h.send("A");
    await research(h, id);
    if (scenario === "confirmed design") {
      await h.call("cadence_design", batch);
      await h.emit("agent_settled");
      await h.send("use your recommendations");
    }
    h.busy(true);
    await h.followUp("B");
    if (scenario === "withdrawn follow-up")
      expect(h.withdrawFollowUp()).toBe("B");
    // Pi emits no message_start for an input removed from the queue.
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([id]);
    if (scenario !== "withdrawn follow-up") {
      await h.deliverFollowUp();
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual([]);
    }
    await h.emit("session_shutdown");
  },
);

it("preparing the submission does not confirm a different delivered user message", async () => {
  const h = host();
  await h.start();
  await h.send("design");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  const prompt = "use your recommendations";
  h.enter(prompt);
  await h.emit("input", { text: prompt, source: "interactive" });
  await h.emit("before_agent_start", {
    messageType: "user",
    prompt,
    systemPrompt: "BASE",
  });
  await h.emit("message_start", {
    message: { role: "user", content: "another goal" },
  });
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  expect(h.last().design.investigations).toEqual([id]);
  await h.emit("session_shutdown");
});

it("a follow-up during prompt preparation neither takes nor replaces the first user's submission", async () => {
  const h = host();
  await h.start();
  await h.send("design");
  const id = randomUUID();
  await research(h, id);
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  const prompt = "use your recommendations";
  h.enter(prompt);
  await h.emit("input", { text: prompt, source: "interactive" });
  h.busy(true);
  await h.followUp("B");
  await h.emit("before_agent_start", {
    messageType: "user",
    prompt,
    systemPrompt: "BASE",
  });
  await h.emit("message_start", {
    message: { role: "user", content: [{ type: "text", text: prompt }] },
  });
  h.refuse.set("propose", refusal("invalid", "none"));
  await expect(h.call("cadence_plan", choicesPlan(h))).rejects.toThrow(
    "invalid",
  );
  expect(
    injected.client.workbenchCommand.mock.calls.at(-1)[0].request.plan
      .investigations,
  ).toEqual([id]);
  await h.deliverFollowUp();
  await h.call("cadence_plan", choicesPlan(h));
  expect(h.proposal.plan.investigations).toEqual([]);
  expect(h.last().design.investigations).toEqual([id]);
  await h.emit("session_shutdown");
});

it.each(["before", "after"])(
  "a late research result settles %s a queued input reaches Pi",
  async (when) => {
    const h = host();
    await h.start();
    await h.send("initial send");
    const command = injected.client.workbenchCommand.getMockImplementation();
    let release!: () => void;
    injected.client.workbenchCommand.mockImplementationOnce(
      async (c: unknown) => {
        const reply = await command(c);
        await new Promise<void>((r) => {
          release = r;
        });
        return reply;
      },
    );
    const id = randomUUID();
    const pending = research(h, id);
    const late =
      when === "after" ? expect(pending).rejects.toThrow("stale") : pending;
    await vi.waitFor(() => expect(release).toBeDefined());
    await h.emit("input", {
      source: "interactive",
      text: "new goal",
      streamingBehavior: "steer",
    });
    const deliver = () =>
      h.emit("message_start", {
        message: { role: "user", content: "new goal" },
      });
    if (when === "after") await deliver();
    release();
    await late;
    if (when === "before") {
      await h.call("cadence_plan", choicesPlan(h));
      expect(h.proposal.plan.investigations).toEqual([id]);
      await deliver();
    }
    await h.call("cadence_status");
    // Even a valid recorded step in a matching run reply is not adopted once
    // Pi has aborted the request. Reading that outcome later doesn't adopt it.
    const controller = new AbortController();
    injected.client.workbenchCommand.mockImplementationOnce(
      async (c: unknown) => {
        const reply = await command(c);
        controller.abort();
        return reply;
      },
    );
    await h.tools
      .get("cadence_research")
      .execute(
        "aborted",
        { goal: "new goal", questions: ["q"] },
        controller.signal,
        undefined,
        h.ctx,
      );
    await h.call("cadence_status");
    await h.call("cadence_plan", choicesPlan(h));
    expect(h.proposal.plan.investigations).toEqual([]);
    await h.emit("session_shutdown");
  },
);

it("a native batch returns confirmed answers in one tool result and editing it retires the earlier plan", async () => {
  const h = host();
  await h.start();
  await h.call("cadence_plan", plan());
  let menus = 0;
  h.ctx.ui.select.mockImplementation(async (_title: string, rows: string[]) => {
    menus++;
    if (menus === 1) return rows.find((r) => r.startsWith("Which motion?"));
    if (menus === 2) return rows.find((r) => r.startsWith("Strong"));
    return rows.find((r) => r.startsWith("Prepare result and execution scope"));
  });
  const out = await h.call("cadence_design", {
    questions: designQuestionsFixture,
  });
  expect(out.content[0].text).toContain("Strong");
  expect(out.content[0].text).toContain("Frames");
  expect(out.content[0].text).not.toContain("How much blur?");
  expect(h.last().design.submitted).toBe(true);
  expect(h.last().design.at).toEqual(expect.any(Number));
  expect(h.effects).toEqual(["propose"]);
  await expect(h.call("cadence_start")).rejects.toThrow("No current plan");
  await expect(h.call("cadence_plan", plan())).rejects.toThrow("outcomes");
  await h.call("cadence_plan", choicesPlan(h));
  h.enter("按计划实施");
  await h.emit("input", { text: "按计划实施", source: "interactive" });
  await h.call("cadence_start");
  expect(h.last().design).toBeUndefined();
  await h.emit("session_shutdown");
});

it("the registered knowledge tool sends exactly one canonical lookup or names the bad field without a read", async () => {
  const h = host();
  await h.start();
  const read = injected.client.workbenchRead;
  expect(() =>
    h.tools
      .get("cadence_knowledge")
      .prepareArguments({ checkout: "node_modules" }),
  ).toThrow("checkout");
  const padded = {
    checkout: [],
    path: "",
    section: "",
    match: "",
    investigation: "",
  };
  const investigation = randomUUID();
  for (const source of [
    { checkout: ["node_modules"] },
    { checkout: [] },
    { path: "docs.md" },
    { path: "docs.md", section: "Build" },
    { path: "package.json", match: "verify" },
    { path: "package.json", match: " verify " },
    { investigation },
  ]) {
    for (const args of [source, { ...padded, ...source }]) {
      read
        .mockClear()
        .mockResolvedValueOnce(
          ok({ kind: "file", path: "project-knowledge", text: "observed" }),
        );
      expect((await h.call("cadence_knowledge", args)).content[0].text).toBe(
        "observed",
      );
      expect(read.mock.calls).toEqual([
        [{ kind: "project-knowledge", source }],
      ]);
    }
  }
  for (const [args, field] of [
    [{ extra: "", path: "x" }, "extra"],
    [{ path: 0 }, "path"],
    [{ checkout: null }, "checkout"],
    [{ checkout: [""] }, "checkout"],
    [{ checkout: ["node_modules"], path: "x" }, "checkout"],
    [{ investigation: "bad" }, "investigation"],
    [{ path: "x", investigation }, "investigation"],
    [{ match: "x", checkout: [] }, "path"],
    [{ section: "x" }, "path"],
    [{ path: "x", match: "x", section: "y" }, "match"],
    [{ path: "  " }, "path"],
    [{ path: "x", match: "x".repeat(257) }, "match"],
    [{ path: "../x" }, "path"],
    [{}, "path"],
  ] as const) {
    read.mockClear();
    await expect(h.call("cadence_knowledge", args)).rejects.toThrow(field);
    expect(read).not.toHaveBeenCalled();
  }
});

it("native before_agent_start shares bounded working-memory projection and cadence_status({ proposal: true }) reads the pending plan", async () => {
  const h = host();
  await h.start();
  expect(
    (await h.call("cadence_status", { proposal: true })).content[0].text,
  ).toBe("No current pending proposal.");
  const longGoal =
    "Deliver unified coordinator working memory without 256-byte clipping. ".repeat(
      6,
    );
  await h.call("cadence_plan", {
    ...plan(),
    goal: longGoal,
    links: [{ path: "node_modules", placement: "worktree" }],
  });
  const [started] = await h.emit("before_agent_start", {
    systemPrompt: "BASE",
  });
  expect(started.message.content).toContain("Active plan proposal");
  expect(started.message.content).toContain(longGoal);
  expect(started.message.content).toContain("node_modules (worktree)");
  const full = await h.call("cadence_status", { proposal: true });
  expect(full.content[0].text).toContain(longGoal);
  expect(full.content[0].text).toContain(h.proposal.digest);
  await h.emit("session_shutdown");
});
