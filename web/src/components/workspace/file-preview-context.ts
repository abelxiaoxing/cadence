/** Lightweight external store linking chat/diff file references into App's
 * central FilePreviewLayer without threading callbacks through memoized turn rows. */
import { useSyncExternalStore } from "react";

export type PreviewOpenerSource = "tree" | "chat";

export interface FilePreviewLinkApi {
  baseCwd: string;
  open(path: string, turnCwd?: string, line?: number): void;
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

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "makefile",
  "dockerfile",
  "readme",
  "license",
  "gemfile",
  "rakefile",
  "procfile",
  "justfile",
  "vagrantfile",
]);

/** Parse a strictly project-relative Markdown file href (with optional `#L12`,
 * `#L12-L20`, or `:12` / `:12:3` line anchor). Rejects schemes, absolute paths,
 * `..` traversal, private state paths, and non-file bare words. */
export function parseProjectRelativeFileHref(
  rawHref: string,
): { path: string; line?: number } | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.includes("\0") || /\s/.test(trimmed)) return null;
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("?")
  )
    return null;
  // Reject any URI scheme (http:, https:, javascript:, mailto:, file:, data:, etc.)
  // and Windows drive prefixes (C:\ or C:/).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/|[\\/]|[^0-9])/.test(trimmed))
    return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null;

  let pathPart = trimmed;
  let line: number | undefined;
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx >= 0) {
    const frag = pathPart.slice(hashIdx + 1);
    pathPart = pathPart.slice(0, hashIdx);
    const lineMatch = /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(frag);
    if (lineMatch) {
      const parsed = Number.parseInt(lineMatch[1], 10);
      if (parsed >= 1 && Number.isSafeInteger(parsed)) line = parsed;
    } else if (frag) {
      return null;
    }
  }
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx >= 0) return null;
  if (line === undefined) {
    const colonMatch = /:(\d+)(?::\d+)?$/.exec(pathPart);
    if (colonMatch) {
      const parsed = Number.parseInt(colonMatch[1], 10);
      if (parsed >= 1 && Number.isSafeInteger(parsed)) {
        line = parsed;
        pathPart = pathPart.slice(0, colonMatch.index);
      }
    }
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  const norm = normPosix(decoded).replace(/^\.\//, "");
  if (!norm || norm === "." || norm === "..") return null;
  const segments = norm.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  if (PRIVATE_SEGMENT_RE.test(norm) || PRIVATE_FILE_RE.test(norm)) return null;

  const base = segments[segments.length - 1];
  const looksLikeFile =
    segments.length > 1 ||
    /\.[A-Za-z0-9]{1,12}$/.test(base) ||
    KNOWN_EXTENSIONLESS_FILES.has(base.toLowerCase());
  if (!looksLikeFile) return null;

  return line !== undefined ? { path: norm, line } : { path: norm };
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
