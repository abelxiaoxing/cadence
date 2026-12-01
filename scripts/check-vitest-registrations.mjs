// An independent, opt-in check for an exact-plan agreement that freezes the
// existing Vitest registrations. Run the verifier from a trusted copy, with
// cwd set to the candidate. Both inputs are immutable Git trees; no suite is
// executed, and a newly added regression does not change the baseline.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const printer = ts.createPrinter({ removeComments: true });
const roots = new Set(["it", "test", "describe", "suite"]);
function root(expression) {
  let part = expression;
  while (
    ts.isPropertyAccessExpression(part) ||
    ts.isCallExpression(part) ||
    ts.isTaggedTemplateExpression(part)
  )
    part = ts.isTaggedTemplateExpression(part) ? part.tag : part.expression;
  return ts.isIdentifier(part) ? part.text : null;
}
function registrations(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  if (file.parseDiagnostics.length) throw Error(`Cannot parse ${path}`);
  const shape = (node) => printer.printNode(ts.EmitHint.Expression, node, file);
  const rows = new Map();
  function visit(node, parents) {
    if (ts.isCallExpression(node) && roots.has(root(node.expression))) {
      const [title, ...args] = node.arguments;
      // Only the outer registration, not it.each(table) itself.
      if (
        title &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      ) {
        const name = ts.isStringLiteralLike(title) ? title.text : shape(title);
        const fn = shape(node.expression);
        const options = args.map((arg) =>
          ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)
            ? "<body>"
            : shape(arg),
        );
        const key = JSON.stringify([parents, name, fn, options]);
        rows.set(key, (rows.get(key) ?? 0) + 1);
        if (["describe", "suite"].includes(root(node.expression)))
          parents = [...parents, name];
      }
    }
    ts.forEachChild(node, (child) => visit(child, parents));
  }
  visit(file, []);
  return rows;
}

export function changedRegistrations(path, before, after) {
  const issues = [];
  if (
    !/^\/\/ @module-tag slow\r?$/m.test(before) &&
    /^\/\/ @module-tag slow\r?$/m.test(after)
  )
    issues.push(`${path}: added slow module tag`);
  const old = registrations(path, before),
    current = registrations(path, after);
  for (const [key, count] of old) {
    if ((current.get(key) ?? 0) < count)
      issues.push(`${path}: removed or changed existing registration ${key}`);
  }
  for (const [key, count] of current) {
    if (count > (old.get(key) ?? 0) && /\.only\b/u.test(JSON.parse(key)[2]))
      issues.push(`${path}: added focused registration ${key}`);
  }
  return issues;
}

export function auditVitestRegistrations(cwd, base) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base))
    throw Error("Expected an explicit full baseline Git OID");
  const git = (...args) =>
    execFileSync("git", ["--no-replace-objects", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  const tip = git("rev-parse", "--verify", "HEAD^{commit}").trim();
  const paths = git(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--name-status",
    "-z",
    base,
    tip,
    "--",
    "test",
    "vitest.config.ts",
    "web/vitest.config.ts",
    "scripts/verify.mjs",
  ).split("\0");
  const issues = [];
  for (let i = 0; i < paths.length - 1; i += 2) {
    const status = paths[i],
      path = paths[i + 1];
    if (!path.startsWith("test/")) {
      issues.push(`${path}: verification entry changed`);
      continue;
    }
    if (!/\.test\.[cm]?[jt]sx?$/u.test(path)) continue;
    if (!["A", "M", "D"].includes(status)) {
      issues.push(`${path}: unexpected change ${status}`);
      continue;
    }
    issues.push(
      ...changedRegistrations(
        path,
        status === "A" ? "" : git("show", `${base}:${path}`),
        status === "D" ? "" : git("show", `${tip}:${path}`),
      ),
    );
  }
  return { base, tip, issues };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const r = auditVitestRegistrations(process.cwd(), process.argv[2] ?? "");
  console.log(JSON.stringify(r));
  if (r.issues.length) process.exitCode = 1;
}
