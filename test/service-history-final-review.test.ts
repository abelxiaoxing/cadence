import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { appendRecoveryBridge } from "../src/history/recovery.ts";
import { RetainedHistory } from "../src/history/retained.ts";
import { canonicalJson, type ExportFrame } from "../src/service-contract.ts";
import {
  admitFixtureRun,
  historyFixture,
  prepareFixtureChild,
} from "./helpers/history-fixture.ts";
import {
  readProjection,
  recordOwner,
  storedTree,
} from "./helpers/history-read-fixture.ts";

it("final review: recovery cannot race an original pending RetainedHistory flush", async () => {
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>((yes) => {
    release = yes;
  });
  const entered = new Promise<void>((yes) => {
    reached = yes;
  });
  const f = historyFixture();
  const retained = new RetainedHistory(f.lease, {
    observeWrite: async (at) => {
      if (at === "journal") {
        reached();
        await gate;
      }
    },
  });
  const original = retained.flush();
  await entered;
  try {
    const before = storedTree(f.dir);
    expect(retained.pendingWrites).toBe(1);
    await expect(appendRecoveryBridge(f.lease, f.files)).rejects.toThrow();
    expect(storedTree(f.dir)).toEqual(before);
  } finally {
    release();
    await original;
    await retained.settled();
  }
});

it.each(["ndjson", "markdown"] as const)(
  "final review: an unfinished zero-byte field cannot yield a complete %s export",
  async (format) => {
    const f = historyFixture(),
      detailId = randomUUID();
    await recordOwner(f, {
      link: {
        epoch: f.link.epoch,
        taskId: f.link.taskId,
        runId: null,
        operationId: randomUUID(),
      },
      observedMs: 0,
      events: [
        {
          kind: "content-begin",
          detailId,
          owner: {
            taskId: f.link.taskId,
            runId: null,
            childRunId: null,
            entity: { kind: "task", id: f.link.taskId, version: 1 },
          },
          field: "plan",
          encoding: "utf8",
        },
      ],
    });
    const before = storedTree(f.dir),
      frames = [];
    expect(
      (
        await readProjection(f).search({
          storeId: f.files.format.storeId,
          scope: { kind: "task", id: f.link.taskId },
          snapshotSeq: f.writer.committedSeq,
          query: "missing",
          recordId: null,
          recordVersion: null,
          field: null,
          offset: 0,
        })
      ).coverage.observed,
    ).toBe("incomplete");
    for await (const frame of readProjection(f).export(
      {
        storeId: f.files.format.storeId,
        scope: { kind: "task", id: f.link.taskId },
        snapshotSeq: f.writer.committedSeq,
        format,
      },
      new AbortController().signal,
    ))
      frames.push(frame);
    expect(frames.at(-1)?.event).toMatchObject({
      kind: "trailer",
      complete: false,
      coverage: { observed: "incomplete", omissions: ["gap"] },
    });
    expect(storedTree(f.dir)).toEqual(before);
  },
);

it("final review: max-hit continuation preserves the selected field's source/redaction coverage", async () => {
  const f = historyFixture(),
    detailId = randomUUID();
  await recordOwner(f, {
    link: {
      epoch: f.link.epoch,
      taskId: f.link.taskId,
      runId: null,
      operationId: randomUUID(),
    },
    observedMs: 0,
    events: [
      {
        kind: "content-begin",
        detailId,
        owner: {
          taskId: f.link.taskId,
          runId: null,
          childRunId: null,
          entity: { kind: "task", id: f.link.taskId, version: 1 },
        },
        field: "plan",
        encoding: "utf8",
      },
      { kind: "content-chunk", detailId, text: "a".repeat(200) },
      {
        kind: "content-end",
        detailId,
        coverage: {
          observed: "complete",
          source: "limited",
          redacted: true,
          omissions: ["source-limit"],
        },
      },
    ],
  });
  const page = await readProjection(f).search({
    storeId: f.files.format.storeId,
    scope: { kind: "task", id: f.link.taskId },
    snapshotSeq: f.writer.committedSeq,
    query: "a",
    recordId: null,
    recordVersion: null,
    field: null,
    offset: 0,
  });
  expect(page.hits).toHaveLength(50);
  expect(page.next).not.toBeNull();
  expect(page.coverage).toEqual({
    observed: "complete",
    source: "limited",
    redacted: true,
    omissions: ["source-limit"],
  });
});

it("final review: metadata-only omissions survive search/export before a later capture-status exists", async () => {
  const f = historyFixture();
  await f.writer.commit(f.intent);
  await admitFixtureRun(f);
  await prepareFixtureChild(f);
  await f.writer.processes.launchIntent(f.link, f.intent.operationId);
  const source = { first: 1, last: 2, firstObservedMs: 0, lastObservedMs: 0 };
  const input = {
    link: f.link,
    source,
    events: [
      {
        source,
        event: { kind: "ready" as const, requestProtocol: 2 as const },
      },
      {
        source,
        event: {
          kind: "omitted-block" as const,
          block: {
            owner: {
              kind: "context" as const,
              component: "request-prompt" as const,
            },
            sourceType: "image" as const,
            mimeType: "image/png",
            reason: "binary" as const,
          },
        },
      },
    ],
  };
  const reserved = f.writer.capture(f.link).reserve({
    sourceFrames: 2,
    retainedBytes: 0,
    outputBytes: Buffer.byteLength(canonicalJson(input)),
    outputChunks: 2,
    lane: "data",
  });
  if (reserved.status !== "reserved") throw Error("fixture reserve");
  expect((await reserved.reservation.commit(input)).status).toBe("committed");
  const p = readProjection(f),
    scope = { kind: "child" as const, id: f.link.childRunId };
  let page = await p.search({
    storeId: f.files.format.storeId,
    scope,
    snapshotSeq: f.writer.committedSeq,
    query: "missing",
    recordId: null,
    recordVersion: null,
    field: null,
    offset: 0,
  });
  while (page.next) page = await p.search(page.next);
  expect(page.coverage).toMatchObject({
    source: "limited",
    omissions: ["binary"],
  });
  let trailer: Extract<ExportFrame["event"], { kind: "trailer" }> | undefined;
  for await (const frame of p.export(
    {
      storeId: f.files.format.storeId,
      scope,
      snapshotSeq: f.writer.committedSeq,
      format: "ndjson",
    },
    new AbortController().signal,
  ))
    if (frame.event.kind === "trailer") trailer = frame.event;
  expect(trailer).toMatchObject({
    complete: true,
    coverage: { source: "limited", omissions: ["binary"] },
  });
});
