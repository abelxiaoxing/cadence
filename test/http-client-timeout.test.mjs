import { describe, expect, it } from "vitest";

import { requestJson } from "../skills/_shared/http-client.mjs";

describe("shared HTTP timeout", () => {
  it("rejects when response body stalls beyond timeoutMs", async () => {
    let attempts = 0;
    const outcome = await Promise.race([
      requestJson({
        operation: "stalled-body",
        url: "https://example.test/api",
        timeoutMs: 20,
        sleep: async () => {},
        fetchImpl: async (_url, init) => {
          attempts += 1;
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: () =>
              new Promise((_resolve, reject) => {
                if (init.signal.aborted) {
                  reject(init.signal.reason ?? new Error("request timeout"));
                  return;
                }
                init.signal.addEventListener(
                  "abort",
                  () => {
                    reject(init.signal.reason ?? new Error("request timeout"));
                  },
                  { once: true },
                );
              }),
          };
        },
      }).then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise((resolve) => {
        setTimeout(() => resolve("pending"), 1000);
      }),
    ]);

    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(outcome).toBe("rejected");
  });
});

function trackedErrorResponse(status, id, events, rejectCancel = false) {
  const state = { cancelled: false };
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`error ${id}`));
    },
    cancel() {
      state.cancelled = true;
      events.push(`cancel:${id}`);
      if (rejectCancel) return Promise.reject(new Error("cancel failed"));
    },
  });
  return { response: new Response(stream, { status }), state };
}

describe("requestJson error body release", () => {
  it("cancels retryable error bodies before sleeping and retrying", async () => {
    const events = [];
    const tracked = [];
    const cancelledAtSleep = [];
    let attempts = 0;

    const result = await requestJson({
      operation: "retryable-cancel",
      url: "https://example.test/api",
      fetchImpl: async () => {
        attempts += 1;
        events.push(`attempt:${attempts}`);
        if (attempts <= 2) {
          const entry = trackedErrorResponse(
            503,
            `attempt-${attempts}`,
            events,
          );
          tracked.push(entry);
          return entry.response;
        }
        return Response.json({ ok: true });
      },
      sleep: async () => {
        events.push("sleep");
        cancelledAtSleep.push(tracked.map(({ state }) => state.cancelled));
      },
    });

    expect(result).toEqual({ ok: true });
    expect(attempts).toBe(3);
    expect(tracked.map(({ state }) => state.cancelled)).toEqual([true, true]);
    expect(tracked.map(({ response }) => response.bodyUsed)).toEqual([
      true,
      true,
    ]);
    expect(cancelledAtSleep).toEqual([[true], [true, true]]);
    expect(events.indexOf("cancel:attempt-1")).toBeLessThan(
      events.indexOf("attempt:2"),
    );
    expect(events.indexOf("cancel:attempt-2")).toBeLessThan(
      events.indexOf("attempt:3"),
    );
  });

  it("cancels non-retryable error bodies before throwing and ignores cancel errors", async () => {
    const events = [];
    const tracked = trackedErrorResponse(404, "final-404", events, true);

    await expect(
      requestJson({
        operation: "non-retryable-cancel",
        url: "https://example.test/api",
        fetchImpl: async () => tracked.response,
        sleep: async () => {
          throw new Error("must not sleep");
        },
      }),
    ).rejects.toThrow(/HTTP 404/);

    expect(tracked.state.cancelled).toBe(true);
    expect(tracked.response.bodyUsed).toBe(true);
    expect(events).toEqual(["cancel:final-404"]);
  });

  it("cancels every error body when retries are exhausted", async () => {
    const events = [];
    const tracked = [];
    let attempts = 0;

    await expect(
      requestJson({
        operation: "exhausted-cancel",
        url: "https://example.test/api",
        fetchImpl: async () => {
          attempts += 1;
          const entry = trackedErrorResponse(
            503,
            `attempt-${attempts}`,
            events,
          );
          tracked.push(entry);
          return entry.response;
        },
        sleep: async () => {},
      }),
    ).rejects.toThrow(/HTTP 503/);

    expect(attempts).toBe(3);
    expect(tracked.map(({ state }) => state.cancelled)).toEqual([
      true,
      true,
      true,
    ]);
    expect(tracked.map(({ response }) => response.bodyUsed)).toEqual([
      true,
      true,
      true,
    ]);
  });
});
