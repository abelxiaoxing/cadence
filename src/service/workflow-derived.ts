/** What a repository derives from its sources, and what that means when two
 * histories meet. A build step declares the paths it writes: `outputs` are
 * derived as a whole, so they are rebuilt and their bytes are never merged;
 * `refreshes` are files whose entries are source and whose values the step
 * recomputes, so only the entries are merged. Reads the repository's
 * declaration and classifies what a replay left unmerged; it runs no command
 * and changes nothing. */
import { join } from "node:path";
import { readBounded } from "../workspace.ts";
import { canonicalJson } from "./contracts/core.ts";
import {
  decodeRunnerInputs,
  decodeTestFile,
  decodeWorkflowBuilds,
  decodeWorkflowCheck,
  type WorkflowBuild,
  type WorkflowCheck,
  WorkflowInputError,
  workflowCovers,
} from "./contracts/workflow.ts";
import { WorkflowRefusal } from "./workflow-git.ts";

export interface ProjectConcurrencyConfig {
  maxWorkers?: number;
}

export interface ProjectConfig {
  checks: WorkflowCheck[];
  build?: WorkflowBuild[];
  testFile?: string[];
  testFiles?: string[];
  runnerInputs?: string[];
  concurrency?: ProjectConcurrencyConfig;
}

/** The repository's own declaration of its build steps. An agreement that
 * leaves `build` out is bound to it at admission. */
export const DERIVED_FILE = ".cadence/derived.json";
export const PROJECT_CONFIG = ".cadence/config.json";
const DERIVED_BYTES = 64 * 1024;

/** The declared build steps; none when the repository declares nothing. A
 * declaration that cannot be used is refused by naming what is wrong in it. */
export function readDerived(checkoutRoot: string): WorkflowBuild[] {
  return projectConfig(checkoutRoot).build ?? legacyBuild(checkoutRoot);
}

/** Read data only. No commands, scripts, package resolution or writes during discovery. */
export function projectConfig(root: string): ProjectConfig {
  try {
    const bytes = readBounded(join(root, PROJECT_CONFIG), DERIVED_BYTES);
    if (!bytes) return { checks: [] };
    const raw = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(bytes),
    );
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.keys(raw).some(
        (key) =>
          ![
            "checks",
            "build",
            "testFile",
            "testFiles",
            "runnerInputs",
            "concurrency",
          ].includes(key),
      )
    )
      throw new Error(
        "expected checks, testFile, testFiles, runnerInputs, concurrency and/or build",
      );
    if (
      raw.checks !== undefined &&
      (!Array.isArray(raw.checks) || raw.checks.length > 16)
    )
      throw new Error("checks must be an array of at most 16 commands");
    const checks: WorkflowCheck[] = (raw.checks ?? []).map(
      (c: unknown, i: number) => decodeWorkflowCheck(c, `checks[${i}]`, true),
    );
    if (new Set(checks.map((c) => c.name)).size !== checks.length)
      throw new Error("duplicate check name");
    let concurrency: ProjectConcurrencyConfig | undefined;
    if (raw.concurrency !== undefined) {
      if (
        !raw.concurrency ||
        typeof raw.concurrency !== "object" ||
        Array.isArray(raw.concurrency) ||
        Object.keys(raw.concurrency).some((key) => key !== "maxWorkers")
      )
        throw new Error(
          "concurrency must be an object with optional maxWorkers",
        );
      if (raw.concurrency.maxWorkers !== undefined) {
        const n = raw.concurrency.maxWorkers;
        if (
          typeof n !== "number" ||
          !Number.isSafeInteger(n) ||
          n < 1 ||
          n > 16
        )
          throw new Error(
            "concurrency.maxWorkers must be an integer between 1 and 16",
          );
        concurrency = { maxWorkers: n };
      } else {
        concurrency = {};
      }
    }
    const options: ProjectConfig = {
      checks,
      ...(raw.testFile === undefined
        ? {}
        : { testFile: decodeTestFile(raw.testFile) }),
      ...(raw.testFiles === undefined
        ? {}
        : { testFiles: decodeTestFile(raw.testFiles, "testFiles") }),
      ...(raw.runnerInputs === undefined
        ? {}
        : { runnerInputs: decodeRunnerInputs(raw.runnerInputs) }),
      ...(concurrency === undefined ? {} : { concurrency }),
    };
    if (raw.build === undefined) return options;
    if (readBounded(join(root, DERIVED_FILE), DERIVED_BYTES))
      throw new Error(
        "declare build in only one file; move the existing derived.json declaration before replacing it",
      );
    return { ...options, build: decodeWorkflowBuilds(raw.build, "build") };
  } catch (error) {
    throw new WorkflowRefusal(
      "invalid",
      `${PROJECT_CONFIG}: ${error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : "unreadable"}`,
    );
  }
}

/** Keep the repository gates as an owner-bound prefix of the agreement. */
export function projectChecks(
  { checks }: ProjectConfig,
  extra: readonly WorkflowCheck[] = [],
): WorkflowCheck[] {
  const all = [...checks];
  for (const check of extra) {
    const same = checks.find((c) => c.name === check.name);
    if (
      same &&
      (same.command !== check.command ||
        (same.tier ?? "fast") !== (check.tier ?? "fast") ||
        same.timeoutMs !== check.timeoutMs ||
        (same.scope ?? "worktree") !== (check.scope ?? "worktree") ||
        Boolean(same.exclusive) !== Boolean(check.exclusive) ||
        (same.resourceLock ?? undefined) !==
          (check.resourceLock ?? undefined) ||
        canonicalJson(same.outputAssertions ?? null) !==
          canonicalJson(check.outputAssertions ?? null))
    )
      throw new WorkflowRefusal(
        "invalid",
        `${PROJECT_CONFIG}: checks conflict with ${check.name}; add a distinct check instead`,
      );
    if (!same) {
      // Avoid appending a plain string-derived check that merely repeats a
      // repository-configured check's exact command (which would bypass its
      // configured scope/tier/timeout/outputAssertions).
      const isPlainDefault =
        (check.tier ?? "fast") === "fast" &&
        check.timeoutMs === undefined &&
        check.scope === undefined &&
        !check.exclusive &&
        check.resourceLock === undefined &&
        check.outputAssertions === undefined;
      if (
        isPlainDefault &&
        checks.some((c) => c.command.trim() === check.command.trim())
      )
        continue;
      all.push(check);
    }
  }
  return all;
}

/** Existing repositories may still declare build here. Do not rewrite their files. */
function legacyBuild(checkoutRoot: string): WorkflowBuild[] {
  const refuse = (detail: string): never => {
    throw new WorkflowRefusal("invalid", `${DERIVED_FILE}: ${detail}`);
  };
  let bytes: Buffer | undefined;
  try {
    bytes = readBounded(join(checkoutRoot, DERIVED_FILE), DERIVED_BYTES);
  } catch {
    return refuse(
      `is not a plain file of at most ${DERIVED_BYTES} bytes; pass build explicitly, or [] for none`,
    );
  }
  if (!bytes) return [];
  let declared: unknown;
  try {
    declared = JSON.parse(bytes.toString("utf8"));
  } catch {
    return refuse("is not JSON");
  }
  if (
    declared === null ||
    typeof declared !== "object" ||
    Array.isArray(declared) ||
    Object.keys(declared).some((key) => key !== "build")
  )
    return refuse('is an object with one field, "build"');
  try {
    return decodeWorkflowBuilds(
      (declared as { build?: unknown }).build,
      "build",
    );
  } catch (error) {
    if (error instanceof WorkflowInputError) return refuse(error.message);
    throw error;
  }
}

/** One path a replay left unmerged, with the blob each side has for it:
 * `base` the common ancestor, `ours` the branch, `theirs` the delivery. A side
 * that has no such file is absent. */
export interface Unmerged {
  path: string;
  base?: { mode: string; oid: string };
  ours?: { mode: string; oid: string };
  theirs?: { mode: string; oid: string };
}
const SIDES = { 1: "base", 2: "ours", 3: "theirs" } as const;
/** `git ls-files --unmerged -z`: `<mode> <oid> <stage>\t<path>` per entry. */
export function parseUnmerged(output: string): Unmerged[] {
  const paths = new Map<string, Unmerged>();
  for (const row of output.split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const [mode, oid, stage] = row.slice(0, tab).split(" ");
    const side = SIDES[Number(stage) as 1 | 2 | 3];
    const path = row.slice(tab + 1);
    if (tab < 0 || !side || !mode || !oid || !path)
      throw new Error("Unexpected unmerged index entry");
    const entry = paths.get(path) ?? { path };
    entry[side] = { mode, oid };
    paths.set(path, entry);
  }
  return [...paths.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

const REGULAR = new Set(["100644", "100755"]);
export interface Conflicts {
  /** Under a wholly derived output: the branch's version stands, and the
   * build that follows regenerates it. */
  derived: Unmerged[];
  /** A refreshed file both sides changed from a common version: merged again
   * after the declared command recomputed the values of all three. */
  refresh: Unmerged[];
  /** A regular file both sides have: Git wrote both versions into it,
   * between markers, for a worker to reconcile. */
  text: Unmerged[];
  /** Everything else (one side deleted the file, a link, a submodule): no
   * edit of marked lines settles it. */
  other: Unmerged[];
}
/** Sorts what a replay left unmerged by who can settle it. */
export function classifyConflicts(
  unmerged: readonly Unmerged[],
  builds: readonly WorkflowBuild[],
): Conflicts {
  const outputs = builds.flatMap((b) => b.outputs),
    refreshes = builds.flatMap((b) => b.refreshes ?? []);
  const result: Conflicts = { derived: [], refresh: [], text: [], other: [] };
  for (const entry of unmerged) {
    const both =
      !!entry.ours &&
      !!entry.theirs &&
      REGULAR.has(entry.ours.mode) &&
      REGULAR.has(entry.theirs.mode);
    if (workflowCovers(outputs, entry.path)) result.derived.push(entry);
    else if (!both) result.other.push(entry);
    else if (entry.base && refreshes.includes(entry.path))
      result.refresh.push(entry);
    else result.text.push(entry);
  }
  return result;
}
/** The build steps that recompute the values of `path`, in declared order. */
export function refreshers(
  builds: readonly WorkflowBuild[],
  path: string,
): WorkflowBuild[] {
  return builds.filter((b) => b.refreshes?.includes(path));
}

/** The lines Git wrote around the versions of a conflict: the start of the
 * branch's, of the common ancestor's, and the end of the delivery's. Each
 * carries a label, which keeps it apart from a `=======` a document may use
 * for its own purposes. A file is reconciled when none of them is left. */
export function conflictMarkers(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .filter((line) => /^(?:<{7}|\|{7}|>{7}) \S/u.test(line));
}
/** What a path that cannot be reconciled by editing marked lines is, said for
 * whoever decides what becomes of it. */
export function describeConflict(entry: Unmerged): string {
  const gitlink = [entry.base, entry.ours, entry.theirs].some(
    (side) => side?.mode === "160000",
  );
  if (gitlink) return `${entry.path}: a submodule pointer both sides moved`;
  if (!entry.ours)
    return `${entry.path}: deleted on the branch, changed by this delivery`;
  if (!entry.theirs)
    return `${entry.path}: changed on the branch, deleted by this delivery`;
  return `${entry.path}: not a regular file on one side (a link or a changed file type)`;
}
