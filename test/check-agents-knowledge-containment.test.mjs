import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots = [];
const outsideFiles = [];
afterEach(() => {
  outsideFiles.splice(0).forEach((path) => {
    rmSync(path, { force: true });
  });
  roots.splice(0).forEach((root) => {
    rmSync(root, { recursive: true, force: true });
  });
});

/**
 * A minimal repository that passes check-agents unless a test replaces the
 * knowledge card or adds a file outside the repository root.
 */
function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "check-agents-knowledge-"));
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
      "<!-- ABEL:AGENTS-INDEX:END -->",
      "",
    ].join("\n"),
  );

  const writeOutside = (name, content) => {
    const target = join(dirname(root), name);
    writeFileSync(target, content);
    outsideFiles.push(target);
    return target;
  };
  const run = () =>
    spawnSync(process.execPath, ["scripts/check-agents.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
    });
  return { root, write, writeOutside, run };
}

function writeCard({ write }, bodyLines) {
  write(
    ".cadence/knowledge/card.md",
    ["# Card", "", "### Entry", "", ...bodyLines, ""].join("\n"),
  );
}

it("rejects an anchor that traverses outside the repository with dot-dot", () => {
  const fixture = createFixture();
  const outsideName = `${basename(fixture.root)}-outside-anchor.txt`;
  fixture.writeOutside(outsideName, "present-symbol\n");
  writeCard(fixture, [
    `Anchors: \`../${outsideName}#present-symbol\``,
    "",
    "Fixture entry.",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).not.toBe("");
});

it("rejects an anchor with an absolute path outside the repository", () => {
  const fixture = createFixture();
  const outsideName = `${basename(fixture.root)}-outside-absolute.txt`;
  const outsidePath = fixture.writeOutside(outsideName, "present-symbol\n");
  writeCard(fixture, [
    `Anchors: \`${outsidePath}#present-symbol\``,
    "",
    "Fixture entry.",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).not.toBe("");
});

it("rejects a knowledge link that escapes the knowledge directory", () => {
  const fixture = createFixture();
  const outsideName = `${basename(fixture.root)}-outside-link.txt`;
  fixture.writeOutside(outsideName, "outside link target\n");
  writeCard(fixture, [
    "Anchors: `src/index.ts`",
    "",
    `Fixture entry: [outside](../../../${outsideName})`,
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).not.toBe("");
});

it("rejects a knowledge link with an absolute path", () => {
  const fixture = createFixture();
  const outsideName = `${basename(fixture.root)}-outside-link-absolute.txt`;
  const outsidePath = fixture.writeOutside(
    outsideName,
    "outside link target\n",
  );
  writeCard(fixture, [
    "Anchors: `src/index.ts`",
    "",
    `Fixture entry: [outside](${outsidePath})`,
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).not.toBe("");
});

it("accepts in-repository anchors and knowledge links", () => {
  const fixture = createFixture();
  fixture.write(".cadence/knowledge/notes.txt", "notes\n");
  writeCard(fixture, [
    "Anchors: `src/index.ts#entry`",
    "",
    "Fixture entry: [notes](notes.txt)",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).toBe(0);
});

it("does not reject legitimate names whose first characters are dots", () => {
  const fixture = createFixture();
  fixture.write("src/..foo.txt", "present-symbol\n");
  fixture.write(".cadence/knowledge/..foo.txt", "notes\n");
  writeCard(fixture, [
    "Anchors: `src/..foo.txt#present-symbol`",
    "",
    "Fixture entry: [foo](..foo.txt)",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).toBe(0);
});
