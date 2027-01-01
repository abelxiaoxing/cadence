import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  decodeDeliveryObservation,
  type WorkflowStep,
} from "../src/service/contracts/workflow.ts";
import { RepositoryCoordination } from "../src/service/repository-coordination.ts";
import {
  acceptanceRecord,
  deliveryObservation,
  taskBranch,
  WorkflowDelivery,
} from "../src/service/workflow-delivery.ts";
import {
  removeRegisteredWorktree,
  WorkflowRefusal,
  worktreeResidue,
} from "../src/service/workflow-git.ts";
import {
  removeDirectoryTreeSafe,
  toWindowsLongPath,
} from "../src/workspace.ts";
import { repository } from "./helpers/delivery-engine.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";

const step = (
  id: string,
  kind: "check" | "review",
  status: WorkflowStep["status"] = "completed",
): WorkflowStep => ({
  id,
  kind,
  status,
  exitCode: 0,
  text: "fixture original",
  truncated: false,
});
const digest = "b".repeat(64);
async function candidate() {
  const f = deliveryFixture(),
    cwd = await f.create();
  writeFileSync(join(cwd, "a.txt"), "candidate\n");
  f.gitAt(cwd, "add", "--", "a.txt");
  f.gitAt(cwd, "commit", "-qm", "candidate");
  const oid = f.head(cwd);
  f.delivery.update(oid);
  f.view.candidate = oid;
  f.view.acceptance = acceptanceRecord(
    oid,
    f.gitAt(cwd, "rev-parse", `${oid}^{tree}`),
    digest,
    f.execution,
    [step("check-1", "check")],
    { baseline: "e".repeat(64), testFileCount: 0 },
  );
  return { ...f, cwd, oid };
}
it("planning observation does not create Git resources; explicit preparation creates one named worktree without moving main", async () => {
  const f = deliveryFixture();
  expect(f.git("branch", "--list", "cadence/*")).toBe("");
  expect(existsSync(f.view.worktreeRoot)).toBe(false);
  await f.create();
  // The candidate works on a detached HEAD; the named branch is only reserved.
  expect(() =>
    f.gitAt(f.view.worktreeRoot, "symbolic-ref", "-q", "HEAD"),
  ).toThrow();
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.base);
  expect(f.view.workspace).toMatchObject({ mode: "detached", state: "ready" });
  expect(f.git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  expect(decodeDeliveryObservation(f.view)).toEqual(f.view);
  await expect(f.delivery.create(async () => {})).rejects.toThrow("conflict");
  f.delivery.finish();
});
it("an unrecorded candidate commit names the changed HEAD and preserves both worktrees", async () => {
  const f = deliveryFixture(),
    cwd = await f.create();
  writeFileSync(join(cwd, "a.txt"), "worker committed outside the owner\n");
  f.gitAt(cwd, "commit", "-qam", "unrecorded worker commit");
  const observed = f.head(cwd);
  const refusal = await f.delivery.assertTip().catch((error) => error);
  expect(refusal).toBeInstanceOf(WorkflowRefusal);
  expect(refusal.code).toBe("stale");
  expect(refusal.detail).toContain("Worktree HEAD changed outside");
  expect(refusal.detail).toContain(cwd);
  expect(refusal.detail).toContain(`expected ${f.base}`);
  expect(refusal.detail).toContain(`observed ${observed}`);
  expect(refusal.detail).toContain("retained");
  expect(f.view.workspace?.head).toBe(f.base);
  expect(f.head(cwd)).toBe(observed);
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(
    "worker committed outside the owner\n",
  );
  f.delivery.finish();
});
it("exact acceptance refuses hidden staged edits and a substituted context or candidate", async () => {
  const f = await candidate();
  await expect(
    f.delivery.assertAccepted(digest, f.execution, ["a.txt"]),
  ).resolves.toBe(f.oid);
  await expect(
    f.delivery.assertAccepted("c".repeat(64), f.execution, ["a.txt"]),
  ).rejects.toThrow("stale");
  await expect(
    f.delivery.assertAccepted(
      digest,
      { ...f.execution, cwd: join(f.root, "other") },
      ["a.txt"],
    ),
  ).rejects.toThrow("stale");
  writeFileSync(join(f.cwd, "a.txt"), "concealed staged mutation\n");
  f.gitAt(f.cwd, "add", "a.txt");
  writeFileSync(join(f.cwd, "a.txt"), "candidate\n");
  const index = f.gitAt(f.cwd, "diff", "--cached");
  await expect(
    f.delivery.assertAccepted(digest, f.execution, ["a.txt"]),
  ).rejects.toThrow("forbidden");
  expect(f.gitAt(f.cwd, "diff", "--cached")).toBe(index);
  f.delivery.finish();
});
it.each(["advance", "switch", "dirty"])(
  "where the target stands is not part of acceptance: a checkout that did %s leaves the candidate accepted",
  async (change) => {
    const f = await candidate();
    if (change === "advance") {
      writeFileSync(join(f.root, "outside"), "user\n");
      f.git("add", "outside");
      f.git("commit", "-qm", "advance");
    }
    if (change === "switch") f.git("switch", "-qc", "user-branch");
    if (change === "dirty")
      writeFileSync(join(f.root, "a.txt"), "user dirty\n");
    // The landing decides what to do about the branch, not the evidence.
    await expect(
      f.delivery.assertAccepted(digest, f.execution, ["a.txt"]),
    ).resolves.toBe(f.oid);
    expect(f.head(f.cwd)).toBe(f.oid);
    expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.base);
    expect(readFileSync(join(f.cwd, "a.txt"), "utf8")).toBe("candidate\n");
    f.delivery.finish();
  },
);
/** What a landing leaves behind: the task branch and the target at the candidate. */
async function landed() {
  const f = await candidate();
  await f.delivery.advanceTaskBranch(f.oid, async (args) => f.git(...args));
  f.git("merge", "--ff-only", f.oid);
  f.view.integration = {
    status: "applied",
    before: f.base,
    after: f.oid,
    reason: "",
    sync: { mode: "fast-forward", worktree: f.root },
  };
  return f;
}
it.each([false, true])(
  "cleanup never deletes a task branch; ignored residue anywhere is retained (residue=%s)",
  async (residue) => {
    const f = await landed();
    expect(decodeDeliveryObservation(f.view)).toEqual(f.view);
    if (residue) {
      mkdirSync(join(f.cwd, "ignored"));
      writeFileSync(join(f.cwd, "ignored", "user-data"), "only copy");
    }
    expect((await worktreeResidue(f.cwd)).length > 0).toBe(residue);
    await f.delivery.cleanup(async (path, check) => {
      await f.resources.mutate(
        f.binding.target.repository,
        new AbortController().signal,
        async () => {
          await check();
          f.git("worktree", "remove", path);
        },
        () => true,
      );
    });
    expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.oid);
    expect(existsSync(f.cwd)).toBe(residue);
    expect(f.view.cleanup.status).toBe(residue ? "retained" : "removed");
    if (residue) {
      expect(f.view.cleanup.reason).toContain("ignored/user-data");
      expect(readFileSync(join(f.cwd, "ignored", "user-data"), "utf8")).toBe(
        "only copy",
      );
    }
    f.delivery.finish();
  },
);
it("acceptance requires passing checks and a bound baseline", () => {
  const f = deliveryFixture(),
    oid = f.base;
  for (const [checks, proof] of [
    [
      [step("c", "check", "failed")],
      { baseline: "a".repeat(64), testFileCount: 0 },
    ],
    [[step("c", "check")], { baseline: "", testFileCount: 1 }],
    [
      [step("c", "check"), step("c", "check")],
      { baseline: "a".repeat(64), testFileCount: 0 },
    ],
  ] as const)
    expect(() =>
      acceptanceRecord(oid, oid, digest, f.execution, [...checks], proof),
    ).toThrow("stale");
  expect(taskBranch("../中文 🔒 -- unsafe title", f.run)).toBe(
    `refs/heads/cadence/unsafe-title-${f.run}`,
  );
  const invalid = structuredClone(f.view);
  invalid.binding.target.branch = "refs/heads/../wrong";
  expect(() => decodeDeliveryObservation(invalid)).toThrow();
});

it("a clean substituted candidate cannot smuggle committed changes outside approved paths", async () => {
  const f = await candidate();
  writeFileSync(join(f.cwd, "outside.txt"), "not approved");
  f.gitAt(f.cwd, "add", "outside.txt");
  f.gitAt(f.cwd, "commit", "-qm", "foreign commit");
  const actual = f.head(f.cwd);
  f.delivery.update(actual);
  f.view.candidate = actual;
  f.view.acceptance = acceptanceRecord(
    actual,
    f.gitAt(f.cwd, "rev-parse", `${actual}^{tree}`),
    digest,
    f.execution,
    [step("c", "check")],
    { baseline: "e".repeat(64), testFileCount: 0 },
  );
  await expect(
    f.delivery.assertAccepted(digest, f.execution, ["a.txt"]),
  ).rejects.toThrow("forbidden");
  expect(readFileSync(join(f.cwd, "outside.txt"), "utf8")).toBe("not approved");
  f.delivery.finish();
});
it("switching a managed worktree to another branch at the same OID invalidates placement before owner effects", async () => {
  const f = await candidate();
  f.gitAt(f.cwd, "switch", "-qc", "substituted");
  expect(f.head(f.cwd)).toBe(f.oid);
  await expect(f.delivery.assertBinding(f.cwd)).rejects.toThrow("stale");
  f.delivery.finish();
});
it("a candidate that has not landed never authorizes cleanup", async () => {
  const f = await candidate();
  const removed: string[] = [];
  await f.delivery.cleanup(async (path, check) => {
    await check();
    removed.push(path);
  });
  expect(removed).toEqual([]);
  expect(existsSync(f.cwd)).toBe(true);
  expect(f.view.cleanup.status).toBe("retained");
  f.delivery.finish();
});
it("an exit-zero removal callback cannot erase an existing workspace from recorded outcomes", async () => {
  const f = await landed();
  await f.delivery.cleanup(async (_path, check) => {
    await check();
  });
  expect(existsSync(f.cwd)).toBe(true);
  expect(f.view.cleanup).toMatchObject({
    status: "retained",
    reason: "Worktree removal was not confirmed",
  });
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.oid);
  f.delivery.finish();
});
it("a later delivery creates its own branch without adopting the previous retained worktree", async () => {
  const f = deliveryFixture();
  await f.create();
  f.delivery.finish();
  const nextId = randomUUID();
  const next = new WorkflowDelivery(
    deliveryObservation(
      f.binding,
      dirname(dirname(f.view.worktreeRoot)),
      nextId,
      "another goal",
    ),
    new RepositoryCoordination(
      f.c,
      f.root,
      f.epoch,
      nextId,
      () => {},
      () => {},
    ),
    () => {},
  );
  expect(f.git("branch", "--list", "cadence/*").split("\n")).toHaveLength(1);
  next.prepareHome();
  await next.resources.mutate(
    f.binding.target.repository,
    new AbortController().signal,
    () => next.create(async (args) => f.git(...args)),
    () => true,
  );
  expect(next.view.taskBranch).not.toBe(f.view.taskBranch);
  expect(next.view.worktreeRoot).not.toBe(f.view.worktreeRoot);
  expect(f.git("branch", "--list", "cadence/*").split("\n")).toHaveLength(2);
  expect(existsSync(f.view.worktreeRoot)).toBe(true);
  expect(f.git("symbolic-ref", "HEAD")).toBe(f.binding.target.branch);
  next.finish();
});
it("an assignment's own worktree starts at the candidate's commit, its commit is picked onto the candidate, and only a spotless one is removed", async () => {
  const f = deliveryFixture(),
    cwd = await f.create();
  // What an earlier assignment left is committed in the candidate first.
  writeFileSync(join(cwd, "a.txt"), "earlier assignment\n");
  f.gitAt(cwd, "commit", "-qam", "assignments so far");
  f.delivery.update(f.head(cwd));
  const mutate = <T>(body: () => Promise<T>) =>
    f.resources.mutate(
      f.binding.target.repository,
      new AbortController().signal,
      body,
      () => true,
    );
  const child = await mutate(() =>
    f.delivery.createChild("docs", async (args) => f.git(...args)),
  );
  expect(child).toBe(f.delivery.childPath("docs"));
  expect(child.startsWith(dirname(cwd))).toBe(true);
  // It sees the earlier work and never owns or moves a branch.
  expect(readFileSync(join(child, "a.txt"), "utf8")).toBe(
    "earlier assignment\n",
  );
  expect(() => f.gitAt(child, "symbolic-ref", "-q", "HEAD")).toThrow();
  expect(await f.delivery.assertTip(child)).toBe(f.head(cwd));
  expect(f.view.artifacts).toMatchObject([
    { id: "docs", path: child, state: "ready", applied: null },
  ]);
  expect(decodeDeliveryObservation(f.view)).toEqual(f.view);
  // The same assignment cannot get a second worktree in this run.
  await expect(
    mutate(() => f.delivery.createChild("docs", async (a) => f.git(...a))),
  ).rejects.toThrow();

  writeFileSync(join(child, "guide.md"), "# Guide\n");
  f.gitAt(child, "add", "--", "guide.md");
  f.gitAt(child, "commit", "-qm", "assignment docs");
  // A commit the owner did not record is not the tip it will integrate.
  await expect(f.delivery.assertTip(child)).rejects.toMatchObject({
    code: "stale",
    detail: expect.stringContaining(child),
  });
  const commit = f.head(child);
  f.delivery.update(commit, child);
  expect(await f.delivery.assertTip(child)).toBe(commit);
  // The candidate's own record is untouched by a child's commit.
  expect(await f.delivery.assertTip()).toBe(f.head(cwd));

  const before = f.head(cwd);
  f.gitAt(cwd, "cherry-pick", "--no-edit", commit);
  const picked = f.head(cwd);
  expect(f.gitAt(cwd, "show", "-s", "--format=%P", picked)).toBe(before);
  f.delivery.update(picked);
  f.delivery.applied(child, picked);
  expect(readFileSync(join(cwd, "guide.md"), "utf8")).toBe("# Guide\n");

  // Ignored residue retains the worktree with concrete paths; nothing is forced.
  mkdirSync(join(child, "ignored"));
  for (let i = 0; i < 10; i++)
    writeFileSync(join(child, "ignored", `cache-${i}.bin`), "x");
  let childReason = "";
  const remove = async (path: string, check: () => Promise<void>) => {
    try {
      await check();
    } catch (error) {
      childReason = error instanceof Error ? error.message : String(error);
      throw error;
    }
    f.git("worktree", "remove", path);
  };
  await f.delivery.removeChild(child, remove, {
    secrets: () => ["cache-0"],
  });
  expect(childReason).toContain("ignored/[redacted].bin");
  expect(childReason).toContain("ignored/cache-1.bin");
  expect(childReason).toContain("and 2 more");
  expect(childReason).not.toContain("cache-0");
  expect(existsSync(child)).toBe(true);
  expect(f.view.artifacts?.[0]).toMatchObject({
    state: "retained",
    applied: picked,
  });
  // A retained worktree takes no further work.
  await expect(f.delivery.assertTip(child)).rejects.toThrow();

  const tidy = await mutate(() =>
    f.delivery.createChild("tests", async (args) => f.git(...args)),
  );
  f.delivery.applied(tidy, picked);
  await f.delivery.removeChild(tidy, remove);
  expect(existsSync(tidy)).toBe(false);
  expect(f.view.artifacts?.[1]).toMatchObject({
    id: "tests",
    state: "removed",
  });
  // The candidate is as it was, and still on no branch.
  expect(() => f.gitAt(cwd, "symbolic-ref", "-q", "HEAD")).toThrow();
  expect(await f.delivery.assertTip()).toBe(picked);
});

it("dev checkpoints stay pinned under private refs, the candidate is sealed on its own base and replayed onto a moved target, and checkpoint refs go only after the worktree", async () => {
  const f = deliveryFixture();
  const cwd = await f.create();
  const git = async (args: string[]) => ({ output: f.gitAt(cwd, ...args) });

  // Two noisy development checkpoints on detached HEAD, each pinned under private refs.
  writeFileSync(join(cwd, "a.txt"), "wip 1\n");
  f.gitAt(cwd, "commit", "-qam", "dev checkpoint 1");
  const cp1 = f.head(cwd);
  f.delivery.update(cp1);
  const pinned1 = await f.delivery.pinCheckpoint(cp1, "dev", git, cwd);
  expect(pinned1.ref).toBe(`refs/cadence/runs/${f.run}/checkpoints/1`);
  expect(f.git("rev-parse", pinned1.ref)).toBe(cp1);

  writeFileSync(join(cwd, "a.txt"), "final clean result\n");
  f.gitAt(cwd, "commit", "-qam", "dev checkpoint 2");
  const cp2 = f.head(cwd);
  f.delivery.update(cp2);
  const pinned2 = await f.delivery.pinCheckpoint(cp2, "dev", git, cwd);
  expect(f.view.lastCheckpoint).toBe(cp2);
  expect(f.view.checkpointCount).toBe(2);
  // The task branch still sits at the baseline during development.
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.base);

  // Sealed as one commit on the commit it was developed from.
  const c0 = await f.delivery.sealDeliveryCommit(
    f.base,
    ["a.txt"],
    "Cadence: clean single-commit delivery",
    git,
  );
  expect(f.head(cwd)).toBe(c0);
  expect(f.gitAt(cwd, "show", "-s", "--format=%P", c0)).toBe(f.base);
  expect(f.delivery.candidateBase()).toBe(f.base);
  expect(f.delivery.isSealedDelivery(c0)).toBe(true);

  // The target branch moves: somebody else's commit, whoever made it.
  writeFileSync(join(f.root, "sibling.txt"), "sibling delivered\n");
  f.git("add", "--", "sibling.txt");
  f.git("commit", "-qm", "sibling delivery");
  const frontier = f.head(f.root);

  // Replayed onto the branch's current head: again one commit, now on it.
  f.gitAt(cwd, "checkout", "-q", "--detach", frontier);
  f.delivery.moved(frontier);
  expect(f.view.candidate).toBeNull();
  expect(await f.delivery.assertTip()).toBe(frontier);
  // What the replay staged is committed and sealed there like any candidate.
  f.gitAt(cwd, "cherry-pick", "--no-commit", c0);
  f.gitAt(cwd, "commit", "-qm", "Cadence: candidate for verification");
  f.delivery.update(f.head(cwd));
  const c1 = await f.delivery.sealDeliveryCommit(
    frontier,
    ["a.txt"],
    "Cadence: clean single-commit delivery",
    git,
  );
  expect(f.delivery.isSealedDelivery(c1)).toBe(true);
  expect(f.gitAt(cwd, "show", "-s", "--format=%P", c1)).toBe(frontier);
  expect(f.gitAt(cwd, "diff", "--name-only", frontier, c1)).toBe("a.txt");
  expect(f.delivery.candidateBase()).toBe(frontier);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("final clean result\n");
  expect(readFileSync(join(cwd, "sibling.txt"), "utf8")).toBe(
    "sibling delivered\n",
  );
  // Still at the baseline until sign-off.
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.base);

  f.view.acceptance = acceptanceRecord(
    c1,
    f.gitAt(cwd, "rev-parse", `${c1}^{tree}`),
    digest,
    f.execution,
    [step("check-1", "check")],
    { baseline: "e".repeat(64), testFileCount: 0 },
  );
  await expect(
    f.delivery.assertAccepted(digest, f.execution, ["a.txt"]),
  ).resolves.toBe(c1);
  await f.delivery.advanceTaskBranch(c1, async (args) => f.git(...args));
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(c1);

  f.git("merge", "--ff-only", c1);
  expect(f.git("rev-list", "--count", `${frontier}..HEAD`)).toBe("1");
  f.view.integration = {
    status: "applied",
    before: frontier,
    after: c1,
    reason: "",
    sync: { mode: "fast-forward", worktree: f.root },
  };

  const deletedRefs: string[] = [];
  await f.delivery.cleanup(
    async (path, check) => {
      await check();
      f.git("worktree", "remove", path);
    },
    {
      deleteCheckpointRefs: async (refs) => {
        for (const r of refs) {
          f.git("update-ref", "-d", r.ref, r.oid);
          deletedRefs.push(r.ref);
        }
        return deletedRefs;
      },
    },
  );
  expect(f.view.cleanup.status).toBe("removed");
  expect(existsSync(cwd)).toBe(false);
  expect(deletedRefs).toHaveLength(4); // cp1, cp2, the sealed commit, its replay
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(c1);
  for (const ref of deletedRefs)
    expect(() => f.git("show-ref", "--verify", ref)).toThrow();
  expect(pinned2.status).toBe("deleted");
  f.delivery.finish();
});

it("a zero-change delivery is retained on its task branch at the base it sealed: the base itself needs no delivery checkpoint", async () => {
  const f = deliveryFixture();
  const cwd = await f.create();
  // The candidate is the base itself: nothing was sealed on top of it, so
  // no delivery checkpoint was pinned for it.
  expect(f.delivery.isSealedDelivery(f.base)).toBe(false);
  const record = acceptanceRecord(
    f.base,
    f.gitAt(cwd, "rev-parse", `${f.base}^{tree}`),
    digest,
    f.execution,
    [step("check-1", "check")],
    { baseline: "e".repeat(64), testFileCount: 0 },
  );
  await f.delivery.retainOnBranch(
    f.base,
    f.base,
    record,
    "controlled",
    async (args) => f.git(...args),
  );
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(f.base);
  expect(f.view.candidate).toBe(f.base);
  expect(f.view.acceptance?.candidate).toBe(f.base);
  expect(f.delivery.candidateBase()).toBe(f.base);
  expect(f.view.integration).toMatchObject({ status: "branch", after: null });
  expect(f.view.cleanup.status).toBe("retained");
  // A commit that is neither the base nor a sealed delivery is still refused.
  const foreign = f.git("commit-tree", `${f.base}^{tree}`, "-m", "foreign");
  await expect(
    f.delivery.retainOnBranch(
      foreign,
      f.base,
      { ...record, candidate: foreign },
      "controlled",
      async (args) => f.git(...args),
    ),
  ).rejects.toThrow("stale");
  // An unknown base is also refused even when candidate === base.
  await expect(
    f.delivery.retainOnBranch(
      foreign,
      foreign,
      { ...record, candidate: foreign },
      "controlled",
      async (args) => f.git(...args),
    ),
  ).rejects.toThrow("stale");
  f.delivery.finish();
});

it("deliverOnBranch after post-absorb delivery.moved uses accepted.base, excluding unrelated frontier commits and supporting zero-change fallback", async () => {
  // (a) Non-empty accepted delivery falling back after delivery.moved(frontier1)
  const r1 = repository();
  const x1 = r1.delivery("non-empty fallback");
  const cwd1 = await x1.create();
  writeFileSync(join(cwd1, "a.txt"), "delivered change\n");
  await x1.accept();
  const c0 = x1.head();
  expect(x1.live.verification.accepted?.base).toBe(x1.base);
  // Advance target branch to frontier1 touching unrelated other.txt, simulating absorb -> delivery.moved(frontier1).
  writeFileSync(join(r1.root, "other.txt"), "unrelated target commit\n");
  r1.git("add", "other.txt");
  r1.git("commit", "-qm", "advance main");
  const frontier1 = r1.git("rev-parse", "HEAD");
  x1.live.delivery!.moved(frontier1);
  expect(x1.live.delivery!.candidateBase()).toBe(frontier1);
  // Delete target branch so landing falls back to deliverOnBranch.
  r1.git("switch", "-qc", "elsewhere");
  r1.git("branch", "-q", "-D", "main");
  await x1.deliver();
  expect(r1.git("rev-parse", x1.view.taskBranch)).toBe(c0);
  expect(x1.live.delivery!.candidateBase()).toBe(x1.base);
  expect([...x1.live.delivered]).toEqual(["a.txt"]);
  expect(x1.live.delivered.has("other.txt")).toBe(false);

  // (b) Zero-change accepted delivery (C0 === base0) falling back after delivery.moved(frontier1)
  const r2 = repository();
  const x2 = r2.delivery("zero-change fallback");
  await x2.create();
  await x2.accept();
  const zeroCandidate = x2.head();
  expect(zeroCandidate).toBe(x2.base);
  expect(x2.live.verification.accepted?.base).toBe(x2.base);
  writeFileSync(join(r2.root, "other.txt"), "unrelated target commit\n");
  r2.git("add", "other.txt");
  r2.git("commit", "-qm", "advance main");
  const frontier2 = r2.git("rev-parse", "HEAD");
  x2.live.delivery!.moved(frontier2);
  r2.git("switch", "-qc", "elsewhere");
  r2.git("branch", "-q", "-D", "main");
  await x2.deliver();
  expect(r2.git("rev-parse", x2.view.taskBranch)).toBe(x2.base);
  expect(x2.live.delivery!.candidateBase()).toBe(x2.base);
  expect(x2.view.integration).toMatchObject({ status: "branch", after: null });
  expect([...x2.live.delivered]).toEqual([]);
});

it("a zero-change delivery delivered on its task branch records no delivered paths: its candidate is its own base", async () => {
  const r = repository();
  // Give the baseline a parent, so base^..base would name real paths.
  writeFileSync(join(r.root, "c.txt"), "c\n");
  r.git("add", "c.txt");
  r.git("commit", "-qm", "second baseline");
  const x = r.delivery("change two");
  await x.create();
  await x.accept();
  // Zero changes: the accepted candidate is the base itself.
  expect(x.head()).toBe(x.base);
  expect(x.live.verification.accepted?.candidate).toBe(x.base);
  r.git("switch", "-qc", "elsewhere");
  r.git("branch", "-q", "-D", "main");
  await x.deliver();
  expect(r.git("rev-parse", x.view.taskBranch)).toBe(x.base);
  expect(x.view.integration).toMatchObject({ status: "branch", after: null });
  // base..base changes nothing; base^..base is not this delivery's work.
  expect([...x.live.delivered]).toEqual([]);
});

it("a replay that could not be completed is undone: the sealed candidate is back on the base it had", async () => {
  const f = deliveryFixture();
  const cwd = await f.create();
  const git = async (args: string[]) => ({ output: f.gitAt(cwd, ...args) });
  writeFileSync(join(cwd, "a.txt"), "candidate\n");
  f.gitAt(cwd, "commit", "-qam", "dev");
  f.delivery.update(f.head(cwd));
  const sealed = await f.delivery.sealDeliveryCommit(
    f.base,
    ["a.txt"],
    "Cadence: delivery",
    git,
  );
  // The branch changes the same line.
  writeFileSync(join(f.root, "a.txt"), "somebody else\n");
  f.git("commit", "-qam", "conflicting");
  const frontier = f.head(f.root);
  f.gitAt(cwd, "checkout", "-q", "--detach", frontier);
  f.delivery.moved(frontier);
  expect(() => f.gitAt(cwd, "cherry-pick", "--no-commit", sealed)).toThrow();
  expect(f.gitAt(cwd, "diff", "--name-only", "--diff-filter=U")).toBe("a.txt");
  f.gitAt(cwd, "checkout", "-q", "--force", "--detach", sealed);
  f.delivery.restored(sealed, f.base);
  expect(await f.delivery.assertTip()).toBe(sealed);
  expect(f.view.candidate).toBe(sealed);
  expect(f.delivery.candidateBase()).toBe(f.base);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("candidate\n");
  expect(await worktreeResidue(cwd)).toEqual([]);
  f.delivery.finish();
});

it("the task branch follows a target whose history was rewritten; a switched candidate is refused and keeps its checkpoint", async () => {
  const f = deliveryFixture();
  const cwd = await f.create();
  writeFileSync(join(cwd, "a.txt"), "work\n");
  f.gitAt(cwd, "commit", "-qam", "dev");
  const cp = f.head(cwd);
  f.delivery.update(cp);
  const entry = await f.delivery.pinCheckpoint(
    cp,
    "dev",
    async (args) => f.gitAt(cwd, ...args),
    cwd,
  );
  // A commit that does not descend from the reserved value: the branch is
  // this run's own and moves by compare-and-swap, not by ancestry.
  const rewritten = f.git(
    "commit-tree",
    `${f.base}^{tree}`,
    "-m",
    "rewritten history",
  );
  await f.delivery.advanceTaskBranch(rewritten, async (args) => f.git(...args));
  expect(f.git("rev-parse", f.view.taskBranch)).toBe(rewritten);
  // Switching the detached candidate onto a branch invalidates its binding.
  f.gitAt(cwd, "switch", "-qc", "unexpected-branch");
  await expect(f.delivery.assertBinding(cwd)).rejects.toThrow("stale");
  // The private checkpoint ref stays intact on retained work.
  expect(f.git("rev-parse", entry.ref)).toBe(cp);
  f.delivery.finish();
});

it("an ignored file removed with git rm --cached keeps its disk bytes in the wip backup and its staged deletion after the landing", async () => {
  const r = repository();
  mkdirSync(join(r.root, "ignored"));
  writeFileSync(join(r.root, "ignored", "cache.bin"), "ignored baseline\n");
  r.git("add", "-f", "ignored/cache.bin");
  r.git("commit", "-qm", "tracked though ignored");
  // Staged deletion: the file leaves the index and stays on disk.
  r.git("rm", "-q", "--cached", "ignored/cache.bin");
  const x = r.delivery("change the ignored file", {
    scope: ["ignored/cache.bin"],
  });
  await x.create();
  // The delivery's change to the ignored file: Git refuses `git add` on an
  // explicitly-named ignored path, so the stand-in worker commits it directly
  // rather than leaving it for the engine's commit step.
  writeFileSync(join(x.cwd, "ignored/cache.bin"), "delivered\n");
  r.gitAt(x.cwd, "add", "-f", "ignored/cache.bin");
  r.gitAt(x.cwd, "commit", "-qm", "delivered");
  x.live.delivery!.update(x.head());
  await x.accept();
  await x.land();
  const backup = `refs/cadence/wip-backup/${x.id}`;
  // The backup holds the user's bytes, the disk keeps them, and the index
  // keeps the staged deletion.
  expect(r.git("show", `${backup}:ignored/cache.bin`)).toBe("ignored baseline");
  expect(readFileSync(join(r.root, "ignored/cache.bin"), "utf8")).toBe(
    "ignored baseline\n",
  );
  expect(r.git("ls-files", "--", "ignored/cache.bin")).toBe("");
  expect(x.view.integration).toMatchObject({
    status: "applied",
    sync: { mode: "wip", worktree: r.root, backup: { ref: backup } },
  });
});

it("a file removed with git rm --cached whose disk still holds HEAD is not erased by the fused write-back and keeps its staged deletion", async () => {
  const r = repository();
  writeFileSync(join(r.root, "gone2.txt"), "tracked baseline\n");
  r.git("add", "gone2.txt");
  r.git("commit", "-qm", "add gone2.txt");
  r.git("rm", "-q", "--cached", "gone2.txt");
  const x = r.delivery("change gone2", { scope: ["gone2.txt"] });
  await x.create();
  writeFileSync(join(x.cwd, "gone2.txt"), "delivered\n");
  await x.accept();
  await x.land();
  const backup = `refs/cadence/wip-backup/${x.id}`;
  expect(r.git("show", `${backup}:gone2.txt`)).toBe("tracked baseline");
  expect(readFileSync(join(r.root, "gone2.txt"), "utf8")).toBe(
    "tracked baseline\n",
  );
  expect(r.git("ls-files", "--", "gone2.txt")).toBe("");
  expect(x.view.integration).toMatchObject({
    status: "applied",
    sync: { mode: "wip", worktree: r.root, backup: { ref: backup } },
  });
});

/** A delivery that changes line two of a.txt, accepted and ready to land,
 * while the user's checkout holds a conflicting uncommitted edit to the same
 * line. `attributes` commits a `.gitattributes` to the baseline first. */
const wipReconcile = async (attributes?: string) => {
  const r = repository();
  if (attributes) {
    writeFileSync(join(r.root, ".gitattributes"), attributes);
    r.git("add", ".gitattributes");
    r.git("commit", "-qm", "attributes");
  }
  const x = r.delivery("change two", { scope: ["a.txt"] });
  await x.create();
  writeFileSync(join(x.cwd, "a.txt"), "one\nTWO\nthree\nfour\nfive\n");
  await x.accept();
  writeFileSync(
    join(r.root, "a.txt"),
    "one\ntwo, half done\nthree\nfour\nfive\n",
  );
  return { r, x };
};

it("a reconcile path the worker turns into a symlink lands the marked pre-worker text, not the link target's bytes", async () => {
  const { r, x } = await wipReconcile();
  const outside = join(r.home, "outside.txt");
  writeFileSync(outside, "external bytes that must not land\n");
  x.hooks.repair = ({ cwd }) => {
    rmSync(join(cwd, "a.txt"));
    symlinkSync(outside, join(cwd, "a.txt"));
  };
  await x.land();
  const text = readFileSync(join(r.root, "a.txt"), "utf8");
  expect(text).toContain("<<<<<<< HEAD");
  expect(text).toContain("TWO");
  expect(text).toContain("two, half done");
  expect(text).not.toContain("external bytes");
  // The target's bytes were never read into the object database, and the
  // target itself is untouched.
  const external = r.git("hash-object", outside);
  expect(() => r.git("cat-file", "-e", external)).toThrow();
  expect(readFileSync(outside, "utf8")).toBe(
    "external bytes that must not land\n",
  );
  expect(x.live.notes.join("\n")).toContain(
    "left for you with both versions between conflict markers: a.txt",
  );
});

it("a reconcile path the worker deletes lands the marked pre-worker text without failing", async () => {
  const { r, x } = await wipReconcile();
  x.hooks.repair = ({ cwd }) => {
    rmSync(join(cwd, "a.txt"));
  };
  await x.land();
  const text = readFileSync(join(r.root, "a.txt"), "utf8");
  expect(text).toContain("<<<<<<< HEAD");
  expect(text).toContain("TWO");
  expect(text).toContain("two, half done");
  expect(x.live.notes.join("\n")).toContain(
    "left for you with both versions between conflict markers: a.txt",
  );
});

it("a reconcile path whose parent directory the worker turns into a symlink neither reads nor overwrites outside the worktree", async () => {
  const r = repository();
  mkdirSync(join(r.root, "nested"));
  writeFileSync(
    join(r.root, "nested", "note.txt"),
    "one\ntwo\nthree\nfour\nfive\n",
  );
  r.git("add", "nested/note.txt");
  r.git("commit", "-qm", "add nested note");
  const x = r.delivery("change nested note", { scope: ["nested/note.txt"] });
  await x.create();
  writeFileSync(
    join(x.cwd, "nested", "note.txt"),
    "one\nTWO\nthree\nfour\nfive\n",
  );
  await x.accept();
  writeFileSync(
    join(r.root, "nested", "note.txt"),
    "one\ntwo, half done\nthree\nfour\nfive\n",
  );
  const outsideDir = join(r.home, "outside-dir");
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, "note.txt");
  writeFileSync(outsideFile, "untouched outside bytes\n");
  x.hooks.repair = ({ cwd }) => {
    rmSync(join(cwd, "nested"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(cwd, "nested"));
  };
  await x.land();
  const text = readFileSync(join(r.root, "nested", "note.txt"), "utf8");
  expect(text).toContain("<<<<<<< HEAD");
  expect(text).toContain("TWO");
  expect(text).toContain("two, half done");
  expect(text).not.toContain("untouched outside bytes");
  expect(readFileSync(outsideFile, "utf8")).toBe("untouched outside bytes\n");
});

it("untracked and ignored files the reconcile worker leaves in its worktree are pruned, and the child is removed", async () => {
  const { r, x } = await wipReconcile();
  let copy = "";
  x.hooks.repair = ({ cwd }) => {
    copy = cwd;
    writeFileSync(join(cwd, "leftover.txt"), "worker residue\n");
    mkdirSync(join(cwd, "ignored"));
    writeFileSync(join(cwd, "ignored", "residue"), "ignored residue\n");
    writeFileSync(
      join(cwd, "a.txt"),
      "one\nTWO, half done\nthree\nfour\nfive\n",
    );
  };
  await x.land();
  // The one-shot child is gone, with everything the worker left in it.
  expect(copy).not.toBe(r.root);
  expect(copy.startsWith(r.state)).toBe(true);
  expect(existsSync(copy)).toBe(false);
  expect(x.view.artifacts?.[0]).toMatchObject({ state: "removed" });
  // The worker's settled result is what lands.
  expect(readFileSync(join(r.root, "a.txt"), "utf8")).toBe(
    "one\nTWO, half done\nthree\nfour\nfive\n",
  );
  expect(x.live.notes.join("\n")).toContain(
    "reconciled with them by a worker: a.txt",
  );
});

it.each([
  ["binary", "a.txt binary\n"],
  ["-merge", "a.txt -merge\n"],
])(
  "a .gitattributes %s path is kept as the user's uncommitted version, not reconciled",
  async (_name, attributes) => {
    const { r, x } = await wipReconcile(attributes);
    await x.land();
    // The user's version stands; no worker was asked and no markers appear.
    expect(readFileSync(join(r.root, "a.txt"), "utf8")).toBe(
      "one\ntwo, half done\nthree\nfour\nfive\n",
    );
    const notice = x.live.notes.join("\n");
    expect(notice).toContain("kept as your uncommitted version");
    expect(notice).not.toContain("reconciled with them by a worker");
    expect(notice).not.toContain("between conflict markers");
    expect(x.asked.map((a) => a.kind)).not.toContain("implementation");
  },
);

it("toWindowsLongPath and removeDirectoryTreeSafe handle deep read-only trees without following symlinks", () => {
  expect(toWindowsLongPath("C:\\work\\a\\b", "win32")).toMatch(
    /^\\\\\?\\[A-Za-z]:\\/u,
  );
  expect(toWindowsLongPath("\\\\?\\C:\\work\\a", "win32")).toBe(
    "\\\\?\\C:\\work\\a",
  );
  expect(toWindowsLongPath("\\\\server\\share\\dir", "win32")).toMatch(
    /^\\\\\?\\UNC\\/u,
  );

  const f = deliveryFixture();
  const worktrees = dirname(f.delivery.home);
  const root = join(worktrees, "safe-rm-root");
  const target = join(root, "deep-wt");
  const deep = join(
    target,
    "a".repeat(70),
    "b".repeat(70),
    "c".repeat(70),
    "d".repeat(70),
  );
  mkdirSync(deep, { recursive: true });
  const deepFile = join(deep, `${"f".repeat(70)}.txt`);
  writeFileSync(deepFile, "readonly deep payload\n");
  chmodSync(deepFile, 0o444);

  const externalTarget = join(worktrees, "external-target");
  mkdirSync(externalTarget, { recursive: true });
  const externalFile = join(externalTarget, "keep.txt");
  writeFileSync(externalFile, "must survive\n");
  const linkInside = join(target, "linked-dir");
  symlinkSync(
    externalTarget,
    linkInside,
    process.platform === "win32" ? "junction" : "dir",
  );

  // Refuses deleting parent root or paths outside allowedParentRoot.
  expect(() => removeDirectoryTreeSafe(root, root)).toThrow(
    /outside allowed root/u,
  );
  expect(() => removeDirectoryTreeSafe(externalTarget, root)).toThrow(
    /outside allowed root/u,
  );

  removeDirectoryTreeSafe(target, root);
  expect(existsSync(target)).toBe(false);
  expect(readFileSync(externalFile, "utf8")).toBe("must survive\n");
});

it("removeRegisteredWorktree falls back to safe long-path removal and prunes when git worktree remove hits Filename too long", async () => {
  const f = deliveryFixture();
  const wt = await f.create();
  const deep = join(
    wt,
    "artifacts",
    "a".repeat(70),
    "b".repeat(70),
    "c".repeat(70),
  );
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, `${"e".repeat(70)}.jsonl`), "{}\n");

  const gitCalls: string[][] = [];
  await removeRegisteredWorktree({
    path: wt,
    allowedParentRoot: f.delivery.home,
    force: false,
    git: async (args) => {
      gitCalls.push(args);
      f.git(...args);
    },
    answer: async (args) => {
      gitCalls.push(args);
      // Simulate Git for Windows failing mid-remove with Filename too long
      // after already removing the worktree's .git file.
      rmSync(join(wt, ".git"), { force: true });
      return {
        exitCode: 128,
        outcome: "failed",
        closed: true,
        output: `error: failed to delete '${wt}': Filename too long\n`,
        text: "",
      };
    },
  });

  expect(existsSync(wt)).toBe(false);
  expect(gitCalls).toEqual([
    ["worktree", "remove", wt],
    ["worktree", "prune"],
  ]);
  expect(f.git("worktree", "list", "--porcelain")).not.toContain(wt);

  // Never falls back on canceled or unknown process closure.
  const worktrees = dirname(f.delivery.home);
  const wt2 = join(worktrees, "canceled-wt");
  mkdirSync(wt2, { recursive: true });
  await expect(
    removeRegisteredWorktree({
      path: wt2,
      allowedParentRoot: worktrees,
      force: true,
      git: async () => {},
      answer: async () => ({
        exitCode: null,
        outcome: "canceled",
        closed: true,
        output: "",
        text: "canceled",
      }),
    }),
  ).rejects.toMatchObject({
    code: "unavailable",
    detail: expect.stringMatching(/did not settle cleanly/u),
  });
  expect(existsSync(wt2)).toBe(true);

  // When force=false, never bypass a dirty-worktree refusal even on Windows.
  await expect(
    removeRegisteredWorktree({
      path: wt2,
      allowedParentRoot: worktrees,
      force: false,
      platform: "win32",
      git: async () => {},
      answer: async () => ({
        exitCode: 128,
        outcome: "failed",
        closed: true,
        output: `fatal: '${wt2}' contains modified or untracked files, use --force to delete it`,
        text: "",
      }),
    }),
  ).rejects.toMatchObject({
    code: "unavailable",
    detail: expect.stringMatching(/contains modified or untracked files/u),
  });
  expect(existsSync(wt2)).toBe(true);
});
