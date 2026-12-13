import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  type ChatStep,
  STEP_READ,
  type WorkbenchRead,
  type WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import {
  ConversationReader,
  LIVE_MS,
  reconcileSteps,
} from "../../web/src/client/conversation-reader";
import { useConversation } from "../../web/src/client/use-conversation";
import { useChatScroll } from "../../web/src/components/workspace/chat/use-chat-scroll";
import {
  independentFixtureIds,
  timelineResults,
} from "../helpers/runtime-timeline.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ids = independentFixtureIds();
const sample = timelineResults(ids, {
  action: "text",
  phase: "text",
  activity: "text",
  workflow: "running",
});
const [question, preview] = sample.turn.steps;

function serializations(steps: readonly ChatStep[]) {
  const watched = new Set<unknown>(steps);
  const spy = vi.spyOn(JSON, "stringify");
  return () => {
    const count = spy.mock.calls.filter(([value]) => watched.has(value)).length;
    spy.mockRestore();
    return count;
  };
}

it("reconciling identical step objects skips serialization without weakening identity checks", () => {
  const copy = { ...preview };
  const count = serializations([question]);
  const result = reconcileSteps([question, preview], [question, copy]);
  const calls = count();
  expect(result[0]).toBe(question);
  expect(result[1]).toBe(preview);
  const rewritten = { ...preview, text: "x".repeat(preview.text.length) };
  const other = { ...preview, renderId: "capture:other:0" };
  const durable = { ...preview, id: "pi:0" };
  for (const next of [rewritten, other, durable])
    expect(reconcileSteps([preview], [next])[0]).toBe(next);
  expect(() => reconcileSteps([preview], [preview, copy])).toThrow("stale");
  expect(() => reconcileSteps([question], [question, question])).toThrow(
    "stale",
  );
  expect(calls, "serialized identical step references").toBe(0);
});

interface Turn {
  id: string;
  steps: ChatStep[];
  running: boolean;
}

function turn(id: string, body: string, running = false): Turn {
  return {
    id,
    running,
    steps: [
      { ...question, id, renderId: `command:${id}:user` },
      {
        ...preview,
        id: `${id}:0`,
        renderId: `capture:${id}:0`,
        text: body,
        state: running ? "streaming" : "completed",
      },
    ],
  };
}

// Like the paged reader fixture, serve the requested range only. Even a
// repeated network read yields fresh objects, never local step references.
function owner(turns: Turn[]) {
  const reads: WorkbenchRead[] = [];
  const head = { title: "Original", leaf: "main" };
  const reply = (request: WorkbenchRead): WorkbenchResult => {
    reads.push(request);
    if (request.kind === "conversation") {
      const leaf = request.leaf ?? head.leaf;
      return {
        ...sample.head,
        summary: {
          id: ids.conversation,
          title: head.title,
          updatedAt: 1,
          origin: "webui",
          status: turns.at(-1)?.running ? "running" : "completed",
          leaf,
        },
        leaf,
        turns: turns.length,
        branches: 2,
        continues: request.known === null || request.known === leaf,
      };
    }
    if (request.kind !== "conversation-turn") throw Error(request.kind);
    const { ordinal, leaf } = request;
    const { steps, id, running } = turns[ordinal];
    const end = request.before ?? steps.length;
    const start = Math.max(0, end - STEP_READ);
    return {
      kind: "conversation-turn",
      conversationId: ids.conversation,
      ordinal,
      leaf,
      turn: {
        id,
        entry: running ? null : `${id}-end`,
        at: ordinal,
        status: running ? "running" : "completed",
        notice: "",
        omitted: { thinking: false, media: false, other: false },
        steps: steps.length,
        stable: steps.length - Number(running),
      },
      start,
      steps: steps.slice(start, end).map((step) => ({ ...step })),
    };
  };
  const client = {
    workbenchRead: async (request: WorkbenchRead) => ({
      kind: "ok" as const,
      value: reply(request),
    }),
  };
  return { client, head, reads };
}

it("conversation metadata reaches subscribers without replacing unchanged ordered turns", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  const tail = turn("second", "live", true);
  const turns = [turn("first", "history"), tail];
  const f = owner(turns);
  let view!: ReturnType<typeof useConversation>;
  let rows!: ReturnType<typeof useChatScroll>["rows"];
  const displayed = () => rows.map((row) => row.id);
  function Probe() {
    view = useConversation(f.client, ids.conversation, true, {
      epoch: ids.epoch,
      attachmentVersion: 1,
    });
    rows = useChatScroll({
      freshNew: false,
      focusRequest: 0,
      hidden: false,
      centerEntry: false,
      received: "",
      summary: view.summary,
      conversation: view,
      approving: "",
      error: "",
      pending: "",
      echo: "",
    }).rows;
    return null;
  }
  const sync = (run = view.refresh) =>
    act(async () => {
      run();
      await vi.advanceTimersByTimeAsync(0);
    });
  try {
    await act(async () => root.render(<Probe />));
    expect(displayed()).toEqual(["first", "second"]);
    const initial = view;
    const projection = rows;
    f.head.title = "Renamed by another reader";
    await sync();
    expect(view.summary?.title).toBe(f.head.title);
    expect(initial.summary?.title).toBe("Original");
    const metadata = view;
    const projected = rows;
    expect(metadata.turns[0]).toBe(initial.turns[0]);
    expect(metadata.turns[1]).toBe(initial.turns[1]);
    tail.steps[1].text = "edit";
    await sync();
    expect(view.turns).not.toBe(metadata.turns);
    expect(view.turns[1].steps[1].text).toBe("edit");
    expect(initial.turns[1].steps[1].text).toBe("live");
    const edited = view.turns;
    tail.steps[1].text += " more";
    await sync();
    expect(view.turns[1].steps[1].text).toBe("edit more");
    expect(edited[1].steps[1].text).toBe("edit");
    tail.running = false;
    tail.steps[1].state = "completed";
    tail.steps[1].text = "final";
    await sync();
    expect(view.summary?.status).toBe("completed");
    expect(view.turns[1].steps[1].text).toBe("final");
    turns.push(turn("third", "new"));
    await sync();
    expect(displayed()).toEqual(["first", "second", "third"]);
    const main = view.turns;
    turns.splice(1, 2, turn("sibling", "other branch"));
    await sync(() => view.choose("alternate", 0));
    expect(view).toMatchObject({ leaf: "alternate", pinned: true, error: "" });
    expect(displayed()).toEqual(["first", "sibling"]);
    expect(view.turns[1].steps[1].text).toBe("other branch");
    expect(main.map((t) => t.header.id)).toEqual(["first", "second", "third"]);
    expect(
      {
        turns: metadata.turns === initial.turns,
        rows: projected === projection,
      },
      "metadata replaced unchanged ordered turns",
    ).toEqual({ turns: true, rows: true });
  } finally {
    await act(async () => root.unmount());
  }
});

it("paged streaming reads append and settle without serializing the retained prefix", async () => {
  vi.useFakeTimers();
  const live = turn("command", "live", true);
  const prefix = Array.from({ length: STEP_READ * 2 }, (_, i) => ({
    ...preview,
    id: `record:${i}`,
    renderId: `capture:earlier:${i}`,
    text: `record ${i}`,
    state: "completed" as const,
  }));
  live.steps.splice(1, 0, ...prefix);
  const f = owner([live]);
  const reader = new ConversationReader(f.client, ids.conversation, vi.fn());
  const current = () => reader.view().turns[0];
  const latest = () => current().steps.at(-1);
  try {
    reader.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(current().steps).toHaveLength(live.steps.length);
    const ranges = f.reads.filter((r) => r.kind === "conversation-turn");
    expect(ranges.length).toBeGreaterThan(1);
    const initial = current();
    const tail = live.steps[live.steps.length - 1];
    tail.state = "completed";
    live.steps.push({
      ...preview,
      id: "preview:next",
      renderId: "capture:next",
      text: "more",
    });
    const kept = initial.steps.slice(0, live.steps.length - STEP_READ);
    expect(kept.length).toBeGreaterThan(0);
    f.reads.length = 0;
    const count = serializations(kept);
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    const calls = count();
    expect(f.reads).toMatchObject([
      { kind: "conversation" },
      { kind: "conversation-turn", before: null },
    ]);
    expect(kept.every((step, i) => step === current().steps[i])).toBe(true);
    expect(current().steps.length).toBe(initial.steps.length + 1);
    expect(latest()?.text).toBe("more");
    const streaming = current();
    live.steps[live.steps.length - 1].text = "edit";
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(latest()?.text).toBe("edit");
    expect(streaming.steps.at(-1)?.text).toBe("more");
    live.running = false;
    live.id = "pi-user";
    live.steps = live.steps.map((step, i) => ({
      ...step,
      id: i === 0 ? live.id : `pi:${i}`,
      state: "completed",
      text: i === live.steps.length - 1 ? "last durable text" : step.text,
    }));
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    expect(reader.view()).toMatchObject({
      summary: { status: "completed" },
      error: "",
    });
    expect(current().header.id).toBe("pi-user");
    expect(current().renderId).toBe(initial.renderId);
    expect(current().renderId).toBe("command:command:user");
    expect(latest()).toMatchObject({
      id: `pi:${live.steps.length - 1}`,
      renderId: "capture:next",
      text: "last durable text",
      state: "completed",
    });
    expect(calls, "stream read serialized retained stable steps").toBe(0);
  } finally {
    reader.close();
  }
});
