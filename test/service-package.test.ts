import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { auditNotices } from "../scripts/audit-notices.mjs";
import { tscArgs } from "../scripts/tsc-check.mjs";

const root = resolve(import.meta.dirname, "..");
const members: string[] = JSON.parse(
  readFileSync(join(root, "provenance/package-members.json"), "utf8"),
);
function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else if (entry.isFile()) out.push(p);
  }
  return out;
}
// `scripts/pack-check.mjs` owns the import closure, read from the real archive.
it("reviewed package ships no terminal executor, bundled SDK or TypeScript import in an executable", () => {
  expect(members).not.toContain("package/src/task-controller.ts");
  expect(members.some((p) => p.includes("node_modules"))).toBe(false);
  for (const executable of [
    "operator-cli",
    "service-cli",
    "service-host",
    "model-preview",
    "sdk-worker",
    "session-rename",
    "setup-lsp",
  ]) {
    const body = readFileSync(join(root, `src/${executable}.mjs`), "utf8");
    expect(body, executable).not.toMatch(
      /(?:from|import\()\s*["'][^"']+\.ts["']/,
    );
  }
});
it("current execution and emitted owner have no retired task engine or HistoryWriter", () => {
  const body = readFileSync(join(root, "src/service-host.mjs"), "utf8");
  for (const name of [
    "TaskActions",
    "ActionAdmission",
    "TaskScheduler",
    "TaskController",
    "HistoryWriter",
    "publishTask",
    "retainAcceptedPlan",
    "abandonPublication",
    "reviewOutput",
    "checkOutput",
    "syncTaskPublication",
  ])
    expect(body, name).not.toContain(name);
  expect(existsSync(join(root, "src/history/writer.ts"))).toBe(false);
  for (const name of [
    "workflows",
    "conversations",
    "workbench",
    "model-choice",
  ]) {
    const source = readFileSync(join(root, `src/service/${name}.ts`), "utf8");
    expect(source).not.toMatch(
      /(?:task-actions|scheduler|history\/writer)\.ts/,
    );
  }
  const coordination = readFileSync(
    join(root, "src/service/coordination.ts"),
    "utf8",
  );
  expect(coordination).not.toContain("task-store.ts");
});
it("keeps production sources typed without hand-written .d.mts shims or dead web modules", () => {
  const srcFiles = walkFiles(join(root, "src")).map((p) =>
    relative(root, p).replaceAll("\\", "/"),
  );
  const webFiles = walkFiles(join(root, "web/src")).map((p) =>
    relative(root, p).replaceAll("\\", "/"),
  );
  expect(srcFiles.filter((p) => p.endsWith(".d.mts"))).toEqual([]);
  expect(webFiles.filter((p) => p.endsWith(".d.mts"))).toEqual([]);
  expect(webFiles.filter((p) => p.endsWith(".mjs"))).toEqual([]);
  expect(srcFiles.filter((p) => p.endsWith(".mjs")).sort()).toEqual([
    "src/cadence-service.mjs",
    "src/model-preview.mjs",
    "src/operator-cli.mjs",
    "src/sdk-worker.mjs",
    "src/service-cli.mjs",
    "src/service-host.mjs",
    "src/session-rename.mjs",
    "src/setup-lsp.mjs",
  ]);
  const reachable = new Set<string>();
  const visitWeb = (file: string) => {
    const rel = relative(root, file).replaceAll("\\", "/");
    if (reachable.has(rel) || !rel.startsWith("web/src/")) return;
    reachable.add(rel);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const follow = (node: ts.Expression | undefined) => {
      if (!node || !ts.isStringLiteral(node) || !node.text.startsWith("."))
        return;
      const base = resolve(dirname(file), node.text);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
        if (existsSync(candidate) && /\.(?:ts|tsx)$/.test(candidate)) {
          visitWeb(candidate);
          return;
        }
      }
    };
    const walkNode = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        follow(node.moduleSpecifier);
      else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      )
        follow(node.arguments[0]);
      ts.forEachChild(node, walkNode);
    };
    walkNode(source);
  };
  visitWeb(join(root, "web/src/main.tsx"));
  const unreachable = webFiles
    .filter((p) => /\.(?:ts|tsx)$/.test(p) && !reachable.has(p))
    .sort();
  expect(unreachable).toEqual([]);
});
it("full emitted dependency, embedded vendor, font and notice policy is exact, not a root MIT assertion", () => {
  expect(auditNotices(root)).toMatchObject({
    families: 103,
    notices: 127,
    fonts: 20,
  });
  expect(() => auditNotices(root, [])).toThrow("bundled-notice-drift");
  const notices = readFileSync(join(root, "licenses/bundled-web.txt"), "utf8");
  for (const text of [
    "SIL OPEN FONT LICENSE",
    "Reserved Font Name KaTeX",
    "Feather",
    "Apache License",
    "Redistribution and use",
  ])
    expect(notices).toContain(text);
});
it("reuse provenance pins every current adaptation and integration body, including builders and tests", () => {
  const policy = JSON.parse(
    readFileSync(join(root, "provenance/webui-reuse.json"), "utf8"),
  );
  for (const [name, expected] of Object.entries(policy.destinations)) {
    const actual = createHash("sha256")
      .update(readFileSync(join(root, name)))
      .digest("hex");
    expect(actual, name).toBe(expected);
  }
  for (const group of policy.groups) {
    for (const name of group.destinations)
      expect(Object.hasOwn(policy.destinations, name), name).toBe(true);
    for (const name of group.sources)
      expect(policy.sources[name], name).toMatch(/^[0-9a-f]{64}$/);
  }
  for (const name of policy.newIntegrationFiles)
    expect(Object.hasOwn(policy.destinations, name), name).toBe(true);
});
it("one fast development/release gate keeps static, unit, web and real-pack checks without a browser or full lane", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(pkg.scripts.verify).toBe("node scripts/verify.mjs");
  for (const retired of [
    "verify:full",
    "test:slow",
    "test:browser",
    "test:web:assets-browser",
  ])
    expect(pkg.scripts[retired]).toBeUndefined();
  for (const command of ["test", "test:target", "test:service"])
    expect(pkg.scripts[command]).toContain("--tags-filter=!slow");
  const verify = readFileSync(join(root, "scripts/verify.mjs"), "utf8");
  for (const stage of [
    '"scripts/check-syntax.mjs"',
    '"scripts/build-operator.mjs"',
    '"scripts/build-service.mjs"',
    'tsc("root", "--noEmit")',
    '"web/tsconfig.json"',
    '"scripts/build-web.mjs"',
    '[bin("biome"), "check", "--diagnostic-level=error", "."]',
    '[bin("rumdl"), "check", "."]',
    '"scripts/check-agents.mjs"',
    '"--tags-filter=!slow"',
    '"web/vitest.config.ts"',
    '"scripts/pack-check.mjs"',
  ])
    expect(verify).toContain(stage);
  expect(verify).toContain("Promise.all(gate)");
  expect(verify).not.toMatch(/--full|--tags-filter=slow|browser\.config/);
  expect(pkg.devDependencies["playwright-core"]).toBeUndefined();
  expect(existsSync(join(root, "web/browser.config.ts"))).toBe(false);
  expect(
    readdirSync(join(root, "test/web")).filter((name) =>
      name.endsWith(".e2e.mjs"),
    ),
  ).toEqual([]);
  // npm 12 and Bun skip dependency install scripts by default; none ship.
  for (const hook of ["preinstall", "install", "postinstall", "prepare"])
    expect(pkg.scripts[hook]).toBeUndefined();
});
it("typecheck and lint scripts keep caches out of checkouts and worktrees", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(pkg.scripts.check).not.toContain(".cache/tsc");
  expect(pkg.scripts["check:web"]).not.toContain(".cache/tsc");
  const rumdlConfig = readFileSync(join(root, ".rumdl.toml"), "utf8");
  expect(rumdlConfig).toMatch(/^\s*cache\s*=\s*false\b/mu);
  const privateTemp = mkdtempSync(join(tmpdir(), "tsc-check-"));
  const isolated = tscArgs(root, "web", ["-p", "web/tsconfig.json"], {
    TMPDIR: privateTemp,
    TEMP: privateTemp,
    TMP: privateTemp,
  });
  expect(isolated).toContain("--incremental");
  expect(isolated).toContain(join(privateTemp, "tsc", "web.tsbuildinfo"));
  expect(tscArgs(root, "web", ["-p", "web/tsconfig.json"], {})).toEqual([
    "-p",
    "web/tsconfig.json",
  ]);
});
