// @module-tag slow
/** Actual bundled Pi worker, owner IPC and loopback HTTP. Only generated
 * fixture pixels ever enter the server; no real user model or session. */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

async function run(mode, peer) {
  const dir = mkdtempSync(join(tmpdir(), "visual-process-"));
  for (const name of ["workspace", "home", "agent"])
    mkdirSync(join(dir, name), { mode: 0o700 });
  if (!peer) vi.stubEnv("HOME", join(dir, "home"));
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
  const reports = [];
  const path = "evidence.txt";
  const replies = peer
    ? [
        call("write", { path, content: peer.marker }),
        call("read", { path }),
        call("cadence_report", {
          status: "completed",
          summary: peer.marker,
          tests: [],
        }),
      ]
    : [
        call("read", { path: file }),
        ...(mode === "isolated" ? [] : [verdict]),
        { role: "assistant", content: "Done" },
      ];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    if (peer && !seen.length) await peer.arrive(peer.marker);
    seen.push({
      read: payload.messages.find(
        (m) => m.role === "tool" && m.tool_call_id === "call_read",
      )?.content,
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
    prompt: peer
      ? "Write, read and report your own evidence."
      : "Read shot.png",
    instructions: "Review",
  });
  if (peer) {
    material.request.runId = peer.runId;
    material.request.assignmentId = peer.marker;
  }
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
  const signal = peer
    ? AbortSignal.any([peer.signal, controller.signal])
    : controller.signal;
  try {
    const result = await launchWorkflowWorker(
      {
        consume: (encode, use) => use(encode(material)),
        refreshAuth: async () => material.auth,
      },
      cwd,
      signal,
      {
        ...(peer && {
          initial: {
            prompt: material.request.prompt,
            writes: [path],
            protected: [],
          },
          onRouteCheck: async (text) => {
            reports.push(JSON.parse(text));
            return null;
          },
        }),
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
      reports,
      saved:
        peer && result.outcome === "completed"
          ? readFileSync(join(cwd, path), "utf8")
          : undefined,
    };
  } finally {
    controller.abort();
    peer?.release();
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
it("overlaps two isolated Engineers in one run without sharing same-name files, tool IDs or reports", async ({
  signal,
}) => {
  const gate = Promise.withResolvers();
  const pending = new Set();
  let overlap = false;
  const peer = {
    runId: randomUUID(),
    signal,
    release: gate.resolve,
    async arrive(marker) {
      pending.add(marker);
      if (pending.size === 2) {
        overlap = true;
        gate.resolve();
      }
      await gate.promise;
      pending.delete(marker);
    },
  };
  signal.addEventListener("abort", peer.release, { once: true });
  const markers = ["engineer-alpha", "engineer-beta"];
  const results = await Promise.all(
    markers.map((marker) => run("isolated", { ...peer, marker })),
  );
  expect(overlap).toBe(true);
  for (const [i, { result, seen, saved, reports }] of results.entries()) {
    expect(result.outcome, result.output).toBe("completed");
    expect(seen).toHaveLength(3);
    expect(seen[2].read).toBe(markers[i]);
    expect(saved).toBe(markers[i]);
    expect(reports).toEqual([
      expect.objectContaining({ status: "completed", summary: markers[i] }),
    ]);
  }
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
