import { EventEmitter } from "node:events";
import { type ClientRequest, type IncomingMessage, request } from "node:http";
import { expect, it, vi } from "vitest";
import { nativeCall } from "../src/service/cli.ts";

vi.mock("node:http", async (original) => ({
  ...(await original<typeof import("node:http")>()),
  request: vi.fn(),
}));

const target = {
  localAccess: () => ({
    endpoint: "http://127.0.0.1:1234",
    capability: "fixture",
    epoch: "current",
  }),
  inspect: () => ({ status: "ready" }),
};

it.each(["complete", "truncated", "stale"] as const)(
  "waits for the management response when the outgoing request closes first (%s)",
  async (mode) => {
    const req = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      destroy: vi.fn(),
    });
    vi.mocked(request).mockReturnValueOnce(req as unknown as ClientRequest);
    const result = nativeCall(target, "stop");
    const respond = vi.mocked(request).mock.calls.at(-1)?.[2];
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    respond?.(res as unknown as IncomingMessage);
    const value = {
      status: "accepted",
      epoch: mode === "stale" ? "other" : "current",
    };
    res.emit("data", Buffer.from(JSON.stringify({ kind: "ok", value })));
    // Bun can close the request side even before the response emits end.
    req.emit("close");
    if (mode !== "truncated") res.emit("end");
    res.emit("close");
    if (mode === "complete") await expect(result).resolves.toEqual(value);
    else await expect(result).rejects.toThrow("unavailable");
  },
);
