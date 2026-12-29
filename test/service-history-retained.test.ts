/** Retained history reader, quarantine inspection, receipt lookup and owner-epoch anchor tests. */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HistoryReadBudget } from "../src/history/files.ts";
import { HistoryReader } from "../src/history/reader.ts";
import {
  inspectHistoryQuarantine,
  lookupCommandReceipt,
  RetainedHistory,
} from "../src/history/retained.ts";
import { RetainedScan } from "../src/history/search.ts";
import {
  COMPLETE,
  decodeJournalText,
  type JournalRow,
  RECORD_BYTES,
} from "../src/history/types.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import {
  canonicalJson,
  LIMITS,
  type OwnerRecordingInput,
  type ReadCursor,
} from "../src/service-contract.ts";
import { historyFixture } from "./helpers/history-fixture.ts";
import {
  detailPage,
  type Fixture,
  readProjection,
} from "./helpers/history-read-fixture.ts";

// Original retained owner rows without a derived index. A handoff can supply
// zero bytes, unlike a task goal, and has its own real public content identity.
function handoffs(f: Fixture, texts: string[]): JournalRow {
  return {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: {
      kind: "owner",
      observedMs: 0,
      link: {
        epoch: f.link.epoch,
        taskId: f.link.taskId,
        runId: f.link.runId,
        operationId: f.intent.operationId,
      },
      events: texts.map((text) => ({
        kind: "owner",
        id: randomUUID(),
        value: {
          kind: "fact",
          fact: {
            kind: "handoff",
            childRunId: randomUUID(),
            observation: { ...f.context.observation, checkoutGeneration: 0 },
            handoff: {
              graphRevision: 1,
              inputs: [
                {
                  assignmentId: "two",
                  dependencyIndex: 0,
                  runId: f.link.runId,
                  childRunId: f.link.childRunId,
                  result: {
                    recordId: randomUUID(),
                    version: 1,
                    field: "final-text",
                    bytes: Buffer.byteLength(text),
                    sha256: createHash("sha256").update(text).digest("hex"),
                  },
                  range: null,
                  text,
                  coverage: COMPLETE,
                },
              ],
            },
          },
        },
      })),
    },
  };
}

it("includes the journal LF in the exact UTF-8 record budget before publication", async () => {
  const f = historyFixture(),
    state = f.files.inspect(),
    base = "字".repeat(4096),
    count = 70;
  // Spread padding across five-digit byte counts so only the text size varies.
  const row = (padding: number) =>
    handoffs(
      f,
      Array.from(
        { length: count },
        (_, i) => base + "x".repeat(Math.floor((padding + i) / count)),
      ),
    );
  const remaining =
      RECORD_BYTES - Buffer.byteLength(canonicalJson(row(0), RECORD_BYTES)),
    exact = row(remaining - 1),
    over = row(remaining);
  expect(f.files.encodeBatch(state, [exact]).rowBytes).toEqual([RECORD_BYTES]);
  const json = canonicalJson(over, RECORD_BYTES);
  expect(Buffer.byteLength(json)).toBe(RECORD_BYTES);
  expect(() => f.files.encodeBatch(state, [over])).toThrow("oversize");
  for (const line of [json, `${json}\n`])
    expect(() => decodeJournalText(line)).toThrow("oversize");
  await f.files.append(f.lease, state, [exact]);
  expect(f.files.inspect().committedSeq).toBe("1");
});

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

it.each(["", "字"])(
  "proves exact detail EOF for indexed, fallback and cold content %j",
  async (body) => {
    const f = historyFixture(),
      result = await ownerContent(f, body);
    if (result.status !== "committed") throw Error("No commit");
    const content = result.batch.ownerDetails[0].content,
      cursor: ReadCursor = {
        storeId: f.files.format.storeId,
        scope: { kind: "task", id: f.link.taskId },
        snapshotSeq: result.batch.committedSeq,
        query: null,
        recordId: content.recordId,
        recordVersion: content.version,
        field: content.field,
        offset: content.bytes,
      },
      expected = {
        content,
        range: body ? { start: content.bytes, end: content.bytes } : null,
        text: "",
        next: null,
        coverage: COMPLETE,
      };
    // Prove a later snapshot first: reading the content's own batch would
    // also populate an in-memory locator, defeating a missing-index fixture.
    const later = await ownerContent(f, "later");
    if (later.status !== "committed") throw Error("No later commit");
    const indexed = readProjection(f);
    unlinkSync(indexed.navigation.indexPath("contents", content.recordId));
    expect(
      await indexed.reader.detail({
        ...cursor,
        snapshotSeq: later.batch.committedSeq,
      }),
    ).toMatchObject(expected);
    expect(await indexed.reader.detail(cursor)).toMatchObject(expected);
    unlinkSync(indexed.navigation.indexPath("heads", "latest"));
    const cold = readProjection(f);
    expect(await detailPage(cold, cursor)).toMatchObject(expected);
    for (const invalid of [
      { ...cursor, offset: content.bytes + 1 },
      { ...cursor, recordVersion: content.version + 1 },
      ...(body ? [{ ...cursor, offset: 1 }] : []),
    ]) {
      await expect(indexed.reader.detail(invalid)).rejects.toThrow();
      await expect(detailPage(cold, invalid)).rejects.toThrow();
    }
  },
);

it("returns exact inline EOF both at the snapshot anchor and earlier in the proved prefix", async () => {
  const f = historyFixture(),
    row = handoffs(f, ["", "字"]),
    state = await f.files.append(f.lease, f.files.inspect(), [row]),
    projection = readProjection(f),
    scope = { kind: "task" as const, id: f.link.taskId },
    storeId = f.files.format.storeId,
    budget = new HistoryReadBudget(),
    scan = new RetainedScan(
      projection.reader,
      { storeId, scope, snapshotSeq: "1" },
      budget,
    ),
    batch = scan.nav.next({ segment: 1, offset: 0 }, budget)!;
  const cursors: ReadCursor[] = [];
  for (let slot = 0; slot < scan.count(row); slot = scan.advance(row, slot)) {
    const item = scan.item(batch, batch.rows[0], slot);
    if (item?.kind !== "text") continue;
    cursors.push({
      storeId,
      scope,
      snapshotSeq: "1",
      query: null,
      recordId: item.content.recordId,
      recordVersion: item.content.version,
      field: item.content.field,
      offset: item.content.bytes,
    });
  }
  expect(cursors.map((c) => c.offset)).toEqual([0, 3]);
  await f.files.append(f.lease, state, [
    {
      kind: "record",
      id: randomUUID(),
      seq: "2",
      value: { kind: "owner-epoch", epoch: f.link.epoch },
    },
  ]);
  for (const snapshotSeq of ["1", "2"]) {
    for (const seed of cursors) {
      const cursor = { ...seed, snapshotSeq },
        expected = await projection.reader.detail(cursor);
      expect(expected).toMatchObject({
        range: cursor.offset ? { start: 3, end: 3 } : null,
        text: "",
        next: null,
        coverage: COMPLETE,
      });
      expect(await detailPage(projection, cursor)).toMatchObject(expected);
      for (const invalid of [
        { ...cursor, offset: cursor.offset + 1 },
        { ...cursor, recordVersion: cursor.recordVersion! + 1 },
        { ...cursor, scope: { kind: "task" as const, id: randomUUID() } },
        ...(cursor.offset ? [{ ...cursor, offset: 1 }] : []),
      ])
        await expect(detailPage(projection, invalid)).rejects.toThrow();
    }
  }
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
  await expect(reader.detail({ ...cursor, offset: d.bytes })).rejects.toThrow();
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
