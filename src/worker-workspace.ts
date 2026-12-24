/** Immutable placement, not a sandbox or permission to create a workspace.
 * The owner supplies paths; tools never discover a different cwd or create Git trees. */
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { absent, safeDirectory } from "./workspace.ts";

export interface WorkerWorkspace {
  readonly cwd: string;
  readonly roots: readonly string[];
}

export function withinRoot(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}
const absolute = (value: unknown): string => {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0"))
    throw new Error("Invalid execution directory");
  return resolve(value);
};

export function bindWorkerWorkspace(
  cwd: string,
  roots: readonly string[] = [cwd],
): WorkerWorkspace {
  const canonicalCwd = absolute(cwd);
  if (!Array.isArray(roots) || !roots.length || roots.length > 8)
    throw new Error("Invalid investigation roots");
  return Object.freeze({
    cwd: canonicalCwd,
    roots: Object.freeze(
      roots.map((root) => {
        if (
          typeof root !== "string" ||
          !root ||
          root.length > 4096 ||
          root.includes("\0")
        )
          throw new Error("Invalid investigation root");
        return resolve(canonicalCwd, root);
      }),
    ),
  });
}

/** Preserve a pinned conversation's relative cwd in an owner-selected tree.
 * Filesystem validation/empty-directory preparation remain with the owner. */
export function executionDirectory(
  execution: { checkoutRoot: string; cwd: string },
  tree: string,
): string {
  const origin = absolute(execution.checkoutRoot);
  const cwd = absolute(execution.cwd);
  const resolvedTree = absolute(tree);
  if (!withinRoot(origin, cwd))
    throw new Error("Execution cwd escaped its checkout");
  return resolve(resolvedTree, relative(origin, cwd));
}

/** Applied to the path resolved by Pi, immediately before an SDK file operation. */
export function scopedFileOperations(
  workspace: WorkerWorkspace,
  files: readonly string[] | ((path: string) => boolean),
) {
  const root = workspace.roots[0];
  const allowed =
    typeof files === "function"
      ? files
      : (path: string) => files.some((file) => resolve(root, file) === path);
  const verifyParent = (path: string, create: boolean) => {
    if (!withinRoot(root, path) || path === root || !allowed(path))
      throw new Error(
        typeof files === "function"
          ? "This file is outside the current assignment or frozen by the owner."
          : "This assignment may write only: " + files.join(", "),
      );
    if (!safeDirectory(dirname(path), create))
      throw new Error("Missing test directory");
  };
  return {
    // Pi requests mkdir before supplying the filename. Only create directories
    // after validating the complete path in writeFile.
    mkdir: async () => {},
    access: async (path: string) => {
      if (!withinRoot(root, path) || path === root) verifyParent(path, false);
      // Reject any existing symlink/non-directory ancestor before probing,
      // while allowing absent directories to fall through to lstat's ENOENT so
      // Pi 1.11's findExisting can try normalized path candidates.
      safeDirectory(dirname(path), false);
      const stat = await lstat(path);
      verifyParent(path, false);
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error("Expected a plain unshared test file");
    },
    readFile,
    writeFile: async (path: string, content: string) => {
      verifyParent(path, true);
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (!absent(error)) throw error;
      });
      if (stat && (!stat.isFile() || stat.nlink !== 1))
        throw new Error("Expected a plain unshared test file");
      const file = await open(
        path,
        constants.O_WRONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0) |
          (stat ? 0 : constants.O_CREAT | constants.O_EXCL),
      );
      try {
        const opened = await file.stat();
        if (
          !opened.isFile() ||
          opened.nlink !== 1 ||
          (stat && (stat.dev !== opened.dev || stat.ino !== opened.ino))
        )
          throw new Error("Test file identity changed");
        await file.truncate();
        await file.writeFile(content);
      } finally {
        await file.close();
      }
    },
  };
}
