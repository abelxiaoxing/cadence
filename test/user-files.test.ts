import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  promises as realFs,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile, link, rename, unlink } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  copyUserEntry,
  createUserEntry,
  deleteUserEntry,
  listUserFiles,
  openRawFile,
  readUserFile,
  renameUserEntry,
  searchUserFiles,
  UserFileError,
  writeUserFile,
} from "../src/service/user-files.ts";
import {
  cadenceFilePolicy,
  handleUserFilesHttp,
  UserFilesLimiter,
} from "../src/service/user-files-http.ts";
import { ContractError } from "../src/service-contract.ts";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof realFs>();
  return {
    ...fs,
    copyFile: vi.fn(fs.copyFile),
    link: vi.fn(fs.link),
    rename: vi.fn(fs.rename),
    unlink: vi.fn(fs.unlink),
  };
});

const temps: string[] = [];
function makeRoot(prefix = "cadence-user-files-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  vi.resetAllMocks();
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

it("contains no synchronous filesystem calls in user-files service modules", () => {
  const root = resolve(import.meta.dirname, "..");
  for (const rel of [
    "src/service/user-files.ts",
    "src/service/user-files-http.ts",
  ]) {
    const source = readFileSync(join(root, rel), "utf8");
    expect(source).not.toMatch(/\b[a-z]+Sync\b/);
  }
});

it("lists all files without hiding dotfiles, symlinks, hardlinks or parent directories outside cwd", async () => {
  const outer = makeRoot();
  const project = join(outer, "project");
  mkdirSync(project);
  writeFileSync(join(outer, "sibling.txt"), "outside-cwd");
  writeFileSync(join(project, ".env"), "API_KEY=raw-unredacted-secret");
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, "real.txt"), "hello");
  linkSync(join(project, "real.txt"), join(project, "hard.txt"));
  symlinkSync(join(outer, "sibling.txt"), join(project, "link.txt"));

  const listing = await listUserFiles(project, "");
  expect(listing.path).toBe("");
  expect(listing.parent).toBe(outer.split("\\").join("/"));
  expect(listing.entries.map((e) => e.name)).toEqual([
    ".git",
    ".env",
    "hard.txt",
    "link.txt",
    "real.txt",
  ]);
  expect(listing.entries.find((e) => e.name === "link.txt")?.symlink).toBe(
    true,
  );
  expect(listing.entries.find((e) => e.name === "real.txt")?.size).toBe(5);

  // Free browsing up to parent directory outside cwd
  const parentListing = await listUserFiles(project, listing.parent!);
  expect(parentListing.entries.map((e) => e.name)).toContain("sibling.txt");

  // Raw unredacted read of .env and symlink target
  const envFile = await readUserFile(project, ".env");
  expect(envFile).toMatchObject({
    kind: "text",
    text: "API_KEY=raw-unredacted-secret",
    editable: true,
  });
  const linked = await readUserFile(project, "link.txt");
  expect(linked).toMatchObject({ kind: "text", text: "outside-cwd" });
});

it("creates nested files and folders, refuses silent overwrites, renames, copies, moves and deletes cleanly", async () => {
  const project = makeRoot();

  // Nested file creation automatically builds intermediate directories
  const createdFile = await createUserEntry(
    project,
    "",
    "utils/date/format.ts",
    "file",
  );
  expect(createdFile.path).toBe("utils/date/format.ts");
  expect(createdFile.name).toBe("format.ts");
  expect(existsSync(join(project, "utils/date/format.ts"))).toBe(true);

  // Nested folder creation inside a target subfolder
  const createdDir = await createUserEntry(
    project,
    "utils",
    "extra/nested",
    "dir",
  );
  expect(createdDir.path).toBe("utils/extra/nested");
  expect(createdDir.directory).toBe(true);

  // Refuses overwriting existing path (both file and directory)
  await expect(
    createUserEntry(project, "", "utils/date/format.ts", "file"),
  ).rejects.toThrow(UserFileError);
  await expect(
    createUserEntry(project, "utils", "extra/nested", "dir"),
  ).rejects.toMatchObject({ code: "exists", status: 409 });

  // Write raw text & read back
  await writeUserFile(
    project,
    "utils/date/format.ts",
    "export const x = 42;\n",
  );
  expect(await readUserFile(project, "utils/date/format.ts")).toMatchObject({
    kind: "text",
    text: "export const x = 42;\n",
  });

  // Rename file
  const renamed = await renameUserEntry(
    project,
    "utils/date/format.ts",
    "time.ts",
  );
  expect(renamed.path).toBe("utils/date/time.ts");
  expect(existsSync(join(project, "utils/date/format.ts"))).toBe(false);
  expect(readFileSync(join(project, "utils/date/time.ts"), "utf8")).toBe(
    "export const x = 42;\n",
  );

  // Duplicate auto-dedupes copy names
  const dup1 = await copyUserEntry(
    project,
    "utils/date/time.ts",
    "utils/date",
    false,
  );
  const dup2 = await copyUserEntry(
    project,
    "utils/date/time.ts",
    "utils/date",
    false,
  );
  expect(dup1.name).toBe("time copy.ts");
  expect(dup2.name).toBe("time copy 2.ts");

  // Concurrent duplicate copies resolve collisions cleanly without overwriting
  const parallelCopies = await Promise.all([
    copyUserEntry(project, "utils/date/time.ts", "utils/date", false),
    copyUserEntry(project, "utils/date/time.ts", "utils/date", false),
    copyUserEntry(project, "utils/date/time.ts", "utils/date", false),
  ]);
  expect(new Set(parallelCopies.map((c) => c.name)).size).toBe(3);

  // Move file to another folder
  const moved = await copyUserEntry(
    project,
    "utils/date/time copy.ts",
    "utils/extra",
    true,
  );
  expect(moved.path).toBe("utils/extra/time copy.ts");
  expect(existsSync(join(project, "utils/date/time copy.ts"))).toBe(false);

  // Refuse self-recursive copy/move into descendant (both direct and via symlink)
  await expect(
    copyUserEntry(project, "utils", "utils/extra", false),
  ).rejects.toMatchObject({ code: "self-target" });
  await expect(
    copyUserEntry(project, "utils", "utils/extra", true),
  ).rejects.toMatchObject({ code: "self-target" });
  symlinkSync(join(project, "utils/extra"), join(project, "alias-extra"));
  await expect(
    copyUserEntry(project, "utils", "alias-extra", false),
  ).rejects.toMatchObject({ code: "self-target" });
  await deleteUserEntry(project, "alias-extra");

  // Deep directory copy preserves verbatim symlinks (including dangling links) and permissions
  mkdirSync(join(project, "tree/sub"), { recursive: true });
  writeFileSync(join(project, "tree/sub/a.txt"), "alpha");
  symlinkSync("sub/a.txt", join(project, "tree/rel-link"));
  symlinkSync("does-not-exist", join(project, "tree/dangling-link"));
  const copiedTree = await copyUserEntry(project, "tree", "", false);
  expect(copiedTree.name).toBe("tree copy");
  expect(readFileSync(join(project, "tree copy/sub/a.txt"), "utf8")).toBe(
    "alpha",
  );
  expect(lstatSync(join(project, "tree copy/rel-link")).isSymbolicLink()).toBe(
    true,
  );
  expect(readlinkSync(join(project, "tree copy/rel-link"))).toBe("sub/a.txt");
  expect(
    lstatSync(join(project, "tree copy/dangling-link")).isSymbolicLink(),
  ).toBe(true);
  expect(readlinkSync(join(project, "tree copy/dangling-link"))).toBe(
    "does-not-exist",
  );

  // Renaming over a hardlink with a different filename refuses 409 instead of a POSIX no-op
  writeFileSync(join(project, "hl-a.txt"), "same-inode");
  linkSync(join(project, "hl-a.txt"), join(project, "hl-b.txt"));
  await expect(
    renameUserEntry(project, "hl-a.txt", "hl-b.txt"),
  ).rejects.toMatchObject({ code: "exists" });
  await deleteUserEntry(project, "hl-a.txt");
  await deleteUserEntry(project, "hl-b.txt");

  // Delete symlink removes only the link, never the target
  writeFileSync(join(project, "keep.txt"), "safe");
  symlinkSync(join(project, "keep.txt"), join(project, "sym.txt"));
  await deleteUserEntry(project, "sym.txt");
  expect(lstatSync(join(project, "keep.txt")).isFile()).toBe(true);
  expect(existsSync(join(project, "sym.txt"))).toBe(false);

  // Delete non-empty directory recursively
  await deleteUserEntry(project, "utils");
  expect(existsSync(join(project, "utils"))).toBe(false);

  // Refuse protected root deletion/rename
  await expect(deleteUserEntry(project, "/")).rejects.toMatchObject({
    code: "protected",
  });
  await expect(renameUserEntry(project, "/", "oops")).rejects.toMatchObject({
    code: "protected",
  });
});

it.each(["file", "directory"])(
  "gives concurrent rename and move requests one exclusive %s destination",
  async (kind) => {
    const project = makeRoot();
    mkdirSync(join(project, "incoming"));
    const sources = ["first", "second", "incoming/shared"];
    const ids = sources.map((src) => {
      const path = join(project, src);
      if (kind === "directory") mkdirSync(path);
      else writeFileSync(path, src);
      return lstatSync(path).ino;
    });
    const results = await Promise.allSettled([
      renameUserEntry(project, "first", "shared"),
      renameUserEntry(project, "second", "shared"),
      copyUserEntry(project, "incoming/shared", "", true),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    results.forEach((result, index) => {
      const src = join(project, sources[index]);
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ code: "exists", status: 409 });
        expect(lstatSync(src).ino).toBe(ids[index]);
      } else {
        expect(existsSync(src)).toBe(false);
        expect(lstatSync(join(project, "shared")).ino).toBe(ids[index]);
      }
    });
  },
);

it("refuses an external writer at publication without losing either file", async () => {
  const project = makeRoot();
  mkdirSync(join(project, "out"));
  writeFileSync(join(project, "source"), "original");
  for (const move of [false, true]) {
    vi.mocked(link).mockImplementationOnce(async (src, dest) => {
      await realFs.writeFile(dest, "external", { flag: "wx" });
      await realFs.link(src, dest);
    });
    await expect(
      move
        ? copyUserEntry(project, "source", "out", true)
        : renameUserEntry(project, "source", "target"),
    ).rejects.toMatchObject({ code: "exists", status: 409 });
    expect(
      readFileSync(join(project, move ? "out/source" : "target"), "utf8"),
    ).toBe("external");
    expect(readFileSync(join(project, "source"), "utf8")).toBe("original");
  }
});

it("never removes a concurrent writer's child after a directory publication fails", async () => {
  const project = makeRoot();
  mkdirSync(join(project, "source"));
  writeFileSync(join(project, "source/original"), "mine");
  vi.mocked(rename).mockImplementationOnce(async (src, dest) => {
    await realFs.mkdir(dest, { recursive: true });
    await realFs.writeFile(join(String(dest), "foreign"), "theirs");
    await realFs.rename(src, dest);
  });
  await expect(
    renameUserEntry(project, "source", "target"),
  ).rejects.toMatchObject({ code: "exists", status: 409 });
  expect(readFileSync(join(project, "source/original"), "utf8")).toBe("mine");
  expect(readFileSync(join(project, "target/foreign"), "utf8")).toBe("theirs");
});

it("releases only the empty reservation when a directory move fails before publication", async () => {
  const project = makeRoot();
  mkdirSync(join(project, "original"));
  writeFileSync(join(project, "original/note"), "keep");
  vi.mocked(rename).mockRejectedValueOnce(
    Object.assign(new Error("device unavailable"), { code: "EIO" }),
  );
  await expect(renameUserEntry(project, "original", "renamed")).rejects.toThrow(
    "device unavailable",
  );
  expect(readdirSync(project)).toEqual(["original"]);
  expect(readFileSync(join(project, "original/note"), "utf8")).toBe("keep");
});

it("preserves case changes, hardlinks, dangling links and protected destination policy", async () => {
  const project = makeRoot();
  writeFileSync(join(project, "Note"), "value");
  linkSync(join(project, "Note"), join(project, "alias"));
  await renameUserEntry(project, "Note", "note");
  expect(readdirSync(project).sort()).toEqual(["alias", "note"]);
  expect(lstatSync(join(project, "note")).ino).toBe(
    lstatSync(join(project, "alias")).ino,
  );
  if (!existsSync(join(project, "Note"))) {
    linkSync(join(project, "note"), join(project, "Note"));
    await expect(
      renameUserEntry(project, "note", "Note"),
    ).rejects.toMatchObject({ code: "exists", status: 409 });
  }
  mkdirSync(join(project, "out"));
  symlinkSync("missing", join(project, "dangling"));
  await copyUserEntry(project, "dangling", "out", true);
  expect(readlinkSync(join(project, "out/dangling"))).toBe("missing");
  const options = {
    policy: {
      blockedFiles: [join(project, "denied"), join(project, "out/note")],
    },
  };
  await expect(
    renameUserEntry(project, "note", "denied", options),
  ).rejects.toMatchObject({ code: "protected" });
  await expect(
    copyUserEntry(project, "note", "out", true, options),
  ).rejects.toMatchObject({ code: "protected" });
  expect(readFileSync(join(project, "note"), "utf8")).toBe("value");
});

it("reports a committed destination and retains the cause when EXDEV source cleanup fails halfway", async () => {
  const project = makeRoot();
  const src = join(project, "tree");
  const dest = join(project, "out/tree");
  mkdirSync(join(src, "child"), { recursive: true });
  mkdirSync(join(project, "out"));
  writeFileSync(join(src, "first"), "alpha");
  writeFileSync(join(src, "child/second"), "beta");
  vi.mocked(rename).mockRejectedValueOnce(
    Object.assign(new Error("cross-device"), { code: "EXDEV" }),
  );
  const cause = Object.assign(new Error("storage failure deleting second"), {
    code: "EIO",
  });
  vi.mocked(unlink).mockImplementation(async (path) => {
    if (path === join(src, "child/second")) throw cause;
    await realFs.unlink(path);
  });
  const move = copyUserEntry(project, "tree", "out", true);
  await expect(move).rejects.toMatchObject({
    code: "partial-move",
    status: 500,
    cause,
  });
  await expect(move).rejects.toThrow(
    `Destination created: ${dest}. Source cleanup failed; ${src} may still exist or be partially removed. ${cause.message}`,
  );
  expect(existsSync(join(src, "first"))).toBe(false);
  expect(readFileSync(join(src, "child/second"), "utf8")).toBe("beta");
  expect(readFileSync(join(dest, "first"), "utf8")).toBe("alpha");
  expect(readFileSync(join(dest, "child/second"), "utf8")).toBe("beta");
});

it("finishes EXDEV source cleanup despite client departure but reports shutdown after publication", async () => {
  const project = makeRoot();
  mkdirSync(join(project, "out"));
  for (const shutdown of [false, true]) {
    const name = shutdown ? "shutdown" : "departed";
    writeFileSync(join(project, name), name);
    const client = new AbortController();
    const cleanup = new AbortController();
    vi.mocked(link).mockRejectedValueOnce(
      Object.assign(new Error("cross-device"), { code: "EXDEV" }),
    );
    vi.mocked(copyFile).mockImplementationOnce(async (src, dest, mode) => {
      await realFs.copyFile(src, dest, mode);
      (shutdown ? cleanup : client).abort();
    });
    const move = copyUserEntry(project, name, "out", true, {
      signal: client.signal,
      cleanupSignal: cleanup.signal,
    });
    if (shutdown) {
      await expect(move).rejects.toMatchObject({
        code: "partial-move",
        cause: { code: "aborted" },
      });
      expect(readFileSync(join(project, name), "utf8")).toBe(name);
    } else {
      await expect(move).resolves.toMatchObject({ name });
      expect(existsSync(join(project, name))).toBe(false);
    }
    expect(readFileSync(join(project, "out", name), "utf8")).toBe(name);
  }
});

it("preserves additions made to the source during a cross-device move", async () => {
  const project = makeRoot();
  mkdirSync(join(project, "tree"));
  mkdirSync(join(project, "out"));
  writeFileSync(join(project, "tree/first"), "alpha");
  vi.mocked(rename).mockRejectedValueOnce(
    Object.assign(new Error("cross-device"), { code: "EXDEV" }),
  );
  const late = join(project, "tree/new");
  await expect(
    copyUserEntry(project, "tree", "out", true, {
      onProgress: () => {
        if (!existsSync(late)) writeFileSync(late, "late", { flag: "wx" });
      },
    }),
  ).rejects.toMatchObject({ code: "partial-move" });
  expect(readFileSync(late, "utf8")).toBe("late");
  expect(readFileSync(join(project, "out/tree/first"), "utf8")).toBe("alpha");
});

it("saves files atomically while preserving mode, symlinks, and hardlinks with no stray temp files", async () => {
  const project = makeRoot();

  // Regular file preserves executable mode on POSIX
  const scriptPath = join(project, "run.sh");
  writeFileSync(scriptPath, "#!/bin/sh\necho old\n");
  if (process.platform !== "win32") chmodSync(scriptPath, 0o755);
  await writeUserFile(project, "run.sh", "#!/bin/sh\necho new\n");
  expect(readFileSync(scriptPath, "utf8")).toBe("#!/bin/sh\necho new\n");
  if (process.platform !== "win32") {
    expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
  }

  // Writing through a symlink updates the target while keeping the symlink intact
  const targetPath = join(project, "target.txt");
  const linkPath = join(project, "alias.txt");
  writeFileSync(targetPath, "before");
  symlinkSync(targetPath, linkPath);
  await writeUserFile(project, "alias.txt", "after-via-symlink");
  expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  expect(readFileSync(targetPath, "utf8")).toBe("after-via-symlink");

  // Writing a hardlinked file updates both links via shared inode
  const hl1 = join(project, "shared-1.txt");
  const hl2 = join(project, "shared-2.txt");
  writeFileSync(hl1, "v1");
  linkSync(hl1, hl2);
  await writeUserFile(project, "shared-1.txt", "v2");
  expect(readFileSync(hl1, "utf8")).toBe("v2");
  expect(readFileSync(hl2, "utf8")).toBe("v2");

  // No stray temporary write files remain
  expect(
    readdirSync(project).filter((n) => n.startsWith(".cadence-write-")),
  ).toEqual([]);
});

it("classifies images and binary files and performs recursive search honoring hidden toggle", async () => {
  const project = makeRoot();
  mkdirSync(join(project, "assets"));
  mkdirSync(join(project, ".secret"));
  writeFileSync(
    join(project, "assets/logo.png"),
    Buffer.from([137, 80, 78, 71]),
  );
  writeFileSync(join(project, "data.bin"), Buffer.from([0, 1, 2, 255]));
  writeFileSync(join(project, ".secret/token.txt"), "abc");
  writeFileSync(join(project, "assets/token-note.md"), "note");

  expect(await readUserFile(project, "assets/logo.png")).toMatchObject({
    kind: "image",
    mimeType: "image/png",
  });
  expect(await readUserFile(project, "data.bin")).toMatchObject({
    kind: "binary",
  });

  const withoutHidden = await searchUserFiles(project, "token", "", false);
  expect(withoutHidden.results.map((r) => r.path)).toEqual([
    "assets/token-note.md",
  ]);
  expect(withoutHidden.results[0]?.relPath).toBe("assets/token-note.md");
  const withHidden = await searchUserFiles(project, "token", "", true);
  expect(withHidden.results.map((r) => r.path).sort()).toEqual([
    ".secret/token.txt",
    "assets/token-note.md",
  ]);

  // Searching from an ancestor outside cwd keeps relPath relative to scope
  // while preserving exact wire paths (relative inside cwd, absolute outside cwd)
  const outer = makeRoot();
  const nestedCwd = join(outer, "app");
  mkdirSync(join(nestedCwd, "src"), { recursive: true });
  writeFileSync(join(nestedCwd, "src/match.ts"), "ok");
  writeFileSync(join(outer, "match-sibling.txt"), "ok");
  const ancestorSearch = await searchUserFiles(
    nestedCwd,
    "match",
    outer.split("\\").join("/"),
    false,
  );
  expect(ancestorSearch.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "match.ts",
        path: "src/match.ts",
        relPath: "app/src/match.ts",
        directory: false,
      }),
      expect.objectContaining({
        name: "match-sibling.txt",
        path: `${outer.split("\\").join("/")}/match-sibling.txt`,
        relPath: "match-sibling.txt",
        directory: false,
      }),
    ]),
  );
});

it("keeps the event loop responsive during heavy search/copy/delete and honors cooperative cancellation", async () => {
  const project = makeRoot();
  const big = join(project, "big");
  for (let d = 0; d < 12; d++) {
    const dir = join(big, `dir-${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 25; f++) {
      writeFileSync(join(dir, `item-${f}.txt`), `payload-${d}-${f}\n`);
    }
  }

  // Event-loop ticks continue firing while search + copy + delete run asynchronously
  let ticks = 0;
  const interval = setInterval(() => {
    ticks++;
  }, 1);
  try {
    const [searchRes, copied] = await Promise.all([
      searchUserFiles(project, "item-24", "", false),
      copyUserEntry(project, "big", "", false),
    ]);
    expect(searchRes.results.length).toBe(12);
    expect(copied.name).toBe("big copy");
    await deleteUserEntry(project, "big copy");
    expect(existsSync(join(project, "big copy"))).toBe(false);
  } finally {
    clearInterval(interval);
  }
  expect(ticks).toBeGreaterThan(0);

  // Pre-aborted and mid-flight AbortSignal cancel cleanly
  const preAborted = new AbortController();
  preAborted.abort();
  await expect(
    searchUserFiles(project, "item", "", false, { signal: preAborted.signal }),
  ).rejects.toMatchObject({ code: "aborted", status: 499 });

  // Aborting mid-copy rolls back partial destination cleanly without touching source
  const copyAbort = new AbortController();
  let progressCalls = 0;
  await expect(
    copyUserEntry(project, "big", "", false, {
      signal: copyAbort.signal,
      onProgress: () => {
        if (++progressCalls >= 2) copyAbort.abort();
      },
    }),
  ).rejects.toMatchObject({ code: "aborted", status: 499 });
  expect(existsSync(join(project, "big copy"))).toBe(false);
  expect(existsSync(join(project, "big/dir-0/item-0.txt"))).toBe(true);
});

it("bounds concurrent file operations per lane, aborts queued waiters, and rejects overflow with 503", async () => {
  const limiter = new UserFilesLimiter({
    search: { maxActive: 1, maxQueue: 1 },
  });

  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((r) => {
    void limiter.run("search", undefined, async () => {
      r();
      await new Promise<void>((done) => {
        releaseFirst = done;
      });
      return "first";
    });
  });
  await firstStarted;

  // Second request occupies the single queue slot
  const queuedAbort = new AbortController();
  const queued = limiter.run("search", queuedAbort.signal, async () => "two");

  // Third request overflows maxQueue -> immediate 503 capacity error
  await expect(
    limiter.run("search", undefined, async () => "three"),
  ).rejects.toMatchObject({ code: "capacity", status: 503 });

  // Aborting the queued waiter frees its queue slot immediately
  queuedAbort.abort();
  await expect(queued).rejects.toMatchObject({ code: "aborted", status: 499 });

  // Now a new waiter can queue and run after the first finishes
  const fourth = limiter.run("search", undefined, async () => "four");
  releaseFirst();
  expect(await fourth).toBe("four");

  // HTTP surface translates limiter overflow into 503 capacity JSON refusal
  const project = makeRoot();
  const busyLimiter = new UserFilesLimiter({
    search: { maxActive: 1, maxQueue: 0 },
  });
  let releaseHold!: () => void;
  const held = new Promise<void>((ready) => {
    void busyLimiter.run("search", undefined, async () => {
      ready();
      await new Promise<void>((done) => {
        releaseHold = done;
      });
    });
  });
  await held;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void handleUserFilesHttp(req, res, url, {
      csrf: "csrf",
      assertCurrent: () => {},
      limiter: busyLimiter,
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/workbench/v1/files/search?cwd=${encodeURIComponent(project)}&q=foo`,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      kind: "error",
      error: { code: "capacity" },
    });
  } finally {
    releaseHold();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("serves list, create, write, streaming upload, raw download (including empty files) and delete over HTTP", async () => {
  const project = makeRoot();
  const csrf = "test-csrf-token";
  let rejectAuth = false;
  const limiter = new UserFilesLimiter();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void handleUserFilesHttp(req, res, url, {
      csrf,
      assertCurrent: () => {
        if (rejectAuth) throw new ContractError("unauthenticated");
      },
      limiter,
    }).catch((error) => {
      if (error instanceof ContractError && !res.headersSent) {
        res.statusCode = 401;
        res.end(JSON.stringify({ kind: "error", error: { code: error.code } }));
      }
    });
  });
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    const meta = (await (
      await fetch(`${base}/workbench/v1/files/meta`)
    ).json()) as { kind: string; value: { csrf: string; home: string } };
    expect(meta.kind).toBe("ok");
    expect(meta.value.csrf).toBe(csrf);

    // Create nested file
    const created = (await (
      await fetch(`${base}/workbench/v1/files/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: project,
          dir: "",
          name: "docs/hello.md",
          kind: "file",
        }),
      })
    ).json()) as { kind: string; value: { path: string } };
    expect(created).toMatchObject({
      kind: "ok",
      value: { path: "docs/hello.md" },
    });

    // A published move must not look like a retryable copy failure to the client.
    writeFileSync(join(project, "report"), "complete");
    vi.mocked(link).mockRejectedValueOnce(
      Object.assign(new Error("cross-device"), { code: "EXDEV" }),
    );
    vi.mocked(unlink).mockRejectedValueOnce(new Error("source removal denied"));
    const partial = await fetch(`${base}/workbench/v1/files/copy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd: project,
        src: "report",
        destDir: "docs",
        move: true,
      }),
    });
    expect(partial.status).toBe(500);
    expect(await partial.json()).toMatchObject({
      kind: "error",
      error: {
        code: "partial-move",
        message: expect.stringMatching(
          /Destination created: .*report.*partially removed.*source removal denied/,
        ),
      },
    });
    expect(readFileSync(join(project, "docs/report"), "utf8")).toBe("complete");
    expect(readFileSync(join(project, "report"), "utf8")).toBe("complete");

    // Empty raw file streams cleanly with Content-Length: 0
    const emptyDl = await fetch(
      `${base}/workbench/v1/files/raw?cwd=${encodeURIComponent(project)}&path=${encodeURIComponent("docs/hello.md")}`,
    );
    expect(emptyDl.status).toBe(200);
    expect(emptyDl.headers.get("content-length")).toBe("0");
    expect(await emptyDl.text()).toBe("");

    // Write file content
    const written = await fetch(`${base}/workbench/v1/files/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd: project,
        path: "docs/hello.md",
        text: "# Hello Cadence\n",
      }),
    });
    expect(written.status).toBe(200);

    // Raw download with Content-Disposition and sandboxed CSP
    const dl = await fetch(
      `${base}/workbench/v1/files/raw?cwd=${encodeURIComponent(project)}&path=${encodeURIComponent("docs/hello.md")}&download=1`,
    );
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain("attachment;");
    expect(dl.headers.get("content-security-policy")).toContain("sandbox");
    expect(dl.headers.get("content-length")).toBe(
      String(Buffer.byteLength("# Hello Cadence\n")),
    );
    expect(await dl.text()).toBe("# Hello Cadence\n");

    // Auth revocation after openRawFile closes the FD cleanly and returns 401
    rejectAuth = true;
    const revoked = await fetch(
      `${base}/workbench/v1/files/raw?cwd=${encodeURIComponent(project)}&path=${encodeURIComponent("docs/hello.md")}`,
    );
    expect(revoked.status).toBe(401);
    rejectAuth = false;

    // openRawFile returns an FD-pinned descriptor whose size matches the open handle
    const opened = await openRawFile(project, "docs/hello.md");
    try {
      expect(opened.size).toBe(Buffer.byteLength("# Hello Cadence\n"));
      expect((await opened.handle.stat()).size).toBe(opened.size);
    } finally {
      await opened.handle.close();
    }

    // Streaming binary upload & zero-byte upload
    const payload = Buffer.from([1, 2, 3, 4, 5, 6]);
    const up = await fetch(
      `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=${encodeURIComponent("样本.bin")}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload,
      },
    );
    expect(up.status).toBe(200);
    expect(readFileSync(join(project, "docs/样本.bin")).equals(payload)).toBe(
      true,
    );

    const emptyUp = await fetch(
      `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=empty.bin`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: Buffer.alloc(0),
      },
    );
    expect(emptyUp.status).toBe(200);
    expect(statSync(join(project, "docs/empty.bin")).size).toBe(0);

    // Uploading over an existing file refuses 409 without clobbering original bytes
    const conflict = await fetch(
      `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=${encodeURIComponent("样本.bin")}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: Buffer.from([9, 9]),
      },
    );
    expect(conflict.status).toBe(409);
    expect(readFileSync(join(project, "docs/样本.bin")).equals(payload)).toBe(
      true,
    );

    // Oversize Content-Length upload is rejected with 413 before creating any directory or file
    const oversizeStatus = await new Promise<number>(
      (resolveStatus, reject) => {
        const req = httpRequest(
          `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=uncreated-dir&name=huge.bin`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(512 * 1024 * 1024),
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      },
    );
    expect(oversizeStatus).toBe(413);
    expect(existsSync(join(project, "uncreated-dir"))).toBe(false);

    // Mid-stream client disconnect cleans up the partial file with no orphan left on disk
    await new Promise<void>((resolveAbort) => {
      const req = httpRequest(
        `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=partial.bin`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": "4096",
          },
        },
      );
      req.on("error", () => resolveAbort());
      req.write(Buffer.alloc(64, 7));
      setTimeout(() => {
        req.destroy();
        resolveAbort();
      }, 30);
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(join(project, "docs/partial.bin"))).toBe(false);
  } finally {
    await new Promise<void>((resolveClose) =>
      server.close(() => resolveClose()),
    );
  }
});

it("cadenceFilePolicy blocks Cadence private state, Pi credentials, symlink escapes and ancestor mutations while allowing normal project files", async () => {
  const base = makeRoot("cadence-policy-");
  const project = join(base, "project");
  const stateHome = join(base, "state");
  const agentDir = join(base, "pi-agent");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(stateHome, "cadence-assistant-v1"), { recursive: true });
  mkdirSync(join(agentDir, "cadence"), { recursive: true });
  writeFileSync(join(project, "src/app.ts"), "export const a = 1;\n");
  writeFileSync(
    join(stateHome, "cadence-assistant-v1/local-capability.json"),
    '{"capability":"secret"}',
  );
  writeFileSync(join(agentDir, "auth.json"), '{"apiKey":"secret"}');
  writeFileSync(join(agentDir, "cadence/.env"), "CADENCE_TOKEN=secret\n");
  symlinkSync(
    join(stateHome, "cadence-assistant-v1/local-capability.json"),
    join(project, "leak.json"),
  );
  const policy = cadenceFilePolicy({ stateHome, agentDir });
  // Normal project files remain readable and writable.
  expect(await readUserFile(project, "src/app.ts", { policy })).toMatchObject({
    kind: "text",
    text: "export const a = 1;\n",
  });
  // Direct access to private stateHome, Pi auth.json, cadence/.env and symlinks into them are blocked.
  await expect(
    readUserFile(
      project,
      join(stateHome, "cadence-assistant-v1/local-capability.json"),
      { policy },
    ),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
  expect((await listUserFiles(project, stateHome, { policy })).entries).toEqual(
    [],
  );
  await expect(
    listUserFiles(project, join(stateHome, "cadence-assistant-v1"), { policy }),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
  await expect(
    readUserFile(project, join(agentDir, "auth.json"), { policy }),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
  await expect(
    readUserFile(project, join(agentDir, "cadence/.env"), { policy }),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
  await expect(
    readUserFile(project, "leak.json", { policy }),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
  // Deleting/renaming the parent ancestor containing protected stateHome/agentDir is blocked.
  await expect(
    deleteUserEntry(project, base, { policy }),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
  await expect(
    renameUserEntry(project, base, "moved-base", { policy }),
  ).rejects.toMatchObject({ code: "protected", status: 403 });
});

it("searchUserFiles supports BFS + fuzzy Top-K without polluting substring mode", async () => {
  const project = makeRoot("cadence-fuzzy-");
  mkdirSync(join(project, "dist"), { recursive: true });
  mkdirSync(join(project, "src/components/workspace"), { recursive: true });
  mkdirSync(join(project, "src/deep/nested/dir"), { recursive: true });
  writeFileSync(join(project, "dist/ChatComposer.js"), "built\n");
  writeFileSync(
    join(project, "src/components/workspace/ChatComposer.tsx"),
    "export {}\n",
  );
  // Create 120 noisy shallow files that match fuzzy subsequence "cc" so an early
  // results.length < 100 cutoff would miss deeper exact/prefix matches.
  for (let i = 0; i < 120; i++) {
    writeFileSync(
      join(project, `src/a_${i}_c_noise_${i}_c.ts`),
      `export const n = ${i};\n`,
    );
  }
  writeFileSync(join(project, "src/deep/nested/dir/cc.ts"), "export {}\n");

  // Default substring mode does NOT match ordered subsequences like "cc" -> "ChatComposer".
  const sub = await searchUserFiles(project, "cc", "", false);
  expect(sub.results.map((r) => r.name)).toContain("cc.ts");
  expect(sub.results.map((r) => r.name)).not.toContain("ChatComposer.tsx");

  // Fuzzy mode finds both deep exact match (ranked ahead of noisy matches) and
  // ranks source ChatComposer.tsx above dist/ChatComposer.js.
  const fuzzy = await searchUserFiles(project, "cc", "", false, {
    mode: "fuzzy",
  });
  expect(fuzzy.truncated).toBe(true);
  expect(fuzzy.results.length).toBe(100);
  expect(fuzzy.results[0]?.name).toBe("cc.ts");

  const comp = await searchUserFiles(project, "chcomp", "", false, {
    mode: "fuzzy",
  });
  expect(comp.truncated).toBe(false);
  expect(comp.results[0]?.path).toBe(
    "src/components/workspace/ChatComposer.tsx",
  );
});

it("uploads atomically via temp file without exposing partial bytes, enforces 409 on races, supports non-hardlink fallback, and cleans temp files on abort/revocation", async () => {
  const project = makeRoot("cadence-upload-atomic-");
  const limiter = new UserFilesLimiter();
  let rejectAuth = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void handleUserFilesHttp(req, res, url, {
      csrf: "csrf",
      assertCurrent: () => {
        if (rejectAuth) throw new ContractError("unauthenticated");
      },
      limiter,
    }).catch((error) => {
      if (error instanceof ContractError && !res.headersSent) {
        res.statusCode = 401;
        res.end(JSON.stringify({ kind: "error", error: { code: error.code } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const listUploadTemps = (dir: string) =>
    existsSync(dir)
      ? readdirSync(dir).filter((n) => n.startsWith(".cadence-upload-"))
      : [];

  try {
    // 1. In-flight upload is hidden from concurrent raw GET (which keeps JSON 404 contract).
    const docsDir = join(project, "docs");
    const dest = join(docsDir, "atomic.bin");
    const uploadStatus = new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=atomic.bin`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": "4096",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on("error", rejectStatus);
      req.write(Buffer.alloc(64, 7));
      void (async () => {
        try {
          const deadline = Date.now() + 1000;
          while (
            listUploadTemps(docsDir).length === 0 &&
            Date.now() < deadline
          ) {
            await sleep(10);
          }
          expect(existsSync(dest)).toBe(false);
          const rawRes = await fetch(
            `${base}/workbench/v1/files/raw?cwd=${encodeURIComponent(project)}&path=${encodeURIComponent("docs/atomic.bin")}`,
          );
          expect(rawRes.status).toBe(404);
          expect(await rawRes.json()).toMatchObject({
            kind: "error",
            error: { code: "not-found" },
          });
          req.write(Buffer.alloc(4096 - 64, 8));
          req.end();
        } catch (err) {
          req.destroy();
          rejectStatus(err);
        }
      })();
    });
    expect(await uploadStatus).toBe(200);
    const stored = readFileSync(dest);
    expect(stored.length).toBe(4096);
    expect(stored.subarray(0, 64).every((b) => b === 7)).toBe(true);
    expect(stored.subarray(64).every((b) => b === 8)).toBe(true);
    expect(listUploadTemps(docsDir)).toEqual([]);

    // 2. Concurrent uploads for the same name produce one 200 winner and one 409 loser with no temp leaks.
    const startUpload = (fill: number) => {
      let req!: ReturnType<typeof httpRequest>;
      const status = new Promise<number>((resolveStatus, rejectStatus) => {
        req = httpRequest(
          `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=race.bin`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": "128",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", rejectStatus);
        req.write(Buffer.alloc(32, fill));
      });
      return { req, status };
    };
    const u1 = startUpload(1);
    const u2 = startUpload(2);
    const raceDeadline = Date.now() + 1000;
    while (listUploadTemps(docsDir).length < 2 && Date.now() < raceDeadline) {
      await sleep(10);
    }
    u1.req.write(Buffer.alloc(96, 1));
    u1.req.end();
    u2.req.write(Buffer.alloc(96, 2));
    u2.req.end();
    const statuses = (await Promise.all([u1.status, u2.status])).sort();
    expect(statuses).toEqual([200, 409]);
    const winnerBytes = readFileSync(join(docsDir, "race.bin"));
    expect(winnerBytes.length).toBe(128);
    expect(
      winnerBytes.every((b) => b === 1) || winnerBytes.every((b) => b === 2),
    ).toBe(true);
    expect(listUploadTemps(docsDir)).toEqual([]);

    // 3. Filesystem without hard-link support (ENOTSUP) falls back to exclusive copyFile and preserves 409.
    vi.mocked(link).mockRejectedValueOnce(
      Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" }),
    );
    const fallbackRes = await fetch(
      `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=exfat.bin`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: Buffer.from("exfat-payload"),
      },
    );
    expect(fallbackRes.status).toBe(200);
    expect(readFileSync(join(docsDir, "exfat.bin"), "utf8")).toBe(
      "exfat-payload",
    );
    expect(listUploadTemps(docsDir)).toEqual([]);

    vi.mocked(link).mockImplementationOnce(async (_src, target) => {
      await realFs.writeFile(target, "external-winner", { flag: "wx" });
      throw Object.assign(new Error("hard links unsupported"), {
        code: "ENOTSUP",
      });
    });
    const fallbackConflict = await fetch(
      `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=exfat-race.bin`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: Buffer.from("loser"),
      },
    );
    expect(fallbackConflict.status).toBe(409);
    expect(readFileSync(join(docsDir, "exfat-race.bin"), "utf8")).toBe(
      "external-winner",
    );
    expect(listUploadTemps(docsDir)).toEqual([]);

    // 4. Auth revocation mid-upload refuses publication and cleans up the temp file.
    const revokedStatus = new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        `${base}/workbench/v1/files/upload?cwd=${encodeURIComponent(project)}&dir=docs&name=revoked.bin`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": "128",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on("error", rejectStatus);
      req.write(Buffer.alloc(32, 3));
      void (async () => {
        const deadline = Date.now() + 1000;
        while (listUploadTemps(docsDir).length === 0 && Date.now() < deadline) {
          await sleep(10);
        }
        rejectAuth = true;
        req.write(Buffer.alloc(96, 3));
        req.end();
      })();
    });
    expect(await revokedStatus).toBe(401);
    rejectAuth = false;
    expect(existsSync(join(docsDir, "revoked.bin"))).toBe(false);
    expect(listUploadTemps(docsDir)).toEqual([]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
