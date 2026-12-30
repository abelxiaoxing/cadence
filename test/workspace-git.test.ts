import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { decodeWorkbenchResult } from "../src/service/contracts/workbench.ts";
import { readWorkspaceGit } from "../src/service/workspace-git.ts";
import { gitArguments, gitEnvironment } from "../src/workspace.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

function repository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cadence-git-read-")));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", gitArguments(args), {
      cwd: root,
      env: gitEnvironment(),
    });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgSign", "false");
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const write = (path: string, data: string | Buffer) =>
    writeFileSync(join(cwd, path), data);
  const read = (detail: Parameters<typeof readWorkspaceGit>[1]) =>
    readWorkspaceGit(cwd, detail, ["private-marker"], [join(cwd, "private")]);
  async function diff(path: string) {
    const result = await read({ kind: "diff", path });
    expect(decodeWorkbenchResult(result)).toEqual(result);
    if (result.detail?.kind !== "diff") throw new Error("Missing patch");
    return result.detail;
  }
  return { root, git, cwd, write, read, diff };
}

it("separates staged and unstaged patches without editing the index or invoking diff drivers", async () => {
  const { root, git, write, read, diff } = repository();
  write(".gitattributes", "*.txt diff=external\n");
  write("a file.txt", "base\n");
  write("gone", "deleted text\n");
  write("recreated", "deleted from index\n");
  write("old name", "moved\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("branch", "base");
  git("branch", "--set-upstream-to=base");
  git("config", "diff.external.command", "exit 1");
  git("config", "diff.external.textconv", "exit 1");
  write("a file.txt", "in index\n");
  write("added", "new staged text\n");
  git("add", ".");
  git("mv", "work/old name", "work/new name");
  git("rm", "-q", "work/recreated");
  write("recreated", "back on disk\n");
  write("a file.txt", "on disk private-marker\n");
  write("new name", "moved and edited\n");
  rmSync(join(root, "work/gone"));
  const index = join(root, ".git/index");
  const before = readFileSync(index);
  const list = await read({ kind: "list" });
  expect(decodeWorkbenchResult(list)).toEqual(list);
  expect(list).toMatchObject({
    branch: "main",
    upstream: "base",
    dirty: 5,
    detail: {
      kind: "list",
      truncated: false,
      files: expect.arrayContaining([
        { path: "a file.txt", status: "MM" },
        { path: "added", status: "A." },
        { path: "new name", status: "RM", from: "old name" },
        { path: "gone", status: ".D" },
      ]),
    },
  });
  const both = await diff("a file.txt");
  expect(both.staged).toContain("-base\n+in index");
  expect(both.unstaged).toContain("-in index\n+on disk");
  expect(both.unstaged).not.toContain("private-marker");
  expect((await diff("added")).staged).toContain("+new staged text");
  expect((await diff("gone")).unstaged).toContain("-deleted text");
  const recreated = await diff("recreated");
  expect(recreated.staged).toContain("-deleted from index");
  expect(recreated.unstaged).toContain("+back on disk");
  const moved = await diff("new name");
  expect(moved.staged).toContain("rename from old name");
  expect(moved.unstaged).toContain("+moved and edited");
  expect(readFileSync(index)).toEqual(before);
});

it("scopes summary and individual untracked files to the conversation, without caching content", async () => {
  const { root, cwd, write, read, diff } = repository();
  writeFileSync(join(root, "outside"), "not in scope");
  mkdirSync(join(cwd, "dir"));
  write("dir/first", "first\nprivate-marker\n");
  write("dir/second", Buffer.from([0, 1, 2]));
  const summary = await read(undefined);
  expect(summary.untracked).toBe(2);
  expect(summary).not.toHaveProperty("detail");
  const list = await read({ kind: "list" });
  expect(list.detail).toEqual({
    kind: "list",
    files: [
      { path: "dir/first", status: "??" },
      { path: "dir/second", status: "??" },
    ],
    truncated: false,
  });
  const first = await diff("dir/first");
  expect(first.staged).toBe("");
  expect(first.unstaged).toContain("+first");
  expect(first.unstaged).not.toContain("private-marker");
  expect((await diff("dir/second")).binary).toBe(true);
  rmSync(join(cwd, "dir/first"));
  await expect(diff("dir/first")).rejects.toMatchObject({ code: "stale" });
});

it("excludes credentials, private roots, links and paths outside the current change list", async () => {
  const { cwd, git, write, read, diff } = repository();
  write(".env.local", "deleted credential\n");
  write("clean", "unchanged\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("rm", "-q", "work/.env.local");
  mkdirSync(join(cwd, "private"));
  write("private/file", "private\n");
  write("auth.json", "credentials");
  write("private-marker.txt", "secret filename");
  linkSync(join(cwd, "auth.json"), join(cwd, "alias"));
  if (process.platform !== "win32") symlinkSync("auth.json", join(cwd, "link"));
  expect((await read({ kind: "list" })).detail).toEqual({
    kind: "list",
    files: [],
    truncated: true,
  });
  for (const path of [
    "../outside",
    ".env.local",
    "clean",
    "private/file",
    "alias",
    "link",
    ":(glob)**",
  ])
    await expect(diff(path)).rejects.toMatchObject({ code: "stale" });
});

it("treats tracked pathspec characters literally and bounds text, binary and file list replies", async () => {
  const { git, write, read, diff } = repository();
  write("[ab]", "before\n");
  write("a", "base\n");
  write("binary", Buffer.from([0, 1]));
  git("add", ".");
  git("commit", "-qm", "init");
  write("[ab]", "after\n");
  write("a", "x".repeat(300_000));
  write("binary", Buffer.from([0, 2]));
  const literal = await diff("[ab]");
  expect(literal.unstaged).toContain("+after");
  expect(literal.truncated).toBe(false);
  expect((await diff("binary")).binary).toBe(true);
  const large = await diff("a");
  expect(large.truncated).toBe(true);
  expect(large.unstaged.length).toBeLessThanOrEqual(32768);
  expect(large.unstaged).toContain("+xxxx");
  for (let i = 0; i < 301; i++) write(`extra-${i}`, "");
  const { detail } = await read({ kind: "list" });
  if (detail?.kind !== "list") throw new Error("Missing list");
  expect(detail.truncated).toBe(true);
  expect(detail.files).toHaveLength(300);
});
it("lists a real unmerged porcelain v2 entry by its path", async () => {
  const { git, write, read } = repository();
  write("conflict", "base\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("branch", "side");
  write("conflict", "ours\n");
  git("commit", "-qam", "ours");
  git("checkout", "-q", "side");
  write("conflict", "theirs\n");
  git("commit", "-qam", "theirs");
  git("checkout", "-q", "main");
  try {
    git("merge", "side");
  } catch {
    // A conflicting merge exits non-zero and leaves the entry unmerged.
  }
  const list = await read({ kind: "list" });
  expect(decodeWorkbenchResult(list)).toEqual(list);
  expect(list).toMatchObject({
    branch: "main",
    dirty: 1,
    detail: {
      kind: "list",
      truncated: false,
      files: [{ path: "conflict", status: "UU" }],
    },
  });
});
