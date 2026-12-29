import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerActivity } from "../src/activity.ts";
import {
  ACTIVITY_RENEW_MS,
  type NativeActivity,
} from "../src/service/activity-files.ts";
import { ContractError } from "../src/service/contracts/core.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("CADENCE_SUBAGENT_CHILD", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
function fixture(mode = "tui") {
  const handlers = new Map<string, any>();
  const pi = {
    on: (event: string, handler: any) => handlers.set(event, handler),
  };
  const reports: NativeActivity[] = [];
  const store = {
    scope: "f".repeat(64),
    publish: vi.fn((record: NativeActivity, _previous?: unknown) => {
      reports.push(structuredClone(record));
      return {
        identity: `saved-${reports.length}`,
        bytes: Buffer.alloc(0),
        stamp: "test",
      };
    }),
    withdraw: vi.fn(),
    retireDead: vi.fn(),
  };
  const create = vi.fn(() => store);
  const sessionId = randomUUID();
  const ctx = {
    mode,
    hasUI: mode === "tui",
    cwd: "/project",
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => "/pi/sessions/project",
      getLeafId: () => "abcdef12",
    },
  };
  const canonical = vi.fn(
    (cwd: string, _signal: AbortSignal): string | Promise<string> => cwd,
  );
  // The fake emitter only implements the registration surface used by Pi hooks.
  const api = pi as unknown as Parameters<typeof registerActivity>[0];
  const handle = registerActivity(api, {
    store: create,
    canonical,
  });
  const emit = (event: string, context = ctx) =>
    handlers.get(event)?.({}, context);
  return { emit, store, reports, create, ctx, handlers, canonical, handle };
}
it("idle startup, mode entry and tree navigation create no files or renewal timers; panel-off does not disable real reports", () => {
  vi.stubEnv("CADENCE_AGENT_PANEL", "off");
  const f = fixture();
  for (const e of ["session_start", "session_tree", "before_agent_start"])
    f.emit(e);
  vi.advanceTimersByTime(60000);
  expect(f.create).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  expect(f.reports).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(1);
});
it("reports first real work before any JSONL exists, with no content or file path, until fully settled", () => {
  const f = fixture();
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  expect(f.reports[0]).toMatchObject({
    cwd: "/project",
    sessionId: f.ctx.sessionManager.getSessionId(),
    leaf: "abcdef12",
  });
  expect(f.reports[0].instance).not.toBe(f.reports[0].activity);
  expect(f.reports[0]).not.toHaveProperty("prompt");
  expect(f.reports[0]).not.toHaveProperty("sessionFile");
  f.emit("agent_settled");
  expect(f.store.withdraw).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS * 3);
  expect(f.reports).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
it("agent_end, retry, compaction and queued continuation retain one activity until agent_settled", () => {
  const f = fixture();
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  for (const event of [
    "agent_end",
    "session_compact",
    "agent_start",
    "agent_end",
    "agent_start",
  ])
    f.emit(event);
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS);
  expect(new Set(f.reports.map((r) => r.activity)).size).toBe(1);
  expect(f.store.withdraw).not.toHaveBeenCalled();
  f.emit("agent_settled");
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["new", "resume", "fork", "reload", "quit"])(
  "%s departure fences pending publication and old callbacks",
  (reason) => {
    const f = fixture();
    f.emit("agent_start");
    f.handlers.get("session_shutdown")({ reason }, f.ctx);
    f.emit("agent_start");
    vi.advanceTimersByTime(60000);
    expect(f.reports).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("same session in two terminal instances and same cwd in a fork never overwrite each other", () => {
  const a = fixture(),
    b = fixture();
  b.ctx.sessionManager.getSessionId = a.ctx.sessionManager.getSessionId;
  a.emit("agent_start");
  b.emit("agent_start");
  vi.advanceTimersByTime(0);
  expect(a.reports[0].instance).not.toBe(b.reports[0].instance);
  const c = fixture();
  c.emit("agent_start");
  vi.advanceTimersByTime(0);
  a.emit("agent_settled", c.ctx);
  expect(a.store.withdraw).not.toHaveBeenCalled();
  a.emit("agent_settled");
  expect(b.store.withdraw).not.toHaveBeenCalled();
});
it.each(["rpc", "print", "json"])(
  "%s is not an interactive terminal publisher",
  (mode) => {
    const f = fixture(mode);
    f.emit("agent_start");
    vi.advanceTimersByTime(0);
    expect(f.create).not.toHaveBeenCalled();
  },
);
it("Cadence SDK/subagent children do not register publishers", () => {
  vi.stubEnv("CADENCE_SUBAGENT_CHILD", "1");
  expect(fixture().handlers.size).toBe(0);
});
it("publication/withdraw failures never escape or schedule an idle retry", () => {
  const f = fixture();
  f.store.publish.mockImplementationOnce(() => {
    throw new Error("disk full");
  });
  expect(() => {
    f.emit("agent_start");
    vi.advanceTimersByTime(0);
    expect(vi.getTimerCount()).toBe(1);
    f.emit("agent_settled");
  }).not.toThrow();
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS * 2);
  expect(f.store.publish).toHaveBeenCalledTimes(1);
  expect(f.store.withdraw).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  f.store.withdraw.mockImplementationOnce(() => {
    throw new Error("unsafe replacement");
  });
  expect(() => f.emit("agent_settled")).not.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});
it("retries incomplete initialization only on the active renewal clock", async () => {
  const f = fixture();
  const startedAt = Date.now();
  f.create.mockImplementationOnce(() => {
    throw new Error("state unavailable");
  });
  f.canonical.mockImplementationOnce(async () => {
    throw new Error("workspace busy");
  });
  f.store.retireDead.mockImplementationOnce(() => {
    throw new Error("scan unavailable");
  });
  f.emit("agent_start");
  await vi.advanceTimersByTimeAsync(0);
  for (const title of ["one", "two", "latest"]) {
    f.emit("agent_start");
    f.handle.notifyTitle(f.ctx.sessionManager.getSessionId(), title);
    await vi.advanceTimersByTimeAsync(ACTIVITY_RENEW_MS - 1);
    expect(f.store.publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(f.reports).toEqual([
    expect.objectContaining({
      startedAt,
      renewedAt: startedAt + ACTIVITY_RENEW_MS * 3,
      title: "latest",
      cwd: f.ctx.cwd,
    }),
  ]);
  f.emit("session_shutdown");
  expect(vi.getTimerCount()).toBe(0);
});
it("failed first writes and renewals preserve the turn and last acknowledged snapshot", () => {
  const f = fixture();
  const failed: NativeActivity[] = [];
  const fail = (record: NativeActivity) => {
    failed.push(structuredClone(record));
    throw new Error("transient write failure");
  };
  f.store.publish.mockImplementationOnce(fail);
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  f.emit("agent_start");
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS);
  expect(f.reports[0]).toEqual({ ...failed[0], renewedAt: Date.now() });
  expect(f.store.publish.mock.calls[1][1]).toBeUndefined();
  const saved = f.store.publish.mock.results[1].value;
  f.store.publish.mockImplementationOnce(fail);
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS);
  f.ctx.sessionManager.getLeafId = () => "changed";
  const id = f.ctx.sessionManager.getSessionId();
  f.handle.notifyTitle(id, "first");
  f.handle.notifyTitle(id, "second");
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS - 1);
  expect(f.store.publish).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(1);
  expect(f.store.publish.mock.calls[3][1]).toBe(saved);
  expect(f.reports[1]).toEqual({
    ...f.reports[0],
    leaf: "changed",
    title: "second",
    renewedAt: Date.now(),
  });
  f.handle.notifyTitle(id, "healthy");
  vi.advanceTimersByTime(0);
  expect(f.reports[2].title).toBe("healthy");
  f.emit("agent_settled");
  expect(f.store.withdraw).toHaveBeenCalledWith(
    f.reports[0].instance,
    f.store.publish.mock.results[4].value,
  );
  expect(vi.getTimerCount()).toBe(0);
});
it("a lost snapshot fences the uncertain report and gives the next turn a fresh path", () => {
  const f = fixture();
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  f.store.publish.mockImplementationOnce(() => {
    throw new ContractError("conflict");
  });
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS);
  f.emit("agent_start");
  f.handle.notifyTitle(f.ctx.sessionManager.getSessionId(), "late");
  vi.advanceTimersByTime(ACTIVITY_RENEW_MS * 3);
  expect(f.store.publish).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  f.emit("agent_settled");
  expect(f.store.withdraw).not.toHaveBeenCalled();
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  expect(f.reports[1].instance).not.toBe(f.reports[0].instance);
  expect(f.reports[1].activity).not.toBe(f.reports[0].activity);
  f.emit("agent_settled");
  expect(f.store.withdraw).toHaveBeenCalledTimes(1);
});
it("a late failed resolution cannot reschedule over its replacement", async () => {
  const f = fixture();
  f.canonical.mockImplementationOnce(async (_cwd, signal) => {
    await once(signal, "abort");
    throw new Error("aborted");
  });
  f.emit("agent_start");
  await vi.advanceTimersByTimeAsync(0);
  f.handle.notifyTitle(f.ctx.sessionManager.getSessionId(), "old");
  await vi.advanceTimersByTimeAsync(ACTIVITY_RENEW_MS * 2);
  expect(f.canonical).toHaveBeenCalledTimes(1);
  const next = fixture().ctx;
  f.emit("agent_start", next);
  expect(f.canonical.mock.calls[0][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(ACTIVITY_RENEW_MS);
  expect(f.reports.map((r) => r.sessionId)).toEqual([
    next.sessionManager.getSessionId(),
    next.sessionManager.getSessionId(),
  ]);
  f.emit("session_shutdown", next);
  expect(vi.getTimerCount()).toBe(0);
});
it("late async cwd resolution cannot publish after settlement or move into a resumed context", async () => {
  const handlers = new Map<string, any>();
  let resolve!: (cwd: string) => void;
  const publish = vi.fn();
  registerActivity(
    {
      on: (event: string, handler: any) => handlers.set(event, handler),
    } as any,
    {
      store: () => ({
        scope: "f".repeat(64),
        publish,
        withdraw: vi.fn(),
        retireDead: vi.fn(),
      }),
      canonical: () =>
        new Promise((r) => {
          resolve = r;
        }),
    },
  );
  const f = fixture();
  handlers.get("agent_start")({}, f.ctx);
  await vi.advanceTimersByTimeAsync(0);
  handlers.get("agent_settled")({}, f.ctx);
  resolve("/project");
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("R5: an invalidated settled context cannot fail Pi or renew an idle report", () => {
  const f = fixture();
  f.emit("agent_start");
  vi.advanceTimersByTime(0);
  f.ctx.sessionManager.getSessionId = () => {
    throw new Error("old runtime");
  };
  expect(() => f.emit("agent_settled")).not.toThrow();
  vi.advanceTimersByTime(60000);
  expect(f.reports).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
