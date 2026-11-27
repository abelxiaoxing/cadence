import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import {
  assertImportClosure,
  runtimeImports,
} from "../scripts/import-closure.mjs";
import {
  archiveBodies,
  auditPackage,
  isDerivedPackageMember,
  sha256,
} from "../scripts/package-audit.mjs";
import { header } from "./helpers/tar-fixture.mjs";

const roots = [];
afterEach(() =>
  roots.splice(0).forEach((r) => {
    rmSync(r, { recursive: true, force: true });
  }),
);
function archive(entries) {
  const root = mkdtempSync(path.join(tmpdir(), "cadence-tar-negative-"));
  roots.push(root);
  const file = path.join(root, "package.tgz");
  writeFileSync(
    file,
    gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])),
  );
  return file;
}
it("decodes actual bodies rather than a tar listing or file count", () => {
  expect(
    archiveBodies(archive([header("package/file")]))
      .get("package/file")
      .toString(),
  ).toBe("ok");
});
it.each([49, 50, 51, 52, 54, 120, 103])(
  "rejects tar link/special/extended type %s",
  (type) => {
    expect(() =>
      archiveBodies(archive([header("package/file", type)])),
    ).toThrow("package-audit-nonregular");
  },
);
it.each([
  "../outside",
  "package/../outside",
  "package//file",
  "package/file\\escape",
  "package/file\nsecret",
])("rejects unsafe member %s", (name) => {
  expect(() => archiveBodies(archive([header(name)]))).toThrow(
    "package-audit-name",
  );
});
it("rejects duplicated regular members and corrupt header checksums", () => {
  expect(() =>
    archiveBodies(archive([header("package/file"), header("package/file")])),
  ).toThrow("package-audit-name");
  const b = header("package/file");
  b[12] ^= 1;
  expect(() => archiveBodies(archive([b]))).toThrow("package-audit-checksum");
});

function sourceFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "cadence-body-negative-"));
  roots.push(root);
  mkdirSync(path.join(root, "agents"));
  mkdirSync(path.join(root, "provenance"));
  const roles = [
    "design-explorer",
    "implementation-worker",
    "diagnosis-worker",
    "route-planner",
  ];
  let pins = "agents:\n";
  const entries = [];
  const expected = [];
  for (const role of roles) {
    const relative = `agents/${role}.md`;
    writeFileSync(path.join(root, relative), role);
    pins += `  - path: ${relative}\n    role: ${role}\n    sha256: ${sha256(role)}\n`;
    entries.push(header(`package/${relative}`, 48, role));
    expected.push(`package/${relative}`);
  }
  writeFileSync(path.join(root, "provenance/adapted-modules.yaml"), pins);
  writeFileSync(path.join(root, "notice.txt"), "fixture notice");
  entries.push(header("package/notice.txt", 48, "fixture notice"));
  expected.push("package/notice.txt");
  writeFileSync(
    path.join(root, "provenance/bundled-notices.json"),
    JSON.stringify({
      noticeFile: "notice.txt",
      noticeSha256: sha256("fixture notice"),
      fonts: [],
    }),
  );
  return { root, expected, file: archive(entries) };
}
it("rejects same-member changed bodies and missing members", () => {
  const f = sourceFixture();
  expect(auditPackage(f.file, f.root, f.expected).members).toHaveLength(5);
  expect(() => auditPackage(f.file, f.root, f.expected.slice(1))).toThrow(
    "member-drift",
  );
  writeFileSync(path.join(f.root, "agents/design-explorer.md"), "changed");
  expect(() => auditPackage(f.file, f.root, f.expected)).toThrow("body-drift");
});
it("rejects extracted extras and linked roots even when selected bodies match", () => {
  const f = sourceFixture();
  const extracted = path.join(f.root, "extracted");
  mkdirSync(path.join(extracted, "agents"), { recursive: true });
  for (const member of f.expected)
    writeFileSync(
      path.join(extracted, member.slice(8)),
      readFileSync(path.join(f.root, member.slice(8))),
    );
  expect(
    auditPackage(f.file, extracted, f.expected, f.root).members,
  ).toHaveLength(5);
  writeFileSync(path.join(extracted, "extra"), "unreviewed");
  expect(() => auditPackage(f.file, extracted, f.expected, f.root)).toThrow(
    "extracted-extra",
  );
  const alias = path.join(f.root, "alias");
  symlinkSync(
    extracted,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(() => auditPackage(f.file, alias, f.expected, f.root)).toThrow(
    "source-link",
  );
});
it("rejects mismatched Agent provenance even when bodies match", () => {
  const f = sourceFixture();
  const pin = path.join(f.root, "provenance/adapted-modules.yaml");
  writeFileSync(
    pin,
    readFileSync(pin, "utf8").replace(
      sha256("design-explorer"),
      "0".repeat(64),
    ),
  );
  expect(() => auditPackage(f.file, f.root, f.expected)).toThrow("agent-pin");
});
it("rejects duplicate reviewed manifest names", () => {
  const f = sourceFixture();
  expect(() =>
    auditPackage(f.file, f.root, [...f.expected, f.expected[0]]),
  ).toThrow("manifest");
});
it("rejects linked source ancestors rather than following matching bodies", () => {
  const f = sourceFixture();
  const linked = path.join(f.root, "linked");
  mkdirSync(linked);
  symlinkSync(
    path.join(f.root, "agents"),
    path.join(linked, "agents"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(() => auditPackage(f.file, linked, f.expected, f.root)).toThrow(
    "source-link",
  );
});

// 2.1.0 shipped `src/cadence-mode.ts` without the module it imports: the source
// tree resolved it, the installed package stopped Pi at startup.
const shipped = {
  "src/index.ts": [
    'import { mode } from "./mode.ts";',
    'import type { Contract } from "./unshipped-types.ts";',
    'import { type Reading } from "./unshipped-types.ts";',
    'export type { Wire } from "./unshipped-types.ts";',
    'export * from "../lib/shared.mjs";',
    'export const lazy = () => import("./lazy.mjs");',
    'import "node:fs";',
  ].join("\n"),
  "src/mode.ts": 'import { store } from "./service/store.ts";',
  "src/service/store.ts": "export const store = 1;",
  "src/lazy.mjs": 'import "./service/store.ts";',
  "lib/shared.mjs": "export const shared = 1;",
  // Neither is loaded by Node from the installed package.
  "src/lazy.d.mts": 'import "./absent.mjs";',
  "web/dist/assets/app.js": 'import "./absent.js";',
};
const packed = (files) =>
  archiveBodies(
    archive(
      Object.entries(files).map(([name, body]) =>
        header(`package/${name}`, 48, body),
      ),
    ),
  );
it("reads runtime specifiers and leaves erased type-only imports out", () => {
  expect(runtimeImports("src/index.ts", shipped["src/index.ts"])).toEqual([
    "./mode.ts",
    "../lib/shared.mjs",
    "./lazy.mjs",
  ]);
});
it("accepts an archive whose shipped modules import only its own members", () => {
  expect(() => assertImportClosure(packed(shipped))).not.toThrow();
});
it.each([
  ["src/mode.ts", "src/index.ts -> ./mode.ts"],
  ["src/service/store.ts", "src/mode.ts -> ./service/store.ts"],
  ["src/lazy.mjs", "src/index.ts -> ./lazy.mjs"],
  ["lib/shared.mjs", "src/index.ts -> ../lib/shared.mjs"],
])("refuses an archive without imported member %s", (absent, edge) => {
  const { [absent]: _, ...rest } = shipped;
  expect(() => assertImportClosure(packed(rest))).toThrow(
    `package-import-missing:\n  ${edge}`,
  );
});

it("sourceOnly audits tracked source bodies and pins when gitignored derived outputs are absent on disk", () => {
  expect(isDerivedPackageMember("package/src/service-host.mjs")).toBe(true);
  expect(isDerivedPackageMember("package/web/dist/index.html")).toBe(true);
  expect(isDerivedPackageMember("package/src/index.ts")).toBe(false);

  const f = sourceFixture();
  const entries = [
    ...f.expected.map((member) =>
      header(member, 48, readFileSync(path.join(f.root, member.slice(8)))),
    ),
    header("package/src/service-host.mjs", 48, "built-host"),
  ];
  const expected = [...f.expected, "package/src/service-host.mjs"];
  const file = archive(entries);
  // Default full-tree audit refuses absent derived outputs on disk.
  expect(() => auditPackage(file, f.root, expected)).toThrow();
  // Source-only audit accepts absent derived bundles while still auditing all tracked sources and pins.
  expect(
    auditPackage(file, f.root, expected, f.root, { sourceOnly: true }).members,
  ).toHaveLength(expected.length);
  // Tampering a tracked source file still fails in sourceOnly mode.
  writeFileSync(path.join(f.root, "notice.txt"), "tampered");
  expect(() =>
    auditPackage(file, f.root, expected, f.root, { sourceOnly: true }),
  ).toThrow("body-drift");
  // Tampered web manifest or native-build inside the archive is refused in sourceOnly mode.
  const f2 = sourceFixture();
  const baseEntries = f2.expected.map((member) =>
    header(member, 48, readFileSync(path.join(f2.root, member.slice(8)))),
  );
  const badWeb = archive([
    ...baseEntries,
    header("package/web/dist/manifest.json", 48, "{}"),
  ]);
  expect(() =>
    auditPackage(
      badWeb,
      f2.root,
      [...f2.expected, "package/web/dist/manifest.json"],
      f2.root,
      { sourceOnly: true },
    ),
  ).toThrow("package-audit-web-manifest");
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const repoMembers = JSON.parse(
    readFileSync(
      path.join(repoRoot, "provenance/package-members.json"),
      "utf8",
    ),
  );
  const badNativeEntries = repoMembers.map((member) =>
    header(
      member,
      48,
      member === "package/src/native-build.ts"
        ? "export const nativeBuild = {};\n"
        : readFileSync(path.join(repoRoot, member.slice(8))),
    ),
  );
  expect(() =>
    auditPackage(archive(badNativeEntries), repoRoot, repoMembers, repoRoot, {
      sourceOnly: true,
    }),
  ).toThrow("package-audit-native-build-drift");
  const badWebAssetEntries = repoMembers.map((member) =>
    header(
      member,
      48,
      member === "package/web/dist/assets/cadence.js"
        ? "// tampered\n"
        : readFileSync(path.join(repoRoot, member.slice(8))),
    ),
  );
  expect(() =>
    auditPackage(archive(badWebAssetEntries), repoRoot, repoMembers, repoRoot, {
      sourceOnly: true,
    }),
  ).toThrow("package-audit-web-body-drift");
  expect(() =>
    auditPackage(file, f.root, expected, repoRoot, { sourceOnly: true }),
  ).toThrow("package-audit-source-only-root");
});
