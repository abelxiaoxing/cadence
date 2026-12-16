import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  type ChatTurn,
  decodeWorkbenchRead,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import { PrivateFiles } from "../src/service/private-files.ts";
import { TranscriptWriter } from "../src/service/workflows/transcript.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { createWorkflowStack } from "./helpers/workflow-stack.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "activity-"));
  const files = new PrivateFiles(root),
    secrets: string[] = [];
  const { store, queries } = createWorkflowStack({
    root,
    cwd: root,
    o: {
      owner: { lease: { assert() {} }, quarantine: vi.fn() },
      coordination: { files },
      secrets: () => secrets,
    },
  });
  const turn: ChatTurn = {
    id: randomUUID(),
    epoch: randomUUID(),
    status: "running",
    items: [],
    notice: "",
    omitted: { other: false, media: false, thinking: false },
  };
  const id = randomUUID();
  const live = {
    run: {
      id,
      epoch: turn.epoch,
      status: "running",
      steps: [
        {
          kind: "implementation",
          id: "worker",
          status: "running",
          childRunId: turn.id,
        },
      ],
    },
    notes: [],
  } as unknown as Live;
  store.active.set(id, live);
  queries.view = () => ({
    kind: "workflow",
    commandId: null,
    response: { type: "run", run: live.run },
  });
  const read = (page?: number) => {
    const result = decodeWorkbenchResult(
      queries.transcript(id, "worker", page),
    );
    if (result.kind !== "workflow-transcript") throw Error();
    return result.turn!;
  };
  const writer = new TranscriptWriter(store, live, turn);
  return {
    files,
    turn,
    live,
    writer,
    read,
    secrets,
    queries,
    owner: store.o.owner,
    path: store.path(id, `transcripts/${turn.id}`),
  };
}

it("serves active snapshots without aliasing, flushes the tail and prevents late settlement writes", () => {
  vi.useFakeTimers();
  const { files, turn, live, writer, read, path } = setup();
  const disk = () => JSON.parse(files.read(path + ".json")!.bytes.toString());
  try {
    writer.refresh();
    turn.notice = "one";
    writer.refresh();
    turn.notice = "two";
    writer.refresh();
    expect(read().notice).toBe("two");
    read().notice = "mutated";
    expect(turn.notice).toBe("two");
    expect(disk().notice).toBe("");
    vi.advanceTimersByTime(1500);
    expect(disk().notice).toBe("two");
    turn.notice = "checkpoint";
    writer.refresh(true);
    turn.notice = "later";
    writer.refresh();
    expect(disk().notice).toBe("checkpoint");
    turn.status = "completed";
    writer.close();
    turn.status = "running";
    writer.refresh(true);
    vi.runAllTimers();
    expect(live.transcripts?.size).toBe(0);
    expect(disk().status).toBe("completed");
    expect(disk().notice).toBe("later");
  } finally {
    writer.close();
    vi.useRealTimers();
  }
});

it("degrades on preview write failure but still fences a stale owner or replaced file", () => {
  const a = setup();
  vi.spyOn(a.files, "create").mockImplementationOnce(() => {
    throw Error("disk full");
  });
  a.writer.refresh();
  expect(a.read().notice).toContain("interrupted");
  expect(a.owner.quarantine).not.toHaveBeenCalled();
  a.writer.close();
  const b = setup();
  vi.spyOn(b.owner.lease, "assert").mockImplementationOnce(() => {
    throw Error("lease lost");
  });
  b.writer.close();
  expect(b.owner.quarantine).toHaveBeenCalled();
  const c = setup();
  c.writer.refresh();
  const path = c.path + ".json";
  c.files.replace(path, c.files.read(path)!, "{}");
  c.writer.close();
  expect(c.owner.quarantine).toHaveBeenCalled();
  expect(c.files.read(path)?.bytes.toString()).toBe("{}");
});

it("retains the newest eight immutable pages, verifies identity, and re-redacts every read", () => {
  const { writer, turn, files, read, path, secrets, queries, live } = setup();
  for (let page = 1; page <= 10; page++) {
    turn.transcript = { pages: page, omitted: Math.max(0, page - 8) };
    writer.archive({
      ...turn,
      transcript: { ...turn.transcript, page },
      notice: `page ${page} secret-value`,
    });
    writer.refresh(true);
  }
  writer.close();
  expect(readdirSync(join(path, "pages"))).toHaveLength(8);
  expect(() => read(2)).toThrow();
  expect(() => read(11)).toThrow();
  expect(() => read(0)).toThrow();
  expect(read(3).notice).toBe("page 3 secret-value");
  secrets.push("secret-value");
  expect(read(3).notice).toBe("page 3 [redacted]");
  expect(() => queries.transcript(live.run.id, "another", 3)).toThrow();
  const req = {
    kind: "workflow-transcript",
    id: live.run.id,
    stepId: "worker",
    page: 3,
  };
  expect(decodeWorkbenchRead(req)).toEqual(req);
  expect(() => decodeWorkbenchRead({ ...req, page: -1 })).toThrow();
  live.run.status = "unknown";
  expect(read(3).status).toBe("unknown");
  const file = join(path, "pages/3.json");
  files.replace(
    file,
    files.read(file)!,
    JSON.stringify({ ...read(3), id: randomUUID() }),
  );
  expect(() => read(3)).toThrow();
});
