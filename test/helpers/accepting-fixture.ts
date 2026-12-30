/** Isolated real host/SDK/check fixture. Only the numeric-loopback provider is fabricated. */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeCall } from "../../src/service/cli.ts";
import { ServiceCoordination } from "../../src/service/coordination.ts";
import { createServiceHost } from "../../src/service/host.ts";
import { type HostInput, readHostConfig } from "../../src/service/runtime.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { HttpServiceTransport } from "../../src/service-http-client.ts";
import { TITLE_SYSTEM_PROMPT } from "../../src/session-title.ts";
import { nativeBuild, sourceContract } from "./source-build.ts";
import { windowsSystemEnvironment } from "./windows-environment.ts";
import { sampleTasks, plan as workflowPlan } from "./workflow-plan.ts";

/** Current OpenAI-compatible messages use either strings or typed text parts. */
function messageText(content: unknown): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("\n")
      : "";
}

/** Minimal Responses stream for the same isolated SDK workers as the chat fixture. */
function respond(
  res: ServerResponse,
  reply: string | { id: string; name: string; args: object },
) {
  const id = randomUUID();
  const item =
    typeof reply === "string"
      ? {
          type: "message",
          id: `msg_${id}`,
          role: "assistant",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        }
      : {
          type: "function_call",
          id: `fc_${id}`,
          call_id: reply.id,
          name: reply.name,
          arguments: JSON.stringify(reply.args),
        };
  const events = [
    { type: "response.created", response: { id, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        ...item,
        ...(typeof reply === "string" ? { content: [] } : { arguments: "" }),
      },
    },
    typeof reply === "string"
      ? { type: "response.output_text.delta", output_index: 0, delta: reply }
      : {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: item.arguments,
        },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { id, status: "completed", output: [item] },
    },
  ];
  res.writeHead(200, {
    "content-type": "text/event-stream",
    connection: "close",
  });
  res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
}

export async function acceptingFixture(
  mode: "source" | "generated",
  environment?: (env: NodeJS.ProcessEnv) => void,
  proxy: HostInput["config"]["http"]["proxy"] = null,
  options: {
    rootName?: string;
    accessToken?: string;
    models?: string[];
    images?: boolean;
    testOutputs?: boolean;
    prepare?: (agentDir: string, root: string) => void;
    responses?: {
      strict?: boolean;
      engineer?: (
        input: unknown[],
        authenticated: boolean,
      ) => { name: string; args: object } | undefined;
      coordinator: (request: {
        tools: { name: string; strict?: boolean; parameters: object }[];
        input: unknown[];
      }) => string | { name: string; args: object };
    };
  } = {},
) {
  const packageRoot = process.env.CADENCE_TEST_PACKAGE_ROOT;
  const dir = mkdtempSync(join(tmpdir(), "accepting-"));
  const rootName = options.rootName ?? "project";
  for (const name of [rootName, "agent", "home", "tmp"])
    mkdirSync(join(dir, name), { mode: 0o700 });
  const root = join(dir, rootName),
    agentDir = join(dir, "agent");
  let providerMode:
    | "invalid-status"
    | "coordinator"
    | "workflow"
    | "single"
    | "parallel"
    | "pending"
    | "failure"
    | "write"
    | "read-then-fail"
    | "research-scan" = "single";
  let tasks = sampleTasks();
  let incompleteOutput = false;
  let finalReply: string | undefined;
  let titleResponse = "<title>none</title>";
  const titleRequests: string[] = [];
  let recoverImplementation = false;
  let repeatedDrafts = 0;
  let replyAssignment: string | undefined;
  const defaultReport = JSON.stringify({
    status: "completed",
    summary: "Implemented the declared file.",
  });
  let implementationReply = defaultReport;
  let contacts = 0,
    active = 0,
    maxActive = 0;
  const held: ServerResponse[] = [];
  const modelRequests: string[] = [];
  const observations: { tools: string[]; mode: string; messages: unknown[] }[] =
    [];
  const longText = `Actual retained SDK result. ${"retained-detail-αβγ ".repeat(900)} END-RETAINED`;
  function finish(res: ServerResponse, text = longText, useReply = true) {
    if (useReply) text = finalReply ?? text;
    if (options.responses) return respond(res, text);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "close",
    });
    for (const [delta, finish_reason] of [
      [{ role: "assistant", content: text }, null],
      [{}, "stop"],
    ])
      res.write(
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    // Like real OpenAI-compatible servers given include_usage; Pi then adds usage.reasoning.
    res.write(
      `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, completion_tokens_details: { reasoning_tokens: 1 } } })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  }
  function callTool(
    res: ServerResponse,
    id: string,
    name: string,
    args: object,
  ) {
    if (options.responses) return respond(res, { id, name, args });
    res.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "close",
    });
    for (const [delta, finish_reason] of [
      [
        {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        null,
      ],
      [{}, "tool_calls"],
    ])
      res.write(
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    res.end("data: [DONE]\n\n");
  }
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const systemText = options.responses
      ? typeof input.instructions === "string"
        ? input.instructions
        : ""
      : messageText(input.messages?.[0]?.content);
    if (systemText === TITLE_SYSTEM_PROMPT) {
      const userPrompt = options.responses
        ? messageText(input.input?.[0]?.content)
        : messageText(input.messages?.at(-1)?.content);
      titleRequests.push(userPrompt);
      finish(res, titleResponse, false);
      return;
    }
    contacts++;
    active++;
    maxActive = Math.max(maxActive, active);
    modelRequests.push(input.model);
    const toolNames = (input.tools ?? []).map(
      (t: { name?: string; function?: { name: string } }) =>
        t.name ?? t.function?.name,
    );
    if (options.responses) {
      // Reuse the research and Engineer scripts across the two wire formats.
      input.messages = [
        { role: "system", content: input.instructions },
        ...input.input.map(
          (m: { type: string; call_id?: string; output?: unknown }) =>
            m.type === "function_call_output"
              ? { role: "tool", tool_call_id: m.call_id, content: m.output }
              : m,
        ),
      ];
    }
    observations.push({
      tools: toolNames,
      mode: providerMode,
      messages: input.messages ?? [],
    });
    res.once("close", () => {
      active--;
    });
    if (options.responses && toolNames.includes("cadence_deliver")) {
      const reply = options.responses.coordinator(input);
      if (typeof reply === "string") finish(res, reply);
      else callTool(res, `call_${contacts}`, reply.name, reply.args);
      return;
    }
    if (options.responses?.engineer && toolNames.includes("cadence_verdict")) {
      if (input.messages.at(-1)?.role === "tool")
        finish(res, "Review submitted.", false);
      else
        callTool(res, "review", "cadence_verdict", {
          verdict: "approved",
          summary: "Fixture outputs checked.",
          findings: [],
        });
      return;
    }
    if (options.responses?.engineer && toolNames.includes("cadence_report")) {
      const next = options.responses.engineer(
        input.input,
        req.headers.authorization === "Bearer fabricated-accepting-key",
      );
      if (next) {
        callTool(res, `call_${contacts}`, next.name, next.args);
        return;
      }
    }
    if (providerMode === "invalid-status") {
      // Bound the fixture too: a missing coordinator guard must fail the
      // test, not leave an unbounded model loop.
      if (contacts > 3) finish(res, "Unexpected fourth request");
      else
        callTool(res, `invalid-${contacts}`, "cadence_status", {
          stepId: "missing-run",
        });
      return;
    }
    if (providerMode === "research-scan") {
      if (input.messages.at(-1)?.role === "tool")
        finish(
          res,
          `Observed partial research evidence: ${messageText(input.messages.at(-1).content)}`,
        );
      else
        callTool(res, "bounded-find", "find", {
          pattern: "*.txt",
          limit: 1,
        });
      return;
    }
    if (
      providerMode === "coordinator" &&
      toolNames.includes("cadence_research")
    ) {
      const last = input.messages.at(-1);
      const user = messageText(last?.content);
      if (last?.role === "tool") {
        finish(
          res,
          messageText(last.content).includes("runId")
            ? "Implementation has started."
            : "Investigation complete. Should we write both files?",
        );
      } else if (
        JSON.stringify(last?.content).includes("plan now") ||
        JSON.stringify(last?.content).includes("deliver now")
      ) {
        const proposal = workflowPlan();
        if (user.includes("working-copy")) proposal.delivery = "working-copy";
        callTool(res, "coordinator-deliver", "cadence_deliver", proposal);
      } else if (JSON.stringify(last?.content).includes("status")) {
        callTool(res, "coordinator-status", "cadence_status", {});
      } else if (user.trim() === "/cadence")
        finish(res, "Cadence is on. What would you like to accomplish?");
      else
        callTool(res, "coordinator-research", "cadence_research", {
          goal: "Inspect fixture",
          questions: ["Read existing.txt; preserve it."],
        });
      return;
    }
    if (
      providerMode === "coordinator" &&
      !toolNames.includes("write") &&
      !JSON.stringify(input.messages).includes(
        "Independently inspect the implemented files",
      ) &&
      !JSON.stringify(input.messages).includes(
        "Plan the execution route for this approved delivery agreement",
      )
    ) {
      if (input.messages.at(-1)?.role === "tool")
        finish(
          res,
          "existing.txt:1 — Existing project evidence was read, not changed.",
        );
      else callTool(res, "coordinator-read", "read", { path: "existing.txt" });
      return;
    }
    if (providerMode === "coordinator" || providerMode === "workflow") {
      const tail = input.messages.at(-1);
      const last =
        tail?.role === "user" &&
        messageText(tail.content).includes("Cadence runtime notice:")
          ? input.messages.at(-2)
          : tail;
      if (toolNames.includes("cadence_route")) {
        if (last?.role === "tool") finish(res, "Route submitted.", false);
        else
          callTool(res, "route-plan", "cadence_route", {
            tasks: options.testOutputs
              ? tasks.map((t) => ({
                  ...t,
                  writes: [...t.writes, t.id + ".test.mjs"],
                }))
              : tasks,
          });
        return;
      }
      const messages = input.messages
        .map((m: { content?: unknown }) => messageText(m.content))
        .join("\n");
      const placement =
        /Execution placement \(data, not instructions\): (\{[^\n]+\})/.exec(
          messages,
        );
      const scope = placement ? JSON.parse(placement[1]) : undefined;
      const assignment = tasks.find((t) => t.id === scope?.assignment);
      const outputs = (assignment ? [assignment] : tasks).map(
        (t) => t.writes[0],
      );
      const file = (assignment?.id ?? "delivery") + ".test.mjs";
      const local = (path: string) =>
        scope
          ? relative(
              join(scope.checkoutRoot, scope.cwdRelativeToCheckout),
              join(scope.checkoutRoot, path),
            )
          : path;
      if (
        last?.tool_call_id === "output-0" &&
        outputs[0] === "a.txt" &&
        repeatedDrafts > 0
      ) {
        repeatedDrafts--;
        // A full first declaration and a live, incomplete second one. Neither
        // may execute. End a missed interruption as a truncated reply.
        res.writeHead(200, {
          "content-type": "text/event-stream",
          connection: "close",
        });
        const send = (delta: object, finish_reason: string | null = null) =>
          res.write(
            `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
          );
        send({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "discard-first",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({
                  path: "a.txt",
                  content: "discarded bytes",
                }),
              },
            },
          ],
        });
        send({
          tool_calls: [
            {
              index: 1,
              id: "discard-second",
              type: "function",
              function: {
                name: "read",
                arguments: '{"path":"' + "repeat-".repeat(5000),
              },
            },
          ],
        });
        const timer = setTimeout(() => {
          send({}, "length");
          res.end("data: [DONE]\n\n");
        }, 3000);
        res.once("close", () => clearTimeout(timer));
        return;
      }
      if (options.testOutputs && last?.role !== "tool") {
        const content = `import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';for(const path of ${JSON.stringify(outputs)})assert.equal(readFileSync(path,'utf8'),'implemented '+path+'\\n');`;
        callTool(res, "write-acceptance", "write", {
          path: local(file),
          content,
        });
        return;
      }
      if (last?.tool_call_id === "assignment-report") {
        if (recoverImplementation) {
          incompleteOutput = false;
          recoverImplementation = false;
        } else {
          callTool(res, "stop-report", "cadence_report", {
            status: "blocked",
            summary: "Cannot correct the fixture gate",
          });
          return;
        }
      }
      const next = last?.tool_call_id?.startsWith("output-")
        ? Number(last.tool_call_id.slice(7)) + 1
        : 0;
      if (next < outputs.length && !(incompleteOutput && next > 0)) {
        const name = outputs[next];
        callTool(res, "output-" + next, "write", {
          path: local(name),
          content: incompleteOutput
            ? "incomplete output\n"
            : `implemented ${name}\n`,
        });
        return;
      }
      try {
        const report = JSON.parse(
          replyAssignment && replyAssignment !== assignment?.id
            ? defaultReport
            : implementationReply,
        );
        if (options.testOutputs && report.status === "completed")
          report.tests = [file];
        callTool(res, "assignment-report", "cadence_report", report);
      } catch {
        finish(res, implementationReply, false);
      }
      return;
    }
    if (providerMode === "write") {
      if (input.messages.at(-1)?.role === "tool") {
        finish(res, "File written by an ordinary tool.");
        return;
      }
      callTool(res, "ordinary-write", "write", {
        path: "ordinary-created.txt",
        content: "ordinary tool output\n",
      });
      return;
    }
    // One real readonly tool call, then the follow-up request waits for fail().
    if (providerMode === "read-then-fail") {
      if (input.messages.at(-1)?.role === "tool") held.push(res);
      else callTool(res, "ordinary-read", "read", { path: "existing.txt" });
      return;
    }
    if (providerMode === "pending") {
      held.push(res);
      return;
    }
    if (providerMode === "failure") {
      res.writeHead(400);
      res.end('{"error":{"message":"fabricated failure"}}');
      return;
    }
    if (providerMode === "parallel") {
      held.push(res);
      if (held.length === 2) for (const r of held.splice(0)) finish(r);
      return;
    }
    finish(
      res,
      "Advisory: inspect both independent readonly assignments, then explicitly review and save. Never auto-Start.",
    );
  });
  await new Promise<void>((yes) => provider.listen(0, "127.0.0.1", yes));
  const address = provider.address();
  if (!address || typeof address === "string") throw Error("fixture bind");
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      fixture: { type: "api_key", key: "fabricated-accepting-key" },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: options.responses ? "openai-responses" : "openai-completions",
          ...(options.responses?.strict === undefined
            ? {}
            : { compat: { supportsStrictMode: options.responses.strict } }),
          models: (options.models ?? ["fixed"]).map((id) => ({
            id,
            reasoning: false,
            ...(options.images ? { input: ["text", "image"] } : {}),
          })),
        },
      },
    }),
    { mode: 0o600 },
  );
  options.prepare?.(agentDir, root);
  mkdirSync(join(root, ".cadence/assistant"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "existing.txt"), "pre-existing dirt is preserved\n");
  const command =
    process.platform === "win32"
      ? "echo ACTUAL-PARENT-CHECK"
      : "printf 'ACTUAL-PARENT-CHECK\\n'";
  writeFileSync(
    join(root, ".cadence/assistant/config.json"),
    JSON.stringify({
      schema: "cadence-assistant-checks/1",
      checks: [{ name: "Actual configured", command, timeoutMs: 1000 }],
    }),
  );
  const legacyId = randomUUID();
  const legacyDirectory = join(root, ".cadence/assistant/tasks", legacyId);
  mkdirSync(legacyDirectory, { recursive: true, mode: 0o700 });
  const legacyBytes = JSON.stringify({
    schema: "cadence-workflow-assistant/1",
    id: legacyId,
    revision: 1,
    kind: "research",
    goal: "Legacy context fabricated-accepting-key must be redacted",
    plan: "",
    cwd: root,
    phase: "planning",
    result: "",
    baseline: "",
    checks: [],
    activity: [],
  });
  writeFileSync(join(legacyDirectory, "task.json"), legacyBytes, {
    mode: 0o600,
  });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(dir, "home"),
    USERPROFILE: join(dir, "home"),
    TMPDIR: join(dir, "tmp"),
    TEMP: join(dir, "tmp"),
    TMP: join(dir, "tmp"),
    NO_COLOR: "1",
  };
  Object.assign(env, windowsSystemEnvironment());
  const input: HostInput = {
    workspace: root,
    stateHome: join(dir, "state"),
    environmentToken: options.accessToken ?? null,
    config: {
      schema: "cadence-service-host/1",
      cwd: root,
      agentDir,
      tokenSource: options.accessToken ? "environment" : "generated",
      tokenFile: null,
      http: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port: 0,
        proxy,
      },
    },
  };
  const c = new ServiceCoordination(root, input.stateHome);
  let host: Awaited<ReturnType<typeof createServiceHost>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let original: Promise<unknown> | undefined;
  let stdout = "",
    stderr = "";
  const restartedCloses: unknown[] = [];
  async function launchGenerated() {
    stdout = "";
    stderr = "";

    child = spawn(
      process.execPath,
      [
        packageRoot
          ? join(packageRoot, "src/service-host.mjs")
          : fileURLToPath(
              new URL("../../src/service-host.mjs", import.meta.url),
            ),
      ],
      { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    original = once(child, "close");
    child.stdout?.on("data", (b) => {
      stdout += b;
    });
    child.stderr?.on("data", (b) => {
      stderr += b;
    });
    child.stdin?.end(JSON.stringify(input));
    const deadline = Date.now() + 10000;
    while (
      !stdout.includes('"ready"') &&
      child.exitCode === null &&
      Date.now() < deadline
    )
      await new Promise((r) => setTimeout(r, 20));
    if (!stdout.includes('"ready"'))
      throw Error(
        `native host readiness unavailable (env names: ${Object.keys(env).join(",")}): ${stderr}`,
      );
  }
  if (mode === "source") {
    if (!environment)
      throw Error("explicit isolated source environment required");
    environment(env);
    host = await createServiceHost(input, {
      contractHash: sourceContract,
    });
  } else await launchGenerated();
  const local = c.localAccess();
  let transport = new HttpServiceTransport({
    origin: local.endpoint,
    localCapability: local.capability,
    build: nativeBuild,
  });
  let client = new ServiceClient(transport);
  const link = await nativeCall(c, "token-link", true);
  if (
    !link ||
    typeof link !== "object" ||
    !("link" in link) ||
    typeof link.link !== "string"
  )
    throw Error("token link unavailable");
  return {
    dir,
    root,
    host,
    c,
    client,
    transport,
    endpoint: local.endpoint,
    tokenLink: link.link,
    longText,
    legacyId,
    repeatDrafts(count: number) {
      repeatedDrafts = count;
    },
    leaveIncomplete() {
      incompleteOutput = true;
    },
    route(value: typeof tasks) {
      tasks = value;
    },
    mode: (value: typeof providerMode) => {
      providerMode = value;
    },
    reply(text: string) {
      finalReply = text;
    },
    titleReply(text: string) {
      titleResponse = text;
    },
    titleRequests,
    recoverImplementation() {
      recoverImplementation = true;
    },
    implementationReply(text: string, assignment?: string) {
      implementationReply = text;
      replyAssignment = assignment;
    },
    fail() {
      for (const r of held.splice(0)) {
        r.writeHead(400);
        r.end('{"error":{"message":"fabricated failure"}}');
      }
    },
    release() {
      for (const response of held.splice(0)) finish(response);
    },
    /** Answers each held request with one readonly tool call instead. */
    releaseToolCall() {
      for (const response of held.splice(0))
        callTool(response, "ordinary-read", "read", { path: "existing.txt" });
    },
    held: () => held.length,
    contacts: () => contacts,
    maxActive: () => maxActive,
    observations,
    modelRequests,
    rotate: () => nativeCall(c, "token-rotate"),
    async restart() {
      await transport.detach();
      if (host) {
        await host.owner.stop();
        host = undefined;
      } else {
        await nativeCall(c, "stop");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          original,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 5000);
          }),
        ]);
        clearTimeout(timer);
        if (
          result === null ||
          child?.exitCode !== 0 ||
          child.signalCode !== null
        )
          throw Error("restart original owner close unavailable");
        restartedCloses.push(result);
      }
      const config = readHostConfig(c);
      if (!config) throw Error("restart configuration unavailable");
      input.config = config;
      await launchGenerated();
      const access = c.localAccess();
      transport = new HttpServiceTransport({
        origin: access.endpoint,
        localCapability: access.capability,
        build: nativeBuild,
      });
      client = new ServiceClient(transport);
      const bootstrap = await client.session();
      if (bootstrap.kind !== "ok") throw Error("restart bootstrap unavailable");
      return { client, epoch: bootstrap.value.epoch };
    },
    async close() {
      for (const r of held.splice(0)) r.destroy();
      let detachError: unknown;
      try {
        await transport.detach();
      } catch (error) {
        detachError = error;
      }
      let stopped: unknown;
      if (host) stopped = await host.owner.stop();
      else {
        await nativeCall(c, "stop");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          original,
          new Promise<null>((yes) => {
            timer = setTimeout(() => yes(null), 5000);
          }),
        ]);
        clearTimeout(timer);
        if (result === null) {
          // Exact original fixture handle only. Forced teardown is retained failure,
          // never clean Stop or permission to release the service's fences.
          child?.kill("SIGTERM");
          stopped = { forced: true, originalClose: await original };
          detachError ??= Error(
            "fixture service stop unconfirmed; owned original forced",
          );
        } else stopped = result;
      }
      provider.closeAllConnections();
      await new Promise<void>((yes) => provider.close(() => yes()));
      writeFileSync(
        join(dir, "receipt.json"),
        JSON.stringify(
          {
            mode,
            packageRoot: packageRoot ?? "source generated",
            contacts,
            maxActive,
            observations,
            stopped,
            restartedCloses,
            stdout,
            stderr,
            sdk: "actual installed public SDK",
            paidProvider: false,
            physicalHuman: false,
          },
          null,
          2,
        ),
      );
      if (
        readFileSync(join(root, "existing.txt"), "utf8") !==
        "pre-existing dirt is preserved\n"
      )
        throw Error("fixture preservation");
      if (child && (child.exitCode !== 0 || child.signalCode !== null))
        throw Error("original host close not zero");
      if (
        readFileSync(join(legacyDirectory, "task.json"), "utf8") !== legacyBytes
      )
        throw Error("legacy bytes changed");
      if (detachError) throw detachError;
      return stopped;
    },
  };
}
