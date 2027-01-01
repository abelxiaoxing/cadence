/** Direct user-owned file manager for the browser workspace.
 * Intentionally unencumbered: no sensitive-name hiding, no symlink/hardlink
 * refusal, no redaction, and no root confinement. Guardrails exist only to
 * prevent tool bugs (self-recursive copies, silent overwrites, OOM previews).
 *
 * All filesystem operations are strictly asynchronous (`node:fs/promises`),
 * bound internal concurrency to avoid starving the libuv threadpool, yield
 * cooperatively on large traversals, and honor `AbortSignal` cancellation. */
import { randomUUID } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import {
  chmod,
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

export const IS_WIN32 = process.platform === "win32";
export const MACHINE_ROOT = "@root";
export const MAX_LIST_ENTRIES = 2000;
export const MAX_PREVIEW_BYTES = 512 * 1024;
export const MAX_SAVE_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_VISITED = 20_000;
const MAX_SEARCH_DEPTH = 20;
const MAX_SEARCH_MS = 2500;
const SEARCH_SKIP_DIRS = new Set(["node_modules", ".git"]);
const FUZZY_DEFER_DIRS = new Set([
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  ".next",
]);

export type UserFileSearchMode = "substring" | "fuzzy";

/** Bounded internal fan-out so heavy directory operations do not exhaust FDs
 * or starve other libuv threadpool consumers (Pi sessions, DNS, history). */
const STAT_CONCURRENCY = 8;
const TREE_IO_CONCURRENCY = 4;
const YIELD_BUDGET_MS = 8;
const YIELD_CHECK_STRIDE = 64;
const NAME_COLLATOR = new Intl.Collator();
const WIN_TRANSIENT_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const COPY_DEDUPE_RETRIES = 16;

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

export type UserFileErrorCode =
  | "invalid"
  | "not-found"
  | "exists"
  | "not-directory"
  | "not-file"
  | "protected"
  | "self-target"
  | "oversize"
  | "aborted"
  | "capacity"
  | "partial-move"
  | "io";

export class UserFileError extends Error {
  constructor(
    readonly code: UserFileErrorCode,
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "UserFileError";
  }
}

export interface UserFileAccessPolicy {
  /** Absolute directories whose entire subtrees are off-limits to read, list, search, write, copy, move or delete. */
  readonly blockedRoots?: readonly string[];
  /** Exact absolute files (e.g. Pi auth.json, cadence/.env, server config) off-limits to read, write, copy, move or delete. */
  readonly blockedFiles?: readonly string[];
}

export interface UserFileOpOptions {
  /** Cooperative cancellation checked at every I/O and yield boundary. */
  signal?: AbortSignal;
  /** Periodic liveness hook so HTTP idle timers stay fresh during big tree ops. */
  onProgress?: () => void;
  /** Optional policy blocking access to Cadence private state and credentials. */
  policy?: UserFileAccessPolicy;
  /** Matching mode for `searchUserFiles` (`"substring"` default, `"fuzzy"` for `@`/palette). */
  mode?: UserFileSearchMode;
}

export interface CopyUserEntryOptions extends UserFileOpOptions {
  /** Signal used only during post-copy source removal on cross-device moves,
   * so client tab disconnects do not leave duplicate/half-removed trees while
   * server shutdown can still unwind cleanly. */
  cleanupSignal?: AbortSignal;
}

export interface UserFileEntry {
  name: string;
  path: string;
  directory: boolean;
  size?: number;
  symlink?: boolean;
}

export interface UserFileListing {
  path: string;
  absPath: string;
  parent: string | null;
  entries: UserFileEntry[];
  limited: boolean;
}

export interface UserFileSearchHit {
  name: string;
  path: string;
  /** Path relative to the search scope directory (always forward-slash). */
  relPath: string;
  directory: boolean;
}

export interface UserFileSearchResult {
  results: UserFileSearchHit[];
  truncated: boolean;
}

export type UserFileReadResult =
  | {
      kind: "text";
      path: string;
      absPath: string;
      name: string;
      text: string;
      size: number;
      limited: boolean;
      editable: boolean;
    }
  | {
      kind: "image";
      path: string;
      absPath: string;
      name: string;
      size: number;
      mimeType: string;
    }
  | {
      kind: "binary";
      path: string;
      absPath: string;
      name: string;
      size: number;
      mimeType: string;
    };

export interface OpenedRawFile {
  handle: FileHandle;
  absPath: string;
  name: string;
  size: number;
  mimeType: string;
}

export function normWirePath(raw: string): string {
  const s = raw.replaceAll("\\", "/").trim();
  if (!s) return "";
  if (s === "/" || s === MACHINE_ROOT) return s;
  if (s === `${MACHINE_ROOT}/`) return MACHINE_ROOT;
  const trimmed = s.replace(/\/+$/, "");
  return trimmed || "/";
}

export function isAbsoluteWirePath(raw: string): boolean {
  const s = normWirePath(raw);
  if (s === MACHINE_ROOT || s.startsWith("/")) return true;
  return IS_WIN32 && /^[A-Za-z]:(?:\/|$)/.test(s);
}

export function isProtectedRoot(raw: string): boolean {
  const s = normWirePath(raw);
  return s === MACHINE_ROOT || s === "/" || /^[A-Za-z]:$/.test(s);
}

export function wireToAbs(wire: string): string {
  const w = normWirePath(wire);
  if (IS_WIN32 && /^[A-Za-z]:$/.test(w)) return `${w[0].toUpperCase()}:\\`;
  return resolve(w);
}

export function absToWirePosix(abs: string): string {
  const p = abs.split(sep).join("/");
  if (IS_WIN32 && /^[A-Za-z]:\/$/.test(p)) return p.slice(0, 2);
  if (p !== "/" && p.endsWith("/")) return p.replace(/\/+$/, "") || "/";
  return p;
}

export function absoluteParent(wire: string): string | null {
  const s = normWirePath(wire);
  if (!s || s === MACHINE_ROOT || s === "/") return null;
  const i = s.lastIndexOf("/");
  if (i < 0) return /^[A-Za-z]:$/.test(s) ? MACHINE_ROOT : null;
  if (i === 0) return "/";
  return s.slice(0, i);
}

function expandTilde(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\"))
    return join(homedir(), raw.slice(2));
  return raw;
}

export function resolveBaseCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return resolve(homedir());
  return resolve(expandTilde(trimmed));
}

export function resolveUserPath(cwd: string, rawPath: string): string {
  const base = resolveBaseCwd(cwd);
  const trimmed = rawPath.trim();
  if (!trimmed) return base;
  const expanded = expandTilde(trimmed);
  if (expanded !== trimmed) return resolve(expanded);
  const wire = normWirePath(trimmed);
  if (wire === MACHINE_ROOT) return MACHINE_ROOT;
  if (isAbsoluteWirePath(wire)) return wireToAbs(wire);
  return resolve(base, wire);
}

export function toWirePath(cwd: string, abs: string): string {
  if (abs === MACHINE_ROOT) return MACHINE_ROOT;
  const root = resolveBaseCwd(cwd);
  const target = resolve(abs);
  const rel = relative(root, target);
  if (rel === "") return "";
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
    return rel.split(sep).join("/");
  return absToWirePosix(target);
}

function parentForPath(cwd: string, abs: string): string | null {
  if (abs === MACHINE_ROOT) return null;
  const wire = absToWirePosix(resolve(abs));
  const parentAbsWire = absoluteParent(wire);
  if (parentAbsWire === null) return null;
  if (parentAbsWire === MACHINE_ROOT) return MACHINE_ROOT;
  return toWirePath(cwd, wireToAbs(parentAbsWire));
}

function isInsideOrEqual(root: string, target: string): boolean {
  const a = IS_WIN32 ? root.toLowerCase() : root;
  const b = IS_WIN32 ? target.toLowerCase() : target;
  const rel = relative(a, b);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

function sameAbsolutePath(a: string, b: string): boolean {
  return IS_WIN32 ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Resolve symlinks along the longest existing ancestor of `absPath`, then
 * reattach any non-existent trailing segments. Strictly asynchronous. */
async function canonicalizeBestEffort(absPath: string): Promise<string> {
  const resolved = resolve(absPath);
  const tail: string[] = [];
  let cur = resolved;
  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolved;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

interface ResolvedAccessPolicy {
  readonly blockedRoots: readonly string[];
  readonly blockedFiles: readonly string[];
}

async function resolveAccessPolicy(
  policy?: UserFileAccessPolicy,
): Promise<ResolvedAccessPolicy | null> {
  if (!policy) return null;
  const rawRoots = policy.blockedRoots ?? [];
  const rawFiles = policy.blockedFiles ?? [];
  if (!rawRoots.length && !rawFiles.length) return null;
  const roots = new Set<string>();
  const files = new Set<string>();
  for (const r of rawRoots) {
    if (!r) continue;
    const abs = resolve(r);
    roots.add(abs);
    roots.add(await canonicalizeBestEffort(abs));
  }
  for (const f of rawFiles) {
    if (!f) continue;
    const abs = resolve(f);
    files.add(abs);
    files.add(await canonicalizeBestEffort(abs));
  }
  return { blockedRoots: [...roots], blockedFiles: [...files] };
}

function pathHitsBlocked(
  candidate: string,
  resolvedPolicy: ResolvedAccessPolicy,
  mode: "read" | "write" | "remove",
): boolean {
  for (const root of resolvedPolicy.blockedRoots) {
    if (isInsideOrEqual(root, candidate)) return true;
    if (mode === "remove" && isInsideOrEqual(candidate, root)) return true;
  }
  for (const file of resolvedPolicy.blockedFiles) {
    if (sameAbsolutePath(file, candidate)) return true;
    if (mode === "remove" && isInsideOrEqual(candidate, file)) return true;
  }
  return false;
}

async function assertPathPermitted(
  absPath: string,
  mode: "read" | "write" | "remove",
  policy?: UserFileAccessPolicy,
  preResolved?: ResolvedAccessPolicy | null,
): Promise<void> {
  const resolvedPolicy =
    preResolved !== undefined ? preResolved : await resolveAccessPolicy(policy);
  if (!resolvedPolicy) return;
  const direct = resolve(absPath);
  if (pathHitsBlocked(direct, resolvedPolicy, mode)) {
    throw new UserFileError(
      "protected",
      "Access to private Cadence state or credentials is forbidden",
      403,
    );
  }
  const canonical = await canonicalizeBestEffort(direct);
  if (
    canonical !== direct &&
    pathHitsBlocked(canonical, resolvedPolicy, mode)
  ) {
    throw new UserFileError(
      "protected",
      "Access to private Cadence state or credentials is forbidden",
      403,
    );
  }
}

async function entryIsBlocked(
  childAbs: string,
  isSymlink: boolean,
  resolvedPolicy: ResolvedAccessPolicy | null,
): Promise<boolean> {
  if (!resolvedPolicy) return false;
  const direct = resolve(childAbs);
  if (pathHitsBlocked(direct, resolvedPolicy, "read")) return true;
  if (isSymlink) {
    const canonical = await canonicalizeBestEffort(direct);
    if (pathHitsBlocked(canonical, resolvedPolicy, "read")) return true;
  }
  return false;
}

function validateSegment(segment: string): string {
  const s = segment.trim();
  if (
    !s ||
    s === "." ||
    s === ".." ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: file names cannot contain control characters
    /[\x00-\x1f\x7f]/.test(s) ||
    s.includes("/") ||
    s.includes("\\")
  )
    throw new UserFileError("invalid", `Invalid name: ${segment}`);
  if (IS_WIN32) {
    if (/[<>:"|?*]/.test(s) || /[. ]$/.test(s))
      throw new UserFileError("invalid", `Invalid name: ${segment}`);
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(s))
      throw new UserFileError("invalid", `Invalid name: ${segment}`);
  }
  return s;
}

export function parseNestedRelativeName(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new UserFileError("invalid", "Name cannot be empty");
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed)
  )
    throw new UserFileError("invalid", `Must be a relative path: ${raw}`);
  const parts = trimmed.replaceAll("\\", "/").split("/");
  if (parts.some((p) => p.trim() === ""))
    throw new UserFileError("invalid", `Invalid path: ${raw}`);
  return parts.map(validateSegment);
}

export function mimeForFile(name: string): string {
  const ext = extname(name).toLowerCase();
  if (IMAGE_MIME[ext]) return IMAGE_MIME[ext];
  if (
    /\.(?:txt|md|markdown|ts|tsx|js|jsx|mjs|cjs|json|css|html|xml|yaml|yml|toml|ini|sh|bash|zsh|py|rs|go|java|c|h|cpp|hpp|rb|php|sql|env|gitignore|dockerignore|csv)$/i.test(
      name,
    )
  )
    return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new UserFileError("aborted", "Operation aborted", 499);
  }
}

function yieldTurn(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolveYield, rejectYield) => {
    const onAbort = () => {
      clearImmediate(handle);
      rejectYield(new UserFileError("aborted", "Operation aborted", 499));
    };
    const handle = setImmediate(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveYield();
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(new UserFileError("aborted", "Operation aborted", 499));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createTurnBudget(options?: UserFileOpOptions) {
  let sliceStart = performance.now();
  let steps = 0;
  return {
    async tick(): Promise<void> {
      throwIfAborted(options?.signal);
      if ((++steps & (YIELD_CHECK_STRIDE - 1)) !== 0) return;
      options?.onProgress?.();
      if (performance.now() - sliceStart >= YIELD_BUDGET_MS) {
        await yieldTurn(options?.signal);
        sliceStart = performance.now();
      }
    },
  };
}

/** Runs `worker` across `items` with at most `concurrency` in-flight promises.
 * On first failure or abort, stops dispatching new work and waits for already
 * started workers to settle before rejecting so no background I/O lingers. */
async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) {
    throwIfAborted(signal);
    return;
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;

  const lane = async () => {
    while (!failed) {
      if (signal?.aborted) {
        if (!failed) {
          failed = true;
          firstError = new UserFileError("aborted", "Operation aborted", 499);
        }
        return;
      }
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx], idx);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, lane));
  if (failed) throw firstError;
}

async function retryWindowsAsync<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!IS_WIN32) return operation();
  const deadline = performance.now() + 2000;
  for (let delay = 2; ; delay = Math.min(delay * 2, 50)) {
    throwIfAborted(signal);
    try {
      return await operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        !code ||
        !WIN_TRANSIENT_ERRORS.has(code) ||
        performance.now() >= deadline
      )
        throw error;
      await sleepAbortable(delay, signal);
    }
  }
}

async function lstatOptional(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
}

function direntHasKnownType(d: Dirent): boolean {
  return (
    d.isFile() ||
    d.isDirectory() ||
    d.isSymbolicLink() ||
    d.isBlockDevice() ||
    d.isCharacterDevice() ||
    d.isFIFO() ||
    d.isSocket()
  );
}

function mapErrno(error: unknown, fallback: string): UserFileError {
  if (error instanceof UserFileError) return error;
  const e = error as NodeJS.ErrnoException & { name?: string };
  if (e?.name === "AbortError" || e?.code === "ABORT_ERR")
    return new UserFileError("aborted", e.message || "Operation aborted", 499);
  if (e?.code === "ENOENT")
    return new UserFileError("not-found", e.message || fallback, 404);
  if (e?.code === "EEXIST")
    return new UserFileError("exists", e.message || fallback, 409);
  if (e?.code === "ENOTDIR")
    return new UserFileError("not-directory", e.message || fallback, 400);
  if (e?.code === "EISDIR")
    return new UserFileError("not-file", e.message || fallback, 400);
  return new UserFileError("io", e?.message || fallback, 500);
}

async function listMachineRoot(
  options?: UserFileOpOptions,
): Promise<UserFileListing> {
  throwIfAborted(options?.signal);
  if (IS_WIN32) {
    const drives: string[] = [];
    for (let code = 65; code <= 90; code++) {
      drives.push(`${String.fromCharCode(code)}:`);
    }
    const found: UserFileEntry[] = [];
    await runBounded(
      drives,
      TREE_IO_CONCURRENCY,
      async (drive) => {
        try {
          if ((await stat(`${drive}\\`)).isDirectory()) {
            found.push({ name: drive, path: drive, directory: true });
          }
        } catch {}
      },
      options?.signal,
    );
    found.sort((a, b) => NAME_COLLATOR.compare(a.name, b.name));
    return {
      path: MACHINE_ROOT,
      absPath: MACHINE_ROOT,
      parent: null,
      entries: found,
      limited: false,
    };
  }
  return {
    path: MACHINE_ROOT,
    absPath: "/",
    parent: null,
    entries: [{ name: "/", path: "/", directory: true }],
    limited: false,
  };
}

interface ListCandidate {
  name: string;
  childAbs: string;
  directory: boolean;
  symlink: boolean;
  size?: number;
  needsSize: boolean;
  unknownType: boolean;
}

export async function listUserFiles(
  cwd: string,
  rawPath = "",
  options?: UserFileOpOptions,
): Promise<UserFileListing> {
  try {
    throwIfAborted(options?.signal);
    const abs = resolveUserPath(cwd, rawPath);
    if (abs === MACHINE_ROOT) return await listMachineRoot(options);
    const resolvedPolicy = await resolveAccessPolicy(options?.policy);
    await assertPathPermitted(abs, "read", options?.policy, resolvedPolicy);
    const st = await stat(abs);
    if (!st.isDirectory())
      throw new UserFileError("not-directory", `Not a directory: ${abs}`);
    throwIfAborted(options?.signal);
    const wire = toWirePath(cwd, abs);
    const dirents = await readdir(abs, { withFileTypes: true });
    const budget = createTurnBudget(options);

    const candidates: ListCandidate[] = [];
    const needsTypeStat: ListCandidate[] = [];
    for (const d of dirents) {
      await budget.tick();
      const name = String(d.name);
      const childAbs = join(abs, name);
      if (direntHasKnownType(d)) {
        const isSymlink = d.isSymbolicLink();
        if (await entryIsBlocked(childAbs, isSymlink, resolvedPolicy)) continue;
        const isDir = !isSymlink && d.isDirectory();
        const candidate: ListCandidate = {
          name,
          childAbs,
          directory: isDir,
          symlink: isSymlink,
          needsSize: !isDir && !isSymlink,
          unknownType: false,
        };
        candidates.push(candidate);
        if (isSymlink) needsTypeStat.push(candidate);
      } else {
        if (await entryIsBlocked(childAbs, true, resolvedPolicy)) continue;
        const candidate: ListCandidate = {
          name,
          childAbs,
          directory: false,
          symlink: false,
          needsSize: false,
          unknownType: true,
        };
        candidates.push(candidate);
        needsTypeStat.push(candidate);
      }
    }

    // Resolve symlinks and DT_UNKNOWN entries upfront since `directory` affects sort order.
    if (needsTypeStat.length > 0) {
      await runBounded(
        needsTypeStat,
        STAT_CONCURRENCY,
        async (item) => {
          options?.onProgress?.();
          if (item.unknownType) {
            try {
              const lst = await lstat(item.childAbs);
              if (lst.isSymbolicLink()) {
                item.symlink = true;
                try {
                  const target = await stat(item.childAbs);
                  item.directory = target.isDirectory();
                  if (!item.directory) item.size = target.size;
                } catch {
                  item.directory = false;
                }
              } else {
                item.directory = lst.isDirectory();
                if (!item.directory) item.size = lst.size;
              }
            } catch {}
            return;
          }
          try {
            const target = await stat(item.childAbs);
            item.directory = target.isDirectory();
            if (!item.directory) item.size = target.size;
          } catch {
            item.directory = false;
          }
        },
        options?.signal,
      );
    }

    throwIfAborted(options?.signal);
    candidates.sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        NAME_COLLATOR.compare(a.name, b.name),
    );
    const limited = candidates.length > MAX_LIST_ENTRIES;
    const selected = limited
      ? candidates.slice(0, MAX_LIST_ENTRIES)
      : candidates;

    // Only stat non-directory files that survive MAX_LIST_ENTRIES truncation.
    const needsSize = selected.filter((item) => item.needsSize);
    if (needsSize.length > 0) {
      await runBounded(
        needsSize,
        STAT_CONCURRENCY,
        async (item) => {
          options?.onProgress?.();
          try {
            item.size = (await lstat(item.childAbs)).size;
          } catch {}
        },
        options?.signal,
      );
    }

    const entries: UserFileEntry[] = [];
    for (const item of selected) {
      await budget.tick();
      entries.push({
        name: item.name,
        path: toWirePath(cwd, item.childAbs),
        directory: item.directory,
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(item.symlink ? { symlink: true } : {}),
      });
    }

    return {
      path: wire,
      absPath: abs,
      parent: parentForPath(cwd, abs),
      entries,
      limited,
    };
  } catch (error) {
    throw mapErrno(error, "Failed to list directory");
  }
}

/** Zero-allocation ordered character check to reject ~99% of non-matching
 * paths in nanoseconds before allocating or computing boundary scores. */
function hasOrderedChars(haystack: string, needle: string): boolean {
  let pos = 0;
  for (let i = 0; i < needle.length; i++) {
    const found = haystack.indexOf(needle[i], pos);
    if (found < 0) return false;
    pos = found + 1;
  }
  return true;
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text.charCodeAt(index - 1);
  // '/', '-', '_', '.', ' '
  return (
    prev === 47 || prev === 45 || prev === 95 || prev === 46 || prev === 32
  );
}

/** Score a subsequence match in `[100, 320]`: rewards word boundaries,
 * consecutive runs, and compact spans. Caller already verified `hasOrderedChars`. */
function fuzzySubsequenceScore(haystack: string, needle: string): number {
  let score = 120;
  let pos = 0;
  let prev = -2;
  let first = -1;
  for (let i = 0; i < needle.length; i++) {
    const ch = needle[i];
    // Prefer a word-boundary hit when available near current position.
    let found = haystack.indexOf(ch, pos);
    if (found < 0) return 0;
    if (!isWordBoundary(haystack, found)) {
      let scan = found + 1;
      while (scan < haystack.length) {
        const next = haystack.indexOf(ch, scan);
        if (next < 0) break;
        if (isWordBoundary(haystack, next)) {
          // Ensure remaining needle still fits after the boundary match.
          if (hasOrderedChars(haystack.slice(next + 1), needle.slice(i + 1))) {
            found = next;
          }
          break;
        }
        scan = next + 1;
      }
    }
    if (first < 0) first = found;
    if (found === prev + 1) score += 16;
    if (isWordBoundary(haystack, found)) score += 14;
    prev = found;
    pos = found + 1;
  }
  const span = prev - first + 1;
  const compactness = Math.max(0, 30 - (span - needle.length) * 2);
  return Math.min(320, score + compactness);
}

function scoreSearchMatch(
  nameLower: string,
  relLower: string,
  q: string,
  depth: number,
  fuzzy: boolean,
  inDeferredDir: boolean,
): { tier: number; score: number } | null {
  const penalty = depth * 3 + (inDeferredDir ? 60 : 0);
  if (nameLower === q) return { tier: 0, score: 1000 - penalty };
  if (nameLower.startsWith(q)) {
    const extra = Math.min(60, nameLower.length - q.length);
    return { tier: 0, score: 900 - extra - penalty };
  }
  const nameAt = nameLower.indexOf(q);
  if (nameAt >= 0) {
    const boundaryBonus = isWordBoundary(nameLower, nameAt) ? 30 : 0;
    return {
      tier: 1,
      score: 650 + boundaryBonus - Math.min(50, nameAt) - penalty,
    };
  }
  const relAt = relLower.indexOf(q);
  if (relAt >= 0) {
    const boundaryBonus = isWordBoundary(relLower, relAt) ? 20 : 0;
    return {
      tier: 2,
      score: 450 + boundaryBonus - Math.min(60, relAt) - penalty,
    };
  }
  if (!fuzzy) return null;
  if (hasOrderedChars(nameLower, q)) {
    return {
      tier: 3,
      score: fuzzySubsequenceScore(nameLower, q) + 40 - penalty,
    };
  }
  if (hasOrderedChars(relLower, q)) {
    return {
      tier: 3,
      score: fuzzySubsequenceScore(relLower, q) - penalty,
    };
  }
  return null;
}

interface ScoredHit {
  hit: UserFileSearchHit;
  tier: number;
  score: number;
  depth: number;
}

function compareScoredHits(a: ScoredHit, b: ScoredHit): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.depth !== b.depth) return a.depth - b.depth;
  return NAME_COLLATOR.compare(
    a.hit.relPath ?? a.hit.path,
    b.hit.relPath ?? b.hit.path,
  );
}

export async function searchUserFiles(
  cwd: string,
  query: string,
  scope = "",
  includeHidden = false,
  options?: UserFileOpOptions,
): Promise<UserFileSearchResult> {
  throwIfAborted(options?.signal);
  const rawQuery = query.trim();
  if (!rawQuery) return { results: [], truncated: false };
  const walkAbs = resolveUserPath(cwd, scope);
  if (walkAbs === MACHINE_ROOT) return { results: [], truncated: false };
  const resolvedPolicy = await resolveAccessPolicy(options?.policy);
  await assertPathPermitted(walkAbs, "read", options?.policy, resolvedPolicy);
  try {
    if (!(await stat(walkAbs)).isDirectory())
      return { results: [], truncated: false };
  } catch {
    return { results: [], truncated: false };
  }

  const q = rawQuery.replaceAll("\\", "/").toLowerCase();
  const fuzzy = options?.mode === "fuzzy" && q.length > 1;
  const candidates: ScoredHit[] = [];
  const seen = new Set<string>();
  const start = performance.now();
  let visited = 0;
  let totalMatched = 0;
  let topTierCount = 0;
  let budgetTruncated = false;

  const addHit = (
    absPath: string,
    name: string,
    relPath: string,
    directory: boolean,
    tier: number,
    score: number,
    depth: number,
  ) => {
    const wire = toWirePath(cwd, absPath);
    if (seen.has(wire)) return;
    seen.add(wire);
    totalMatched++;
    if (tier === 0) topTierCount++;
    const entry: ScoredHit = {
      hit: { name, path: wire, relPath, directory },
      tier,
      score,
      depth,
    };
    if (candidates.length < MAX_SEARCH_RESULTS) {
      candidates.push(entry);
      return;
    }
    // Keep Top-K candidates: replace the current worst entry if `entry` beats it.
    let worstIdx = 0;
    for (let i = 1; i < candidates.length; i++) {
      if (compareScoredHits(candidates[i], candidates[worstIdx]) > 0)
        worstIdx = i;
    }
    if (compareScoredHits(entry, candidates[worstIdx]) < 0)
      candidates[worstIdx] = entry;
  };

  // Direct path match when query explicitly looks like a path (not `.` or `..`)
  if (
    rawQuery.includes("/") ||
    rawQuery.includes("\\") ||
    rawQuery.startsWith("~")
  ) {
    try {
      throwIfAborted(options?.signal);
      const directAbs = resolveUserPath(walkAbs, rawQuery);
      if (
        directAbs !== MACHINE_ROOT &&
        directAbs !== walkAbs &&
        !(await entryIsBlocked(directAbs, true, resolvedPolicy))
      ) {
        const st = await stat(directAbs);
        if (st.isFile() || st.isDirectory()) {
          const relFromWalk = relative(walkAbs, directAbs);
          const relPath =
            !isAbsolute(relFromWalk) &&
            relFromWalk !== ".." &&
            !relFromWalk.startsWith(`..${sep}`)
              ? relFromWalk.split(sep).join("/")
              : absToWirePosix(directAbs);
          addHit(
            directAbs,
            basename(directAbs) || directAbs,
            relPath,
            st.isDirectory(),
            0,
            1100,
            0,
          );
        }
      }
    } catch (error) {
      if (error instanceof UserFileError && error.code === "aborted")
        throw error;
    }
  }

  const budgetLeft = () =>
    topTierCount < MAX_SEARCH_RESULTS &&
    visited < MAX_SEARCH_VISITED &&
    performance.now() - start < MAX_SEARCH_MS;

  const budget = createTurnBudget(options);
  // BFS queue with `head++` cursor: shallow source files are explored first
  // without O(n) Array.shift overhead.
  const queue: Array<{
    dirAbs: string;
    relFromScope: string;
    depth: number;
    deferred: boolean;
  }> = [{ dirAbs: walkAbs, relFromScope: "", depth: 0, deferred: false }];
  let head = 0;

  while (head < queue.length) {
    throwIfAborted(options?.signal);
    if (!budgetLeft()) {
      budgetTruncated = true;
      break;
    }
    const frame = queue[head++];
    if (!frame) break;
    if (frame.depth > MAX_SEARCH_DEPTH) {
      budgetTruncated = true;
      continue;
    }
    let dirents: Dirent[];
    try {
      dirents = await readdir(frame.dirAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    options?.onProgress?.();

    const regularDirs: typeof queue = [];
    const deferredDirs: typeof queue = [];
    let exhausted = false;

    for (const d of dirents) {
      await budget.tick();
      visited++;
      if (!budgetLeft()) {
        budgetTruncated = true;
        exhausted = true;
        break;
      }
      const name = String(d.name);
      if (SEARCH_SKIP_DIRS.has(name)) continue;
      if (!includeHidden && name.startsWith(".")) continue;
      const childAbs = join(frame.dirAbs, name);
      let isSymlink: boolean;
      let isDir: boolean;
      if (direntHasKnownType(d)) {
        isSymlink = d.isSymbolicLink();
        isDir = !isSymlink && d.isDirectory();
      } else {
        try {
          const lst = await lstat(childAbs);
          isSymlink = lst.isSymbolicLink();
          isDir = !isSymlink && lst.isDirectory();
        } catch {
          isSymlink = false;
          isDir = false;
        }
      }
      if (await entryIsBlocked(childAbs, isSymlink, resolvedPolicy)) continue;
      const childRel = frame.relFromScope
        ? `${frame.relFromScope}/${name}`
        : name;
      const childDeferred =
        frame.deferred || (fuzzy && isDir && FUZZY_DEFER_DIRS.has(name));
      const matched = scoreSearchMatch(
        name.toLowerCase(),
        childRel.toLowerCase(),
        q,
        frame.depth,
        fuzzy,
        childDeferred,
      );
      if (matched) {
        let hitIsDir = isDir;
        if (isSymlink) {
          // Don't recurse infinitely into directory symlinks during search,
          // and only stat symlinks that actually match the query.
          try {
            hitIsDir = (await stat(childAbs)).isDirectory();
          } catch {
            hitIsDir = false;
          }
        }
        addHit(
          childAbs,
          name,
          childRel,
          hitIsDir,
          matched.tier,
          matched.score,
          frame.depth,
        );
      }
      if (isDir && !isSymlink) {
        const nextFrame = {
          dirAbs: childAbs,
          relFromScope: childRel,
          depth: frame.depth + 1,
          deferred: childDeferred,
        };
        if (fuzzy && childDeferred) deferredDirs.push(nextFrame);
        else regularDirs.push(nextFrame);
      }
    }

    if (exhausted) break;
    for (const dir of regularDirs) queue.push(dir);
    for (const dir of deferredDirs) queue.push(dir);
  }

  candidates.sort(compareScoredHits);
  return {
    results: candidates.map((entry) => entry.hit),
    truncated: totalMatched > MAX_SEARCH_RESULTS || budgetTruncated,
  };
}

export async function readUserFile(
  cwd: string,
  rawPath: string,
  options?: UserFileOpOptions,
): Promise<UserFileReadResult> {
  try {
    throwIfAborted(options?.signal);
    const abs = resolveUserPath(cwd, rawPath);
    if (abs === MACHINE_ROOT) throw new UserFileError("not-file", "Not a file");
    await assertPathPermitted(abs, "read", options?.policy);
    const preStat = await stat(abs);
    if (!preStat.isFile())
      throw new UserFileError("not-file", `Not a file: ${rawPath}`);
    const wire = toWirePath(cwd, abs);
    const name = basename(abs) || rawPath;
    const ext = extname(name).toLowerCase();
    if (IMAGE_MIME[ext]) {
      return {
        kind: "image",
        path: wire,
        absPath: abs,
        name,
        size: preStat.size,
        mimeType: IMAGE_MIME[ext],
      };
    }

    throwIfAborted(options?.signal);
    const handle = await open(abs, "r");
    let st: Stats;
    let buf: Buffer;
    let bytesRead = 0;
    let readLen = 0;
    try {
      st = await handle.stat();
      if (!st.isFile())
        throw new UserFileError("not-file", `Not a file: ${rawPath}`);
      readLen = Math.min(st.size, MAX_PREVIEW_BYTES);
      buf = Buffer.alloc(readLen);
      while (bytesRead < readLen) {
        throwIfAborted(options?.signal);
        const { bytesRead: n } = await handle.read(
          buf,
          bytesRead,
          readLen - bytesRead,
          bytesRead,
        );
        if (n <= 0) break;
        bytesRead += n;
        options?.onProgress?.();
      }
    } finally {
      await handle.close().catch(() => {});
    }

    const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
    const whole = bytesRead === st.size || bytesRead < readLen;
    if (slice.includes(0)) {
      return {
        kind: "binary",
        path: wire,
        absPath: abs,
        name,
        size: st.size,
        mimeType: mimeForFile(name),
      };
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(slice, {
        stream: !whole,
      });
      return {
        kind: "text",
        path: wire,
        absPath: abs,
        name,
        text,
        size: st.size,
        limited: !whole,
        editable: whole && st.size <= MAX_SAVE_BYTES,
      };
    } catch {
      return {
        kind: "binary",
        path: wire,
        absPath: abs,
        name,
        size: st.size,
        mimeType: mimeForFile(name),
      };
    }
  } catch (error) {
    throw mapErrno(error, "Failed to read file");
  }
}

export async function writeUserFile(
  cwd: string,
  rawPath: string,
  text: string,
  options?: UserFileOpOptions,
): Promise<{ path: string; absPath: string; size: number }> {
  try {
    throwIfAborted(options?.signal);
    const abs = resolveUserPath(cwd, rawPath);
    if (abs === MACHINE_ROOT) throw new UserFileError("not-file", "Not a file");
    await assertPathPermitted(abs, "write", options?.policy);
    const size = Buffer.byteLength(text, "utf8");
    if (size > MAX_SAVE_BYTES)
      throw new UserFileError(
        "oversize",
        `File exceeds ${Math.round(MAX_SAVE_BYTES / 1024 / 1024)} MiB save limit`,
        413,
      );

    // Follow symlinks so atomic replacement updates the target file instead of
    // replacing the symlink itself; preserve hardlinks by updating in place.
    const lst = await lstat(abs);
    const targetAbs = lst.isSymbolicLink() ? await realpath(abs) : abs;
    if (targetAbs !== abs)
      await assertPathPermitted(targetAbs, "write", options?.policy);
    const st = lst.isSymbolicLink() ? await stat(targetAbs) : lst;
    if (!st.isFile())
      throw new UserFileError("not-file", `Not a file: ${rawPath}`);

    throwIfAborted(options?.signal);
    const bytes = Buffer.from(text, "utf8");

    if (st.nlink > 1) {
      await retryWindowsAsync(
        () => writeFile(targetAbs, bytes),
        options?.signal,
      );
      return { path: toWirePath(cwd, abs), absPath: abs, size };
    }

    const tmpAbs = join(
      dirname(targetAbs),
      `.cadence-write-${randomUUID()}.tmp`,
    );
    let handle: FileHandle;
    try {
      handle = await open(
        tmpAbs,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // Writable file inside a read-only parent directory: fall back to async in-place write.
      if (code === "EACCES" || code === "EPERM") {
        await retryWindowsAsync(
          () => writeFile(targetAbs, bytes),
          options?.signal,
        );
        return { path: toWirePath(cwd, abs), absPath: abs, size };
      }
      throw err;
    }

    let closed = false;
    try {
      await handle.writeFile(bytes);
      const originalMode = st.mode & 0o777;
      if (!IS_WIN32 && originalMode !== 0o600) {
        await handle.chmod(originalMode).catch(() => {});
      }
      await handle.close();
      closed = true;
      throwIfAborted(options?.signal);
      await retryWindowsAsync(() => rename(tmpAbs, targetAbs), options?.signal);
    } catch (error) {
      if (!closed) await handle.close().catch(() => {});
      await unlink(tmpAbs).catch(() => {});
      throw error;
    }

    return { path: toWirePath(cwd, abs), absPath: abs, size };
  } catch (error) {
    throw mapErrno(error, "Failed to save file");
  }
}

export async function createUserEntry(
  cwd: string,
  rawDir: string,
  rawName: string,
  kind: "file" | "dir",
  options?: UserFileOpOptions,
): Promise<{
  path: string;
  absPath: string;
  name: string;
  directory: boolean;
}> {
  try {
    throwIfAborted(options?.signal);
    const baseAbs = resolveUserPath(cwd, rawDir);
    if (baseAbs === MACHINE_ROOT)
      throw new UserFileError("protected", "Cannot create at machine root");
    await assertPathPermitted(baseAbs, "write", options?.policy);
    const baseStat = await stat(baseAbs);
    if (!baseStat.isDirectory())
      throw new UserFileError("not-directory", `Not a directory: ${rawDir}`);
    const segments = parseNestedRelativeName(rawName);
    const targetAbs = join(baseAbs, ...segments);
    await assertPathPermitted(targetAbs, "write", options?.policy);
    if (await lstatOptional(targetAbs))
      throw new UserFileError("exists", `Already exists: ${rawName}`, 409);
    throwIfAborted(options?.signal);
    if (segments.length > 1) {
      await mkdir(dirname(targetAbs), { recursive: true });
    }
    if (kind === "dir") {
      // Non-recursive leaf mkdir lets the kernel reject concurrent duplicates with EEXIST.
      await mkdir(targetAbs);
    } else {
      await writeFile(targetAbs, "", { flag: "wx" });
    }
    return {
      path: toWirePath(cwd, targetAbs),
      absPath: targetAbs,
      name: segments[segments.length - 1],
      directory: kind === "dir",
    };
  } catch (error) {
    throw mapErrno(error, "Failed to create entry");
  }
}

export async function renameUserEntry(
  cwd: string,
  rawPath: string,
  rawNewName: string,
  options?: UserFileOpOptions,
): Promise<{ path: string; absPath: string; name: string }> {
  try {
    throwIfAborted(options?.signal);
    if (isProtectedRoot(rawPath))
      throw new UserFileError("protected", `Cannot rename: ${rawPath}`);
    const srcAbs = resolveUserPath(cwd, rawPath);
    if (isProtectedRoot(absToWirePosix(srcAbs)))
      throw new UserFileError("protected", `Cannot rename: ${srcAbs}`);
    await assertPathPermitted(srcAbs, "remove", options?.policy);
    const srcStat = await lstat(srcAbs);
    const name = validateSegment(rawNewName);
    const destAbs = join(dirname(srcAbs), name);
    await assertPathPermitted(destAbs, "write", options?.policy);
    if (destAbs === srcAbs)
      return { path: toWirePath(cwd, srcAbs), absPath: srcAbs, name };
    if (destAbs.toLowerCase() === srcAbs.toLowerCase()) {
      const existing = await lstatOptional(destAbs);
      if (existing) {
        // Two case-distinct hardlinks are not a case-insensitive alias.
        const names = await readdir(dirname(srcAbs));
        if (
          !sameEntry(existing, srcStat) ||
          (names.includes(basename(srcAbs)) && names.includes(name))
        )
          throw new UserFileError("exists", `Already exists: ${name}`, 409);
        throwIfAborted(options?.signal);
        await retryWindowsAsync(() => rename(srcAbs, destAbs), options?.signal);
        return { path: toWirePath(cwd, destAbs), absPath: destAbs, name };
      }
    }
    await moveExclusive(srcAbs, destAbs, srcStat, options);
    return { path: toWirePath(cwd, destAbs), absPath: destAbs, name };
  } catch (error) {
    throw mapErrno(error, "Failed to rename entry");
  }
}

async function copySymlinkVerbatim(src: string, dest: string): Promise<void> {
  const linkTarget = await readlink(src);
  if (!IS_WIN32) {
    await symlink(linkTarget, dest);
    return;
  }
  let type: "file" | "dir" = "file";
  try {
    if ((await stat(src)).isDirectory()) type = "dir";
  } catch {}
  await symlink(linkTarget, dest, type);
}

/** Iterative, bounded-concurrency, cancellable recursive remove.
 * Never follows symlinks; yields cooperatively and refreshes progress hooks. */
async function removeTreeAsync(
  targetAbs: string,
  options?: UserFileOpOptions,
  verify?: (path: string) => Promise<void>,
): Promise<void> {
  throwIfAborted(options?.signal);
  const rootStat = await lstat(targetAbs);
  if (verify) await verify(targetAbs);
  if (!rootStat.isDirectory()) {
    if (IS_WIN32 && rootStat.isSymbolicLink()) {
      try {
        await retryWindowsAsync(() => unlink(targetAbs), options?.signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "EPERM" || code === "EISDIR") {
          await retryWindowsAsync(() => rmdir(targetAbs), options?.signal);
        } else {
          throw error;
        }
      }
      return;
    }
    await retryWindowsAsync(() => unlink(targetAbs), options?.signal);
    return;
  }

  const budget = createTurnBudget(options);
  const stack: Array<{ dir: string; expanded: boolean }> = [
    { dir: targetAbs, expanded: false },
  ];

  while (stack.length > 0) {
    throwIfAborted(options?.signal);
    const frame = stack[stack.length - 1];
    if (frame.expanded) {
      stack.pop();
      if (verify) await verify(frame.dir);
      await retryWindowsAsync(() => rmdir(frame.dir), options?.signal);
      options?.onProgress?.();
      continue;
    }
    frame.expanded = true;
    if (verify && frame.dir !== targetAbs) await verify(frame.dir);
    const dirents = await readdir(frame.dir, { withFileTypes: true });
    options?.onProgress?.();

    const filesToUnlink: string[] = [];
    const subDirs: string[] = [];
    for (const d of dirents) {
      await budget.tick();
      const childAbs = join(frame.dir, String(d.name));
      if (direntHasKnownType(d)) {
        if (d.isDirectory() && !d.isSymbolicLink()) subDirs.push(childAbs);
        else filesToUnlink.push(childAbs);
      } else {
        const st = await lstat(childAbs);
        if (st.isDirectory() && !st.isSymbolicLink()) subDirs.push(childAbs);
        else filesToUnlink.push(childAbs);
      }
    }

    if (filesToUnlink.length > 0) {
      await runBounded(
        filesToUnlink,
        TREE_IO_CONCURRENCY,
        async (filePath) => {
          options?.onProgress?.();
          if (verify) await verify(filePath);
          if (IS_WIN32) {
            try {
              await retryWindowsAsync(() => unlink(filePath), options?.signal);
            } catch (error) {
              const code = (error as NodeJS.ErrnoException)?.code;
              if (code === "EPERM" || code === "EISDIR") {
                await retryWindowsAsync(() => rmdir(filePath), options?.signal);
              } else {
                throw error;
              }
            }
          } else {
            await unlink(filePath);
          }
        },
        options?.signal,
      );
    }

    for (let i = subDirs.length - 1; i >= 0; i--) {
      stack.push({ dir: subDirs[i], expanded: false });
    }
  }
}

function sameEntry(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(before: Stats, after: Stats): boolean {
  return (
    sameEntry(before, after) &&
    (before.isDirectory() ||
      (before.size === after.size && before.mtimeMs === after.mtimeMs))
  );
}

/** A move may remove only the entries it copied, not a save, replacement or
 * new child that arrived while the other filesystem was being populated. */
type MoveCopies = Map<string, { source: Stats; destination: Stats }>;

async function checkCopy(
  copies: MoveCopies,
  src: string,
  dest: string,
  rollback = false,
): Promise<void> {
  const entry = copies.get(src);
  if (
    !entry ||
    !unchanged(entry.destination, await lstat(dest)) ||
    (!rollback && !unchanged(entry.source, await lstat(src)))
  ) {
    throw new Error(`Entry changed during move: ${src} -> ${dest}`);
  }
}

class RootCollisionError extends Error {
  readonly code = "EEXIST";
  constructor(message: string) {
    super(message);
    this.name = "RootCollisionError";
  }
}

/** Iterative, bounded-concurrency, cancellable recursive copy.
 * Preserves symlinks verbatim and file/dir permissions, refuses overwrites
 * atomically via O_EXCL / non-recursive mkdir, and cleans up partial output
 * if aborted or failed mid-copy. */
async function copyTreeAsync(
  srcAbs: string,
  destAbs: string,
  options?: UserFileOpOptions,
  copies?: MoveCopies,
): Promise<void> {
  throwIfAborted(options?.signal);
  const rootStat = await lstat(srcAbs);

  if (rootStat.isSymbolicLink()) {
    try {
      await copySymlinkVerbatim(srcAbs, destAbs);
      copies?.set(srcAbs, {
        source: rootStat,
        destination: await lstat(destAbs),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw new RootCollisionError(`Already exists: ${destAbs}`);
      }
      throw error;
    }
    return;
  }

  if (rootStat.isFile()) {
    try {
      await copyFile(srcAbs, destAbs, constants.COPYFILE_EXCL);
      copies?.set(srcAbs, {
        source: rootStat,
        destination: await lstat(destAbs),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw new RootCollisionError(`Already exists: ${destAbs}`);
      }
      throw error;
    }
    return;
  }

  if (!rootStat.isDirectory()) {
    throw new UserFileError(
      "io",
      `Cannot copy special file: ${basename(srcAbs)}`,
      400,
    );
  }

  const rootMode = rootStat.mode & 0o777;
  const writableRootMode = rootMode | 0o700;
  try {
    await mkdir(destAbs, IS_WIN32 ? undefined : { mode: writableRootMode });
    copies?.set(srcAbs, {
      source: rootStat,
      destination: await lstat(destAbs),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new RootCollisionError(`Already exists: ${destAbs}`);
    }
    throw error;
  }

  const budget = createTurnBudget(options);
  const dirQueue: Array<{ srcDir: string; destDir: string }> = [
    { srcDir: srcAbs, destDir: destAbs },
  ];
  const postChmod: Array<{ dir: string; mode: number }> = [];
  if (!IS_WIN32 && rootMode !== writableRootMode) {
    postChmod.push({ dir: destAbs, mode: rootMode });
  }

  try {
    let head = 0;
    while (head < dirQueue.length) {
      throwIfAborted(options?.signal);
      const { srcDir, destDir } = dirQueue[head++];
      const dirents = await readdir(srcDir, { withFileTypes: true });
      options?.onProgress?.();

      await runBounded(
        dirents,
        TREE_IO_CONCURRENCY,
        async (d) => {
          await budget.tick();
          const name = String(d.name);
          const childSrc = join(srcDir, name);
          const childDest = join(destDir, name);
          const childStat = await lstat(childSrc);
          if (childStat.isSymbolicLink()) {
            await copySymlinkVerbatim(childSrc, childDest);
          } else if (childStat.isDirectory()) {
            const mode = childStat.mode & 0o777;
            const writableMode = mode | 0o700;
            await mkdir(
              childDest,
              IS_WIN32 ? undefined : { mode: writableMode },
            );
            dirQueue.push({ srcDir: childSrc, destDir: childDest });
            if (!IS_WIN32 && mode !== writableMode) {
              postChmod.push({ dir: childDest, mode });
            }
          } else if (childStat.isFile()) {
            await copyFile(childSrc, childDest, constants.COPYFILE_EXCL);
          } else {
            throw new UserFileError(
              "io",
              `Cannot copy special file: ${name}`,
              400,
            );
          }
          copies?.set(childSrc, {
            source: childStat,
            destination: await lstat(childDest),
          });
        },
        options?.signal,
      );
    }

    // Restore read-only directory permissions bottom-up after all children exist.
    throwIfAborted(options?.signal);
    for (let i = postChmod.length - 1; i >= 0; i--) {
      const item = postChmod[i];
      await chmod(item.dir, item.mode).catch(() => {});
    }
  } catch (error) {
    // Roll back partially created destination tree without touching the source.
    for (const item of postChmod) {
      await chmod(item.dir, item.mode | 0o700).catch(() => {});
    }
    await removeTreeAsync(
      destAbs,
      undefined,
      copies &&
        ((dest) =>
          checkCopy(copies, join(srcAbs, relative(destAbs, dest)), dest, true)),
    ).catch(() => {});
    throw error;
  }
}

/** POSIX rename can replace an existing empty directory. Claim the name with
 * mkdir first; rename cannot replace a non-empty directory, file or symlink.
 * Windows already refuses to rename directories onto existing entries. */
async function moveDirectory(
  src: string,
  dest: string,
  signal?: AbortSignal,
): Promise<void> {
  if (IS_WIN32) {
    await retryWindowsAsync(async () => {
      try {
        await rename(src, dest);
      } catch (error) {
        if (await lstatOptional(dest))
          throw new RootCollisionError(`Already exists: ${dest}`);
        throw error;
      }
    }, signal);
    return;
  }
  await mkdir(dest, { mode: 0o700 });
  const reservation = await lstat(dest);
  try {
    throwIfAborted(signal);
    await rename(src, dest);
  } catch (error) {
    // Never recursively clean a reservation: another writer may have used it.
    const current = await lstatOptional(dest);
    if (current && sameEntry(reservation, current)) {
      try {
        await rmdir(dest);
      } catch (cleanup) {
        if ((cleanup as NodeJS.ErrnoException).code === "ENOTEMPTY")
          throw new RootCollisionError(`Already exists: ${dest}`);
        throw cleanup;
      }
    }
    throw error;
  }
}

async function moveExclusive(
  src: string,
  dest: string,
  source: Stats,
  options?: CopyUserEntryOptions,
): Promise<void> {
  throwIfAborted(options?.signal);
  let copies: MoveCopies | undefined;
  try {
    if (source.isDirectory()) {
      await moveDirectory(src, dest, options?.signal);
      return;
    }
    // link creates the name exclusively and preserves the inode (including
    // symlinks on POSIX); a competing create or move wins with EEXIST.
    await retryWindowsAsync(() => link(src, dest), options?.signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code !== "EXDEV" &&
      (source.isDirectory() ||
        (code !== "EPERM" &&
          code !== "ENOTSUP" &&
          code !== "ENOSYS" &&
          code !== "EMLINK"))
    )
      throw error;
    copies = new Map();
    await copyTreeAsync(src, dest, options, copies);
  }

  // Publication is irreversible: rollback here could destroy the only copy.
  try {
    if (copies) {
      await removeTreeAsync(
        src,
        {
          signal: options?.cleanupSignal,
          onProgress: options?.onProgress,
        },
        (path) => checkCopy(copies, path, join(dest, relative(src, path))),
      );
    } else {
      const [original, published] = await Promise.all([
        lstat(src),
        lstat(dest),
      ]);
      if (!sameEntry(source, original) || !sameEntry(source, published))
        throw new Error("Entry changed during move");
      await retryWindowsAsync(() => unlink(src), options?.cleanupSignal);
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new UserFileError(
      "partial-move",
      `Destination created: ${dest}. Source cleanup failed; ${src} may still exist or be partially removed. ${detail}`,
      500,
      { cause },
    );
  }
}

async function dedupeCopyDest(
  dest: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  if (!(await lstatOptional(dest))) return dest;
  const dir = dirname(dest);
  const base = basename(dest);
  const ext = extname(base);
  const stem = ext && base !== ext ? base.slice(0, -ext.length) : base;
  const suffix = ext && base !== ext ? ext : "";
  for (let i = 1; i < 1000; i++) {
    throwIfAborted(signal);
    const candidate = join(
      dir,
      `${stem} copy${i === 1 ? "" : ` ${i}`}${suffix}`,
    );
    if (!(await lstatOptional(candidate))) return candidate;
  }
  return join(
    dir,
    `${stem} copy ${Date.now()}-${randomUUID().slice(0, 6)}${suffix}`,
  );
}

export async function copyUserEntry(
  cwd: string,
  rawSrc: string,
  rawDestDir: string,
  move = false,
  options?: CopyUserEntryOptions,
): Promise<{ path: string; absPath: string; name: string }> {
  try {
    throwIfAborted(options?.signal);
    if (isProtectedRoot(rawSrc))
      throw new UserFileError("protected", `Cannot copy/move: ${rawSrc}`);
    const srcAbs = resolveUserPath(cwd, rawSrc);
    if (isProtectedRoot(absToWirePosix(srcAbs)))
      throw new UserFileError("protected", `Cannot copy/move: ${srcAbs}`);
    await assertPathPermitted(
      srcAbs,
      move ? "remove" : "read",
      options?.policy,
    );
    const srcStat = await lstat(srcAbs);
    const destDirAbs = resolveUserPath(cwd, rawDestDir);
    if (destDirAbs === MACHINE_ROOT)
      throw new UserFileError("protected", "Cannot target machine root");
    await assertPathPermitted(destDirAbs, "write", options?.policy);
    if (!(await stat(destDirAbs)).isDirectory())
      throw new UserFileError(
        "not-directory",
        `Target is not a directory: ${rawDestDir}`,
      );
    const prefix = srcAbs.endsWith(sep) ? srcAbs : `${srcAbs}${sep}`;
    if (destDirAbs === srcAbs || destDirAbs.startsWith(prefix))
      throw new UserFileError(
        "self-target",
        "Cannot copy or move a folder into itself",
      );
    if (!srcStat.isSymbolicLink() && srcStat.isDirectory()) {
      const [realSrc, realDest] = await Promise.all([
        realpath(srcAbs),
        realpath(destDirAbs),
      ]);
      const realPrefix = realSrc.endsWith(sep) ? realSrc : `${realSrc}${sep}`;
      if (realDest === realSrc || realDest.startsWith(realPrefix))
        throw new UserFileError(
          "self-target",
          "Cannot copy or move a folder into itself",
        );
    }
    throwIfAborted(options?.signal);
    const base = basename(srcAbs);
    let destAbs = join(destDirAbs, base);
    await assertPathPermitted(destAbs, "write", options?.policy);
    if (move) {
      if (destAbs === srcAbs)
        return { path: toWirePath(cwd, srcAbs), absPath: srcAbs, name: base };
      await moveExclusive(srcAbs, destAbs, srcStat, options);
    } else {
      for (let attempt = 0; attempt < COPY_DEDUPE_RETRIES; attempt++) {
        destAbs = await dedupeCopyDest(join(destDirAbs, base), options?.signal);
        try {
          await copyTreeAsync(srcAbs, destAbs, options);
          break;
        } catch (err) {
          if (
            err instanceof RootCollisionError &&
            attempt < COPY_DEDUPE_RETRIES - 1
          ) {
            continue;
          }
          throw err;
        }
      }
    }
    return {
      path: toWirePath(cwd, destAbs),
      absPath: destAbs,
      name: basename(destAbs),
    };
  } catch (error) {
    throw mapErrno(
      error,
      move ? "Failed to move entry" : "Failed to copy entry",
    );
  }
}

export async function deleteUserEntry(
  cwd: string,
  rawPath: string,
  options?: UserFileOpOptions,
): Promise<{ deleted: true; path: string }> {
  try {
    throwIfAborted(options?.signal);
    if (!rawPath.trim() || isProtectedRoot(rawPath))
      throw new UserFileError("protected", `Cannot delete: ${rawPath}`);
    const srcAbs = resolveUserPath(cwd, rawPath);
    if (isProtectedRoot(absToWirePosix(srcAbs)))
      throw new UserFileError("protected", `Cannot delete: ${srcAbs}`);
    await assertPathPermitted(srcAbs, "remove", options?.policy);
    await removeTreeAsync(srcAbs, options);
    return { deleted: true, path: rawPath };
  } catch (error) {
    throw mapErrno(error, "Failed to delete entry");
  }
}

export async function prepareUploadTarget(
  cwd: string,
  rawDir: string,
  rawName: string,
  options?: UserFileOpOptions,
): Promise<{ destAbs: string; wirePath: string; name: string }> {
  try {
    throwIfAborted(options?.signal);
    const dirAbs = resolveUserPath(cwd, rawDir);
    if (dirAbs === MACHINE_ROOT)
      throw new UserFileError("protected", "Cannot upload to machine root");
    await assertPathPermitted(dirAbs, "write", options?.policy);
    const name = validateSegment(rawName);
    const existingDir = await lstatOptional(dirAbs);
    if (existingDir) {
      const dirStat = existingDir.isSymbolicLink()
        ? await stat(dirAbs)
        : existingDir;
      if (!dirStat.isDirectory())
        throw new UserFileError("not-directory", `Not a directory: ${rawDir}`);
    } else {
      await mkdir(dirAbs, { recursive: true });
    }
    const destAbs = join(dirAbs, name);
    await assertPathPermitted(destAbs, "write", options?.policy);
    if (await lstatOptional(destAbs))
      throw new UserFileError("exists", `Already exists: ${name}`, 409);
    return { destAbs, wirePath: toWirePath(cwd, destAbs), name };
  } catch (error) {
    throw mapErrno(error, "Failed to prepare upload");
  }
}

/** Best-effort removal of a temporary upload file with Windows transient-lock retries. */
export async function removeTempUploadFile(tempAbs: string): Promise<void> {
  await retryWindowsAsync(() => unlink(tempAbs)).catch(() => {});
}

/** Publish a completed upload temp file to its final destination atomically
 * and exclusively (409 on EEXIST), with Windows transient-lock retries and a
 * safe `COPYFILE_EXCL` fallback on filesystems that do not support hard links. */
export async function publishUploadFile(
  tempAbs: string,
  destAbs: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  let published = false;
  try {
    try {
      await retryWindowsAsync(() => link(tempAbs, destAbs), signal);
      published = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new UserFileError("exists", "File already exists", 409);
      }
      if (
        code !== "EPERM" &&
        code !== "ENOTSUP" &&
        code !== "ENOSYS" &&
        code !== "EMLINK"
      ) {
        throw err;
      }
      // Fallback for filesystems without hard-link support (e.g. FAT32/exFAT/SMB).
      throwIfAborted(signal);
      await retryWindowsAsync(
        () => copyFile(tempAbs, destAbs, constants.COPYFILE_EXCL),
        signal,
      );
      published = true;
    }
  } catch (error) {
    if (error instanceof UserFileError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new UserFileError("exists", "File already exists", 409);
    }
    throw mapErrno(error, "Upload publish failed");
  } finally {
    if (published) {
      await removeTempUploadFile(tempAbs);
    }
  }
}

/** Opens the target file once and derives `size` from `fstat` on that exact
 * descriptor, eliminating TOCTOU size/type mismatches before HTTP streaming. */
export async function openRawFile(
  cwd: string,
  rawPath: string,
  options?: UserFileOpOptions,
): Promise<OpenedRawFile> {
  try {
    throwIfAborted(options?.signal);
    const abs = resolveUserPath(cwd, rawPath);
    if (abs === MACHINE_ROOT) throw new UserFileError("not-file", "Not a file");
    await assertPathPermitted(abs, "read", options?.policy);
    const preStat = await stat(abs);
    if (!preStat.isFile())
      throw new UserFileError("not-file", `Not a file: ${rawPath}`);
    throwIfAborted(options?.signal);
    const handle = await open(abs, "r");
    try {
      const st = await handle.stat();
      if (!st.isFile())
        throw new UserFileError("not-file", `Not a file: ${rawPath}`);
      throwIfAborted(options?.signal);
      const name = basename(abs) || "file";
      return {
        handle,
        absPath: abs,
        name,
        size: st.size,
        mimeType: mimeForFile(name),
      };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  } catch (error) {
    throw mapErrno(error, "Failed to open file");
  }
}
