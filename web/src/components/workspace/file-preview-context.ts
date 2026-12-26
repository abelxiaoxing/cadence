/** Lightweight external store linking chat/diff file references into App's
 * central FilePreviewLayer without threading callbacks through memoized turn rows. */
import { useSyncExternalStore } from "react";

export type PreviewOpenerSource = "tree" | "chat";

export interface FilePreviewLinkApi {
  baseCwd: string;
  open(path: string, turnCwd?: string, line?: number, anchor?: string): void;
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

const IPV4_RE = /^\d+(?:\.\d+){3}$/;
const FILE_EXT_RE = /\.([A-Za-z0-9]{1,12})$/;
const WEB_HOST_TLDS = new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "app",
  "local",
  "internal",
  "edu",
  "gov",
  "localhost",
  "lan",
  "arpa",
]);

function extractFileExt(name: string): string | null {
  const match = FILE_EXT_RE.exec(name);
  if (!match || !/[A-Za-z]/.test(match[1])) return null;
  return match[1].toLowerCase();
}

function isWebHostnameSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (lower === "localhost" || IPV4_RE.test(lower)) return true;
  if (lower.startsWith(".")) return false;
  const ext = extractFileExt(lower);
  return ext !== null && WEB_HOST_TLDS.has(ext);
}

function parsePositiveSafeInt(digits: string): number | null {
  const value = Number.parseInt(digits, 10);
  return value >= 1 && Number.isSafeInteger(value) ? value : null;
}

function splitTrailingColonSuffix(
  pathPart: string,
): { base: string; suffix: string } | null {
  let i = pathPart.length;
  while (i > 0) {
    const ch = pathPart.charCodeAt(i - 1);
    if ((ch >= 48 && ch <= 57) || ch === 58 || ch === 45) i--;
    else break;
  }
  if (i === pathPart.length) return null;
  const colonIdx = pathPart.indexOf(":", i);
  if (colonIdx < 0) return null;
  return {
    base: pathPart.slice(0, colonIdx),
    suffix: pathPart.slice(colonIdx),
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

export interface ParsedProjectFileHref {
  path: string;
  line?: number;
  anchor?: string;
}

function parseProjectFileHrefInternal(
  rawHref: string,
  opts: {
    hostFilePath?: string;
    allowSectionAnchor?: boolean;
    autoLink?: boolean;
  },
): ParsedProjectFileHref | null {
  const trimmed = rawHref.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("?")
  )
    return null;

  let pathPart = trimmed;
  let line: number | undefined;
  let anchor: string | undefined;
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx >= 0) {
    const frag = pathPart.slice(hashIdx + 1);
    pathPart = pathPart.slice(0, hashIdx);
    const lineMatch = /^L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C(\d+))?)?$/i.exec(frag);
    if (lineMatch) {
      const parsed = parsePositiveSafeInt(lineMatch[1]);
      if (parsed === null) return null;
      let startCol: number | null = null;
      if (lineMatch[2] !== undefined) {
        startCol = parsePositiveSafeInt(lineMatch[2]);
        if (startCol === null) return null;
      }
      if (lineMatch[3] !== undefined) {
        const end = parsePositiveSafeInt(lineMatch[3]);
        if (end === null || end < parsed) return null;
        if (lineMatch[4] !== undefined) {
          const endCol = parsePositiveSafeInt(lineMatch[4]);
          if (
            endCol === null ||
            (end === parsed && startCol !== null && endCol < startCol)
          )
            return null;
        }
      }
      line = parsed;
    } else if (frag) {
      if (!opts.allowSectionAnchor || hasControlChar(frag)) return null;
      anchor = frag;
    }
  }
  if (!pathPart || /\s/.test(pathPart)) return null;
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx >= 0) return null;

  // Reject raw URI schemes and Windows drive prefixes before stripping `:line`.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/|[\\/]|[^0-9])/.test(pathPart))
    return null;
  if (/^[A-Za-z]:[\\/]/.test(pathPart)) return null;

  const colonSuffix = splitTrailingColonSuffix(pathPart);
  if (colonSuffix) {
    if (line !== undefined || anchor !== undefined) return null;
    const colonMatch = /^:(\d+)(?::(\d+)|-(\d+))?$/.exec(colonSuffix.suffix);
    if (!colonMatch) return null;
    const parsed = parsePositiveSafeInt(colonMatch[1]);
    if (parsed === null) return null;
    if (
      colonMatch[2] !== undefined &&
      parsePositiveSafeInt(colonMatch[2]) === null
    )
      return null;
    if (colonMatch[3] !== undefined) {
      const end = parsePositiveSafeInt(colonMatch[3]);
      if (end === null || end < parsed) return null;
    }
    line = parsed;
    pathPart = colonSuffix.base;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }

  // Re-validate AFTER percent-decoding so `%3A`, `%5C`, `%2F`, `%00`, etc.
  // cannot bypass scheme, drive, absolute-path, or control-char guards.
  if (
    !decoded ||
    hasControlChar(decoded) ||
    decoded.startsWith("#") ||
    decoded.startsWith("//") ||
    decoded.startsWith("/") ||
    decoded.startsWith("\\") ||
    decoded.startsWith("~") ||
    decoded.startsWith("?") ||
    DRIVE_PREFIX_RE.test(decoded) ||
    URI_SCHEME_RE.test(decoded)
  )
    return null;

  let norm: string;
  if (opts.hostFilePath !== undefined) {
    const normHost = normPosix(opts.hostFilePath).replace(/^\.\//, "");
    if (
      !normHost ||
      isAbsPath(normHost) ||
      normHost.startsWith("~") ||
      hasControlChar(normHost)
    )
      return null;
    const hostParts = normHost.split("/");
    if (hostParts.some((seg) => !seg || seg === "." || seg === ".."))
      return null;
    const stack = hostParts.slice(0, -1);
    const relNorm = normPosix(decoded);
    if (!relNorm) return null;
    for (const seg of relNorm.split("/")) {
      if (!seg) return null;
      if (seg === ".") continue;
      if (seg === "..") {
        if (stack.length === 0) return null;
        stack.pop();
        continue;
      }
      stack.push(seg);
    }
    if (stack.length === 0) return null;
    norm = stack.join("/");
  } else {
    norm = normPosix(decoded).replace(/^\.\//, "");
    if (!norm || norm === "." || norm === "..") return null;
    const segments = norm.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === ".."))
      return null;
  }

  if (PRIVATE_SEGMENT_RE.test(norm) || PRIVATE_FILE_RE.test(norm)) return null;

  const segments = norm.split("/");
  const first = segments[0];
  const base = segments[segments.length - 1];
  if (IPV4_RE.test(first)) return null;

  const baseHasFileExt = extractFileExt(base) !== null;
  const baseIsKnownFile = KNOWN_EXTENSIONLESS_FILES.has(base.toLowerCase());

  if (segments.length === 1) {
    if (isWebHostnameSegment(base)) return null;
    if (!baseHasFileExt && !baseIsKnownFile) return null;
  } else if (opts.autoLink) {
    if (isWebHostnameSegment(first) || (!baseHasFileExt && !baseIsKnownFile))
      return null;
  } else if (
    isWebHostnameSegment(first) &&
    !baseHasFileExt &&
    !baseIsKnownFile
  ) {
    return null;
  }

  return {
    path: norm,
    ...(line !== undefined ? { line } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

/** Parse a strictly project-relative Markdown file href (with optional `#L12`,
 * `#L12-L20`, `:12-20`, `:12` or `:12:3` line anchor). Rejects schemes, absolute paths,
 * `..` traversal, non-line section anchors, private state paths, IP/host/version
 * literals, out-of-range line numbers, and non-file bare words — both before and
 * after percent-decoding. */
export function parseProjectRelativeFileHref(
  rawHref: string,
): { path: string; line?: number } | null {
  const parsed = parseProjectFileHrefInternal(rawHref, {});
  if (!parsed) return null;
  return parsed.line !== undefined
    ? { path: parsed.path, line: parsed.line }
    : { path: parsed.path };
}

/** Parse an unquoted prose/inline-code file reference for auto-linking.
 * Stricter than explicit Markdown links: requires a valid line anchor, a real
 * file extension or known extensionless filename on the basename, and rejects
 * domain/registry-prefixed paths such as `ghcr.io/org/repo:1`. */
export function parseAutoLinkedFileReference(
  rawRef: string,
): { path: string; line: number } | null {
  const parsed = parseProjectFileHrefInternal(rawRef, { autoLink: true });
  if (!parsed || parsed.line === undefined) return null;
  return { path: parsed.path, line: parsed.line };
}

/** Resolve a Markdown file href relative to a known project-relative document
 * path (such as a previewed `.md` file), permitting lexically project-bounded
 * `..` traversal and `#section` anchors in addition to `#L12` / `:12` lines. */
export function resolveDocumentRelativeFileHref(
  rawHref: string,
  hostFilePath: string,
): ParsedProjectFileHref | null {
  return parseProjectFileHrefInternal(rawHref, {
    hostFilePath,
    allowSectionAnchor: true,
  });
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
