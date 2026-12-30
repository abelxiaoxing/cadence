import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots = [];
afterEach(() =>
  roots.splice(0).forEach((root) => {
    rmSync(root, { recursive: true, force: true });
  }),
);

/** A minimal repository whose only debatable index lines are `extra`. */
function checkAgents(extra) {
  const root = mkdtempSync(join(tmpdir(), "check-agents-index-"));
  roots.push(root);
  const write = (relativePath, content) => {
    const target = join(root, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    return content;
  };

  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(
    new URL("../scripts/check-agents.mjs", import.meta.url),
    join(root, "scripts/check-agents.mjs"),
  );
  write("package.json", "{}\n");
  write("src/index.ts", "export const entry = true;\n");
  write("README.md", "# Fixture\n");
  for (const directory of ["src/service", "src/history", "web/src", "docs"])
    mkdirSync(join(root, directory), { recursive: true });
  write(
    ".cadence/project.md",
    [
      "# Project",
      "",
      "## Routes",
      "",
      "- `src/index.ts` -> `.cadence/knowledge/card.md#Entry` — Fixture entry.",
      "",
    ].join("\n"),
  );
  write(
    ".cadence/knowledge/card.md",
    [
      "# Card",
      "",
      "### Entry",
      "",
      "Anchors: `src/index.ts`",
      "",
      "Fixture entry.",
      "",
    ].join("\n"),
  );
  const agents = {};
  for (const role of [
    "design-explorer",
    "implementation-worker",
    "route-planner",
  ])
    agents[role] = write(`agents/${role}.md`, `# ${role}\n`);
  write(
    "provenance/adapted-modules.yaml",
    [
      ...Object.entries(agents).map(
        ([role, content]) =>
          `- path: agents/${role}.md\n  role: ${role}\n  sha256: ${createHash("sha256").update(content).digest("hex")}`,
      ),
      "",
    ].join("\n"),
  );
  write(
    "AGENTS.md",
    [
      "<!-- ABEL:AGENTS-INDEX:START -->",
      "## Project index",
      "",
      "- `package.json` defines the package.",
      "- `src/index.ts` is the entrypoint.",
      "- `README.md` is the guide.",
      "- `src/service/` owns the service.",
      "- `src/history/` owns history.",
      "- `web/src/` owns the client.",
      "- `docs/` holds manuals.",
      "- `.cadence/project.md` routes knowledge.",
      "- `.cadence/knowledge/` holds cards.",
      ...extra,
      "<!-- ABEL:AGENTS-INDEX:END -->",
      "",
    ].join("\n"),
  );
  return spawnSync(process.execPath, ["scripts/check-agents.mjs"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
  });
}

it("rejects a pi-packages route even when an unrelated index line mentions evidence", () => {
  const result = checkAgents([
    "- pi-packages is a product route for this project.",
    "- Historical evidence is recorded separately.",
  ]);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "managed index must not contain reference repository route",
  );
});

it("accepts a pi-packages mention on a line that is itself about provenance", () => {
  const result = checkAgents([
    "- Reuse evidence from pi-packages is pinned in the provenance record.",
  ]);
  expect(result.status, result.stderr).toBe(0);
});
