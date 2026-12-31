import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repositoryHash } from "../scripts/sync-provenance.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");

it("repositoryHash refuses a symlink inside the repository pointing outside it", () => {
  const root = mkdtempSync(join(tmpdir(), "sync-provenance-symlink-"));
  const outsideRoot = mkdtempSync(join(tmpdir(), "sync-provenance-outside-"));
  try {
    writeFileSync(join(root, "inside.ts"), "inside");
    writeFileSync(join(outsideRoot, "outside.ts"), "outside");
    symlinkSync(join(outsideRoot, "outside.ts"), join(root, "link.ts"));
    expect(repositoryHash(root, "inside.ts")).toBe(sha("inside"));
    expect(() => repositoryHash(root, "link.ts")).toThrow(
      "is not a path inside the repository",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});
