import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

function fixture(tests = ["test_api.py"]) {
  const cwd = mkdtempSync(join(tmpdir(), "two-beat-"));
  const proposal = {
    digest: "a".repeat(64),
    plan: {
      ...plan(),
      parallel: true,
      delivery: "working-copy",
      acceptanceKind: "behavior",
      testFile: ["python3", "{file}"],
      checks: [{ name: "gate", command: "test -s manual.md", tier: "heavy" }],
    },
  } as WorkflowProposal;
  const live = {
    execution: { cwd, checkoutRoot: cwd },
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      status: "running",
      steps: [],
      revision: 0,
    },
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [],
    proposal,
    ...livePhases(),
  } as unknown as Live;
  const { workflows, store, runner, planner } = createWorkflowStack({
    cwd,
    root: cwd,
    o: { owner: { state: "idle" }, secrets: () => [] },
  });
  store.save = () => {};
  store.write = () => ({}) as never;
  store.persist = () => {};
  store.assertRunning = () => live.abort.signal.throwIfAborted();
  store.writePrivateReport = vi.fn();
  planner.planRoute = vi.fn();
  runner.evidence = () => "";
  const commands: string[] = [];
  runner.run = async (_l, tree, operation) => {
    if (!("check" in operation)) throw Error("unexpected git mutation");
    const [exe, ...args] = operation.argv ?? [
      "sh",
      "-c",
      operation.check.command,
    ];
    commands.push(exe);
    const done = spawnSync(exe, args, {
      cwd: tree,
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    return {
      outcome: done.status === 0 ? "completed" : "failed",
      closed: true,
      exitCode: done.status,
      signal: done.signal,
      text: "",
      output: done.stderr || "",
      durationMs: 1,
      truncated: false,
    };
  };
  const put = (file: string, text: string) =>
    writeFileSync(join(cwd, file), text);
  const launch = (
    answer: (
      send: (status: "baseline" | "completed") => Promise<unknown>,
    ) => Promise<void>,
  ) => {
    runner.worker = async (
      _live,
      _cwd,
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
      expect(kind).toBe("implementation");
      expect(readonly).toBe(false);
      expect(initial?.writes).toBeUndefined();
      const step = runner.step(live, id, kind, randomUUID());
      const report = { status: "completed" as const, summary: "done" };
      await answer((status) =>
        check!(
          JSON.stringify(
            status === "completed"
              ? report
              : { status, summary: "regression", tests },
          ),
          [],
        ),
      );
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        text: "",
        output: "",
        durationMs: 0,
        truncated: false,
      };
      runner.finishStep(live, step, result, undefined, report);
      return { step, result, report };
    };
    return workflows.implement(live, proposal);
  };
  return { cwd, live, launch, commands, planner, put, proposal, runner, store };
}
it.skipIf(process.platform === "win32")(
  "one batch process covers two obligations and persists the expected red on its first result",
  async () => {
    const files = ["test_first.py", "test_second.py"];
    const f = fixture(files);
    const home = mkdtempSync(join(tmpdir(), "batch-home-"));
    f.live.environment = {
      forWorkspace: () => ({ TMPDIR: home, TMP: home, TEMP: home }),
    } as unknown as Live["environment"];
    f.put(
      "adapter.mjs",
      `import fs from 'node:fs';import {basename} from 'node:path';
    const [path,...files]=process.argv.slice(2);const ok=fs.existsSync('manual.md');
    fs.writeFileSync(path,JSON.stringify({schema:'cadence-test-witness/1',nonce:basename(path,'.json'),files:files.map(file=>({file,status:ok?'passed':'failed',executed:1,passed:+ok,failed:+!ok,durationMs:0}))}),{flag:'wx',mode:0o600});process.exitCode=ok?0:1;`,
    );
    f.proposal.plan.testFiles = ["node", "adapter.mjs", "{report}", "{files}"];
    const first: boolean[] = [];
    f.store.save = () => {
      const step = f.live.run.steps.find((s) => s.status === "failed");
      if (step) first.push(!!step.expectedRed);
    };
    await f.launch(async (send) => {
      for (const file of files) f.put(file, "assert 1");
      await send("baseline");
      f.put("manual.md", "fixed");
      await send("completed");
    });
    expect(first[0]).toBe(true);
    expect(f.commands).toEqual(["node", "node", "sh"]);
    expect(f.live.run.verification?.testFileCount).toBe(2);
    const test = f.live.run.steps.find((s) => s.id.startsWith("Test: "))!;
    expect(
      f.live.verification.stepProcess?.get(test)?.obligations,
    ).toHaveLength(2);
  },
);

it.skipIf(process.platform === "win32")(
  "one working-copy Engineer witnesses a Python regression, fixes a repository gate and finalizes without rechecking",
  async () => {
    const f = fixture();
    f.put("value", "1");
    await f.launch(async (send) => {
      f.put("test_api.py", `assert open('value').read() == '2'`);
      const frozen = await send("baseline");
      if (!frozen) return;
      expect(frozen).toMatchObject({
        protected: expect.arrayContaining(["test_api.py"]),
      });
      f.put("value", "2");
      expect(await send("completed")).toMatchObject({
        prompt: expect.stringContaining("Repository checks failed"),
      });
      f.put("manual.md", "updated");
      expect(await send("completed")).toBeNull();
    });
    expect(f.commands).toEqual(["python3", "python3", "sh", "python3", "sh"]);
    expect(f.planner.planRoute).not.toHaveBeenCalled();
    expect(
      f.live.run.steps.filter((s) => s.kind === "implementation"),
    ).toHaveLength(1);
    expect(f.live.run.steps.filter((s) => s.expectedRed)).toHaveLength(1);
    expect(
      f.live.run.steps
        .filter((s) => s.kind === "checkpoint")
        .every((s) => s.status !== "running"),
    ).toBe(true);
    expect(f.live.run.verification?.testFileCount).toBe(1);
  },
);
it.skipIf(process.platform === "win32")(
  "uses the approved fast gate as the witness when no file template exists",
  async () => {
    const f = fixture();
    delete f.proposal.plan.testFile;
    f.proposal.plan.checks = [{ name: "fast", command: "python3 test_api.py" }];
    await f.launch(async (send) => {
      f.put(
        "test_api.py",
        `from pathlib import Path\nassert Path('manual.md').is_file()`,
      );
      expect(await send("baseline")).toMatchObject({
        prompt: expect.stringContaining("Baseline frozen"),
        protected: expect.arrayContaining(["test_api.py"]),
      });
      f.put("manual.md", "ok");
      expect(await send("completed")).toBeNull();
    });
    expect(f.live.run.steps.filter((s) => s.expectedRed)).toHaveLength(1);
    expect(f.commands).toEqual(["sh", "sh"]);
  },
);
it.skipIf(process.platform === "win32")(
  "only explicit preconditions run before a mixed preserve/behavior assignment",
  async () => {
    const f = fixture();
    f.proposal.plan.outcomes = (["behavior", "preserve"] as const).map(
      (kind) => ({ kind, result: kind, conditions: [] }),
    );
    f.proposal.plan.baselineChecks = [
      { name: "existing", command: "test -s value" },
    ];
    f.put("value", "keep");
    await f.launch(async (send) => {
      expect(f.commands).toEqual(["sh"]);
      f.put(
        "test_api.py",
        `from pathlib import Path\nassert Path('manual.md').is_file()`,
      );
      expect(await send("baseline")).toMatchObject({
        prompt: expect.stringContaining("Baseline frozen"),
      });
      f.put("manual.md", "created");
      expect(await send("completed")).toBeNull();
    });
    expect(f.commands).toEqual(["sh", "python3", "python3", "sh"]);
  },
);

it.each(
  [126, 127, 9009].flatMap((code) =>
    [true, false].map((atBaseline) => ({ code, atBaseline })),
  ),
)(
  "an unavailable test command ($code, baseline: $atBaseline) stops without repair or false red",
  async ({ code, atBaseline }) => {
    const f = fixture();
    let checks = 0;
    f.runner.run = async () => {
      const red = ++checks === 1 && !atBaseline;
      return {
        outcome: "failed",
        closed: true,
        exitCode: red ? 1 : code,
        signal: null,
        text: "",
        output: red
          ? "AssertionError: No test files found"
          : "no match in test.config token=private-value",
        durationMs: 1,
        truncated: false,
      };
    };
    const run = f.launch(async (send) => {
      f.put("test_api.py", "assert value == 2");
      const next = await send("baseline");
      if (atBaseline) expect(next).toBeNull();
      else {
        expect(next).toMatchObject({
          prompt: expect.stringContaining("Baseline frozen"),
        });
        f.put("value", "2");
        expect(await send("completed")).toBeNull();
      }
    });
    await expect(run).rejects.toThrow(
      `Test command unavailable: test_api.py (exit ${code})`,
    );
    await expect(run).rejects.toThrow(
      "no match in test.config token=[redacted]",
    );
    expect(checks).toBe(atBaseline ? 1 : 2);
    expect(f.live.run.steps.filter((s) => s.expectedRed)).toHaveLength(
      atBaseline ? 0 : 1,
    );
    expect(
      f.live.run.steps.filter((s) => s.kind === "implementation"),
    ).toHaveLength(1);
    expect(f.live.run.verification).toBeUndefined();
  },
);

it("refuses an unchanged retry without rerunning the failed check or launching unlimited workers", async () => {
  const f = fixture();
  f.proposal.plan.acceptanceKind = "command";
  let launches = 0;
  await expect(
    f.launch(async (send) => {
      launches++;
      f.put("manual.md", "");
      const reply = await send("completed");
      if (reply) expect(await send("completed")).toBeNull();
    }),
  ).rejects.toThrow("No source change");
  expect(f.commands).toHaveLength(1);
  expect(launches).toBe(2);
  expect(f.live.run.verification).toBeUndefined();
});
it("a post-check mutation prevents Finalize, without dispatching another Engineer", async () => {
  const f = fixture();
  f.proposal.plan.acceptanceKind = "command";
  let launches = 0;
  await expect(
    f.launch(async (send) => {
      launches++;
      f.put("manual.md", "ok");
      expect(await send("completed")).toBeNull();
      f.put("manual.md", "changed");
    }),
  ).rejects.toThrow("stale");
  expect(f.live.run.verification).toBeUndefined();
  expect(launches).toBe(1);
});
it("starts one fresh context only for an explicitly settled crash, never replays uncertain work", async () => {
  for (const cleanCrash of [true, false]) {
    const f = fixture();
    f.proposal.plan.acceptanceKind = "command";
    let count = 0;
    f.runner.worker = async (_l, _c, id) => {
      count++;
      const step = f.runner.step(f.live, id, "implementation");
      step.status = cleanCrash ? "failed" : "unknown";
      return {
        result: {
          outcome: cleanCrash ? "failed" : "unknown",
          closed: cleanCrash,
          exitCode: 1,
          text: "",
          output: "",
          durationMs: 1,
          signal: null,
          truncated: false,
        },
        step,
        report: null,
        cleanCrash,
      };
    };
    await expect(
      f.planner.assignments(f.live, f.cwd, f.proposal),
    ).rejects.toThrow();
    expect(count).toBe(cleanCrash ? 2 : 1);
  }
});
