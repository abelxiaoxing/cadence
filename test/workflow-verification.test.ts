import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import { ReviewLedger } from "../src/service/workflow-review-ledger.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan as currentPlan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

// Historical reviewer-verdict regressions exercise the formerly admitted rules.
const plan = () => ({ ...currentPlan(), version: 5 as const });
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
  "review-change",
])(
  "verification binds actual source and step identities: %s",
  async (scenario) => {
    observation.value = "a".repeat(64);
    const records: unknown[] = [];
    const check = {
      id: "check-id",
      kind: "check",
      status: ["check-failed", "heavy-failed"].includes(scenario)
        ? "failed"
        : "completed",
    };
    const review = { id: "review-id", kind: "review", status: "completed" };
    const live = {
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
    verifier.runGate = async (_live, _cwd, _p, _stage, work) => work();
    runner.checks = async (_live, _cwd, _plan, _baseline, observed) => {
      live.run.steps.push(check as never);
      observed?.push(check as never);
      if (scenario === "check-change") observation.value = "c".repeat(64);
      return scenario === "check-failed"
        ? "fast-failed"
        : scenario === "heavy-failed"
          ? "heavy-failed"
          : "passed";
    };
    const reviewSpy = vi.fn(async () => {
      live.run.steps.push(review as never);
      if (scenario === "review-change") observation.value = "c".repeat(64);
      return { verdict: "approved" as const, step: review as never };
    });
    verifier.review = reviewSpy;
    if (scenario === "stable") {
      await verifier.verifyAndRepair(live, "/candidate", proposal, false);
      expect(live.run.verification).toMatchObject({
        source: "a".repeat(64),
        steps: [check.id, review.id],
      });
      expect(records[0]).toMatchObject({
        agreement: proposal.digest,
        cwd: "/candidate",
        source: "a".repeat(64),
        steps: [check.id, review.id],
      });
    } else {
      const attempt = verifier.verifyAndRepair(
        live,
        "/candidate",
        proposal,
        false,
      );
      if (scenario === "check-failed")
        await expect(attempt).rejects.toThrow("Acceptance checks failed");
      else if (scenario === "heavy-failed")
        await expect(attempt).rejects.toThrow("Diagnose the heavy gate");
      else if (scenario === "check-change")
        await expect(attempt).rejects.toThrow("Checks changed");
      else
        await expect(attempt).rejects.toMatchObject({
          code: "stale",
          detail: expect.stringContaining("changed during readonly review"),
        });
      expect(live.run.verification).toBeUndefined();
      expect(records).toEqual([]);
      if (scenario !== "review-change")
        expect(reviewSpy).not.toHaveBeenCalled();
    }
  },
);

it("working-copy verification refuses an approval on a restored failing source digest after a real receipt elsewhere", async () => {
  const ledger = new ReviewLedger();
  const live = {
    ...livePhases({ verification: { reviewLedger: ledger } }),
    abort: new AbortController(),
    run: { id: randomUUID(), epoch: randomUUID(), steps: [] },
  } as unknown as Live;
  const proposal = { digest: "b".repeat(64), plan: plan() } as WorkflowProposal;
  const { store, runner, verifier } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    o: { secrets: () => [] },
  });
  store.save = () => {};
  store.keep = () => true;
  const records: unknown[] = [];
  store.write = (_path, value) => {
    records.push(value);
    return {} as never;
  };
  runner.checks = async () => "passed";
  const failed = "a".repeat(64);
  for (const [id, candidate] of [
    ["a", failed],
    ["b", "b".repeat(64)],
  ]) {
    ledger.recordReview({
      candidate,
      approved: false,
      reviewStep: `r-${id}`,
      blockers: [
        {
          id,
          source: "AC-1",
          family: id === "a" ? "new" : "F01",
          evidence: `${id} fails`,
          verify: `inspect ${id}`,
          writes: [],
        },
      ],
      verifiedCases:
        id === "b" ? [{ ref: "F01/a", evidence: "a is fixed on b" }] : [],
    });
    ledger.markRepaired(["F01"]);
  }
  verifier.review = async () => ({
    verdict: "approved",
    step: { id: "review" } as never,
    verifiedCases: [
      {
        ref: observation.value === failed ? "F01/b" : "F01/a",
        evidence: "traced current behavior",
      },
    ],
  });
  const verify = () =>
    verifier.verificationRound(
      live,
      "/fixture",
      proposal,
      false,
      [],
      {},
      { previous: "" },
    );
  observation.value = failed;
  await expect(verify()).rejects.toMatchObject({ escalateTo: "replan" });
  expect(live.run.verification).toBeUndefined();
  expect(records).toEqual([]);
  observation.value = "c".repeat(64);
  await verify();
  expect(live.run.verification?.source).toBe(observation.value);
});

it("fail-fast runs fast checks before heavy checks, marks unstarted trailing checks not-run, and still runs waived checks", async () => {
  const ran: string[] = [];
  const p = plan();
  p.checks = [
    { name: "optical", command: "optical", tier: "heavy" },
    { name: "waived-lint", command: "lint", tier: "fast" },
    { name: "unit", command: "unit", tier: "fast" },
  ];
  const live = {
    abort: new AbortController(),
    ...livePhases(),
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      steps: [] as unknown[],
      deviations: [
        {
          revision: 1,
          item: "lint",
          reason: "waived",
          delivered: "alt",
          waives: ["waived-lint"],
        },
      ],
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
      c.name === "waived-lint" || c.name === "unit" || c.name === "optical";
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
  const waived = new Set<string>();
  const passed = await runner.checks(
    live,
    "/candidate",
    p,
    false,
    observed as never,
    waived,
  );
  expect(passed).toBe("fast-failed");
  // Fast tier ran before heavy; waived-lint ran and failed without stopping unit;
  // non-waived unit failure stopped early so heavy optical was marked not-run.
  expect(ran).toEqual(["waived-lint", "unit"]);
  expect(waived.size).toBe(1);
  expect(observed.map((s) => s.status)).toEqual([
    "failed",
    "failed",
    "not-run",
  ]);
  // When both gates actually fail, the heavy failure requires diagnosis.
  expect(
    await runner.checks(live, "/candidate", p, false, [], new Set(), {
      failFast: false,
    }),
  ).toBe("heavy-failed");
  expect(ran.slice(-3)).toEqual(["waived-lint", "unit", "optical"]);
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

it("review and diagnosis disclose declared build outputs/refreshes so derived files are not misclassified as out-of-scope", async () => {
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
      const step = runner.step(live, name, "review");
      const text = name.startsWith("review-")
        ? JSON.stringify({
            approved: true,
            summary: "ok",
            blockingIssues: [],
            closedFamilies: [],
          })
        : JSON.stringify({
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

  const f1 = makeFixture(withBuild);
  const rev1 = await f1.verifier.review(f1.live, "/candidate", f1.proposal, []);
  expect(rev1.verdict).toBe("approved");
  expect(f1.prompts[0].prompt).toContain("Declared builds");
  expect(f1.prompts[0].prompt).toContain(
    "manifest (node scripts/build-manifest.mjs)",
  );
  expect(f1.prompts[0].prompt).toContain("outputs: dist/api-manifest.json");
  expect(f1.prompts[0].prompt).toContain("refreshes: dist/schema-index.json");
  expect(f1.prompts[0].prompt).toContain(
    "not out-of-scope edits or non-goal violations",
  );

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

  const withoutBuild = plan();
  withoutBuild.build = [];
  const f2 = makeFixture(withoutBuild);
  await f2.verifier.review(f2.live, "/candidate", f2.proposal, []);
  expect(f2.prompts[0].prompt).not.toContain("Declared builds");
  expect(f2.prompts[0].prompt).not.toContain(
    "Historical check failures before repair",
  );
  const prior = f2.runner.step(f2.live, "verify", "check");
  prior.status = "failed";
  prior.exitCode = 1;
  f2.runner.evidence = (_live, steps) =>
    steps.map((s) => `${s.id}: test hit its 5000ms budget`).join("\n");
  await f2.verifier.review(f2.live, "/candidate", f2.proposal, []);
  expect(f2.prompts.at(-1)?.prompt).toContain(
    `Historical check failures before repair`,
  );
  expect(f2.prompts.at(-1)?.prompt).toContain(
    `${prior.id}: test hit its 5000ms budget`,
  );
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
