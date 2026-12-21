// Independent Sends and messages sent into a running reply: admission, hand-over,
// withdrawal, settlement and what a read shows. The SDK worker is replaced by
// a stand-in that takes the owner's messages and writes the session as Pi and
// the worker's boundaries would. The real worker and owner are
// `worker-inputs` and `service-conversation-inputs`.
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import * as identity from "../src/conversation-identity.ts";
import { WRITER_PIN, type WriterDelivery } from "../src/coordinator-tools.ts";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import { decodeActivity } from "../src/service/contracts/activity.ts";
import { ContractError } from "../src/service/contracts/core.ts";
import {
  designSummary,
  reviseDesign,
  submittedChoices,
} from "../src/service/contracts/design.ts";
import {
  decodeWorkbenchResult,
  RUN_INPUTS,
  WAITING_INPUTS,
  type WorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../src/service/contracts/workflow.ts";
import {
  NOT_DELIVERED,
  UNOBSERVED,
  WITHDRAWN,
} from "../src/service/conversation-records.ts";
import {
  ConversationText,
  textReference,
} from "../src/service/conversation-text.ts";
import type { ConversationControl } from "../src/service/conversations.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { ServiceOwner } from "../src/service/owner.ts";
import { Workbench } from "../src/service/workbench.ts";
import { UnacceptedConversationCommand } from "../src/service/workbench-send-refusal.ts";
import { BROWSER_COMMAND_ENTRY } from "../src/session-entries.ts";
import {
  type launchConversation,
  runProcess,
  type WorkerInput,
} from "../src/subagent-process.ts";
import type { RunResult } from "../src/task-types.ts";
import {
  type CaptureFrame,
  decodeWorkerPublicRequest,
  type NativeSettlement,
} from "../src/worker-public.ts";
import { uploadMessage } from "../web/src/client/conversation-send.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { coverage, deferred } from "./helpers/service-http-fixture.ts";
import { designPlan, plan } from "./helpers/workflow-plan.ts";

type Launch = typeof launchConversation;
const child = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("../src/subagent-process.ts", async (original) => ({
  ...(await original<typeof import("../src/subagent-process.ts")>()),
  launchConversation: child.launch,
}));
// The fixture directory stands for a checkout root without running Git.
vi.mock("../src/workspace.ts", async (original) => ({
  ...(await original<typeof import("../src/workspace.ts")>()),
  resolveWorkspace: (cwd: string) => ({ root: cwd, cwd }),
}));

/** The worker's side of one launch. */
class Standin {
  /** What the owner handed over, in order. */
  readonly received: WorkerInput[] = [];
  readonly result: Promise<RunResult>;
  closeOnAbort = true;
  private connected = true;
  private close!: (result: RunResult) => void;
  private readonly file: string;
  private pinnedCommand?: string;
  private creating?: number;
  private proof?: identity.SessionFileProof;
  writerTransport = (writer: WriterDelivery): WriterDelivery | undefined =>
    writer;
  private leaf: string | null;
  private written = 0;
  private delivery?: { commandId: string; userId: string; run?: string };
  /** Entry ids stay unique when a later run continues the same session. */
  private readonly prefix = randomUUID().slice(0, 4);
  constructor(
    session: Parameters<Launch>[1]["session"],
    readonly signal: AbortSignal,
    private readonly options: Parameters<Launch>[3],
    cwd: string,
  ) {
    this.result = new Promise((resolve) => {
      this.close = resolve;
    });
    this.leaf = session.head;
    this.file =
      session.file ??
      join(session.dir, `2026-11-02T00-00-00-000Z_${session.id}.jsonl`);
    if (session.file === null) {
      mkdirSync(session.dir, { recursive: true });
      if (options.onCoordinator) this.creating = openSync(this.file, "wx");
      writeFileSync(
        this.creating ?? this.file,
        `${JSON.stringify({ type: "session", version: 3, id: session.id, timestamp: new Date(0).toISOString(), cwd })}\n`,
      );
    }
    options.inputs?.open((message) => {
      if (this.connected) this.received.push(message);
      return this.connected;
    });
    // Cancel and Stop reach the real worker as a signal; it closes canceled.
    signal.addEventListener("abort", () => {
      if (this.closeOnAbort) this.end("canceled");
    });
  }
  private append(entry: Record<string, unknown>, entryId?: string): string {
    this.written++;
    const id =
      entryId ?? `${this.prefix}${this.written.toString(16).padStart(4, "0")}`;
    appendFileSync(
      this.creating ?? this.file,
      `${JSON.stringify({ ...entry, id, parentId: this.leaf, timestamp: new Date(1_800_000_000_000 + this.written).toISOString() })}\n`,
    );
    this.leaf = id;
    return id;
  }
  private frame(kind: "ready" | "final") {
    this.options.onFrame({ event: { kind } } as unknown as CaptureFrame, []);
  }
  ready() {
    this.frame("ready");
  }
  /** Pi writes a message of `command` and its reply; the worker marks both.
   * `run` names the reply a message was sent into. */
  turn(
    command: string,
    text: string,
    run?: string,
    stopReason: "stop" | "toolUse" | "error" | "aborted" | null = "stop",
    observeDelivery?: (file: string, frame: () => void) => void,
    userId?: string,
  ) {
    const boundary = (userId: string) =>
      this.append({
        type: "custom",
        customType: BROWSER_COMMAND_ENTRY,
        data: { commandId: command, userId, ...(run ? { run } : {}) },
      });
    const user = this.append(
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text }] },
      },
      userId,
    );
    this.delivery = {
      commandId: command,
      userId: user,
      ...(run ? { run } : {}),
    };
    boundary(user);
    if (this.creating !== undefined) {
      this.proof = identity.writerFileProof(
        this.file,
        this.creating,
        identity.sessionFileSource,
      );
      closeSync(this.creating);
      this.creating = undefined;
    }
    const messageEnd = () =>
      this.options.onFrame(
        {
          protocol: 2,
          childRunId: command,
          workerSeq: this.written,
          observedMs: 1,
          event: {
            kind: "message-end",
            messageId: randomUUID(),
            finalDetailId: null,
            finalBlockCount: 0,
            stopReason: "unknown",
          },
        },
        [],
      );
    if (observeDelivery) observeDelivery(this.file, messageEnd);
    else messageEnd();
    if (stopReason) {
      this.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `Reply to ${text}` }],
          stopReason,
          ...(stopReason === "error"
            ? { errorMessage: "provider said no" }
            : {}),
        },
      });
      boundary(user);
      messageEnd();
    }
    return user;
  }
  async tool(name: string, args: unknown, recordDesign = true) {
    const writer =
      this.delivery &&
      this.writerTransport({
        source: this.proof?.key ?? null,
        run: this.delivery.run ?? this.delivery.commandId,
        command: this.delivery.commandId,
        user: this.delivery.userId,
      });
    if (
      writer &&
      this.proof?.release &&
      this.pinnedCommand !== writer.command
    ) {
      const pinned = await this.options.onCoordinator!(
        WRITER_PIN,
        {},
        this.signal,
        writer,
      );
      if (pinned === true) this.pinnedCommand = writer.command;
    }
    const reply = (await this.options.onCoordinator!(
      name,
      args,
      this.signal,
      writer,
    )) as Record<string, unknown>;
    if (
      recordDesign &&
      name === "cadence_design" &&
      typeof reply.designId === "string"
    )
      this.designResult(reply);
    return reply;
  }
  planResult(text: string, isError = false) {
    this.append({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "cadence_plan",
        toolCallId: randomUUID(),
        isError,
        content: [{ type: "text", text }],
      },
    });
    this.append({
      type: "custom",
      customType: BROWSER_COMMAND_ENTRY,
      data: this.delivery,
    });
  }
  designResult(reply: Record<string, unknown>, isError = false) {
    this.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: randomUUID(),
        toolName: "cadence_design",
        isError,
        details: { designId: reply.designId },
        content: [{ type: "text", text: JSON.stringify(reply) }],
      },
    });
    this.append({
      type: "custom",
      customType: BROWSER_COMMAND_ENTRY,
      data: this.delivery,
    });
  }
  branchFrom(parent: string) {
    this.leaf = parent;
    return this.append({ type: "branch_summary", summary: "another branch" });
  }
  /** The terminal writes into the same session meanwhile. */
  terminal(text: string) {
    return this.append({
      type: "message",
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }
  /** The worker's answer to a withdrawal the owner asked for. */
  withdrawn(removed: boolean) {
    const asked = this.received.at(-1);
    if (asked?.kind !== "input-cancel") throw Error("no withdrawal asked");
    this.options.inputs?.withdrawn(asked.id, removed);
  }
  end(outcome: RunResult["outcome"] = "completed") {
    if (!this.connected) return;
    this.connected = false;
    if (this.creating !== undefined) closeSync(this.creating);
    this.proof?.release?.();
    if (outcome === "completed") this.frame("final");
    const closed = outcome !== "unknown";
    this.options.onNative({
      outcome,
      closure: closed ? "direct-child-closed" : "unconfirmed",
      exitCode: outcome === "completed" ? 0 : closed ? 1 : null,
      signal: null,
      durationMs: 1,
      stdin: "delivered",
      final: outcome === "completed" ? "valid" : "missing",
      cleanup: outcome === "completed" ? "settled" : "unconfirmed",
      capture: {
        observed: "complete",
        source: "complete",
        redacted: false,
        omissions: [],
      },
    } as NativeSettlement);
    this.close({
      outcome,
      closed,
      exitCode: outcome === "completed" ? 0 : closed ? 1 : null,
      signal: null,
      durationMs: 1,
      text: "",
      output: "",
      truncated: false,
    });
  }
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const code = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    return error instanceof ContractError ? error.code : String(error);
  }
  return "ok";
};

function fixture(root = mkdtempSync(join(tmpdir(), "conversation-input-"))) {
  const cwd = join(root, "project"),
    agentDir = join(root, "agent");
  for (const path of [cwd, agentDir])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const coordination = new ServiceCoordination(cwd, join(root, "state"));
  mkdirSync(coordination.directory, { recursive: true, mode: 0o700 });
  const epoch = randomUUID();
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const selected = {
    sourceSelectionId: randomUUID(),
    provider: "fixture",
    model: "fixed",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  const owner = new ServiceOwner(
    { assert() {}, registration: { epoch }, phase() {}, release() {} } as never,
    {
      quiesce() {},
      flush: async () => ({
        status: "committed",
        batch: {
          committedSeq: "1",
          details: [],
          ownerDetails: [],
          coverage: { ...coverage, omissions: [] },
        },
      }),
      closeListener: async () => {},
    },
  );
  const originals = vi.spyOn(owner, "trackConversation");
  const gate = new CheckoutGate(owner);
  owner.registerRuntime(() => gate.closeAdmission(), {
    assertQuiescent: () => gate.assertQuiescent(),
  });
  const prepared = { status: "prepared", prepared: {} };
  const preparedRequests: {
    instructions: string;
    context: string;
    role: { role: string; sha256: string };
    prompt: string;
  }[] = [];
  const prepareTracked = vi.fn((options?: { request?: any }) => {
    if (options?.request) preparedRequests.push(options.request);
    return {
      settled: Promise.resolve(),
      result: Promise.resolve(prepared),
    };
  });
  let secrets: string[] = [];
  const workbench = new Workbench({
    coordination,
    owner,
    models: {
      assertCurrent() {},
      workerSettings: () => undefined,
      catalog: () => ({ entries: [] }),
      prepareTracked,
    } as never,
    choice: { snapshot: () => ({ version, selected }) } as never,
    gate,
    agentDir,
    cwd,
    projectsEnabled: false,
    hostUrl: new URL("../src/service-host.mjs", import.meta.url),
    secrets: () => secrets,
  });
  const conversations = workbench.conversations;
  const launches = new Map<string, (worker: Standin) => void>();
  child.launch.mockImplementation(((
    _prepared,
    conversation,
    signal,
    options,
  ) => {
    const worker = new Standin(conversation.session, signal, options, cwd);
    launches.get(conversation.session.id)?.(worker);
    return worker.result;
  }) satisfies Launch);
  const records = conversations.records;
  const message = (
    conversationId: string,
    text = "Start",
    head: string | null = null,
  ) => ({
    kind: "send" as const,
    commandId: randomUUID(),
    conversationId,
    head,
    text,
    model: version,
  });
  return {
    root,
    conversations,
    records,
    owner,
    epoch,
    workbench,
    gate,
    preparedRequests,
    holdPreparation() {
      const entered = deferred(),
        allow = deferred();
      prepareTracked.mockImplementationOnce(() => {
        entered.resolve();
        return {
          result: allow.promise.then(() => prepared),
          settled: allow.promise,
        };
      });
      return { entered: entered.promise, release: allow.resolve };
    },
    holdSettlement(settled: Promise<void>) {
      prepareTracked.mockReturnValueOnce({
        result: Promise.resolve(prepared),
        settled,
      });
    },
    message,
    get settled() {
      return originals.mock.calls.map(([original]) => original);
    },
    secrets(value: string[]) {
      secrets = value;
    },
    /** A Send whose worker has started; `control` makes it a coordinator's. */
    async start(
      conversationId: string = randomUUID(),
      text = "Start",
      head: string | null = null,
      control?: ConversationControl,
    ) {
      const command = message(conversationId, text, head);
      const launched = deferred<Standin>();
      launches.set(conversationId, launched.resolve);
      try {
        if (control) conversations.send(command, control);
        else await workbench.command(command);
        return {
          conversationId,
          commandId: command.commandId,
          worker: await launched.promise,
        };
      } finally {
        launches.delete(conversationId);
      }
    },
    async coordinator(
      conversationId: string,
      head: string | null,
      text: string,
      intent?: "design",
      observeDelivery?: Parameters<Standin["turn"]>[4],
      stopReason: Parameters<Standin["turn"]>[3] = "toolUse",
    ) {
      const command = message(conversationId, text, head);
      const state = workbench.cadence.records.state(conversationId);
      const launch = deferred<Standin>();
      launches.set(conversationId, launch.resolve);
      await workbench.command({
        ...command,
        kind: "cadence-send",
        revision: state.revision,
        intent: intent ?? (state.enabled ? "message" : "enter"),
      });
      const worker = await launch.promise;
      launches.delete(conversationId);
      worker.ready();
      const user = worker.turn(
        command.commandId,
        text,
        undefined,
        stopReason,
        observeDelivery,
      );
      return { ...command, worker, user };
    },
    input(
      run: { conversationId: string; commandId: string },
      mode: "steer" | "queue",
      text: string,
      change: {
        commandId?: string;
        epoch?: string;
        coordinator?: boolean;
      } = {},
    ) {
      const commandId = change.commandId ?? randomUUID();
      conversations.input(
        {
          kind: "conversation-input",
          commandId,
          conversationId: run.conversationId,
          turnId: run.commandId,
          epoch: change.epoch ?? epoch,
          mode,
          text,
        },
        change.coordinator ?? false,
      );
      return commandId;
    },
    withdraw(
      run: { conversationId: string; commandId: string },
      inputId: string,
    ) {
      return conversations.cancelInput({
        kind: "conversation-input-cancel",
        commandId: randomUUID(),
        conversationId: run.conversationId,
        turnId: run.commandId,
        epoch,
        inputId,
      });
    },
    head(id: string, leaf: string | null = null) {
      const head = decodeWorkbenchResult(records.conversation(id, leaf, null));
      if (head.kind !== "conversation") throw Error("head");
      return head;
    },
    steps(id: string, leaf: string | null, ordinal: number) {
      const read = decodeWorkbenchResult(
        records.turnSteps(id, leaf, ordinal, null),
      );
      if (read.kind !== "conversation-turn") throw Error("turn");
      return read;
    },
    state: (commandId: string) => records.state(commandId),
  };
}
beforeEach(() => {
  child.launch.mockReset();
});

it("two sessions run independently even while a workflow holds the checkout", async () => {
  const f = fixture();
  const a = await f.start();
  a.worker.ready();
  a.worker.turn(a.commandId, "Start", undefined, null);
  // The same gate the workbench supplies to workflows. A's worker is still
  // open: it neither holds this permit nor waits for it to make progress.
  const permit = await f.gate.acquire(
    f.root,
    randomUUID(),
    new AbortController().signal,
  );
  const auth = f.holdPreparation();
  const id = randomUUID();
  const launchB = f.start(id, "Run B");
  const [commandId] = f.records.index(id).commands;
  const state = () => f.records.read(f.records.path(commandId, "state.json"));
  // First durable state, before run()'s first microtask.
  expect(state()).toMatchObject({ status: "starting", user: null });
  await auth.entered;
  expect(state()).toMatchObject({ status: "starting" });
  const live = {
    commandId,
    epoch: f.epoch,
    startedAt: f.records.accepted(commandId)?.at,
  };
  expect(
    decodeWorkbenchResult(
      await f.workbench.read({ kind: "conversation-active" }),
    ),
  ).toMatchObject({
    entries: expect.arrayContaining([
      expect.objectContaining({ id, status: "starting", live }),
    ]),
  });
  expect(f.head(id)).toMatchObject({
    summary: { status: "starting", live },
    turns: 1,
  });
  const view = f.steps(id, null, 0);
  expect(view).toMatchObject({
    turn: { id: commandId, status: "starting" },
    steps: [{ role: "user", text: "Run B" }],
  });
  expect(view.turn).not.toHaveProperty("activity");
  expect(f.workbench.activity().map(decodeActivity)).toMatchObject([
    { id: a.commandId, phase: "running" },
    { id: commandId, phase: "starting" },
  ]);
  expect(f.records.latestRun(id)?.settled).toBe(false);
  expect(child.launch).toHaveBeenCalledTimes(1);
  auth.release();
  const b = await launchB;
  expect(state()).toMatchObject({ status: "running" });
  b.worker.ready();
  const user = b.worker.turn(b.commandId, "Run B");
  b.worker.end();
  expect(await f.settled[1]).toEqual({ status: "settled" });
  expect(state()).toMatchObject({ status: "completed", user });
  expect(f.head(a.conversationId)).toMatchObject({
    summary: { status: "running", live: { commandId: a.commandId } },
  });
  permit.assertHeld();
  permit.release();
  a.worker.end();
  await f.settled[0];
});

it("cancel targets just its session, including while its worker is still starting", async () => {
  const f = fixture(),
    a = await f.start();
  const auth = f.holdPreparation();
  const starting = f.message(randomUUID());
  f.workbench.command(starting);
  await auth.entered;
  f.conversations.interrupt(
    starting.conversationId,
    starting.commandId,
    f.epoch,
  );
  expect(f.workbench.activity().at(-1)?.phase).toBe("stopping");
  auth.release();
  await f.settled[1];
  expect(child.launch).toHaveBeenCalledTimes(1);
  expect(f.state(starting.commandId)).toMatchObject({ status: "canceled" });

  const b = await f.start();
  f.conversations.interrupt(b.conversationId, b.commandId, f.epoch);
  await f.settled[2];
  expect(b.worker.signal.aborted).toBe(true);
  expect(f.state(b.commandId)).toMatchObject({ status: "canceled" });
  expect(a.worker.signal.aborted).toBe(false);
  a.worker.turn(a.commandId, "Start");
  a.worker.end();
  await f.settled[0];
  expect(f.state(a.commandId).status).toBe("completed");
});

it("one live run per session refuses a second Send there; other sessions are never refused for how many are live", async () => {
  const f = fixture();
  const refused = async (id: string, code: string) => {
    const command = f.message(id);
    const attempt = Promise.resolve().then(() => f.workbench.command(command));
    await expect(attempt).rejects.toBeInstanceOf(UnacceptedConversationCommand);
    await expect(attempt).rejects.toMatchObject({ code });
    expect(f.conversations.attempted(id, command.commandId)).toBe(false);
  };
  const first = await f.start();
  await refused(first.conversationId, "conflict");
  const rest = await Promise.all(Array.from({ length: 19 }, () => f.start()));
  expect(f.owner.acceptedPending).toBe(20);
  // Still only one live run in the first session.
  await refused(first.conversationId, "conflict");
  for (const run of [first, ...rest]) run.worker.end();
  await f.owner.idle();
  expect(f.settled).toHaveLength(20);
  expect(child.launch).toHaveBeenCalledTimes(20);
});

it.each(["A's auth settlement", "B's native close"] as const)(
  "owner Stop signals both workers and joins both originals when %s comes first",
  async (first) => {
    const f = fixture();
    const auth = deferred();
    f.holdSettlement(auth.promise);
    const a = await f.start(),
      b = await f.start();
    b.worker.closeOnAbort = false; // stop requested is not original native close
    const [originalA, originalB] = f.settled;
    const aSettled = vi.fn(),
      stopFinished = vi.fn();
    void originalA.then(aSettled);
    const stop = f.owner.stop();
    void stop.then(stopFinished);
    for (const run of [a, b])
      expect(run.worker.signal.reason).toMatchObject({
        source: "service",
        reason: "stop",
        target: run.commandId,
      });
    expect(f.owner.acceptedPending).toBe(2);
    expect(await a.worker.result).toMatchObject({
      closed: true,
      outcome: "canceled",
    });

    if (first === "A's auth settlement") {
      auth.resolve();
      await originalA;
    } else {
      b.worker.end("canceled");
      await originalB;
    }
    await turn(); // let owner accounting observe the released original
    expect(aSettled).toHaveBeenCalledTimes(
      first === "A's auth settlement" ? 1 : 0,
    );
    expect(stopFinished).not.toHaveBeenCalled();
    expect(f.owner.state).toBe("stopping");
    expect(f.owner.acceptedPending).toBe(1);

    if (first === "A's auth settlement") b.worker.end("canceled");
    else auth.resolve();
    expect(await stop).toMatchObject({
      state: "stopped",
      settlement: "known",
      pending: { process: 0, auth: 0, storage: 0, work: 0 },
    });
    for (const run of [a, b])
      expect(f.state(run.commandId).status).toBe("canceled");
  },
);

it("a refused track rolls back the admission: the original rejects, run never starts and the owner still drains", async () => {
  const f = fixture();
  const error = new ContractError("quarantine");
  const track = vi.spyOn(f.owner, "trackConversation");
  // Register the activity and its observer like a real track, then throw as
  // the owner does when it refuses: the activity must be released by the
  // original's rejection, not left pending.
  track.mockImplementation((original, requestStop) => {
    ServiceOwner.prototype.trackConversation.call(
      f.owner,
      original,
      requestStop,
    );
    throw error;
  });
  const command = f.message(randomUUID());
  const attempt = Promise.resolve().then(() => f.workbench.command(command));
  await expect(attempt).rejects.toBeInstanceOf(ContractError);
  await expect(attempt).rejects.toMatchObject({ code: "quarantine" });
  const [original] = track.mock.calls.at(-1)!;
  await expect(original).rejects.toBe(error);
  // run() was never scheduled: the worker is never launched.
  expect(child.launch).not.toHaveBeenCalled();
  expect(
    (f.conversations as unknown as { active: Map<string, unknown> }).active.get(
      command.commandId,
    ),
  ).toBeUndefined();
  // The owner's observation of the rejected original deletes its activity,
  // so idle and stop drain to completion instead of waiting on a pending
  // original forever.
  await f.owner.idle();
  await expect(f.owner.stop()).resolves.toMatchObject({
    state: "quarantined",
    settlement: "uncertain",
    pending: { process: 0, auth: 0, storage: 0, work: 0 },
  });
});

it("a message for a running reply is recorded before its worker hears of it, and is handed over only once the worker listens", async () => {
  const f = fixture(),
    secret = "fabricated-input-credential";
  const run = await f.start();
  f.secrets([secret]);
  // The worker has started and is not listening yet.
  const steer = f.input(run, "steer", `Use ${secret} instead`);
  expect(run.worker.received).toEqual([]);
  expect(f.records.accepted(steer)).toMatchObject({
    command: {
      kind: "conversation-input",
      turnId: run.commandId,
      mode: "steer",
      text: "Use [redacted] instead",
    },
    session: run.conversationId,
    parent: null,
    execution: f.records.accepted(run.commandId)?.execution,
  });
  expect(f.state(steer)).toMatchObject({ status: "queued", user: null });
  expect(f.records.index(run.conversationId).commands).toEqual([
    run.commandId,
    steer,
  ]);
  run.worker.ready();
  expect(run.worker.received).toEqual([
    { kind: "input", id: steer, mode: "steer", text: "Use [redacted] instead" },
  ]);
  // Once it listens, a message is handed over as it is admitted.
  const queued = f.input(run, "queue", `Then ${"long ".repeat(100)}`);
  expect(run.worker.received.map((message) => message.id)).toEqual([
    steer,
    queued,
  ]);
  const head = f.head(run.conversationId);
  expect(head).toMatchObject({
    summary: { live: { commandId: run.commandId, epoch: f.epoch } },
    turns: 1,
    commands: [run.commandId, steer, queued],
    pending: [
      { commandId: steer, mode: "steer", text: "Use [redacted] instead" },
      { commandId: queued, mode: "queue" },
    ],
  });
  expect(head.pending?.[1].text.length).toBeLessThan(256);
  expect(head).not.toHaveProperty("undelivered");
  // A lost reply asks again: the original acceptance, nothing handed twice.
  expect(
    f.input(run, "steer", `Use ${secret} instead`, { commandId: steer }),
  ).toBe(steer);
  expect(run.worker.received).toHaveLength(2);
  expect(
    await code(() =>
      f.input(run, "steer", "Something else", { commandId: steer }),
    ),
  ).toBe("conflict");
  run.worker.end();
  await f.settled[0];
});

it("refusals admit nothing: an unknown, ended or stopping reply, another epoch, the other kind of run, and the bounds", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  const refused = async (
    expected: string,
    target: Parameters<typeof f.input>[0] = run,
    change: Parameters<typeof f.input>[3] = {},
  ) => {
    const commandId = randomUUID();
    expect(
      await code(() =>
        f.input(target, "queue", "Later", { ...change, commandId }),
      ),
    ).toBe(expected);
    // No directory, record or index entry was left behind.
    expect(f.conversations.attempted(target.conversationId, commandId)).toBe(
      false,
    );
  };
  await refused("invalid", { ...run, commandId: randomUUID() });
  await refused("stale", run, { epoch: randomUUID() });
  await refused("stale", { ...run, conversationId: randomUUID() });
  // The conversation is not in Cadence mode: this is no coordinator turn.
  await refused("conflict", run, { coordinator: true });
  // At most eight wait at a time; a delivered or withdrawn one makes room.
  const waiting = Array.from({ length: WAITING_INPUTS }, (_, n) =>
    f.input(run, "queue", `Waiting ${n}`),
  );
  await refused("capacity");
  run.worker.turn(run.commandId, "Start");
  run.worker.turn(waiting[0], "Waiting 0", run.commandId);
  const next = f.input(run, "queue", "Room after a delivery");
  await refused("capacity");
  const asked = f.withdraw(run, next);
  run.worker.withdrawn(true);
  await asked;
  f.input(run, "queue", "Room after a withdrawal");
  // A message cannot be the reply another one is sent into, nor be stopped.
  await refused("invalid", { ...run, commandId: waiting[1] });
  expect(
    await code(() =>
      f.conversations.interrupt(run.conversationId, waiting[1], f.epoch),
    ),
  ).toBe("invalid");
  // The worker's final frame: it takes nothing after it.
  run.worker.end();
  await refused("stale");
  await f.settled[0];
  await refused("stale");
  // A reply being stopped takes nothing either.
  const stopping = await f.start();
  stopping.worker.ready();
  f.conversations.interrupt(
    stopping.conversationId,
    stopping.commandId,
    f.epoch,
  );
  await refused("stale", stopping);
  await f.settled[1];
  // An owner that can no longer vouch for its work admits nothing.
  const last = await f.start();
  last.worker.ready();
  f.owner.quarantine();
  await refused("quarantine", last);
  expect(await code(() => f.withdraw(last, randomUUID()))).toBe("quarantine");
});

it("one run takes thirty-two messages in all, withdrawn ones included", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  run.worker.turn(run.commandId, "Start", undefined, "toolUse");
  for (let n = 0; n < RUN_INPUTS; n++) {
    const id = f.input(run, "steer", `Steer ${n}`);
    if (n % 2) run.worker.turn(id, `Steer ${n}`, run.commandId, "toolUse");
    else {
      const asked = f.withdraw(run, id);
      run.worker.withdrawn(true);
      await asked;
    }
  }
  expect(await code(() => f.input(run, "steer", "One more"))).toBe("capacity");
  // Every command of the run is still in the session's index.
  expect(f.records.index(run.conversationId).commands).toHaveLength(
    RUN_INPUTS + 1,
  );
  run.worker.end();
  await f.settled[0];
  expect(f.head(run.conversationId).turns).toBe(RUN_INPUTS / 2 + 1);
});

it("settlement records what Pi was given: delivered messages are turns, the newest takes the outcome, the rest were not delivered", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  const steer = f.input(run, "steer", "Steer"),
    queued = f.input(run, "queue", "Queued"),
    late = f.input(run, "queue", "Arrived as the reply ended");
  const first = run.worker.turn(run.commandId, "Start", undefined, "toolUse");
  // While the steer is in Pi's hands the run is still one turn.
  expect(f.head(run.conversationId)).toMatchObject({ turns: 1, leaf: null });
  const steered = run.worker.turn(steer, "Steer", run.commandId);
  // Delivered: the run's first message is now an ordinary turn of the branch,
  // which ends where the steer began; the steer's turn is the live one.
  const live = f.head(run.conversationId);
  expect(live).toMatchObject({
    turns: 2,
    summary: { status: "running", live: { commandId: run.commandId } },
    pending: [{ commandId: queued }, { commandId: late }],
  });
  expect(live.leaf).not.toBeNull();
  expect(f.steps(run.conversationId, live.leaf, 0)).toMatchObject({
    turn: {
      id: first,
      status: "completed",
      execution: { cwd: expect.any(String) },
    },
    steps: [{ role: "user", text: "Start" }, { role: "assistant" }],
  });
  expect(f.steps(run.conversationId, live.leaf, 1)).toMatchObject({
    turn: { id: steered, status: "running" },
    steps: [{ role: "user", text: "Steer" }, { role: "assistant" }],
  });
  // The earlier branch end no longer carries a live turn.
  expect(await code(() => f.steps(run.conversationId, null, 1))).toBe("stale");
  const queuedUser = run.worker.turn(queued, "Queued", run.commandId);
  run.worker.end();
  expect(await f.settled[0]).toEqual({ status: "settled" });
  // Earlier messages end as Pi recorded their replies; the newest one Pi was
  // given takes the run's outcome.
  expect(f.state(run.commandId)).toMatchObject({
    status: "completed",
    user: first,
  });
  expect(f.state(steer)).toMatchObject({ status: "completed", user: steered });
  expect(f.state(queued)).toMatchObject({
    status: "completed",
    user: queuedUser,
  });
  expect(f.state(late)).toEqual({
    status: "canceled",
    notice: NOT_DELIVERED,
    user: null,
    omitted: { thinking: false, media: false, other: false },
  });
  const head = f.head(run.conversationId);
  expect(head).toMatchObject({
    turns: 3,
    summary: { status: "completed" },
    attempt: null,
    undelivered: [
      {
        commandId: late,
        text: "Arrived as the reply ended",
        status: "canceled",
        notice: NOT_DELIVERED,
      },
    ],
  });
  expect(head).not.toHaveProperty("pending");
  expect(head.summary).not.toHaveProperty("live");
  expect(
    [0, 1, 2].map(
      (ordinal) =>
        f.steps(run.conversationId, head.leaf, ordinal).steps[0].text,
    ),
  ).toEqual(["Start", "Steer", "Queued"]);
  // The notice lasts until the branch moves on.
  run.worker.terminal("Typed in the terminal");
  expect(f.head(run.conversationId)).not.toHaveProperty("undelivered");
});

it("a read naming where the live run was sent from follows the run to its newest message; an exact one does not", async () => {
  const f = fixture();
  const first = await f.start();
  first.worker.turn(first.commandId, "First");
  first.worker.end();
  await f.settled[0];
  const id = first.conversationId,
    from = f.head(id).leaf;
  const run = await f.start(id, "Second", from);
  run.worker.ready();
  const steer = f.input(run, "steer", "Steer");
  // A browser that chose the branch it sent from keeps naming that entry.
  expect(f.head(id, from)).toMatchObject({ leaf: from, turns: 2 });
  run.worker.turn(run.commandId, "Second", undefined, "toolUse");
  const steered = run.worker.turn(steer, "Steer", run.commandId, null);
  const followed = f.head(id, from);
  expect(followed).toMatchObject({
    turns: 3,
    continues: true,
    summary: { live: { commandId: run.commandId } },
  });
  expect(followed.leaf).not.toBe(from);
  expect(followed.leaf).toBe(f.head(id).leaf);
  expect(f.steps(id, followed.leaf, 2).turn.id).toBe(steered);
  // A turn read names its branch exactly: that entry ends one turn.
  expect(f.steps(id, from, 0).steps[0].text).toBe("First");
  expect(await code(() => f.steps(id, from, 1))).toBe("stale");
  run.worker.end();
  await f.settled[1];
  // Settled, the chosen branch is the one that was chosen again.
  expect(f.head(id, from)).toMatchObject({ leaf: from, turns: 1 });
  expect(f.head(id)).toMatchObject({ turns: 3 });
});

function designControl() {
  return {
    instructions: "Coordinate.",
    accept() {},
    onTool: async () => ({}),
    settle: async () => {},
    finishDesign: vi.fn<NonNullable<ConversationControl["finishDesign"]>>(),
  } satisfies ConversationControl;
}

it("a reply that fails or is stopped delivers nothing further, and says so for each waiting message", async () => {
  const f = fixture();
  const control = designControl();
  const failed = await f.start(randomUUID(), "Start", null, control);
  failed.worker.ready();
  const waiting = [
    f.input(failed, "steer", "Steer", { coordinator: true }),
    f.input(failed, "queue", "Queued", { coordinator: true }),
  ];
  const user = failed.worker.turn(
    failed.commandId,
    "Start",
    undefined,
    "error",
  );
  failed.worker.end("failed");
  await f.settled[0];
  expect(f.state(failed.commandId)).toMatchObject({ status: "failed", user });
  expect(f.head(failed.conversationId)).toMatchObject({
    turns: 1,
    summary: { status: "failed" },
    undelivered: waiting.map((commandId) => ({
      commandId,
      status: "canceled",
      notice: NOT_DELIVERED,
    })),
  });
  // Stop before the worker wrote anything: the run's own message is the
  // attempt, and the one sent into it is reported beside it.
  const stopped = await f.start(randomUUID(), "Start", null, control);
  const buffered = f.input(stopped, "queue", "Never handed over", {
    coordinator: true,
  });
  f.conversations.interrupt(stopped.conversationId, stopped.commandId, f.epoch);
  await f.settled[1];
  expect(stopped.worker.received).toEqual([]);
  expect(f.head(stopped.conversationId)).toMatchObject({
    turns: 0,
    attempt: { commandId: stopped.commandId, status: "canceled" },
    undelivered: [{ commandId: buffered, notice: NOT_DELIVERED }],
  });
  expect(control.finishDesign.mock.calls).toEqual([
    [{ status: "failed" }],
    [{ status: "canceled" }],
  ]);
  expect(f.settled).toHaveLength(2);
  expect(f.owner.state).toBe("idle");
});

it("an unobserved input is not proof of non-delivery for design settlement", async () => {
  const f = fixture(),
    control = designControl();
  const run = await f.start(randomUUID(), "Start", null, control);
  run.worker.ready();
  const input = f.input(run, "steer", "Change the result", {
    coordinator: true,
  });
  run.worker.turn(run.commandId, "Start", undefined, "toolUse");
  // A mismatched Pi boundary makes this run unreadable at settlement.
  run.worker.turn(input, "Change the result", randomUUID(), "error");
  run.worker.end("failed");
  await f.settled[0];
  expect(f.state(input)).toMatchObject({ user: null, notice: UNOBSERVED });
  expect(control.finishDesign.mock.calls).toEqual([[{ status: "unknown" }]]);
});

it("only a waiting message is withdrawn: at once while the owner alone holds it, else when the worker confirms it", async () => {
  const f = fixture();
  const run = await f.start();
  // Not handed over yet: withdrawn here, and never handed over.
  const early = f.input(run, "queue", "Withdrawn early");
  expect(f.withdraw(run, early)).toMatchObject({ kind: "accepted" });
  expect(f.state(early)).toMatchObject({
    status: "canceled",
    notice: WITHDRAWN,
  });
  run.worker.ready();
  expect(run.worker.received).toEqual([]);
  // Again: the same answer, nothing asked of the worker.
  expect(f.withdraw(run, early)).toMatchObject({ kind: "accepted" });
  const held = f.input(run, "queue", "Still waiting"),
    steered = f.input(run, "steer", "Pi has this one");
  // The worker holds it: only its answer withdraws it.
  const first = f.withdraw(run, held),
    second = f.withdraw(run, held);
  expect(run.worker.received.at(-1)).toEqual({
    kind: "input-cancel",
    id: held,
  });
  expect(
    run.worker.received.filter((message) => message.kind === "input-cancel"),
  ).toHaveLength(1);
  expect(f.state(held).status).toBe("queued");
  run.worker.withdrawn(true);
  expect(await Promise.all([first, second])).toMatchObject([
    { kind: "accepted" },
    { kind: "accepted" },
  ]);
  expect(f.state(held)).toMatchObject({
    status: "canceled",
    notice: WITHDRAWN,
  });
  // Pi already has the steer: nothing changes.
  const refused = f.withdraw(run, steered);
  run.worker.withdrawn(false);
  expect(await code(() => refused)).toBe("conflict");
  expect(f.state(steered).status).toBe("queued");
  expect(f.head(run.conversationId).pending).toMatchObject([
    { commandId: steered },
  ]);
  expect(await code(() => f.withdraw(run, randomUUID()))).toBe("invalid");
  expect(
    await code(() => f.withdraw({ ...run, commandId: randomUUID() }, held)),
  ).toBe("invalid");
  // A question the worker never answered ends with it.
  const unanswered = f.withdraw(run, steered);
  run.worker.turn(run.commandId, "Start");
  run.worker.end();
  expect(await code(() => unanswered)).toBe("conflict");
  await f.settled[0];
  expect(await code(() => f.withdraw(run, steered))).toBe("stale");
  // Withdrawn messages are not reported as undelivered; the other one is.
  expect(f.head(run.conversationId).undelivered).toMatchObject([
    { commandId: steered, notice: NOT_DELIVERED },
  ]);
  expect(f.state(early).notice).toBe(WITHDRAWN);
});

it("an unknown outcome with recorded native closure permits startup without changing or replaying the old messages", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  const queued = f.input(run, "queue", "Not delivered");
  // A sibling storage/workflow failure may quarantine the owner even though
  // this conversation's own original process has confirmed its native close.
  f.owner.quarantine();
  run.worker.end("canceled");
  expect(await f.settled[0]).toEqual({ status: "uncertain" });
  expect(f.state(run.commandId).status).toBe("unknown");
  expect(f.state(queued).status).toBe("unknown");
  const next = fixture(f.root);
  expect(() => next.conversations.assertSettled()).not.toThrow();
  expect(next.state(run.commandId).status).toBe("unknown");
  expect(next.state(queued).status).toBe("unknown");
  expect(next.settled).toHaveLength(0);
});

it("an unknown closure leaves every message of the run unknown and refuses the next start; one the owner's death cut short does not", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  const steer = f.input(run, "steer", "Steer"),
    queued = f.input(run, "queue", "Queued"),
    withdrawn = f.input(run, "queue", "Withdrawn");
  const asked = f.withdraw(run, withdrawn);
  run.worker.withdrawn(true);
  await asked;
  run.worker.turn(run.commandId, "Start", undefined, "toolUse");
  const steered = run.worker.turn(steer, "Steer", run.commandId, null);
  run.worker.end("unknown");
  expect(await f.settled[0]).toEqual({ status: "uncertain" });
  expect(f.owner.state).toBe("quarantined");
  expect(f.state(run.commandId).status).toBe("unknown");
  expect(f.state(steer)).toMatchObject({ status: "unknown", user: steered });
  expect(f.state(queued)).toMatchObject({ status: "unknown", user: null });
  // Its worker confirmed it gone before the closure was lost.
  expect(f.state(withdrawn).notice).toBe(WITHDRAWN);
  // The index ends with the withdrawn message: the run's closure still counts.
  expect(f.records.index(run.conversationId).commands.at(-1)).toBe(withdrawn);
  expect(() => fixture(f.root)).toThrow("quarantine");

  // An owner that died mid-reply never settled anything: its successor
  // starts, and reads the unfinished messages as interrupted.
  const g = fixture();
  const cut = await g.start();
  cut.worker.ready();
  const delivered = g.input(cut, "steer", "Delivered before the crash"),
    waiting = g.input(cut, "queue", "Still waiting at the crash");
  cut.worker.turn(cut.commandId, "Start", undefined, "toolUse");
  const user = cut.worker.turn(
    delivered,
    "Delivered before the crash",
    cut.commandId,
    null,
  );
  const next = fixture(g.root);
  expect(() => next.conversations.assertSettled()).not.toThrow();
  for (const commandId of [cut.commandId, delivered, waiting])
    expect(next.state(commandId)).toMatchObject({
      status: "unknown",
      notice: expect.stringContaining("Interrupted"),
    });
  const head = next.head(cut.conversationId);
  expect(head).toMatchObject({
    turns: 2,
    summary: { status: "unknown" },
    undelivered: [
      { commandId: waiting, notice: expect.stringContaining("Interrupted") },
    ],
  });
  // The delivered one is a turn, with its interruption, not a lost message.
  expect(next.steps(cut.conversationId, head.leaf, 1)).toMatchObject({
    turn: { id: user, status: "unknown" },
    steps: [{ role: "user", text: "Delivered before the crash" }],
  });
  expect(head.summary).not.toHaveProperty("live");
});

// The workbench and its control/session stores are real. Only research workers
// and proposal publication are stood in for; no model or Git checkout is needed.
function coordinatorFixture() {
  const f = fixture();
  const { workflows, cadence } = f.workbench;
  const id = randomUUID();
  const answers = new Map<string, string>();
  const runs = new Map<string, WorkflowRun>();
  const view = (commandId: string): WorkbenchResult => ({
    kind: "workflow",
    commandId,
    response: { type: "run", run: runs.get(commandId)! },
  });
  vi.spyOn(workflows, "view").mockImplementation(view);
  vi.spyOn(workflows, "investigated").mockImplementation((id) =>
    [...answers.values()].includes(id),
  );
  const join = vi.spyOn(workflows, "join").mockResolvedValue(undefined);
  const command = vi
    .spyOn(workflows, "command")
    .mockImplementation((commandId, epoch, r) => {
      if (r.action === "propose" && "goal" in r.plan)
        return {
          kind: "workflow",
          commandId,
          response: {
            type: "proposal",
            proposal: {
              id: commandId,
              epoch,
              plan: r.plan,
              model: r.model,
              cwd: f.root,
              digest: "a".repeat(64),
              observation: "b".repeat(64),
            },
          },
        };
      if (r.action !== "research") throw Error(r.action);
      const investigation = randomUUID();
      answers.set(r.goal, investigation);
      runs.set(commandId, {
        id: commandId,
        epoch,
        goal: r.goal,
        phase: "research",
        status: "completed",
        notice: "",
        mergedCommit: null,
        humanReviewed: false,
        steps: [
          {
            kind: "research",
            id: `research-1-${randomUUID()}`,
            investigation,
            status: "completed",
            text: "recorded",
            truncated: false,
            exitCode: 0,
          },
        ],
      });
      return view(commandId);
    });
  const state = () => cadence.records.state(id);
  const publish = async (worker: Standin, expected: string[]) => {
    const initial = state();
    const draft =
      initial.designSubmission?.status === "waiting"
        ? initial.design
        : undefined;
    const input = designPlan();
    if (draft)
      input.outcomes[0].forQuestions = draft.answers.map((a) => a.question);
    const { investigations: _omit, ...agreement } = draft ? input : plan();
    const receipt = await worker.tool("cadence_plan", agreement);
    expect(receipt).toMatchObject({ proposalId: expect.any(String) });
    const current = state();
    const wanted = { ...agreement, investigations: expected };
    if (current.designSubmission?.status === "waiting") {
      // The owner has published the bytes, but has not certified the turn.
      expect(current.proposal).toBeNull();
      expect(command.mock.lastCall).toMatchObject([
        receipt.proposalId,
        f.epoch,
        {
          action: "propose",
          plan: {
            ...wanted,
            outcomes: [
              {
                result: input.outcomes[0].result,
                conditions: input.outcomes[0].conditions,
                choices: [...submittedChoices(draft!).values()],
              },
            ],
          },
        },
      ]);
    } else expect(current.proposal?.plan).toEqual(wanted);
    return receipt;
  };
  return {
    ...f,
    id,
    answers,
    command,
    join,
    state,
    publish,
    startAt: (head: string | null, text = "A") => f.coordinator(id, head, text),
    ask: (worker: Standin, goal: string) =>
      worker.tool("cadence_research", { goal, questions: ["q"] }),
    design: (worker: Standin) =>
      worker.tool("cadence_design", { questions: designQuestionsFixture }),
    finish: async (worker: Standin) => {
      worker.end();
      await f.settled.at(-1);
    },
  };
}

it.each(["steer", "queue"] as const)(
  "a delivered %s, not its admission or withdrawal, switches the coordinator's evidence",
  async (mode) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "R");
    const original = f.answers.get("R")!;
    const enqueue = () => f.input(a, mode, "B", { coordinator: true });
    const withdrawn = enqueue();
    await f.publish(a.worker, [original]);
    const removing = f.withdraw(a, withdrawn);
    a.worker.withdrawn(true);
    await removing;
    await f.publish(a.worker, [original]);
    const b = enqueue();
    const hold = deferred();
    f.join.mockReturnValueOnce(hold.promise);
    const late = f.ask(a.worker, "late A answer");
    expect(f.join).toHaveBeenCalledTimes(2);
    a.worker.turn(b, "B", a.commandId);
    hold.resolve();
    expect(await late).toMatchObject({ status: "completed" });
    await f.publish(a.worker, []);
    if (mode === "queue") {
      await f.design(a.worker);
      expect(f.state().design?.investigations).toBeUndefined();
    }
    await f.ask(a.worker, "S");
    const newer = f.answers.get("S")!;
    if (mode === "steer") await f.publish(a.worker, [newer]);
    await f.design(a.worker);
    expect(f.state().design?.investigations).toEqual([newer]);
    await f.finish(a.worker);
    expect(f.state().design?.publication?.session).toBe(f.id);
  },
);

it.each(["original", "copy"])(
  "a tool on an existing session answers the worker's actual steer written on the %s",
  async (where) => {
    const f = coordinatorFixture();
    const first = await f.startAt(null);
    await f.finish(first.worker);
    const a = await f.startAt(f.head(f.id).leaf, "X");
    await f.ask(a.worker, "R");
    const steer = f.input(a, "steer", "Y", { coordinator: true });
    await f.publish(a.worker, [f.answers.get("R")!]); // Queuing isn't delivery.
    const file = f.records.sessions.find(f.id)!.path;
    const saved = join(f.root, "original");
    if (where === "copy") {
      renameSync(file, saved);
      copyFileSync(saved, file);
    }
    a.worker.turn(steer, "Y", a.commandId, "toolUse");
    if (where === "copy") renameSync(saved, file);
    await f.ask(a.worker, "S");
    const ids = where === "copy" ? [] : [f.answers.get("S")!];
    await f.publish(a.worker, ids);
    await f.design(a.worker);
    expect(f.state().design?.investigations).toEqual(
      ids.length ? ids : undefined,
    );
    await f.finish(a.worker);
  },
);

it.each(["readable", "missing at delivery", "copy at delivery"])(
  "a new coordinator session binds research only to its written first delivery (%s)",
  async (scenario) => {
    const f = coordinatorFixture();
    const a = await f.coordinator(
      f.id,
      null,
      "first goal",
      undefined,
      (file, frame) => {
        if (scenario === "readable") return frame();
        const retained = join(f.root, "retained");
        renameSync(file, retained);
        if (scenario === "missing at delivery") frame();
        copyFileSync(retained, file); // Same user and command marker; different instance.
        if (scenario === "copy at delivery") frame();
      },
    );
    f.head(f.id); // A passive read must not establish a binding either.
    await f.ask(a.worker, "R");
    const id = f.answers.get("R")!;
    await f.publish(a.worker, scenario === "readable" ? [id] : []);
    await f.design(a.worker);
    expect(f.state().design?.investigations).toEqual(
      scenario === "readable" ? [id] : undefined,
    );
    await f.finish(a.worker);
  },
);

it.each(["steer", "queue"] as const)(
  "a fresh %s on the writer's restored original survives a first delivery gap",
  async (mode) => {
    const identify = identity.sessionFileSource;
    const stat = vi.spyOn(identity, "sessionFileSource");
    if (mode === "queue")
      stat.mockImplementation((path, st) =>
        identify(path, { ...st, birthtimeNs: 0n }),
      );
    try {
      const f = coordinatorFixture();
      const a = await f.coordinator(
        f.id,
        null,
        "X",
        undefined,
        (file, frame) => {
          const saved = join(f.root, "original");
          renameSync(file, saved);
          frame();
          renameSync(saved, file);
        },
      );
      await f.ask(a.worker, "R");
      await f.publish(a.worker, [f.answers.get("R")!]); // Same Send, no frame replay.
      expect(f.join).toHaveBeenCalledTimes(1);
      const next = f.input(a, mode, "Y", { coordinator: true });
      a.worker.turn(next, "Y", a.commandId, "toolUse");
      await f.ask(a.worker, "S");
      await f.publish(a.worker, [f.answers.get("S")!]);
      await f.finish(a.worker);
    } finally {
      stat.mockRestore();
    }
  },
);

it.each(["original", "copy"])(
  "after status cannot hand off the file pin, research in the same Send sees the %s",
  async (restored) => {
    const stat = vi
      .spyOn(identity, "sessionFileSource")
      .mockReturnValue(undefined);
    try {
      const f = coordinatorFixture();
      const a = await f.startAt(null);
      const file = f.records.sessions.find(f.id)!.path;
      const held = join(f.root, "original");
      renameSync(file, held); // The first frame was readable; only the pin offer finds a gap.
      expect(await a.worker.tool("cadence_status", {})).toEqual({ runs: [] });
      if (restored === "original") renameSync(held, file);
      else copyFileSync(held, file);
      await f.ask(a.worker, "S");
      const answer = f.answers.get("S");
      expect(answer).toBeDefined();
      await f.publish(a.worker, restored === "original" ? [answer!] : []);
      if (restored === "copy") {
        renameSync(held, file);
        await f.publish(a.worker, []); // Recovery doesn't adopt the unbound result.
      }
      expect(f.join).toHaveBeenCalledTimes(1);
      await f.finish(a.worker);
    } finally {
      stat.mockRestore();
    }
  },
);

it("first coordinator IPC before the stdout delivery frame still binds exactly the writer", async () => {
  const f = coordinatorFixture();
  let frame!: () => void;
  const a = await f.coordinator(
    f.id,
    null,
    "first",
    undefined,
    (_file, emit) => {
      frame = emit;
    },
    null,
  );
  await f.ask(a.worker, "R");
  frame();
  await f.publish(a.worker, [f.answers.get("R")!]);
  await f.finish(a.worker);
});

it("coordinator IPC binds a full Pi user UUID only to its exact delivery marker", async () => {
  const f = coordinatorFixture();
  const a = await f.startAt(null);
  const command = f.input(a, "steer", "next", { coordinator: true });
  const user = randomUUID();
  a.worker.turn(command, "next", a.commandId, "toolUse", undefined, user);
  const writer = {
    source: f.records.sessions.find(f.id)!.source,
    run: a.commandId,
    command,
    user,
  };
  const typo = (user[0] === "a" ? "b" : "a") + user.slice(1);
  const { investigations: _omit, ...agreement } = plan();
  const frames = [
    { name: WRITER_PIN, args: {}, writer },
    ...["invalid/user", typo, user].map((id) => ({
      name: "cadence_research",
      args: { goal: id, questions: ["q"] },
      writer: { ...writer, user: id },
    })),
    { name: "cadence_plan", args: agreement, writer },
  ].map((frame, i) => ({ id: i + 1, ...frame }));
  const onCoordinator: NonNullable<Parameters<Launch>[3]["onCoordinator"]> =
    child.launch.mock.lastCall![3].onCoordinator;
  const observed: (string | undefined)[] = [];
  const result = await runProcess({
    command: process.execPath,
    args: [
      "-e",
      `const frames = JSON.parse(process.argv[1]);
      const next = () => frames.length ? process.send(frames.shift()) : process.disconnect();
      process.on('message', reply => reply.ok ? next() : process.exit(1)); next();`,
      JSON.stringify(frames),
    ],
    cwd: f.root,
    expectedRequest: decodeWorkerPublicRequest(f.preparedRequests.at(-1)),
    signal: a.worker.signal,
    onCoordinator(name, args, signal, proof) {
      observed.push(proof?.user);
      return onCoordinator(name, args, signal, proof);
    },
  });
  expect(result.outcome, result.output).toBe("completed");
  expect(observed).toEqual([user, undefined, typo, user, user]);
  expect(f.join).toHaveBeenCalledTimes(3);
  expect(f.answers.get(user)).toBeDefined();
  expect(f.state().proposal?.plan).toEqual({
    ...agreement,
    investigations: [f.answers.get(user)],
  });
  await f.finish(a.worker);
});

it.each(["absent", "source", "run", "command", "user"] as const)(
  "a new coordinator's %s writer proof cannot bind research even with readable markers",
  async (fault) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    a.worker.writerTransport = (writer) =>
      fault === "absent" ? undefined : { ...writer, [fault]: randomUUID() };
    await f.ask(a.worker, "unbound");
    expect(f.answers.get("unbound")).toBeDefined();
    a.worker.writerTransport = (writer) => writer;
    await f.publish(a.worker, []);
    await f.ask(a.worker, "bound");
    a.worker.writerTransport = () => undefined;
    await f.publish(a.worker, []);
    await f.design(a.worker);
    expect(f.state().design?.investigations).toBeUndefined();
    await f.finish(a.worker);
  },
);

it.each(["original", "steered"])(
  "a delivery read gap cannot lend or erase the last message's research (%s)",
  async (message) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "R");
    const file = f.records.sessions.find(f.id)!.path;
    const retained = join(f.root, "retained");
    renameSync(file, retained);
    const { investigations: _omit, ...agreement } = plan();
    expect(
      await a.worker.tool("cadence_plan", { ...agreement, checks: [] }),
    ).toMatchObject({ refused: "invalid-plan" });
    // An unobservable call can publish, but not with the last observed IDs.
    if (message === "steered") await f.publish(a.worker, []);
    renameSync(retained, file);
    if (message === "steered") {
      const b = f.input(a, "steer", "B", { coordinator: true });
      a.worker.turn(b, "B", a.commandId);
    }
    await f.publish(
      a.worker,
      message === "original" ? [f.answers.get("R")!] : [],
    );
    expect(f.join).toHaveBeenCalledTimes(1);
    await f.finish(a.worker);
  },
);

it.each(["original", "steered", "copy"])(
  "a research result settling during a delivery read gap belongs only to its proven origin (%s)",
  async (resume) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    const hold = deferred();
    f.join.mockReturnValueOnce(hold.promise);
    const pending = f.ask(a.worker, "R");
    expect(f.join).toHaveBeenCalledTimes(1);
    const file = f.records.sessions.find(f.id)!.path;
    const retained = join(f.root, "held");
    renameSync(file, retained);
    hold.resolve();
    const id = f.answers.get("R")!;
    expect(await pending).toMatchObject({ questions: [{ investigation: id }] });
    await f.publish(a.worker, []);
    if (resume === "copy") copyFileSync(retained, file);
    else renameSync(retained, file);
    if (resume === "steered") {
      const b = f.input(a, "steer", "B", { coordinator: true });
      a.worker.turn(b, "B", a.commandId);
    }
    await f.publish(a.worker, resume === "original" ? [id] : []);
    expect(f.join).toHaveBeenCalledTimes(1);
    await f.finish(a.worker);
  },
);

it("a live coordinator Send can bind its readable session without a file birth time", async () => {
  const identify = identity.sessionFileSource;
  const stat = vi
    .spyOn(identity, "sessionFileSource")
    .mockImplementation((path, st) =>
      identify(path, { dev: st.dev, ino: st.ino, birthtimeNs: 0n }),
    );
  try {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "A");
    await f.publish(a.worker, [f.answers.get("A")!]);
    const steer = f.input(a, "steer", "B", { coordinator: true });
    a.worker.turn(steer, "B", a.commandId);
    await f.publish(a.worker, []);
    await f.ask(a.worker, "B");
    await f.design(a.worker);
    expect(f.state().design?.investigations).toEqual([f.answers.get("B")]);
    await f.finish(a.worker);

    const same = await f.startAt(f.head(f.id).leaf, "use your recommendations");
    expect(
      await same.worker.tool("cadence_plan", { ...plan(), checks: [] }),
    ).toMatchObject({ refused: "invalid-plan" });
    await f.publish(same.worker, [f.answers.get("B")!]);
    await f.publish(same.worker, []);
    await f.ask(same.worker, "new card");
    await f.design(same.worker);
    await f.finish(same.worker);

    const file = f.records.sessions.find(f.id)!.path;
    const replace = () => {
      const bytes = readFileSync(file);
      unlinkSync(file);
      writeFileSync(file, bytes);
    };
    const original = join(f.root, "original");
    renameSync(file, original);
    copyFileSync(original, file); // Only the pending design still holds the original.
    const c = await f.startAt(f.head(f.id).leaf, "use your recommendations");
    await f.publish(c.worker, []);
    await f.ask(c.worker, "C");
    await f.publish(c.worker, [f.answers.get("C")!]);
    replace(); // Even with C's recorded user boundary, this isn't its pinned file.
    await f.publish(c.worker, []);
    expect(f.state().design?.investigations).toEqual([
      f.answers.get("new card"),
    ]);
    await f.finish(c.worker);
    renameSync(original, file);
    const d = await f.startAt(f.head(f.id).leaf, "use your recommendations");
    expect(
      await d.worker.tool("cadence_plan", { ...plan(), checks: [] }),
    ).toMatchObject({ refused: "invalid-plan" });
    await f.publish(d.worker, [f.answers.get("new card")!]);
    await f.publish(d.worker, []);
    await f.finish(d.worker);
  } finally {
    stat.mockRestore();
  }
});

it.each([false, true])(
  "a design plan inherits the confirmed research once and settles only on its writer's session (replaced: %s)",
  async (replaced) => {
    const f = coordinatorFixture();
    const first = await f.startAt(null);
    await f.ask(first.worker, "original");
    await f.design(first.worker);
    await f.finish(first.worker);
    const send = await f.startAt(f.head(f.id).leaf, "use your recommendations");
    const receipt = await f.publish(send.worker, [f.answers.get("original")!]);
    expect(f.state().design?.investigations).toBeUndefined();
    send.worker.planResult(JSON.stringify(receipt));
    if (replaced) {
      const file = f.records.sessions.find(f.id)!.path;
      const original = join(f.root, "original");
      renameSync(file, original);
      copyFileSync(original, file);
    }
    await f.finish(send.worker);
    if (replaced) {
      expect(f.state().proposal).toBeNull();
      expect(f.state().designSubmission?.status).toBe("unknown");
    } else {
      expect(f.state().proposal?.id).toBe(receipt.proposalId);
      expect(f.state().designSubmission).toMatchObject({
        status: "ready",
        commandId: send.commandId,
        leaf: f.head(f.id).leaf,
        proposalId: receipt.proposalId,
        digest: receipt.digest,
      });
    }
  },
);

it.each([
  "original",
  "copy before prepare",
  "copy after prepare",
  "copy during prepare",
  "copy during execute",
  "pinned copy after prepare",
  "different session then original",
  "same-size in-place change",
  "unreadable during executor preflight",
])(
  "a ready design and its grant require the same settled file: %s",
  async (scenario) => {
    const identify = identity.sessionFileSource;
    const stat = scenario.startsWith("pinned")
      ? vi
          .spyOn(identity, "sessionFileSource")
          .mockImplementation((path, st) =>
            identify(path, { ...st, birthtimeNs: 0n }),
          )
      : undefined;
    try {
      const f = coordinatorFixture();
      const first = await f.startAt(null);
      await f.design(first.worker);
      await f.finish(first.worker);
      const send = await f.startAt(f.head(f.id).leaf, "按你推荐的来");
      const receipt = await f.publish(send.worker, []);
      send.worker.planResult(JSON.stringify(receipt));
      await f.finish(send.worker);
      const ready = f.state();
      const proposal = ready.proposal!;
      const leaf = f.head(f.id).leaf;
      expect(ready.designSubmission).toMatchObject({
        status: "ready",
        leaf,
        proposalId: receipt.proposalId,
      });
      const file = f.records.sessions.find(f.id)!.path;
      const original = join(f.root, "original");
      const replace = () => {
        renameSync(file, original);
        copyFileSync(original, file);
        expect(f.head(f.id).leaf).toBe(leaf);
        const state = f.workbench.cadence.records.observe(f.id);
        expect(state.designSubmission).toBeUndefined();
        expect(state.proposal).toBeNull();
        expect(state.retiredProposal).toEqual(proposal);
      };
      const caller = {
        attachmentId: randomUUID(),
        accessGeneration: 1,
        authority: "browser" as const,
      };
      const binding = {
        conversationId: f.id,
        revision: ready.revision,
        proposalId: proposal.id,
        digest: proposal.digest,
      };
      const prepare = () =>
        f.workbench.cadence.approval(
          { ...binding, kind: "cadence-prepare", commandId: randomUUID() },
          caller,
        );
      const workflows = f.workbench.workflows;
      vi.spyOn(workflows, "proposal").mockReturnValue(proposal);
      vi.spyOn(workflows, "view").mockImplementation(() => {
        throw new ContractError("unavailable");
      });
      const token = randomUUID();
      vi.spyOn(workflows, "hasGrant").mockImplementation(
        (grant) => grant === token,
      );
      let executions = 0;
      f.command.mockImplementation((commandId, epoch, request, options) => {
        if (request.action === "prepare") {
          if (scenario === "copy during prepare") replace();
          options?.beforeAdmission?.();
          return {
            kind: "workflow",
            commandId,
            response: {
              type: "grant",
              proposal,
              grant: token,
              expiresAt: Date.now() + 120000,
            },
          };
        }
        if (request.action !== "execute" || request.grant !== token)
          throw Error("unexpected admission");
        if (scenario === "unreadable during executor preflight")
          throw new ContractError("corrupt-selected");
        if (scenario === "copy during execute") replace();
        options?.beforeAdmission?.();
        executions++;
        return {
          kind: "workflow",
          commandId,
          response: {
            type: "run",
            run: {
              id: commandId,
              epoch,
              phase: "implementing",
              status: "running",
              goal: proposal.plan.goal,
              steps: [],
              notice: "",
              mergedCommit: null,
              humanReviewed: false,
            },
          },
        };
      });
      if (
        scenario === "copy before prepare" ||
        scenario === "copy during prepare"
      ) {
        if (scenario === "copy before prepare") replace();
        expect(prepare).toThrow("stale");
      } else {
        const grant = prepare();
        if (grant.kind !== "cadence-grant") throw Error("missing grant");
        const approve = () =>
          f.workbench.cadence.approval(
            {
              ...binding,
              kind: "cadence-approve",
              commandId: randomUUID(),
              grant: grant.grant,
            },
            caller,
          );
        if (scenario === "original") expect(approve().kind).toBe("workflow");
        else if (scenario === "unreadable during executor preflight") {
          expect(approve).toThrow("corrupt-selected");
          expect(approve).toThrow("expired-grant");
          expect(prepare).toThrow("expired-grant");
        } else if (scenario === "same-size in-place change") {
          const originalBytes = readFileSync(file, "utf8");
          const changed = originalBytes.replace("按你推荐的来", "采用全部推荐");
          expect(changed).not.toBe(originalBytes);
          expect(Buffer.byteLength(changed)).toBe(
            Buffer.byteLength(originalBytes),
          );
          writeFileSync(file, changed);
          expect(approve).toThrow("stale");
          writeFileSync(file, originalBytes);
          expect(approve).toThrow("expired-grant");
          expect(prepare).toThrow("expired-grant");
        } else if (scenario === "different session then original") {
          renameSync(file, original);
          writeFileSync(
            file,
            readFileSync(original, "utf8").replace(f.id, randomUUID()),
          );
          expect(f.workbench.cadence.records.observe(f.id).proposal).toBeNull();
          renameSync(original, file);
          expect(approve).toThrow("expired-grant");
          expect(prepare).toThrow("expired-grant");
        } else if (scenario === "copy during execute")
          expect(approve).toThrow("stale");
        else {
          replace();
          expect(prepare).toThrow("stale");
          expect(approve).toThrow("stale");
          renameSync(original, file);
          expect(approve).toThrow("expired-grant");
          expect(prepare).toThrow("expired-grant");
        }
      }
      expect(executions).toBe(Number(scenario === "original"));
    } finally {
      stat?.mockRestore();
    }
  },
);

it.each(["original", "replaced", "mixed"])(
  "historical option effects are readable, never an automatic plan on answer edits: %s",
  async (scenario) => {
    const f = coordinatorFixture(),
      first = await f.startAt(null);
    const questions = designQuestionsFixture.map((q) => ({
      ...q,
      options: q.options.map((o) => ({
        ...o,
        outcome: { result: `Apply ${o.label}`, conditions: [q.acceptance] },
      })),
    }));
    await f.design(first.worker);
    if (scenario === "mixed") {
      const steer = f.input(first, "steer", "new goal", { coordinator: true });
      first.worker.turn(steer, "new goal", first.commandId);
    }
    await f.finish(first.worker);
    expect(f.state().design?.prepared).toBeUndefined();
    if (scenario !== "mixed") {
      const path = f.workbench.cadence.records.path(f.id);
      const record = JSON.parse(readFileSync(path, "utf8"));
      Object.assign(record.state.design, {
        questions,
        agreement: plan(),
        prepared: {
          commandId: first.commandId,
          leaf: f.head(f.id).leaf,
          fileSeal: "a".repeat(64),
          model: {
            epoch: f.epoch,
            accessGeneration: 1,
            configRev: 1,
            catalogId: randomUUID(),
          },
        },
      });
      const bytes = JSON.stringify(record);
      writeFileSync(path, bytes);
      expect(f.state().design).toEqual(record.state.design);
      expect(readFileSync(path, "utf8")).toBe(bytes);
    }
    const state = f.state();
    expect(state.proposal).toBeNull();
    const edit = () =>
      f.workbench.cadence.editDesign(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId: f.id,
          revision: state.revision,
          designId: state.design!.id,
          answers: [
            { question: "surface", option: "frames" },
            { question: "motion", option: "strong" },
          ],
        },
        {
          attachmentId: randomUUID(),
          accessGeneration: 1,
          authority: "browser",
        },
      );
    if (scenario === "replaced") {
      const file = f.records.sessions.find(f.id)!.path,
        original = join(f.root, "original");
      renameSync(file, original);
      copyFileSync(original, file);
    }
    edit();
    expect(f.state().design?.submitted).toBe(false);
    expect(f.state().designSubmission).toBeUndefined();
    expect(f.state().proposal).toBeNull();
    expect(f.command).not.toHaveBeenCalled();
  },
);

it("a confirmed design belongs to the delivered submission, not a steer in that run", async () => {
  const f = coordinatorFixture();
  const design = await f.startAt(null);
  await f.ask(design.worker, "R");
  await f.design(design.worker);
  await f.finish(design.worker);
  const a = await f.startAt(f.head(f.id).leaf, "use your recommendations");
  const b = f.input(a, "steer", "B", { coordinator: true });
  a.worker.turn(b, "B", a.commandId);
  await f.publish(a.worker, []);
  expect(f.state().design?.investigations).toEqual([f.answers.get("R")]);
  await f.finish(a.worker);
});

it.each(["original part", "later part", "duplicate", "error"])(
  "only one successful design result in its original part binds (%s)",
  async (scenario) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "R");
    const reply = await a.worker.tool(
      "cadence_design",
      { questions: designQuestionsFixture },
      false,
    );
    if (scenario !== "later part")
      a.worker.designResult(reply, scenario === "error");
    if (scenario === "duplicate") a.worker.designResult(reply);
    const b = randomUUID();
    await f.workbench.command({
      kind: "conversation-input",
      commandId: b,
      conversationId: f.id,
      turnId: a.commandId,
      mode: "steer",
      text: "B",
      epoch: f.epoch,
    });
    a.worker.turn(b, "B", a.commandId);
    if (scenario === "later part") a.worker.designResult(reply);
    await f.finish(a.worker);
    const expected = scenario === "original part";
    expect(!!f.state().design?.publication).toBe(expected);
    const confirm = await f.startAt(
      f.head(f.id).leaf,
      "use your recommendations",
    );
    await f.publish(confirm.worker, expected ? [f.answers.get("R")!] : []);
    await f.finish(confirm.worker);
  },
);

it.each(["missing receipt", "duplicate receipt", "consumed research"])(
  "a plan on a sibling cannot certify a design with %s",
  async (scenario) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    if (scenario === "consumed research") await f.ask(a.worker, "R");
    const before = f.records.sessions.session(f.id)!.current()!;
    const card = await a.worker.tool(
      "cadence_design",
      { questions: designQuestionsFixture },
      false,
    );
    if (scenario !== "missing receipt") a.worker.designResult(card);
    if (scenario === "duplicate receipt") a.worker.designResult(card);
    await f.finish(a.worker);
    const original = f.head(f.id).leaf;
    if (scenario === "consumed research") {
      const send = await f.startAt(original, "use your recommendations");
      const receipt = await f.publish(send.worker, [f.answers.get("R")!]);
      send.worker.planResult(JSON.stringify(receipt));
      await f.finish(send.worker);
      expect(f.state().designSubmission?.status).toBe("ready");
      expect(f.state().design?.investigations).toBeUndefined();
    } else {
      expect(f.state().design?.publication).toBeUndefined();
      expect(f.state().design?.pendingPublication).toBeUndefined();
    }
    const sibling = a.worker.branchFrom(before);
    const caller = {
      attachmentId: randomUUID(),
      accessGeneration: 1,
      authority: "browser" as const,
    };
    const state = f.state();
    const draft = state.design!;
    const edit = f.workbench.cadence.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId: f.id,
        revision: state.revision,
        designId: draft.id,
        answers: reviseDesign(draft, [], true).answers,
      },
      caller,
    );
    if (edit.kind !== "cadence-design-edited") throw Error("edit");
    const b = await f.coordinator(
      f.id,
      sibling,
      designSummary(edit.state.design!),
      "design",
    );
    const receipt = await f.publish(b.worker, []);
    b.worker.planResult(JSON.stringify(receipt));
    await f.finish(b.worker);
    const result = f.state();
    expect(result.designSubmission?.status).toBe("no-plan");
    expect(result.proposal).toBeNull();
    expect(() =>
      f.workbench.cadence.approval(
        {
          kind: "cadence-prepare",
          commandId: randomUUID(),
          conversationId: f.id,
          revision: result.revision,
          proposalId: String(receipt.proposalId),
          digest: String(receipt.digest),
        },
        caller,
      ),
    ).toThrow("stale");
    if (scenario === "consumed research") {
      const back = await f.startAt(original, "use your recommendations");
      const corrected = await f.publish(back.worker, []);
      back.worker.planResult(JSON.stringify(corrected));
      await f.finish(back.worker);
      expect(f.state().designSubmission).toMatchObject({
        status: "ready",
        proposalId: corrected.proposalId,
      });
    }
    expect(f.command.mock.calls.some(([, , r]) => r.action === "execute")).toBe(
      false,
    );
  },
);

it("a design handoff follows its publication entry, not a shared user, latest turn or approval head", async () => {
  const f = coordinatorFixture();
  const a = await f.startAt(null);
  await f.ask(a.worker, "R");
  const beforeDesign = f.records.sessions.session(f.id)!.current()!;
  const { designId } = await f.design(a.worker);
  await f.finish(a.worker);
  const source = f.state().design!.publication!;
  const record = f.records.sessions.session(f.id)!.byId.get(source.entry);
  expect(record?.raw.message).toMatchObject({
    role: "toolResult",
    details: { designId },
  });
  const descendant = a.worker.terminal("unrelated terminal discussion");
  expect(() => f.records.approvalHead(f.id, a.commandId)).toThrow("stale");
  const sibling = a.worker.branchFrom(beforeDesign);
  const submit = "use your recommendations";
  const card = f.state().design!;
  const caller = {
    attachmentId: randomUUID(),
    authority: "browser" as const,
    accessGeneration: 1,
  };
  const edit = f.workbench.cadence.editDesign(
    {
      kind: "cadence-design-edit",
      commandId: randomUUID(),
      conversationId: f.id,
      revision: f.state().revision,
      designId: card.id,
      answers: reviseDesign(card, [], true).answers,
    },
    caller,
  );
  if (edit.kind !== "cadence-design-edited") throw Error("edit");
  // A late automatic final-answer receipt cannot make the same branch hop.
  await expect(
    f.coordinator(
      f.id,
      descendant,
      designSummary(edit.state.design!),
      "design",
    ),
  ).rejects.toThrow("stale");
  await expect(f.startAt(beforeDesign, submit)).rejects.toThrow("stale");
  const b = await f.startAt(sibling, submit);
  await f.publish(b.worker, []);
  await f.finish(b.worker);
  const ordinary = await f.startAt(f.head(f.id).leaf, "another topic");
  await f.publish(ordinary.worker, []);
  await f.finish(ordinary.worker);
  const parked = f.state();
  expect(parked.retainedDesign?.publication).toEqual(source);
  const reply = await f.startAt(f.head(f.id).leaf, "按你推荐的来");
  expect(f.preparedRequests.at(-1)?.context).toContain(parked.proposal!.id);
  expect(f.preparedRequests.at(-1)?.context).not.toContain(card.id);
  expect(f.preparedRequests.at(-1)?.instructions).not.toContain(
    "按这些选择开始",
  );
  expect(await reply.worker.tool("cadence_status", {})).not.toHaveProperty(
    "design",
  );
  await f.finish(reply.worker);
  expect(f.state().proposal).toEqual(parked.proposal);
  expect(f.state().retainedDesign).toEqual(parked.retainedDesign);
  expect(f.state().designSubmission).toBeUndefined();
  // Directly continue A, without appending a placeholder message there.
  expect(f.head(f.id).leaf).not.toBe(descendant);
  const confirmed = await f.startAt(descendant, submit);
  expect(f.preparedRequests.at(-1)?.context).toContain(card.id);
  expect(
    await confirmed.worker.tool("cadence_plan", { ...plan(), checks: [] }),
  ).toMatchObject({ refused: "invalid-plan" });
  await f.publish(confirmed.worker, [f.answers.get("R")!]);
  const final = await f.publish(confirmed.worker, []);
  confirmed.worker.planResult(JSON.stringify(final));
  await f.finish(confirmed.worker);
  expect(f.state().designSubmission).toMatchObject({
    status: "ready",
    proposalId: final.proposalId,
  });
  expect(f.command.mock.calls.some(([, , r]) => r.action === "execute")).toBe(
    false,
  );
  expect(
    f.command.mock.calls.filter(([, , r]) => r.action === "research"),
  ).toHaveLength(1);
});

it.each(["new path", "reused path"])(
  "a design on the original file cannot be claimed or consumed by a copy (%s)",
  async (where) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "R");
    await f.design(a.worker);
    await f.finish(a.worker);
    const publication = f.state().design!.publication!;
    const original = f.records.sessions.find(f.id)!.path;
    const retained = join(f.root, "retained-A");
    const copy =
      where === "new path" ? join(dirname(original), "import.jsonl") : original;
    const head = f.head(f.id).leaf;
    const submit = () => {
      const state = f.state();
      const d = state.design!;
      const edited = f.workbench.cadence.editDesign(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId: f.id,
          revision: state.revision,
          designId: d.id,
          answers: reviseDesign(d, d.answers, true).answers,
        },
        {
          attachmentId: randomUUID(),
          authority: "browser",
          accessGeneration: 1,
        },
      );
      if (edited.kind !== "cadence-design-edited") throw Error("edit");
      return f.coordinator(
        f.id,
        head,
        designSummary(edited.state.design!),
        "design",
      );
    };
    renameSync(original, retained);
    copyFileSync(retained, copy);
    expect(f.records.sessions.list().map((row) => row.path)).toEqual([copy]);
    const b = await submit();
    await f.publish(b.worker, []);
    expect(f.state().design).toMatchObject({
      publication,
      investigations: [f.answers.get("R")],
    });
    await f.ask(b.worker, "B only");
    await f.publish(b.worker, [f.answers.get("B only")!]);
    await f.finish(b.worker);
    renameSync(copy, join(f.root, "retained-B"));
    renameSync(retained, original);
    expect(f.records.sessions.list().map((row) => row.path)).toEqual([
      original,
    ]);
    const back = await submit();
    expect(
      await back.worker.tool("cadence_plan", { ...plan(), checks: [] }),
    ).toMatchObject({ refused: "invalid-plan" });
    await f.publish(back.worker, [f.answers.get("R")!]);
    await f.publish(back.worker, []);
    await f.finish(back.worker);
  },
);

it("an import recycling a deleted inode cannot submit the browser design's evidence", async () => {
  const identify = identity.sessionFileSource;
  let birthtimeNs = 1000n;
  const stat = vi
    .spyOn(identity, "sessionFileSource")
    .mockImplementation((path) =>
      identify(path, { dev: 1n, ino: 2n, birthtimeNs }),
    );
  try {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "R");
    await f.design(a.worker);
    await f.finish(a.worker);
    const publication = f.state().design!.publication!;
    expect(publication.source).toBeTruthy();
    const head = f.head(f.id).leaf;
    const file = f.records.sessions.find(f.id)!.path;
    const bytes = readFileSync(file);
    unlinkSync(file);
    writeFileSync(file, bytes);
    birthtimeNs++;
    expect(f.head(f.id).leaf).toEqual(head);
    const b = await f.startAt(head, "use your recommendations");
    await f.publish(b.worker, []);
    expect(f.state().design).toMatchObject({
      publication,
      investigations: [f.answers.get("R")],
    });
    await f.finish(b.worker);
  } finally {
    stat.mockRestore();
  }
});

it("pins the accepted file before the submitting worker's first tool call", async () => {
  const f = coordinatorFixture();
  const a = await f.startAt(null);
  await f.ask(a.worker, "R");
  await f.design(a.worker);
  await f.finish(a.worker);
  const b = await f.startAt(f.head(f.id).leaf, "use your recommendations");
  const file = f.records.sessions.find(f.id)!.path;
  const retained = join(f.root, "retained");
  renameSync(file, retained);
  copyFileSync(retained, file); // Includes B's delivered submission.
  await f.ask(b.worker, "unbound");
  await f.publish(b.worker, []);
  expect(f.state().design?.investigations).toEqual([f.answers.get("R")]);
  await f.finish(b.worker);
});

it.each(["session and entry", "no publication"])(
  "a legacy design with %s stays readable but cannot hand off research",
  async (legacy) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    await f.ask(a.worker, "R");
    await f.design(a.worker);
    await f.finish(a.worker);
    const path = f.workbench.cadence.records.path(f.id);
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (legacy === "no publication") delete record.state.design.publication;
    else delete record.state.design.publication.source;
    writeFileSync(path, JSON.stringify(record));
    const b = await f.startAt(f.head(f.id).leaf, "use your recommendations");
    expect(f.state().design).toMatchObject({
      id: record.state.design.id,
      submitted: true,
    });
    await f.publish(b.worker, []);
    expect(f.state().design?.investigations).toEqual([f.answers.get("R")]);
    await f.finish(b.worker);
  },
);

it.each([
  "original",
  "copy",
  "sibling",
  "error",
  "duplicate",
  "error and success",
])(
  "a design settlement read gap is resolved only by its original successful result (%s)",
  async (scenario) => {
    const f = coordinatorFixture();
    const a = await f.startAt(null);
    const steer = f.input(a, "steer", "B", { coordinator: true });
    const at = a.worker.turn(steer, "B", a.commandId);
    await f.ask(a.worker, "R");
    const result = await a.worker.tool(
      "cadence_design",
      { questions: designQuestionsFixture },
      false,
    );
    a.worker.designResult(
      result,
      scenario === "error" || scenario === "error and success",
    );
    if (scenario === "duplicate" || scenario === "error and success")
      a.worker.designResult(result);
    const file = f.records.sessions.find(f.id)!.path;
    const retained = join(f.root, "held");
    renameSync(file, retained);
    await f.finish(a.worker);
    if (scenario === "copy") copyFileSync(retained, file);
    else renameSync(retained, file);
    const head =
      scenario === "sibling" ? a.worker.branchFrom(at) : f.head(f.id).leaf;
    const confirm = await f.startAt(head, "use your recommendations");
    await f.publish(
      confirm.worker,
      scenario === "original" ? [f.answers.get("R")!] : [],
    );
    await f.finish(confirm.worker);
    if (scenario === "copy") {
      renameSync(retained, file);
      const original = await f.startAt(
        f.head(f.id).leaf,
        "use your recommendations",
      );
      await f.publish(original.worker, [f.answers.get("R")!]);
      await f.finish(original.worker);
    }
    expect(f.join).toHaveBeenCalledTimes(1);
  },
);

it("does not attest a copied tool result when the file changes before settlement", async () => {
  const f = coordinatorFixture();
  const a = await f.startAt(null);
  await f.ask(a.worker, "R");
  await f.design(a.worker);
  const original = f.records.sessions.find(f.id)!.path;
  const retained = join(f.root, "retained-A");
  renameSync(original, retained);
  copyFileSync(retained, original);
  await f.finish(a.worker);
  expect(f.state().design!.publication).toBeUndefined();
  const confirm = await f.startAt(
    f.head(f.id).leaf,
    "use your recommendations",
  );
  await f.publish(confirm.worker, []);
  await f.finish(confirm.worker);
});

it.each([
  "completed",
  "failed",
  "canceled",
  "unknown",
  "moved",
  "quarantined",
] as const)(
  "a design completion waits for durable single-message settlement (%s)",
  async (end) => {
    const f = fixture(),
      auth = deferred(),
      drained = deferred();
    f.holdSettlement(auth.promise);
    const finishDesign =
      vi.fn<NonNullable<ConversationControl["finishDesign"]>>();
    const run = await f.start(randomUUID(), "Plan these choices", null, {
      instructions: "Coordinate.",
      accept() {},
      onTool: async (_name, _args, _signal, delivered) => ({
        source: delivered()?.source,
      }),
      settle: async () => drained.resolve(),
      finishDesign,
    });
    run.worker.ready();
    const waiting = f.input(run, "queue", "Never mixed into this plan", {
      coordinator: true,
    });
    const withdrawal = f.withdraw(run, waiting);
    run.worker.withdrawn(true);
    expect(await withdrawal).toMatchObject({ kind: "accepted" });
    expect(f.state(waiting)).toMatchObject({
      user: null,
      status: "canceled",
      notice: WITHDRAWN,
    });
    const late = f.input(run, "queue", "Still queued at closure", {
      coordinator: true,
    });
    const planReceipt = { proposalId: randomUUID(), digest: "a".repeat(64) };
    run.worker.turn(run.commandId, "Plan these choices");
    expect(await run.worker.tool("cadence_plan", {})).toMatchObject({
      source: expect.any(String),
    });
    run.worker.planResult(JSON.stringify(planReceipt));
    run.worker.end(
      end === "moved" || end === "quarantined" ? "completed" : end,
    );
    await drained.promise;
    expect(finishDesign).not.toHaveBeenCalled();
    if (end === "moved") run.worker.terminal("After the proposal");
    if (end === "quarantined") f.owner.quarantine();
    auth.resolve();
    await f.settled[0];
    if (end === "completed")
      expect(f.state(late)).toMatchObject({
        status: "canceled",
        user: null,
        notice: NOT_DELIVERED,
      });
    const status = end === "moved" || end === "quarantined" ? "unknown" : end;
    expect(finishDesign.mock.calls).toEqual([
      [
        status === "completed"
          ? {
              status,
              leaf: f.head(run.conversationId).leaf,
              source: expect.any(String),
              fileSeal: createHash("sha256")
                .update(
                  readFileSync(
                    f.records.sessions.find(run.conversationId)!.path,
                  ),
                )
                .digest("hex"),
              planReceipt,
            }
          : { status },
      ],
    ]);
    expect(f.records.latestRun(run.conversationId)?.settled).toBe(
      end !== "unknown" && end !== "quarantined",
    );
  },
);

it.each([
  "This call is larger than the limit and was not sent",
  "Invalid coordinator input: policy.installs: expected boolean",
  'Validation failed for tool "cadence_plan": missing goal',
])(
  "a replacement rejected before the plan bridge leaves no final publication receipt: %s",
  async (failure) => {
    const f = fixture();
    const finishDesign =
      vi.fn<NonNullable<ConversationControl["finishDesign"]>>();
    const run = await f.start(randomUUID(), "Plan", null, {
      instructions: "Coordinate.",
      accept() {},
      onTool: async (_name, _args, _signal, delivered) => ({
        source: delivered()?.source,
      }),
      settle: async () => {},
      finishDesign,
    });
    run.worker.turn(run.commandId, "Plan");
    expect(await run.worker.tool("cadence_plan", {})).toMatchObject({
      source: expect.any(String),
    });
    run.worker.planResult(
      JSON.stringify({ proposalId: randomUUID(), digest: "b".repeat(64) }),
    );
    run.worker.planResult(failure, true);
    run.worker.end();
    await f.settled[0];
    expect(finishDesign.mock.calls).toEqual([
      [
        {
          status: "completed",
          leaf: f.head(run.conversationId).leaf,
          source: expect.any(String),
          fileSeal: createHash("sha256")
            .update(
              readFileSync(f.records.sessions.find(run.conversationId)!.path),
            )
            .digest("hex"),
          planReceipt: undefined,
        },
      ],
    ]);
  },
);

it("plan approval binds the run of the newest message: a coordinator turn takes messages and stays the approvable head once all of it settled", async () => {
  const f = fixture();
  const finishDesign =
    vi.fn<NonNullable<ConversationControl["finishDesign"]>>();
  const control: ConversationControl = {
    instructions: "Coordinate.",
    accept() {},
    onTool: async () => ({}),
    settle: async () => {},
    finishDesign,
  };
  const id = randomUUID();
  const launch = f.start(id, "Plan it", null, control);
  const [commandId] = f.records.index(id).commands;
  expect(f.records.read(f.records.path(commandId, "state.json"))).toMatchObject(
    { status: "queued" },
  );
  const run = await launch;
  run.worker.ready();
  // An ordinary conversation's message cannot join a coordinator turn.
  expect(await code(() => f.input(run, "steer", "Ordinary"))).toBe("conflict");
  const steer = f.input(run, "steer", "Also consider X", { coordinator: true }),
    queued = f.input(run, "queue", "Never delivered", { coordinator: true });
  // Live: the run is the newest, and it is not settled.
  expect(f.records.latestRun(id)).toEqual({
    commandId: run.commandId,
    settled: false,
  });
  run.worker.turn(run.commandId, "Plan it", undefined, "toolUse");
  const steered = run.worker.turn(steer, "Also consider X", run.commandId);
  run.worker.end();
  await f.settled[0];
  // An ordinary grant can bind the entire settled run. A design certificate
  // cannot attribute the steered reply to the originally submitted answers.
  expect(finishDesign.mock.calls).toEqual([[{ status: "unknown" }]]);
  // The index ends with messages sent into the run; the run is still the one
  // approval binds, settled only because every one of them is.
  expect(f.records.index(id).commands).toEqual([run.commandId, steer, queued]);
  expect(f.records.latestRun(id)).toEqual({
    commandId: run.commandId,
    settled: true,
  });
  // The branch must end in the turn of the newest message Pi was given.
  const head = f.records.approvalHead(id, run.commandId);
  expect(head).toBe(f.head(id).leaf);
  expect(f.steps(id, head, 1).turn.id).toBe(steered);
  expect(await code(() => f.records.approvalHead(id, steer))).toBe("stale");
  // A terminal message after it is a newer turn: the grant no longer binds.
  run.worker.terminal("Typed in the terminal");
  expect(await code(() => f.records.approvalHead(id, run.commandId))).toBe(
    "stale",
  );

  // A message a dead owner left unsettled keeps its run from being settled.
  const g = fixture();
  const cut = await g.start(randomUUID(), "Plan it", null, control);
  cut.worker.ready();
  g.input(cut, "queue", "Queued at the crash", { coordinator: true });
  expect(fixture(g.root).records.latestRun(cut.conversationId)).toEqual({
    commandId: cut.commandId,
    settled: false,
  });
});

it("text staging checks offsets, the final digest, caller lifetime and the exact live input mode", () => {
  let now = 0;
  const store = new ConversationText(() => now);
  const caller = {
    authority: "browser" as const,
    attachmentId: randomUUID(),
    accessGeneration: 1,
  };
  const data = "汉".repeat(65536);
  const body = `${data}🙂`;
  const send = {
    kind: "conversation-input" as const,
    commandId: randomUUID(),
    conversationId: randomUUID(),
    epoch: randomUUID(),
    turnId: randomUUID(),
    mode: "queue" as const,
    text: "",
    textRef: textReference(body),
  };
  const part = {
    kind: "text-upload" as const,
    send,
    commandId: randomUUID(),
    offset: 0,
    data,
  };
  const last = {
    ...part,
    commandId: randomUUID(),
    offset: data.length,
    data: "🙂",
  };
  try {
    store.upload(part, caller);
    expect(() => store.claim(send, caller)).toThrow("stale");
    expect(() => store.upload(part, caller)).toThrow("conflict");
    expect(() => store.upload({ ...last, data: "🙃" }, caller)).toThrow(
      "invalid",
    );
    expect(() => store.claim(send, caller)).toThrow("stale");
    for (const finish of ["detach", "expire", "claim"]) {
      store.upload(part, caller);
      store.upload(last, caller);
      expect(() => store.claim({ ...send, mode: "steer" }, caller)).toThrow(
        "stale",
      );
      if (finish === "detach") store.detach(caller.attachmentId);
      if (finish === "expire") now += 60 * 60_000;
      if (finish === "claim") expect(store.claim(send, caller).text).toBe(body);
      expect(() => store.claim(send, caller)).toThrow("stale");
    }
  } finally {
    store.clear();
  }
});

it("multipart Send binds the exact view and caller and recovers a failed message without replay", async () => {
  const f = fixture();
  const caller = {
    authority: "browser" as const,
    attachmentId: randomUUID(),
    accessGeneration: 1,
  };
  const body = "汉".repeat(65535) + "🙂\n" + "x".repeat(8000);
  const original = f.message(randomUUID(), body);
  const wire = await uploadMessage(
    {
      workbenchCommand: async (command) => {
        expect(command.kind).toBe("text-upload");
        return {
          kind: "ok",
          value: decodeWorkbenchResult(
            await f.workbench.command(command, caller),
          ),
        };
      },
    },
    original,
    () => true,
  );
  expect(f.settled).toHaveLength(0);
  expect(JSON.stringify(wire).length).toBeLessThan(1024);
  expect(() =>
    f.workbench.command({ ...wire, head: randomUUID() }, caller),
  ).toThrow("stale");
  expect(() =>
    f.workbench.command(wire, { ...caller, attachmentId: randomUUID() }),
  ).toThrow("stale");
  const receipt = await f.workbench.command(wire, caller);
  expect(receipt).toEqual({ kind: "accepted", commandId: original.commandId });
  await vi.waitFor(() => expect(child.launch).toHaveBeenCalledOnce());
  expect(child.launch.mock.calls[0][3].body).toBe(body);
  expect(decodeWorkerPublicRequest(f.preparedRequests[0])).toMatchObject({
    prompt: "",
    promptRef: { bytes: Buffer.byteLength(body) },
  });
  expect(await f.workbench.command(wire, caller)).toEqual(receipt);
  expect(f.settled).toHaveLength(1);
  f.conversations.interrupt(
    original.conversationId,
    original.commandId,
    f.epoch,
  );
  await f.settled[0];
  const reopened = fixture(f.root);
  const head = reopened.head(original.conversationId);
  expect(head.attempt?.text).not.toBe(body);
  const request = {
    kind: "conversation-text" as const,
    id: original.conversationId,
    commandId: original.commandId,
    sha256: head.attempt!.textRef!.sha256,
    offset: 0,
  };
  expect(() =>
    reopened.workbench.read({ ...request, id: randomUUID() }),
  ).toThrow("stale");
  let result = "";
  for (;;) {
    const part = decodeWorkbenchResult(
      await reopened.workbench.read({ ...request, offset: result.length }),
    );
    if (part.kind !== "conversation-text") throw Error("part");
    result += part.data;
    if (part.next === null) break;
    expect(part.next).toBe(result.length);
  }
  expect(result).toBe(body);
  reopened.secrets(["xxxxxxxx"]);
  expect(() => reopened.workbench.read(request)).toThrow("stale");
});

it("a queued long input keeps a bounded admission and can be put back whole after restart", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  const text = "长🙂".repeat(9000);
  const id = f.input(run, "queue", text);
  expect(run.worker.received.at(-1)).toMatchObject({ id, text });
  expect(f.records.accepted(id)?.command).toMatchObject({
    text: "",
    textRef: { bytes: Buffer.byteLength(text) },
  });
  run.worker.end("failed");
  await f.settled[0];
  const g = fixture(f.root);
  const [missed] = g.head(run.conversationId).undelivered!;
  expect(missed.commandId).toBe(id);
  expect(
    g.records.textPart({
      kind: "conversation-text",
      id: run.conversationId,
      commandId: id,
      sha256: missed.textRef!.sha256,
      offset: 0,
    }),
  ).toEqual({ kind: "conversation-text", data: text, next: null });
});

it("a head read stays one bounded reply with eight long undelivered messages", async () => {
  const f = fixture();
  const run = await f.start();
  run.worker.ready();
  // A full preview budget, every character escaped when encoded.
  const text = '"'.repeat(16 * 1024);
  for (let n = 0; n < WAITING_INPUTS; n++) f.input(run, "queue", text);
  const pending: WorkbenchResult = f.head(run.conversationId);
  expect(Buffer.byteLength(JSON.stringify(pending))).toBeLessThan(8 * 1024);
  run.worker.end("failed");
  await f.settled[0];
  const head = f.head(run.conversationId);
  expect(head.undelivered).toHaveLength(WAITING_INPUTS);
  expect(Buffer.byteLength(JSON.stringify(head))).toBeLessThan(300 * 1024);
  // An ordinary message of that length is stated whole.
  const plain = await f.start();
  plain.worker.ready();
  const whole = "a".repeat(16 * 1024);
  f.input(plain, "queue", whole);
  plain.worker.end("failed");
  await f.settled[1];
  expect(f.head(plain.conversationId).undelivered?.[0].text).toBe(whole);
});

it("the reasons recorded for an undelivered message are words the browser can say in its reader's language", () => {
  // The WebUI translates a notice by its exact text; a reworded reason would
  // silently fall back to English there.
  const translations = readFileSync(
    new URL("../web/src/i18n/zh.ts", import.meta.url),
    "utf8",
  );
  for (const notice of [NOT_DELIVERED, UNOBSERVED])
    expect(translations).toContain(`"${notice}":`);
});

it("coordinator turns keep static instructions in request.instructions and dynamic context in request.context", async () => {
  const f = fixture();
  const staticInstructions = "STATIC COORDINATOR POLICY.";
  const dynamicContext = `CONVERSATION CONTEXT (data): route\n${"R".repeat(8192)}`;
  const control: ConversationControl = {
    instructions: staticInstructions,
    context: ({ cwd, checkoutRoot }) =>
      `${dynamicContext}\ncwd=${cwd};root=${checkoutRoot}`,
    accept() {},
    onTool: async () => ({}),
    settle: async () => {},
  };
  const run = await f.start(randomUUID(), "Plan it", null, control);
  run.worker.ready();
  run.worker.turn(run.commandId, "Plan it");
  run.worker.end();
  await f.settled[0];
  expect(f.preparedRequests).toHaveLength(1);
  expect(f.preparedRequests[0].instructions).toBe(staticInstructions);
  expect(f.preparedRequests[0].context).toContain(dynamicContext);
  expect(f.preparedRequests[0].context).toContain("cwd=");
  expect(f.preparedRequests[0].instructions).not.toContain(
    "CONVERSATION CONTEXT",
  );

  // Even a minimal ConversationControl without a context builder puts
  // CONVERSATION CONTEXT in request.context instead of request.instructions.
  const fallbackRun = await f.start(randomUUID(), "Plan again", null, {
    instructions: "MINIMAL POLICY.",
    accept() {},
    onTool: async () => ({}),
    settle: async () => {},
  });
  fallbackRun.worker.ready();
  fallbackRun.worker.turn(fallbackRun.commandId, "Plan again");
  fallbackRun.worker.end();
  await f.settled[1];
  expect(f.preparedRequests[1].instructions).toBe("MINIMAL POLICY.");
  expect(f.preparedRequests[1].context).toContain(
    "CONVERSATION CONTEXT (data):",
  );
});
