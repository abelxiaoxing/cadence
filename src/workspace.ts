import { gitArguments, gitEnvironment } from "./git-environment.ts";

export { gitArguments, gitEnvironment } from "./git-environment.ts";

/** Workspace identity and bounded filesystem operations, independent of task records. */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { object } from "./data-shapes.ts";
export function parseRecord(data: Buffer): unknown {
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    throw new Error("Corrupt JSON state; preserved without reset");
  }
}
export function absent(error: unknown): boolean {
  return object(error) && error.code === "ENOENT";
}
/** Reject links in every existing ancestor. Missing observation never creates paths.
 * The readonly hook inspects each existing directory synchronously, including
 * the root, before visiting its child. It must not await, mutate or retain state
 * as authority for a later call/effect. Legacy/default traversal is unchanged.
 */
export function safeDirectory(path: string, create?: boolean): boolean;
export function safeDirectory(
  path: string,
  create: false,
  inspectExisting: (path: string, stat: Stats) => void,
): boolean;
export function safeDirectory(
  path: string,
  create = false,
  inspectExisting?: (path: string, stat: Stats) => void,
): boolean {
  const full = resolve(path);
  const root = parse(full).root;
  if (inspectExisting) {
    const st = lstatSync(root);
    if (!st.isDirectory() || st.isSymbolicLink())
      throw new Error("Unsafe directory");
    inspectExisting(root, st);
  }
  let at = root;
  for (const part of full.slice(root.length).split(sep).filter(Boolean)) {
    at = join(at, part);
    let existing: Stats | undefined;
    try {
      // One no-follow observation per component: a link is never reported as
      // a directory, and the inspection sees this same, latest observation.
      const checked = lstatSync(at);
      if (!checked.isDirectory() || checked.isSymbolicLink())
        throw new Error("Unsafe directory");
      existing = checked;
    } catch (error) {
      if (!absent(error)) throw error;
      if (!create) return false;
      try {
        mkdirSync(at, { mode: 0o700 });
      } catch (mkdirError) {
        if (!object(mkdirError) || mkdirError.code !== "EEXIST")
          throw mkdirError;
      }
      const created = lstatSync(at);
      if (!created.isDirectory() || created.isSymbolicLink())
        throw new Error("Unsafe directory");
    }
    // Outside the ENOENT handler: an inspection refusal is never absence and
    // must not authorize creation, even if its error happens to carry ENOENT.
    if (existing) inspectExisting?.(at, existing);
  }
  return true;
}
const transientWindows = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Windows refuses to replace, remove or recreate a path while another process
 * holds it (a polling reader, antivirus, a delete still pending), which POSIX
 * never does. Retry the same operation briefly; `recheck` reasserts the
 * caller's expected bytes before every retry, so a retry never overwrites a
 * change. Other errors, including EEXIST and ENOENT, keep their meaning. */
export function retryWindowsFileOperation<T>(
  operation: () => T,
  recheck?: () => void,
): T {
  if (process.platform !== "win32") return operation();
  const deadline = performance.now() + 2000;
  for (let delay = 2; ; delay = Math.min(delay * 2, 50)) {
    try {
      return operation();
    } catch (error) {
      if (
        !object(error) ||
        !transientWindows.has(String(error.code)) ||
        performance.now() >= deadline
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      recheck?.();
    }
  }
}
/** Convert an absolute path to a Win32 extended-length path (`\\?\...`) on
 * Windows so file/directory operations bypass the 260-character MAX_PATH cap. */
export function toWindowsLongPath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return resolve(path);
  if (path.startsWith("\\\\?\\")) return path;
  const full = win32.resolve(path);
  if (full.startsWith("\\\\?\\")) return full;
  if (full.startsWith("\\\\")) return `\\\\?\\UNC\\${full.slice(2)}`;
  return `\\\\?\\${full}`;
}

const permissionDenied = new Set(["EPERM", "EACCES"]);

function unlinkEntrySafe(longPath: string, isSymlink: boolean): void {
  retryWindowsFileOperation(() => {
    try {
      unlinkSync(longPath);
    } catch (error) {
      if (absent(error)) return;
      if (object(error) && permissionDenied.has(String(error.code))) {
        if (isSymlink) {
          // Windows directory junctions/symlinks fail unlinkSync with EPERM
          // and must be removed with rmdirSync without touching the target.
          if (process.platform === "win32") {
            try {
              rmdirSync(longPath);
              return;
            } catch (rmdirError) {
              if (absent(rmdirError)) return;
            }
          }
          throw error;
        }
        try {
          chmodSync(longPath, 0o600);
        } catch {
          /* Best effort for read-only Windows files. */
        }
        try {
          unlinkSync(longPath);
          return;
        } catch (secondError) {
          if (absent(secondError)) return;
          throw secondError;
        }
      }
      throw error;
    }
  });
}

function rmdirSafe(longPath: string): void {
  retryWindowsFileOperation(() => {
    try {
      rmdirSync(longPath);
    } catch (error) {
      if (absent(error)) return;
      if (object(error) && permissionDenied.has(String(error.code))) {
        try {
          chmodSync(longPath, 0o700);
        } catch {
          /* Best effort for read-only directories. */
        }
        try {
          rmdirSync(longPath);
          return;
        } catch (secondError) {
          if (absent(secondError)) return;
          throw secondError;
        }
      }
      throw error;
    }
  });
}

/** Symlink-safe, Windows-long-path-safe recursive directory removal strictly
 * confined beneath `allowedParentRoot`. Never follows symlinks or NTFS
 * junctions; clears read-only attributes and retries transient Windows locks. */
export function removeDirectoryTreeSafe(
  targetPath: string,
  allowedParentRoot: string,
): void {
  const fullTarget = resolve(targetPath);
  const fullParent = resolve(allowedParentRoot);
  if (fullTarget === fullParent || !withinWorkspace(fullParent, fullTarget)) {
    throw new Error("Refused directory removal outside allowed root");
  }
  if (!safeDirectory(dirname(fullTarget))) return;
  const longTarget = toWindowsLongPath(fullTarget);
  let rootStat: Stats;
  try {
    rootStat = lstatSync(longTarget);
  } catch (error) {
    if (absent(error)) return;
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Unsafe directory removal target");
  }
  const visit = (longDir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(longDir);
    } catch (error) {
      if (absent(error)) return;
      if (object(error) && permissionDenied.has(String(error.code))) {
        try {
          chmodSync(longDir, 0o700);
        } catch {
          /* Best effort for read-only directories. */
        }
        entries = readdirSync(longDir);
      } else {
        throw error;
      }
    }
    if (process.platform !== "win32") {
      try {
        chmodSync(longDir, 0o700);
      } catch {
        /* Best effort so read-only parent dirs allow unlinking children on POSIX. */
      }
    }
    for (const name of entries) {
      const child = join(longDir, name);
      let st: Stats;
      try {
        st = lstatSync(child);
      } catch (error) {
        if (absent(error)) continue;
        throw error;
      }
      if (st.isSymbolicLink()) {
        unlinkEntrySafe(child, true);
      } else if (st.isDirectory()) {
        visit(child);
        rmdirSafe(child);
      } else {
        unlinkEntrySafe(child, false);
      }
    }
  };
  visit(longTarget);
  rmdirSafe(longTarget);
}

/** `packaged` reads the installed package's own files (web assets, Agent
 * profiles). A package manager may hard-link them into its store (Bun's default
 * backend), so a second link is not an alias of workspace or task state; their
 * callers bind content instead. Every other read stays single-link. */
export function readBounded(
  path: string,
  max: number,
  packaged = false,
): Buffer | undefined {
  if (!safeDirectory(dirname(path))) return undefined;
  let fd: number;
  try {
    const st = lstatSync(path);
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      (!packaged && st.nlink !== 1) ||
      st.size > max
    )
      throw new Error("Unsafe or oversized file");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (!packaged && st.nlink !== 1) || st.size > max)
      throw new Error("Unsafe or oversized file");
    // Read at most max+1 even if another editor grows the file after stat.
    const buffer = Buffer.alloc(max + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > max) throw new Error("Oversized file");
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export function resolveWorkspace(cwd: string): { root: string; cwd: string } {
  const actual = realpathSync(cwd);
  const result = spawnSync(
    "git",
    gitArguments(["rev-parse", "--show-toplevel"]),
    {
      cwd: actual,
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 8192,
      windowsHide: true,
    },
  );
  return workspaceResult(actual, result);
}
const WORKSPACE_OBSERVATION_MS = 500;
/** Discovery must not block the Pi/HTTP event loop on a stalled Git command.
 * Same physical-checkout policy as resolveWorkspace, with a caller-owned wait. */
export function resolveWorkspaceAsync(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ root: string; cwd: string }> {
  const actual = realpathSync(cwd);
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      gitArguments(["rev-parse", "--show-toplevel"]),
      {
        cwd: actual,
        env: gitEnvironment(),
        encoding: "utf8",
        timeout: WORKSPACE_OBSERVATION_MS,
        maxBuffer: 8192,
        windowsHide: true,
        signal,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        try {
          if (error?.killed || error?.signal || signal?.aborted)
            throw new Error("Workspace lookup interrupted");
          resolve(
            workspaceResult(actual, {
              stdout,
              stderr,
              status: error
                ? typeof error.code === "number"
                  ? error.code
                  : null
                : 0,
              error:
                error && typeof error.code !== "number" ? error : undefined,
            }),
          );
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}
function workspaceResult(
  actual: string,
  result: {
    stdout?: string;
    stderr: string;
    status: number | null;
    error?: Error | null;
  },
): { root: string; cwd: string } {
  // Remove only Git's record terminator, not valid whitespace in a path.
  const topLevel = result.stdout?.replace(
    process.platform === "win32" ? /\r?\n$/ : /\n$/,
    "",
  );
  if (result.status === 0 && topLevel)
    return { root: realpathSync(topLevel), cwd: actual };
  if (result.error && !object(result.error))
    throw new Error("Cannot resolve workspace");
  if (result.error && object(result.error) && result.error.code !== "ENOENT")
    throw new Error("Workspace lookup failed");
  // A missing Git executable or a confirmed non-repository is an honest non-Git workspace.
  if (!result.error && !result.stderr.includes("not a git repository"))
    throw new Error("Git workspace lookup refused");
  return { root: actual, cwd: actual };
}
/** Lexical membership only: retained contexts can outlive their directory. */
export function withinWorkspace(root: string, cwd: string): boolean {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}
/** The owner is the checkout, not a saved conversation/default directory. A
 * provably removed default may remain metadata while other directories work.
 * Unreadable or foreign defaults are not classified as absent. */
export function ownerDefaultInCheckout(root: string, cwd: string): boolean {
  try {
    return resolveWorkspace(cwd).root === root;
  } catch (error) {
    if (!absent(error)) throw error;
    return withinWorkspace(root, canonicalAmbientRoot(cwd));
  }
}
export function defaultStateHome(): string {
  const candidate =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA
      : process.env.XDG_STATE_HOME;
  if (candidate && !isAbsolute(candidate))
    throw new Error("State home must be absolute");
  return (
    candidate ??
    join(
      homedir(),
      process.platform === "win32" ? "AppData/Local" : ".local/state",
    )
  );
}
/** Resolve ambient aliases, including a missing tail, without creating anything. */
export function canonicalAmbientRoot(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync(full);
  } catch (error) {
    if (!absent(error)) throw error;
    // A dangling alias is not a missing ambient directory.
    try {
      lstatSync(full);
      throw new Error("Dangling ambient root");
    } catch (statError) {
      if (!absent(statError)) throw statError;
    }
    const parent = dirname(full);
    if (parent === full) throw error;
    return join(canonicalAmbientRoot(parent), full.slice(parent.length));
  }
}
export function privateRootFor(
  canonicalRoot: string,
  stateHome: string,
): string {
  return join(
    canonicalAmbientRoot(stateHome),
    "cadence-assistant-v1",
    createHash("sha256").update(canonicalRoot).digest("hex"),
  );
}
/** Git for Windows limits the administrative worktree path even with
 * core.longpaths. Keep a 128-bit project key and the full allocation UUID. */
export function projectWorktreeRoot(
  stateHome: string,
  privateRoot: string,
): string {
  const key = basename(privateRoot);
  return join(
    stateHome,
    "cadence-worktrees-v1",
    process.platform === "win32" ? key.slice(0, 32) : key,
  );
}
export function contains(root: string, path: string): boolean {
  const within = relative(root, resolve(path));
  return (
    !within ||
    (!within.startsWith(`..${sep}`) && within !== ".." && !isAbsolute(within))
  );
}
/** Private history, locks and access material must stay outside the working
 * copy, or change observation, check freshness and review would see them. */
export function stateHomeInside(
  root: string,
  stateHome = defaultStateHome(),
): boolean {
  const canonical = realpathSync(root);
  return contains(canonical, privateRootFor(canonical, stateHome));
}
/** Also exclude projects *inside* our reserved private namespace. Root access
 * does not turn private history/coordination into an ordinary engineering tree.
 * Resolves missing tails without creating anything (for explicit project mkdir). */
export function privateWorkspace(
  requested: string,
  stateHome = defaultStateHome(),
): boolean {
  return contains(
    join(canonicalAmbientRoot(stateHome), "cadence-assistant-v1"),
    canonicalAmbientRoot(requested),
  );
}
/** A project must be explicit and outside private state. Never choose, create or
 * reconstruct a default workspace. The workbench itself has no project cwd. */
export function effectiveWorkspace(
  requested: string,
  stateHome?: string,
  _home?: string,
): { workspace: string; redirected: boolean } {
  if (
    privateWorkspace(requested, stateHome) ||
    stateHomeInside(resolveWorkspace(requested).root, stateHome)
  )
    throw new Error(
      "Choose a project outside Cadence private state; no default workspace was created",
    );
  return { workspace: requested, redirected: false };
}
