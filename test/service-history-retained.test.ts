/** Retained history reader, quarantine inspection, receipt lookup and owner-epoch anchor tests. */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HistoryReader } from "../src/history/reader.ts";
import {
  inspectHistoryQuarantine,
  lookupCommandReceipt,
  RetainedHistory,
} from "../src/history/retained.ts";
import { COMPLETE } from "../src/history/types.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import {
  canonicalJson,
  LIMITS,
  type OwnerRecordingInput,
  type ReadCursor,
} from "../src/service-contract.ts";
import { historyFixture } from "./helpers/history-fixture.ts";

function diskBytes(path: string): [string, string][] {
  return readdirSync(path, { withFileTypes: true }).flatMap(
    (e): [string, string][] =>
      e.isDirectory()
        ? diskBytes(join(path, e.name))
        : [
            [
              join(path, e.name),
              readFileSync(join(path, e.name)).toString("hex"),
            ],
          ],
  );
}

async function ownerContent(
  f: ReturnType<typeof historyFixture>,
  body: string,
) {
  const detailId = randomUUID();
  const input: OwnerRecordingInput = {
    observedMs: 0,
    link: {
      epoch: f.link.epoch,
      taskId: f.link.taskId,
      runId: null,
      operationId: f.intent.operationId,
    },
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
  };
  const utf8 = Buffer.from(body);
  for (let at = 0; at < utf8.length; ) {
    let end = Math.min(at + 8192, utf8.length);
    while (end < utf8.length && (utf8[end] & 0xc0) === 0x80) end--;
    input.events.push({
      kind: "content-chunk",
      detailId,
      text: utf8.subarray(at, end).toString("utf8"),
    });
    at = end;
  }
  input.events.push({ kind: "content-end", detailId, coverage: COMPLETE });
  const r = f.writer.owner().reserve({
    sourceFrames: 0,
    retainedBytes: 0,
    outputBytes: Buffer.byteLength(canonicalJson(input)),
    outputChunks: input.events.length,
    lane: "data",
  });
  if (r.status !== "reserved") throw new Error("Fixture reservation refused");
  return r.reservation.commit(input);
}

it("passive absent open neither initializes history nor creates coordination", () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-w3-absent-")),
    root = join(dir, "project");
  mkdirSync(root);
  const c = new ServiceCoordination(root, join(dir, "state"));
  expect(HistoryReader.open(c)).toBeUndefined();
  expect(existsSync(join(dir, "state"))).toBe(false);
});

it("owner content survives exact UTF-8 detail paging without mutating stored bytes", async () => {
  const f = historyFixture();
  const body = `prefix-🚀-${"字".repeat(4000)}-suffix`;
  const result = await ownerContent(f, body);
  if (result.status !== "committed") throw new Error("No commit");
  const d = result.batch.ownerDetails[0].content;
  const reader = HistoryReader.open(f.c)!;
  const cursor: ReadCursor = {
    storeId: reader.storeId,
    scope: { kind: "task", id: f.link.taskId },
    snapshotSeq: result.batch.committedSeq,
    query: null,
    recordId: d.recordId,
    recordVersion: 1,
    field: "plan",
    offset: 0,
  };
  const before = diskBytes(f.files.directory);
  expect((await reader.detail(cursor)).text).toBe(body);
  expect(diskBytes(f.files.directory)).toEqual(before);
  expect(await HistoryReader.open(f.c)!.detail(cursor)).toEqual(
    await reader.detail(cursor),
  );
});

it("warm detail locators retain old snapshots after append, but reject changed artifact bytes", async () => {
  const f = historyFixture();
  const result = await ownerContent(f, "retained body");
  if (result.status !== "committed") throw new Error("No commit");
  const d = result.batch.ownerDetails[0].content,
    reader = HistoryReader.open(f.c)!;
  const cursor: ReadCursor = {
    storeId: reader.storeId,
    scope: { kind: "task", id: f.link.taskId },
    snapshotSeq: result.batch.committedSeq,
    query: null,
    recordId: d.recordId,
    recordVersion: d.version,
    field: d.field,
    offset: 0,
  };
  expect((await reader.detail(cursor)).text).toBe("retained body");
  await ownerContent(f, "later body");
  expect((await reader.detail(cursor)).text).toBe("retained body");
  const file = diskBytes(join(f.files.directory, "runs")).find(
    ([p]) => p.includes(d.recordId) && p.endsWith(".part"),
  )![0];
  writeFileSync(file, "modified body");
  await expect(reader.detail(cursor)).rejects.toThrow();
});

it("detail pages never skip a UTF-8 scalar at the byte ceiling", async () => {
  const f = historyFixture(),
    body = `${"x".repeat(LIMITS.detailPageBytes - 1)}😀tail`;
  const result = await ownerContent(f, body);
  if (result.status !== "committed") throw new Error("No commit");
  const d = result.batch.ownerDetails[0].content,
    reader = HistoryReader.open(f.c)!;
  const cursor: ReadCursor = {
    storeId: reader.storeId,
    scope: { kind: "task", id: f.link.taskId },
    snapshotSeq: result.batch.committedSeq,
    query: null,
    recordId: d.recordId,
    recordVersion: d.version,
    field: d.field,
    offset: 0,
  };
  const first = await reader.detail(cursor);
  expect(first.text).toBe("x".repeat(LIMITS.detailPageBytes - 1));
  expect(first.next?.offset).toBe(LIMITS.detailPageBytes - 1);
  expect((await reader.detail(first.next!)).text).toBe("😀tail");
});

it("RetainedHistory idle flush records one owner epoch and receipt lookup stays readonly", async () => {
  const f = historyFixture();
  const retained = new RetainedHistory(f.lease);
  expect(retained.quarantined).toBe(false);
  expect(retained.committedSeq).toBe("0");
  expect(await retained.flush()).toMatchObject({
    status: "committed",
    batch: { committedSeq: "1", details: [], ownerDetails: [] },
  });
  expect(retained.committedSeq).toBe("1");
  // Second flush is a no-op once an epoch marker exists.
  expect(await retained.flush()).toMatchObject({
    status: "committed",
    batch: { committedSeq: "1", details: [], ownerDetails: [] },
  });
  expect(await retained.lookup(randomUUID())).toEqual({
    status: "absent",
    committedSeq: "1",
  });
});

it("inspectHistoryQuarantine fences unmatched auth, launch, open detail and torn tails", async () => {
  const f = historyFixture();
  expect(inspectHistoryQuarantine(f.files).fenced).toBe(false);
  await f.writer.commit(f.intent);
  expect(inspectHistoryQuarantine(f.files).fenced).toBe(true);
  expect(lookupCommandReceipt(f.files, f.intent.commandId)).toMatchObject({
    status: "found",
    record: { receipt: { commandId: f.intent.commandId } },
  });

  // Torn trailing bytes preserve the validated prefix and report quarantined.
  const f2 = historyFixture();
  await new RetainedHistory(f2.lease).flush();
  const seg = f2.files.segmentPath(1);
  const committed = readFileSync(seg);
  writeFileSync(seg, Buffer.concat([committed, Buffer.from('{"torn":')]));
  expect(inspectHistoryQuarantine(f2.files)).toMatchObject({
    fenced: true,
    state: { committedSeq: "1", tail: true },
  });
  expect(lookupCommandReceipt(f2.files, randomUUID())).toEqual({
    status: "inconclusive",
  });
});
