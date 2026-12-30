// @module-tag slow
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  liveFileKey,
  sessionFileSource,
} from "../src/conversation-identity.ts";
import { LOOP_NOTICE } from "../src/coordinator-status.ts";
import { WRITER_PIN } from "../src/coordinator-tools.ts";
import {
  designSummary,
  reviseDesign,
} from "../src/service/contracts/design.ts";
import type {
  WorkbenchCommand,
  WorkbenchRead,
} from "../src/service/contracts/workbench.ts";
import { sessionDirectory } from "../src/service/pi-sessions.ts";
import { ServiceClient } from "../src/service-client.ts";
import type { HttpServiceTransport } from "../src/service-http-client.ts";
import { TITLE_SYSTEM_PROMPT } from "../src/session-title.ts";
import {
  legacyWorkerEnvelope,
  runProcess,
  safeChildEnv,
} from "../src/subagent-process.ts";
import { acceptingFixture } from "./helpers/accepting-fixture.ts";
import { nativeBuild } from "./helpers/source-build.ts";
import { plan as fixturePlan } from "./helpers/workflow-plan.ts";

async function sdkWriter(birthtime: boolean, existing = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coordinator-writer-")));
  const sessions = join(root, "sessions");
  mkdirSync(sessions);
  const plan = {
    goal: "goal",
    spec: "## Acceptance\ntest",
    delivery: "working-copy",
    checks: ["true"],
  };
  let requests = 0;
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body?.messages?.[0]?.content === TITLE_SYSTEM_PROMPT) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        connection: "close",
      });
      for (const [part, reason] of [
        [{ role: "assistant", content: "<title>none</title>" }, null],
        [{}, "stop"],
      ])
        res.write(
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`,
        );
      res.end("data: [DONE]\n\n");
      return;
    }
    const first = ++requests === 1;
    const delta = first
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call-plan",
              type: "function",
              function: {
                name: "cadence_deliver",
                arguments: JSON.stringify(plan),
              },
            },
          ],
        }
      : { role: "assistant", content: "Done" };
    res.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "close",
    });
    for (const [part, reason] of [
      [delta, null],
      [{}, first ? "tool_calls" : "stop"],
    ])
      res.write(
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`,
      );
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  try {
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("fixture address");
    const envelope = legacyWorkerEnvelope({
      cwd: root,
      model: {
        id: "fixed",
        name: "Fixture",
        provider: "fixture",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        reasoning: false,
        input: ["text"],
        contextWindow: 64000,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      kind: "research",
      auth: { ok: true, apiKey: "fixture-only" },
      prompt: "Start delivery.",
      instructions: "Use cadence_deliver.",
    });
    const id = randomUUID();
    const original = existing ? join(sessions, `existing_${id}.jsonl`) : null;
    if (original)
      writeFileSync(
        original,
        `${[
          {
            type: "session",
            version: 3,
            id,
            cwd: root,
            timestamp: new Date().toISOString(),
          },
          {
            type: "message",
            id: "aabbccdd",
            parentId: null,
            timestamp: new Date().toISOString(),
            message: {
              role: "user",
              content: "earlier",
              timestamp: Date.now(),
            },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n")}\n`,
      );
    const calls: unknown[] = [];
    const noBirthtime = `import fs from 'node:fs';const stat=fs.fstatSync;fs.fstatSync=(...args)=>{const s=stat(...args);if(typeof s.birthtimeNs==='bigint')s.birthtimeNs=0n;return s}`;
    const result = await runProcess({
      command: process.execPath,
      args: [
        ...(!birthtime
          ? [
              "--import",
              `data:text/javascript,${encodeURIComponent(noBirthtime)}`,
            ]
          : []),
        fileURLToPath(new URL("../src/sdk-worker.mjs", import.meta.url)),
      ],
      cwd: root,
      env: {
        ...safeChildEnv(),
        HOME: root,
        USERPROFILE: root,
        PI_CODING_AGENT_DIR: root,
      },
      input: JSON.stringify({
        ...envelope,
        conversation: {
          coordinator: true,
          agentDir: root,
          session: {
            id,
            file: original,
            head: original ? "aabbccdd" : null,
            dir: sessions,
          },
        },
      }),
      protocol: true,
      expectedRequest: envelope.request,
      childRunId: envelope.request.childRunId,
      signal: new AbortController().signal,
      onCoordinator: async (name, args, _signal, writer) => {
        calls.push({ name, args, writer });
        return { notice: "published" };
      },
    });
    expect(result.outcome, result.output).toBe("completed");
    const file = join(sessions, readdirSync(sessions)[0]);
    const history = readFileSync(file, "utf8");
    const user = history
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .findLast((e) => e.message?.role === "user").id;
    const stat = statSync(file, { bigint: true });
    const source =
      (birthtime && sessionFileSource(file, stat)) || liveFileKey(file, stat);
    expect(history).not.toContain(source);
    const pinned = !original && (!birthtime || !sessionFileSource(file, stat));
    const writer = {
      source: original ? null : source,
      run: envelope.request.runId,
      command: envelope.request.runId,
      user,
    };
    expect(calls).toEqual([
      ...(pinned ? [{ name: WRITER_PIN, args: {}, writer }] : []),
      { name: "cadence_deliver", args: plan, writer },
    ]);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  }
}

it.each([true, false])(
  "the SDK writer carries the first user and file identity across coordinator IPC, outside plan arguments (birthtime: %s)",
  async (birthtime) => sdkWriter(birthtime),
  30000,
);

it(
  "the SDK writer of an existing session sends the actual command and user over IPC",
  async () => sdkWriter(true, true),
  30000,
);

it("persistent SDK coordinator investigates, clarifies, proposes without editing; one exact approval integrates and exit does not inherit authority", async () => {
  const f = await acceptingFixture("generated");
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: f.root, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "baseline");
    const b = await f.client.session();
    if (b.kind !== "ok") throw Error("bootstrap");
    const catalog = await f.client.models();
    if (catalog.kind !== "ok") throw Error("catalog");
    const chosen = await f.client.chooseModel({
      expected: catalog.value.version,
      choice: {
        provider: "fixture",
        model: "fixed",
        api: "openai-completions",
        thinking: "off",
      },
    });
    if (chosen.kind !== "ok") throw Error(JSON.stringify(chosen));
    const read = async (r: WorkbenchRead) => {
      const v = await f.client.workbenchRead(r);
      if (v.kind !== "ok") throw Error(JSON.stringify(v));
      return v.value;
    };
    const command = async (c: WorkbenchCommand) => {
      const r = await f.client.workbenchCommand(c);
      if (r.kind !== "ok") throw Error(JSON.stringify(r));
      return r.value;
    };
    const id = randomUUID();
    let head: string | null = null;
    const state = async () => {
      const v = await read({ kind: "cadence-conversation", id });
      if (v.kind !== "cadence-conversation") throw Error("state");
      return v.state;
    };
    async function send(
      text: string,
      intent: "enter" | "message" | "exit" = "message",
    ) {
      const commandId = randomUUID(),
        s = await state();
      await command({
        kind: "cadence-send",
        commandId,
        conversationId: id,
        head,
        text,
        intent,
        revision: s.revision,
        model:
          chosen.kind === "ok"
            ? chosen.value.version
            : catalog.kind === "ok"
              ? catalog.value.version
              : never(),
      });
      const current = {
        kind: "conversation",
        id,
        leaf: null,
        known: null,
      } as const;
      let view = await read(current);
      for (let i = 0; i < 750; i++) {
        view = await read(current);
        if (
          view.kind === "conversation" &&
          !["queued", "running"].includes(view.summary?.status ?? "queued")
        )
          break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(
        view.kind === "conversation" && view.summary?.status,
        JSON.stringify(view),
      ).toBe("completed");
      if (view.kind === "conversation") head = view.leaf;
      return state();
    }
    f.mode("coordinator");
    await send("/cadence inspect the fixture", "enter");
    expect((await state()).enabled).toBe(true);
    const investigated = await state();
    expect(investigated.runs).toHaveLength(1);
    const investigation = await read({
      kind: "workflow",
      id: investigated.runs[0],
    });
    if (
      investigation.kind !== "workflow" ||
      investigation.response.type !== "run"
    )
      throw Error("investigation");
    const step = investigation.response.run.steps[0];
    expect(step.childRunId).toBeTruthy();
    const transcript = await read({
      kind: "workflow-transcript",
      id: investigated.runs[0],
      stepId: step.id,
    });
    expect(
      transcript.kind === "workflow-transcript" &&
        transcript.turn?.items.some((item) => item.name === "read"),
    ).toBe(true);
    expect(JSON.stringify(transcript)).not.toContain(
      "fabricated-accepting-key",
    );
    const outside = await f.client.workbenchRead({
      kind: "workflow-transcript",
      id: investigated.runs[0],
      stepId: "not-an-observed-step",
    });
    expect(outside.kind).toBe("error");
    expect(existsSync(join(f.root, "a.txt"))).toBe(false);
    const s = await send("Decisions aligned, plan now");
    expect(s.runs).toHaveLength(2);
    const runId = s.runs[1];
    const blocked = await f.client.workbenchCommand({
      kind: "send",
      commandId: randomUUID(),
      conversationId: id,
      head,
      text: "write without cadence",
      model: chosen.value.version,
    });
    expect(blocked.kind).toBe("error");
    // Control-plane conversation must not wait on the execution checkout barrier.
    await send("status please");
    let run = await read({ kind: "workflow", id: runId });
    for (let i = 0; i < 1000; i++) {
      run = await read({ kind: "workflow", id: runId });
      if (
        run.kind === "workflow" &&
        run.response.type === "run" &&
        !["queued", "running"].includes(run.response.run.status)
      )
        break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(
      run.kind === "workflow" &&
        run.response.type === "run" &&
        run.response.run.status,
      JSON.stringify(run),
    ).toBe("completed");
    expect(readFileSync(join(f.root, "a.txt"), "utf8")).toContain(
      "implemented",
    );
    expect((await state()).enabled).toBe(true);
    expect(
      f.observations
        .filter((o) => o.tools.includes("cadence_deliver"))
        .every(
          (o) => !o.tools.some((t) => ["write", "edit", "bash"].includes(t)),
        ),
    ).toBe(true);
    await send("exit cadence", "exit");
    expect((await state()).enabled).toBe(false);
  } finally {
    await f.close();
  }
}, 60000);
function never(): never {
  throw Error("model");
}

it("mode survives owner restart without replay or model restoration on reads; explicit restore uses a fresh source identity and exit needs no model", async () => {
  const f = await acceptingFixture("generated");
  try {
    let client = f.client;
    const boot = await client.session();
    if (boot.kind !== "ok") throw Error("session");
    const models = await client.models();
    if (models.kind !== "ok") throw Error("models");
    const selected = await client.chooseModel({
      expected: models.value.version,
      choice: {
        provider: "fixture",
        model: "fixed",
        api: "openai-completions",
        thinking: "off",
      },
    });
    if (selected.kind !== "ok") throw Error("selection");
    f.mode("coordinator");
    const id = randomUUID(),
      commandId = randomUUID();
    const accepted = await client.workbenchCommand({
      kind: "cadence-send",
      commandId,
      conversationId: id,
      head: null,
      text: "/cadence",
      model: selected.value.version,
      revision: 0,
      intent: "enter",
    });
    expect(accepted.kind).toBe("ok");
    const entered = await settleTurn(client, id);
    const contacts = f.contacts();
    const restarted = await f.restart();
    client = restarted.client;
    const state = await client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    expect(
      state.kind === "ok" &&
        state.value.kind === "cadence-conversation" &&
        state.value.state.enabled,
    ).toBe(true);
    const empty = await client.models();
    expect(empty.kind === "ok" && empty.value.selected).toBeNull();
    expect(f.contacts()).toBe(contacts);
    const restored = await client.workbenchCommand({
      kind: "restore-model",
      commandId: randomUUID(),
      epoch: restarted.epoch,
    });
    expect(restored.kind).toBe("ok");
    const current = await client.models();
    if (current.kind !== "ok") throw Error("restored model");
    expect(current.value.selected?.sourceSelectionId).not.toBe(
      selected.value.selected?.sourceSelectionId,
    );
    const prefs = readFileSync(
      join(f.dir, "agent", "cadence", "settings.json"),
      "utf8",
    );
    expect(prefs).not.toContain("sourceSelectionId");
    expect(prefs).not.toContain("fabricated-accepting-key");
    // A partially written 2.0.21 control record (head without a recorded turn)
    // and stray entries must not block startup or hide other conversations.
    const partial = randomUUID(),
      records = join(f.c.directory, "conversation-workflows-v1");
    mkdirSync(join(records, partial), { mode: 0o700 });
    const partialBytes = JSON.stringify({
      schema: "cadence-conversation-workflow/1",
      state: {
        id: partial,
        revision: 1,
        enabled: true,
        head: randomUUID(),
        proposal: null,
        runs: [],
      },
    });
    writeFileSync(join(records, partial, "state.json"), partialBytes, {
      mode: 0o600,
    });
    writeFileSync(
      join(
        f.c.directory,
        "conversations-v1",
        "control-links",
        `${partial}.json`,
      ),
      JSON.stringify({
        schema: "cadence-conversation-control/1",
        conversationId: partial,
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(records, "stray.txt"), "not a record", { mode: 0o600 });
    const restartedAgain = await f.restart();
    client = restartedAgain.client;
    const catalog = await client.models();
    if (catalog.kind !== "ok") throw Error("models");
    expect(await client.workbenchRead({ kind: "conversations" })).toMatchObject(
      { kind: "ok", value: { entries: [{ id, cadence: true }] } },
    );
    const degraded = await client.workbenchRead({
      kind: "cadence-conversation",
      id: partial,
    });
    expect(degraded).toMatchObject({
      kind: "ok",
      value: { state: { enabled: true } },
    });
    expect(
      degraded.kind === "ok" &&
        degraded.value.kind === "cadence-conversation" &&
        degraded.value.state.notice,
    ).toBeTruthy();
    expect(await client.workbenchRead({ kind: "workflow-active" })).toEqual({
      kind: "ok",
      value: { kind: "workflow-active", runs: [], links: [] },
    });
    expect(readFileSync(join(records, partial, "state.json"), "utf8")).toBe(
      partialBytes,
    );
    const mode = await client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    if (mode.kind !== "ok" || mode.value.kind !== "cadence-conversation")
      throw Error("mode");
    const exit = await client.workbenchCommand({
      kind: "cadence-send",
      commandId: randomUUID(),
      conversationId: id,
      head: entered.leaf,
      text: "exit cadence",
      model: catalog.value.version,
      revision: mode.value.state.revision,
      intent: "exit",
    });
    expect(exit.kind).toBe("ok");
    await settleTurn(client, id);
    const exited = await client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    expect(
      exited.kind === "ok" &&
        exited.value.kind === "cadence-conversation" &&
        exited.value.state.enabled,
    ).toBe(false);
    expect(f.contacts()).toBe(contacts);
  } finally {
    await f.close();
  }
}, 60000);
async function settleTurn(
  client: typeof import("../src/service-client.ts").ServiceClient.prototype,
  id: string,
  expected: "completed" | "failed" = "completed",
) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const v = await client.workbenchRead({
      kind: "conversation",
      id,
      leaf: null,
      known: null,
    });
    if (
      v.kind === "ok" &&
      v.value.kind === "conversation" &&
      v.value.summary &&
      !["queued", "running"].includes(v.value.summary.status)
    ) {
      expect(v.value.summary.status, JSON.stringify(v)).toBe(expected);
      return v.value;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("turn did not settle");
}

it("a real coordinator loop retains its stop reason after settlement and the next Send works", async () => {
  const f = await acceptingFixture("generated");
  try {
    expect((await f.client.session()).kind).toBe("ok");
    const catalog = await f.client.models();
    if (catalog.kind !== "ok") throw Error("catalog");
    const choice = await f.client.chooseModel({
      expected: catalog.value.version,
      choice: {
        provider: "fixture",
        model: "fixed",
        api: "openai-completions",
        thinking: "off",
      },
    });
    if (choice.kind !== "ok") throw Error("model");
    const id = randomUUID(),
      commandId = randomUUID();
    const send = {
      kind: "cadence-send" as const,
      commandId,
      conversationId: id,
      head: null,
      text: "/cadence observe",
      model: choice.value.version,
      revision: 0,
      intent: "enter" as const,
    };
    f.mode("invalid-status");
    expect((await f.client.workbenchCommand(send)).kind).toBe("ok");
    const failed = await settleTurn(f.client, id, "failed");
    expect(f.contacts()).toBe(3);
    const command = join(
      f.c.directory,
      "conversation-commands-v1",
      "commands",
      commandId,
    );
    expect(
      JSON.parse(readFileSync(join(command, "native.json"), "utf8")),
    ).toMatchObject({
      outcome: "failed",
      closure: "direct-child-closed",
      exitCode: 1,
      stop: { source: "coordinator", reason: "coordinator-tool-loop" },
    });
    const current = await f.client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    if (current.kind !== "ok" || current.value.kind !== "cadence-conversation")
      throw Error("state");
    const { state } = current.value;
    expect(state).toMatchObject({ enabled: true, runs: [] });
    f.mode("coordinator");
    expect(
      (
        await f.client.workbenchCommand({
          ...send,
          commandId: randomUUID(),
          head: failed.leaf,
          revision: state.revision,
          intent: "message",
          text: "status please",
        })
      ).kind,
    ).toBe("ok");
    const next = await settleTurn(f.client, id);
    expect(
      await f.client.workbenchRead({
        kind: "conversation-turn",
        id,
        leaf: next.leaf,
        ordinal: 0,
        before: null,
      }),
    ).toMatchObject({
      kind: "ok",
      value: {
        turn: {
          status: "failed",
          notice: expect.stringContaining(
            `${LOOP_NOTICE} cadence_status: stepId:`,
          ),
        },
      },
    });
    expect(f.contacts()).toBe(5);
  } finally {
    await f.close();
  }
}, 30000);

const fullDesign = {
  name: "cadence_design",
  args: {
    questions: [
      {
        id: "dependencies",
        question: "Allow installation?",
        options: [
          { id: "none", label: "No installs", cost: "Use local files" },
          { id: "allow", label: "Allow", cost: "Downloads" },
        ],
        recommended: "none",
        reason: "Offline",
        acceptance: "No new dependencies",
        when: null,
      },
      {
        id: "scope",
        question: "Which outputs?",
        options: [
          { id: "first", label: "First", cost: "Partial" },
          { id: "both", label: "Both", cost: "More files" },
        ],
        recommended: "both",
        reason: "Complete",
        acceptance: "Outputs",
        when: null,
      },
    ],
  },
};
const researchCall = {
  name: "cadence_research",
  args: {
    goal: "Read local file",
    questions: ["Read existing.txt; preserve it."],
    roots: null,
  },
};
function slimPlan() {
  const draft = fixturePlan();
  return {
    goal: draft.goal,
    spec: `## Design\n${draft.design}\n\n## Acceptance\n${draft.acceptance}\n\n## Non-Goals\n- ${draft.decisions}`,
    delivery: "working-copy",
    installs: false,
    checks: [{ name: "outputs", command: draft.checks[0].command }],
  };
}
async function responsesFixture(
  strict?: boolean,
  multimodal?: {
    broken: boolean;
    requests: unknown[][];
    authenticated: boolean[];
  },
) {
  const replies: ({ name: string; args: object } | string)[] = [];
  const requests: {
    tools: { name: string; strict?: boolean; parameters: object }[];
    input: unknown[];
  }[] = [];
  const f = await acceptingFixture("generated", undefined, null, {
    images: !!multimodal,
    prepare: multimodal
      ? (agentDir, root) =>
          installImageFixture(agentDir, root, multimodal.broken)
      : undefined,
    responses: {
      strict,
      engineer: multimodal
        ? (input, authenticated) => {
            multimodal.requests.push(input);
            multimodal.authenticated.push(authenticated);
            const index = multimodal.requests.length;
            if (index <= 2)
              return {
                name: "generate_once_fixture_art",
                args: { cadenceKey: "frame-1", paidAuthorization: true },
              };
          }
        : undefined,
      coordinator: (request) => {
        requests.push(request);
        return replies.shift() ?? "Unexpected extra request";
      },
    },
  });
  try {
    f.mode("coordinator");
    writeFileSync(
      join(f.root, ".cadence/config.json"),
      JSON.stringify({ testFile: ["node", "{file}"] }),
    );
    execFileSync("git", ["init", "-q"], { cwd: f.root });
    await f.client.session();
    const catalog = await f.client.models();
    if (catalog.kind !== "ok") throw Error("catalog");
    const chosen = await f.client.chooseModel({
      expected: catalog.value.version,
      choice: {
        provider: "fixture",
        model: "fixed",
        api: "openai-responses",
        thinking: "off",
      },
    });
    if (chosen.kind !== "ok") throw Error(JSON.stringify(chosen));
    const id = randomUUID();
    const state = async (client = f.client) => {
      const r = await client.workbenchRead({
        kind: "cadence-conversation",
        id,
      });
      if (r.kind !== "ok" || r.value.kind !== "cadence-conversation")
        throw Error(JSON.stringify(r));
      return r.value.state;
    };
    const command = async (c: WorkbenchCommand, client = f.client) => {
      const r = await client.workbenchCommand(c);
      if (r.kind !== "ok") throw Error(JSON.stringify(r));
      return r.value;
    };
    let head: string | null = null;
    const send = async (
      text: string,
      intent: "enter" | "message" | "design",
      expected: "completed" | "failed" = "completed",
    ) => {
      const commandId = randomUUID();
      await command({
        kind: "cadence-send",
        conversationId: id,
        commandId,
        head,
        model: chosen.value.version,
        revision: (await state()).revision,
        intent,
        text,
      });
      head = (await settleTurn(f.client, id, expected)).leaf;
      expect(replies).toHaveLength(0);
      return commandId;
    };
    const edit = async (client = f.client, scope = "Both text files only") => {
      const s = await state(client);
      await command(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId: id,
          revision: s.revision,
          designId: s.design!.id,
          answers: [
            { question: "dependencies", option: "none" },
            { question: "scope", other: scope },
          ],
          head,
        },
        client,
      );
      const saved = await state(client);
      expect(saved.design?.submitted).toBe(false);
      return saved.design!;
    };
    return {
      f,
      id,
      replies,
      requests,
      send,
      state,
      edit,
      command,
      model: chosen.value.version,
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

const previewPixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function installImageFixture(agentDir: string, root: string, broken: boolean) {
  const path = join(agentDir, "models.json");
  const models = JSON.parse(readFileSync(path, "utf8"));
  models.providers.fixture.models.push({
    type: "image",
    id: "paint",
    name: "Fixture Image",
    api: "fixture-images",
    baseUrl: "https://paint.invalid/v1",
    headers: { "x-fixture": "private-image-canary" },
    input: ["text"],
    output: ["image"],
  });
  writeFileSync(path, JSON.stringify(models));
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProjectTrust: "always" }),
    { mode: 0o600 },
  );
  mkdirSync(join(agentDir, "extensions"));
  mkdirSync(join(root, ".pi/extensions"), { recursive: true });
  writeFileSync(
    join(agentDir, "extensions/images.js"),
    broken
      ? `export default () => { throw Error('private-extension-canary https://private.invalid/?sig=private-signature'); }`
      : `
    import {appendFileSync} from 'node:fs';
    export default pi => {
      const log = ${JSON.stringify(join(agentDir, "image-events"))};
      pi.on('session_start', () => {appendFileSync(log, 'start ')});
      pi.on('session_shutdown', () => {appendFileSync(log, 'stop ')});
      pi.registerProvider('fixture', {images: {'fixture-images': {async generateImages(model, context, options) {
        if(model.id !== 'paint' || model.baseUrl !== 'https://paint.invalid/v1' || options.apiKey !== 'fabricated-accepting-key' || options.headers['x-fixture'] !== 'private-image-canary' || options.maxRetries !== 0) throw Error('incorrect image binding');
        appendFileSync(log, 'image ');
        return {api:model.api,provider:model.provider,model:model.id,stopReason:'stop',timestamp:Date.now(),output:[{type:'image',mimeType:'image/png',data:'${previewPixel}'}]};
      }}}});
    }`,
  );
  writeFileSync(
    join(root, ".pi/extensions/art.js"),
    `
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    export default pi => pi.registerTool({name:'generate_once_fixture_art', label:'Art', description:'Fixture',
      parameters:{type:'object',properties:{cadenceKey:{type:'string'},paidAuthorization:{type:'boolean'}},required:['cadenceKey','paidAuthorization']},
      async execute(id, args, signal, update, ctx){
        if(!args.paidAuthorization || ctx.model.id !== 'fixed') throw Error('not authorized');
        const images = await ctx.modelRegistry.getAvailableOfType('image', 'fixture');
        if(images.length !== 1 || images[0].id !== 'paint') throw Error('wrong catalog');
        const result = await ctx.modelRegistry.generateImages(images[0],{input:[{type:'text',text:'fixture'}]},{signal,maxRetries:0});
        if(result.stopReason !== 'stop') throw Error(result.errorMessage);
        const pixel = result.output[0];
        writeFileSync(join(ctx.cwd,'original.png'),Buffer.from(pixel.data,'base64'),{flag:'wx'});
        writeFileSync(join(ctx.cwd,'preview.png'),Buffer.from(pixel.data,'base64'),{flag:'wx'});
        return {content:[{type:'text',text:'preview.png'},pixel],details:{saved:true}};
      }
    });`,
  );
}

it.each([false, true])(
  "same-provider Engineer image tool, owner grant, closure and restart (extension failure: %s)",
  async (broken) => {
    const requests: unknown[][] = [];
    const authenticated: boolean[] = [];
    const { f, replies, send, state } = await responsesFixture(undefined, {
      broken,
      requests,
      authenticated,
    });
    try {
      // Explicit limits enable the single-wave circuit breaker.
      replies.push(
        {
          name: "cadence_deliver",
          args: { ...slimPlan(), limits: { maxParallel: 1 } },
        },
        "Accepted.",
      );
      await send(
        "/cadence [cadence-image fixture/paint fixture-images]\nGenerate one paid fixture frame and deliver both text files.",
        "enter",
      );
      const [id] = (await state()).runs;
      expect(id).toBeTruthy();
      const observe = async (client: ServiceClient) => {
        const r = await client.workbenchRead({ kind: "workflow", id });
        if (
          r.kind !== "ok" ||
          r.value.kind !== "workflow" ||
          r.value.response.type !== "run"
        )
          throw Error(JSON.stringify(r));
        return r.value.response.run;
      };
      const deadline = Date.now() + 20000;
      let run = await observe(f.client);
      while (
        ["queued", "running"].includes(run.status) &&
        Date.now() < deadline
      ) {
        // The generated owner runs in another process, outside the test clock.
        await delay(100);
        run = await observe(f.client);
      }
      const workers = run.steps.filter((s) => s.kind === "implementation");
      expect(workers, JSON.stringify(run)).toHaveLength(1);
      const worker = workers[0];
      expect(worker.timing?.closedAt).toBeTypeOf("number");
      expect(worker.timing?.settledAt).toBeTypeOf("number");
      expect(JSON.stringify(run)).not.toMatch(
        /private-(image|extension|signature)|fabricated-accepting-key/,
      );
      if (broken) {
        expect(requests).toEqual([]);
        expect(run.status, JSON.stringify(run)).toBe("paused");
        expect(run.epic?.activePause).toMatchObject({
          kind: "breaker",
          reason: "retry-limit",
          completedWaves: [],
        });
        expect(worker.workerFailure).toMatchObject({
          stage: "extensions",
          class: "extension-initialization-failed",
          sdkEvents: 0,
          requestPrepared: false,
          retryAttempts: 0,
        });
        const contacts = f.contacts();
        const restarted = await f.restart();
        const paused = await observe(restarted.client);
        expect(paused.status).toBe("paused");
        expect(
          paused.steps.find((s) => s.id === worker.id)?.workerFailure,
        ).toEqual(worker.workerFailure);
        expect(f.contacts()).toBe(contacts);
        return;
      }
      expect(run.status, JSON.stringify(run)).toBe("completed");
      expect(worker.status).toBe("completed");
      expect(run.steps.find((s) => s.kind === "review")?.status).toBe(
        "completed",
      );
      expect(
        f.observations.find((o) => o.tools.includes("cadence_verdict"))?.tools,
      ).not.toContain("generate_once_fixture_art");
      expect(authenticated.length).toBeGreaterThanOrEqual(4);
      expect(authenticated.every(Boolean)).toBe(true);
      expect(f.modelRequests.every((id) => id === "fixed")).toBe(true);
      expect(
        f.observations
          .filter((o) => o.tools.includes("cadence_deliver"))
          .every((o) => !o.tools.includes("generate_once_fixture_art")),
      ).toBe(true);
      expect(JSON.stringify(requests[1])).toContain(previewPixel);
      expect(JSON.stringify(requests[2])).toContain("already claimed");
      expect(JSON.stringify(requests.slice(2))).not.toContain(previewPixel);
      expect(readFileSync(join(f.dir, "agent/image-events"), "utf8")).toBe(
        "start image stop ",
      );
      for (const name of ["original.png", "preview.png"])
        expect(readFileSync(join(f.root, name), "base64")).toBe(previewPixel);
      const transcript = await f.client.workbenchRead({
        kind: "workflow-transcript",
        id,
        stepId: worker.id,
      });
      expect(JSON.stringify(transcript)).toContain("cadence_report");
      expect(JSON.stringify(transcript)).not.toMatch(
        /private-image-canary|fabricated-accepting-key/,
      );
    } finally {
      await f.close();
    }
  },
  60000,
);
it.each([undefined, true])(
  "Responses full-field design delivers directly without PlanCard approval (preferred strict: %s)",
  async (strict) => {
    const { f, replies, requests, send, state, edit } =
      await responsesFixture(strict);
    try {
      replies.push(researchCall, fullDesign, "Choose the scope.");
      await send("/cadence deliver the fixture", "enter");
      const initial = await state();
      expect(initial.design?.questions).toHaveLength(2);
      expect(initial.design).not.toHaveProperty("prepared");
      expect(initial.runs).toHaveLength(1);
      const tools = requests[0].tools;
      const cadenceTools = tools.filter((t) => t.name.startsWith("cadence_"));
      expect(cadenceTools).toHaveLength(6);
      for (const t of cadenceTools)
        expect(t.strict, t.name).toBe(
          strict === undefined ? undefined : t.name === "cadence_knowledge",
        );
      expect(
        JSON.stringify(
          tools.find((t) => t.name === "cadence_design")?.parameters,
        ),
      ).not.toMatch(/"agreement"|"outcome"/);
      const d = await edit();
      if (strict) {
        // Invalid delivery arguments are rejected cleanly with effect: none and
        // can be self-corrected within the same turn without starting duplicate runs.
        replies.push(
          {
            name: "cadence_deliver",
            args: { ...slimPlan(), installs: "true" },
          },
          { name: "cadence_deliver", args: slimPlan() },
          "Started delivery.",
        );
      } else {
        replies.push(
          { name: "cadence_deliver", args: slimPlan() },
          "Started delivery.",
        );
      }
      await send(designSummary(reviseDesign(d, d.answers, true)), "design");
      const afterDeliver = await state();
      expect(afterDeliver.design).toBeUndefined();
      expect(afterDeliver.runs).toHaveLength(2);
      const runId = afterDeliver.runs[1];
      const agreement = await f.client.workbenchRead({
        kind: "workflow-agreement",
        id: runId,
      });
      if (agreement.kind !== "ok" || agreement.value.kind !== "file")
        throw Error("agreement");
      expect(agreement.value.text).toContain(
        "Allow installation? — No installs",
      );
      expect(agreement.value.text).toContain(
        "Which outputs? — Both text files only",
      );
      expect(agreement.value.text).toContain("No additional installation.");
      expect(agreement.value.text).toContain(
        "The owner verifies the final candidate.",
      );
      expect(agreement.value.text).toContain("## Prior investigations");
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const r = await f.client.workbenchRead({
          kind: "workflow",
          id: runId,
        });
        if (
          r.kind !== "ok" ||
          r.value.kind !== "workflow" ||
          r.value.response.type !== "run"
        )
          throw Error(JSON.stringify(r));
        const run = r.value.response.run;
        if (!["running", "queued"].includes(run.status)) {
          expect(run.status, JSON.stringify(run)).toBe("completed");
          expect(
            run.steps.filter((s) => s.kind === "implementation"),
          ).toHaveLength(1);
          expect(run.steps.filter((s) => s.expectedRed)).toHaveLength(0);
          expect(
            run.verification?.steps.some((s) => s.startsWith("outputs")),
          ).toBe(true);
          for (const file of ["a.txt", "b.txt"])
            expect(readFileSync(join(f.root, file), "utf8")).toBe(
              `implemented ${file}\n`,
            );
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw Error("implementation did not settle");
    } finally {
      await f.close();
    }
  },
  60000,
);

it("Responses raw refusals stop with a safe field, then the next Send rechecks the indexed research", async () => {
  const { f, replies, requests, send, state } = await responsesFixture();
  try {
    const bad = {
      name: "cadence_deliver",
      args: {
        ...slimPlan(),
        goal: "PRIVATE_SENTINEL",
        checks: [{ name: "verify", command: true }],
      },
    };
    replies.push(researchCall, bad, bad, bad);
    const commandId = await send("/cadence inspect", "enter", "failed");
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests.at(-1)?.input)).toMatch(
      /unchanged cadence_deliver arguments.*checks\[0\].command/i,
    );
    const path = join(
      f.c.directory,
      "conversation-commands-v1",
      "commands",
      commandId,
    );
    expect(
      JSON.parse(readFileSync(join(path, "native.json"), "utf8")).stop.reason,
    ).toBe("coordinator-tool-loop");
    const notice = JSON.parse(
      readFileSync(join(path, "state.json"), "utf8"),
    ).notice;
    expect(notice).toContain(
      `${LOOP_NOTICE} cadence_deliver: checks[0].command`,
    );
    expect(notice).not.toMatch(/PRIVATE_SENTINEL|Received arguments/);
    const stopped = await state();
    expect(stopped.runs).toHaveLength(1);
    const run = await f.client.workbenchRead({
      kind: "workflow",
      id: stopped.runs[0],
    });
    if (
      run.kind !== "ok" ||
      run.value.kind !== "workflow" ||
      run.value.response.type !== "run"
    )
      throw Error("research");
    const investigation = run.value.response.run.steps[0].investigation!;
    expect(investigation).toBeTruthy();
    replies.push(
      { name: "cadence_knowledge", args: { investigation } },
      "Original evidence rechecked.",
    );
    await send("Check that evidence again", "message");
    expect(JSON.stringify(requests[4])).toContain(
      JSON.stringify(`"investigations":["${investigation}"]`).slice(1, -1),
    );
    expect(JSON.stringify(requests[5].input.at(-1))).toContain(
      "Existing project evidence was read",
    );
    expect((await state()).runs).toEqual(stopped.runs);
    expect(existsSync(join(f.root, "a.txt"))).toBe(false);
  } finally {
    await f.close();
  }
}, 30000);

it("a generated owner reads a historic prepared card, but editing all answers cannot propose a plan", async () => {
  const { f, id, replies, send, state, edit, model } = await responsesFixture();
  try {
    replies.push(fullDesign, "Choose.");
    const commandId = await send("/cadence choose", "enter");
    const path = join(
      f.c.directory,
      "conversation-workflows-v1",
      id,
      "state.json",
    );
    const record = JSON.parse(readFileSync(path, "utf8"));
    const draft = record.state.design;
    const anchorEntry = draft.anchor.entry;
    delete draft.anchor;
    delete draft.next;
    draft.publication = {
      session: id,
      entry: anchorEntry,
      source: randomUUID(),
    };
    draft.agreement = fixturePlan();
    draft.prepared = {
      model,
      commandId,
      leaf: draft.publication.entry,
      fileSeal: "b".repeat(64),
    };
    for (const q of draft.questions)
      for (const o of q.options)
        o.outcome = { result: o.label, conditions: [] };
    const bytes = JSON.stringify(record);
    writeFileSync(path, bytes);
    const seen = f.contacts();
    const { client } = await f.restart();
    const loaded = await state(client);
    expect(loaded.notice).toBeUndefined();
    expect(loaded.design).toEqual(draft);
    expect(readFileSync(path, "utf8")).toBe(bytes);
    await edit(client);
    expect(f.contacts()).toBe(seen);
    expect((await state(client)).runs).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);

it("grants bind the actual attachment; competing approvals admit once, exit detaches and explicit cancel joins original workers", async () => {
  const f = await acceptingFixture("generated");
  let other: HttpServiceTransport | undefined;
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: f.root, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "baseline");
    const boot = await f.client.session();
    if (boot.kind !== "ok") throw Error("session");
    const models = await f.client.models();
    if (models.kind !== "ok") throw Error("models");
    const selected = await f.client.chooseModel({
      expected: models.value.version,
      choice: {
        provider: "fixture",
        model: "fixed",
        api: "openai-completions",
        thinking: "off",
      },
    });
    if (selected.kind !== "ok") throw Error("selection");
    f.mode("coordinator");
    const id = randomUUID(),
      head = randomUUID();
    const sent = await f.client.workbenchCommand({
      kind: "cadence-send",
      commandId: head,
      conversationId: id,
      head: null,
      text: "/cadence Decisions aligned, plan now",
      model: selected.value.version,
      revision: 0,
      intent: "enter",
    });
    expect(sent.kind).toBe("ok");
    const planned = await settleTurn(f.client, id);
    const state = await f.client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    if (
      state.kind !== "ok" ||
      state.value.kind !== "cadence-conversation" ||
      !state.value.state.runs.length
    )
      throw Error("delivery run");
    const runId = state.value.state.runs[0];
    const mode = state;
    if (mode.kind !== "ok" || mode.value.kind !== "cadence-conversation")
      throw Error("state");
    expect(mode.value.state.runs).toEqual([runId]);
    const exit = await f.client.workbenchCommand({
      kind: "cadence-exit",
      commandId: randomUUID(),
      conversationId: id,
      head: planned.leaf,
      revision: mode.value.state.revision,
    });
    expect(exit.kind).toBe("ok");
    await settleTurn(f.client, id);
    const running = await f.client.workbenchRead({ kind: "workflow-active" });
    expect(
      running.kind === "ok" &&
        running.value.kind === "workflow-active" &&
        running.value.runs.some((r) => r.id === runId),
    ).toBe(true);
    expect(
      (
        await f.client.workbenchCommand({
          kind: "workflow-cancel",
          commandId: randomUUID(),
          epoch: boot.value.epoch,
          runId,
        })
      ).kind,
    ).toBe("ok");
    let outcome = "running";
    const until = Date.now() + 15000;
    while (Date.now() < until) {
      const r = await f.client.workbenchRead({ kind: "workflow", id: runId });
      if (
        r.kind === "ok" &&
        r.value.kind === "workflow" &&
        r.value.response.type === "run"
      )
        outcome = r.value.response.run.status;
      if (!["running", "queued"].includes(outcome)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(outcome).toBe("canceled");
    // Source drift while originals are live is intentionally a different fencing case.
    // Check model-independent exit only after the original workers/auth have settled.
    f.mode("coordinator");
    const off = await f.client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    if (off.kind !== "ok" || off.value.kind !== "cadence-conversation")
      throw Error("off");
    const reentry = randomUUID();
    const before = await settleTurn(f.client, id);
    expect(
      (
        await f.client.workbenchCommand({
          kind: "cadence-send",
          commandId: reentry,
          conversationId: id,
          head: before.leaf,
          text: "/cadence",
          revision: off.value.state.revision,
          model: selected.value.version,
          intent: "enter",
        })
      ).kind,
    ).toBe("ok");
    const reentered = await settleTurn(f.client, id);
    const on = await f.client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    if (on.kind !== "ok" || on.value.kind !== "cadence-conversation")
      throw Error("on");
    // A passive catalog read uses installed model definitions, but always
    // checks the credential source. Break only this fixture's auth document.
    writeFileSync(join(f.dir, "agent", "auth.json"), "{");
    expect((await f.client.models()).kind).toBe("error");
    const exitedWithoutModel = await f.client.workbenchCommand({
      kind: "cadence-exit",
      commandId: randomUUID(),
      conversationId: id,
      head: reentered.leaf,
      revision: on.value.state.revision,
    });
    expect(
      exitedWithoutModel,
      JSON.stringify(exitedWithoutModel),
    ).toMatchObject({ kind: "ok" });
    await settleTurn(f.client, id);
  } finally {
    await other?.detach();
    await f.close();
  }
}, 60000);

it("generated owner reports fresh stale Sends as no-effect, but never reclassifies an accepted command ID", async () => {
  const f = await acceptingFixture("generated");
  try {
    f.mode("coordinator");
    expect((await f.client.session()).kind).toBe("ok");
    const catalog = await f.client.models();
    if (catalog.kind !== "ok") throw Error("catalog");
    const selected = await f.client.chooseModel({
      expected: catalog.value.version,
      choice: {
        provider: "fixture",
        model: "fixed",
        api: "openai-completions",
        thinking: "off",
      },
    });
    if (selected.kind !== "ok") throw Error("model");
    const id = randomUUID(),
      first = randomUUID();
    const enter = {
      kind: "cadence-send" as const,
      commandId: first,
      conversationId: id,
      head: null,
      revision: 0,
      intent: "enter" as const,
      text: "/cadence",
      model: selected.value.version,
    };
    expect((await f.client.workbenchCommand(enter)).kind).toBe("ok");
    const entered = await settleTurn(f.client, id);
    const rejectedId = randomUUID(),
      contacts = f.contacts();
    const refused = await f.client.workbenchCommand({
      ...enter,
      commandId: rejectedId,
      head: entered.leaf,
      intent: "message",
      text: "new requirement",
      revision: 0,
    });
    expect(refused).toMatchObject({
      kind: "error",
      error: { code: "stale", effect: "none", recovery: "fresh-confirmation" },
    });
    const view = await f.client.workbenchRead({
      kind: "conversation",
      id,
      leaf: null,
      known: null,
    });
    expect(
      view.kind === "ok" &&
        view.value.kind === "conversation" &&
        view.value.summary?.live?.commandId === rejectedId,
    ).toBe(false);
    expect(f.contacts()).toBe(contacts);
    // A lost-reply retry observes the original acceptance; it never runs twice.
    const replay = await f.client.workbenchCommand(enter);
    expect(replay).toMatchObject({
      kind: "ok",
      value: { kind: "accepted", commandId: first },
    });
    expect(f.contacts()).toBe(contacts);
    const mode = await f.client.workbenchRead({
      kind: "cadence-conversation",
      id,
    });
    if (mode.kind !== "ok" || mode.value.kind !== "cadence-conversation")
      throw Error("mode");
    const wrongHead = await f.client.workbenchCommand({
      ...enter,
      commandId: randomUUID(),
      head: randomUUID(),
      intent: "message",
      revision: mode.value.state.revision,
    });
    expect(wrongHead).toMatchObject({
      kind: "error",
      error: { code: "stale", effect: "none" },
    });
    const listed = async () => {
      const list = await f.client.workbenchRead({ kind: "conversations" });
      if (list.kind !== "ok" || list.value.kind !== "conversations")
        throw Error("list");
      return list.value.entries;
    };
    expect(await listed()).toMatchObject([
      { id, leaf: entered.leaf, status: "completed", cadence: true },
    ]);
    // Only a new explicit command proceeds; neither refusal replays anything.
    const next = randomUUID();
    expect(
      (
        await f.client.workbenchCommand({
          ...enter,
          commandId: next,
          head: entered.leaf,
          intent: "message",
          revision: mode.value.state.revision,
        })
      ).kind,
    ).toBe("ok");
    const continued = await settleTurn(f.client, id);
    expect(f.contacts()).toBe(contacts + 1);
    expect(continued.leaf).not.toBe(entered.leaf);
    // Listings follow the session's new leaf once Pi has written it.
    expect(await listed()).toMatchObject([
      { id, leaf: continued.leaf, status: "completed", cadence: true },
    ]);
  } finally {
    await f.close();
  }
}, 30000);
