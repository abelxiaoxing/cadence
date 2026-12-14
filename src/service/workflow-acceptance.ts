/** Owner-held acceptance inputs. A command receipt never attests a named test. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { routeAssertion, routeConfig } from "../route-session.ts";
import {
  type AcceptanceKind,
  at,
  deliveryOutcomes,
  entries,
  fields,
  issue,
  type WorkflowPlan,
  words,
  workflowBoundary,
  workflowCovers,
  workflowPath,
} from "./contracts/workflow.ts";

export interface RequiredProbe {
  /** Null identifies an integrated behavior. */
  task: string | null;
  /** Stable addresses in the immutable agreement, not mutable assignment IDs. */
  outcomes?: string[];
  expectation: string;
  /** Exact runner configuration, scripts and fixtures the probe depends on. */
  inputs: string[];
  /** An approved fast command, or a named suite/case run by the installed Vitest. */
  check?: string;
  runner?: "node" | "vitest" | "project";
  file?: string;
  name?: string;
  config?: string;
  /** Expected assertion diagnostic for a new behavior. Omit for a green baseline. */
  red?: string;
}

function requiredPath(value: unknown, path: string) {
  const name = at(path, () => workflowPath(value, true));
  if (
    !workflowBoundary(name) ||
    !/^[\w./@ +\-[\]]+$/u.test(name) ||
    name.startsWith("-")
  )
    return issue(path, "use a literal repository-relative test input path");
  return name;
}

export function isTypeScriptConfig(path: string) {
  return /(?:^|\/)tsconfig(?:\.[\w.-]+)?\.json$/u.test(path);
}

export function decodeRequired(
  value: unknown,
  tasks: readonly string[],
): RequiredProbe[] {
  const probes = entries<RequiredProbe>("required", value, 32, (raw, path) => {
    const project = record(raw) && raw.runner === "project";
    const command = !project && Object.hasOwn(raw ?? {}, "check");
    const row = fields(
      path,
      raw,
      [
        "task",
        "expectation",
        "inputs",
        ...(command ? ["check"] : project ? ["file", "check"] : ["file"]),
      ],
      command ? ["outcomes"] : ["name", "config", "red", "runner", "outcomes"],
    );
    const task =
      row.task === null ? null : words(path + ".task", row.task, 48, true);
    if (task !== null && !tasks.includes(task))
      issue(
        path + ".task",
        "name a planned assignment or use null for overall acceptance",
      );
    if (
      row.runner !== undefined &&
      !project &&
      row.runner !== "node" &&
      row.runner !== "vitest"
    )
      issue(
        path + ".runner",
        "choose node, vitest, or project with a report-producing approved check",
      );
    const inputs = entries(path + ".inputs", row.inputs, 32, requiredPath);
    const configured = routeConfig(row.config, path + ".config");
    let config = configured && requiredPath(configured, path + ".config");
    if (project && config)
      issue(path + ".config", "list project runner inputs in inputs");
    if (row.runner === "node" && config) {
      // Node's native TS stripping does not consume a project config. A
      // declared tsconfig is still an immutable input, not a CLI flag.
      if (!isTypeScriptConfig(config))
        issue(
          path + ".config",
          "only Vitest takes a runner config. Use null for node:test and list immutable helpers in inputs",
        );
      if (!inputs.includes(config)) {
        if (inputs.length >= 32)
          issue(
            path + ".inputs",
            "at most 32 inputs including the TypeScript config",
          );
        inputs.push(config);
      }
      config = undefined;
    }
    if (
      !command &&
      !project &&
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(
        requiredPath(row.file, path + ".file"),
      )
    )
      issue(
        path + ".file",
        "node and vitest require a JS/TS test or spec file. For another language keep the test path, set runner to project and check to the approved fast command that writes CADENCE_CASE_REPORT.",
      );
    if (
      !command &&
      requiredPath(row.file, path + ".file").startsWith(".cadence/")
    )
      issue(path + ".file", "the knowledge store is managed independently");
    const outcomes =
      row.outcomes === undefined
        ? undefined
        : entries(path + ".outcomes", row.outcomes, 32, (v, p) =>
            words(p, v, 3, true),
          );
    if (
      outcomes &&
      (!outcomes.length || new Set(outcomes).size !== outcomes.length)
    )
      issue(path + ".outcomes", "supply distinct result IDs");
    const red = routeAssertion(row.red, `${path}.red`);
    return {
      task,
      ...(outcomes ? { outcomes } : {}),
      expectation: words(path + ".expectation", row.expectation, 1024, true),
      inputs,
      ...(command
        ? { check: words(path + ".check", row.check, 128, true) }
        : {
            ...(project
              ? { check: words(path + ".check", row.check, 128, true) }
              : {}),
            ...(row.runner === undefined
              ? {}
              : { runner: row.runner as RequiredProbe["runner"] }),
            file: requiredPath(row.file, path + ".file"),
            ...(row.name === undefined
              ? {}
              : { name: words(path + ".name", row.name, 512, true) }),
            ...(config ? { config } : {}),
            ...(red === undefined ? {} : { red }),
          }),
    };
  });
  // A single task can use the integrated probes without asking the model
  // to repeat them. Both obligations are still fixed before implementation.
  if (
    tasks.length === 1 &&
    probes.length &&
    probes.every((p) => p.task === null) &&
    probes.length <= 16
  )
    probes.push(...probes.map((p) => ({ ...p, task: tasks[0] })));
  const covered = new Set(probes.map((p) => p.task));
  if (!covered.has(null))
    issue(
      "required",
      "identify the combined behavior through its real entry point (task:null)",
    );
  const missing = tasks.filter((task) => !covered.has(task));
  if (missing.length)
    issue(
      "required",
      `missing acceptance for ${missing.join(", ")}; submit all task and integrated rows together`,
    );
  if (tasks.length > 1) {
    // Report the entire collision set in one correction, not one retry per test.
    const caseKey = (p: RequiredProbe) => JSON.stringify([p.file, p.name]);
    const assignmentCases = new Set(
      probes.filter((p) => p.task !== null && p.file).map(caseKey),
    );
    const reused = probes.flatMap((probe, i) =>
      probe.task === null &&
      probe.file &&
      probe.name &&
      assignmentCases.has(caseKey(probe))
        ? [`required[${i}]`]
        : [],
    );
    if (reused.length)
      issue(
        reused.join(", "),
        "use independent integrated cases (task:null) through the combined entry point. Each file + name pair here repeats an assignment case. Keep the task rows and all approved outcomes; resubmit the complete route.",
      );
  }
  return probes;
}

/** Compile once before dispatch. A route may change assignments but never this coverage. */
export function bindOutcomes(
  plan: WorkflowPlan,
  probes: RequiredProbe[],
  drafting = false,
): RequiredProbe[] {
  const approved = deliveryOutcomes(plan);
  const bound = probes.map((probe, i) => {
    const outcomes = probe.outcomes ?? (approved.length === 1 ? ["O1"] : []);
    if (
      !outcomes.length ||
      outcomes.some((id) => !approved.some((o) => o.id === id))
    )
      issue(
        `required[${i}].outcomes`,
        `reference approved results: ${approved.map((o) => o.id).join(", ")}`,
      );
    return { ...probe, outcomes };
  });
  const claimed = new Set<string>();
  if (!drafting && bound.some((p) => p.file && !p.name))
    issue(
      "required.name",
      "supply the actual registered name before freezing acceptance",
    );
  for (const [i, row] of bound.entries()) {
    const key = JSON.stringify([
      row.task,
      row.check,
      row.runner ?? "vitest",
      row.file,
      row.config,
      row.name ?? (drafting ? i : null),
    ]);
    if (claimed.has(key))
      issue(
        `required[${i}]`,
        "duplicate case or command for the same task; list all of its outcomes in one row",
      );
    claimed.add(key);
  }
  const missing: Record<AcceptanceKind, string[]> = {
    behavior: [],
    preserve: [],
    command: [],
  };
  for (const { id, kind } of approved) {
    const overall = bound.filter(
      (p) => p.task === null && p.outcomes.includes(id),
    );
    if (
      !overall.some((p) =>
        kind === "command"
          ? !!p.check && !p.file
          : !!p.file &&
            ((drafting && !p.name) || (kind === "preserve" ? !p.red : !!p.red)),
      )
    )
      missing[kind].push(id);
    if (kind !== "command" && overall.some((p) => p.check && !p.file))
      issue(
        "required.outcomes",
        `${id}: use named cases for the integrated behavior. The owner runs the authorized repository gates after implementation.`,
      );
  }
  const corrections = [
    missing.behavior.length &&
      `${missing.behavior.join(", ")}: use a named integrated test with red set to a nonempty expected assertion message substring`,
    missing.preserve.length &&
      `${missing.preserve.join(", ")}: use a passing named integrated case without red (omit or set null)`,
    missing.command.length &&
      `${missing.command.join(", ")}: name an approved focused command`,
  ].filter(Boolean);
  if (corrections.length)
    issue("required.outcomes", `for task:null, ${corrections.join("; ")}`);
  return bound;
}

export function immutablePaths(probes: readonly RequiredProbe[]): string[] {
  return [
    ...new Set(
      probes.flatMap((p) => [
        ...p.inputs,
        ...(p.file ? [p.file] : []),
        ...(p.config ? [p.config] : []),
      ]),
    ),
  ];
}
export function conflictingInput(
  paths: readonly string[],
  writes: readonly string[],
) {
  return paths.find(
    (path) =>
      workflowCovers(writes, path) ||
      writes.some((w) => workflowCovers([path], w)),
  );
}

export function freezeInputs(
  cwd: string,
  paths: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    [...new Set(paths)].sort().map((path) => {
      requiredPath(path, "required.inputs");
      const file = resolve(cwd, path);
      if (realpathSync(file) !== file || !lstatSync(file).isFile())
        throw new Error("Required input is not a plain file: " + path);
      return [
        path,
        createHash("sha256").update(readFileSync(file)).digest("hex"),
      ];
    }),
  );
}

/** Resolve only within a real dependency directory or a private copy whose
 * link identity the workspace owner has just confirmed. Never use this for
 * test sources, fixtures, or arbitrary checkout inputs. */
export function dependencyEntry(
  cwd: string,
  root: string,
  file: string,
  confirmed: readonly string[],
) {
  const dir = join(cwd, root);
  const base = realpathSync(dir);
  const resolved = realpathSync(join(cwd, file));
  const inside = relative(base, resolved);
  if (
    (base !== dir && !confirmed.includes(root)) ||
    !inside ||
    inside.startsWith("..") ||
    isAbsolute(inside) ||
    !lstatSync(resolved).isFile()
  )
    throw new AcceptanceInputError("Invalid installed runner entry: " + file);
  return resolved;
}

/** Discover conventional runner configuration and literal local command entry
 * points. Indirect helpers and fixtures are named by the route in inputs. */
export function runnerInputs(
  cwd: string,
  project: string,
  commands: readonly string[],
  probes: readonly RequiredProbe[],
  confirmed: readonly string[] = [],
) {
  const files: Record<string, string> = {};
  const paths = new Set<string>(),
    scripts: Record<string, string> = {},
    wiring: Record<string, string> = {};
  const enqueue = (file: string) => {
    if (!workflowBoundary(file)) return;
    const stat = lstatSync(join(cwd, file), { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile())
      throw new AcceptanceInputError(
        "Required runner entry is not a plain file: " + file,
      );
    const link = confirmed.find((root) => file.startsWith(root + "/"));
    if (link) {
      const entry = dependencyEntry(cwd, link, file, confirmed);
      files[file] = createHash("sha256")
        .update(readFileSync(entry))
        .digest("hex");
    } else paths.add(file);
  };
  const queue = [...commands],
    seen = new Set<string>();
  const manifest = posix.join(project, "package.json");
  while (queue.length) {
    const command = queue.pop()!;
    if (seen.has(command)) continue;
    seen.add(command);
    for (const part of command.split(/&&|\|\||[;\n]/u)) {
      const invocation = part
        .trim()
        .match(
          /^(?:(?:node|sh|bash|bun|python3?)\s+)?((?:\.\/)?[\w./-]+\.(?:[cm]?[jt]s|sh|py))(?:\s|$)/u,
        );
      if (invocation) enqueue(posix.join(project, invocation[1]));
      const run = part
        .trim()
        .match(/^(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?([\w:.@-]+)(?:\s|$)/u);
      if (!run || !existsSync(join(cwd, manifest))) continue;
      const path = join(cwd, manifest);
      if (realpathSync(path) !== path)
        throw new AcceptanceInputError(
          "Manifest is not a plain checkout file: " + manifest,
        );
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      for (const key of [run[1], "pre" + run[1], "post" + run[1]]) {
        const script = pkg.scripts?.[key];
        if (typeof script === "string") {
          // For a simple Node entry, insignificant spacing and an explicit
          // ./ still execute the same file with exactly the same arguments.
          // Everything else, including flags and shell operators, stays exact.
          const direct =
            /^[ \t]*node[ \t]+(?:\.\/)?([\w-][\w./-]*\.[cm]?js)[ \t]*$/u.exec(
              script,
            );
          const equivalent =
            direct &&
            workflowBoundary(direct[1]) &&
            lstatSync(join(cwd, project, direct[1]), {
              throwIfNoEntry: false,
            })?.isFile();
          scripts[key] = createHash("sha256")
            .update(equivalent ? "node " + direct[1] : script)
            .digest("hex");
          wiring[key] = createHash("sha256").update(script).digest("hex");
          queue.push(script);
        }
      }
    }
  }
  const nativeEntries: Record<string, string> = {};
  if (probes.some((p) => p.file && (p.runner ?? "vitest") === "vitest")) {
    for (const name of [
      "vitest/vitest.mjs",
      "vitest/dist/cli.js",
      "vitest/package.json",
    ]) {
      const file = "node_modules/" + name;
      nativeEntries[name] =
        files[file] ??
        createHash("sha256")
          .update(
            readFileSync(dependencyEntry(cwd, "node_modules", file, confirmed)),
          )
          .digest("hex");
    }
  }
  for (const probe of probes) {
    if (!probe.file || (probe.runner ?? "vitest") !== "vitest") continue;
    if (!probe.config)
      for (const base of ["vite", "vitest"])
        for (const ext of ["ts", "mts", "cts", "mjs", "js", "cjs"])
          enqueue(base + ".config." + ext);
  }
  return {
    node: process.version,
    nativeEntries,
    scripts,
    wiring,
    files: { ...freezeInputs(cwd, [...paths]), ...files },
  };
}

export class AcceptanceInputError extends Error {}

export function assertInputs(cwd: string, pinned: Record<string, string>) {
  let current: Record<string, string>;
  try {
    current = freezeInputs(cwd, Object.keys(pinned));
  } catch (error) {
    throw new AcceptanceInputError(
      "Required input unavailable: " + String(error),
    );
  }
  for (const [path, digest] of Object.entries(pinned))
    if (current[path] !== digest)
      throw new AcceptanceInputError(
        "Required acceptance input changed: " + path,
      );
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Exact suite and full case name in the real runner's report. */
export function caseOutcome(
  report: unknown,
  cwd: string,
  item: { file: string; name: string; red?: string },
  selected: ReadonlySet<string> = new Set([item.name]),
): "red" | "passed" {
  const suites =
    record(report) && Array.isArray(report.testResults)
      ? report.testResults
      : [];
  const matches = suites
    .filter((s) => record(s) && s.name === resolve(cwd, item.file))
    .flatMap((s) =>
      Array.isArray(s.assertionResults) ? s.assertionResults : [],
    )
    .filter((a) => record(a) && a.fullName === item.name);
  const otherFailure = suites.some(
    (s) =>
      !record(s) ||
      !!s.message ||
      !Array.isArray(s.assertionResults) ||
      s.assertionResults.some(
        (other) =>
          other?.status === "failed" &&
          (s.name !== resolve(cwd, item.file) || !selected.has(other.fullName)),
      ),
  );
  if (matches.length === 1 && !otherFailure) {
    const a = matches[0];
    if (a.status === "passed") return "passed";
    if (
      a.status === "failed" &&
      item.red &&
      Array.isArray(a.failureMessages) &&
      a.failureMessages.length > 0 &&
      a.failureMessages.every(
        (m: unknown) =>
          typeof m === "string" &&
          /^AssertionError(?:\s*\[ERR_ASSERTION\])?:/u.test(m) &&
          m.split(/\n\s+at\s/u, 1)[0].includes(item.red!),
      )
    )
      return "red";
  }
  throw new Error(
    "Required case missing, skipped or lacking the expected assertion evidence: " +
      item.file +
      " / " +
      item.name,
  );
}
