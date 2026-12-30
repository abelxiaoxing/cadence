import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { HistoryFiles } from "../src/history/files.ts";
import { healHistory } from "../src/history/recovery.ts";
import { RetainedHistory } from "../src/history/retained.ts";
import { RecoveryLog } from "../src/service/recovery-log.ts";
import { historyFixture } from "./helpers/history-fixture.ts";

it("fresh history after archived damaged recovery bridge is not quarantined by stale publication fence", async () => {
  const f = historyFixture();
  // A batch the crash cut short: bytes without their commit marker, as in
  // the self-heal child fixture. No committed batch, so the fence records
  // committedSeq "0" and the fresh store's scan can pass the stale fence.
  f.files.files.create(f.files.segmentPath(1), '{"torn":', 8 * 1024 * 1024);
  expect(new RetainedHistory(f.lease).quarantined).toBe(true);

  // Fault-inject a damaged-class failure at the first lease assertion after
  // appendRecovery has set its publication fence and exclusively created the
  // recovery segment. The existence of segment 2 is that proof: it is only
  // created after publicationFences.set(...), and the next assertCurrent is
  // the first assertion inside appendRecovery's write try block.
  const recoveryPath = f.files.segmentPath(2);
  const originalAssert = f.lease.assert;
  const boundAssert = originalAssert.bind(f.lease);
  let injected = false;
  f.lease.assert = () => {
    if (!injected && existsSync(recoveryPath)) {
      injected = true;
      throw new Error("injected damaged failure after publication fence");
    }
    boundAssert();
  };
  try {
    const result = await healHistory(f.lease, new RecoveryLog(f.c.files));
    expect(injected).toBe(true);
    expect(result.heal).toBe("archived-history");
    expect(result.archive).toBeTruthy();
    expect(HistoryFiles.open(f.c)!.format.storeId).not.toBe(
      f.files.format.storeId,
    );

    const retained = new RetainedHistory(f.lease);
    expect(retained.committedSeq).toBe("0");
    expect(await retained.flush()).toMatchObject({
      status: "committed",
      batch: { committedSeq: "1" },
    });
    expect(retained.quarantined).toBe(false);
  } finally {
    f.lease.assert = originalAssert;
  }
});
