/** Bounded readonly Git workspace observation for the composer. No optional
 * locks; only the aggregate observation is ever cached. */
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { sanitizeText, TextSanitizer } from "../worker-redaction.ts";
import {
  gitArguments,
  gitEnvironment,
  resolveWorkspaceAsync,
  safeDirectory,
} from "../workspace.ts";
import { ContractError } from "./contracts/core.ts";
import {
  clipText,
  validWorkspaceGitPath,
  WORKSPACE_GIT_LIMITS,
  type WorkbenchRead,
  type WorkbenchResult,
  type WorkspaceGitDetail,
} from "./contracts/workbench.ts";
import { inside, WorkbenchFiles } from "./workbench-files.ts";

export interface WorkspaceGitObservation {
  available: boolean;
  branch: string | null;
  upstream?: string;
  detached: boolean;
  dirty: number;
  untracked: number;
  ahead: number;
  behind: number;
}

type ChangeList = Extract<WorkspaceGitDetail, { kind: "list" }>;
type Change = ChangeList["files"][number];

function projectWorkspaceGit(
  observation: WorkspaceGitObservation,
  secrets: readonly string[],
) {
  const label = (value: string) =>
    clipText(sanitizeText(value, secrets), 255).trim();
  const { branch, upstream, ...summary } = observation;
  const remote = upstream && label(upstream);
  return {
    kind: "workspace-git" as const,
    ...summary,
    branch: (branch && label(branch)) || null,
    ...(remote ? { upstream: remote } : {}),
  };
}

const CACHE_MS = 2000;
const TIMEOUT_MS = 2500;
const MAX_BYTES = 256 * 1024;
const cache = new Map<
  string,
  {
    at: number;
    value: WorkspaceGitObservation;
    pending?: Promise<WorkspaceGitObservation>;
  }
>();

const unavailable = (): WorkspaceGitObservation => ({
  available: false,
  branch: null,
  detached: false,
  dirty: 0,
  untracked: 0,
  ahead: 0,
  behind: 0,
});

const execute = promisify(execFile);
async function git(cwd: string, args: string[]) {
  try {
    const { stdout } = await execute(
      "git",
      gitArguments([
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ]),
      {
        cwd,
        env: gitEnvironment(),
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    return { output: stdout, limited: false };
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
      error.message.startsWith("stdout") &&
      "stdout" in error &&
      typeof error.stdout === "string"
    )
      return { output: error.stdout, limited: true };
    throw new ContractError("unavailable");
  }
}

const statusArgs = [
  "status",
  "--porcelain=v2",
  "--branch",
  "--untracked-files=all",
  "--renames",
  "-z",
  "--",
  ".",
];

function parse(
  output: string,
  visit?: (token: string, from?: string) => void,
): WorkspaceGitObservation {
  const tokens = output.split("\0");
  // Never treat a partial record at the byte ceiling as a selectable filename.
  tokens.pop();
  const summary = unavailable();
  summary.available = true;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith("# branch.head ")) {
      const head = token.slice("# branch.head ".length);
      if (head === "(detached)") summary.detached = true;
      else summary.branch = head;
    } else if (token.startsWith("# branch.upstream ")) {
      summary.upstream = token.slice("# branch.upstream ".length);
    } else if (token.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+)(?: -(\d+))?$/u.exec(token);
      if (match) {
        summary.ahead = Math.min(Number(match[1]), 1_000_000);
        summary.behind = Math.min(Number(match[2] ?? 0), 1_000_000);
      }
    } else if (token.startsWith("2 ")) {
      const from = tokens[++i];
      if (from) {
        summary.dirty++;
        visit?.(token, from);
      }
    } else if (token.startsWith("1 ") || token.startsWith("u ")) {
      summary.dirty++;
      visit?.(token);
    } else if (token.startsWith("? ")) {
      summary.untracked++;
      visit?.(token);
    }
  }
  return summary;
}

export function observeWorkspaceGit(
  cwd: string,
): Promise<WorkspaceGitObservation> {
  const now = Date.now();
  const hit = cache.get(cwd);
  if (hit && now - hit.at < CACHE_MS) return Promise.resolve(hit.value);
  if (hit?.pending) return hit.pending;
  const pending = git(cwd, statusArgs)
    .then(({ output }) => parse(output), unavailable)
    .then((value) => {
      cache.set(cwd, { at: Date.now(), value });
      if (cache.size > 64) cache.delete(cache.keys().next().value as string);
      return value;
    });
  cache.set(cwd, {
    at: hit?.at ?? 0,
    value: hit?.value ?? unavailable(),
    pending,
  });
  return pending;
}

/** WorkbenchFiles checks exclusions and sensitive components before lstat.
 * Only a missing leaf (including deleted ancestors) may have no stat. */
function permitted(
  files: WorkbenchFiles,
  path: string,
  secrets: readonly string[],
) {
  if (
    !validWorkspaceGitPath(path) ||
    Buffer.byteLength(path) > WORKSPACE_GIT_LIMITS.path ||
    path.includes("\uFFFD") ||
    sanitizeText(path, secrets) !== path
  )
    return false;
  const absolute = join(files.root, path);
  try {
    if (!inside(files.root, absolute)) return false;
    safeDirectory(dirname(absolute));
    files.allowed(absolute);
    return lstatSync(absolute).isFile();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function change(
  token: string,
  from: string | undefined,
  prefix: string,
): Change | undefined {
  // v2 paths are always repository-relative, even with a cwd pathspec.
  // Skip fixed fields only: spaces (even leading spaces) belong to the name.
  const fields = token[0] === "?" ? 1 : token[0] === "1" ? 8 : from ? 9 : 10;
  let offset = 0;
  for (let i = 0; i < fields; i++) offset = token.indexOf(" ", offset) + 1;
  const path = token.slice(offset);
  if (!path.startsWith(prefix) || (from && !from.startsWith(prefix))) return;
  // Reject links and gitlinks even when deleted or replaced in the worktree.
  if (/ (?:120000|160000) /u.test(token.slice(0, offset))) return;
  return {
    path: path.slice(prefix.length),
    status: token[0] === "?" ? "??" : token.slice(2, 4),
    ...(from ? { from: from.slice(prefix.length) } : {}),
  };
}

function patch(text: string, limited: boolean, binary = false) {
  let end = WORKSPACE_GIT_LIMITS.diff;
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  return {
    text: text.slice(0, end),
    truncated: limited || text.length > end,
    binary,
  };
}

function newFile(files: WorkbenchFiles, path: string) {
  // Never let --no-index recursively read a directory or follow a replacement.
  try {
    const { text, limited } = files.read(path);
    const preview = text.slice(0, WORKSPACE_GIT_LIMITS.diff);
    const lines = preview ? preview.split("\n") : [];
    if (preview.endsWith("\n")) lines.pop();
    const hunk = lines.length
      ? `@@ -0,0 +1,${lines.length} @@\n+${lines.join("\n+")}\n`
      : "";
    return patch(
      `--- /dev/null\n+++ b/${path}\n${hunk}`,
      limited || preview.length < text.length,
    );
  } catch (error) {
    if (
      (error instanceof TypeError &&
        "code" in error &&
        error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") ||
      (error instanceof ContractError && error.code === "unsupported-context")
    )
      return patch("", false, true);
    throw error;
  }
}

async function tracked(
  cwd: string,
  file: Change,
  staged: boolean,
  secrets: readonly string[],
) {
  const paths = [file.path];
  if (file.from && /[RC]/u.test(file.status[staged ? 0 : 1] ?? ""))
    paths.push(file.from);
  const { output, limited } = await git(cwd, [
    "diff",
    ...(staged ? ["--cached"] : []),
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--relative",
    "--find-renames",
    "--raw",
    "-z",
    "--patch",
    "--",
    ...paths,
  ]);
  if (!output) return patch("", false);
  // Literal pathspecs still match whole subtrees. Check the raw file names
  // and modes before exposing the patch (including file/directory swaps).
  const boundary = output.indexOf("\0\0");
  if (boundary < 0) throw new ContractError("stale");
  const [metadata, ...names] = output.slice(0, boundary).split("\0");
  if (
    !metadata ||
    /(?:^:+| )(?:120000|160000) /u.test(metadata) ||
    !names.length ||
    names.some((name) => !paths.includes(name))
  )
    throw new ContractError("stale");
  const raw = output.slice(boundary + 2);
  if (raw.includes("\0") || /^Binary files /mu.test(raw))
    return patch("", false, true);
  return patch(new TextSanitizer(secrets).write(raw, !limited), limited);
}

export async function readWorkspaceGit(
  cwd: string,
  detail: Extract<WorkbenchRead, { kind: "workspace-git" }>["detail"],
  secrets: readonly string[],
  privateRoots: readonly string[],
): Promise<Extract<WorkbenchResult, { kind: "workspace-git" }>> {
  if (!detail)
    return projectWorkspaceGit(await observeWorkspaceGit(cwd), secrets);
  try {
    const files = new WorkbenchFiles(cwd, privateRoots, () => secrets);
    files.directory(cwd);
    const { root } = await resolveWorkspaceAsync(cwd);
    if (!inside(root, files.root)) throw new ContractError("forbidden");
    const subdir = relative(root, files.root).split(sep).join("/");
    const prefix = subdir ? `${subdir}/` : "";
    const { output, limited } = await git(files.root, statusArgs);
    const list: ChangeList = { kind: "list", files: [], truncated: limited };
    // A staged deletion can be re-created as untracked at the same path.
    const deleted = new Set<string>();
    let recreated = false;
    let remaining = 500 * 1024; // Leave room for the summary in a 512 KiB reply.
    const summary = parse(output, (token, from) => {
      if (list.files.length >= WORKSPACE_GIT_LIMITS.files || remaining <= 0) {
        list.truncated = true;
        return;
      }
      const file = change(token, from, prefix);
      if (
        !file ||
        !permitted(files, file.path, secrets) ||
        (file.from && !permitted(files, file.from, secrets))
      ) {
        list.truncated = true;
        return;
      }
      if (file.status === "D.") deleted.add(file.path);
      if (file.status === "??" && deleted.has(file.path)) {
        if (detail.kind === "diff" && detail.path === file.path)
          recreated = true;
        return;
      }
      remaining -= Buffer.byteLength(JSON.stringify(file)) + 1;
      if (remaining < 0) list.truncated = true;
      else list.files.push(file);
    });
    const result = projectWorkspaceGit(summary, secrets);
    if (detail.kind === "list") return { ...result, detail: list };
    const file = list.files.find((entry) => entry.path === detail.path);
    if (!file) throw new ContractError("stale");
    const untracked = file.status === "??" || recreated;
    const [staged, unstaged] = await Promise.all([
      file.status === "??" || file.status[0] === "."
        ? patch("", false)
        : tracked(files.root, file, true, secrets),
      untracked
        ? newFile(files, file.path)
        : file.status[1] === "."
          ? patch("", false)
          : tracked(files.root, file, false, secrets),
    ]);
    if (
      !permitted(files, file.path, secrets) ||
      (file.from && !permitted(files, file.from, secrets))
    )
      throw new ContractError("stale");
    return {
      ...result,
      detail: {
        kind: "diff",
        staged: staged.text,
        unstaged: unstaged.text,
        binary: staged.binary || unstaged.binary,
        truncated: staged.truncated || unstaged.truncated,
      },
    };
  } catch (error) {
    if (error instanceof ContractError) throw error;
    throw new ContractError("unavailable");
  }
}
