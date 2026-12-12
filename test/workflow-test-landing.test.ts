// @module-tag slow
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RunEnvironment } from "../src/service/run-environment.ts";
import { prepareAcceptance } from "../src/service/workflows/acceptance.ts";
import { repository } from "./helpers/delivery-engine.ts";

async function member(
  repo: ReturnType<typeof repository>,
  name: string,
  input: string,
  extra?: string,
) {
  const file = name + ".txt";
  const command = {
    name: "verify " + name,
    command: "grep -q delivered " + file,
  };
  const f = repo.delivery(name, {
    checks: [command],
    scope: [file, ...(extra ? [extra] : [])],
  });
  f.proposal.plan.acceptanceKind = "command";
  f.live.environment = new RunEnvironment(
    repo.state,
    repo.root,
    () => {},
    () => {},
  );
  f.live.routing.planned = {
    tasks: [],
    documents: [],
    supportingReads: [],
    required: [
      {
        task: null,
        expectation: "the output includes delivered",
        inputs: [input],
        check: command.name,
      },
    ],
  };
  await f.create();
  await prepareAcceptance(
    f.engine.store,
    f.engine.verifier,
    f.live,
    f.cwd,
    f.proposal,
  );
  writeFileSync(join(f.cwd, file), name + " delivered\n");
  if (extra) writeFileSync(join(f.cwd, extra), "new fixture\n");
  await f.accept();
  return f;
}

it.each([false, true])(
  "attributes both members at the group tip and falls back to single commits on incompatible inputs (conflict %s)",
  async (conflict) => {
    const repo = repository("release");
    writeFileSync(join(repo.root, "fixture.txt"), "original\n");
    repo.git("add", "fixture.txt");
    repo.git("commit", "-qm", "fixture");
    const first = await member(repo, "a", "fixture.txt");
    const second = await member(
      repo,
      "b",
      ".gitignore",
      conflict ? "fixture.txt" : undefined,
    );
    await Promise.all([first.land(), second.land()]);
    for (const f of [first, second])
      expect(f.live.run.steps.some((s) => s.kind === "review")).toBe(false);
    const tip = repo.git("rev-parse", "HEAD");
    for (const f of [first, second]) {
      const record = f.view.acceptance!;
      expect(record).toMatchObject({
        caseCount: 0,
        baseline: f.live.routing.acceptance?.digest,
        candidate: f.live.run.mergedCommit,
      });
      const { readableDeliveryRun } = await import(
        "../src/service/contracts/workflow.ts"
      );
      expect(readableDeliveryRun(f.live.run)).toContain(
        "Required commands and repository checks passed",
      );
      if (conflict) expect(record.group).toBeUndefined();
      else {
        expect(record.group).toEqual({ run: first.id, tip });
        const receipts = [...first.records.entries()]
          .filter(([path]) => path.includes("/acceptance/"))
          .map(([, text]) => JSON.parse(text));
        const matching = receipts.filter(
          (r) =>
            r.candidate === tip &&
            r.member === f.id &&
            r.baseline === record.baseline &&
            r.observed === "command passed",
        );
        expect(matching).toHaveLength(1);
        expect(record.checks).toContain(matching[0].step);
      }
    }
    expect(repo.git("show", "HEAD^:a.txt")).toBe("a delivered");
    expect(repo.git("show", "HEAD:b.txt")).toBe("b delivered");
  },
);

it("rechecks a moved target, carries local edits and retains an accepted branch if the target disappears", async () => {
  const repo = repository("release");
  const f = await member(repo, "a", ".gitignore");
  const previous = f.view.candidate;
  writeFileSync(join(repo.root, "advance"), "next");
  repo.git("add", "advance");
  repo.git("commit", "-qm", "advance");
  writeFileSync(join(repo.root, "b.txt"), "user work\n");
  await f.deliver();
  expect(f.view.acceptance?.candidate).toBe(repo.git("rev-parse", "HEAD"));
  expect(f.view.candidate).not.toBe(previous);
  expect(readFileSync(join(repo.root, "b.txt"), "utf8")).toBe("user work\n");
  const next = await member(repo, "b", ".gitignore");
  repo.git("switch", "-qc", "other");
  repo.git("branch", "-D", "release");
  await next.deliver();
  expect(next.view.integration.status).toBe("branch");
  expect(next.view.acceptance?.baseline).toBe(
    next.live.routing.acceptance?.digest,
  );
  expect(repo.git("rev-parse", next.view.taskBranch)).toBe(
    next.view.acceptance?.candidate,
  );
  expect(readFileSync(join(repo.root, "b.txt"), "utf8")).toBe("user work\n");
});
