/** Bounded readonly Git workspace observation for the composer status line.
 * Never writes index/optional locks and never starts or stops an owner. */
import { execFile } from "node:child_process";
import { sanitizeText } from "../worker-redaction.ts";
import { gitArguments, gitEnvironment } from "../workspace.ts";
import { clipText } from "./contracts/workbench.ts";

export interface WorkspaceGitObservation {
  available: boolean;
  branch: string | null;
  detached: boolean;
  dirty: number;
  untracked: number;
  ahead: number;
  behind: number;
}

export function projectWorkspaceGit(
  observation: WorkspaceGitObservation,
  secrets: readonly string[],
) {
  const branch = observation.branch
    ? clipText(sanitizeText(observation.branch, secrets), 255).trim() || null
    : null;
  return {
    kind: "workspace-git" as const,
    ...observation,
    branch,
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

function parse(output: string): WorkspaceGitObservation {
  const tokens = output.split("\0");
  let branch: string | null = null;
  let detached = false;
  let dirty = 0;
  let untracked = 0;
  let ahead = 0;
  let behind = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith("# branch.head ")) {
      const head = token.slice("# branch.head ".length);
      if (head === "(detached)") detached = true;
      else branch = head;
    } else if (token.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+)(?: -(\d+))?$/u.exec(token);
      if (match) {
        ahead = Number(match[1]);
        behind = match[2] ? Number(match[2]) : 0;
      }
    } else if (token.startsWith("2 ")) {
      // Rename/copy entries carry the original path as one extra NUL token.
      dirty++;
      i++;
    } else if (token.startsWith("1 ") || token.startsWith("u ")) {
      dirty++;
    } else if (token.startsWith("? ")) {
      untracked++;
    }
  }
  return {
    available: true,
    branch,
    detached,
    dirty: Math.min(dirty, 1_000_000),
    untracked: Math.min(untracked, 1_000_000),
    ahead: Math.min(ahead, 1_000_000),
    behind: Math.min(behind, 1_000_000),
  };
}

function run(cwd: string): Promise<WorkspaceGitObservation> {
  return new Promise((resolve) => {
    execFile(
      "git",
      gitArguments([
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
      ]),
      {
        cwd,
        env: gitEnvironment(),
        timeout: TIMEOUT_MS,
        maxBuffer: MAX_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          resolve(unavailable());
          return;
        }
        try {
          resolve(parse(stdout));
        } catch {
          resolve(unavailable());
        }
      },
    );
  });
}

export function observeWorkspaceGit(
  cwd: string,
): Promise<WorkspaceGitObservation> {
  const now = Date.now();
  const hit = cache.get(cwd);
  if (hit && now - hit.at < CACHE_MS) return Promise.resolve(hit.value);
  if (hit?.pending) return hit.pending;
  const pending = run(cwd).then((value) => {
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
