import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  buildGoalContract,
  epicCheckpointRef,
} from "../src/service/contracts/epic.ts";
import {
  AssetRetention,
  assetEvidence,
  guardAssetCleanup,
} from "../src/service/workflows/asset-evidence.ts";
import { createInitialEpicLedgerV2 } from "../src/service/workflows/epic-store.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { createWorkflowStack } from "./helpers/workflow-stack.ts";

const secrets = { secrets: () => [] };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

async function fixture(acceptance: string) {
  const f = deliveryFixture();
  cleanup.push(() => {
    f.delivery.finish();
    rmSync(f.home, { recursive: true, force: true });
  });
  const cwd = await f.create();
  const contract = buildGoalContract({
    goal: "Keep the declared outputs",
    spec: "",
    milestones: [
      { id: "m1", title: "First", acceptance },
      { id: "m2", title: "Second", acceptance: "Reuse prior output" },
    ],
    delivery: "local-merge",
  });
  const live = {
    proposal: { plan: { contract } },
    notes: [],
    delivery: f.delivery,
  } as unknown as Live;
  return { f, live, cwd, contract };
}

it("distinguishes committed, missing, changed and ignored bytes without adding or exposing them", async () => {
  const { f, live, cwd } = await fixture(
    "Create [preserve-asset:a.txt] and [preserve-asset:ignored/sample.png]\n[preserve-asset:absent.bin] [preserve-asset:loose.bin]",
  );
  const blob = f.git("rev-parse", "HEAD:a.txt");
  mkdirSync(join(cwd, "ignored"));
  writeFileSync(join(cwd, "ignored/sample.png"), "not part of any prompt");
  writeFileSync(join(cwd, "loose.bin"), "untracked");
  const first = await assetEvidence(live, cwd, secrets, f.base);
  expect(first).toContain(`saved, committed; HEAD blob=${blob}`);
  expect(first).toContain('"ignored/sample.png": saved, ignored');
  expect(first).toContain('"absent.bin": missing');
  expect(first).toContain('"loose.bin": saved, not committed');
  expect(first).not.toContain("not part of any prompt");
  expect(first).not.toContain(cwd);
  expect(
    await assetEvidence(live, cwd, { secrets: () => ["sample.png"] }),
  ).not.toContain("sample.png");
  expect(
    f.gitAt(cwd, "ls-files", "--", "ignored/sample.png", "loose.bin"),
  ).toBe("");
  writeFileSync(join(cwd, "a.txt"), "tampered");
  f.gitAt(cwd, "update-index", "--assume-unchanged", "a.txt");
  expect(await assetEvidence(live, cwd, secrets)).toContain("changed vs HEAD");
  await expect(
    guardAssetCleanup(live, cwd, secrets, f.base),
  ).rejects.toBeInstanceOf(AssetRetention);
  expect(live.notes[0]).toContain("changed vs HEAD");

  // Git's text normalization hides bytes a normal checkout could overwrite.
  f.gitAt(cwd, "update-index", "--no-assume-unchanged", "a.txt");
  writeFileSync(join(f.root, ".git/info/attributes"), "a.txt text eol=lf\n");
  writeFileSync(join(cwd, "a.txt"), "before\r\n");
  writeFileSync(join(f.root, "a.txt"), "upstream\n");
  f.git("commit", "-qam", "incoming asset");
  expect(f.gitAt(cwd, "status", "--porcelain", "--", "a.txt")).toBe("");
  await expect(
    guardAssetCleanup(live, cwd, secrets, { overwriteWith: f.head(f.root) }),
  ).rejects.toMatchObject({
    detail: expect.stringContaining("changed vs HEAD"),
  });
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("before\r\n");
});

it("rejects a matching path with a different committed blob and preserves index-only edits", async () => {
  const { f, live, cwd, contract } = await fixture("[preserve-asset:a.txt]");
  writeFileSync(join(cwd, "a.txt"), "replacement");
  f.gitAt(cwd, "commit", "-qam", "new asset version");
  const commit = f.head(cwd);
  f.delivery.update(commit);
  expect(await assetEvidence(live, cwd, secrets, f.base)).toContain(
    "matching integration not confirmed",
  );
  const ledger = createInitialEpicLedgerV2({
    runId: f.run,
    contract,
    agreementDigest: "a".repeat(64),
    targetBranch: f.binding.target.branch,
    baseCommit: f.base,
    orchestrationMode: "rolling-epic",
    activeExecutionId: f.epoch,
  });
  const ref = epicCheckpointRef(ledger.epicId, 0);
  f.git("update-ref", ref, f.base);
  Object.assign(ledger.waves[0], {
    status: "done",
    checkpointRef: ref,
    checkpointCommit: f.base,
  });
  ledger.currentWave = 1;
  live.epic = ledger;
  const original = f.git("rev-parse", `${f.base}:a.txt`);
  expect(await assetEvidence(live, cwd, secrets)).toContain(
    `Wave 0 recoverable at ${f.base} blob=${original} (HEAD changed or missing)`,
  );
  f.git("update-ref", ref, commit, f.base);
  expect(await assetEvidence(live, cwd, secrets)).toContain(
    "Wave 0 recovery unconfirmed",
  );
  // A branch whose short name looks like the missing private pin must never
  // stand in for that pin, even when it resolves to exactly the recorded OID.
  f.git("update-ref", "-d", ref, commit);
  f.git("update-ref", `refs/heads/${ref}`, f.base);
  expect(await assetEvidence(live, cwd, secrets)).toContain(
    "Wave 0 recovery unconfirmed",
  );
  f.git("update-ref", `refs/heads/${ref}`, commit, f.base);
  await expect(
    guardAssetCleanup(live, cwd, secrets, { checkpointRef: ref, oid: commit }),
  ).rejects.toBeInstanceOf(AssetRetention);
  await expect(
    guardAssetCleanup(live, cwd, secrets, f.base),
  ).rejects.toBeInstanceOf(AssetRetention);
  writeFileSync(join(cwd, "a.txt"), "staged only");
  f.gitAt(cwd, "add", "--", "a.txt");
  rmSync(join(cwd, "a.txt"));
  await expect(
    guardAssetCleanup(live, cwd, secrets, commit),
  ).rejects.toBeInstanceOf(AssetRetention);
  expect(f.gitAt(cwd, "show", ":a.txt")).toBe("staged only");
});

it("prunes disposable residue but never a declared ignored output beyond the prompt preview", async () => {
  const markers = Array.from(
    { length: 10 },
    (_, n) => `[preserve-asset:ignored/${n}.png]`,
  );
  const { f, live, cwd } = await fixture(markers.join(" "));
  const { store } = createWorkflowStack({
    cwd: f.root,
    root: f.state,
    o: { secrets: () => [] },
  });
  mkdirSync(join(cwd, "ignored"));
  const output = join(cwd, "ignored/9.png");
  const disposable = join(cwd, "ignored/other.png");
  writeFileSync(output, "retained");
  writeFileSync(disposable, "throwaway");
  const preview = await assetEvidence(live, cwd, secrets);
  expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(2048);
  expect(preview).toContain("more declarations");
  await store.cleanAddedResidue(live, cwd, new Set());
  expect(readFileSync(output, "utf8")).toBe("retained");
  expect(existsSync(disposable)).toBe(false);
  await expect(
    guardAssetCleanup(live, cwd, secrets, f.base),
  ).rejects.toBeInstanceOf(AssetRetention);
});

it("does not follow a linked parent or use a worker summary as protection authority", async () => {
  const { f, live, cwd } = await fixture("[preserve-asset:preview/a.txt]");
  symlinkSync(f.root, join(cwd, "preview"), "junction");
  expect(await assetEvidence(live, cwd, secrets)).toContain("unsafe");
  await expect(
    guardAssetCleanup(live, cwd, secrets, f.base),
  ).rejects.toBeInstanceOf(AssetRetention);
  const plain = {
    ...live,
    proposal: undefined,
    notes: ["[preserve-asset:preview/a.txt]"],
  };
  expect(await assetEvidence(plain, cwd, secrets)).toBe("");
  await guardAssetCleanup(plain, cwd, secrets, f.base);
  expect(existsSync(join(f.delivery.home, ".cadence-retain"))).toBe(false);
});
