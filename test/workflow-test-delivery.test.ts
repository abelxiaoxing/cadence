// @module-tag slow
/** Real worktrees, commands, commits, checks, queue and landing. Only model turns are supplied. */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repository } from "./helpers/delivery-engine.ts";

it.each([false, true])(
  "witnesses changed tests and lands the verified joint tip (DAG %s)",
  async (parallel) => {
    const repo = repository("release");
    const tasks = (parallel ? ["a", "b"] : ["a"]).map((id) => ({
      id,
      title: id,
      instructions: "write output",
      writes: [id + ".txt", id + ".test.mjs"],
    }));
    for (const t of tasks)
      writeFileSync(
        join(repo.root, t.id + ".test.mjs"),
        "// old test.skip marker retained\n",
      );
    repo.git("add", ".");
    repo.git("commit", "-qm", "existing tests");
    const f = repo.delivery("Outputs", {
      checks: [
        {
          name: "gate",
          command: parallel
            ? tasks.map((t) => `grep done ${t.id}.txt`).join(" && ")
            : "grep done a.txt && (test -f a.test.mjs.uid || echo uid://generated > a.test.mjs.uid)",
          tier: "heavy",
        },
      ],
    });
    Object.assign(f.proposal.plan, {
      acceptanceKind: "behavior",
      parallel,
      testFile: ["node", "{file}"],
    });
    const { runner } = f.engine;
    const launches: string[] = [];
    runner.worker = async (
      live,
      cwd,
      id,
      _prompt,
      readonly,
      _model,
      _roots,
      kind,
      _label,
      check,
      initial,
    ) => {
      const step = runner.step(live, id, kind, randomUUID());
      launches.push(id);
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        output: "",
        text: "",
        durationMs: 0,
        truncated: false,
        signal: null,
      };
      if (readonly) {
        result.text = JSON.stringify({ tasks });
        expect(await check!(result.text, [])).toBeNull();
        runner.finishStep(live, step, result);
        return { step, result, report: null };
      }
      const name = parallel ? id : "a";
      const test = name + ".test.mjs";
      const file = name + ".txt";
      expect(initial?.writes).toEqual(parallel ? [file, test] : undefined);
      const head = repo.gitAt(cwd, "rev-parse", "HEAD");
      writeFileSync(
        join(cwd, test),
        `import {readFileSync} from 'node:fs';import assert from 'node:assert';assert.equal(readFileSync('${file}','utf8'),'done')`,
        { flag: "a" },
      );
      writeFileSync(join(cwd, file), "done");
      expect(repo.gitAt(cwd, "rev-parse", "HEAD")).toBe(head);
      const report = {
        status: "completed" as const,
        summary: "wrote " + file,
        tests: [test],
      };
      if (!parallel) {
        const feedback = await check!(JSON.stringify(report), []);
        expect(feedback).toMatchObject({
          prompt: expect.stringContaining("a.test.mjs.uid"),
        });
        expect(repo.git("rev-parse", "HEAD")).toBe(head);
      }
      expect(await check!(JSON.stringify(report), [])).toBeNull();
      runner.finishStep(live, step, result, undefined, report);
      return { step, result, report };
    };
    await f.engine.implement(f.live, f.proposal);
    expect(launches.sort()).toEqual(
      parallel ? ["a", "b", "route-plan"] : ["engineer"],
    );
    for (const { id } of tasks) {
      const checks = f.live.run.steps.filter((s) =>
        s.id.startsWith(`Test: ${id}.test.mjs`),
      );
      // Child and joint tip, or original and corrected candidate.
      expect(checks).toHaveLength(2);
      expect(checks.every((s) => s.exitCode === 0)).toBe(true);
      expect(f.view.acceptance?.checks).toContain(checks.at(-1)!.id);
    }
    expect(f.view.acceptance?.candidate).toBe(repo.git("rev-parse", "HEAD"));
    expect(f.view.acceptance?.testFileCount).toBe(tasks.length);
    for (const t of tasks)
      expect(readFileSync(join(repo.root, t.id + ".txt"), "utf8")).toBe("done");
    if (!parallel)
      expect(repo.git("show", "HEAD:a.test.mjs.uid")).toBe("uid://generated");
    expect(f.commands.every((c) => c.cwd !== repo.root)).toBe(true);
  },
);
