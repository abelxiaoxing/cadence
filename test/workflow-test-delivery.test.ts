// @module-tag slow
/** Real Git, node:test, owner scheduling/checkpoints, queue and WIP carryover.
 * Only model replies are supplied by this fixture. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RunEnvironment } from "../src/service/run-environment.ts";
import { WorkflowVerifier } from "../src/service/workflows/verifier.ts";
import { repository } from "./helpers/delivery-engine.ts";

function scenario(parallel: boolean) {
  const repo = repository("release");
  writeFileSync(
    join(repo.root, "sum.mjs"),
    "export const combine=(a,b)=>a-b;\n",
  );
  writeFileSync(join(repo.root, "manual.md"), "Old\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "baselines");

  const f = repo.delivery("Combine values", {
    scope: ["a.txt", "b.txt", "sum.mjs", "manual.md", "delivery.test.mjs"],
    checks: [
      ...(parallel
        ? [
            {
              name: "fast suite",
              command: "node --test",
              tier: "fast" as const,
            },
          ]
        : []),
      {
        name: "repository gate",
        command: "node --check sum.mjs",
        tier: "heavy",
      },
    ],
  });
  const { engine, live, proposal } = f;
  proposal.plan.acceptanceKind = "behavior";
  proposal.plan.documents = ["manual.md"];
  live.environment = new RunEnvironment(
    repo.state,
    repo.root,
    () => {},
    () => {},
  );
  const events: string[] = [];

  const cases = [
    ["a", "first value"],
    ["b", "second value"],
    [null, "integrated sum"],
  ] as const;
  engine.runner.worker = async (
    _l,
    _cwd,
    id,
    _prompt,
    readonly,
    _model,
    _roots,
    kind,
    _label,
    validate,
  ) => {
    events.push(id);

    if (kind === "diagnosis") {
      if (parallel) throw new Error("combined wiring needs repair");
      const failure = live.run.steps.findLast((s) => s.status === "failed")!;
      const text = JSON.stringify({
        action: "continue",
        level: "repair",
        cause: "inputs pass separately, combined operation subtracts",
        strategy: "use addition",
        evidence: [failure.id],
        work: [
          {
            title: "repair integration",
            instructions: "correct combine",
            writes: ["sum.mjs"],
          },
        ],
      });
      return {
        result: {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 0,
          text,
          output: "",
          truncated: false,
        },
        step: failure,
        report: null,
      };
    }
    expect(kind).toBe("planning");
    expect(readonly).toBe(true);
    const text = JSON.stringify({
      tasks: (parallel ? ["a", "b"] : ["a"]).map((id) => ({
        id,
        title: id,
        instructions: "Write " + id,
        writes: parallel ? [id + ".txt"] : ["a.txt", "b.txt", "sum.mjs"],
        after: [],
      })),
      required: cases
        .filter(([task]) => parallel || task !== "b")
        .map(([task, name]) => ({
          task,
          runner: "node",
          file: "delivery.test.mjs",
          name,
          expectation: name,
          inputs: [],
          red: name,
        })),
    });
    const duplicateGate = JSON.parse(text);
    duplicateGate.required.push({
      task: null,
      check: "repository gate",
      inputs: [],
      expectation: "All tests",
    });
    expect(await validate!(JSON.stringify(duplicateGate), [])).toContain(
      "owner runs the authorized repository gates",
    );
    if (parallel) {
      const docTask = JSON.parse(text);
      docTask.tasks.push({
        id: "document-threshold",
        title: "Document the behavior",
        instructions: "Update the manual.",
        writes: ["README.md"],
        after: [],
      });
      docTask.required.push({
        task: "document-threshold",
        check: "fast suite",
        inputs: [],
        expectation: "The manual documents the behavior",
      });
      expect(await validate!(JSON.stringify(docTask), [])).toContain(
        "runs the suite containing required red cases",
      );
    }
    expect(await validate!(text, [])).toBeNull();
    const step = engine.runner.step(live, id, "planning");
    return {
      result: {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text,
        output: "",
        truncated: false,
      },
      step,
      report: null,
    };
  };
  engine.verifier.editAttempt = WorkflowVerifier.prototype.editAttempt.bind(
    engine.verifier,
  );
  engine.runner.implementation = async (
    _l,
    cwd,
    id,
    _prompt,
    _model,
    kind = "implementation",
    _label,
    _onStep,
    writeFiles,
  ) => {
    events.push(id);

    if (id === "acceptance-tests") {
      expect(writeFiles).toEqual(["delivery.test.mjs"]);
      writeFileSync(
        join(cwd, "delivery.test.mjs"),
        `import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {combine} from './sum.mjs';
const value=k=>Number(readFileSync(k+'.txt','utf8'));
test('first value',()=>assert.equal(value('a'),3,'first value'));
test('second value',()=>assert.equal(value('b'),2,'second value'));
test('integrated sum',()=>assert.equal(combine(value('a'),value('b')),5,'integrated sum'));`,
      );
    } else if (id === "a" || id === "b") {
      if (parallel) expect(cwd).not.toBe(f.cwd);
      expect(repo.gitAt(cwd, "show", "HEAD:delivery.test.mjs")).toContain(
        "integrated sum",
      );
      expect(
        [...f.records.keys()].some((p) =>
          p.endsWith("/acceptance-baseline.json"),
        ),
      ).toBe(true);
      writeFileSync(join(cwd, id + ".txt"), id === "a" ? "3" : "2");
      if (!parallel) {
        writeFileSync(join(cwd, "b.txt"), "2");
        writeFileSync(
          join(cwd, "sum.mjs"),
          "export const combine=(a,b)=>a+b;\n",
        );
      }
    } else if (id === "quality-cleanup")
      writeFileSync(
        join(cwd, "sum.mjs"),
        "export const combine = (left, right) => left + right;\n",
      );
    else if (kind === "knowledge")
      writeFileSync(join(cwd, "manual.md"), "Values are added.\n");
    else if (id.startsWith("repair"))
      writeFileSync(join(cwd, "sum.mjs"), "export const combine=(a,b)=>a+b;\n");
    else throw Error("Unexpected worker " + id);
    const step = engine.runner.step(live, id, kind);
    engine.runner.finishStep(live, step, {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      signal: null,
      durationMs: 0,
      text: "",
      output: "",
      truncated: false,
    });
    return step;
  };
  // Retain the existing recovery port, directing integrated repair at its scoped worker.
  f.hooks.repair = ({ cwd }) => {
    writeFileSync(join(cwd, "sum.mjs"), "export const combine=(a,b)=>a+b;\n");
  };
  return { repo, f, events, execute: () => engine.implement(live, proposal) };
}

it("checks parallel assignments on their fixed baseline and detects broken integrated wiring", async () => {
  const { f, events, execute, repo } = scenario(true);
  await expect(execute()).rejects.toThrow("combined wiring needs repair");
  expect(events).toEqual(expect.arrayContaining(["a", "b", "diagnose"]));
  expect(
    f.live.run.steps.filter(
      (s) =>
        s.kind === "check" &&
        s.text.includes("integrated sum") &&
        s.status === "failed",
    ),
  ).toHaveLength(2);
  expect(f.view.acceptance).toBeNull();
  expect(repo.git("rev-parse", "HEAD")).toBe(f.base);
});

it("lands only the verified cleanup and documentation on the actual release branch", async () => {
  const { repo, f, events, execute } = scenario(false);
  const { live } = f;
  await execute();
  expect(events.filter((id) => id === "quality-cleanup")).toHaveLength(1);
  expect(live.run.steps.some((s) => s.kind === "review")).toBe(false);
  expect(f.view.acceptance).toMatchObject({
    baseline: live.routing.acceptance?.digest,
    caseCount: 2,
    candidate: repo.git("rev-parse", "HEAD"),
  });
  expect(f.view.acceptance).not.toHaveProperty("review");
  expect(live.run.quality).toEqual({ changed: 1, reverted: false });
  expect(readFileSync(join(repo.root, "manual.md"), "utf8")).toBe(
    "Values are added.\n",
  );
  expect(f.commands.every((c) => c.cwd !== repo.root)).toBe(true);
  expect(repo.git("branch", "--show-current")).toBe("release");
});

it.each([
  { workingCopy: false, regression: true },
  { workingCopy: true, regression: true },
  { workingCopy: false, regression: false },
])(
  "keeps required documentation and restores only a regressing quality edit (direct $workingCopy, regression $regression)",
  async ({ workingCopy, regression }) => {
    const repo = repository("release");
    writeFileSync(join(repo.root, "manual.md"), "old\n");
    repo.git("add", "manual.md");
    repo.git("commit", "-qm", "manual");
    const f = repo.delivery("prepare output", {
      scope: ["a.txt", "manual.md"],
      checks: [
        { name: "output", command: "grep -q delivered a.txt" },
        {
          name: "repository gate",
          command: "! grep -q bad-cleanup a.txt",
          tier: "heavy",
        },
      ],
    });
    const { live, engine, proposal } = f;
    if (workingCopy) {
      live.delivery = undefined;
      delete live.run.delivery;
      proposal.plan.delivery = "working-copy";
      writeFileSync(join(repo.root, "a.txt"), "uncommitted prefix\n");
    }
    Object.assign(proposal.plan, {
      acceptanceKind: "command",
      documents: ["manual.md"],
    });
    live.environment = new RunEnvironment(
      repo.state,
      repo.root,
      () => {},
      () => {},
    );
    engine.runner.worker = async (
      _live,
      _cwd,
      id,
      _prompt,
      readonly,
      _model,
      _roots,
      kind,
      _label,
      validate,
    ) => {
      expect(kind).toBe("planning");
      expect(readonly).toBe(true);
      const text = JSON.stringify({
        tasks: [
          {
            id: "output",
            title: "Output",
            instructions: "Append delivery result",
            writes: ["a.txt"],
          },
        ],
        required: [null, "output"].map((task) => ({
          task,
          expectation: "output contains delivered",
          check: "output",
          inputs: [],
        })),
      });
      expect(await validate!(text, [])).toBeNull();
      const step = engine.runner.step(live, id, "planning");
      return {
        result: {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 0,
          text,
          output: "",
          truncated: false,
        },
        step,
        report: null,
      };
    };
    engine.verifier.editAttempt = WorkflowVerifier.prototype.editAttempt.bind(
      engine.verifier,
    );
    const workers: string[] = [];
    engine.runner.implementation = async (
      _live,
      cwd,
      id,
      _prompt,
      _model,
      kind = "implementation",
    ) => {
      workers.push(id);
      const path = join(cwd, "a.txt");
      if (kind === "knowledge")
        writeFileSync(join(cwd, "manual.md"), "required final manual\n");
      else if (kind === "quality") {
        if (regression)
          writeFileSync(path, readFileSync(path, "utf8") + "bad-cleanup\n");
      } else if (id === "output")
        writeFileSync(path, readFileSync(path, "utf8") + "delivered\n");
      else throw Error("Unexpected repair: " + id);
      const step = engine.runner.step(live, id, kind);
      engine.runner.finishStep(live, step, {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text: "",
        output: "",
        truncated: false,
      });
      return step;
    };
    await engine.implement(live, proposal);
    expect(workers).toEqual(["output", "quality-cleanup", "project-knowledge"]);
    expect(live.run.quality).toEqual({
      changed: regression ? 1 : 0,
      reverted: regression,
    });
    expect(readFileSync(join(repo.root, "manual.md"), "utf8")).toBe(
      "required final manual\n",
    );
    const contents = readFileSync(join(repo.root, "a.txt"), "utf8");
    expect(contents).toContain("delivered");
    expect(contents).not.toContain("bad-cleanup");
    if (workingCopy) {
      expect(contents).toContain("uncommitted prefix");
      expect(repo.git("rev-parse", "HEAD")).toBe(f.base);
    } else
      expect(f.view.acceptance?.candidate).toBe(repo.git("rev-parse", "HEAD"));
  },
);
