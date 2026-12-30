// @module-tag slow
/** Actual bundled Pi worker, owner IPC and loopback HTTP. Only generated
 * fixture pixels ever enter the server; no real user model or session. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { hash } from "../src/service/private-files.ts";
import { WorkflowTranscript } from "../src/service/workflow-report.ts";
import {
  launchWorkflowWorker,
  legacyWorkerEnvelope,
} from "../src/subagent-process.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const data =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const file = "shot.png";
const call = (name, args) => ({
  role: "assistant",
  tool_calls: [
    {
      index: 0,
      id: `call_${name}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const verdict = call("cadence_verdict", {
  verdict: "approved",
  summary: "One pixel",
  findings: [
    {
      severity: "minor",
      path: file,
      detail: "Black pixel",
      acceptanceRef: "visual:observation",
    },
  ],
});
afterEach(() => vi.unstubAllEnvs());

async function run(mode) {
  const dir = mkdtempSync(join(tmpdir(), "visual-process-"));
  for (const name of ["workspace", "home", "agent"])
    mkdirSync(join(dir, name), { mode: 0o700 });
  vi.stubEnv("HOME", join(dir, "home"));
  for (const key of [
    "http_proxy",
    "https_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "all_proxy",
    "ALL_PROXY",
    "no_proxy",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ])
    vi.stubEnv(key, undefined);
  const cwd = join(dir, "workspace");
  writeFileSync(
    join(cwd, file),
    mode === "damaged" ? "not an image" : Buffer.from(data, "base64"),
  );
  const seen = [];
  const replies = [
    call("read", { path: file }),
    ...(mode === "isolated" ? [] : [verdict]),
    { role: "assistant", content: "Done" },
  ];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({
      images: payload.messages.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.filter((b) => b.type === "image_url")
          : [],
      ).length,
      tools: payload.tools.map((t) => t.function.name),
    });
    const delta = replies.shift() ?? {
      role: "assistant",
      content: "Unexpected extra request",
    };
    res.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "close",
    });
    for (const [part, finish_reason] of [
      [delta, null],
      [{}, delta.tool_calls ? "tool_calls" : "stop"],
    ])
      res.write(
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixed", choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`,
      );
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const model = {
    id: "fixed",
    name: "Fixture",
    provider: "fixture",
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    reasoning: false,
    input: mode === "text" ? ["text"] : ["text", "image"],
    contextWindow: 64000,
    maxTokens: 1024,
    cost: {
      input: 0,
      output: mode === "paid" ? 1 : 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
  };
  const material = legacyWorkerEnvelope({
    cwd,
    model,
    kind: mode === "isolated" ? "code" : "research",
    auth: { ok: true, apiKey: "fabricated-key" },
    prompt: "Read shot.png",
    instructions: "Review",
  });
  if (mode !== "isolated") {
    material.request.purpose = "verify";
    material.request.role.role = "independent-verifier";
  }
  material.runtime = fixtureRuntime({ retry: { enabled: false } });
  const transcript = {
    id: randomUUID(),
    epoch: randomUUID(),
    status: "running",
    items: [],
    notice: "",
    omitted: { thinking: false, media: false, other: false },
  };
  const recorder = new WorkflowTranscript(
    transcript,
    () => [],
    () => {},
  );
  const controller = new AbortController();
  try {
    const result = await launchWorkflowWorker(
      {
        consume: (encode, use) => use(encode(material)),
        refreshAuth: async () => material.auth,
      },
      cwd,
      controller.signal,
      {
        visual: mode === "isolated" ? "isolate" : [file],
        agentDir: join(dir, "agent"),
        ownerSecrets: [],
        maySignal: () => true,
        onNative() {},
        onFrame(frame) {
          recorder.accept(frame);
        },
      },
    );
    expect(JSON.stringify(transcript)).not.toContain(data);
    return {
      result,
      seen,
      report: JSON.parse(recorder.submission("cadence_verdict") ?? "null"),
    };
  } finally {
    controller.abort();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

it("binds a real preview only to the actual verifier request, never history, Engineer or capture", async () => {
  const { seen, result, report } = await run("review");
  expect(result.outcome, result.output).toBe("completed");
  expect(seen.map((r) => r.images)).toEqual([0, 1, 0]);
  expect(seen[0].tools.sort()).toEqual([
    "cadence_verdict",
    "find",
    "grep",
    "ls",
    "read",
  ]);
  expect(report.findings[0].acceptanceRef).toBe(
    `visual:observation:sha256:${hash(Buffer.from(data, "base64"))}`,
  );
  const isolated = await run("isolated");
  expect(isolated.result.outcome, isolated.result.output).toBe("completed");
  expect(isolated.seen.map((r) => r.images)).toEqual([0, 0]);
  expect(isolated.seen[0].tools).not.toContain("cadence_verdict");
});
it("downgrades invented approval of unreadable evidence rather than regenerating", async () => {
  const { seen, result, report } = await run("damaged");
  expect(result.outcome, result.output).toBe("completed");
  expect(seen.map((r) => r.images)).toEqual([0, 0, 0]);
  expect(report.verdict).toBe("escalate");
  expect(report.findings[0].acceptanceRef).toBe("visual:unverified");
});
it.each(["text", "paid"])(
  "does not contact an ineligible %s model",
  async (mode) => {
    const { seen, result } = await run(mode);
    expect(seen).toEqual([]);
    expect(result.outcome).toBe("failed");
    expect(result.output).toContain(
      mode === "paid" ? "visual-model-not-unmetered" : "visual-model-text-only",
    );
  },
);
