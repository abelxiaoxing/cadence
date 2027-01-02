/** Workflow Git observations and exact write scopes. In-run observations spawn
 * asynchronously so a large repository never stalls the owner's event loop;
 * admission keeps a small names-only synchronous observation. Contents are
 * hashed by streaming, never buffered as a diff. No config writes. */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  gitArguments,
  gitEnvironment,
  readBounded,
  removeDirectoryTreeSafe,
  safeDirectory,
  toWindowsLongPath,
  withinWorkspace,
} from "../workspace.ts";

import { ContractError } from "./contracts/core.ts";
import {
  type DeliveryTarget,
  type WorkflowPlan,
  workflowCovers,
  workflowPath,
  workflowWrites,
} from "./contracts/workflow.ts";
import { hash } from "./private-files.ts";

/** Names-only Git output (one entry per changed path). */
const NAMES_BYTES = 64 * 1024 * 1024;
const SYNC_MS = 30_000;
const READ_MS = 120_000;
/** Larger files use a stat identity instead of a full content hash. */
const HASH_BYTES = 64 * 1024 * 1024;
const CHUNK = 1024 * 1024;

/** A refusal with an explanation; the public code stays one of ERROR_CODES. */
export class WorkflowRefusal extends ContractError {
  constructor(
    code: "conflict" | "stale" | "forbidden" | "invalid" | "unavailable",
    readonly detail: string,
  ) {
    super(code);
  }
}

export function gitRead(cwd: string, args: string[]): string {
  const r = spawnSync("git", gitArguments(args), {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
    timeout: SYNC_MS,
    maxBuffer: NAMES_BYTES,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) throw new ContractError("unavailable");
  return r.stdout;
}
/** Synchronous read where exit 1 is an answer (check-ignore), not a failure. */
export function gitAnswer(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", gitArguments(args), {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
    timeout: SYNC_MS,
    maxBuffer: NAMES_BYTES,
    windowsHide: true,
  });
  if (r.error || (r.status !== 0 && r.status !== 1))
    throw new ContractError("unavailable");
  return r.status === 0 ? r.stdout : null;
}
/** Asynchronous bounded Git read; the exit code is returned for callers that branch on it. */
export function gitRun(
  cwd: string,
  args: string[],
  timeoutMs = READ_MS,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((done, fail) => {
    const child = spawn("git", gitArguments(args), {
      cwd,
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let bytes = 0,
      broken = false;
    const timer = setTimeout(() => {
      broken = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > NAMES_BYTES) {
        broken = true;
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.once("error", () => {
      broken = true;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (broken) fail(new ContractError("unavailable"));
      else done({ code, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}
export async function gitText(
  cwd: string,
  args: string[],
  timeoutMs = READ_MS,
): Promise<string> {
  const r = await gitRun(cwd, args, timeoutMs);
  if (r.code !== 0) throw new ContractError("unavailable");
  return r.stdout;
}
export async function gitHead(cwd: string): Promise<string> {
  return (await gitText(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
}
/** Either directory containing the other: worktrees never nest with the checkout. */
export function nested(a: string, b: string): boolean {
  return withinWorkspace(a, b) || withinWorkspace(b, a);
}
export function safeWorkflowFile(cwd: string, name: string): string {
  workflowPath(name);
  const p = resolve(cwd, name);
  if (!withinWorkspace(cwd, p)) throw new ContractError("forbidden");
  safeDirectory(dirname(p));
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1)
      throw new ContractError("forbidden");
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
  return p;
}
/** Validate a repository directory and every ancestor without probing a child filename. */
export function safeWorkflowDirectory(
  cwd: string,
  name: string,
  requireExists = true,
): string {
  workflowPath(name);
  const p = resolve(cwd, name);
  if (!withinWorkspace(cwd, p)) throw new ContractError("forbidden");
  if (!safeDirectory(p) && requireExists) throw new ContractError("forbidden");
  return p;
}
/** A declared target may be an absent path, a regular file or a directory scope. */
function declaredTarget(cwd: string, name: string): void {
  workflowPath(name);
  const p = resolve(cwd, name);
  if (!withinWorkspace(cwd, p)) throw new ContractError("forbidden");
  safeDirectory(dirname(p));
  try {
    const st = lstatSync(p);
    if (
      st.isSymbolicLink() ||
      (!st.isFile() && !st.isDirectory()) ||
      (st.isFile() && st.nlink !== 1)
    )
      throw new ContractError("forbidden");
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
}
const absent = (e: unknown) =>
  e instanceof Error &&
  "code" in e &&
  (e.code === "ENOENT" || e.code === "ENOTDIR");
/** Directory scopes are observed by content, bounded: a larger tree must be
 * declared through narrower paths. Nested repositories are not traversed. */
const DIRECTORY_ENTRIES = 20_000;
/** Inside a directory scope larger files use a stat identity. */
const DIRECTORY_HASH_BYTES = 1024 * 1024;
function quickIdentity(st: Stats, hashBytes: number): string | undefined {
  if (!st.isFile()) return `special:${st.mode}`;
  if (st.size > hashBytes)
    return `stat:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  return undefined;
}
function fileIdentity(p: string, st: Stats, hashBytes: number): string | null {
  if (st.isSymbolicLink()) return `link:${hash(readlinkSync(p))}`;
  const quick = quickIdentity(st, hashBytes);
  if (quick) return quick;
  let fd: number;
  try {
    fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (absent(e)) return null;
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new ContractError("stale");
    const digest = createHash("sha256"),
      buffer = Buffer.alloc(CHUNK);
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer))
      digest.update(buffer.subarray(0, n));
    return `sha256:${digest.digest("hex")}`;
  } finally {
    closeSync(fd);
  }
}
async function fileIdentityAsync(
  p: string,
  st: Stats,
  hashBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  if (st.isSymbolicLink()) return `link:${hash(await readlink(p))}`;
  const quick = quickIdentity(st, hashBytes);
  if (quick) return quick;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      p,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (e) {
    if (absent(e)) return null;
    throw e;
  }
  try {
    const before = await handle.stat();
    const same = (a: Stats, b: Stats) =>
      a.isFile() &&
      b.isFile() &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      a.ctimeMs === b.ctimeMs;
    if (!same(st, before)) throw new ContractError("stale");
    const digest = createHash("sha256"),
      buffer = Buffer.alloc(CHUNK);
    let remaining = before.size;
    while (remaining > 0) {
      if (signal?.aborted) throw new ContractError("stale");
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(CHUNK, remaining),
        null,
      );
      if (!bytesRead) throw new ContractError("stale");
      digest.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    if (!same(before, await handle.stat()) || !same(before, await lstat(p)))
      throw new ContractError("stale");
    return `sha256:${digest.digest("hex")}`;
  } finally {
    await handle.close();
  }
}
const tooLarge = (name: string) =>
  new WorkflowRefusal(
    "invalid",
    `Declared directory ${name} has more than ${DIRECTORY_ENTRIES} entries; declare narrower write paths.`,
  );
function directoryIdentity(root: string, name: string): string {
  const rows: string[] = [];
  let count = 0;
  const visit = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory).sort()) {
      if (entry === ".git") continue;
      if (++count > DIRECTORY_ENTRIES) throw tooLarge(name);
      const full = join(directory, entry),
        relative = `${prefix}${entry}`;
      const st = lstatSync(full);
      if (st.isDirectory()) {
        rows.push(`${relative}/`);
        visit(full, `${relative}/`);
      } else
        rows.push(
          `${relative}\0${fileIdentity(full, st, DIRECTORY_HASH_BYTES)}`,
        );
    }
  };
  visit(root, "");
  return `directory:${hash(rows.join("\n"))}`;
}
async function directoryIdentityAsync(
  root: string,
  name: string,
  contentOnly = false,
  signal?: AbortSignal,
): Promise<string> {
  const rows: string[] = [];
  let count = 0;
  const visit = async (directory: string, prefix: string) => {
    for (const entry of (await readdir(directory)).sort()) {
      if (signal?.aborted) throw new ContractError("stale");
      if (entry === ".git") continue;
      if (++count > DIRECTORY_ENTRIES) throw tooLarge(name);
      const full = join(directory, entry),
        relative = `${prefix}${entry}`;
      const st = await lstat(full);
      if (st.isDirectory()) {
        rows.push(`${relative}/`);
        await visit(full, `${relative}/`);
      } else
        rows.push(
          `${relative}\0${await fileIdentityAsync(full, st, contentOnly ? Infinity : DIRECTORY_HASH_BYTES, signal)}`,
        );
    }
  };
  await visit(root, "");
  return `directory:${hash(rows.join("\n"))}`;
}
/** Streaming content identity: no size ceiling makes a target unplannable.
 * A directory's identity covers its contents unless `walk` is false (a Git
 * scope pinned by HEAD plus the dirty check needs no tree walk). */
export function pathIdentity(
  cwd: string,
  name: string,
  walk = true,
): string | null {
  const p = resolve(cwd, name);
  if (!withinWorkspace(cwd, p)) throw new ContractError("forbidden");
  let st: Stats;
  try {
    st = lstatSync(p);
  } catch (e) {
    if (absent(e)) return null;
    throw e;
  }
  if (st.isDirectory()) return walk ? directoryIdentity(p, name) : "directory";
  return fileIdentity(p, st, HASH_BYTES);
}
export async function pathIdentityAsync(
  cwd: string,
  name: string,
  contentOnly = false,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) throw new ContractError("stale");
  const p = resolve(cwd, name);
  if (!withinWorkspace(cwd, p)) throw new ContractError("forbidden");
  let st: Stats;
  try {
    st = await lstat(p);
  } catch (e) {
    if (absent(e)) return null;
    throw e;
  }
  if (st.isDirectory())
    return directoryIdentityAsync(p, name, contentOnly, signal);
  return fileIdentityAsync(p, st, contentOnly ? Infinity : HASH_BYTES, signal);
}
export function contentsIdentity(cwd: string, paths: readonly string[]) {
  return hash(JSON.stringify(paths.map((p) => [p, pathIdentity(cwd, p)])));
}
export async function contentsIdentityAsync(
  cwd: string,
  paths: readonly string[],
): Promise<string> {
  const rows = [];
  for (const p of paths) rows.push([p, await pathIdentityAsync(cwd, p)]);
  return hash(JSON.stringify(rows));
}
/** Verification crosses worktrees: inode, timestamps and other placement metadata
 * cannot identify source bytes. Stream every file, retaining directory entry bounds. */
export async function sourceIdentityAsync(
  cwd: string,
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const rows = [];
  for (const p of [...new Set(paths)].sort())
    rows.push([p, await pathIdentityAsync(cwd, p, true, signal)]);
  return hash(JSON.stringify(rows));
}
const names = (s: string) => s.split("\0").filter(Boolean);
const CHANGED = [
  [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "HEAD",
    "--",
  ],
  // HEAD -> working tree alone can hide staged bytes when the worktree
  // was restored to HEAD. The commit consumes the index, not that view.
  [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "HEAD",
    "--",
  ],
  ["ls-files", "--others", "--exclude-standard", "-z"],
];
async function candidateChanges(
  cwd: string,
  ignoredUntracked: readonly string[],
) {
  const [worktree, staged, untracked] = await Promise.all(
    CHANGED.map((args) => gitText(cwd, args)),
  );
  const skip = ignoredUntracked.length ? new Set(ignoredUntracked) : null;
  const others = skip
    ? names(untracked).filter((p) => !skip.has(p))
    : names(untracked);
  return { worktree, staged, others };
}
export async function changedPaths(
  cwd: string,
  ignoredUntracked: readonly string[] = [],
): Promise<string[]> {
  const { worktree, staged, others } = await candidateChanges(
    cwd,
    ignoredUntracked,
  );
  return [...new Set([...names(worktree), ...names(staged), ...others])];
}
/** A changed path overlaps a scope when either contains the other. */
export function overlapping(
  scope: readonly string[],
  changed: readonly string[],
): string[] {
  return changed
    .filter(
      (p) =>
        workflowCovers(scope, p) || scope.some((q) => q.startsWith(`${p}/`)),
    )
    .sort();
}
const list = (paths: readonly string[]) =>
  `${paths.slice(0, 32).join(", ")}${paths.length > 32 ? ` and ${paths.length - 32} more` : ""}`;
const INDEX_FLAGS = ["ls-files", "-v", "-z"];
/** assume-unchanged/skip-worktree can hide real bytes even from git status. */
function indexHidden(output: string): string[] {
  return names(output)
    .filter((row) => row.startsWith("S ") || /^[a-z] /u.test(row))
    .map((row) => row.slice(2));
}
function assertVisibleIndex(paths: string[]): void {
  if (paths.length)
    throw new WorkflowRefusal(
      "conflict",
      `Git index flags hide these paths: ${list(paths)}. Correct them explicitly; Cadence never clears flags or assumes hidden contents are clean.`,
    );
}
export async function assertWorkflowScope(
  cwd: string,
  allowed: readonly string[],
  ignoredUntracked: readonly string[] = [],
): Promise<string[]> {
  assertVisibleIndex(indexHidden(await gitText(cwd, INDEX_FLAGS)));
  const changes = await changedPaths(cwd, ignoredUntracked);
  const outside = changes.filter((name) => !workflowCovers(allowed, name));
  if (outside.length)
    throw new WorkflowRefusal(
      "forbidden",
      `Changes outside the approved write scope were preserved, not committed: ${list(outside.sort())}`,
    );
  for (const name of changes) safeWorkflowFile(cwd, name);
  return changes;
}
/** A task commit must extend its observed baseline and contain only its scope. */
export async function assertWorkflowCommit(
  cwd: string,
  before: string,
  commit: string,
  allowed: readonly string[],
): Promise<string[]> {
  if (
    (await gitText(cwd, ["show", "-s", "--format=%P", commit])).trim() !==
    before
  )
    throw new ContractError("stale");
  const changed = await committedPaths(cwd, before, commit);
  const outside = changed.filter((name) => !workflowCovers(allowed, name));
  if (outside.length)
    throw new WorkflowRefusal(
      "forbidden",
      `Commit contains files outside the approved scope: ${list(outside)}`,
    );
  for (const name of changed) safeWorkflowFile(cwd, name);
  return changed;
}
export async function committedPaths(
  cwd: string,
  from: string,
  to: string,
): Promise<string[]> {
  return names(
    await gitText(cwd, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      from,
      to,
      "--",
    ]),
  ).sort();
}
/** Canonical shared repository plus filesystem incarnation; linked checkouts
 * must not be mistaken for independent ref namespaces. */
export function repositoryIdentity(cwd: string): {
  repository: string;
  repositoryIdentity: string;
} {
  const repository = realpathSync(
    resolve(
      cwd,
      gitRead(cwd, ["rev-parse", "--git-common-dir"]).replace(/\r?\n$/u, ""),
    ),
  );
  const st = lstatSync(repository);
  if (!st.isDirectory()) throw new ContractError("stale");
  return {
    repository,
    repositoryIdentity: hash(JSON.stringify([repository, st.dev, st.ino])),
  };
}
/** The branch a delivery lands on and the commit it starts from. A Git
 * operation the user has in progress is no reason to refuse: work is isolated,
 * and a landing waits for a branch that is busy. */
export function deliveryTarget(
  cwd: string,
  source: { head: string; branch: string },
): DeliveryTarget {
  return {
    ...repositoryIdentity(cwd),
    checkoutRoot: realpathSync(cwd),
    head: source.head,
    branch: source.branch,
  };
}
export function assertRepository(target: DeliveryTarget): void {
  const actual = repositoryIdentity(target.checkoutRoot);
  if (
    actual.repository !== target.repository ||
    actual.repositoryIdentity !== target.repositoryIdentity
  )
    throw new ContractError("stale");
}
/** Includes ignored files everywhere: ordinary worktree removal deletes them. */
export async function worktreeResidue(cwd: string): Promise<string[]> {
  const residue = names(
    await gitText(cwd, [
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--ignored=traditional",
      "--no-renames",
    ]),
  )
    .map((row) => row.slice(3))
    .filter(Boolean)
    .sort();
  return [
    ...new Set([...residue, ...indexHidden(await gitText(cwd, INDEX_FLAGS))]),
  ].sort();
}
/** Committed changes need scope checks too; a clean index is not authority to
 * adopt an externally substituted integration history. */
export async function assertCommittedScope(
  cwd: string,
  base: string,
  candidate: string,
  scope: readonly string[],
): Promise<void> {
  if (
    (await gitRun(cwd, ["merge-base", "--is-ancestor", base, candidate]))
      .code !== 0
  )
    throw new ContractError("stale");
  const outside = (await committedPaths(cwd, base, candidate)).filter(
    (path) => !workflowCovers(scope, path),
  );
  if (outside.length)
    throw new WorkflowRefusal(
      "forbidden",
      `Candidate contains committed files outside the approved scope: ${list(outside)}`,
    );
}
export class CandidateAdditions extends WorkflowRefusal {}

/** A sealed candidate cannot acquire even staged-only edits during checks. */
export async function assertCandidate(
  cwd: string,
  candidate: string,
  ignoredUntracked: readonly string[] = [],
): Promise<void> {
  if ((await gitHead(cwd)) !== candidate) throw new ContractError("stale");
  assertVisibleIndex(indexHidden(await gitText(cwd, INDEX_FLAGS)));
  const { worktree, staged, others } = await candidateChanges(
    cwd,
    ignoredUntracked,
  );
  if (worktree || staged)
    throw new WorkflowRefusal(
      "forbidden",
      `Sealed candidate changed (tracked or staged): ${list([...new Set([...names(worktree), ...names(staged)])])}`,
    );
  if (others.length) {
    for (const path of others) safeWorkflowFile(cwd, path);
    throw new CandidateAdditions(
      "forbidden",
      `Untracked files appeared in the sealed candidate: ${list(others)}`,
    );
  }
}
/** Consent observation. A working-copy plan edits the checkout in place, so
 * it binds the exact bytes of its declared targets and of the project
 * guidance. A local-merge plan works in isolation from committed history and
 * follows its target branch wherever it goes, so it binds only which branch
 * that is: neither the branch's head nor anything uncommitted in the checkout
 * is an input, and neither invalidates an agreement that was shown earlier. */
export function workflowObservation(
  cwd: string,
  plan?: WorkflowPlan,
): { identity: string; head: string; branch: string } {
  const declared = plan ? workflowWrites(plan) : [];
  for (const p of declared) declaredTarget(cwd, p);
  if (plan?.delivery === "working-copy") {
    const paths = [
      ...new Set([".cadence/project.md", "AGENTS.md", ...declared]),
    ];
    // The ordinary bounded working-copy observation is additionally taken by the
    // service; this exact per-write identity refuses substituted direct targets.
    return {
      identity: hash(
        JSON.stringify(paths.map((p) => [p, pathIdentity(cwd, p, true)])),
      ),
      head: "",
      branch: "",
    };
  }
  // Refuse unsupported Git before any local-delivery observation can trigger
  // a partial clone's implicit object download. Ordinary non-Git mode is unchanged.
  gitRead(cwd, ["--no-lazy-fetch", "--version"]);
  const head = gitRead(cwd, ["rev-parse", "--verify", "HEAD"]).trim();
  const branch = gitRead(cwd, ["symbolic-ref", "HEAD"]).trim();
  if (!/^refs\/heads\//u.test(branch) || !/^[a-f0-9]{40,64}$/u.test(head))
    throw new ContractError("invalid");
  if (plan) {
    // An ignored target is never committed: its edit could only be lost with
    // the worktree. Local merge refuses it; working-copy delivery edits in place.
    if (declared.length) {
      const ignored = gitAnswer(cwd, ["check-ignore", "--", ...declared]);
      if (ignored !== null)
        throw new WorkflowRefusal(
          "invalid",
          `Declared write targets are ignored by Git and cannot be delivered by local merge: ${list(
            ((names) =>
              names.length ? names : ignored.split("\n").filter(Boolean))(
              declared.filter((p) => ignored.split("\n").includes(p)),
            ).sort(),
          )}. Use working-copy delivery or change the ignore rules.`,
        );
    }
    gitRead(cwd, ["var", "GIT_AUTHOR_IDENT"]);
    gitRead(cwd, ["var", "GIT_COMMITTER_IDENT"]);
  }
  return { head, branch, identity: hash(JSON.stringify({ branch })) };
}
async function recordSnapshotPath(
  cwd: string,
  name: string,
  paths: Map<string, string | null>,
  visitedDirs: Set<string>,
): Promise<void> {
  const clean = name.replace(/\/+$/u, "");
  const dirKey = clean === "." ? "" : clean;
  const p = resolve(cwd, clean);
  if (!withinWorkspace(cwd, p)) throw new ContractError("forbidden");
  let st: Stats;
  try {
    st = await lstat(p);
  } catch (e) {
    if (absent(e)) {
      if (dirKey && !paths.has(dirKey)) paths.set(dirKey, null);
      return;
    }
    throw e;
  }
  if (!st.isDirectory()) {
    if (!paths.has(clean))
      paths.set(clean, await fileIdentityAsync(p, st, HASH_BYTES));
    return;
  }
  if (visitedDirs.has(dirKey)) return;
  let count = 0;
  const visit = async (directory: string, prefix: string): Promise<void> => {
    visitedDirs.add(prefix);
    for (const entry of (await readdir(directory)).sort()) {
      if (entry === ".git") continue;
      if (++count > DIRECTORY_ENTRIES) throw tooLarge(name);
      const full = join(directory, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      let child: Stats;
      try {
        child = await lstat(full);
      } catch (e) {
        if (absent(e)) continue;
        throw e;
      }
      if (child.isDirectory()) {
        if (!visitedDirs.has(rel)) await visit(full, rel);
      } else if (!paths.has(rel)) {
        paths.set(rel, await fileIdentityAsync(full, child, HASH_BYTES));
      }
    }
  };
  await visit(p, dirKey);
}
/** Working-copy scope evidence: identity of every changed path plus `extra`.
 * Directories in `extra` are expanded to leaf paths so changes are attributed
 * to exact files rather than leaking ancestor directories into `delivered` or
 * falsely failing narrower scopes (such as a build output inside a scope dir).
 * Outside a Git work tree only `extra` (the declared targets) is observable. */
export async function workingSnapshot(
  cwd: string,
  extra: readonly string[],
): Promise<{ git: boolean; paths: Map<string, string | null> }> {
  let changed: string[] = [];
  const inside = await gitRun(cwd, ["rev-parse", "--is-inside-work-tree"]);
  const git = inside.code === 0 && inside.stdout.trim() === "true";
  if (git) {
    const born = await gitRun(cwd, ["rev-parse", "--verify", "HEAD"]);
    changed =
      born.code === 0
        ? await changedPaths(cwd)
        : names(
            await gitText(cwd, [
              "ls-files",
              "--cached",
              "--others",
              "--exclude-standard",
              "-z",
            ]),
          );
    changed.push(...indexHidden(await gitText(cwd, INDEX_FLAGS)));
  }
  const paths = new Map<string, string | null>();
  const visitedDirs = new Set<string>();
  for (const p of new Set([...changed, ...extra]))
    await recordSnapshotPath(cwd, p, paths, visitedDirs);
  return { git, paths };
}
export function snapshotChanges(
  before: Map<string, string | null>,
  after: Map<string, string | null>,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((p) => (before.get(p) ?? null) !== (after.get(p) ?? null))
    .sort();
}
/** Existing package dependencies must be provisioned by plan.setup, never copied implicitly. */
export async function assertWorktree(root: string, cwd: string): Promise<void> {
  if (!safeDirectory(cwd)) throw new ContractError("stale");
  const real = (p: string) => realpathSync(resolve(p));
  if (
    real((await gitText(cwd, ["rev-parse", "--show-toplevel"])).trim()) !==
    real(cwd)
  )
    throw new ContractError("stale");
  const common = async (p: string) =>
    real(
      resolve(p, (await gitText(p, ["rev-parse", "--git-common-dir"])).trim()),
    );
  if ((await common(root)) !== (await common(cwd)))
    throw new ContractError("stale");
  const marker = resolve(cwd, ".git");
  if (
    !lstatSync(marker).isFile() ||
    !(readBounded(marker, 8192)?.toString("utf8") ?? "").startsWith("gitdir: ")
  )
    throw new ContractError("stale");
}

/** Net committed + working delta against the actual candidate parent. Compare
 * disk, not a historical list of submitted paths or an intermediate index. */
function retainedQueries(base: string) {
  return [
    INDEX_FLAGS,
    ["ls-files", "--unmerged", "-z"],
    [
      "diff",
      "--name-status",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      base,
      "--",
    ],
    CHANGED[2],
  ];
}
export function retainedDelta(
  cwd: string,
  base: string,
  links: readonly string[],
) {
  return decodeRetainedDelta(
    retainedQueries(base).map((args) => gitRead(cwd, args)),
    links,
  );
}
/** A live run still owns this worktree through failure observation. */
export async function retainedDeltaAsync(
  cwd: string,
  base: string,
  links: readonly string[],
) {
  const rows = [];
  for (const args of retainedQueries(base)) rows.push(await gitText(cwd, args));
  return decodeRetainedDelta(rows, links);
}
function decodeRetainedDelta(
  [flags, unmerged, diff, others]: string[],
  links: readonly string[],
) {
  assertVisibleIndex(indexHidden(flags));
  if (unmerged)
    throw new WorkflowRefusal(
      "conflict",
      "continueFrom: unresolved index entries",
    );
  const rows = names(diff);
  const delta = new Map<string, "added" | "changed" | "deleted">();
  for (let i = 0; i < rows.length; i += 2) {
    const status = rows[i],
      path = rows[i + 1];
    if (!path || !["A", "M", "D"].includes(status))
      throw new WorkflowRefusal(
        "forbidden",
        "continueFrom: unsupported file type or conflict",
      );
    delta.set(
      path,
      status === "A" ? "added" : status === "D" ? "deleted" : "changed",
    );
  }
  for (const path of names(others)) {
    if (links.includes(path)) continue;
    if (delta.has(path))
      throw new WorkflowRefusal(
        "conflict",
        "continueFrom: ambiguous staged deletion",
      );
    delta.set(path, "added");
  }
  return delta;
}

const RECOVERABLE_WORKTREE_REMOVE =
  /filename too long|enametoolong|failed to delete|is not a working tree|permission denied|directory not empty|device or resource busy/iu;

export interface WorktreeRemoveResult {
  exitCode: number | null;
  outcome: string;
  closed: boolean;
  output: string;
  text: string;
}

/** Remove a registered Git worktree after all caller preconditions (tip,
 * residue, asset guards, link unlinking) have passed. Always attempts plain
 * `git worktree remove` first; on Windows or recoverable long-path / partial
 * deletion failures, falls back to symlink-safe extended-length directory
 * removal strictly beneath `allowedParentRoot` followed by `git worktree prune`. */
export async function removeRegisteredWorktree(options: {
  path: string;
  allowedParentRoot: string;
  force?: boolean;
  git: (args: string[]) => Promise<unknown>;
  answer: (args: string[]) => Promise<WorktreeRemoveResult>;
  onFailure?: (result: WorktreeRemoveResult) => never;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const { path, allowedParentRoot, force = false, git, answer } = options;
  const platform = options.platform ?? process.platform;
  const args = force
    ? ["worktree", "remove", "--force", path]
    : ["worktree", "remove", path];
  const result = await answer(args);
  if (
    !result.closed ||
    result.outcome === "canceled" ||
    result.outcome === "unknown" ||
    result.outcome === "timeout"
  ) {
    if (options.onFailure) options.onFailure(result);
    throw new WorkflowRefusal(
      "unavailable",
      `Worktree removal did not settle cleanly (${result.outcome}): ${result.output || result.text}`,
    );
  }
  if (result.exitCode === 0) return;
  const diagnostic = `${result.output}\n${result.text}`;
  const refusesDirtyOrLocked =
    /contains modified or untracked files|is locked/iu.test(diagnostic);
  const canFallback =
    force ||
    (!refusesDirtyOrLocked && RECOVERABLE_WORKTREE_REMOVE.test(diagnostic));
  if (!canFallback) {
    if (options.onFailure) options.onFailure(result);
    throw new WorkflowRefusal(
      "unavailable",
      `git worktree remove failed (exit ${result.exitCode ?? "null"}): ${diagnostic.trim()}`,
    );
  }
  removeDirectoryTreeSafe(path, allowedParentRoot);
  await git(["worktree", "prune"]);
  if (existsSync(toWindowsLongPath(path, platform))) {
    throw new WorkflowRefusal(
      "unavailable",
      `Worktree directory still exists after fallback removal: ${path}`,
    );
  }
}
