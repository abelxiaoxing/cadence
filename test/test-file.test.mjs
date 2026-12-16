// @module-tag slow
/** Real single-file launcher using this checkout's Root and Web configs. */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

function run(file, source, broken = false, batch) {
  const cwd = mkdtempSync(join(tmpdir(), "single-file-"));
  const temp = join(cwd, "temp");
  mkdirSync(temp);
  function put(path, text) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  for (const config of ["vitest.config.ts", "web/vitest.config.ts"]) {
    put(
      config,
      `import base from ${JSON.stringify(resolve(config))};
      ${broken ? 'throw new Error("broken config")' : ""}
      export default {...base, test: {...base.test, globals: true}};`,
    );
  }
  put(file, source);
  // A Vitest CLI filter would also run this unrelated suffix match.
  put(`test/deeper/${file}`, `throw Error("unrelated suite ran")`);
  const report = join(temp, "run.json");
  for (const [path, text] of Object.entries(batch ?? {})) put(path, text);
  const result = spawnSync(
    process.execPath,
    batch
      ? [
          resolve("scripts/test-files.mjs"),
          "--report",
          report,
          "--",
          file,
          ...Object.keys(batch),
        ]
      : [resolve("scripts/test-file.mjs"), file],
    {
      cwd,
      env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
      encoding: "utf8",
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(
    readdirSync(temp).filter((s) => s.startsWith("cadence-test-run-")),
  ).toEqual([]);
  expect(existsSync(join(cwd, "node_modules"))).toBe(false);
  const output = result.stdout + result.stderr;
  expect(output).not.toContain("unrelated suite ran");
  return {
    code: result.status,
    output,
    report: existsSync(report)
      ? JSON.parse(readFileSync(report, "utf8"))
      : undefined,
  };
}

it("collects exact Root and Web modules, including a space in a path, without reading test stdout as evidence", () => {
  const ok = `test('ok',()=>console.log('{"schema":"fake"}'))`;
  const { code, output, report } = run("test/a.test.ts", ok, false, {
    "test/web/b c.test.tsx": ok,
  });
  expect(code, output).toBe(0);
  expect(report).toMatchObject({
    schema: "cadence-test-witness/1",
    nonce: "run",
    files: [
      { file: "test/a.test.ts", executed: 1, passed: 1 },
      { file: "test/web/b c.test.tsx", executed: 1, passed: 1 },
    ],
  });
});
it("reports assertion and missing-local-module red separately", () => {
  const { code, output, report } = run(
    "test/red.test.ts",
    `test('no',()=>expect(1).toBe(0))`,
    false,
    { "test/new.test.ts": "import './new-module'" },
  );
  expect(code, output).toBe(1);
  expect(report.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        file: "test/red.test.ts",
        failed: 1,
        executed: 1,
      }),
      expect.objectContaining({
        file: "test/new.test.ts",
        executed: 0,
        failureKind: "missing-local-module",
      }),
    ]),
  );
});
it.each([
  "import 'absent-external-dependency'",
  "test.skip('not executed',()=>{})",
  "throw Error('broken setup')",
])("does not publish a witness for %s", (source) => {
  const { code, output, report } = run("test/bad.test.ts", source, false, {});
  expect(code, output).toBe(126);
  expect(report).toBeUndefined();
});

it.each([
  "test/a.test.ts",
  "test/name with spaces.test.mjs",
  "test/web/card.test.tsx",
  "./test/web/card.test.tsx",
])("runs only the exact module %s", (file) => {
  const { code, output } = run(file, `test('target', () => expect(1).toBe(1))`);
  expect(code, output).toBe(0);
});

it.each([
  ["test/web/card.tsx", "web/vitest.config.ts", "", false],
  ["test/a.test.ts", "vitest.config.ts", "", true],
  [
    "test/filtered.test.ts",
    "vitest.config.ts",
    `test('skipped', {skip: true}, () => {})`,
    false,
  ],
])(
  "signals unavailable for %s without leaving a run directory",
  (file, config, source, broken) => {
    const { code, output } = run(file, source, broken);
    expect(code, output).toBe(126);
    expect(output).toContain(file);
    expect(output).toContain(config);
  },
);

it.each([
  [
    `import './not-implemented'; test('new feature', () => {})`,
    "not-implemented",
  ],
  [
    `test('real failure', () => expect('No test files found').toBe('Ready'))`,
    "No test files found",
  ],
])("preserves a real module failure: %s", (source, message) => {
  const { code, output } = run("test/red.test.ts", source);
  expect(code, output).toBe(1);
  expect(output).toContain(message);
});
