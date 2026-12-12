import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import { runnerInputs } from "../src/service/workflow-acceptance.ts";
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
it.each([
  "stable",
  "check-failed",
  "heavy-failed",
  "check-change",
  "unchanged checkpoint",
  "revised checkpoint",
])(
  "verification binds actual source and step identities: %s",
  async (scenario) => {
    observation.value = "a".repeat(64);
    const records: unknown[] = [];
    const live = {
      environment: { forWorkspace: () => ({ TMPDIR: process.env.TMPDIR }) },
      abort: new AbortController(),
      ...livePhases(),
      run: {
        id: randomUUID(),
        epoch: randomUUID(),
        steps: [] as unknown[],
        verification: undefined as unknown,
      },
    } as unknown as Live;
    const proposal = {
      digest: "b".repeat(64),
      plan: plan(),
    } as unknown as WorkflowProposal;
    const { store, runner, verifier } = createWorkflowStack({
      cwd: "/fixture",
      root: "/fixture",
      o: {
        secrets: () => [],
        coordination: { files: { read: () => undefined } } as never,
      },
    });
    store.save = () => {};
    store.write = (_path: string, value: unknown) => {
      records.push(value);
      return {} as never;
    };
    store.assertRunning = () => {};
    store.cwdRelative = () => "";
    store.executionCwd = () => "/fixture";
    Object.assign(live, {
      execution: { cwd: "/fixture" },
      delivered: new Set(),
    });
    const probe = {
      task: null,
      check: "probe",
      expectation: "expected",
      inputs: [],
    };
    proposal.plan.checks.push({ name: "probe", command: "probe" });
    live.routing.acceptance = {
      digest: "d".repeat(64),
      probes: [probe],
      inputs: {},
      runner: runnerInputs("/fixture", "", [], [probe]),
    };
    const launched: string[] = [];
    runner.run = async (_l, _c, op) => {
      if ("check" in op) launched.push(op.check.name);
      const gate = "check" in op && op.check.name !== "probe";
      if (gate && scenario === "check-change")
        observation.value = "c".repeat(64);
      const failed = gate && scenario.endsWith("failed");
      return {
        outcome: failed ? "failed" : "completed",
        closed: true,
        exitCode: failed ? 1 : 0,
        signal: null,
        durationMs: 1,
        text: "",
        output: "",
        truncated: false,
      };
    };
    if (scenario === "heavy-failed") proposal.plan.checks[0].tier = "heavy";
    verifier.runGate = async (_live, _cwd, _p, _stage, work) => work();
    if (scenario.endsWith("checkpoint")) {
      proposal.plan.checks.push({
        name: "full gate",
        command: "full",
        tier: "heavy",
      });
      await verifier.verifyBehavior(live, "/candidate", proposal);
      expect(launched).toEqual(["probe", "outputs"]);
      expect(live.run.verification).toBeUndefined();
      const checkpoint = live.verification.c0Checks;
      expect(checkpoint).toBeDefined();
      if (scenario === "revised checkpoint") live.run.revision = 1;
      await verifier.verifyAndRepair(live, "/candidate", proposal, checkpoint);
      expect(launched).toEqual([
        "probe",
        "outputs",
        ...(scenario === "revised checkpoint" ? ["probe", "outputs"] : []),
        "full gate",
      ]);
      expect(live.run.verification?.steps).toHaveLength(3);
    } else if (scenario === "stable") {
      await verifier.verifyAndRepair(live, "/candidate", proposal);
      expect(live.run.verification).toMatchObject({
        source: "a".repeat(64),
        steps: live.run.steps.map((s) => s.id),
      });
      expect(records.at(-1)).toMatchObject({
        agreement: proposal.digest,
        cwd: "/candidate",
        source: "a".repeat(64),
        steps: live.run.steps.map((s) => s.id),
      });
    } else {
      const attempt = verifier.verifyAndRepair(live, "/candidate", proposal);
      if (scenario === "check-failed")
        await expect(attempt).rejects.toThrow("Acceptance checks failed");
      else if (scenario === "heavy-failed")
        await expect(attempt).rejects.toThrow("Diagnose the heavy gate");
      else if (scenario === "check-change")
        await expect(attempt).rejects.toThrow("Checks changed");
      expect(live.run.verification).toBeUndefined();
      expect(records).not.toContainEqual(
        expect.objectContaining({
          steps: expect.any(Array),
          caseCount: expect.any(Number),
        }),
      );
    }
  },
);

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

it("diagnosis discloses declared build outputs/refreshes so derived files are not misclassified as out-of-scope", async () => {
  const withBuild = plan();
  withBuild.build = [
    {
      name: "manifest",
      command: "node scripts/build-manifest.mjs",
      outputs: ["dist/api-manifest.json"],
      refreshes: ["dist/schema-index.json"],
    },
  ];
  const makeFixture = (proposalPlan: typeof withBuild) => {
    const prompts: { name: string; prompt: string }[] = [];
    const live = {
      abort: new AbortController(),
      ...livePhases(),
      run: {
        id: randomUUID(),
        epoch: randomUUID(),
        steps: [] as unknown[],
      },
    } as unknown as Live;
    const { store, runner, verifier } = createWorkflowStack({
      cwd: "/fixture",
      root: "/fixture",
      o: {
        secrets: () => [],
        coordination: { files: { read: () => undefined } } as never,
      },
    });
    store.assertRunning = () => {};
    store.save = () => {};
    store.write = () => ({}) as never;
    runner.evidence = () => "check failed";
    runner.worker = async (_live, _cwd, name, prompt) => {
      prompts.push({ name, prompt });
      const step = runner.step(live, name, "diagnosis");
      const text = JSON.stringify({
        action: "continue",
        level: "repair",
        cause: "test check failure",
        evidence: ["failed-step"],
        strategy: "fix failing code",
        work: [{ title: "t", instructions: "i", writes: ["src/a.ts"] }],
        scope: ["src/a.ts"],
      });
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text,
        output: text,
        truncated: false,
      };
      runner.finishStep(live, step, result);
      return { result, step, report: null };
    };
    const proposal = {
      digest: "d".repeat(64),
      plan: proposalPlan,
      model: { provider: "p", model: "m", thinking: "low" },
    } as unknown as WorkflowProposal;
    return { live, verifier, proposal, prompts, runner };
  };

  // Also verify diagnosis receives declared build context (never hand-revert regenerated derived paths).
  let repaired = false;
  const f1Diag = makeFixture(withBuild);
  f1Diag.verifier.editAttempt = async () => ({ id: "repair-1" }) as never;
  const diagGate = f1Diag.verifier.gate(
    f1Diag.live,
    "/candidate",
    f1Diag.proposal,
  );
  await diagGate.verify("check", async () => {
    if (!repaired) {
      repaired = true;
      const step = { id: "failed-step", kind: "check", status: "failed" };
      f1Diag.live.run.steps.push(step as never);
      const { AttemptFailure } = await import(
        "../src/service/workflow-controller.ts"
      );
      throw new AttemptFailure("check failed", ["failed-step"]);
    }
  });
  const diagPrompt = f1Diag.prompts.find((p) => p.name === "diagnose")?.prompt;
  expect(diagPrompt).toContain("Declared builds");
  expect(diagPrompt).toContain(
    "workers must not hand-revert derived paths that the owner's build will regenerate",
  );
  expect(diagPrompt).toContain("outputs: dist/api-manifest.json");
  expect(diagPrompt).toContain("refreshes: dist/schema-index.json");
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
