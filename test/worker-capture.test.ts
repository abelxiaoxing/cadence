import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import type { ChatTurn } from "../src/service/contracts/workbench.ts";
import { TurnCapture } from "../src/service/turn-capture.ts";
import {
  legacyWorkerEnvelope,
  runProcess,
  safeChildEnv,
} from "../src/subagent-process.ts";
import {
  CaptureEmitter,
  CaptureQueue,
  CaptureState,
  SdkCapture,
} from "../src/worker-capture.ts";
import {
  type CaptureEvent,
  type CaptureFrame,
  LIMITS,
  type NativeSettlement,
  type WorkerPublicRequest,
} from "../src/worker-public.ts";
import {
  DetailSanitizer,
  sanitizeData,
  TextSanitizer,
} from "../src/worker-redaction.ts";
import { captureShell, ToolIngress } from "../src/worker-tools.ts";
import { v2Frames } from "./helpers/worker-v2.ts";

it("a structured end needs a successful current edit report and never fabricates a selected assistant message", () => {
  const child = randomUUID();
  function replay(
    purpose: string,
    tool: string,
    failed = false,
    wrong = false,
  ) {
    const state = new CaptureState(child, {
      purpose,
      handoff: { inputs: [] },
    } as unknown as WorkerPublicRequest);
    const frames: CaptureFrame[] = v2Frames("", child, tool)
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
    for (const frame of frames) {
      if (frame.event.kind === "tool-end") {
        frame.event.isError = failed;
        state.accept(frame);
        state.accept({
          ...frame,
          workerSeq: frame.workerSeq + 1,
          event: {
            kind: "submission-end",
            callId: wrong ? randomUUID() : frame.event.callId,
          },
        });
        return state;
      }
      state.accept(frame);
    }
    throw Error("fixture lacks tool result");
  }
  const planned = replay("plan", "cadence_route");
  expect(planned.position.final).toBe(true);
  expect(planned.selected).toBeNull();
  expect(() => replay("plan", "cadence_report")).toThrow();
  expect(() => replay("edit", "cadence_route")).toThrow();
  expect(() => replay("research", "cadence_route")).toThrow();
  expect(() => replay("plan", "cadence_route", true)).toThrow();
  expect(() => replay("plan", "cadence_route", false, true)).toThrow();
  const ready = replay("edit", "cadence_report");
  expect(ready.position.final).toBe(true);
  expect(ready.selected).toBeNull();
  expect(() => replay("research", "cadence_report")).toThrow();
  expect(() => replay("edit", "write")).toThrow();
  expect(() => replay("edit", "cadence_report", true)).toThrow();
  expect(() => replay("edit", "cadence_report", false, true)).toThrow();
});

it("incremental text redacts split literals, heuristic values and terminal sequences", () => {
  const input =
    "safe 秘密-canary tail Bearer another-token\npassword=abc123 end https://user:pass@example.test/a\x1b[31mRED";
  for (let size = 1; size <= 70; size++) {
    const redactor = new TextSanitizer(["秘密-canary"]);
    let output = "";
    for (let at = 0; at < input.length; at += size)
      output += redactor.write(input.slice(at, at + size));
    output += redactor.end();
    expect(output).toBe(
      "safe [redacted] tail Bearer [redacted]\npassword=[redacted] end https://[redacted]@example.test/aRED",
    );
  }
});
it("heuristic suffix never emits a split Unicode pair through worker and owner projections", {
  tags: ["slow"],
}, () => {
  // Native PTY's long advisory text exposed a 64-code-unit tail cut at 🧪.
  // Each emission must be valid independently, not only after concatenation.
  const text = Array.from(
    { length: 40 },
    (_, i) =>
      `Plan ${i + 1}: inspect 中文 🧪 and write fixture.txt only; preserve existing dirt.`,
  ).join("\n");
  for (let size = 1; size <= 140; size++) {
    const worker = new TextSanitizer(),
      owner = new DetailSanitizer("utf8");
    let output = "";
    const feed = (chunk: string) => {
      expect(Buffer.from(chunk).toString("utf8")).toBe(chunk);
      const projected = owner.write(chunk);
      expect(Buffer.from(projected).toString("utf8")).toBe(projected);
      output += projected;
    };
    for (let at = 0; at < text.length; at += size)
      feed(worker.write(text.slice(at, at + size)));
    feed(worker.end());
    const tail = owner.end();
    expect(Buffer.from(tail).toString("utf8")).toBe(tail);
    expect(output + tail).toBe(text);
  }
});
it("Unicode suffix retention preserves longest secret prefixes and never emits invalid UTF-8", () => {
  const secrets = ["🔐canary", "🔐canary-long"];
  const prefix = "漢🧪".repeat(40);
  const text = `${prefix} 🔐canary-long / 🔐canary tail token=hidden-value\nend🧪`;
  for (let size = 1; size <= 80; size++) {
    const worker = new TextSanitizer(secrets),
      owner = new DetailSanitizer("utf8", secrets);
    let output = "";
    const feed = (chunk: string) => {
      expect(Buffer.from(chunk).toString("utf8")).toBe(chunk);
      const projected = owner.write(chunk);
      expect(Buffer.from(projected).toString("utf8")).toBe(projected);
      output += projected;
    };
    for (let i = 0; i < text.length; i += size)
      feed(worker.write(text.slice(i, i + size)));
    feed(worker.end());
    output += owner.end();
    expect(output).toBe(
      `${prefix} [redacted] / [redacted] tail token=[redacted]\nend🧪`,
    );
    expect(output).not.toContain("canary");
    expect(output).not.toContain("hidden-value");
  }
});
it("structured own-data and owner escaped JSON use the same secret policy", () => {
  let getters = 0;
  expect(() =>
    sanitizeData({
      get content() {
        getters++;
        return "unsafe";
      },
    }),
  ).toThrow();
  expect(getters).toBe(0);
  const input =
    '{"body":"hello \\u0073ecret-canary world","list":[true,2,null],"password":{"nested":"private"}}';
  for (let size = 1; size < 32; size++) {
    const sanitizer = new DetailSanitizer("canonical-json", ["secret-canary"]);
    let output = "";
    for (let i = 0; i < input.length; i += size)
      output += sanitizer.write(input.slice(i, i + size));
    output += sanitizer.end();
    expect(JSON.parse(output)).toEqual({
      password: "[redacted]",
      body: "hello [redacted] world",
      list: [true, 2, null],
    });
  }
});
it("original-wire state refuses wrong hashes, wrong final references and orphan chunks", () => {
  const id = randomUUID();
  const state = new CaptureState(id);
  const event = (event: unknown) =>
    state.accept({
      protocol: 2,
      childRunId: id,
      workerSeq: state.position.workerSeq + 1,
      observedMs: 0,
      event,
    });
  event({ kind: "ready", requestProtocol: 2 });
  const saturated = new CaptureState(randomUUID());
  saturated.bytes = 128 * 1024 * 1024; // Former cumulative cutoff; not a memory charge.
  expect(() =>
    saturated.accept({
      protocol: 2,
      childRunId: saturated.position.childRunId,
      workerSeq: 1,
      observedMs: 0,
      event: { kind: "ready", requestProtocol: 2 },
    }),
  ).not.toThrow();
  expect(() =>
    event({
      kind: "detail-chunk",
      detailId: randomUUID(),
      offset: 0,
      text: "bad",
    }),
  ).toThrow();
});
for (const partial of [
  '{"path":"fixture"}',
  '{"path":"unfinished',
  '{"path":invalid',
])
  it(`injected SDK stream/final differences and unexecuted declaration prefix: ${partial}`, async () => {
    let raw = "";
    const output = new Writable({
      write(chunk, _encoding, callback) {
        raw += chunk;
        callback();
      },
    });
    const emitter = new CaptureEmitter(randomUUID(), output, () => {
      throw new Error("unexpected");
    });
    const capture = new SdkCapture(emitter, ["split-canary"]);
    await emitter.emit({ kind: "ready", requestProtocol: 2 });
    await capture.event({
      type: "message_start",
      message: { role: "assistant" },
    });
    for (const delta of ["split-", "canary"])
      await capture.event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
      });
    await capture.event({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 1,
        delta: partial,
        partial: {
          content: [
            { type: "text", text: "stream" },
            { type: "toolCall", name: "read", arguments: {} },
          ],
        },
      },
    });
    await capture.event({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "text", text: "final only" },
          {
            type: "toolCall",
            id: "assigned-late",
            name: "read",
            arguments: { path: "fixture" },
          },
          {
            type: "thinking",
            get thinking() {
              throw new Error("opaque");
            },
          },
        ],
      },
    });
    await capture.final();
    expect(raw).not.toContain("split-canary");
    expect(raw).not.toContain('"text":"split-"');
    expect(emitter.state.preview).toBe("final only");
    expect(emitter.state.coverage.omissions).toContain("hidden-thinking");
    const events = raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line).event);
    const declarations = events.filter(
      (event) => event.kind === "call-declaration",
    );
    expect(declarations).toHaveLength(2);
    expect(declarations.map((d) => d.stage)).toEqual(["partial", "final"]);
    expect(declarations[0].callId).toBe(declarations[1].callId);
    expect(declarations[0].declaration).toEqual(declarations[1].declaration);
    expect(declarations[0].source.disposition).toBe("unavailable");
    expect(declarations[1].source.value).toBe("assigned-late");
    expect(events.some((event) => event.kind === "tool-start")).toBe(false);
  });

for (const tool of [false, true, "invalid-utf8" as const])
  it(`actual v2 SDK/native capture and custom bash: tool=${tool}`, {
    tags: ["slow"],
    timeout: 20000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-w2-producer-"));
    const canary = "fabricated-capture-canary";
    let requests = 0;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      requests++;
      expect(req.headers.authorization).toBe(`Bearer ${canary}`);
      expect(parsed.model).toBe("fixture-model");
      res.writeHead(200, {
        "content-type": "text/event-stream",
        connection: "close",
      });
      const send = (delta: unknown, finish_reason: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      if (tool && requests === 1) {
        send({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "bash_fixture",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({
                  command:
                    tool === "invalid-utf8"
                      ? "printf '\\377'"
                      : "printf 'fabricated-capture-canary'; i=0; while [ \"$i\" -lt 4096 ]; do printf 'bash-public-output\\n'; i=$((i+1)); done",
                }),
              },
            },
          ],
        });
        send({}, "tool_calls");
      } else {
        if (tool) {
          const results = parsed.messages.filter(
            (message: { role: string }) => message.role === "tool",
          );
          expect(results).toHaveLength(1);
          const content = results[0].content;
          const actual =
            typeof content === "string"
              ? content
              : content
                  .map((part: { text?: string }) => part.text ?? "")
                  .join("\n");
          expect(actual).toBe(
            tool === "invalid-utf8"
              ? "\uFFFD"
              : `[redacted]${"bash-public-output\n".repeat(4096)}`,
          );
          expect(actual).not.toContain(canary);
        }
        send({ role: "assistant", content: "CAPTURE_OK" });
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture");
      const material = legacyWorkerEnvelope({
        cwd: root,
        kind: tool ? "code" : "research",
        instructions: "Synthetic fixture only",
        prompt: "Answer CAPTURE_OK",
        auth: { ok: true, apiKey: canary },
        model: {
          id: "fixture-model",
          name: "Fixture",
          provider: "fixture",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 4096,
        },
      });
      let native: NativeSettlement | undefined;
      let systemContextObserved = false;
      const messageRoles: string[] = [];
      const accountingPath = `${root}.accounting.json`;
      const result = await runProcess({
        command: process.execPath,
        args: [
          "--import",
          new URL(
            tool
              ? "./helpers/worker-accounting-preload.mjs"
              : "./helpers/lightweight-sdk-guard.mjs",
            import.meta.url,
          ).href,
          fileURLToPath(new URL("../src/sdk-worker.mjs", import.meta.url)),
        ],
        cwd: root,
        timeoutMs: 15000,
        signal: new AbortController().signal,
        env: {
          ...safeChildEnv(),
          ...(tool ? { CADENCE_W2_OBSERVATION: accountingPath } : {}),
        },
        onNative: (facts) => {
          native = facts;
        },
        onFrame: ({ event }) => {
          if (event.kind === "message-start") messageRoles.push(event.role);
          if (
            event.kind === "omitted-block" &&
            event.block.owner.kind === "context" &&
            event.block.owner.component === "effective-system"
          )
            systemContextObserved = true;
        },
        protocol: true,
        childRunId: material.request.childRunId,
        input: JSON.stringify(material),
      });
      // Fixed fixture-only facts, separately from stdout protocol and diagnostics.
      // Preserve these even when the original positive assertion fails.
      let accounting = {
        first: "unavailable",
        bash: {},
        queue: { bytes: -1 },
        ingress: -1,
        entered: -1,
        settled: -2,
      };
      let observationAvailable = false;
      try {
        if (tool) accounting = JSON.parse(readFileSync(accountingPath, "utf8"));
        writeFileSync(
          `${root}.native.json`,
          JSON.stringify({ native, requests, accounting }),
          { mode: 0o600, flag: "wx" },
        );
        observationAvailable = true;
      } catch {
        /* never replace the original result assertion */
      }
      if (tool === "invalid-utf8") {
        expect(result).toMatchObject({
          outcome: "completed",
          closed: true,
          exitCode: 0,
          text: "CAPTURE_OK",
          output: "",
        });
        expect(requests).toBe(2);
        expect(readdirSync(root)).toEqual([]);
        return;
      }
      expect(result).toMatchObject({
        outcome: "completed",
        closed: true,
        exitCode: 0,
        text: "CAPTURE_OK",
        output: "",
      });
      expect(requests).toBe(tool ? 2 : 1);
      // Actual createAgentSession, not a low-level Agent: Pi 1.5 emits system
      // input-control events before the first provider invocation.
      expect(systemContextObserved).toBe(true);
      expect(messageRoles).toContain("assistant");
      expect(messageRoles).not.toContain("system");
      expect(native?.capture).toMatchObject({
        observed: "complete",
        source: "limited",
        omissions: ["unsupported"],
      });
      expect(readdirSync(root)).toEqual([]);
      expect(observationAvailable).toBe(true);
      expect(native).toMatchObject({
        stdin: "delivered",
        final: "valid",
        closure: "direct-child-closed",
      });
      if (tool) {
        expect(accounting.first).toBeNull();
        expect(accounting.bash).toMatchObject({
          launches: 1,
          totalBytes: 77849,
          exitObserved: true,
          exitCode: 0,
          closeObserved: true,
          signalObserved: false,
        });
        expect(accounting.queue.bytes).toBe(0);
        expect(accounting.ingress).toBe(0);
        expect(accounting.entered).toBe(accounting.settled);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

it("shared native decoder rejects changed hash, sequence, detail ownership and selected final", () => {
  const frames = v2Frames("exact final")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const mutation of ["hash", "sequence", "owner", "selection"]) {
    const altered = structuredClone(frames);
    if (mutation === "hash")
      altered.find((f) => f.event.kind === "detail-end").event.sha256 =
        "0".repeat(64);
    if (mutation === "sequence") altered[2].workerSeq++;
    if (mutation === "owner")
      altered.find(
        (f) => f.event.kind === "detail-begin",
      ).event.descriptor.owner.messageId = randomUUID();
    if (mutation === "selection") altered.at(-1).event.detailId = randomUUID();
    const state = new CaptureState(frames[0].childRunId);
    expect(() => {
      for (const frame of altered) state.accept(frame);
    }).toThrow();
  }
});

it("actual emitter queue retains outstanding write charges and preserves failure-control headroom", async () => {
  let held = false,
    release: (() => void) | undefined;
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      if (held) release = callback;
      else callback();
    },
  });
  const emitter = new CaptureEmitter(randomUUID(), stream, () => {});
  const detailId = randomUUID();
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  await emitter.emit({
    kind: "detail-begin",
    detailId,
    descriptor: {
      owner: { kind: "context", component: "request-context" },
      field: "context",
      encoding: "utf8",
    },
  });
  held = true;
  let accepted = 0;
  expect(() => {
    for (let n = 0; n < LIMITS.workerQueueFrames + 1; n++) {
      void emitter
        .emit({ kind: "detail-chunk", detailId, offset: accepted, text: "x" })
        .catch(() => {});
      accepted++;
    }
  }).toThrow();
  expect(accepted).toBe(LIMITS.workerQueueFrames - LIMITS.controlFrames);
  expect(emitter.queuedBytes).toBeGreaterThan(0);
  const failure = emitter.emit({ kind: "worker-failure", code: "capture" });
  held = false;
  release!();
  await failure;
  await emitter.drain();
  expect(emitter.queuedBytes).toBe(0);
}); // New 100,000-frame CPU boundary, not a retimed SDK/native lane.

for (const sourceId of [undefined, null, "same-id", "unsafe source secret"])
  it(`injected genuine occurrence vectors: ${String(sourceId)}`, async () => {
    let raw = "";
    const emitter = new CaptureEmitter(
      randomUUID(),
      new Writable({
        write(chunk, _enc, callback) {
          raw += chunk;
          callback();
        },
      }),
      () => {},
    );
    const capture = new SdkCapture(emitter, ["secret"]);
    await emitter.emit({ kind: "ready", requestProtocol: 2 });
    // Actual observed end with no start: an orphan, never a fabricated launch.
    await capture.event({
      type: "tool_execution_end",
      toolCallId: sourceId,
      toolName: "read",
      result: { content: [{ type: "text", text: "orphan-result" }] },
      isError: true,
    });
    for (let n = 0; n < 2; n++) {
      await capture.event({
        type: "message_start",
        message: { role: "assistant" },
      });
      await capture.event({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            {
              type: "toolCall",
              id: sourceId,
              name: "read",
              arguments: { path: "fixture" },
            },
          ],
        },
      });
      await capture.event({
        type: "tool_execution_start",
        toolCallId: sourceId,
        toolName: "read",
        args: { path: "fixture" },
      });
      await capture
        .event({
          type: "tool_execution_update",
          toolCallId: sourceId ?? `absent-${n}`,
          toolName: "read",
          partialResult: { content: [{ type: "text", text: "snapshot" }] },
        })
        .catch((error) => {
          if (sourceId != null) throw error;
        });
      await capture.event({
        type: "tool_execution_end",
        toolCallId: sourceId,
        toolName: "read",
        result: { content: [{ type: "text", text: "result" }] },
        isError: false,
      });
      // Reuse is legal only after the matching result, not just tool-end.
      const message = {
        role: "toolResult",
        toolCallId: sourceId,
        toolName: "read",
        content: [{ type: "text", text: "result" }],
        isError: false,
      };
      await capture.event({ type: "message_start", message });
      expect(capture.resultCallId).toBeNull(); // Declared, or unprovable raw ID.
      await capture.event({ type: "message_end", message });
    }
    const events = raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line).event);
    const ends = events.filter((e) => e.kind === "tool-end");
    expect(ends[0]).toMatchObject({
      association: "orphan",
      startObserved: false,
      isError: true,
    });
    expect(new Set(ends.map((e) => e.callId)).size).toBe(3);
    expect(events.filter((e) => e.kind === "tool-start")).toHaveLength(2);
    if (sourceId == null)
      expect(ends.every((e) => !e.startObserved)).toBe(true);
    else
      expect(
        ends
          .slice(1)
          .every((e) => e.association === "declared" && e.startObserved),
      ).toBe(true);
    expect(raw).not.toContain("unsafe source secret");
  });

for (const partial of [
  '{"path":"safe',
  '{"password":"hidden-value',
  '{"path":invalid',
])
  it(`unfinished/malformed public argument prefix is retained, not a final-JSON refusal: ${partial}`, () => {
    const sanitizer = new DetailSanitizer("canonical-json", [], true);
    let output = "";
    for (const ch of partial) output += sanitizer.write(ch);
    output += sanitizer.end();
    expect(output).not.toContain("hidden-value");
    expect(output).toContain(
      partial.includes("password") ? "[redacted]" : "path",
    );
  });
it("finalized block projection and selected text have identical sanitized bytes", async () => {
  const emitter = new CaptureEmitter(
    randomUUID(),
    new Writable({
      write(_chunk, _enc, callback) {
        callback();
      },
    }),
    () => {},
  );
  const capture = new SdkCapture(emitter);
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  await capture.event({
    type: "message_start",
    message: { role: "assistant" },
  });
  await capture.event({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "token=" },
        { type: "text", text: "ordinary" },
      ],
    },
  });
  await capture.final();
  expect(emitter.state.preview).toBe("token=[redacted]ordinary");
});

for (const callback of ["pending", "throws", "rejects"] as const)
  it(`synchronous non-awaited tool ingress retains original charges: ${callback}`, async () => {
    const queue = new CaptureQueue();
    let failures = 0;
    const ingress = new ToolIngress(
      ["secret-canary"],
      () => {
        failures++;
      },
      queue,
    );
    const copies: unknown[] = [];
    const tools = ingress.wrap([
      {
        name: "fixture",
        label: "Fixture",
        description: "Injected public tool",
        parameters: Type.Object({}),
        async execute(_id, _args, _signal, update) {
          for (let index = 0; index < 200; index++)
            update?.({
              content: [
                { type: "text", text: `secret-canary${"x".repeat(8192)}` },
              ],
              details: {},
            });
          return { content: [{ type: "text", text: "result" }], details: {} };
        },
      },
    ]);
    const original = tools[0].execute(
      "id",
      {},
      new AbortController().signal,
      (value) => {
        copies.push(value);
        if (callback === "throws") throw new Error("opaque-secret-error");
        if (callback === "rejects")
          return Promise.reject(new Error("opaque-secret-error"));
      },
      {} as Parameters<(typeof tools)[0]["execute"]>[4],
    );
    // No subscriber yield yet: accounting already excludes further source copies.
    expect(copies.length).toBeGreaterThan(0);
    expect(copies.length).toBeLessThan(200);
    expect(ingress.frames).toBe(copies.length);
    expect(queue.bytes).toBeGreaterThan(0);
    expect(queue.bytes).toBeLessThanOrEqual(LIMITS.workerQueueBytes);
    await original;
    expect(failures).toBeGreaterThan(0);
    expect(JSON.stringify(copies)).not.toContain("secret-canary");
    for (const partialResult of copies)
      ingress.release({ type: "tool_execution_update", partialResult });
    expect(ingress.frames).toBe(0);
    expect(queue.bytes).toBe(0);
  });
it("long shell logs retain bounded previews without spill, retry or command cancellation", {
  tags: ["slow"],
}, async () => {
  const queue = new CaptureQueue();
  let failed = 0,
    runs = 0,
    aborted = false;
  const tool = captureShell(
    "fixture",
    [],
    () => {
      failed++;
    },
    () => ({
      async exec(_command, _cwd, options) {
        runs++;
        for (let index = 0; index < 200; index++)
          options.onData(Buffer.alloc(32768, 120));
        aborted = options.signal?.aborted === true;
        return { exitCode: 0 };
      },
    }),
    queue,
    createBashToolDefinition("/fixture"),
  );
  const result = await Reflect.apply(tool.execute, tool, [
    "id",
    { command: "injected output" },
    new AbortController().signal,
  ]);
  expect(result.content[0].text).toContain("Output truncated");
  expect(runs).toBe(1);
  expect(aborted).toBe(false);
  expect(failed).toBe(0);
  expect(queue.bytes).toBe(0);
});
for (const suffix of ["\\u00", "\\q", '"oops":'])
  it(`malformed partial suffix is explicit limited observation without escaped secret: ${suffix}`, () => {
    const sanitizer = new DetailSanitizer("canonical-json", ["canary"], true);
    const input = `{"password":"hidden-value${suffix}`;
    let output = "";
    for (const ch of input) output += sanitizer.write(ch);
    output += sanitizer.end();
    expect(output).not.toContain("hidden-value");
    expect(output).not.toContain("canary");
    expect(sanitizer.redacted).toBe(true);
  });

it("escaped malformed unquoted partial values are omissions, not public escaped secrets", () => {
  const sanitizer = new DetailSanitizer("canonical-json", ["canary"], true);
  const input = '{"path":\\u0063anary';
  let output = "";
  for (const ch of input) output += sanitizer.write(ch);
  output += sanitizer.end();
  expect(output).not.toContain("\\u0063anary");
  expect(sanitizer.limited).toBe(true);
  expect(sanitizer.redacted).toBe(true);
});

it("wire tool start cannot replace the declaration's observed source identity", () => {
  const childRunId = randomUUID(),
    messageId = randomUUID(),
    callId = randomUUID();
  const declaration = { messageId, blockId: randomUUID() };
  const state = new CaptureState(childRunId);
  const send = (event: unknown) =>
    state.accept({
      protocol: 2,
      childRunId,
      workerSeq: state.position.workerSeq + 1,
      observedMs: 0,
      event,
    });
  send({ kind: "ready", requestProtocol: 2 });
  send({
    kind: "message-start",
    messageId,
    role: "assistant",
    source: { disposition: "unavailable", value: null },
    resultCallId: null,
  });
  send({
    kind: "call-declaration",
    callId,
    declaration,
    index: 0,
    source: { disposition: "observed", value: "original" },
    name: "read",
    argsDetailId: null,
    stage: "final",
  });
  expect(() =>
    send({
      kind: "tool-start",
      callId,
      declaration,
      source: { disposition: "observed", value: "different" },
      name: "read",
      argsDetailId: null,
    }),
  ).toThrow();
});

it("ordinary simultaneous partial declarations do not spend megabyte leases on empty JSON state", async () => {
  const emitter = new CaptureEmitter(
    randomUUID(),
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    () => {},
  );
  const capture = new SdkCapture(emitter);
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  await capture.event({
    type: "message_start",
    message: { role: "assistant" },
  });
  const content = Array.from({ length: 5 }, (_, index) => ({
    type: "toolCall",
    id: `call-${index}`,
    name: "read",
    arguments: { path: "fixture" },
  }));
  for (let contentIndex = 0; contentIndex < content.length; contentIndex++)
    await capture.event({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex,
        delta: '{"path":"fixture"}',
        partial: { content },
      },
    });
  await capture.event({
    type: "message_end",
    message: { role: "assistant", content, stopReason: "stop" },
  });
  await capture.final();
  expect(emitter.queue.bytes).toBe(0);
});

// Actual HTTP failure and public SDK, not an injected successful transcript.
it("a provider HTTP error retains its error message and reports prompt failure, not capture corruption", {
  tags: ["slow"],
  timeout: 20000,
}, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cadence-prompt-failure-"));
  const key = "fabricated-prompt-failure-canary";
  let contacts = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* bounded fixture request drain */
    }
    contacts++;
    res.writeHead(400, {
      "content-type": "application/json",
      connection: "close",
    });
    res.end(
      JSON.stringify({ error: { message: `fabricated failure ${key}` } }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture");
  const material = legacyWorkerEnvelope({
    cwd,
    kind: "research",
    instructions: "Readonly fixture",
    prompt: "Observe the failure",
    auth: { ok: true, apiKey: key },
    model: {
      id: "fixed",
      name: "Fixture",
      provider: "fixture",
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 4096,
    },
  });
  const events: CaptureEvent[] = [];
  const accept = CaptureState.prototype.accept;
  const observer = vi
    .spyOn(CaptureState.prototype, "accept")
    .mockImplementation(function (this: CaptureState, ...args) {
      const frame = Reflect.apply(accept, this, args);
      events.push(frame.event);
      return frame;
    });
  try {
    const result = await runProcess({
      command: process.execPath,
      args: [
        "--import",
        new URL("./helpers/lightweight-sdk-guard.mjs", import.meta.url).href,
        fileURLToPath(new URL("../src/sdk-worker.mjs", import.meta.url)),
      ],
      cwd,
      timeoutMs: 15000,
      signal: new AbortController().signal,
      env: safeChildEnv(),
      protocol: true,
      childRunId: material.request.childRunId,
      input: JSON.stringify(material),
    });
    expect(result).toMatchObject({
      outcome: "failed",
      exitCode: 1,
      signal: null,
      closed: true,
    });
    expect(contacts).toBe(1);
    expect(events).toContainEqual({ kind: "worker-failure", code: "prompt" });
    expect(events).not.toContainEqual({
      kind: "worker-failure",
      code: "capture",
    });
    expect(
      events.some((e) => e.kind === "message-end" && e.stopReason === "error"),
    ).toBe(true);
    expect(events.some((e) => e.kind === "final")).toBe(false);
    const diagnostics = result.output
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    expect(diagnostics.at(-1)).toMatchObject({
      stage: "assistant-final",
      class: "terminal-incomplete",
      terminalStopReason: "error",
      cleanupSettled: true,
    });
    expect(JSON.stringify(events) + result.output).not.toContain(key);
  } finally {
    observer.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("Pi system messages are paired input-control omissions, never assistant output or unredacted tool definitions", async () => {
  let raw = "";
  const emitter = new CaptureEmitter(
    randomUUID(),
    new Writable({
      write(chunk, _encoding, done) {
        raw += chunk;
        done();
      },
    }),
    () => {},
  );
  const capture = new SdkCapture(emitter, ["system-private-canary"]);
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  for (const content of [
    "system-private-canary",
    [{ type: "text", text: "new instructions" }],
  ]) {
    const message = {
      role: "system",
      content,
      sections: { private: "system-private-canary", retired: null },
      toolsAdded: [
        { name: "newTool", parameters: { secret: "system-private-canary" } },
      ],
      toolsRemoved: [{ name: "oldTool" }],
    };
    await capture.event({ type: "message_start", message });
    await capture.event({ type: "message_end", message });
  }
  await capture.event({
    type: "message_start",
    message: { role: "assistant" },
  });
  await capture.event({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Actual answer" }],
      stopReason: "stop",
    },
  });
  await capture.final();
  const events = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).event);
  expect(
    events.filter((e) => e.kind === "message-start").map((e) => e.role),
  ).toEqual(["assistant"]);
  expect(events.filter((e) => e.kind === "omitted-block")).toHaveLength(2);
  expect(
    events.find((e) => e.kind === "capture-status").coverage,
  ).toMatchObject({
    observed: "complete",
    source: "limited",
    omissions: ["unsupported"],
  });
  expect(emitter.state.preview).toBe("Actual answer");
  expect(raw).not.toContain("system-private-canary");
  expect(raw).not.toContain("newTool");
});

it.each(["overlap", "wrong-end", "update", "unfinished", "unknown-role"])(
  "system-message support does not loosen capture ordering: %s",
  async (scenario) => {
    const emitter = new CaptureEmitter(
      randomUUID(),
      new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      }),
      () => {},
    );
    const capture = new SdkCapture(emitter);
    await emitter.emit({ kind: "ready", requestProtocol: 2 });
    if (scenario === "unfinished") {
      // A previous valid answer must not hide a later unfinished control event.
      await capture.event({
        type: "message_start",
        message: { role: "assistant" },
      });
      await capture.event({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "previous answer" }],
          stopReason: "stop",
        },
      });
      expect(capture.selected).not.toBeNull();
    }
    await capture.event({
      type: "message_start",
      message: { role: "system", content: "instructions" },
    });
    const bad =
      scenario === "overlap"
        ? () =>
            capture.event({ type: "message_start", message: { role: "user" } })
        : scenario === "wrong-end"
          ? () =>
              capture.event({
                type: "message_end",
                message: { role: "assistant", content: [] },
              })
          : scenario === "update"
            ? () =>
                capture.event({
                  type: "message_update",
                  assistantMessageEvent: {
                    type: "text_delta",
                    contentIndex: 0,
                    delta: "not assistant output",
                  },
                })
            : scenario === "unfinished"
              ? () => capture.final()
              : async () => {
                  await capture.event({
                    type: "message_end",
                    message: { role: "system", content: "instructions" },
                  });
                  return capture.event({
                    type: "message_start",
                    message: { role: "unrecognized" },
                  });
                };
    await expect(bad()).rejects.toThrow();
    capture.dispose();
  },
);

it("a streamed key/delimiter waits for its value across whitespace and repeated redaction stays stable", () => {
  for (const prefix of ["token: ", "password=\t ", "Bearer "]) {
    const original = `Implemented ${prefix}unconfigured-value end`;
    const expected = `Implemented ${prefix}[redacted] end`;
    for (let size = 1; size < 20; size++) {
      let value = original;
      for (let pass = 0; pass < 3; pass++) {
        const sanitizer = new TextSanitizer();
        let text = "";
        for (let at = 0; at < value.length; at += size)
          text += sanitizer.write(value.slice(at, at + size));
        text += sanitizer.end();
        expect(text).toBe(expected);
        value = text;
      }
      const json = new DetailSanitizer("canonical-json");
      const encoded = JSON.stringify({ summary: expected });
      let kept = "";
      for (let at = 0; at < encoded.length; at += size)
        kept += json.write(encoded.slice(at, at + size));
      kept += json.end();
      expect(JSON.parse(kept)).toEqual({ summary: expected });
    }
  }
});

it.each(["stop", "aborted"])(
  "thinking %s emits only occurrence/index/phase and never touches opaque SDK fields",
  async (stopReason) => {
    let raw = "",
      touched = 0;
    const emitter = new CaptureEmitter(
      randomUUID(),
      new Writable({
        write(chunk, _encoding, done) {
          raw += chunk;
          done();
        },
      }),
      () => {
        throw new Error("capture failed");
      },
    );
    const capture = new SdkCapture(emitter);
    await emitter.emit({ kind: "ready", requestProtocol: 2 });
    expect(() =>
      emitter.emit({
        kind: "thinking-activity",
        messageId: randomUUID(),
        index: 0,
        phase: "active",
      }),
    ).toThrow();
    await capture.event({
      type: "message_start",
      message: { role: "assistant" },
    });
    const messageId = capture.messageId!;
    for (const type of [
      "thinking_start",
      "thinking_delta",
      ...(stopReason === "stop" ? ["thinking_end"] : []),
    ]) {
      await capture.event({
        type: "message_update",
        assistantMessageEvent: {
          type,
          contentIndex: 2,
          get partial() {
            touched++;
            throw new Error("private");
          },
          get delta() {
            touched++;
            throw new Error("private");
          },
          get content() {
            touched++;
            throw new Error("private");
          },
          get signature() {
            touched++;
            throw new Error("private");
          },
        },
      });
    }
    await capture.event({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason,
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
          {
            type: "thinking",
            get thinking() {
              touched++;
              throw new Error("private");
            },
            get thinkingSignature() {
              touched++;
              throw new Error("private");
            },
          },
        ],
      },
    });
    expect(capture.messageId).toBeNull();
    expect(touched).toBe(0);
    const events = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event);
    expect(events.filter((e) => e.kind === "thinking-activity")).toEqual([
      { kind: "thinking-activity", messageId, index: 2, phase: "active" },
      { kind: "thinking-activity", messageId, index: 2, phase: "active" },
      {
        kind: "thinking-activity",
        messageId,
        index: 2,
        phase: stopReason === "stop" ? "complete" : "unavailable",
      },
    ]);
    expect(emitter.state.coverage.omissions).toContain("hidden-thinking");
    expect(() =>
      emitter.emit({
        kind: "thinking-activity",
        messageId,
        index: 2,
        phase: "active",
      }),
    ).toThrow();
    expect(raw).not.toContain("private");
  },
);

it("thinking activity shares the existing unresolved capture window rather than a new per-message allowance", () => {
  const childRunId = randomUUID(),
    messageId = randomUUID(),
    state = new CaptureState(childRunId);
  let workerSeq = 0;
  const accept = (event: CaptureEvent) =>
    state.accept({
      protocol: 2,
      childRunId,
      workerSeq: ++workerSeq,
      observedMs: 0,
      event,
    });
  accept({ kind: "ready", requestProtocol: 2 });
  accept({
    kind: "message-start",
    messageId,
    role: "assistant",
    source: { disposition: "unavailable", value: null },
    resultCallId: null,
  });
  for (let index = 0; index < LIMITS.captureEntries; index++)
    accept({ kind: "thinking-activity", messageId, index, phase: "active" });
  expect(() =>
    accept({
      kind: "message-start",
      messageId: randomUUID(),
      role: "assistant",
      source: { disposition: "unavailable", value: null },
      resultCallId: null,
    }),
  ).toThrow("capacity");
});

it.each([
  "standalone",
  "declared",
  "missing source",
  "different private name",
  "ambiguous executions",
  "retired declaration",
  "matched reuse",
  "unobserved execution reuse",
  "retired result reuse",
  "new user reuse",
  "retired partial",
])(
  "result marker identity requires genuine unique independent execution: %s",
  async (scenario) => {
    const events: CaptureEvent[] = [];
    const emitter = new CaptureEmitter(
      randomUUID(),
      new Writable({
        write(chunk, _encoding, done) {
          events.push(JSON.parse(String(chunk)).event);
          done();
        },
      }),
      () => {
        throw Error("capture failed");
      },
    );
    const capture = new SdkCapture(emitter, ["secret-one", "secret-two"]);
    await emitter.emit({ kind: "ready", requestProtocol: 2 });
    const raw = scenario === "missing source" ? undefined : "source-call";
    const name = "lookup-secret-one";
    const declare = async (toolName = name) => {
      const message = {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: raw, name: toolName, arguments: {} }],
      };
      await capture.event({ type: "message_start", message });
      expect(capture.resultCallId).toBeNull();
      await capture.event({ type: "message_end", message });
    };
    const execute = async (start = true) => {
      if (start)
        await capture.event({
          type: "tool_execution_start",
          toolCallId: raw,
          toolName: name,
          args: {},
        });
      await capture.event({
        type: "tool_execution_end",
        toolCallId: raw,
        toolName: name,
        isError: false,
        result: { content: [] },
      });
      const end = events.at(-1)!;
      if (end.kind !== "tool-end") throw Error("tool end");
      return end;
    };
    const result = async (toolName = name) => {
      const message = {
        role: "toolResult",
        toolCallId: raw,
        toolName,
        isError: false,
        content: [],
      };
      await capture.event({ type: "message_start", message });
      const start = events.at(-1)!;
      if (start.kind !== "message-start") throw Error("message start");
      const bridge = capture.resultCallId;
      expect(capture.messageId).toBe(start.messageId);
      await capture.event({ type: "message_end", message });
      expect(capture.resultCallId).toBeNull();
      expect(capture.messageId).toBeNull();
      return { start, bridge };
    };
    if (scenario === "retired declaration") await declare("lookup-secret-two");
    if (
      [
        "declared",
        "retired declaration",
        "matched reuse",
        "unobserved execution reuse",
        "retired result reuse",
        "new user reuse",
      ].includes(scenario)
    )
      await declare();
    if (scenario === "retired result reuse") {
      const message = { role: "assistant", content: [], stopReason: "stop" };
      await capture.event({ type: "message_start", message });
      await capture.event({ type: "message_end", message });
    }
    if (
      ["unobserved execution reuse", "retired result reuse"].includes(scenario)
    ) {
      expect(await result()).toMatchObject({
        start: { resultCallId: null },
        bridge: null,
      });
      await declare();
    }
    if (scenario === "new user reuse") {
      const message = { role: "user", content: [] };
      await capture.event({ type: "message_start", message });
      await capture.event({ type: "message_end", message });
      await declare();
    }
    if (scenario === "retired partial") {
      const message = { role: "assistant", content: [], stopReason: "error" };
      await capture.event({ type: "message_start", message });
      await capture.event({
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 0,
          partial: { content: [{ type: "toolCall", id: raw, name }] },
        },
      });
      await capture.event({ type: "message_end", message });
      await declare();
    }
    if (scenario === "matched reuse") {
      const first = await execute();
      const linked = await result();
      expect(linked.start.resultCallId).toBe(first.callId);
      expect(linked.bridge).toBeNull();
      await declare();
    }
    const end = await execute(scenario !== "ambiguous executions");
    if (scenario === "ambiguous executions") await execute(false);
    const linked = await result(
      scenario === "different private name" ? "lookup-secret-two" : name,
    );
    if (
      [
        "missing source",
        "different private name",
        "ambiguous executions",
      ].includes(scenario)
    ) {
      expect(linked).toMatchObject({
        start: { resultCallId: null },
        bridge: null,
      });
    } else {
      expect(linked.start.resultCallId).toBe(end.callId);
      expect(linked.bridge).toBe(end.declaration ? null : end.callId);
      expect(end.declaration === null).toBe(
        ["standalone", "retired declaration"].includes(scenario),
      );
    }
    expect(JSON.stringify(events)).not.toContain("secret-one");
    expect(JSON.stringify(events)).not.toContain("secret-two");
  },
);

it("field-capacity refusal leaves the turn byte estimate un-drifted and non-negative", () => {
  const turn: ChatTurn = {
    id: randomUUID(),
    epoch: randomUUID(),
    status: "running",
    notice: "",
    omitted: { thinking: false, media: false, other: false },
    items: [],
  };
  const capture = new TurnCapture(
    turn,
    () => {},
    () => [],
  );
  const emit = (event: CaptureFrame["event"]) =>
    capture.accept({
      protocol: 2,
      childRunId: randomUUID(),
      workerSeq: 1,
      observedMs: 0,
      event,
    });
  const estimate = () =>
    (capture as unknown as { estimatedBytes: number }).estimatedBytes;
  const toolStart = (name: string): CaptureFrame["event"] => ({
    kind: "tool-start",
    callId: "call-1",
    declaration: null,
    source: { disposition: "unavailable", value: null },
    name,
    argsDetailId: null,
  });
  // A valid tool-start establishes the item and a baseline name.
  emit(toolStart("read"));
  const baseline = estimate();
  expect(baseline).toBeGreaterThanOrEqual(0);
  // A name over the 128-byte field cap is refused at field capacity.
  const oversized = "x".repeat(200);
  expect(() => emit(toolStart(oversized))).toThrow("capacity");
  // The refusal must not move the estimate or drive it negative.
  expect(estimate()).toBe(baseline);
  expect(estimate()).toBeGreaterThanOrEqual(0);
  for (let n = 0; n < 1000; n++)
    expect(() => emit(toolStart(oversized))).toThrow("capacity");
  expect(estimate()).toBe(baseline);
  expect(estimate()).toBeGreaterThanOrEqual(0);
  // A subsequent valid update still applies the value and accounts its delta.
  const beforeValid = estimate();
  emit(toolStart("write-file"));
  expect(estimate()).toBeGreaterThan(beforeValid);
  expect(turn.items[0].name).toBe("write-file");
});
