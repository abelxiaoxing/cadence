/** Language-neutral acceptance: files and process observations, never model verdicts. */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { canonicalJson } from "./contracts/core.ts";
import {
  deliveryOutcomes,
  displayText,
  type FrozenTestDefect,
  type WorkflowPlan,
  type WorkflowProposal,
  workflowBoundary,
  workflowCovers,
} from "./contracts/workflow.ts";
import { hash } from "./private-files.ts";

export class AcceptanceInputError extends Error {}
export interface RecordedBaseline {
  digest: string;
  tests: string[];
  frozenFiles: Record<string, string>;
  redExcerpt: string;
  runner: ReturnType<typeof runnerInputs>;
}

export function freezeInputs(
  cwd: string,
  paths: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    [...new Set(paths)].sort().map((path) => {
      const file = resolve(cwd, path);
      if (
        !workflowBoundary(path) ||
        !lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
        realpathSync(file) !== file
      )
        throw new AcceptanceInputError(
          "Expected a plain checkout file: " + path,
        );
      return [path, hash(readFileSync(file))];
    }),
  );
}
export function assertInputs(cwd: string, pinned: Record<string, string>) {
  const current = freezeInputs(cwd, Object.keys(pinned));
  for (const [path, digest] of Object.entries(current))
    if (digest !== pinned[path])
      throw new AcceptanceInputError("Frozen input changed: " + path);
}

/** Arguments stay separate, including directory names with spaces and shell metacharacters. */
export function testArguments(
  template: readonly string[],
  file: string,
  project = "",
) {
  const local = posix.relative(project || ".", file);
  if (
    !workflowBoundary(file) ||
    !local ||
    local.startsWith("../") ||
    local.split("/").some((s) => s.startsWith("-"))
  )
    throw new AcceptanceInputError("Invalid test argument: " + file);
  const substitutions = {
    file: local,
    dir: posix.dirname(local),
    stem: posix.parse(local).name,
  };
  return template.map((arg) =>
    arg.replace(
      /\{(file|dir|stem)\}/gu,
      (_, key: keyof typeof substitutions) => substitutions[key],
    ),
  );
}

/** Tests and fixture directories are plain repository paths. No runner-specific
 * grammar or discovery. A product file named as an arbitrary test is refused. */
export const testPath = (path: string) =>
  /(?:^|\/)(?:__tests__|tests?|specs?|testing|testdata)\//iu.test(path) ||
  /(?:^|[./_-])(?:tests?|specs?)(?:[._-]|$)|(?:Test|Spec)\.[^/]+$/u.test(
    posix.basename(path),
  );
export const fixturePath = (path: string) =>
  /(?:^|\/)(?:__fixtures__|fixtures?|testdata|__snapshots__)\//iu.test(path);
const helperSupportPath = (path: string) =>
  /(?:^|\/)(?:__helpers__|helpers?|mocks?|__mocks__|stubs?|fakes?|support)\//iu.test(
    path,
  );
const testBasename = (path: string) =>
  /(?:^|[./_-])(?:tests?|specs?)(?:[._-]|$)|(?:Test|Spec)\.[^/]+$/u.test(
    posix.basename(path),
  );
/** Executable test module vs support helper/fixture under a test directory. */
export const executableTestPath = (path: string) =>
  testPath(path) &&
  !fixturePath(path) &&
  (!helperSupportPath(path) || testBasename(path));
export const focusedOrSkipped = (line: string) =>
  /\.(?:only|skip|skipIf|runIf|todo)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|\bpytest\.mark\.(?:skip|skipif|xfail)\b|@(?:unittest\.)?(?:skip|skipIf|skipUnless|Disabled|Ignore)\b/u.test(
    line,
  );

function manifestScripts(
  raw: string | undefined,
  manifest: string,
): Record<string, unknown> {
  if (raw === undefined) return {};
  try {
    const pkg = JSON.parse(raw);
    if (pkg !== null && typeof pkg === "object" && !Array.isArray(pkg))
      return pkg.scripts ?? {};
  } catch (error) {
    // Parser diagnostics may quote private manifest contents.
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new AcceptanceInputError("Invalid manifest: " + manifest);
}

export function runnerInputs(
  cwd: string,
  project: string,
  plan: WorkflowPlan,
  confirmed: readonly string[] = [],
  readPackage?: () => string | undefined,
) {
  project = project.split(sep).join("/");
  const paths = new Set([
    ".cadence/config.json",
    ".cadence/derived.json",
    ...(plan.runnerInputs ?? []),
  ]);
  const behavior = deliveryOutcomes(plan).some(
    (row) => row.kind === "behavior",
  );
  const template = plan.testFiles ?? plan.testFile;
  const queue = [
    ...[...plan.baselineChecks, ...plan.checks].map((c) => c.command),
    ...(template ? [template.join(" ")] : []),
  ];
  const seen = new Set<string>();
  // Preserve the wiring of declared commands, including their local script
  // entries. Treat missing config becoming present as a change as well.
  const scripts: Record<string, string> = {};
  const manifest = posix.join(project, "package.json");
  const loadPackage =
    readPackage ??
    (() => {
      const file = join(cwd, manifest);
      if (!existsSync(file)) return;
      if (realpathSync(file) !== file)
        throw new AcceptanceInputError("Invalid manifest: " + manifest);
      return readFileSync(file, "utf8");
    });
  let packageScripts: Record<string, unknown> | undefined;
  const enqueue = (name: string) => {
    const path = posix.join(project, name);
    if (workflowBoundary(path)) paths.add(path);
  };
  for (const arg of template ?? []) {
    if (
      !arg.includes("{") &&
      !arg.startsWith("-") &&
      !isAbsolute(arg) &&
      (arg.includes("/") || existsSync(join(cwd, project, arg)))
    )
      enqueue(arg);
  }
  // Keep the existing dedicated runner configs pinned, including absence.
  // Mixed-purpose manifests are project inputs only when explicitly bound.
  for (const name of [
    "pytest.ini",
    "jest.config.js",
    "vitest.config.ts",
    "vite.config.ts",
    "phpunit.xml",
    "tox.ini",
  ])
    enqueue(name);
  while (queue.length) {
    const command = queue.pop()!;
    if (seen.has(command)) continue;
    seen.add(command);
    for (const part of command.split(/&&|\|\||[;\n]/u)) {
      const invocation = part
        .trim()
        .match(
          /^(?:(?:node|sh|bash|bun|python3?|ruby|deno)\s+)?(?:-\S+\s+)*([\w./-]+\/[\w.-]+|[\w.-]+\.\w+)(?:\s|$)/u,
        );
      // A direct test invocation (e.g. python3 test_api.py) names the
      // regression itself. Its bytes freeze at baseline, not before authoring.
      if (
        invocation &&
        !isAbsolute(invocation[1]) &&
        !(behavior && testPath(invocation[1]))
      )
        enqueue(invocation[1]);
      const run = part
        .trim()
        .match(/^(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?([\w:.@-]+)(?:\s|$)/u);
      if (!run) continue;
      packageScripts ??= manifestScripts(loadPackage(), manifest);
      for (const key of [run[1], "pre" + run[1], "post" + run[1]]) {
        const script = packageScripts[key];
        if (typeof script === "string") {
          scripts[key] = hash(script);
          queue.push(script);
        }
      }
    }
  }
  const files: Record<string, string> = {};
  for (const path of paths) {
    const file = join(cwd, path);
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    const root =
      confirmed.find((r) => workflowCovers([r], path)) ??
      path.match(/^(.*?\bnode_modules)\//u)?.[1];
    if (!root) {
      Object.assign(files, freezeInputs(cwd, [path]));
      continue;
    }
    const dir = join(cwd, root),
      base = realpathSync(dir),
      target = realpathSync(file),
      inside = relative(base, target);
    if (
      (base !== dir && !confirmed.includes(root)) ||
      !inside ||
      inside.startsWith("..") ||
      isAbsolute(inside) ||
      !lstatSync(target).isFile()
    )
      throw new AcceptanceInputError("Invalid installed runner entry: " + path);
    files[path] = hash(readFileSync(target));
  }
  return { files, scripts, protected: [...paths].sort() };
}
export function recordBaseline(
  agreement: string,
  runner: RecordedBaseline["runner"],
  tests: string[],
  frozenFiles: Record<string, string>,
  redExcerpt: string,
): RecordedBaseline {
  const digest = hash(canonicalJson({ agreement, runner, tests, frozenFiles }));
  return { digest, runner, tests, frozenFiles, redExcerpt };
}

export function proposalDigest(
  plan: WorkflowPlan,
  delivery: WorkflowProposal["delivery"],
  roles: WorkflowProposal["roleModels"],
  continuation?: WorkflowProposal["continuation"],
) {
  // Bind what actually runs before editing. Older grants implicitly ran all
  // gates for preserve and must not silently acquire the new semantics.
  return hash(
    canonicalJson({
      plan,
      beforeEditing: plan.baselineChecks,
      ...(delivery ? { delivery } : {}),
      ...(roles ? { roleModels: roles } : {}),
      ...(continuation ? { continuation } : {}),
    }),
  );
}
/** Match all replacements against the same bytes. The wire uses LF (CR is
 * a terminal control); translate only for an unambiguously CRLF source. */
export function amendedTest(
  bytes: Buffer,
  changes: FrozenTestDefect["changes"],
): Buffer {
  const original = bytes.toString("utf8");
  if (!Buffer.from(original).equals(bytes) || original.includes("\0"))
    throw new AcceptanceInputError("Expected UTF-8 test text");
  const crlf = original.includes("\r\n");
  if (
    original.replaceAll("\r\n", "").includes("\r") ||
    (crlf && original.replaceAll("\r\n", "").includes("\n"))
  )
    throw new AcceptanceInputError("Ambiguous test line endings");
  const local = (s: string) => (crlf ? s.replaceAll("\n", "\r\n") : s);
  const edits = changes
    .map(({ oldText, newText }) => {
      displayText("oldText", oldText);
      displayText("newText", newText);
      const old = local(oldText),
        start = original.indexOf(old);
      if (start < 0 || start !== original.lastIndexOf(old))
        throw new AcceptanceInputError("oldText must match exactly once");
      return { start, end: start + old.length, value: local(newText) };
    })
    .sort((a, b) => a.start - b.start);
  let cursor = 0,
    result = "";
  for (const edit of edits) {
    if (edit.start < cursor)
      throw new AcceptanceInputError("Overlapping replacements");
    result += original.slice(cursor, edit.start) + edit.value;
    cursor = edit.end;
  }
  result += original.slice(cursor);
  if (
    !result.trim() ||
    result === original ||
    result.startsWith("\uFEFF") !== original.startsWith("\uFEFF")
  )
    throw new AcceptanceInputError("Invalid amended test");
  const previous = new Set(original.split("\n"));
  if (
    result
      .split("\n")
      .some((line) => !previous.has(line) && focusedOrSkipped(line))
  )
    throw new AcceptanceInputError("Focus/skip markers are not allowed");
  return Buffer.from(result);
}
