import { createHash, randomUUID } from "node:crypto";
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
  DIALOG_SETTLE_MS,
  exiting,
  registerCadenceMode,
  restoreCadenceMode,
  transcriptText,
} from "../src/cadence-mode.ts";
import { CadencePreferences } from "../src/cadence-preferences.ts";
import * as identity from "../src/conversation-identity.ts";
import {
  type DesignDraft,
  newDesign,
  reviseDesign,
} from "../src/service/contracts/design.ts";
import type {
  CadenceConversation,
  WorkbenchRead,
} from "../src/service/contracts/workbench.ts";
import type { ImageGrant } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { deriveDeliveryRunId } from "../src/service/private-files.ts";
import { createControlFixture } from "./helpers/conversation-control.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { deferred } from "./helpers/service-http-fixture.ts";
import { designPlan, plan } from "./helpers/workflow-plan.ts";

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
      if (injected.attach) this.client = this.session = undefined;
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
  const stateHome = mkdtempSync(join(tmpdir(), "cadence-state-"));
  vi.stubEnv("XDG_STATE_HOME", stateHome);
  vi.stubEnv("LOCALAPPDATA", stateHome);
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
  let deliveredPlan: ReturnType<typeof plan> | undefined;
  const deliveries: { commandId: string; imageGrant?: ImageGrant }[] = [];
  let draft: DesignDraft | undefined;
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
      if (c.kind === "cadence-preferences-save") {
        try {
          new CadencePreferences(join(root, "agent")).savePreferences(
            {
              ...(c.defaultModel !== undefined
                ? { defaultModel: c.defaultModel }
                : {}),
              ...(c.favoriteModels !== undefined
                ? { favoriteModels: c.favoriteModels }
                : {}),
            },
            undefined,
            { replaceCorrupt: c.replaceCorrupt === true },
          );
          return ok({ kind: "accepted", commandId: c.commandId });
        } catch (error) {
          return refusal(
            error instanceof Error && "code" in error
              ? String((error as { code: unknown }).code)
              : "corrupt-selected",
            "none",
          );
        }
      }
      if (c.kind === "cadence-mode")
        return ok({
          kind: "cadence-mode",
          state: {
            id: c.conversationId,
            revision: (c.expectedRevision ?? 0) + 1,
            enabled: c.enabled,
            head: null,
            runs: [],
          },
        });
      if (c.kind === "cadence-design-publish") {
        draft = c.design;
        return ok({
          kind: "cadence-design-published",
          state: {
            id: c.conversationId,
            revision: (c.expectedRevision ?? 0) + 1,
            enabled: true,
            design: c.design,
            head: null,
            runs: [],
          },
        });
      }
      if (c.kind === "cadence-design-edit") {
        const preserveSubmitted =
          c.revokeImageGrant === true &&
          c.submit === undefined &&
          Boolean(draft?.submitted);
        const revised = reviseDesign(
          draft!,
          c.answers,
          c.submit === true || preserveSubmitted,
          { revokeImageGrant: c.revokeImageGrant === true },
        );
        draft =
          c.submit === true
            ? { ...revised, next: revised.next ?? "deliver" }
            : revised;
        return ok({
          kind: "cadence-design-edited",
          state: {
            id: c.conversationId,
            revision: (c.revision ?? 0) + 1,
            design: draft,
            enabled: true,
            head: null,
            runs: [],
          },
        });
      }
      if (c.kind === "cadence-design-clear") {
        draft = undefined;
        return ok({
          kind: "cadence-design-cleared",
          state: {
            id: c.conversationId,
            revision: (c.expectedRevision ?? 0) + 1,
            enabled: true,
            head: null,
            runs: [],
          },
        });
      }
      effects.push(c.request.action);
      const refused = refuse.get(c.request.action);
      if (refused) {
        refuse.delete(c.request.action);
        return refused;
      }
      if (c.request.action === "deliver" || c.request.action === "research") {
        run.id = c.commandId;
        known.add(run.id);
      }
      if (c.request.action === "deliver") {
        deliveredPlan = redact(structuredClone(c.request.plan));
        deliveries.push({
          commandId: c.commandId,
          imageGrant: c.request.imageGrant,
        });
      }
      return ok({
        kind: "workflow",
        commandId: c.commandId,
        response: { type: "run", run: { ...run, id: run.id } },
      });
    }),
    workbenchRead: vi.fn(async (r: any) => {
      if (r.kind === "workflow-role-settings") {
        try {
          const saved = new CadencePreferences(
            join(root, "agent"),
          ).readSettings();
          return ok({
            kind: r.kind,
            epoch,
            roles: saved.roles,
            defaultModel: saved.model,
            favoriteModels: saved.favoriteModels,
          });
        } catch {
          return refusal("corrupt-selected", "none");
        }
      }
      if (r.kind === "conversation-context")
        return ok({
          kind: r.kind,
          context: { ...r.location, revision: 0, model: null },
        });
      if (r.kind === "cadence-conversation")
        return ok({
          kind: "cadence-conversation",
          state: {
            id: r.id,
            revision: 0,
            enabled: false,
            head: null,
            runs: [],
          },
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
    getSettings: () => ({}),
    on: (name: string, fn: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    registerTool: (t: any) => {
      tools.set(t.name, t);
      if (!active.includes(t.name)) active.push(t.name);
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
    deliveries,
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
      startReason: SessionStartEvent["reason"],
      between?: () => void,
    ) {
      await emit("session_shutdown", { reason: shutdown });
      between?.();
      handlers.clear();
      tools.clear();
      commands.clear();
      registerCadenceMode(pi);
      await emit("session_start", { reason: startReason });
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
    get deliveredPlan() {
      return deliveredPlan;
    },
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
    get deliveredPlan() {
      return h.deliveredPlan;
    },
    file,
    get manager() {
      return manager;
    },
    open: (path = file) => SessionManager.open(path, dir, h.root),
    finishUser,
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

it("/cadence accepts multiline pasted goals without dropping them, supports /cadence status, and keeps mode enabled", async () => {
  const h = host();
  await h.emit("session_start");
  expect(h.active()).toEqual(["read", "write", "bash"]);
  const multilineGoal = "Fix bug #1:\n- reproduce in tests\n- patch handler";
  let dispatched = false;
  h.pi.sendUserMessage = (text: string) => {
    h.user.push(text);
    // Cadence wraps sendUserMessage in AsyncLocalStorage so its own dispatch
    // is recognized as a legitimate user goal even when Pi tags source="extension".
    dispatched = true;
    void h.send(text, "extension");
  };
  await h.commands.get("cadence").handler(multilineGoal, h.ctx);
  expect(dispatched).toBe(true);
  expect(h.user).toEqual([multilineGoal]);
  expect(h.pi.exec).not.toHaveBeenCalled();
  expect(h.messages[0].content).toContain("exit cadence");
  expect(h.commands.get("cadence").description).toContain("exit");
  for (const message of [
    "clarify behavior",
    "another question",
    "next goal after completion",
  ]) {
    await h.emit("input", { text: message, source: "interactive" });
    const [r] = await h.emit("before_agent_start", { systemPrompt: "BASE" });
    expect(r.systemPrompt).toMatch(/^BASE\n\n/);
    expect(r.systemPrompt).toContain(
      "stays enabled for this entire conversation",
    );
    expect(r.systemPrompt).toContain("/cadence exit");
    expect(r.message.content).not.toContain("CADENCE CONVERSATION MODE");
  }
  expect(h.active()).toContain("cadence_deliver");
  expect(h.active()).toContain("cadence_step");
  expect(h.active()).not.toContain("cadence_plan");
  expect(h.active()).not.toContain("cadence_start");
  const status = h.tools.get("cadence_status");
  const step = h.tools.get("cadence_step");
  expect(h.tools.get("cadence_knowledge").constrainedSampling).toEqual({
    type: "json_schema",
    strict: "prefer",
  });
  for (const name of [
    "cadence_design",
    "cadence_research",
    "cadence_status",
    "cadence_step",
    "cadence_deliver",
  ])
    expect(h.tools.get(name).constrainedSampling).toBeUndefined();
  expect(step.parameters.properties.page).not.toHaveProperty("minimum");
  const nativeDeliver = h.tools.get("cadence_deliver");
  expect(nativeDeliver.parameters.properties).not.toHaveProperty(
    "continueFrom",
  );
  expect(() =>
    nativeDeliver.prepareArguments({ ...plan(), policy: { installs: "true" } }),
  ).toThrow(/Invalid coordinator input: policy.installs/);
  for (const placeholder of [
    {},
    { runId: "" },
    { runId: null },
    { runId: false },
    { runId: 0 },
  ])
    expect(status.prepareArguments(placeholder)).toEqual({});
  const sampleRunId = randomUUID();
  expect(status.prepareArguments({ runId: sampleRunId })).toEqual({
    runId: sampleRunId,
  });
  expect(() => status.prepareArguments({ transcript: true })).toThrow(
    /cadence_step/,
  );
  expect(() => status.prepareArguments({ proposal: true })).toThrow();
  expect(
    step.prepareArguments({
      runId: sampleRunId,
      stepId: "s",
      page: 0,
      transcript: true,
    }),
  ).toEqual({ runId: sampleRunId, stepId: "s", transcript: true });
  expect(() => step.prepareArguments({ runId: sampleRunId })).toThrow(/stepId/);
  expect(() =>
    step.prepareArguments({ runId: sampleRunId, stepId: "s", page: -1 }),
  ).toThrow(/page/);
  expect(h.active()).toEqual(
    expect.arrayContaining(["read", "grep", "find", "ls", "cadence_deliver"]),
  );
  expect(h.active()).not.toContain("write");
  expect(h.active()).not.toContain("bash");
  expect((await h.emit("tool_call", { toolName: "read" }))[0]).toBeUndefined();
  expect((await h.emit("tool_call", { toolName: "grep" }))[0]).toBeUndefined();
  expect((await h.emit("tool_call", { toolName: "write" }))[0].block).toBe(
    true,
  );
  expect((await h.emit("tool_call", { toolName: "bash" }))[0].block).toBe(true);
  // /cadence status shows concise status without exiting.
  await h.commands.get("cadence").handler("status", h.ctx);
  expect(h.notices.at(-1)).toContain("Cadence mode is ON");
  await h.emit("input", { text: "退出 Cadence", source: "interactive" });
  expect(h.active()).toEqual(["read", "write", "bash"]);
  expect(h.effects).not.toContain("cancel");
  await h.emit("session_shutdown");
});

it("counts native business validation failures without misclassifying a service refusal", async () => {
  const h = host();
  await h.start();
  await h.send("deliver");
  h.refuse.set("deliver", refusal("stale", "none"));
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(/^stale$/);
  h.refuse.set("deliver", {
    kind: "error",
    error: {
      code: "invalid",
      effect: "none",
      detail: "build: declared build missing",
    },
  });
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    /^Invalid coordinator input: build:/,
  );
  for (const [name, args] of [
    ["cadence_design", { questions: [] }],
    ["cadence_research", { goal: "g", questions: [] }],
    ["cadence_deliver", { ...plan(), goal: "" }],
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
  const active = () =>
    h
      .active()
      .map((name) => h.tools.get(name))
      .filter(Boolean);
  const before = vi.fn(async () => undefined);
  let requests = 0;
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

it("cadence_deliver starts directly once per real user send, refuses foreign extension input and duplicate delivery, and allows effect:none self-correction", async () => {
  const h = host();
  await h.start();
  // Foreign extension text cannot start delivery.
  await h.send("auto-deliver from another extension", "extension");
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "direct user request",
  );
  expect(h.effects).toEqual([]);

  // Real interactive send gets one delivery slot.
  await h.send("implement this feature");
  // Validation failure releases the turn claim so the model can self-correct.
  await expect(
    h.call("cadence_deliver", { ...plan(), checks: [] }),
  ).rejects.toThrow(/checks/);
  // Effect:none refusal from owner also releases the turn claim.
  h.refuse.set("deliver", refusal("stale", "none"));
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow("stale");
  // Self-corrected call succeeds directly without a dialog.
  const started = await h.call("cadence_deliver", plan());
  expect(started.content[0].text).toContain("Accepted and started");
  expect(h.ctx.ui.select).not.toHaveBeenCalled();
  expect(h.effects).toEqual(["deliver", "deliver"]);
  // Second cadence_deliver in the same send is refused.
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "already started or attempted",
  );
  await h.emit("session_shutdown");
});

it("only grants the exact native user directive, never tool text, a queued Send or extension input", async () => {
  const h = host();
  await h.start();
  const marker = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const imageModel = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };
  await h.send(marker, "extension");
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "direct user request",
  );
  await h.send(`${marker} extra`);
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "Invalid image authorization",
  );
  expect(h.effects).toEqual([]);

  await h.send("Implement");
  await h.followUp(`${marker}\nDraw`);
  await expect(
    h.call("cadence_deliver", { ...plan(), imageModel }),
  ).rejects.toThrow("imageModel");
  await h.call("cadence_deliver", { ...plan(), design: marker });
  expect(h.deliveries[0].imageGrant).toBeUndefined();
  await h.deliverFollowUp();
  await h.call("cadence_deliver", plan());
  const granted = h.deliveries[1];
  expect(granted.imageGrant?.imageModel).toEqual(imageModel);
  expect(granted.commandId).toBe(
    deriveDeliveryRunId(granted.imageGrant!.sendId),
  );
  await h.emit("agent_settled");
  await h.send("Another delivery");
  await h.call("cadence_deliver", plan());
  expect(h.deliveries[2].imageGrant).toBeUndefined();
  await h.emit("agent_settled");

  let dispatched: Promise<void> | undefined;
  h.pi.sendUserMessage = (text: string) => {
    dispatched = h.send(text, "extension");
  };
  await h.commands.get("cadence").handler(`${marker}\nDraw`, h.ctx);
  await dispatched;
  await h.call("cadence_deliver", plan());
  expect(h.deliveries[3].imageGrant?.imageModel).toEqual(imageModel);
  await h.emit("session_shutdown");
});

it("a foreign prompt cannot borrow an identical pending image follow-up", async () => {
  const h = host();
  await h.start();
  const marker = "[cadence-image p/m api]\nDraw";
  await h.send("Discuss");
  await h.followUp(marker);
  await h.send(marker, "extension");
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "direct user request",
  );
  expect(h.deliveries).toEqual([]);
  await h.emit("session_shutdown");
});

it("refuses an image directive if Pi replaced its user message before append", async () => {
  const h = fileHost(false, ({ message }) => ({
    message: { ...message, content: "Replacement" },
  }));
  await h.start();
  await h.send("[cadence-image p/m api]\nDraw");
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow("stale");
  expect(h.effects).not.toContain("deliver");
  await h.emit("session_shutdown");
});

it("a lost delivery reply retains the attempted runId rather than replaying delivery", async () => {
  const h = host();
  await h.start();
  await h.send("fix the bug");
  h.refuse.set("deliver", refusal("unavailable", "uncertain"));
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "unavailable",
  );
  // Same turn cannot replay an uncertain delivery.
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "already started or attempted",
  );
  expect(h.last()).toMatchObject({
    enabled: true,
    runId: expect.any(String),
  });
  expect(h.effects.filter((e) => e === "deliver")).toHaveLength(1);
  await h.emit("session_shutdown");
});

it("cadence_cancel dialog defaults to safe choice and requires settled typed Enter outside paste", async () => {
  const h = host();
  await h.start();
  await h.send("implement feature");
  await h.call("cadence_deliver", plan());
  // Default (stray Enter on option 0) does not cancel.
  h.ctx.ui.select.mockImplementation(async (_t: string, o: string[]) => o[0]);
  expect((await h.call("cadence_cancel")).content[0].text).toContain(
    "not requested",
  );
  // Unsettled Enter or pasted Enter does not cancel.
  typedChoice(h, "Request cancellation", false);
  expect((await h.call("cadence_cancel")).content[0].text).toContain(
    "not requested",
  );
  h.ctx.ui.select.mockImplementation(async () => {
    for (const fn of h.raw()) fn("\x1b[200~\r\x1b[201~");
    return "Request cancellation";
  });
  expect((await h.call("cadence_cancel")).content[0].text).toContain(
    "not requested",
  );
  expect(h.effects).toEqual(["deliver"]);
  // Settled typed Enter cancels only the execution that was reviewed.
  const executionId = randomUUID();
  Object.assign(h.run, {
    epic: {
      schema: "cadence-epic/2",
      epicId: h.run.id,
      status: "active",
      activeExecutionId: executionId,
      currentWave: 0,
      totalWaves: 1,
      milestones: [
        { id: "m1", title: "First", acceptance: "One file", status: "active" },
      ],
      waves: [
        {
          index: 0,
          status: "planning",
          milestoneIds: ["m1"],
          tasks: [],
          retries: 0,
          baseCommit: "a".repeat(40),
          checkpointCommit: null,
          checkpointRef: null,
        },
      ],
    },
  });
  typedChoice(h, "Request cancellation");
  await h.call("cadence_cancel");
  expect(h.effects).toEqual(["deliver", "cancel"]);
  expect(injected.client.workbenchCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({
      request: { action: "cancel", runId: h.run.id, executionId },
    }),
  );
  await h.emit("session_shutdown");
});

it("an exit or abort while the cancel confirm is open sends no cancel request", async () => {
  const h = host();
  await h.start();
  await h.send("implement feature");
  await h.call("cadence_deliver", plan());
  h.ctx.ui.select.mockImplementation(async () => {
    const opened = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(opened + DIALOG_SETTLE_MS + 1);
    await h.emit("input", { text: "exit cadence", source: "interactive" });
    for (const fn of h.raw()) fn("\r");
    vi.mocked(Date.now).mockRestore();
    return "Request cancellation";
  });
  await expect(h.call("cadence_cancel")).rejects.toThrow("stale");
  expect(h.effects).not.toContain("cancel");

  await h.start();
  await h.send("implement again");
  await h.call("cadence_deliver", plan());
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
  await h.send("check");
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  h.run.status = "unknown";
  const observed = await h.call("cadence_status", {
    runId: h.run.id,
  });
  expect(observed.content[0].text).toContain("Outcome unknown");
  expect(observed.content[0].text).not.toContain('"candidate":true');
  // Calling cadence_status({ runId }) already observed the unknown outcome cleanly;
  // check blocking before observation on a fresh unknown run.
  await h.call("cadence_research", { goal: "g2", questions: ["q2"] });
  h.run.status = "unknown";
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "unknown outcome",
  );
  const text = (await h.call("cadence_status")).content[0].text;
  expect(text).toContain("Outcome unknown");
  expect(text).not.toMatch(/Cadence completed/);
  await h.call("cadence_deliver", plan());
  expect(h.effects).toContain("deliver");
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

it.each(["paused", "rejected", "restored", "unavailable", "forbidden"])(
  "a replaced watch ignores a late %s read and cannot unlock its successor on the same run",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = host();
    await h.start();
    await h.call("cadence_research", { goal: "g", questions: ["q"] });
    h.run.status = "running";
    h.run.phase = "implementing";
    h.run.goal = "current execution";
    await h.call("cadence_status");
    const read = injected.client.workbenchRead;
    const stale = deferred(),
      current = deferred();
    read.mockImplementationOnce(async () => {
      await stale.promise;
      if (outcome === "rejected" || outcome === "restored")
        throw new Error("old owner lost");
      if (outcome !== "paused") return refusal(outcome, "none");
      return ok({
        kind: "workflow",
        response: {
          type: "run",
          run: { ...h.run, status: "paused", goal: "retired execution" },
        },
      });
    });
    await vi.advanceTimersByTimeAsync(2000);
    // A branch restore also changes the session generation. The other cases
    // replace only the watch, preserving both the run and the generation.
    if (outcome === "restored") await h.emit("session_tree");
    await h.call("cadence_status");
    read.mockClear().mockImplementationOnce(async () => {
      await current.promise;
      return ok({
        kind: "workflow",
        response: { type: "run", run: { ...h.run } },
      });
    });
    h.ctx.ui.setStatus.mockClear();
    const attaches = injected.attaches;
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledExactlyOnceWith({
      kind: "workflow",
      id: h.run.id,
    });
    stale.resolve();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.ctx.ui.setStatus).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(
      h.notices.filter((notice) => notice.startsWith("Cadence workflow")),
    ).toEqual([]);
    const [context] = await h.emit("before_agent_start", { systemPrompt: "" });
    expect(context.message.content).toContain("current execution");
    expect(context.message.content).not.toContain("retired execution");
    current.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "cadence",
      "Cadence • implementing",
    );
    h.run.status = "completed";
    h.busy(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(injected.attaches).toBe(attaches);
    expect(read).toHaveBeenCalledTimes(2);
    expect(
      h.notices.filter((notice) => notice.startsWith("Cadence workflow")),
    ).toEqual(["Cadence workflow completed: current execution"]);
    h.busy(false);
    await h.emit("agent_settled");
    await h.emit("agent_settled");
    expect(
      h.messages.filter(
        (message) => message.customType === "cadence-workflow-result",
      ),
    ).toHaveLength(1);
    await h.emit("session_shutdown");
  },
);

it("an old session restore cannot replace a live watch or duplicate a settlement on another restore", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const h = host();
  await h.start();
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
    status: "unavailable",
    epoch: injected.epoch,
  });
  const entered = deferred(),
    release = deferred();
  const read = injected.client.workbenchRead;
  const original = read.getMockImplementation();
  read.mockImplementation(async (request: WorkbenchRead) => {
    if (request.kind !== "workflow") return original(request);
    read.mockImplementation(original);
    entered.resolve();
    await release.promise;
    return ok({
      kind: "workflow",
      response: { type: "run", run: { ...h.run, status: "paused" } },
    });
  });
  await h.emit("session_tree");
  await entered.promise;
  h.run.status = "running";
  await h.call("cadence_status");
  release.resolve();
  h.run.status = "completed";
  await vi.advanceTimersByTimeAsync(2000);
  await h.emit("session_tree");
  await vi.advanceTimersByTimeAsync(0);
  expect(
    h.notices.filter((notice) => notice.startsWith("Cadence workflow")),
  ).toEqual(["Cadence workflow completed: goal"]);
  expect(
    h.messages.filter(
      (message) => message.customType === "cadence-workflow-result",
    ),
  ).toHaveLength(1);
  await h.emit("session_shutdown");
});

it("announces a pause and the resumed run's completion once each across passive restores", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const h = host();
  await h.start();
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
    status: "unavailable",
    epoch: injected.epoch,
  });
  for (const status of ["paused", "completed"]) {
    h.run.status = status;
    await h.emit("session_tree");
    await vi.advanceTimersByTimeAsync(0);
    await h.emit("session_tree");
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(
    h.notices.filter((notice) => notice.startsWith("Cadence workflow")),
  ).toEqual([
    "Cadence workflow paused: goal",
    "Cadence workflow completed: goal",
  ]);
  expect(
    h.messages.filter(
      (message) => message.customType === "cadence-workflow-result",
    ),
  ).toEqual([]);
  await h.emit("session_shutdown");
});
it("only active native Cadence projects tool images out of later requests", async () => {
  const h = host();
  await h.start();
  const picture = {
    type: "image",
    data: "private-pixels",
    mimeType: "image/png",
  };
  const messages = [
    { role: "system", content: "fixed" },
    { role: "toolResult", toolCallId: "read-1", content: [picture] },
    { role: "user", content: [picture] },
  ];
  const project = async () => {
    const [result] = await h.emit("context_with_system", { messages });
    return result?.messages ?? messages;
  };
  const sent = await project();
  expect(sent[1].content[0].type).toBe("text");
  expect(sent[0]).toBe(messages[0]);
  expect(sent[2]).toBe(messages[2]);
  expect(messages[1].content).toEqual([picture]);
  await h.commands.get("cadence").handler("exit", h.ctx);
  expect(await project()).toBe(messages);
  await h.emit("session_shutdown");
});

it("keeps native user attachments ahead of tool previews on a limited image model", async () => {
  const h = host();
  await h.start();
  h.ctx.model.input = ["text", "image"];
  h.ctx.model.inputLimits = { images: { maxPerRequest: 1 } };
  const picture = {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  const messages = [
    { role: "user", content: [picture] },
    { role: "toolResult", toolCallId: "read-1", content: [picture] },
  ];
  const [projected] = await h.emit("context_with_system", { messages });
  expect(projected.messages[0]).toBe(messages[0]);
  expect(projected.messages[1]).toMatchObject({
    toolCallId: "read-1",
    content: [{ type: "text" }],
  });
  expect(messages[1].content).toEqual([picture]);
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

it("tree navigation and branch switch restore normal tools cleanly", async () => {
  const h = host();
  await h.emit("session_start");
  h.setActive(["read"]);
  h.sets.length = 0;
  await h.emit("session_before_tree");
  await h.emit("session_tree");
  expect(h.sets).toEqual([]);
  expect(h.active()).toEqual(["read"]);

  await h.commands.get("cadence").handler("", h.ctx);
  await h.emit("session_before_tree");
  h.entries.length = 0;
  await h.emit("session_tree");
  expect(h.active()).toEqual(["read"]);
  expect(await h.emit("before_agent_start", { systemPrompt: "" })).toEqual([
    undefined,
  ]);
  await h.emit("session_shutdown");
});

it("active-branch restore retains mode and ignores legacy proposal/grant fields", () => {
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
    previousTools: ["read"],
  });
  expect(restored).not.toHaveProperty("proposal");
  expect(restoreCadenceMode([], "/project").enabled).toBe(false);
  expect(
    restoreCadenceMode(
      [{ type: "custom", customType: CADENCE_MODE_ENTRY, data: state }],
      "/other",
    ).enabled,
  ).toBe(false);
});

it("a dead or restarted owner triggers reconnect and registry refresh", async () => {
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
  injected.client.workbenchRead.mockResolvedValueOnce(
    refusal("forbidden", "none"),
  );
  await expect(h.call("cadence_status")).rejects.toThrow("forbidden");
  await h.call("cadence_status");
  expect(injected.forgotten).toBe(2);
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
  await h.send("deliver");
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
  const picking = h.call("cadence_model");
  const delivering = h.call("cadence_deliver", plan());
  await new Promise((r) => setImmediate(r));
  release();
  const settled = await Promise.allSettled([picking, delivering]);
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

it("an unreadable preference does not block delivery, and an explicit model choice rewrites it", async () => {
  const h = host();
  const file = join(h.root, "agent", "cadence", "settings.json");
  mkdirSync(join(h.root, "agent", "cadence"), { recursive: true });
  writeFileSync(file, "{not json");
  await h.start();
  await h.send("deliver");
  const initialCatalog = await injected.client.models();
  injected.client.models.mockResolvedValueOnce(
    ok({ ...initialCatalog.value, selected: null }),
  );
  await h.call("cadence_deliver", plan());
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
  await h.send("deliver");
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
  await h.call("cadence_deliver", plan());
  const restore = injected.client.workbenchCommand.mock.calls.find(
    ([c]: any[]) => c.kind === "restore-model",
  );
  expect(restore?.[0].choice).toEqual({ ...saved, thinking: "medium" });
  expect(h.notices.join("\n")).toContain("no longer available");
  expect(h.notices.join("\n")).toContain("medium");
  await h.emit("session_shutdown");
});

it.each([true, false])(
  "native startup needs a settled confirmation before the only launch (settled: %s)",
  async (settled) => {
    injected.attach = async (connection) => {
      if (!h.pi.exec.mock.calls.length) throw new Error("not started");
      connection.client = injected.client;
      connection.session = { epoch: injected.epoch };
    };
    const h = host();
    const c = new ServiceCoordination(h.root);
    const path = join(c.registryDirectory, "registry.lock");
    const bytes = JSON.stringify({
      schema: "cadence-service-registry-lock/1",
      token: randomUUID(),
      pid: 22912,
      host: "previous-computer",
    });
    c.files.create(path, bytes);
    await h.start();
    typedChoice(h, "Confirm and continue", settled);
    await h.call("cadence_status");
    expect(h.pi.exec).not.toHaveBeenCalled();
    expect(h.ctx.ui.select).not.toHaveBeenCalled();
    const attempt = h.call("cadence_research", { goal: "g", questions: ["q"] });
    if (settled) {
      await attempt;
      expect(h.pi.exec).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path)).toBe(false);
    } else {
      await expect(attempt).rejects.toThrow("previous-computer");
      expect(readFileSync(path, "utf8")).toBe(bytes);
      expect(h.pi.exec).not.toHaveBeenCalled();
    }
    expect(h.ctx.ui.select).toHaveBeenCalledTimes(1);
    await h.emit("session_shutdown");
  },
);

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

it("Pi on-demand launch passes --agent-dir only for new projects and omits it when a saved host-config selection exists", async () => {
  injected.attach = async (connection) => {
    if (!h.pi.exec.mock.calls.length) throw new Error("not started");
    connection.client = injected.client;
    connection.session = { epoch: injected.epoch };
  };
  const h = host();
  await h.start();
  h.pi.exec.mockResolvedValue({
    code: 0,
    killed: false,
    stdout: `${JSON.stringify({ status: "alive", workspace: h.root })}\n`,
    stderr: "",
  });
  // New project: no saved host-config yet -> passes Pi's default --agent-dir.
  await h.call("cadence_research", { goal: "g1", questions: ["q1"] });
  expect(h.pi.exec).toHaveBeenCalledTimes(1);
  expect(h.pi.exec.mock.calls[0][1]).toContain("--agent-dir");
  await h.emit("session_shutdown");

  // Existing project with verified saved host-config -> omits --agent-dir so Pi's default never conflicts.
  const h2 = host();
  const c2 = new ServiceCoordination(h2.root);
  const hostConfig = {
    schema: "cadence-service-host/1",
    http: {
      schema: "cadence-service-http/1",
      host: "127.0.0.1",
      port: 19423,
      proxy: null,
    },
    cwd: c2.store.root,
    agentDir: "/custom/saved/pi-agent",
    tokenSource: "generated",
    tokenFile: null,
  };
  const hostBytes = JSON.stringify(hostConfig);
  const ownerConfig = {
    schema: "cadence-service-owner-config/1" as const,
    endpoint: "http://127.0.0.1:19423",
    policyIdentity: createHash("sha256").update(hostBytes).digest("hex"),
  };
  c2.initialize(ownerConfig);
  fs.writeFileSync(c2.path("host-config.json"), hostBytes, { mode: 0o600 });
  injected.attach = async (connection) => {
    if (!h2.pi.exec.mock.calls.length) throw new Error("not started");
    connection.client = injected.client;
    connection.session = { epoch: injected.epoch };
  };
  await h2.start();
  h2.pi.exec.mockResolvedValue({
    code: 0,
    killed: false,
    stdout: `${JSON.stringify({ status: "alive", workspace: h2.root })}\n`,
    stderr: "",
  });
  await h2.call("cadence_research", { goal: "g2", questions: ["q2"] });
  expect(h2.pi.exec).toHaveBeenCalledTimes(1);
  expect(h2.pi.exec.mock.calls[0][1]).not.toContain("--agent-dir");
  await h2.emit("session_shutdown");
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
  await h.send("deliver");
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
    ["cadence_deliver", plan()],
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
    h.call("cadence_step", {
      runId: second.id,
      stepId: first.steps[0].id,
      transcript: true,
    }),
  ).rejects.toThrow(`run ${second.id}`);
  for (const transcript of [true, false]) {
    await h.call("cadence_step", {
      runId: first.id,
      stepId: first.steps[0].id,
      transcript,
    });
    expect(injected.client.workbenchRead).toHaveBeenLastCalledWith(
      transcript
        ? {
            kind: "workflow-transcript",
            id: first.id,
            stepId: first.steps[0].id,
          }
        : {
            kind: "workflow-detail",
            id: first.id,
            stepId: first.steps[0].id,
            page: 1,
          },
    );
    expect(h.last().runId).toBe(second.id);
  }
  await h.emit("session_shutdown");
});

const omittedPlan = () => {
  const { investigations: _omit, ...agreement } = plan();
  return agreement;
};
const batch = { questions: designQuestionsFixture };
const submitDeliver =
  "Submit choices and start implementation (use recommendations for unanswered)";
const submitDiscuss =
  "Submit choices and continue discussion (use recommendations for unanswered)";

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

it("delivers with this send's recorded answers, design choices, preserves design across research, and enforces next: discuss", async () => {
  const h = fileHost();
  await h.start();
  await h.send("choose theme and implement");
  const first = randomUUID(),
    second = randomUUID();
  await research(h, first, null);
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
  ).rejects.toThrow(/Invalid coordinator input: agreement:.*cadence_deliver/);

  // Interactive submission proceeds directly to cadence_deliver.
  h.ctx.ui.select.mockResolvedValueOnce(submitDeliver);
  const selection = await h.call("cadence_design", batch);
  expect(selection.content[0].text).toContain(
    "Proceed straight to cadence_deliver",
  );
  // Follow-up research must NOT consume the submitted design (P1-2).
  await research(h, second);
  expect(h.last().design?.submitted).toBe(true);
  const out = await h.call("cadence_deliver", choicesPlan(h));
  expect(out.content[0].text).toContain("Accepted and started");
  expect(h.deliveredPlan?.investigations).toEqual([first, second]);
  expect(h.deliveredPlan?.outcomes?.[0].choices).toEqual([
    "Where should glass appear? — Frames",
    "Which motion? — Quiet",
  ]);
  expect(h.last().design).toBeUndefined();
  await h.emit("agent_settled");

  // next: "discuss" refuses cadence_deliver cleanly.
  await h.send("let us discuss architecture first");
  h.ctx.ui.select.mockResolvedValueOnce(submitDiscuss);
  const discussed = await h.call("cadence_design", {
    ...batch,
    next: "discuss",
  });
  expect(discussed.content[0].text).toContain("Continue discussing");
  await expect(h.call("cadence_deliver", choicesPlan(h))).rejects.toThrow(
    'next: "discuss"',
  );
  await h.emit("agent_settled");
  // Next user turn requesting implementation clears the earlier discuss-only batch.
  await h.send("ok, implement it now");
  expect(h.last().design).toBeUndefined();
  const afterDiscuss = await h.call("cadence_deliver", omittedPlan());
  expect(afterDiscuss.content[0].text).toContain("Accepted and started");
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
    fs.closeSync(fs.openSync(h.file, "wx"));
    await Promise.resolve();
    expect(accept).not.toHaveBeenCalled();
    unlinkSync(h.file);
    const id = h.manager.appendMessage(message);
    h.replaceFile();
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
    expect(fs.openSync).not.toBe(before);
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

it("the registered knowledge tool sends exactly one canonical lookup or names the bad field without a read", async () => {
  const h = host();
  await h.start();
  const read = injected.client.workbenchRead;
  const investigation = randomUUID();
  read
    .mockClear()
    .mockResolvedValueOnce(
      ok({ kind: "file", path: "project-knowledge", text: "observed" }),
    );
  expect(
    (await h.call("cadence_knowledge", { investigation })).content[0].text,
  ).toBe("observed");
  expect(read.mock.calls).toEqual([
    [{ kind: "project-knowledge", source: { investigation } }],
  ]);
  for (const [args, field] of [
    [{ extra: "", investigation }, "extra"],
    [{ path: "docs.md" }, "path"],
    [{ path: "docs.md", section: "Build" }, "path"],
    [{ path: "package.json", match: "verify" }, "path"],
    [{ checkout: ["node_modules"] }, "checkout"],
    [{ investigation: "bad" }, "investigation"],
    [{ investigation: "" }, "investigation"],
    [{}, "investigation"],
  ] as const) {
    read.mockClear();
    await expect(h.call("cadence_knowledge", args)).rejects.toThrow(field);
    expect(read).not.toHaveBeenCalled();
  }
});

it("native Cadence enables all four readonly tools by default while honoring explicit defaultTools and getAllTools restrictions", async () => {
  const unrestricted = host();
  unrestricted.pi.getAllTools = () =>
    ["read", "grep", "find", "ls", "write", "bash"].map((name) => ({ name }));
  await unrestricted.start();
  expect(unrestricted.active()).toEqual(
    expect.arrayContaining(["read", "grep", "find", "ls"]),
  );
  expect(unrestricted.active()).not.toContain("write");
  expect(unrestricted.active()).not.toContain("bash");
  expect(
    (await unrestricted.emit("tool_call", { toolName: "ls" }))[0],
  ).toBeUndefined();
  await unrestricted.commands.get("cadence").handler("exit", unrestricted.ctx);
  expect(unrestricted.active()).toEqual(["read", "write", "bash"]);
  await unrestricted.emit("session_shutdown");

  const configured = host();
  mkdirSync(join(configured.root, "agent"), { recursive: true });
  writeFileSync(
    join(configured.root, "agent", "settings.json"),
    JSON.stringify({ defaultTools: ["read", "bash"] }),
  );
  configured.pi.getAllTools = () =>
    ["read", "grep", "find", "ls", "bash"].map((name) => ({ name }));
  await configured.start();
  expect(configured.active()).toContain("read");
  expect(configured.active()).not.toContain("grep");
  expect(configured.active()).not.toContain("find");
  expect(configured.active()).not.toContain("ls");
  expect(
    (await configured.emit("tool_call", { toolName: "grep" }))[0]?.block,
  ).toBe(true);
  await configured.emit("session_shutdown");

  const cliLimited = host();
  cliLimited.pi.getAllTools = () => ["read", "write"].map((name) => ({ name }));
  await cliLimited.start();
  expect(cliLimited.active()).toContain("read");
  expect(cliLimited.active()).not.toContain("grep");
  expect(cliLimited.active()).not.toContain("find");
  expect(cliLimited.active()).not.toContain("ls");
  await cliLimited.emit("session_shutdown");
});

it("a running Owner syncs mode and design across CLI and WebUI", async () => {
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
    status: "unavailable",
    epoch: injected.epoch,
  });
  const h = host();
  await h.start();
  expect(
    injected.client.workbenchCommand.mock.calls.some(
      ([c]: any[]) => c.kind === "cadence-mode" && c.enabled === true,
    ),
  ).toBe(true);
  await h.emit("session_shutdown");
});

it("exiting Cadence with a stale owner revision retries disable without re-engaging local tools", async () => {
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
    status: "unavailable",
    epoch: injected.epoch,
  });
  const h = host();
  let remoteRevision = 0;
  let remoteEnabled = false;
  injected.client.workbenchRead.mockImplementation(async (req: any) => {
    if (req.kind === "cadence-conversation")
      return {
        kind: "ok",
        value: {
          kind: "cadence-conversation",
          state: {
            id: req.id,
            enabled: remoteEnabled,
            runs: [],
            revision: remoteRevision,
          },
        },
      };
    return {
      kind: "ok",
      value: {
        kind: "conversation-context",
        conversation: { id: "c", cwd: h.ctx.cwd },
        cwd: h.ctx.cwd,
        changed: false,
      },
    };
  });
  injected.client.workbenchCommand.mockImplementation(async (cmd: any) => {
    if (cmd.kind === "cadence-mode") {
      if (cmd.expectedRevision !== remoteRevision)
        return {
          kind: "error",
          error: {
            code: "stale",
            message: "stale revision",
            effect: "none",
          },
        };
      remoteRevision += 1;
      remoteEnabled = cmd.enabled;
      return {
        kind: "ok",
        value: {
          kind: "cadence-mode",
          state: {
            id: cmd.conversationId,
            enabled: remoteEnabled,
            runs: [],
            revision: remoteRevision,
          },
        },
      };
    }
    return { kind: "ok", value: { kind: "model-selected" } };
  });

  await h.start();
  // Connect & sync revision 1 (enabled: true)
  await h.call("cadence_status", {});
  expect(remoteRevision).toBe(1);
  expect(remoteEnabled).toBe(true);

  // Simulate another update (e.g. workflow run link) bumping owner revision to 2
  remoteRevision = 2;

  await h.commands.get("cadence").handler("exit", h.ctx);
  // Flush microtasks so async pushModeToOwner stale-retry finishes
  await new Promise((r) => setTimeout(r, 20));

  expect(remoteEnabled).toBe(false);
  expect(remoteRevision).toBe(3);
  expect(h.active()).toEqual(["read", "write", "bash"]);
  expect(h.active()).not.toContain("cadence_research");
  await h.emit("session_shutdown");
});

it("cold-start CLI publishes mode and first design to the owner", async () => {
  injected.attach = async (connection) => {
    connection.client = injected.client;
    connection.session = { epoch: injected.epoch };
  };
  const h = host();
  await h.start();
  await h.send("help me choose");
  await h.call("cadence_design", {
    questions: designQuestionsFixture,
    next: "deliver",
  });
  const kinds = injected.client.workbenchCommand.mock.calls.map(
    ([c]: any[]) => c.kind,
  );
  expect(injected.attaches).toBe(1);
  expect(kinds).toContain("cadence-mode");
  expect(kinds).toContain("cadence-design-publish");
  await h.emit("session_shutdown");
});

it("a withdrawn interactive follow-up cannot authorize a foreign extension's identical input", async () => {
  const h = host();
  await h.start();
  await h.send("start");
  await h.followUp("also do this");
  h.withdrawFollowUp();
  await h.emit("input", {
    source: "extension",
    text: "also do this",
    streamingBehavior: "followUp",
  });
  await h.emit("message_start", {
    message: {
      role: "user",
      content: "also do this",
      timestamp: Date.now(),
    },
  });
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "direct user request",
  );
  expect(h.effects).not.toContain("deliver");

  // Also verify a foreign steer jumping ahead of a live interactive follow-up is not authorized.
  await h.followUp("do this");
  await h.emit("input", {
    source: "extension",
    text: "do this",
    streamingBehavior: "steer",
  });
  await h.emit("message_start", {
    message: { role: "user", content: "do this", timestamp: Date.now() },
  });
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
    "direct user request",
  );
  expect(h.effects).not.toContain("deliver");
  await h.emit("session_shutdown");
});

it("re-entering Cadence after a confirmed exit pushes enabled:true instead of reapplying old enabled:false", async () => {
  const h = host();
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
    status: "unavailable",
    epoch: injected.epoch,
  });
  let enabled = false,
    revision = 0;
  const origRead = injected.client.workbenchRead.getMockImplementation();
  const origCmd = injected.client.workbenchCommand.getMockImplementation();
  const ownerState = () => ({
    id: h.ctx.sessionManager.getSessionId(),
    revision,
    enabled,
    head: null,
    runs: [],
  });
  injected.client.workbenchRead.mockImplementation(async (r: any) =>
    r.kind === "cadence-conversation"
      ? ok({ kind: r.kind, state: ownerState() })
      : origRead(r),
  );
  injected.client.workbenchCommand.mockImplementation(async (c: any) => {
    if (c.kind !== "cadence-mode") return origCmd(c);
    if (c.expectedRevision !== revision) return refusal("stale", "none");
    revision += 1;
    enabled = c.enabled;
    return ok({ kind: "cadence-mode", state: ownerState() });
  });
  const flush = () => new Promise((r) => setTimeout(r, 10));

  await h.emit("session_start");
  await flush();
  await h.commands.get("cadence").handler("", h.ctx);
  await flush();
  expect(enabled).toBe(true);

  await h.commands.get("cadence").handler("exit", h.ctx);
  await flush();
  expect(enabled).toBe(false);

  await h.commands.get("cadence").handler("", h.ctx);
  await flush();
  expect(enabled).toBe(true);
  await h.send("implement the change");
  await h.call("cadence_deliver", plan());
  expect(h.effects).toContain("deliver");
  await h.emit("session_shutdown");
});

/** Use the actual shared control record at the native transport boundary. */
function sharedHost() {
  injected.attach = async (connection) => {
    connection.client = injected.client;
    connection.session = { epoch: injected.epoch };
  };
  const h = fileHost();
  const { cadence, caller } = createControlFixture({
    branchContains: (_id, leaf, entry) =>
      !!leaf &&
      (leaf === entry ||
        h.manager.getBranch(leaf).some((item) => item.id === entry)),
  });
  const id = h.manager.getSessionId();
  const state = () => cadence.records.state(id);
  const read = injected.client.workbenchRead.getMockImplementation();
  const command = injected.client.workbenchCommand.getMockImplementation();
  injected.client.workbenchRead.mockImplementation(async (r: any) =>
    r.kind === "cadence-conversation"
      ? ok({ kind: r.kind, state: state() })
      : read(r),
  );
  injected.client.workbenchCommand.mockImplementation(async (c: any) => {
    try {
      if (c.kind === "cadence-mode") return ok(cadence.setMode(c, caller));
      if (c.kind === "cadence-design-publish")
        return ok(cadence.publishDesign(c, caller));
      if (c.kind === "cadence-design-edit")
        return ok(cadence.editDesign(c, caller));
      if (c.kind === "cadence-design-clear")
        return ok(cadence.clearDesign(c, caller));
      if (c.request?.action === "deliver")
        cadence.assertNativeDelivery(
          id,
          c.request.plan,
          c.expectedRevision,
          c.consumedDesign,
          c.request.imageGrant,
        );
    } catch (e) {
      if (e instanceof Error && e.message === "stale")
        return refusal("stale", "none");
      throw e;
    }
    if (c.request?.action === "research")
      cadence.linkAdmittedRun({
        conversationId: id,
        kind: "research",
        runId: c.commandId,
      });
    if (c.request?.action === "deliver")
      cadence.linkAdmittedRun({
        conversationId: id,
        kind: "delivery",
        runId: c.commandId,
        ...(c.consumedDesign ? { consumedDesign: c.consumedDesign } : {}),
        ...(c.dismissedDesign ? { dismissedDesign: c.dismissedDesign } : {}),
      });
    return command(c);
  });
  const mode = (enabled: boolean) =>
    cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: id,
        expectedRevision: state().revision,
        enabled,
      },
      caller,
    );
  return { h, state, cadence, caller, id, mode };
}

it.each([false, true])(
  "another client exiting wins over late attach or same-Send reconnect (connected: %s)",
  async (connected) => {
    const { h, state, mode } = sharedHost();
    await h.start();
    await h.send("implement");
    if (connected)
      await h.call("cadence_research", { goal: "g", questions: ["q"] });
    else mode(true);
    mode(false);
    if (connected)
      await expect(h.call("cadence_deliver", plan())).rejects.toThrow("stale");
    await expect(h.call("cadence_deliver", plan())).rejects.toThrow(
      /off|stale/,
    );
    expect(state().enabled).toBe(false);
    expect(h.effects).not.toContain("deliver");
    await h.emit("session_shutdown");
  },
);

it("research cannot give an old Send the revision of a new discussion submission", async () => {
  const { h, state, id, cadence, caller } = sharedHost();
  await h.start();
  await h.send("implement");
  const investigate = () =>
    h.call("cadence_research", { goal: "g", questions: ["q"] });
  await investigate();
  const design = newDesign(randomUUID(), { ...batch, next: "discuss" });
  cadence.publishDesign(
    {
      kind: "cadence-design-publish",
      conversationId: id,
      commandId: randomUUID(),
      expectedRevision: state().revision,
      design,
    },
    caller,
  );
  cadence.editDesign(
    {
      kind: "cadence-design-edit",
      conversationId: id,
      commandId: randomUUID(),
      revision: state().revision,
      designId: design.id,
      answers: [],
      submit: true,
    },
    caller,
  );
  await investigate();
  await expect(h.call("cadence_deliver", plan())).rejects.toThrow("stale");
  expect(state().design?.next).toBe("discuss");
  expect(h.effects).toEqual(["research", "research"]);
  await h.emit("session_shutdown");
});

it("waits for the exact recommendation submission and never rebases a stale choice onto a newer answer", async () => {
  const { h, state, id, cadence, caller } = sharedHost();
  await h.start();
  await h.send("choose");
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  const design = state().design!;
  cadence.editDesign(
    {
      kind: "cadence-design-edit",
      conversationId: id,
      commandId: randomUUID(),
      revision: state().revision,
      designId: design.id,
      answers: [{ question: "motion", option: "strong" }],
      head: h.manager.getLeafId(),
      submit: true,
    },
    caller,
  );
  const transport = injected.client.workbenchCommand.getMockImplementation();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  injected.client.workbenchCommand.mockImplementation(async (c: any) => {
    const reply = await transport(c);
    if (c.kind === "cadence-design-edit") await delayed;
    return reply;
  });
  await h.send("按你推荐的来");
  const delivery = h.call("cadence_deliver", designPlan());
  release();
  await expect(delivery).rejects.toThrow("stale");
  expect(
    injected.client.workbenchCommand.mock.calls.some(
      ([c]: any[]) => c.request?.action === "deliver",
    ),
  ).toBe(false);
  expect(state().design?.answers).toContainEqual({
    question: "motion",
    option: "strong",
  });
  await h.emit("session_shutdown");
});

it("anchors a native design to its Pi branch during offline and connected restore", async () => {
  const { h, state, id } = sharedHost();
  await h.start();
  const base = h.manager.getLeafId()!;
  await h.send("choose on A");
  const leaf = h.manager.getLeafId();
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  expect(state().design?.anchor).toEqual({ session: id, entry: leaf });
  saveOfflineState(h.root, id, state());
  h.manager.branch(base);
  await h.emit("session_tree");
  const status = async () =>
    (await h.call("cadence_status", {})).content[0].text;
  expect(await status()).toContain("No active design");
  await h.send("按你推荐的来");
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  expect(await status()).not.toContain("Active design:");
  expect(state().design?.submitted).toBe(false);
  await h.emit("session_shutdown");
});

function saveOfflineState(
  root: string,
  id: string,
  state: CadenceConversation,
) {
  const coord = new ServiceCoordination(root);
  coord.files.create(
    join(coord.directory, "conversations-v1", "control-links", `${id}.json`),
    JSON.stringify({
      schema: "cadence-conversation-control/1",
      conversationId: id,
    }),
  );
  coord.files.create(
    join(coord.directory, "conversation-workflows-v1", id, "state.json"),
    JSON.stringify({
      schema: "cadence-conversation-workflow/1",
      state,
    }),
  );
}

it("can submit the original branch's saved choices after offline resume and its own research", async () => {
  const { h, id, state } = sharedHost();
  await h.start();
  await h.send("choose");
  await h.call("cadence_design", batch);
  await h.emit("agent_settled");
  saveOfflineState(h.root, id, state());
  await h.reopen("quit", "resume");
  await h.send("按你推荐的来");
  await h.call("cadence_research", { goal: "g", questions: ["q"] });
  await h.call("cadence_deliver", designPlan());
  expect(h.effects).toEqual(["research", "deliver"]);
  expect(h.deliveredPlan?.outcomes?.[0].choices).toContain(
    "Which motion? — Quiet",
  );
  await h.emit("session_shutdown");
});

it("withdrawn recommendations never submit a shared draft or authorize a foreign follow-up", async () => {
  const { h, state } = sharedHost();
  await h.start();
  await h.send("choose");
  await h.call("cadence_design", batch);
  const before = state();
  const text = "按你推荐的来";
  await h.followUp(text);
  h.withdrawFollowUp();
  await h.emit("input", {
    source: "extension",
    text,
    streamingBehavior: "followUp",
  });
  await h.emit("message_start", {
    message: { role: "user", content: text, timestamp: Date.now() },
  });
  await expect(h.call("cadence_deliver", designPlan())).rejects.toThrow(
    "direct user request",
  );
  expect(state()).toEqual(before);
  await h.emit("session_shutdown");
});

it("clears a submitted discuss Design on Owner when Pi moves on, both connected and after offline resume", async () => {
  // 1. Connected: next normal message clears Owner state.design via cadence-design-clear.
  const connected = sharedHost();
  await connected.h.start();
  await connected.h.send("let us discuss architecture");
  connected.h.ctx.ui.select.mockResolvedValueOnce(submitDiscuss);
  await connected.h.call("cadence_design", { ...batch, next: "discuss" });
  expect(connected.state().design?.submitted).toBe(true);
  expect(connected.state().design?.next).toBe("discuss");
  await connected.h.emit("agent_settled");

  await connected.h.send("looks good, implement it now");
  await connected.h.call("cadence_deliver", plan());
  expect(connected.state().design).toBeUndefined();
  expect(connected.h.effects).toEqual(["deliver"]);
  await connected.h.emit("session_shutdown");

  // 2. Offline resume: next message does not start Owner, and subsequent deliver clears via dismissedDesign.
  const offline = sharedHost();
  await offline.h.start();
  await offline.h.send("discuss offline");
  offline.h.ctx.ui.select.mockResolvedValueOnce(submitDiscuss);
  await offline.h.call("cadence_design", { ...batch, next: "discuss" });
  await offline.h.emit("agent_settled");
  saveOfflineState(offline.h.root, offline.id, offline.state());
  await offline.h.reopen("quit", "resume");
  await offline.h.send("now deliver it");
  await offline.h.call("cadence_deliver", plan());
  expect(offline.state().design).toBeUndefined();
  expect(offline.h.effects).toEqual(["deliver"]);
  await offline.h.emit("session_shutdown");
});

it("carries a native Send's image authorization through deferred /cadence design(deliver) and never leaks to later plain turns", async () => {
  const marker = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const imageModel = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };
  const submitDeliver =
    "Submit choices and start implementation (use recommendations for unanswered)";
  const revokeLabel =
    "Remove image authorization (codex/gpt-image-2.6-sunburst)";

  const deferredCase = sharedHost();
  await deferredCase.h.start();
  await deferredCase.h.send(`   ${marker}\n请生成美术资产`);
  // User closes dialog without submitting -> draft stays saved with imageGrant.
  deferredCase.h.ctx.ui.select.mockResolvedValueOnce(undefined);
  await deferredCase.h.call("cadence_design", batch);
  const saved = deferredCase.state().design!;
  expect(saved.imageGrant?.imageModel).toEqual(imageModel);
  await deferredCase.h.emit("agent_settled");

  // User runs /cadence design, sees Image authorization in dialog title, and submits.
  let seenTitle = "";
  let seenOptions: string[] = [];
  deferredCase.h.ctx.ui.select.mockImplementationOnce(
    async (title: string, options: string[]) => {
      seenTitle = title;
      seenOptions = options;
      return submitDeliver;
    },
  );
  let dispatched: Promise<void> | undefined;
  deferredCase.h.pi.sendUserMessage = (text: string) => {
    dispatched = deferredCase.h.send(text, "extension");
  };
  await deferredCase.h.commands
    .get("cadence")
    .handler("design", deferredCase.h.ctx);
  await dispatched;
  expect(seenTitle).toContain(
    "Image authorization: codex/gpt-image-2.6-sunburst (openai-images)",
  );
  expect(seenOptions).toContain(revokeLabel);

  await deferredCase.h.call("cadence_deliver", designPlan());
  const delivered = deferredCase.h.deliveries[0];
  expect(delivered.imageGrant?.imageModel).toEqual(imageModel);
  expect(delivered.imageGrant?.design?.id).toBe(saved.id);
  expect(delivered.commandId).toBe(
    deriveDeliveryRunId(delivered.imageGrant!.sendId),
  );
  expect(deferredCase.state().design).toBeUndefined();
  await deferredCase.h.emit("agent_settled");

  // Negative: subsequent plain message (even forging marker in goal) gets NO imageGrant.
  await deferredCase.h.send("ordinary follow-up");
  await deferredCase.h.call("cadence_deliver", { ...plan(), goal: marker });
  expect(deferredCase.h.deliveries[1].imageGrant).toBeUndefined();
  await deferredCase.h.emit("session_shutdown");
});

it("revokes native image authorization inside inline cadence_design before delivery", async () => {
  const marker = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const submitDeliver =
    "Submit choices and start implementation (use recommendations for unanswered)";
  const revokeLabel =
    "Remove image authorization (codex/gpt-image-2.6-sunburst)";

  const revokedCase = sharedHost();
  await revokedCase.h.start();
  await revokedCase.h.send(`${marker}\nInline design then revoke`);
  revokedCase.h.ctx.ui.select
    .mockResolvedValueOnce(revokeLabel)
    .mockResolvedValueOnce(submitDeliver);
  await revokedCase.h.call("cadence_design", batch);
  expect(revokedCase.state().design?.imageGrant).toBeUndefined();
  await revokedCase.h.call("cadence_deliver", designPlan());
  expect(revokedCase.h.deliveries[0].imageGrant).toBeUndefined();
  await revokedCase.h.emit("session_shutdown");
});

it("drops native image authorization on next: discuss and on ordinary messages after unsubmitted deliver designs", async () => {
  const marker = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const imageModel = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };

  const negativeCase = sharedHost();
  await negativeCase.h.start();
  await negativeCase.h.send(`${marker}\nDiscuss only`);
  negativeCase.h.ctx.ui.select.mockResolvedValueOnce(submitDiscuss);
  await negativeCase.h.call("cadence_design", { ...batch, next: "discuss" });
  expect(negativeCase.state().design?.imageGrant).toBeUndefined();
  await negativeCase.h.emit("agent_settled");

  await negativeCase.h.send(`${marker}\nDeliver design later ignored`);
  negativeCase.h.ctx.ui.select.mockResolvedValueOnce(undefined);
  await negativeCase.h.call("cadence_design", batch);
  expect(negativeCase.state().design?.imageGrant?.imageModel).toEqual(
    imageModel,
  );
  await negativeCase.h.emit("agent_settled");

  // New plain message strips stale imageGrant locally and on Owner.
  await negativeCase.h.send("changed my mind, no images");
  await negativeCase.h.emit("agent_settled");
  expect(negativeCase.state().design?.imageGrant).toBeUndefined();
  await negativeCase.h.send("按你推荐的来");
  await negativeCase.h.call("cadence_deliver", designPlan());
  expect(negativeCase.h.deliveries[0].imageGrant).toBeUndefined();
  await negativeCase.h.emit("session_shutdown");
});

it("grants explicit current-Send [cadence-image] when delivering an earlier submitted design without imageGrant", async () => {
  const markerB = "[cadence-image openai/gpt-image-1 openai-images]";
  const modelB = {
    provider: "openai",
    model: "gpt-image-1",
    api: "openai-images",
  };
  const submitDeliver =
    "Submit choices and start implementation (use recommendations for unanswered)";

  const withoutPriorGrant = sharedHost();
  await withoutPriorGrant.h.start();
  await withoutPriorGrant.h.send("先确认设计方案");
  withoutPriorGrant.h.ctx.ui.select.mockResolvedValueOnce(submitDeliver);
  await withoutPriorGrant.h.call("cadence_design", batch);
  expect(withoutPriorGrant.state().design?.submitted).toBe(true);
  expect(withoutPriorGrant.state().design?.imageGrant).toBeUndefined();
  await withoutPriorGrant.h.emit("agent_settled");

  await withoutPriorGrant.h.send(`${markerB}\n加上图片授权直接开始交付`);
  await withoutPriorGrant.h.call("cadence_deliver", designPlan());
  const delivered1 = withoutPriorGrant.h.deliveries[0];
  expect(delivered1.imageGrant?.imageModel).toEqual(modelB);
  expect(delivered1.imageGrant?.design).toBeUndefined();
  expect(delivered1.commandId).toBe(
    deriveDeliveryRunId(delivered1.imageGrant!.sendId),
  );
  expect(withoutPriorGrant.state().design).toBeUndefined();
  await withoutPriorGrant.h.emit("session_shutdown");
});

it("replaces a stale submitted design imageGrant with an explicit current-Send [cadence-image] directive", async () => {
  const markerA = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const modelA = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };
  const markerB = "[cadence-image openai/gpt-image-1 openai-images]";
  const modelB = {
    provider: "openai",
    model: "gpt-image-1",
    api: "openai-images",
  };
  const submitDeliver =
    "Submit choices and start implementation (use recommendations for unanswered)";

  const replacingPriorGrant = sharedHost();
  await replacingPriorGrant.h.start();
  await replacingPriorGrant.h.send(`${markerA}\n先确认设计方案`);
  replacingPriorGrant.h.ctx.ui.select.mockResolvedValueOnce(submitDeliver);
  await replacingPriorGrant.h.call("cadence_design", batch);
  expect(replacingPriorGrant.state().design?.submitted).toBe(true);
  expect(replacingPriorGrant.state().design?.imageGrant?.imageModel).toEqual(
    modelA,
  );
  await replacingPriorGrant.h.emit("agent_settled");

  await replacingPriorGrant.h.send(`${markerB}\n改用新图像模型继续交付`);
  await replacingPriorGrant.h.call("cadence_deliver", designPlan());
  const delivered2 = replacingPriorGrant.h.deliveries[0];
  expect(delivered2.imageGrant?.imageModel).toEqual(modelB);
  expect(delivered2.imageGrant?.design).toBeUndefined();
  expect(delivered2.commandId).toBe(
    deriveDeliveryRunId(delivered2.imageGrant!.sendId),
  );
  expect(replacingPriorGrant.state().design).toBeUndefined();
  await replacingPriorGrant.h.emit("session_shutdown");
});

it("preserves the current Send's image authorization when inline cadence_design submits without revoking", async () => {
  const markerA = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const modelA = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };
  const submitDeliver =
    "Submit choices and start implementation (use recommendations for unanswered)";

  const inlineDirect = sharedHost();
  await inlineDirect.h.start();
  await inlineDirect.h.send(`${markerA}\n行内提交直接交付`);
  inlineDirect.h.ctx.ui.select.mockResolvedValueOnce(submitDeliver);
  await inlineDirect.h.call("cadence_design", batch);
  await inlineDirect.h.call("cadence_deliver", designPlan());
  const delivered3 = inlineDirect.h.deliveries[0];
  expect(delivered3.imageGrant?.imageModel).toEqual(modelA);
  expect(delivered3.commandId).toBe(
    deriveDeliveryRunId(delivered3.imageGrant!.sendId),
  );
  expect(inlineDirect.state().design).toBeUndefined();
  await inlineDirect.h.emit("session_shutdown");
});
