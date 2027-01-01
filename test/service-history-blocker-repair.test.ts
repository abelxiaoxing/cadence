import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { HistoryReadBudget } from "../src/history/files.ts";
import { HistoryNavigation } from "../src/history/navigation.ts";
import {
  decodeJournalLine,
  decodeJournalText,
  encodeJournalText,
  type JournalRow,
  RECORD_BYTES,
} from "../src/history/types.ts";
import { ContractError, canonicalJson } from "../src/service-contract.ts";
import {
  admitFixtureRun,
  historyFixture,
  prepareFixtureChild,
} from "./helpers/history-fixture.ts";

it("repair: one validated journal encoding per original append, charged before its write", async () => {
  const f = historyFixture();
  const encode = vi.spyOn(f.writer.files, "encodeBatch");
  const result = await f.writer.commit(f.intent);
  expect(result.status).toBe("committed");
  expect(encode).toHaveBeenCalledTimes(1);
  const encoded = encode.mock.results[0].value;
  expect(encoded.rowBytes.reduce((a: number, b: number) => a + b, 0)).toBe(
    Buffer.byteLength(encoded.body),
  );
  expect(readFileSync(f.files.segmentPath(1), "utf8")).toBe(
    encoded.body + encoded.trailer,
  );
});

it("repair: unchanged active membership does not rewrite its derived file per watermark", async () => {
  const f = historyFixture();
  await f.writer.commit(f.intent);
  await admitFixtureRun(f);
  const nav = new HistoryNavigation(f.files);
  const before = readFileSync(nav.indexPath("heads", "active"));
  await prepareFixtureChild(f);
  expect(readFileSync(nav.indexPath("heads", "active"))).toEqual(before);
  const scan = vi.spyOn(nav, "scanSnapshot");
  expect(nav.active(f.writer.committedSeq, new HistoryReadBudget())).toEqual([
    { runId: f.link.runId, taskId: f.link.taskId },
  ]);
  expect(scan).not.toHaveBeenCalled();
});

it("repair: fixed epoch decoding preserves the original closed canonical codec", () => {
  const row: JournalRow = {
    kind: "record",
    id: randomUUID(),
    seq: "123",
    value: { kind: "owner-epoch", epoch: randomUUID() },
  };
  const body = encodeJournalText(row);
  expect(decodeJournalText(body)).toEqual(decodeJournalLine(JSON.parse(body)));
  for (const invalid of [
    body.replace('"123"', '"0123"'),
    body.replace(row.id, "0".repeat(36)),
    body.replace('"value":', '"extra":0,"value":'),
    body.replace('"kind":"record"', '"kind":"record","kind":"record"'),
    body.replace('{"id"', '{ "id"'),
    body.replace('"owner-epoch"', '"unknown"'),
  ])
    expect(() => decodeJournalText(invalid)).toThrow();
  const first = decodeJournalText(body);
  if (first.kind !== "record") throw new Error("expected record");
  first.seq = "999";
  expect(decodeJournalText(body)).toEqual(row);
  expect(`${canonicalJson(row)}\n`).toBe(body);
});

function expectContractError(
  fn: () => unknown,
  code: ContractError["code"],
): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ContractError);
  expect((caught as ContractError).code).toBe(code);
}

it("HistoryNavigation.batch converts corrupt UTF-8 and malformed journal JSON to corrupt-selected without swallowing budget errors", async () => {
  const f = historyFixture();
  const row: JournalRow = {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: { kind: "owner-epoch", epoch: f.link.epoch },
  };
  await f.files.append(f.lease, f.files.inspect(), [row]);
  const seg1 = f.files.segmentPath(1);
  const validBytes = readFileSync(seg1);
  const validRecordLine = validBytes.subarray(0, validBytes.indexOf(10) + 1);

  for (const payload of [
    Buffer.from([0xff, 0xfe, 0x0a]),
    Buffer.from('{not-json\n{"kind":"commit"}\n'),
    Buffer.concat([validRecordLine, Buffer.from("{not-json\n")]),
    Buffer.from('{"kind":"unknown"}\n{"kind":"commit"}\n'),
  ]) {
    writeFileSync(seg1, payload);
    const nav = new HistoryNavigation(f.files);
    expectContractError(
      () =>
        nav.batch(
          { segment: 1, offset: 0, bytes: payload.length, seq: "1" },
          new HistoryReadBudget(),
        ),
      "corrupt-selected",
    );
  }

  writeFileSync(seg1, validBytes);
  const nav = new HistoryNavigation(f.files);
  const budget = new HistoryReadBudget();
  let calls = 0;
  const originalReserve = budget.reserve.bind(budget);
  budget.reserve = (bytes) => {
    if (++calls === 2) throw new ContractError("receipt-inconclusive");
    originalReserve(bytes);
  };
  expectContractError(
    () =>
      nav.batch(
        { segment: 1, offset: 0, bytes: validBytes.length, seq: "1" },
        budget,
      ),
    "receipt-inconclusive",
  );
});

it("HistoryNavigation.next converts corrupt UTF-8, malformed JSON and oversize lines to corrupt-selected without swallowing budget errors", async () => {
  const f = historyFixture();
  const row: JournalRow = {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: { kind: "owner-epoch", epoch: f.link.epoch },
  };
  await f.files.append(f.lease, f.files.inspect(), [row]);
  const seg1 = f.files.segmentPath(1);
  const validBytes = readFileSync(seg1);
  const validRecordLine = validBytes.subarray(0, validBytes.indexOf(10) + 1);

  for (const payload of [
    Buffer.from([0xff, 0xfe, 0x0a]),
    Buffer.from("{not-json\n"),
    Buffer.concat([validRecordLine, Buffer.from([0xff, 0xfe, 0x0a])]),
    Buffer.concat([validRecordLine, Buffer.from("{bad-marker\n")]),
    Buffer.from('{"kind":"unknown"}\n'),
    Buffer.concat([Buffer.alloc(RECORD_BYTES, 0x20), Buffer.from("\n")]),
  ]) {
    writeFileSync(seg1, payload);
    const nav = new HistoryNavigation(f.files);
    expectContractError(
      () => nav.next({ segment: 1, offset: 0 }, new HistoryReadBudget()),
      "corrupt-selected",
    );
  }

  writeFileSync(seg1, validBytes);
  const nav = new HistoryNavigation(f.files);
  const budget = new HistoryReadBudget();
  let calls = 0;
  const originalReserve = budget.reserve.bind(budget);
  budget.reserve = (bytes) => {
    if (++calls === 3) throw new ContractError("receipt-inconclusive");
    originalReserve(bytes);
  };
  expectContractError(
    () => nav.next({ segment: 1, offset: 0 }, budget),
    "receipt-inconclusive",
  );
});

it("HistoryFiles.recoveryAfterTail converts corrupt UTF-8 and malformed JSON in bridge segments to corrupt-selected", async () => {
  const f = historyFixture();
  const row: JournalRow = {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: { kind: "owner-epoch", epoch: f.link.epoch },
  };
  const committed = await f.files.append(f.lease, f.files.inspect(), [row]);
  const committedOffset = committed.bytes;
  const seg1 = f.files.segmentPath(1);
  const seg2 = f.files.segmentPath(2);
  writeFileSync(
    seg1,
    Buffer.concat([readFileSync(seg1), Buffer.from('{"torn":')]),
  );
  const validFirstLine = Buffer.from(encodeJournalText(row));

  for (const payload of [
    Buffer.from([0xff, 0xfe, 0x0a, 0x7b, 0x7d, 0x0a]),
    Buffer.from("{not-json\n{}\n"),
    Buffer.concat([validFirstLine, Buffer.from([0xff, 0xfe, 0x0a])]),
    Buffer.concat([validFirstLine, Buffer.from("{not-json\n")]),
  ]) {
    writeFileSync(seg2, payload);
    expectContractError(
      () =>
        f.files.recoveryAfterTail(1, committedOffset, new HistoryReadBudget()),
      "corrupt-selected",
    );
    const nav = new HistoryNavigation(f.files);
    expectContractError(
      () =>
        nav.next(
          { segment: 1, offset: committedOffset },
          new HistoryReadBudget(),
        ),
      "corrupt-selected",
    );
  }
});
