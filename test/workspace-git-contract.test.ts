import { expect, it } from "vitest";
import { ContractError } from "../src/service/contracts/core.ts";
import {
  decodeWorkbenchRead,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";

const request = { kind: "workspace-git" };
const summary = {
  ...request,
  available: true,
  branch: "main",
  detached: false,
  dirty: 2,
  untracked: 1,
  ahead: 1,
  behind: 0,
};
const diff = {
  kind: "diff",
  staged: "-before\n+after\n",
  unstaged: "-after\n+working\n",
  truncated: false,
  binary: false,
};
const list = {
  kind: "list",
  files: [
    { path: "src/new file", from: "old", status: "RM" },
    { path: "removed", status: ".D" },
    { path: "new", status: "??" },
  ],
  truncated: true,
};

it("keeps Git polling separate from scoped list and file reads", () => {
  const location = { id: "session-1", cwd: "/project/sub" };
  expect(decodeWorkbenchRead(request)).toStrictEqual(request);
  expect(decodeWorkbenchResult(summary)).toStrictEqual(summary);
  for (const detail of [
    { kind: "list" },
    { kind: "diff", path: "src/new file" },
  ]) {
    const read = { ...request, location, detail };
    expect(decodeWorkbenchRead(read)).toStrictEqual(read);
  }
  for (const detail of [list, diff]) {
    const result = { ...summary, upstream: "origin/main", detail };
    expect(decodeWorkbenchResult(result)).toStrictEqual(result);
  }
});

it("only accepts closed read shapes and conversation-relative Git paths", () => {
  for (const detail of [
    null,
    { kind: "stage", path: "f" },
    { kind: "list", path: "f" },
    { kind: "diff" },
    { kind: "diff", path: "f", ref: "HEAD" },
  ])
    expect(() => decodeWorkbenchRead({ ...request, detail })).toThrow(
      ContractError,
    );
  for (const path of [
    "",
    "../file",
    "a/../b",
    "/absolute",
    "C:/absolute",
    "a\\..\\b",
    "a\0b",
    "line\nbreak",
    "C:relative",
    "direction\u202Etxt",
    "a".repeat(4097),
  ]) {
    expect(() =>
      decodeWorkbenchRead({ ...request, detail: { kind: "diff", path } }),
    ).toThrow(ContractError);
    expect(() =>
      decodeWorkbenchResult({
        ...summary,
        detail: { ...list, files: [{ path: "new", status: "R.", from: path }] },
      }),
    ).toThrow(ContractError);
  }
});

it("bounds file count and both patch sides without counting UTF-8 as characters", () => {
  const patch = "改".repeat(32768);
  const full = {
    ...summary,
    detail: { ...diff, staged: patch, unstaged: patch },
  };
  expect(decodeWorkbenchResult(full)).toStrictEqual(full);
  for (const detail of [
    { ...diff, staged: `${patch}x` },
    { ...diff, unstaged: `${patch}x` },
    { ...diff, binary: 1 },
    { ...diff, path: "f" },
    { ...list, files: Array(301).fill({ path: "a", status: "M." }) },
    { ...list, files: [{ path: "f", status: ".." }] },
    { ...list, files: [{ path: "f", status: "M " }] },
    { ...list, files: [{ path: "f", status: "??", text: "body" }] },
  ])
    expect(() => decodeWorkbenchResult({ ...summary, detail })).toThrow(
      ContractError,
    );
  expect(() =>
    decodeWorkbenchResult({ ...summary, upstream: "a".repeat(256) }),
  ).toThrow("oversize");
});
