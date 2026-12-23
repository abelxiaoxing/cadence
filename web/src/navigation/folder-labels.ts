/** Pure path formatting helpers for folder buttons and recent-project lists.
 * Handles both POSIX (`/`) and Windows (`\`) separators cleanly. */

function trimTrailingSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed || path;
}

function pathSeparator(path: string): string {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

function splitSegments(path: string): string[] {
  const clean = trimTrailingSeparators(path);
  return clean.split(/[\\/]+/).filter(Boolean);
}

function isWindowsPath(path: string): boolean {
  return (
    (path.includes("\\") && !path.includes("/")) || /^[A-Za-z]:[\\/]/.test(path)
  );
}

export function canonicalPathKey(path: string): string {
  const norm = trimTrailingSeparators(path).replaceAll("\\", "/");
  return isWindowsPath(path) ? norm.toLowerCase() : norm;
}

/** Split a host folder path into its parent directory and final folder name. */
export function splitParentAndName(path: string): {
  parent: string;
  name: string;
  separator: string;
} {
  const sep = pathSeparator(path);
  const clean = trimTrailingSeparators(path);
  const cut = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (cut < 0) return { parent: "", name: clean, separator: sep };
  const name = clean.slice(cut + 1);
  if (!name) return { parent: "", name: clean, separator: sep };
  const rawParent = clean.slice(0, cut) || sep;
  const parent = /^[A-Za-z]:$/.test(rawParent)
    ? `${rawParent}${sep}`
    : rawParent;
  return { parent, name, separator: sep };
}

/** Compute the shortest unique trailing suffix for `path` among `allPaths`.
 * Unique basenames keep `prefix: ""`; colliding basenames (including nested
 * collisions like `a/foo/app` vs `b/foo/app`) grow leftward just enough to
 * distinguish them. */
export function shortestUniqueFolderLabel(
  path: string,
  allPaths: readonly string[],
): { prefix: string; name: string; separator: string } {
  const sep = pathSeparator(path);
  const segments = splitSegments(path);
  if (segments.length === 0) return { prefix: "", name: path, separator: sep };

  const selfKey = canonicalPathKey(path);
  const caseFold = isWindowsPath(path);
  const compareKey = (parts: readonly string[]) => {
    const joined = parts.join("/");
    return caseFold ? joined.toLowerCase() : joined;
  };
  const others: string[][] = [];
  const seen = new Set<string>([selfKey]);
  for (const candidate of allPaths) {
    if (!candidate) continue;
    const key = canonicalPathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    others.push(splitSegments(candidate));
  }

  let depth = 1;
  while (depth < segments.length) {
    const suffix = compareKey(segments.slice(-depth));
    const collides = others.some(
      (other) =>
        other.length >= depth && compareKey(other.slice(-depth)) === suffix,
    );
    if (!collides) break;
    depth += 1;
  }

  const shown = segments.slice(-depth);
  return {
    prefix: shown.slice(0, -1).join(sep),
    name: shown[shown.length - 1],
    separator: sep,
  };
}
