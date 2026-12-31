import { afterEach, expect, it, vi } from "vitest";
import agentPanelDemo, { wait } from "../scripts/agent-panel-demo.ts";

afterEach(() => vi.useRealTimers());

it("rejects an already-aborted signal immediately instead of waiting out the delay", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const reason = new Error("session shutdown");
  controller.abort(reason);
  const resolved = vi.fn();
  const rejected = vi.fn();
  void wait(10_000, controller.signal).then(resolved, rejected);
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(resolved).not.toHaveBeenCalled();
  expect(rejected).toHaveBeenCalledExactlyOnceWith(reason);
});

it("rejects with the abort reason when the signal aborts during the wait", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const reason = new Error("stop");
  const pending = wait(10_000, controller.signal);
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
});

it("resolves after the full delay when the signal stays live", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let settled = false;
  const pending = wait(250, controller.signal).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(249);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(settled).toBe(true);
});

it("does not start the review agent when shutdown aborts the follow-up wait", async () => {
  vi.useFakeTimers();
  const emitted: { channel: string; data: unknown }[] = [];
  const shutdown: (() => void)[] = [];
  let command: {
    handler: (
      args: string,
      ctx: { ui: { notify: () => void } },
    ) => Promise<void>;
  };
  agentPanelDemo({
    events: {
      emit: (channel: string, data: unknown) => emitted.push({ channel, data }),
    },
    on: (event: string, handler: () => void) => {
      if (event === "session_shutdown") shutdown.push(handler);
    },
    registerCommand: (_name: string, value: typeof command) => {
      command = value;
    },
  } as unknown as Parameters<typeof agentPanelDemo>[0]);
  await command!.handler("2", { ui: { notify: vi.fn() } });
  await vi.advanceTimersByTimeAsync(1000);
  for (const handler of shutdown) handler();
  const atShutdown = emitted.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(
    emitted
      .slice(atShutdown)
      .filter(
        (entry) =>
          entry.channel === "subagent:start" &&
          typeof entry.data === "object" &&
          entry.data !== null &&
          "kind" in entry.data &&
          entry.data.kind === "Review",
      ),
  ).toEqual([]);
});
