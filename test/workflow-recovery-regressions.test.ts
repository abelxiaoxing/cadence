/** Owner control-flow regressions with controlled work; the temporary-environment
 * case also runs one short real shell. No service or provider subprocesses. */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  readableWorkflowPlan,
  type WorkflowProposal,
  type WorkflowRun,
} from "../src/service/contracts/workflow.ts";
import { HostCapacity } from "../src/service/host-capacity.ts";
import { MergeQueue } from "../src/service/merge-queue.ts";
import { RunEnvironment } from "../src/service/run-environment.ts";
import {
  AttemptFailure,
  type RecoveryPorts,
} from "../src/service/workflow-controller.ts";
import { deliveryObservation } from "../src/service/workflow-delivery.ts";
import * as workflowGit from "../src/service/workflow-git.ts";
import { WorkflowRunner } from "../src/service/workflows/runner.ts";
import { WorkflowStore } from "../src/service/workflows/store.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { WorkflowVerifier } from "../src/service/workflows/verifier.ts";
import { stagedPlan as plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<typeof import("../src/service/workflow-git.ts")>()),
  sourceIdentityAsync: async () => "source",
}));
const success = {
  outcome: "completed",
  closed: true,
  exitCode: 0,
  output: "fixture",
  text: "",
  durationMs: 1,
  truncated: false,
  signal: null,
};
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "workflow-recovery-"));
  const proposal = {
    plan: {
      ...plan(),
      delivery: "working-copy",
      tasks: [],
      setup: [],
      baselineChecks: [],
    },
  } as unknown as WorkflowProposal;
  const live = {
    proposal,
    abort: new AbortController(),
    notes: [] as string[],
    delivered: new Set<string>(),
    ...livePhases(),
    run: {
      id: randomUUID(),
      status: "running",
      phase: "implementing",
      steps: [] as { id: string; kind: string; status: string }[],
      mergedCommit: null as string | null,
      verification: { source: "source" },
    },
  } as unknown as Live;
  const records = new Map<string, unknown>();
  const o: Record<string, any> = {
    owner: { state: "idle" },
    secrets: () => [],
    coordination: {
      files: {
        read: (p: string) =>
          records.has(p)
            ? { bytes: Buffer.from(JSON.stringify(records.get(p))) }
            : null,
      },
    },
  };
  const stack = createWorkflowStack({
    cwd,
    root: join(cwd, "state"),
    active: new Map(),
    hostCapacity: new HostCapacity(),
    queue: new MergeQueue(),
    o,
  });
  const { workflows, store, runner, verifier, planner, knowledge } = stack;
  store.save = () => {};
  store.assertRunning = () => {};
  workflows.assertStartable = async () => {};
  store.write = (p: string, v: unknown) => {
    records.set(p, v);
    return {} as never;
  };
  planner.planRoute = vi.fn(async () => {});
  knowledge.learn = vi.fn(async () => {});
  verifier.verifyAndRepair = vi.fn(async () => {});
  runner.check = async (_live, _cwd, _check, title) => {
    const step = runner.step(live, title, "check");
    const ok = { ...success, outcome: "completed" as const };
    runner.finishStep(live, step, ok);
    return { result: ok, step };
  };
  verifier.runGate = (async (_live, _cwd, _proposal, _stage, action) =>
    action()) as typeof verifier.runGate;
  verifier.runAssignment = async (
    _live,
    _cwd,
    _proposal,
    _stage,
    lifecycle,
  ) => {
    await lifecycle.initial();
    await lifecycle.postCheck?.();
  };
  return { ...stack, o, live, proposal };
}
it("generated delivery documents preserve literal agreement text and pass the real Markdown gate", () => {
  const { store, live } = fixture();
  const definition = plan();
  definition.design =
    "Keep <style> and <script> out of the page. Preserve both paths.\n" +
    "owner | gateway\n" +
    "````````html\n<script>example only</script>\n````````\n";
  const changed = ["src/<literal>.ts", "a|b.md", "a`b.md"];
  const reportBody = store.privateReportMarkdown(live, definition, changed);
  writeFileSync(join(store.cwd, "report.md"), reportBody);
  const lint = spawnSync(
    process.execPath,
    [
      resolve(import.meta.dirname, "../node_modules/rumdl/bin/rumdl"),
      "check",
      "--config",
      resolve(import.meta.dirname, "../.rumdl.toml"),
      store.cwd,
    ],
    { cwd: store.cwd, encoding: "utf8" },
  );
  expect(lint.error).toBeUndefined();
  expect(lint.status, lint.stdout + lint.stderr).toBe(0);
  const literal = reportBody.match(/## Plan\n\n(`{3,})text\n([\s\S]*)\1\n$/u);
  expect(literal?.[2]).toBe(readableWorkflowPlan(definition));
  expect(reportBody).toContain(changed.join("\n"));
  expect(reportBody).toContain("stored privately in Cadence service state");
});
it("setup recovery retries only the failed command, never preceding successful effects", async () => {
  const { workflows, runner, verifier, live, proposal } = fixture();
  Object.assign(proposal.plan, {
    setup: ["create-private-root", "prepare-environment"].map((name) => ({
      name,
      command: name,
      timeoutMs: 1000,
    })),
  });
  const calls: string[] = [];
  let failure = true;
  runner.check = async (_l, _c, _definition, title) => {
    calls.push(title);
    if (title.endsWith("prepare-environment") && failure) {
      failure = false;
      return {
        result: { ...success, outcome: "failed" as const, exitCode: 1 },
        step: { id: title } as never,
      };
    }
    return {
      result: { ...success, outcome: "completed" as const },
      step: { id: title } as never,
    };
  };
  verifier.runGate = (async (_l, _c, _p, _s, action) => {
    try {
      return await action();
    } catch {
      return action();
    }
  }) as typeof verifier.runGate;
  await workflows.implement(live, proposal);
  expect(calls).toEqual([
    "setup: create-private-root",
    "setup: prepare-environment",
    "setup: prepare-environment",
  ]);
});
it("baseline recovery cites only the failed checks of the current round", async () => {
  const { workflows, runner, verifier, live, proposal } = fixture();
  Object.assign(proposal.plan, {
    baselineChecks: ["first", "second"].map((name) => ({
      name,
      command: name,
      timeoutMs: 1000,
    })),
  });
  let number = 0;
  const failures: string[][] = [];
  runner.check = async (_l, _c, _definition, title) => {
    const step = runner.step(live, title, "check");
    // Round 1 fails `first` (fail-fast marks `second` not-run);
    // Round 2 passes `first` (call 1) and fails `second` (call 2).
    const result = [0, 2].includes(number++)
      ? { ...success, outcome: "failed" as const, exitCode: 1 }
      : { ...success, outcome: "completed" as const };
    runner.finishStep(live, step, result);
    return { result, step };
  };
  verifier.runGate = (async (_l, _c, _p, stage, action) => {
    if (stage !== "baseline") return action();
    for (let round = 0; round < 2; round++) {
      try {
        await action();
      } catch (error) {
        expect(error).toBeInstanceOf(AttemptFailure);
        failures.push((error as AttemptFailure).steps);
      }
    }
    throw new Error("fixture stop");
  }) as typeof verifier.runGate;
  await expect(workflows.implement(live, proposal)).rejects.toThrow(
    "fixture stop",
  );
  // Round 1 recorded [first(failed), second(not-run)]; round 2 recorded [first(ok), second(failed)].
  expect(live.run.steps[1].status).toBe("not-run");
  expect(failures).toEqual([[live.run.steps[0].id], [live.run.steps[3].id]]);
});
it("cleanup quarantine cannot be overwritten by a completed workflow status", async () => {
  const { workflows, store, o, live } = fixture();
  const release = vi.fn();
  o.gate = { acquire: async () => ({ assertHeld() {}, release }) };
  workflows.implement = async () => {
    o.owner.state = "quarantined";
  };
  store.saveSettlement = vi.fn();
  const result = await workflows.execute(live, { action: "execute" } as never);
  expect(result.status).toBe("uncertain");
  expect(live.run.status).toBe("unknown");
  expect(release).not.toHaveBeenCalled();
});
it("a stage failure is attributed to the step it settled, not the newest step of the run", async () => {
  const { store, runner, verifier, live } = fixture();
  const cited: string[][] = [];
  // Stand in for the gate: note what recovery would be asked to diagnose.
  verifier.gate = () =>
    ({
      verify: async (_stage: string, action: () => Promise<unknown>) => {
        try {
          return await action();
        } catch (error) {
          if (error instanceof AttemptFailure) cited.push(error.steps);
          throw error;
        }
      },
    }) as never;
  const failure = { ...success, outcome: "failed" as const, exitCode: 1 };
  // Exercise the owner's own runGate.
  const runGate = WorkflowVerifier.prototype.runGate.bind(verifier);
  await expect(
    runGate(live, store.cwd, live.proposal!, "setup: tool", async () => {
      const failed = runner.step(live, "setup: tool", "check");
      runner.finishStep(live, failed, failure);
      // Another assignment records a step before this failure surfaces.
      runner.step(live, "sibling", "implementation");
      runner.success(failure, failed);
    }),
  ).rejects.toBeInstanceOf(AttemptFailure);
  expect(cited).toEqual([[live.run.steps[0].id]]);
  // A failure that settled no step is not turned into a repair.
  await expect(
    runGate(live, store.cwd, live.proposal!, "setup: tool", async () => {
      runner.success(failure);
    }),
  ).rejects.not.toBeInstanceOf(AttemptFailure);
});

it("target preflight, candidate preparation and detached-child setup have separate placements", async () => {
  const { runner, verifier, live, proposal } = fixture();
  const setup = WorkflowRunner.prototype.setup.bind(runner);
  Object.assign(proposal.plan, {
    setup: [
      {
        name: "branch",
        command: "git symbolic-ref -q HEAD",
        placement: "target",
      },
      { name: "once", command: "create run resource", placement: "candidate" },
      { name: "deps", command: "link dependencies", placement: "worktree" },
    ],
  });
  const calls: string[] = [];
  runner.check = async (_live, cwd, command) => {
    calls.push(`${cwd}:${command.name}`);
    if (command.name === "branch") expect(cwd).toBe("target");
    return {
      result: { ...success, outcome: "completed" as const },
      step: { id: command.name } as never,
    };
  };
  const runGate = verifier.runGate.bind(verifier);
  await setup(live, "target", proposal, runGate, "target");
  await setup(live, "candidate", proposal, runGate, "candidate");
  await setup(live, "candidate", proposal, runGate, "worktree");
  await setup(live, "detached-a", proposal, runGate, "worktree");
  await setup(live, "detached-b", proposal, runGate, "worktree");
  expect(calls).toEqual([
    "target:branch",
    "candidate:once",
    "candidate:deps",
    "detached-a:deps",
    "detached-b:deps",
  ]);
});
it("failed target preflight never dispatches an editor into the target or replays setup", async () => {
  const { runner, live, proposal } = fixture();
  const setup = WorkflowRunner.prototype.setup.bind(runner);
  Object.assign(proposal.plan, {
    setup: [{ name: "target", command: "false", placement: "target" }],
  });
  const runGate = vi.fn();
  const checkSpy = vi.fn(async () => ({
    result: { ...success, outcome: "failed" as const, exitCode: 1 },
    step: { id: "target" } as never,
  }));
  runner.check = checkSpy;
  await expect(
    setup(live, "target", proposal, runGate, "target"),
  ).rejects.toThrow("Operation failed");
  expect(checkSpy).toHaveBeenCalledTimes(1);
  expect(runGate).not.toHaveBeenCalled();
});

it("the owner passes original check context to both diagnosis and repair, without requiring private-record access", async () => {
  const { store, runner, verifier, live, proposal } = fixture();
  Object.assign(live.run, { revision: 0 });
  Object.assign(proposal.plan, { tasks: plan().tasks });
  const failed = runner.step(live, "setup: branch", "check");
  runner.finishStep(
    live,
    failed,
    { ...success, outcome: "failed", exitCode: 1, output: "" },
    undefined,
    undefined,
    {
      command: { name: "branch", command: "git symbolic-ref -q HEAD" },
      cwd: "/child",
      placement: "child",
      environment: { TMPDIR: null, TEMP: null, TMP: null },
    } as never,
  );
  const prompts: string[] = [];
  runner.worker = async (_l, _c, _id, prompt) => {
    prompts.push(prompt);
    const step = runner.step(live, "diagnose", "diagnosis");
    return {
      step,
      result: {
        ...success,
        outcome: "completed" as const,
        text: JSON.stringify({
          action: "continue",
          cause: "wrong placement",
          evidence: [failed.id],
          strategy: "actionable repair",
          work: [
            {
              title: "inspect",
              instructions: "Preserve output",
              writes: ["a.txt"],
            },
          ],
        }),
      },
      report: null,
    };
  };
  verifier.editAttempt = async (_l, _c, _p, _id, prompt) => {
    prompts.push(prompt);
    return { id: _id } as never;
  };
  const gate = verifier.gate(live, store.cwd, proposal);
  let attempt = 0;
  await gate.verify("setup", async () => {
    if (++attempt === 1)
      throw new AttemptFailure("Silent failure", [failed.id], "branch");
  });
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("git symbolic-ref -q HEAD");
    expect(prompt).toContain('"cwd":"/child"');
    expect(prompt).toContain('"TMPDIR":null');
  }
  expect(prompts[1]).toContain("Original failure to resolve");
});

it.each(["web", "README.md", "test/socket.test.ts"])(
  "detached recovery keeps new %s scope usable but routes integrated sibling output through a follow-up",
  async (path) => {
    const { store, runner, verifier, live, proposal } = fixture();
    const collides = path !== "test/socket.test.ts";
    const child = join(store.cwd, "tasks", "server");
    const base = "a".repeat(40),
      first = "b".repeat(40),
      latest = "c".repeat(40);
    const tasks = [
      { id: "server", writes: ["src/auth.ts"] },
      { id: "web", writes: ["web"] },
      { id: "docs", writes: ["README.md"] },
    ].map((t) => ({
      ...t,
      title: t.id,
      instructions: t.id,
      after: [],
      reads: [],
    }));
    Object.assign(proposal.plan, { tasks });
    const delivery = {
      view: {
        worktreeRoot: store.cwd,
        workspace: { head: first },
        artifacts: [{ id: "server", path: child, base }],
      },
    };
    const owned = new Map([[child, ["src/auth.ts"]]]);
    const revise = vi.fn(
      (_route: { add: { id: string }[] }, _revision: number) =>
        "Queued a combined repair",
    );
    Object.assign(live, { delivery });
    live.routing.owned = owned;
    live.routing.route = { tasks, revise: revise as never };
    Object.assign(live.run, {
      revision: 0,
      tasks: tasks.map((t) => ({
        ...t,
        state: t.id === "server" ? "running" : "completed",
      })),
    });
    const observed = vi
      .spyOn(workflowGit, "committedPaths")
      .mockImplementationOnce(async () => {
        // Another sibling integrates during the readonly comparison.
        delivery.view.workspace.head = latest;
        return [];
      })
      .mockResolvedValue(["web/observer.ts", "README.md"]);
    const failed = runner.step(live, "server", "implementation");
    runner.finishStep(live, failed, {
      ...success,
      outcome: "failed",
      exitCode: 1,
    });
    const prompts: string[] = [];
    runner.worker = async (_live, _cwd, _id, prompt) => {
      prompts.push(prompt);
      const decision = {
        action: "continue",
        cause: "A sibling file is missing from this fork",
        evidence: [failed.id],
        strategy: "Finish the missing work",
        work: [],
        scope: prompts.length === 1 ? [path] : ["test/socket.test.ts"],
        ...(prompts.length === 1
          ? {
              work: [
                {
                  title: "Duplicate sibling",
                  instructions: "Recreate it",
                  writes: [path],
                },
              ],
            }
          : {
              route: {
                add: [
                  {
                    id: "combined-repair",
                    title: "Combined repair",
                    instructions: "Inspect actual sibling output first",
                    writes: [path, "test/socket.test.ts"],
                    after: ["server", "web", "docs"],
                  },
                ],
              },
            }),
      };
      const step = runner.step(live, "diagnose", "diagnosis");
      const result = {
        ...success,
        outcome: "completed" as const,
        text: JSON.stringify(decision),
      };
      runner.finishStep(live, step, result);
      return { step, result, report: null };
    };
    const editSpy = vi.fn();
    verifier.editAttempt = editSpy as never;
    let attempt = 0;
    try {
      await verifier
        .gate(live, child, proposal)
        .verify("assignment server", async () => {
          if (++attempt === 1)
            throw new AttemptFailure("partial assignment", [failed.id]);
        });
      expect(prompts).toHaveLength(collides ? 2 : 1);
      expect(prompts[0]).toContain(
        "completed means integrated into the combined candidate",
      );
      expect(observed.mock.calls).toEqual([
        [store.cwd, base, first],
        [store.cwd, base, latest],
      ]);
      if (collides) {
        expect(prompts[1]).toContain("after this detached assignment forked");
        expect(prompts[1]).toContain(
          "add a queued route assignment after server",
        );
        expect(editSpy).not.toHaveBeenCalled();
        expect(owned.get(child)).toEqual(["src/auth.ts"]);
        expect(revise).toHaveBeenCalledTimes(1);
        expect(revise.mock.calls[0][0].add[0].id).toBe("combined-repair");
      } else {
        expect(editSpy).toHaveBeenCalledTimes(1);
        expect(owned.get(child)).toEqual(["src/auth.ts", path]);
        expect(revise).not.toHaveBeenCalled();
      }
      expect(live.run).toMatchObject({
        revision: 1,
        scope: ["test/socket.test.ts"],
      });
    } finally {
      observed.mockRestore();
    }
  },
);

it("a Git precheck refusal records its actual reason without inventing a native result", async () => {
  const { store, runner, live } = fixture();
  const runSpy = vi.fn();
  runner.run = runSpy;
  await expect(
    runner.recordGitStep(live, store.cwd, "worktree-remove", async () => {
      throw new Error("Ignored dependency link retained");
    }),
  ).rejects.toThrow("Ignored dependency link retained");
  expect(runSpy).not.toHaveBeenCalled();
  expect(live.run.steps[0]).toMatchObject({
    kind: "git",
    status: "failed",
    exitCode: null,
    text: "No Git result was recorded: Ignored dependency link retained",
  });
});

it("check context is captured before launch, contains only named environment values and is sanitized before retention", async () => {
  const { store, runner, o, live } = fixture();
  o.checkEnvironment = {
    TMPDIR: "/declared-temp",
    TEMP: "/declared-temp",
    TMP: "/declared-temp",
    API_KEY: "not-for-workers",
  };
  o.secrets = () => ["secret-fixture"];
  let settled = false;
  store.executionCwd = () => {
    expect(settled).toBe(false);
    return "/candidate/subdir";
  };
  runner.run = async () => {
    settled = true;
    return { ...success, outcome: "failed" as const, exitCode: 1, output: "" };
  };
  const writes: unknown[] = [];
  store.write = (_p: string, value: unknown) => {
    writes.push(value);
    return {} as never;
  };
  const check = WorkflowRunner.prototype.check.bind(runner);
  await check(
    live,
    "/candidate",
    { name: "inspect", command: "echo secret-fixture" },
    "inspect",
  );
  const record = writes[0] as {
    operation: {
      command: { command: string };
      cwd: string;
      environment: unknown;
    };
  };
  expect(record.operation.cwd).toBe("/candidate/subdir");
  expect(record.operation.command.command).toContain("[redacted]");
  expect(record.operation.environment).toEqual({
    TMPDIR: "/declared-temp",
    TEMP: "/declared-temp",
    TMP: "/declared-temp",
  });
  expect(JSON.stringify(record)).not.toContain("not-for-workers");
  expect(JSON.stringify(record)).not.toContain("secret-fixture");
});

it("target prerequisite failure names preparation, retains the original outcome and never creates a candidate", async () => {
  for (const outcome of ["failed", "timeout", "unknown", "canceled"] as const) {
    const { workflows, store, runner, verifier, o, live, proposal } = fixture();
    proposal.plan.setup = [
      {
        name: "temporary directory",
        command: "check-temp",
        placement: "target",
      },
    ] as never;
    const native = {
      ...success,
      outcome,
      exitCode: 1,
      output: "TMPDIR: required",
    };
    const step = {
      id: "target-check",
      kind: "check",
      text: "original command and output",
    };
    const checkSpy = vi.fn(async () => ({
      result: native,
      step: step as never,
    }));
    runner.check = checkSpy;
    const runGateSpy = vi.fn();
    verifier.runGate = runGateSpy as never;
    const create = vi.fn(),
      prepareHome = vi.fn();
    Object.assign(live, {
      delivery: {
        view: {
          worktreeRoot: "candidate",
          binding: { target: { head: "base" } },
        },
        create,
        prepareHome,
      },
    });
    // A target-placement command is the one part of an isolated delivery's
    // start that runs in the user's checkout, so it holds that checkout.
    const acquire = vi.fn(async () => ({ assertHeld() {}, release() {} }));
    o.gate = { acquire };
    proposal.plan.delivery = "local-merge";
    await expect(workflows.implement(live, proposal)).rejects.toMatchObject({
      outcome,
      step: "target-check",
      message: expect.stringContaining(
        "Implementation has not started; no task worktree was created",
      ),
    });
    expect(acquire).toHaveBeenCalledExactlyOnceWith(
      store.cwd,
      live.run.id,
      live.abort.signal,
    );
    expect(runGateSpy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(prepareHome).not.toHaveBeenCalled();
    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(native).toEqual({
      ...success,
      outcome,
      exitCode: 1,
      output: "TMPDIR: required",
    });
  }
});

it("a real check gets a compliant owner temporary environment even when the service inherited none", {
  skip: process.platform === "win32",
}, async () => {
  const { store, runner, o, live } = fixture();
  const { RunEnvironment } = await import("../src/service/run-environment.ts");
  const { dirname } = await import("node:path");
  const { existsSync } = await import("node:fs");
  const environment = new RunEnvironment(
    dirname(store.cwd),
    store.cwd,
    () => {},
    () => {},
  );
  Object.assign(live, { environment });
  store.executionCwd = () => store.cwd;
  o.checkEnvironment = { PATH: process.env.PATH };
  o.owner.lease = { assert() {} };
  const native: Promise<unknown>[] = [];
  o.owner.trackCheck = (p: Promise<unknown>) => native.push(p);
  const check = WorkflowRunner.prototype.check.bind(runner);
  const command = `set -eu\n: "\${TMPDIR:?a compliant TMPDIR is required}"\ntest "$TMPDIR" = "$TEMP"\ntest "$TMPDIR" = "$TMP"\nprintf 'owner-temporary-environment-ready'`;
  const result = await check(
    live,
    store.cwd,
    { name: "environment", command },
    "environment",
  );
  expect(result.result).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    closed: true,
    output: "owner-temporary-environment-ready",
  });
  await Promise.all(native);
  const directory = environment.forWorkspace(store.cwd).TMPDIR;
  expect(existsSync(directory)).toBe(true);
  expect(o.checkEnvironment).not.toHaveProperty("TMPDIR");
  expect(await environment.finish(true)).toEqual([]);
});

it.each(["completed", "failed", "canceled", "unknown", "storage"])(
  "run scratch follows original settlement and retains evidence for %s",
  async (outcome) => {
    const { workflows, store, o, live } = fixture();
    const { dirname } = await import("node:path");
    const { existsSync } = await import("node:fs");
    const released = vi.fn();
    o.gate = {
      acquire: async () => ({ assertHeld() {}, release: released }),
    };
    o.owner.lease = { assert() {} };
    o.owner.quarantine = () => {
      o.owner.state = "quarantined";
    };
    o.coordination.stateHome = dirname(store.cwd);
    const saveSettlement = vi.fn(() => {
      if (outcome === "storage") throw new Error("final record failed");
    });
    store.saveSettlement = saveSettlement;
    let markReady!: () => void, markClosed!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    let directory = "";
    workflows.implement = async (run) => {
      directory = run.environment!.forWorkspace(store.cwd).TMPDIR;
      markReady();
      await closed; // Original, not a cancellation observer.
      if (outcome === "unknown") o.owner.quarantine();
      if (outcome === "failed")
        throw new Error("fixture implementation failure");
    };
    const original = workflows.execute(live, { action: "execute" } as never);
    await ready;
    expect(existsSync(directory)).toBe(true);
    if (outcome === "canceled") live.abort.abort();
    await Promise.resolve();
    expect(existsSync(directory)).toBe(true);
    expect(released).not.toHaveBeenCalled();
    markClosed();
    await original;
    expect(existsSync(directory)).toBe(outcome !== "completed");
    if (outcome === "unknown" || outcome === "storage")
      expect(released).not.toHaveBeenCalled();
    else expect(released).toHaveBeenCalledTimes(1);
    expect(saveSettlement).toHaveBeenCalled();
  },
);

it("successful delivery does not release its checkout permit before temporary cleanup settles", async () => {
  const { workflows, store, o, live } = fixture();
  const { RunEnvironment } = await import("../src/service/run-environment.ts");
  const { dirname } = await import("node:path");
  const release = vi.fn();
  o.gate = { acquire: async () => ({ assertHeld() {}, release }) };
  o.owner.lease = { assert() {} };
  o.owner.quarantine = () => {
    o.owner.state = "quarantined";
  };
  o.coordination.stateHome = dirname(store.cwd);
  const saveSettlement = vi.fn();
  store.saveSettlement = saveSettlement;
  workflows.implement = async (run) => {
    run.environment!.forWorkspace(store.cwd);
  };
  let entered!: () => void, close!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    close = resolve;
  });
  const finish = RunEnvironment.prototype.finish;
  const spy = vi
    .spyOn(RunEnvironment.prototype, "finish")
    .mockImplementation(async function (
      this: InstanceType<typeof RunEnvironment>,
      remove,
    ) {
      expect(saveSettlement).toHaveBeenCalled();
      expect(remove).toBe(true);
      entered();
      await wait;
      return finish.call(this, remove);
    });
  try {
    const original = workflows.execute(live, { action: "execute" } as never);
    await ready;
    expect(release).not.toHaveBeenCalled();
    close();
    await original;
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
});

/** Real finalization and restart projection, with controlled work/recording. */
function settlementFixture() {
  const f = fixture();
  const run: WorkflowRun = {
    id: f.live.run.id,
    epoch: randomUUID(),
    goal: "Fixture delivery",
    status: "running",
    phase: "implementing",
    steps: [],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
  Object.assign(f.live, { run });
  const snapshots: WorkflowRun[] = [];
  const release = vi.fn();
  f.o.gate = { acquire: async () => ({ assertHeld() {}, release }) };
  f.o.owner.lease = { assert() {} };
  f.o.owner.quarantine = () => {
    f.o.owner.state = "quarantined";
  };
  f.o.coordination.stateHome = dirname(f.store.cwd);
  f.store.save = (live: Live) => {
    snapshots.push(structuredClone(live.run));
  };
  return { ...f, run, snapshots, release };
}

it("cleanup stays nonterminal in memory and on disk, so a crash during it is recovered as interrupted", async () => {
  const f = settlementFixture();
  f.workflows.implement = async (live) => {
    live.environment!.forWorkspace(f.store.cwd);
  };
  let entered!: () => void, close!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    close = resolve;
  });
  const finish = RunEnvironment.prototype.finish;
  const spy = vi
    .spyOn(RunEnvironment.prototype, "finish")
    .mockImplementation(async function (this: RunEnvironment, remove) {
      entered();
      await wait;
      return finish.call(this, remove);
    });
  const original = f.workflows.execute(f.live, { action: "execute" } as never);
  try {
    await ready;
    const checkpoint = f.snapshots.at(-1)!;
    expect(f.run.status).toBe("running");
    expect(checkpoint.status).toBe("running");
    expect(checkpoint.phase).not.toBe("finished");
    expect(f.release).not.toHaveBeenCalled();
    let recovered: WorkflowRun | undefined;
    const successor = Object.assign(
      Object.create(WorkflowStore.prototype) as WorkflowStore,
      {
        root: f.store.root,
        retained: () => ({ bytes: Buffer.from(JSON.stringify(checkpoint)) }),
        write: (_path: string, value: WorkflowRun) => {
          recovered = value;
        },
      },
    );
    successor.settleInterrupted(checkpoint.id);
    expect(recovered).toMatchObject({ status: "unknown", phase: "finished" });
    expect(recovered?.notice).toContain("Interrupted");
  } finally {
    close();
    await original;
    spy.mockRestore();
  }
  expect(f.run.status).toBe("completed");
});

it.each(["cancel", "stop", "quarantine"])(
  "%s during cleanup retains later roots and updates the final outcome without erasing delivery",
  async (action) => {
    const f = settlementFixture();
    const child = join(dirname(f.store.cwd), `child-${randomUUID()}`);
    mkdirSync(child);
    let paths: string[] = [];
    f.workflows.implement = async (live) => {
      paths = [
        live.environment!.forWorkspace(f.store.cwd).TMPDIR,
        live.environment!.forWorkspace(child).TMPDIR,
      ];
      f.run.mergedCommit = "a".repeat(40);
      f.live.delivered.add("delivered.txt");
    };
    const write = f.store.write.bind(f.store);
    f.store.write = (path: string, value: unknown) => {
      const result = write(path, value);
      const env = value as { directories?: { removed: boolean }[] };
      if (path.endsWith("environment.json") && env.directories?.[0].removed) {
        if (action === "quarantine") f.o.owner.quarantine();
        else {
          if (action === "stop") f.o.owner.state = "stopping";
          f.live.abort.abort({
            source: action === "stop" ? "service" : "user",
            reason: action,
            target: f.run.id,
          });
        }
      }
      return result;
    };
    await f.workflows.execute(f.live, { action: "execute" } as never);
    expect(paths).toHaveLength(2);
    expect(existsSync(paths[0])).toBe(false); // A completed removal is not rolled back.
    expect(existsSync(paths[1])).toBe(true);
    const expected = action === "quarantine" ? "unknown" : "canceled";
    expect(f.run.status).toBe(expected);
    expect(f.snapshots.at(-1)?.status).toBe(expected);
    expect(f.run.mergedCommit).toBe("a".repeat(40));
    expect(f.run.notice).toContain("delivered.txt");
    if (action !== "quarantine")
      expect(f.run.notice).toContain(
        `${action === "stop" ? "service" : "user"}: ${action}`,
      );
    else expect(f.release).not.toHaveBeenCalled();
  },
);

it("the final successful notice leads with actual reviewed deviations instead of overwriting them", async () => {
  const f = settlementFixture();
  f.workflows.implement = async () => {
    f.run.deviations = [
      {
        revision: 1,
        item: "original acceptance",
        reason: "recorded evidence",
        delivered: "reviewed alternative",
        waives: [],
      },
    ];
    f.live.delivered.add("delivered.txt");
  };
  await f.workflows.execute(f.live, { action: "execute" } as never);
  expect(f.run.status).toBe("completed");
  expect(f.run.notice).toMatch(/^Delivered with 1 recorded deviation/);
  expect(f.run.notice).toContain("original acceptance → reviewed alternative");
  expect(f.run.notice).toContain("delivered.txt");
  expect(f.snapshots.at(-1)?.notice).toBe(f.run.notice);
});

it.each(["removed", "pending", "retained"] as const)(
  "restart keeps actual worktree cleanup evidence (%s) while interrupting unfinished finalization",
  (cleanup) => {
    const f = settlementFixture();
    const head = "a".repeat(40);
    const delivery = deliveryObservation(
      {
        policy: "task-branch-v1",
        target: {
          checkoutRoot: f.store.cwd,
          repository: join(f.store.cwd, ".git"),
          repositoryIdentity: "b".repeat(64),
          branch: "refs/heads/main",
          head,
        },
      },
      f.store.cwd,
      f.run.id,
      "goal",
    );
    Object.assign(delivery, {
      preparation: "ready",
      workspace: { head, state: cleanup === "removed" ? "removed" : "ready" },
      candidate: head,
      integration: { status: "applied", before: head, after: head, reason: "" },
      postChecks: "passed",
      cleanup: {
        status: cleanup,
        reason: cleanup === "removed" ? "Confirmed worktree removal" : "",
      },
    });
    Object.assign(f.run, {
      delivery,
      mergedCommit: head,
      phase: "integrating",
    });
    const path = join(f.store.root, "runs", f.run.id, "state.json");
    f.store.write(path, f.run);
    f.store.settleInterrupted(f.run.id);
    const restored = JSON.parse(
      f.o.coordination.files.read(path).bytes.toString("utf8"),
    );
    expect(restored).toMatchObject({
      status: "unknown",
      mergedCommit: head,
      delivery: {
        integration: { status: "applied", after: head },
        cleanup: { status: cleanup === "removed" ? "removed" : "retained" },
        workspace: { state: cleanup === "removed" ? "removed" : "retained" },
      },
    });
    if (cleanup === "removed")
      expect(restored.delivery.cleanup.reason).toBe(
        "Confirmed worktree removal",
      );
  },
);

it("scoped allows restoring preserved out-of-scope files to HEAD in an isolated delivery worktree without widening scope, while still protecting user checkouts and dirty/protected paths", async () => {
  const { store, verifier, live } = fixture();
  const git = (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0)
      throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  const checkout = store.cwd;
  git(checkout, ["init", "-q"]);
  git(checkout, ["config", "user.name", "Fixture"]);
  git(checkout, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(checkout, "mine.txt"), "base\n");
  writeFileSync(join(checkout, "tracked-sibling.txt"), "base-sibling\n");
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-qm", "base"]);

  const worktree = join(mkdtempSync(join(tmpdir(), "scoped-wt-")), "child");
  git(checkout, ["worktree", "add", "--detach", "-q", worktree, "HEAD"]);
  (live as unknown as Record<string, unknown>).delivery = {
    confirmedLinks: () => [],
  };
  store.confirmedLinks = () => [];

  // 1. Isolated delivery worktree: preserved out-of-scope untracked + modified tracked files
  //    restored back to exact HEAD clear scoped() without widening allowed scope.
  writeFileSync(join(worktree, "sibling.test.ts"), "stale duplicate\n");
  writeFileSync(join(worktree, "tracked-sibling.txt"), "accidental edit\n");
  await expect(
    verifier.scoped(
      live,
      ["mine.txt"],
      async () => {
        rmSync(join(worktree, "sibling.test.ts"));
        writeFileSync(join(worktree, "tracked-sibling.txt"), "base-sibling\n");
        writeFileSync(join(worktree, "mine.txt"), "updated\n");
        return "ok";
      },
      worktree,
      () => ["step-restore"],
    ),
  ).resolves.toBe("ok");

  // 2. Isolated delivery worktree: non-HEAD out-of-scope edits are still caught,
  //    with guidance explaining restoration without widening scope.
  await expect(
    verifier.scoped(
      live,
      ["mine.txt"],
      async () => {
        writeFileSync(join(worktree, "sibling.test.ts"), "still dirty\n");
        return "ok";
      },
      worktree,
      () => ["step-dirty"],
    ),
  ).rejects.toThrow(/restore an unneeded or sibling-owned path back to HEAD/);

  // 3. Isolated delivery worktree: protected paths (!workflowBoundary) remain
  //    forbidden even when removed back to HEAD.
  writeFileSync(join(worktree, "credentials.json"), '{"secret":1}\n');
  await expect(
    verifier.scoped(
      live,
      ["mine.txt"],
      async () => {
        rmSync(join(worktree, "credentials.json"));
        return "ok";
      },
      worktree,
      () => ["step-protected"],
    ),
  ).rejects.toThrow(workflowGit.WorkflowRefusal);

  // 4. User checkout (working-copy, cwd === store.cwd): deleting a pre-existing
  //    dirty user file is NEVER exempted.
  writeFileSync(join(checkout, "user-wip.txt"), "user dirty file\n");
  await expect(
    verifier.scoped(
      live,
      ["mine.txt"],
      async () => {
        rmSync(join(checkout, "user-wip.txt"));
        return "ok";
      },
      checkout,
      () => ["step-user-checkout"],
    ),
  ).rejects.toThrow(AttemptFailure);
});

it("serial candidate assignment recovery enforces and widens owned.get(cwd), while locked knowledge recovery refuses widening", async () => {
  const { store, runner, verifier, live, proposal } = fixture();
  live.run.scope = ["src/a.ts", "src/b.ts"];
  const step = {
    id: "step-fail",
    kind: "implementation" as const,
    status: "failed" as const,
    text: "failed",
    exitCode: 1,
    truncated: false,
  };
  live.run.steps = [step];
  runner.evidence = () => "step-fail evidence";
  const owned = new Map<string, string[]>([[store.cwd, ["src/a.ts"]]]);
  live.routing.owned = owned;

  // 1. Assignment policy on cwd === candidate reads owned.get(cwd) (not whole run scope)
  //    and widens owned.get(cwd) on replan.
  const prompts: string[] = [];
  runner.worker = async (_l, _c, _id, prompt) => {
    prompts.push(prompt);
    return {
      result: {
        ...success,
        outcome: "completed" as const,
        text: JSON.stringify({
          action: "continue",
          level: "replan",
          cause: "Need helper",
          evidence: ["step-fail"],
          strategy: "Add src/c.ts",
          scope: ["src/c.ts"],
          work: [
            {
              title: "Edit",
              instructions: "Update",
              writes: ["src/a.ts", "src/c.ts"],
            },
          ],
        }),
      },
      step: { id: "diag-1" } as never,
      report: null,
    };
  };
  const ports = (
    verifier as unknown as {
      recoveryPorts: (
        l: Live,
        cwd: string,
        p: WorkflowProposal,
        kind?: "implementation" | "knowledge",
        policy?: { mode: "assignment" | "locked"; read: () => string[] },
      ) => {
        diagnose: (
          f: AttemptFailure,
          prev: undefined,
          floor: "repair" | "replan",
        ) => Promise<{ scope: string[]; level: string }>;
        record: (r: {
          stage: string;
          observation: string;
          failure: string;
          decision: unknown;
        }) => number;
      };
    }
  ).recoveryPorts(live, store.cwd, proposal, "implementation", {
    mode: "assignment",
    read: () => owned.get(store.cwd) ?? [],
  });
  const dec = await ports.diagnose(
    new AttemptFailure("failed", ["step-fail"]),
    undefined,
    "repair",
  );
  expect(prompts[0]).toContain("Current write scope: src/a.ts");
  expect(prompts[0]).not.toContain("Current write scope: src/a.ts, src/b.ts");
  ports.record({
    stage: "a",
    observation: "obs",
    failure: "failed",
    decision: dec,
  });
  expect(owned.get(store.cwd)).toEqual(["src/a.ts", "src/c.ts"]);
  expect(live.run.scope).toContain("src/c.ts");

  // 2. Locked scope policy (Stage 6 knowledge curation) refuses src/ widening.
  runner.worker = async () => ({
    result: {
      ...success,
      outcome: "completed" as const,
      text: JSON.stringify({
        action: "continue",
        level: "replan",
        cause: "Try editing source",
        evidence: ["step-fail"],
        strategy: "Widen to src/c.ts",
        scope: ["src/c.ts"],
        work: [
          { title: "Edit", instructions: "Edit src", writes: ["src/c.ts"] },
        ],
      }),
    },
    step: { id: "diag-2" } as never,
    report: null,
  });
  const lockedPorts = (
    verifier as unknown as {
      recoveryPorts: (
        l: Live,
        cwd: string,
        p: WorkflowProposal,
        kind?: "implementation" | "knowledge",
        policy?: { mode: "assignment" | "locked"; read: () => string[] },
      ) => {
        diagnose: (
          f: AttemptFailure,
          prev: undefined,
          floor: "repair" | "replan",
        ) => Promise<unknown>;
      };
    }
  ).recoveryPorts(live, store.cwd, proposal, "knowledge", {
    mode: "locked",
    read: () => [".cadence/project.md", ".cadence/knowledge"],
  });
  await expect(
    lockedPorts.diagnose(
      new AttemptFailure("failed", ["step-fail"]),
      undefined,
      "repair",
    ),
  ).rejects.toThrow(/Stage 6 knowledge curation cannot widen write scope/);
});

it("parallel child recovery refuses TOCTOU sibling claim or candidate drift between diagnose and record", async () => {
  const { store, runner, verifier, live, proposal } = fixture();
  const childA = join(store.cwd, "child-a");
  const childB = join(store.cwd, "child-b");
  const candidate = join(store.cwd, "candidate");
  const step = {
    id: "step-race",
    kind: "implementation" as const,
    status: "failed" as const,
    text: "failed",
    exitCode: 1,
    truncated: false,
  };
  live.run.steps = [step];
  runner.evidence = () => "step-race evidence";
  const owned = new Map<string, string[]>([
    [childA, ["src/a.ts"]],
    [childB, ["src/b.ts"]],
  ]);
  live.routing.owned = owned;
  const view = {
    worktreeRoot: candidate,
    workspace: { head: "1".repeat(40), state: "ready" },
    artifacts: [{ id: "a", path: childA, base: "1".repeat(40) }],
  };
  (live as unknown as Record<string, unknown>).delivery = {
    view,
    confirmedLinks: () => [],
  };
  runner.worker = async () => ({
    result: {
      ...success,
      outcome: "completed" as const,
      text: JSON.stringify({
        action: "continue",
        level: "replan",
        cause: "Claim shared",
        evidence: ["step-race"],
        strategy: "Add src/shared.ts",
        scope: ["src/shared.ts"],
        work: [
          {
            title: "Edit",
            instructions: "Edit shared",
            writes: ["src/shared.ts"],
          },
        ],
      }),
    },
    step: { id: "diag-race" } as never,
    report: null,
  });
  const ports = (
    verifier as unknown as {
      recoveryPorts: (
        l: Live,
        cwd: string,
        p: WorkflowProposal,
        kind?: "implementation" | "knowledge",
        policy?: { mode: "assignment" | "locked"; read: () => string[] },
      ) => {
        diagnose: (
          f: AttemptFailure,
          prev: undefined,
          floor: "repair" | "replan",
        ) => Promise<unknown>;
        record: (r: {
          stage: string;
          observation: string;
          failure: string;
          decision: unknown;
        }) => number;
      };
    }
  ).recoveryPorts(live, childA, proposal, "implementation", {
    mode: "assignment",
    read: () => owned.get(childA) ?? [],
  });
  const dec = await ports.diagnose(
    new AttemptFailure("failed", ["step-race"]),
    undefined,
    "repair",
  );
  // Sibling claims src/shared.ts before record() mutates owned -> refused!
  owned.get(childB)?.push("src/shared.ts");
  expect(() =>
    ports.record({
      stage: "a",
      observation: "obs",
      failure: "failed",
      decision: dec,
    }),
  ).toThrow(/claimed these paths before recording/);

  // Reset sibling claim; candidate HEAD advances before record() -> refused!
  owned.set(childB, ["src/b.ts"]);
  view.workspace.head = "2".repeat(40);
  expect(() =>
    ports.record({
      stage: "a",
      observation: "obs",
      failure: "failed",
      decision: dec,
    }),
  ).toThrow(/integrated into the combined candidate before recording/);

  // Scope cap: diagnose refuses adding paths that would push live.run.scope past 1024 entries.
  live.run.scope = Array.from({ length: 1024 }, (_, i) => `p/f${i}.ts`);
  await expect(
    ports.diagnose(
      new AttemptFailure("failed", ["step-race"]),
      undefined,
      "repair",
    ),
  ).rejects.toThrow(/1024-entry limit/);
});

it("outsideScopeGuidance distinguishes integration worktree adoption from detached sibling protection", async () => {
  const { outsideScopeGuidance } = await import(
    "../src/service/workflows/types.ts"
  );
  expect(outsideScopeGuidance(false)).toContain(
    "drop or update that queued assignment via route instead of discarding verified work",
  );
  expect(outsideScopeGuidance(true)).toContain(
    "owned by no running or completed sibling",
  );
});

it("recoveryPorts.record validates scope-limit overflow before writing revision files or mutating live.run.revision", async () => {
  const { store, runner, verifier, live, proposal } = fixture();
  const written: string[] = [];
  const origWrite = store.write.bind(store);
  store.write = ((path: string, data: unknown, prev?: unknown) => {
    written.push(path);
    return origWrite(path, data, prev as never);
  }) as typeof store.write;
  live.run.revision = 0;
  live.run.scope = Array.from({ length: 1023 }, (_, i) => `p/f${i}.ts`);
  runner.step(live, "check-1", "check");
  const stepId = live.run.steps[0].id;
  runner.evidence = () => "check failed";
  runner.worker = async () => ({
    result: {
      ...success,
      outcome: "completed" as const,
      text: JSON.stringify({
        action: "continue",
        level: "replan",
        cause: "Add one path",
        evidence: [stepId],
        strategy: "Add src/new.ts",
        scope: ["src/new.ts"],
        work: [
          {
            title: "Edit new",
            instructions: "Update src/new.ts",
            writes: ["src/new.ts"],
          },
        ],
      }),
    },
    step: { id: "diag-1" } as never,
    report: null,
  });
  const ports = (
    verifier as unknown as {
      recoveryPorts: (
        l: Live,
        cwd: string,
        p: WorkflowProposal,
      ) => RecoveryPorts;
    }
  ).recoveryPorts(live, store.cwd, proposal);
  const dec = await ports.diagnose(
    new AttemptFailure("failed", [stepId]),
    undefined,
    "repair",
  );
  // Concurrent growth fills live.run.scope to 1024 between diagnose() and record().
  live.run.scope = [...live.run.scope, "p/concurrent.ts"];
  const beforeScope = [...live.run.scope];
  written.length = 0;
  expect(() =>
    ports.record({
      revision: 1,
      stage: "verification",
      observation: "obs",
      failure: "failed",
      decision: dec,
    }),
  ).toThrow(/1024-entry limit/);
  expect(written.filter((p) => p.includes("revisions/"))).toEqual([]);
  expect(live.run.revision).toBe(0);
  expect(live.run.scope).toEqual(beforeScope);
});
