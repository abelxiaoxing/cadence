// @module-tag slow
// Real Pi adapters, bounded loopback sockets and the worker's actual dispatcher.
// Small timeouts are fixture settings, never Agent execution deadlines.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import * as codex from "@earendil-works/pi-ai/api/openai-codex-responses";
import * as responses from "@earendil-works/pi-ai/api/openai-responses";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createWorkerDispatcher } from "../src/worker-dispatcher.ts";

const model = {
  id: "test",
  provider: "fixture",
  name: "Test",
  reasoning: false,
  input: ["text"],
  contextWindow: 8192,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const created = {
  type: "response.created",
  response: { id: "resp_1", status: "in_progress" },
};
const done = {
  type: "response.completed",
  response: { id: "resp_1", status: "completed", output: [] },
};
const data = (e) => `data: ${JSON.stringify(e)}\n\n`;
const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url")}.fixture`;
async function probe(mode) {
  const sessionId = randomUUID();
  const ws = mode.startsWith("ws-");
  const idle = 350;
  const dispatcher = createWorkerDispatcher(undefined, {
    headersTimeout: idle,
    bodyTimeout: idle,
  });
  const events = [];
  let requests = 0,
    connections = 0,
    headers = 0;
  const server = createServer(async (req, res) => {
    req.resume();
    requests++;
    if (mode === "first") return;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "close",
    });
    res.write(data(created));
    if (mode === "body") return;
    if (mode === "comments") {
      for (let i = 0; i < 7 && !res.destroyed; i++) {
        await delay(90);
        res.write(": keepalive\n\n");
      }
    }
    res.end(data(done));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    connections++;
    socket.once("message", () => {
      if (mode === "ws-started") socket.send(JSON.stringify(created));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const api = ws ? "openai-codex-responses" : "openai-responses";
  const target = {
    ...model,
    api,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  };
  const run = () =>
    (ws ? codex : responses)
      .stream(
        target,
        { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        {
          sessionId,
          apiKey: token,
          env: {},
          timeoutMs: idle,
          maxRetries: 0,
          signal: AbortSignal.timeout(3000),
          fetch: (url, init) => fetch(url, { ...init, dispatcher }),
          onProviderStreamEvent: (e) => {
            events.push(e.type);
          },
          onResponse: () => {
            headers++;
          },
        },
      )
      .result();
  try {
    const reply = await run();
    const second = mode === "ws-started" ? await run() : undefined;
    return {
      stop: reply.stopReason,
      reason: reply.errorMessage,
      second: second?.stopReason,
      events,
      requests,
      connections,
      headers,
    };
  } finally {
    codex.closeOpenAICodexWebSocketSessions(sessionId);
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.closeAllConnections();
    await Promise.all([
      dispatcher.destroy(),
      new Promise((resolve) => server.close(resolve)),
    ]);
  }
}

it.each(["first", "body"])(
  "Responses detects a silent %s without a second provider attempt",
  async (mode) => {
    expect(await probe(mode)).toMatchObject({
      stop: "error",
      requests: 1,
      headers: mode === "body" ? 1 : 0,
    });
  },
);
it("a healthy long SSE body survives idle timing; comments are not provider events", async () => {
  expect(await probe("comments")).toMatchObject({
    stop: "stop",
    requests: 1,
    events: ["response.created", "response.completed"],
  });
});
it("Codex can fall back to SSE before WS output starts", async () => {
  expect(await probe("ws-first")).toMatchObject({
    stop: "stop",
    connections: 1,
    requests: 1,
  });
});
it("Codex surfaces midstream WS timeout and only the next call takes SSE", async () => {
  expect(await probe("ws-started")).toMatchObject({
    stop: "error",
    reason: expect.stringMatching(/idle timeout/i),
    connections: 1,
    requests: 1,
    second: "stop",
  });
});
