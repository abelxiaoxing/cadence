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
