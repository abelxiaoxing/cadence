import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan as currentPlan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const plan = currentPlan;
const observation = vi.hoisted(() => ({
  value: "a".repeat(64),
  snapshotFiles: new Map<string, string | null>(),
}));
vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<typeof import("../src/service/workflow-git.ts")>()),
  sourceIdentityAsync: async () => observation.value,
  workingSnapshot: async () => ({
    git: true,
    paths: new Map(observation.snapshotFiles),
  }),
}));

it("fail-fast runs fast checks before heavy checks, marks unstarted trailing checks not-run, without waivers", async () => {
  const ran: string[] = [];
  const p = plan();
  p.checks = [
    { name: "optical", command: "optical", tier: "heavy" },
    { name: "lint", command: "lint", tier: "fast" },
    { name: "unit", command: "unit", tier: "fast" },
  ];
  const live = {
    abort: new AbortController(),
    ...livePhases(),
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      steps: [] as unknown[],
    },
  } as unknown as Live;
  const { store, runner } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    o: { secrets: () => [] },
  });
  store.save = () => {};
  store.write = () => ({}) as never;
  runner.check = async (_live, _cwd, c) => {
    ran.push(c.name);
    const step = runner.step(live, c.name, "check");
    const failed =
      c.name === "lint" || c.name === "unit" || c.name === "optical";
    const result = {
      outcome: (failed ? "failed" : "completed") as "failed" | "completed",
      closed: true,
      exitCode: failed ? 1 : 0,
      signal: null,
      durationMs: 1,
      text: "",
      output: failed ? `${c.name} failed` : "ok",
      truncated: false,
    };
    runner.finishStep(live, step, result);
    return { result, step };
  };
  const observed: { id: string; status: string }[] = [];
  const passed = await runner.checks(
    live,
    "/candidate",
    p,
    false,
    observed as never,
  );
  expect(passed).toBe("fast-failed");
  expect(ran).toEqual(["lint"]);
  expect(observed.map((s) => s.status)).toEqual([
    "failed",
    "not-run",
    "not-run",
  ]);
  // When both gates actually fail, the heavy failure requires diagnosis.
  expect(
    await runner.checks(live, "/candidate", p, false, [], {
      failFast: false,
    }),
  ).toBe("heavy-failed");
  expect(ran.slice(-3)).toEqual(["lint", "unit", "optical"]);
});

it("syncBuild accepts edits inside declared outputs and refuses unauthorized edits outside outputs", async () => {
  const p = plan();
  p.build = [
    {
      name: "web",
      command: "bun run build:web",
      outputs: ["web/dist", "provenance/webui-reuse.json"],
    },
  ];
  const makeOwner = (mutatedPath: string) => {
    observation.snapshotFiles = new Map([["web/dist/app.js", "before"]]);
    const live = {
      abort: new AbortController(),
      delivered: new Set<string>(),
      ...livePhases(),
      run: { id: randomUUID(), epoch: randomUUID(), steps: [] as unknown[] },
    } as unknown as Live;
    const { store, runner } = createWorkflowStack({
      cwd: "/fixture",
      root: "/fixture",
      o: { secrets: () => [] },
    });
    store.assertRunning = () => {};
    store.save = () => {};
    store.write = () => ({}) as never;
    runner.check = async (_live, _cwd, c) => {
      const step = runner.step(live, `build: ${c.name}`, "check");
      observation.snapshotFiles.set(mutatedPath, "after");
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: "",
        output: "built",
        truncated: false,
      };
      runner.finishStep(live, step, result);
      return { result, step };
    };
    return { live, runner };
  };
  const okCase = makeOwner("provenance/webui-reuse.json");
  await okCase.runner.syncBuild(okCase.live, "/candidate", {
    plan: p,
  } as WorkflowProposal);
  expect(okCase.live.delivered.has("provenance/webui-reuse.json")).toBe(true);

  const badCase = makeOwner("LICENSE");
  await expect(
    badCase.runner.syncBuild(badCase.live, "/candidate", {
      plan: p,
    } as WorkflowProposal),
  ).rejects.toThrow(/modified files outside its declared paths.*LICENSE/u);
});

it("gitStep releases its repository lease during orderly stopping and keeps it on quarantine", async () => {
  for (const state of ["stopping", "quarantined"] as const) {
    let settledResult: boolean | undefined;
    const { store, runner } = createWorkflowStack({
      cwd: "/fixture",
      root: "/fixture",
      o: {
        secrets: () => [],
        owner: { state, lease: { assert() {} } },
      },
    });
    store.assertRunning = () => {};
    store.save = () => {};
    store.write = () => ({}) as never;
    const live = {
      abort: new AbortController(),
      ...livePhases(),
      delivery: {
        view: { binding: { target: { repository: "/fixture/.git" } } },
        resources: {
          mutate: async (
            _repo: string,
            _signal: AbortSignal,
            op: () => Promise<unknown>,
            settled: () => boolean,
          ) => {
            try {
              return await op();
            } finally {
              settledResult = settled();
            }
          },
        },
      },
      run: { id: randomUUID(), epoch: randomUUID(), steps: [] as unknown[] },
    } as unknown as Live;
    await runner.gitStep(live, "/fixture", "probe", async () => "ok");
    expect(settledResult).toBe(state === "stopping");
  }
});

it("execute finally never calls CheckoutPermit.release() during stopping (only idle), while still leaving merge turn", async () => {
  const released = vi.fn(() => {
    throw new Error("quarantine");
  });
  const leftTurn = vi.fn();
  const { workflows, store, merge } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    o: {
      secrets: () => [],
      owner: {
        state: "stopping",
        quarantine: vi.fn(),
        lease: { assert() {} },
      },
    },
  });
  store.assertRunning = () => {
    throw new Error("stopped");
  };
  store.saveSettlement = () => {};
  store.settleBackup = () => {};
  merge.leaveTurn = leftTurn;
  const live = {
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [],
    barrier: { release: released },
    ...livePhases(),
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      steps: [] as unknown[],
      notice: "",
    },
  } as unknown as Live;
  const res = await workflows.execute(live, {
    action: "research",
    goal: "probe",
    questions: ["q"],
    model: {} as never,
  });
  expect(res).toEqual({ status: "settled" });
  expect(released).not.toHaveBeenCalled();
  expect(leftTurn).toHaveBeenCalledTimes(1);
});
