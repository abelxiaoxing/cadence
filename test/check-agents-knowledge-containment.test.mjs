import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";

const dirLinkType = process.platform === "win32" ? "junction" : "dir";
const roots = [];
const outsideFiles = [];
afterEach(() => {
  roots.splice(0).forEach((root) => {
    rmSync(root, { recursive: true, force: true });
  });
  outsideFiles.splice(0).forEach((path) => {
    rmSync(path, { recursive: true, force: true });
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
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    outsideFiles.push(target);
    return target;
  };
  const createOutsideDir = (suffix) => {
    const dir = mkdtempSync(join(dirname(root), `check-agents-${suffix}-`));
    outsideFiles.push(dir);
    return dir;
  };
  const run = () =>
    spawnSync(process.execPath, ["scripts/check-agents.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
    });
  return { root, write, writeOutside, createOutsideDir, run };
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

it("rejects a project route source that escapes the repository through a symlink or junction", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("route-source");
  writeFileSync(join(outsideDir, "outside.ts"), "export const x = 1;\n");
  symlinkSync(outsideDir, join(fixture.root, "src/escape"), dirLinkType);
  fixture.write(
    ".cadence/project.md",
    [
      "# Project",
      "",
      "## Routes",
      "",
      "- `src/escape/outside.ts` -> `.cadence/knowledge/card.md#Entry` — Fixture entry.",
      "",
    ].join("\n"),
  );
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/project.md route names a path outside the repository: src/escape/outside.ts",
  );
});

it("rejects a project route target that escapes the repository through a symlink or junction", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("route-target");
  writeFileSync(join(outsideDir, "guide.md"), "# Outside\n\nSecret.\n");
  symlinkSync(outsideDir, join(fixture.root, "docs/escape"), dirLinkType);
  fixture.write(
    ".cadence/project.md",
    [
      "# Project",
      "",
      "## Routes",
      "",
      "- `src/index.ts` -> `.cadence/knowledge/card.md#Entry` — Fixture entry.",
      "- `README.md` -> `docs/escape/guide.md#Outside` — Escaped guide.",
      "",
    ].join("\n"),
  );
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/project.md route targets a path outside the repository: docs/escape/guide.md",
  );
});

it("rejects a knowledge anchor that escapes the repository through a symlink or junction", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("anchor");
  writeFileSync(join(outsideDir, "secret.txt"), "present-symbol\n");
  symlinkSync(outsideDir, join(fixture.root, "src/escape"), dirLinkType);
  writeCard(fixture, [
    "Anchors: `src/escape/secret.txt#present-symbol`",
    "",
    "Fixture entry.",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/knowledge/card.md#Entry anchors a path outside the repository: src/escape/secret.txt#present-symbol",
  );
});

it("rejects a knowledge link that escapes the knowledge directory through a symlink or junction", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("knowledge-link");
  writeFileSync(join(outsideDir, "secret.txt"), "outside link target\n");
  symlinkSync(
    outsideDir,
    join(fixture.root, ".cadence/knowledge/escape"),
    dirLinkType,
  );
  writeCard(fixture, [
    "Anchors: `src/index.ts`",
    "",
    "Fixture entry: [outside](escape/secret.txt)",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/knowledge/card.md links outside the knowledge directory: escape/secret.txt",
  );
});

it("rejects a knowledge link that escapes the knowledge directory into the repo via symlink or junction", () => {
  const fixture = createFixture();
  symlinkSync(
    join(fixture.root, "src"),
    join(fixture.root, ".cadence/knowledge/repo-src"),
    dirLinkType,
  );
  writeCard(fixture, [
    "Anchors: `src/index.ts`",
    "",
    "Fixture entry: [repo](repo-src/index.ts)",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/knowledge/card.md links outside the knowledge directory: repo-src/index.ts",
  );
});

it("rejects a knowledge link with a lowercase Windows drive-qualified path", () => {
  const fixture = createFixture();
  writeCard(fixture, [
    "Anchors: `src/index.ts`",
    "",
    "Fixture entry: [outside](c:/outside/secret.txt)",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/knowledge/card.md links outside the knowledge directory: c:/outside/secret.txt",
  );
});

it("rejects a knowledge directory that itself resolves outside the repository", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("knowledge-dir");
  writeFileSync(
    join(outsideDir, "card.md"),
    [
      "# Card",
      "",
      "### Entry",
      "",
      "Anchors: `src/index.ts`",
      "",
      "Note.",
    ].join("\n"),
  );
  rmSync(join(fixture.root, ".cadence/knowledge"), {
    recursive: true,
    force: true,
  });
  symlinkSync(
    outsideDir,
    join(fixture.root, ".cadence/knowledge"),
    dirLinkType,
  );
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    "indexed path must not be a symlink: .cadence/knowledge/",
  );
});

it("rejects an AGENTS index route that escapes through an intermediate symlink or junction", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("agents-route");
  writeFileSync(join(outsideDir, "secret.txt"), "outside\n");
  symlinkSync(outsideDir, join(fixture.root, "src/escape"), dirLinkType);
  fixture.write(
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
      "- `src/escape/secret.txt` escapes through an intermediate link.",
      "<!-- ABEL:AGENTS-INDEX:END -->",
      "",
    ].join("\n"),
  );
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    "route must stay inside the repository: src/escape/secret.txt",
  );
});

it("rejects AGENTS index routes with Windows drive-qualified or root-relative paths", () => {
  for (const badRoute of [
    "C:\\outside\\file.txt",
    "c:/outside/file.txt",
    "C:outside.txt",
    "\\\\server\\share\\file.txt",
  ]) {
    const fixture = createFixture();
    fixture.write(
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
        `- \`${badRoute}\` escapes containment.`,
        "<!-- ABEL:AGENTS-INDEX:END -->",
        "",
      ].join("\n"),
    );
    const result = fixture.run();
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain(
      `route must stay inside the repository: ${badRoute}`,
    );
  }
});

it("rejects a direct symlink or junction in AGENTS index routes", () => {
  const fixture = createFixture();
  const outsideDir = fixture.createOutsideDir("agents-direct-link");
  symlinkSync(outsideDir, join(fixture.root, "src/escape"), dirLinkType);
  fixture.write(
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
      "- `src/escape/` is a direct symlink or junction.",
      "<!-- ABEL:AGENTS-INDEX:END -->",
      "",
    ].join("\n"),
  );
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    "indexed path must not be a symlink: src/escape/",
  );
});

it("keeps missing-path diagnostics distinct from outside-repository diagnostics", () => {
  const fixture = createFixture();
  writeCard(fixture, [
    "Anchors: `src/missing.ts#symbol`",
    "",
    "Fixture entry.",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/knowledge/card.md#Entry anchors a missing path: src/missing.ts",
  );
});

it("rejects a direct file symlink anchor escaping the repository when file symlinks are permitted", () => {
  const fixture = createFixture();
  const outsidePath = fixture.writeOutside(
    `${basename(fixture.root)}-direct-file-symlink.txt`,
    "present-symbol\n",
  );
  const linkPath = join(fixture.root, "src/direct-link.txt");
  try {
    symlinkSync(outsidePath, linkPath, "file");
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "ENOTSUP") return;
    throw error;
  }
  writeCard(fixture, [
    "Anchors: `src/direct-link.txt#present-symbol`",
    "",
    "Fixture entry.",
  ]);
  const result = fixture.run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    ".cadence/knowledge/card.md#Entry anchors a path outside the repository: src/direct-link.txt#present-symbol",
  );
});
