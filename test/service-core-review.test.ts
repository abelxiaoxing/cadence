/** Isolated actual disk/codec tests for retained history rows and receipt lookup. */
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lookupCommandReceipt } from "../src/history/retained.ts";
import { decodeJournalText, RECORD_BYTES } from "../src/history/types.ts";
import { hash } from "../src/service/private-files.ts";
import { canonicalJson } from "../src/service-contract.ts";
import { historyFixture } from "./helpers/history-fixture.ts";

it("old canonical duplicated admission rows retain raw checksums and conflicting duplicates refuse", async () => {
  const f = historyFixture();
  expect((await f.writer.commit(f.intent)).status).toBe("committed");
  const path = f.files.segmentPath(1);
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  expect(lines[0]).toContain('"admission-compact"');
  const row = decodeJournalText(lines[0]);
  if (row.kind !== "record" || row.value.kind !== "admission")
    throw Error("fixture admission");
  const legacy = `${canonicalJson(row, RECORD_BYTES)}\n`;
  const marker = JSON.parse(lines[1]);
  marker.sha256 = hash(legacy);
  const raw = `${legacy + canonicalJson(marker, RECORD_BYTES)}\n`;
  writeFileSync(path, raw);
  expect(decodeJournalText(legacy)).toEqual(row);
  expect([...f.files.scan()][0].rows[0]).toEqual(row);
  expect(lookupCommandReceipt(f.files, f.intent.commandId)).toMatchObject({
    status: "found",
  });
  expect(readFileSync(path, "utf8")).toBe(raw);
  const contradictory = structuredClone(row);
  if (contradictory.value.kind !== "admission") throw Error("type");
  contradictory.value.record.identity = {
    kind: "cancel",
    epoch: f.link.epoch,
    runId: f.link.runId,
  };
  expect(() =>
    decodeJournalText(canonicalJson(contradictory, RECORD_BYTES)),
  ).toThrow();
  // A compact checksum is NOT a checksum of the historical raw duplicated row.
  marker.sha256 = hash(`${lines[0]}\n`);
  writeFileSync(path, `${legacy + canonicalJson(marker, RECORD_BYTES)}\n`);
  expect(() => [...f.files.scan()]).toThrow();
});
