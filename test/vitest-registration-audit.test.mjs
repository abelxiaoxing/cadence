import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  auditVitestRegistrations,
  changedRegistrations,
} from "../scripts/check-vitest-registrations.mjs";

it("compares budgets at every existing registration, not just one named test", () => {
  const src =
    'describe("s",()=>{ it("same",()=>before()); it.each([1,2])("case %i", value=>before(value)); });';
  const compare = (next) => changedRegistrations("test/a.test.ts", src, next);
  expect(
    compare(src.replaceAll("before", "after") + '\nit("added",()=>run());'),
  ).toEqual([]);
  for (const candidate of [
    src.replace("()=>before()", "()=>before(),20000"),
    src.replace("()=>before()", "{timeout:15000},()=>before()"),
    src.replace("it.each", "it.skip.each"),
    src.replace("describe(", "describe.skip("),
    src.replace("[1,2]", "[1]"),
    src + '\nit.only("new",()=>{});',
  ])
    expect(compare(candidate).length).toBeGreaterThan(0);
  expect(compare("// @module-" + "tag slow\n" + src)).toContain(
    "test/a.test.ts: added slow module tag",
  );
});

it("audits the explicit committed pair without executing candidate tests or consulting its dirty worktree", () => {
  const cwd = mkdtempSync(join(tmpdir(), "test-policy-"));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  git("init", "-q");
  mkdirSync(join(cwd, "test"));
  const file = join(cwd, "test", "a.test.ts");
  const source = 'it("fifo",()=>{throw Error("never run this")});';
  writeFileSync(file, source);
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(file, source.replace("});", "},20000);"));
  git("add", ".");
  git("commit", "-qm", "budget");
  writeFileSync(file, source);
  const result = auditVitestRegistrations(cwd, base);
  expect(result.tip).toBe(git("rev-parse", "HEAD"));
  expect(result.issues).toEqual([expect.stringContaining("fifo")]);
  expect(() => auditVitestRegistrations(cwd, "HEAD^")).toThrow("full baseline");
});
