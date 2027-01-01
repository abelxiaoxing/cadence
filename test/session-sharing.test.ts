import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  CONTINUED_ELSEWHERE,
  registerSessionSharing,
} from "../src/session-sharing.ts";

it("a terminal is told once when the browser continued its open session, never for its own entries", () => {
  const file = join(mkdtempSync(join(tmpdir(), "sharing-")), "s.jsonl");
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  writeFileSync(
    file,
    line({ type: "session", version: 3, id: "s", cwd: "/p" }) +
      line({ type: "message", id: "a1", parentId: null }),
  );
  const own = new Set(["a1"]);
  const notices: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const ctx = {
    hasUI: true,
    sessionManager: {
      getSessionFile: () => file,
      getEntry: (id: string) => (own.has(id) ? { id } : undefined),
    },
    ui: { notify: (text: string) => notices.push(text) },
  };
  registerSessionSharing({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(name, handler),
  } as never);
  const fire = (name: string) => handlers.get(name)?.({}, ctx);
  fire("session_start");
  expect(notices).toEqual([]);
  // The terminal's own appended entry is known to its session manager.
  own.add("a2");
  appendFileSync(file, line({ type: "message", id: "a2", parentId: "a1" }));
  fire("agent_settled");
  expect(notices).toEqual([]);
  // The browser appended two entries; a torn third waits for its newline.
  appendFileSync(
    file,
    line({ type: "message", id: "b1", parentId: "a2" }) +
      line({ type: "message", id: "b2", parentId: "b1" }) +
      '{"type":"message","id":"b3"',
  );
  fire("before_agent_start");
  fire("before_agent_start");
  expect(notices).toEqual([CONTINUED_ELSEWHERE]);
  appendFileSync(file, `,"parentId":"b2"}\n`);
  fire("agent_settled");
  expect(notices).toHaveLength(2);
  // A name recorded from the browser continues nothing: no notice.
  appendFileSync(
    file,
    line({ type: "session_info", id: "n1", parentId: "b3", name: "Renamed" }),
  );
  fire("agent_settled");
  expect(notices).toHaveLength(2);
  // A context without a session file (or an older Pi) is simply not observed.
  handlers.get("session_start")?.({}, { hasUI: true, sessionManager: {} });
  fire("session_shutdown");
});

it("a stale watcher error after switching sessions does not close the replacement watcher", () => {
  const dir = mkdtempSync(join(tmpdir(), "sharing-stale-"));
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const firstFile = join(dir, "s1.jsonl");
  const secondFile = join(dir, "s2.jsonl");
  writeFileSync(
    firstFile,
    line({ type: "session", version: 3, id: "s1", cwd: "/p" }) +
      line({ type: "message", id: "a1", parentId: null }),
  );
  writeFileSync(
    secondFile,
    line({ type: "session", version: 3, id: "s2", cwd: "/p" }) +
      line({ type: "message", id: "a2", parentId: null }),
  );

  type FakeWatcher = EventEmitter & {
    path: string;
    closeCount: number;
    trigger: () => void;
    close: () => void;
  };
  const watchers: FakeWatcher[] = [];
  const watchFile = (
    path: string,
    _options: { persistent: false },
    listener: () => void,
  ) => {
    const emitter = new EventEmitter() as FakeWatcher;
    emitter.path = path;
    emitter.closeCount = 0;
    emitter.trigger = listener;
    emitter.close = () => {
      emitter.closeCount++;
    };
    watchers.push(emitter);
    return emitter;
  };

  let activeFile = firstFile;
  const own = new Set(["a1", "a2"]);
  const notices: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const ctx = {
    hasUI: true,
    sessionManager: {
      getSessionFile: () => activeFile,
      getEntry: (id: string) => (own.has(id) ? { id } : undefined),
    },
    ui: { notify: (text: string) => notices.push(text) },
  };

  registerSessionSharing(
    {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, handler),
    } as never,
    watchFile,
  );
  const fire = (name: string) => handlers.get(name)?.({}, ctx);

  fire("session_start");
  expect(watchers).toHaveLength(1);
  const [firstWatcher] = watchers;
  expect(firstWatcher.path).toBe(firstFile);

  // Switch to the second session file; the first watcher is closed and replaced.
  activeFile = secondFile;
  fire("session_start");
  expect(watchers).toHaveLength(2);
  const secondWatcher = watchers[1];
  expect(secondWatcher.path).toBe(secondFile);
  expect(firstWatcher.closeCount).toBe(1);
  expect(secondWatcher.closeCount).toBe(0);

  // An asynchronous error on the stale first watcher must not close the replacement.
  firstWatcher.emit("error", new Error("stale watcher error"));
  expect(secondWatcher.closeCount).toBe(0);

  // A foreign entry appended to the second session is ignored by stale callbacks
  // and still detected by the replacement watcher.
  appendFileSync(
    secondFile,
    line({ type: "message", id: "b1", parentId: "a2" }),
  );
  firstWatcher.trigger();
  expect(notices).toEqual([]);

  secondWatcher.trigger();
  expect(notices).toEqual([CONTINUED_ELSEWHERE]);

  // An error on the active watcher closes it and disables further callbacks from it.
  secondWatcher.emit("error", new Error("active watcher error"));
  expect(secondWatcher.closeCount).toBe(1);
  appendFileSync(
    secondFile,
    line({ type: "message", id: "b2", parentId: "b1" }),
  );
  secondWatcher.trigger();
  expect(notices).toEqual([CONTINUED_ELSEWHERE]);

  fire("session_shutdown");
  expect(secondWatcher.closeCount).toBe(1);
});
