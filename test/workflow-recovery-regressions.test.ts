/** Owner control-flow regressions with controlled work; the temporary-environment
 * case also runs one short real shell. No service or provider subprocesses. */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
import { deliveryObservation } from "../src/service/workflow-delivery.ts";
import { WorkflowRunner } from "../src/service/workflows/runner.ts";
import { WorkflowStore } from "../src/service/workflows/store.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";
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
  const { workflows, store, runner, planner } = stack;
  store.save = () => {};
  store.assertRunning = () => {};
  workflows.assertStartable = async () => {};
  store.write = (p: string, v: unknown) => {
    records.set(p, v);
    return {} as never;
  };
  planner.planRoute = vi.fn(async () => {});
  planner.assignments = vi.fn(async () => {});
  runner.check = async (_live, _cwd, _check, title) => {
    const step = runner.step(live, title, "check");
    const ok = { ...success, outcome: "completed" as const };
    runner.finishStep(live, step, ok);
    return { result: ok, step };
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
it("a failed setup before test preparation does not replay successful effects or dispatch edits", async () => {
  const { workflows, runner, live, proposal } = fixture();
  proposal.plan.setup = ["create-private-root", "prepare-environment"].map(
    (name) => ({
      name,
      command: name,
      placement: "worktree",
      timeoutMs: 1000,
    }),
  );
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
  await expect(workflows.implement(live, proposal)).rejects.toThrow(
    "Operation failed",
  );
  expect(calls).toEqual([
    "setup: create-private-root",
    "setup: prepare-environment",
  ]);
});
it("failed preconditions retain fail-fast evidence without starting edits", async () => {
  const { workflows, runner, live, proposal } = fixture();
  Object.assign(proposal.plan, {
    baselineChecks: ["first", "second"].map((name) => ({
      name,
      command: name,
      timeoutMs: 1000,
    })),
  });
  let number = 0;
  runner.check = async (_l, _c, _definition, title) => {
    const step = runner.step(live, title, "check");
    number++;
    const result = { ...success, outcome: "failed" as const, exitCode: 1 };
    runner.finishStep(live, step, result);
    return { result, step };
  };
  await expect(workflows.implement(live, proposal)).rejects.toMatchObject({
    steps: [expect.stringContaining("first")],
  });
  expect(live.run.steps.map((s) => s.status)).toEqual(["failed", "not-run"]);
  expect(number).toBe(1);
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

it("target preflight, candidate preparation and detached-child setup have separate placements", async () => {
  const { runner, live, proposal } = fixture();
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

  await setup(live, "target", proposal, "target");
  await setup(live, "candidate", proposal, "candidate");
  await setup(live, "candidate", proposal, "worktree");
  await setup(live, "detached-a", proposal, "worktree");
  await setup(live, "detached-b", proposal, "worktree");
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
  await expect(setup(live, "target", proposal, "target")).rejects.toThrow(
    "Operation failed",
  );
  expect(checkSpy).toHaveBeenCalledTimes(1);
  expect(runGate).not.toHaveBeenCalled();
});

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

it("isolated delivery refuses target setup before accessing the checkout or creating a candidate", async () => {
  for (const outcome of ["failed", "timeout", "unknown", "canceled"] as const) {
    const { workflows, runner, verifier, o, live, proposal } = fixture();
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
    const runGateSpy = vi.spyOn(verifier, "verifyAndRepair");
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
    const acquire = vi.fn(async () => ({ assertHeld() {}, release() {} }));
    o.gate = { acquire };
    proposal.plan.delivery = "local-merge";
    await expect(workflows.implement(live, proposal)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(runGateSpy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(prepareHome).not.toHaveBeenCalled();
    expect(checkSpy).not.toHaveBeenCalled();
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
    expect(recovered?.notice).toContain("Run interrupted before finishing.");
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

it("an invalid live deviation never manufactures a completed delivery", async () => {
  const f = settlementFixture();
  f.workflows.implement = async () => {
    f.run.deviations = [
      {
        revision: 1,
        item: "unchanged",
        reason: "unexpected",
        delivered: "other",
        waives: [],
      },
    ];
  };
  await f.workflows.execute(f.live, { action: "execute" } as never);
  expect(f.run.status).toBe("failed");
});
it.each(["removed", "pending", "retained"] as const)(
  "restart keeps actual worktree cleanup evidence (%s) while interrupting unfinished finalization",
  (cleanup) => {
    const f = settlementFixture();
    const head = "a".repeat(40);
    const delivery = deliveryObservation(
      {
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

it("final saveSettlement failure synchronizes local outcome to unknown before backup expiry and onSettled", async () => {
  const { workflows, store, o, live } = fixture();
  (live.proposal!.plan as { delivery: string }).delivery = "local-merge";
  Object.assign(live, {
    delivery: { finish: () => {} },
    execution: { version: { conversation: { id: "conv-final-settle" } } },
  });
  o.owner.lease = { assert() {} };
  o.owner.quarantine = () => {
    o.owner.state = "quarantined";
  };
  o.coordination.stateHome = dirname(store.cwd);
  workflows.implement = async () => {};

  const persistedStatuses: string[] = [];
  let saveSettlementCalls = 0;
  store.saveSettlement = vi.fn((settled: Live) => {
    saveSettlementCalls++;
    if (saveSettlementCalls === 1) {
      persistedStatuses.push(settled.run.status);
      return;
    }
    throw new Error("final settlement CAS failure");
  });
  const settleBackup = vi.fn();
  store.settleBackup = settleBackup;
  store.releaseDeliveryLane = vi.fn();
  const onSettled = vi.fn();
  workflows.queries.onSettled = onSettled;

  const result = await workflows.execute(live, { action: "execute" } as never);

  expect(saveSettlementCalls).toBe(2);
  expect(persistedStatuses).toEqual(["running"]);
  expect(result.status).toBe("uncertain");
  expect(live.run.status).toBe("unknown");
  expect(settleBackup).not.toHaveBeenCalled();
  expect(onSettled).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: live.run.id,
      conversationId: "conv-final-settle",
      status: "unknown",
    }),
  );
  expect(onSettled).not.toHaveBeenCalledWith(
    expect.objectContaining({ status: "completed" }),
  );
});
