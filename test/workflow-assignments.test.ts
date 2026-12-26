import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type {
  WorkflowProposal,
  WorkflowTask,
} from "../src/service/contracts/workflow.ts";
import {
  recordBaseline,
  runnerInputs,
} from "../src/service/workflow-acceptance.ts";
import { runEngineer } from "../src/service/workflows/recovery.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

vi.mock("../src/service/workflows/recovery.ts", () => ({
  runEngineer: vi.fn(),
}));
vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<object>()),
  assertWorkflowScope: async () => [],
  assertWorkflowCommit: async () => [],
  gitHead: async () => "a".repeat(40),
  gitText: async () => "core.ts | 3 +++",
  sourceIdentityAsync: async () => "checked",
}));
const cwd = "/controlled/integration";
const task = (id: string, after: string[] = [], path = id): WorkflowTask => ({
  id,
  title: id,
  instructions: "change " + id,
  writes: [path],
  after,
});
function fixture(tasks: WorkflowTask[], fail?: string) {
  const proposal = {
    plan: { ...plan(), parallel: true },
    digest: "a".repeat(64),
  } as WorkflowProposal;
  const events: string[] = [];
  let active = 0,
    peak = 0;
  const live = {
    execution: { cwd },
    run: { id: randomUUID(), steps: [] },
    abort: new AbortController(),
    proposal,
    ...livePhases({
      routing: { planned: { action: "plan", tasks, reason: "" } },
    }),
    delivery: {
      view: { worktreeRoot: cwd },
      childPath: (id: string) => cwd + "-" + id,
      createChild: async () => "",
      assertTip: async () => "a".repeat(40),
      update() {},
      applied: (path: string) => events.push("integrated " + path),
      pinCheckpoint: async () => {},
      removeChild: async () => {},
    },
  } as unknown as Live;
  const { store, runner, planner, verifier } = createWorkflowStack({
    cwd,
    root: cwd,
    o: { secrets: () => [] },
  });
  store.save = () => {};
  store.write = () => ({}) as never;
  store.assertRunning = () => {};
  runner.gitStep = (async (_l, _c, _name, work) =>
    work(vi.fn(), vi.fn())) as typeof runner.gitStep;
  runner.commit = async () => "a".repeat(40);
  runner.setup = async () => {};
  verifier.verifyAndRepair = vi.fn(async () => {});
  const execute = vi
    .mocked(runEngineer)
    .mockReset()
    .mockImplementation(async (_s, _r, _v, _l, tree, _p, job) => {
      const t = job!.task!;
      events.push("start " + t.id);
      peak = Math.max(peak, ++active);
      await new Promise((r) => setImmediate(r));
      active--;
      events.push("end " + t.id);
      if (t.id === fail) throw Error("failed " + fail);
      return {
        source: "checked",
        scope: t.writes,
        summary: "implemented " + t.id,
        fixed: recordBaseline(
          proposal.digest,
          runnerInputs(tree, "", proposal.plan),
          [],
          {},
        ),
      };
    });
  return {
    live,
    events,
    execute,
    verifier,
    peak: () => peak,
    run: () => planner.assignments(live, cwd, proposal),
  };
}
it("integrates the upstream commit before passing summary and actual diffstat to both children", async () => {
  const f = fixture([
    task("core"),
    task("web", ["core"]),
    task("cli", ["core"]),
  ]);
  await f.run();
  expect(f.peak()).toBe(2);
  expect(f.events.indexOf("integrated " + cwd + "-core")).toBeLessThan(
    f.events.indexOf("start cli"),
  );
  for (const call of f.execute.mock.calls.slice(1)) {
    expect(call[6]?.upstream).toContain("core.ts | 3 +++");
    expect(call[6]?.upstream).toContain("implemented core");
  }
  expect(f.live.run.tasks?.map((t) => t.state)).toEqual([
    "completed",
    "completed",
    "completed",
  ]);
  expect(f.verifier.verifyAndRepair).toHaveBeenCalledOnce();
});
it("caps concurrent worktrees and serializes intersecting writes", async () => {
  const independent = fixture([..."abcdef"].map((id) => task(id)));
  await independent.run();
  expect(independent.peak()).toBe(4);
  const nested = fixture([task("a", [], "src"), task("b", [], "src/b")]);
  await nested.run();
  expect(nested.peak()).toBe(1);
});
it("joins original siblings on failure without integrating late work or dispatching a dependent", async () => {
  const f = fixture([task("a"), task("b"), task("c", ["a"])], "a");
  await expect(f.run()).rejects.toThrow("failed a");
  expect(f.events).toEqual(["start a", "start b", "end a", "end b"]);
  expect(f.verifier.verifyAndRepair).not.toHaveBeenCalled();
});
it("one-task DAG uses the integration checkout, with no child or second verifier", async () => {
  const f = fixture([task("one")]);
  await f.run();
  expect(f.execute.mock.calls[0][4]).toBe(cwd);
  expect(f.verifier.verifyAndRepair).not.toHaveBeenCalled();
});
it("executes 3-stage wave tasks in strict Phase 0 serial -> Phase 1 parallel -> Phase 2 serial integration order", async () => {
  const f = fixture([
    { ...task("p0", [], "src/contract.ts"), stage: 0 },
    { ...task("p1a", ["p0"], "src/a.ts"), stage: 1 },
    { ...task("p1b", ["p0"], "src/b.ts"), stage: 1 },
    { ...task("p2", ["p1a", "p1b"], "src/index.ts"), stage: 2 },
  ]);
  await f.run();
  expect(f.peak()).toBe(2);
  expect(f.events.indexOf("integrated " + cwd + "-p0")).toBeLessThan(
    f.events.indexOf("start p1a"),
  );
  expect(f.events.indexOf("integrated " + cwd + "-p0")).toBeLessThan(
    f.events.indexOf("start p1b"),
  );
  expect(f.events.indexOf("integrated " + cwd + "-p1a")).toBeLessThan(
    f.events.indexOf("start p2"),
  );
  expect(f.events.indexOf("integrated " + cwd + "-p1b")).toBeLessThan(
    f.events.indexOf("start p2"),
  );
  // Phase 2 runs directly on the integration worktree `cwd`.
  const p2Call = f.execute.mock.calls.find((c) => c[6]?.task?.id === "p2")!;
  expect(p2Call[4]).toBe(cwd);
  expect(f.verifier.verifyAndRepair).toHaveBeenCalledOnce();
});
