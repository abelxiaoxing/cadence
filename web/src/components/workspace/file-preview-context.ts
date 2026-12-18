/** Lightweight external store linking chat/diff file references into App's
 * central FilePreviewLayer without threading callbacks through memoized turn rows. */
import { useSyncExternalStore } from "react";

export type PreviewOpenerSource = "tree" | "chat";

export interface FilePreviewLinkApi {
  baseCwd: string;
  open(path: string, turnCwd?: string): void;
}

let currentLink: FilePreviewLinkApi | null = null;
const listeners = new Set<() => void>();

export function registerFilePreviewLink(
  api: FilePreviewLinkApi | null,
): () => void {
  currentLink = api;
  for (const listener of listeners) listener();
  return () => {
    if (currentLink === api) {
      currentLink = null;
      for (const listener of listeners) listener();
    }
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): FilePreviewLinkApi | null {
  return currentLink;
}

export function useFilePreviewLink(): FilePreviewLinkApi | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

const PRIVATE_SEGMENT_RE =
  /(?:^|\/)(?:cadence-assistant-v1|service-registry-v1|cadence-workbench-v1)(?:\/|$)/i;
const PRIVATE_FILE_RE = /(?:^|\/)(?:auth\.json|server\.json)$/i;
// Matches real delivery worktree layouts:
//   .../cadence-worktrees-v1/<privateRoot>/<runId>/integration/<rel>
//   .../cadence-worktrees-v1/<privateRoot>/<runId>/merge-<uuid>/<rel>
//   .../cadence-worktrees-v1/<privateRoot>/<runId>/tasks/<taskId>/<rel>
const WORKTREE_PREFIX_RE =
  /\/cadence-worktrees-v1\/[^/]+\/[^/]+\/(?:tasks\/[^/]+|[^/]+)\/(.+)$/i;

function normPosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/\/+$/, "");
}

function isAbsPath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:(?:[\\/]|$)/.test(p);
}

function stripBasePrefix(absPath: string, baseCwd: string): string | null {
  const normAbs = normPosix(absPath);
  const normBase = normPosix(baseCwd);
  if (!normBase) return null;
  if (normAbs === normBase) return "";
  const prefix = `${normBase}/`;
  if (normAbs.startsWith(prefix)) return normAbs.slice(prefix.length);
  return null;
}

function isWorktreePath(p: string): boolean {
  return /(?:^|\/)cadence-worktrees-v1(?:\/|$)/i.test(normPosix(p));
}

/** Resolve a recorded tool path (`step.target` or `FileChangeCard.filePath`)
 * to a target readable by `/workbench/v1/files/read` against `baseCwd`.
 *
 * Maps isolated `cadence-worktrees-v1/<privateRoot>/<runId>/(integration|merge-*|tasks/<id>)/...`
 * paths back onto `baseCwd` so `cadenceFilePolicy` does not refuse them with
 * 403 `protected`, and refuses private service state / credential paths up front. */
export function resolvePreviewTarget(
  rawPath: string,
  baseCwd: string,
  turnCwd?: string,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || !baseCwd) return null;
  const norm = normPosix(trimmed);
  if (!norm || norm === "." || norm === "..") return null;
  if (PRIVATE_SEGMENT_RE.test(norm) || PRIVATE_FILE_RE.test(norm)) return null;

  if (isAbsPath(trimmed)) {
    if (isWorktreePath(trimmed)) {
      if (turnCwd && isWorktreePath(turnCwd)) {
        const rel = stripBasePrefix(trimmed, turnCwd);
        if (rel) return rel;
      }
      const match = WORKTREE_PREFIX_RE.exec(norm);
      return match?.[1] ? match[1] : null;
    }
    const insideBase = stripBasePrefix(trimmed, baseCwd);
    if (insideBase !== null) return insideBase || null;
    return trimmed;
  }

  const rel = norm.replace(/^\.\//, "");
  if (!rel || rel.startsWith("../") || rel === "..") return null;
  if (turnCwd && !isWorktreePath(turnCwd)) {
    const turnRel = stripBasePrefix(turnCwd, baseCwd);
    if (turnRel) return `${turnRel}/${rel}`;
    if (turnRel === "") return rel;
    const sep = turnCwd.startsWith("/") ? "/" : "\\";
    return `${turnCwd.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}`;
  }
  return rel;
}
