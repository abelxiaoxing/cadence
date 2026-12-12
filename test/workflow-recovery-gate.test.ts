import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AttemptFailure,
  type RecoveryDecision,
  VerificationGate,
} from "../src/service/workflow-controller.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

it("settleAttempt allows check timeout recovery ONLY when POSIX process group is confirmed settled", async () => {
  const runId = randomUUID();
  const makeStep = (id: string) => ({
    id,
    kind: "check" as const,
    status: "timeout" as const,
    exitCode: null,
    text: "timed out",
    truncated: false,
  });
  const makeOwner = (stepId: string, settled: boolean) => {
    const step = makeStep(stepId);
    const live = {
      abort: new AbortController(),
      ...livePhases({
        verification: { groupSettled: new Map([[stepId, settled]]) },
      }),
      run: { id: runId, steps: [step] },
    } as unknown as Live;
    const { store, runner, verifier } = createWorkflowStack({
      cwd: "/tmp",
      root: "/tmp",
      o: {
        owner: { state: "idle" },
        coordination: { files: { read: () => null } },
        secrets: () => [],
      },
    });
    store.path = (_id: string, rel: string) => `/tmp/${rel}`;
    store.findStep = (_run, id: string) => (id === stepId ? step : undefined);
    return { runner, verifier, live, step };
  };

  // Unsettled process group -> timeout propagates directly (no AttemptFailure / no retry).
  const unsettled = makeOwner("check-unsettled", false);
  const timeoutErr = Object.assign(new Error("Operation timeout"), {
    outcome: "timeout",
    step: "check-unsettled",
  });
  // Trigger real WorkflowFailure by calling runner.success with timeout RunResult.
  const settledCase = makeOwner("check-settled", true);
  await expect(
    unsettled.verifier.settleAttempt(
      unsettled.live,
      "verification",
      async () => {
        unsettled.runner.success(
          {
            outcome: "timeout",
            closed: true,
            exitCode: null,
            signal: "SIGKILL",
            durationMs: 1000,
            text: "timeout",
            output: "hung",
            truncated: false,
          },
          unsettled.step,
        );
      },
    ),
  ).rejects.toMatchObject({ outcome: "timeout" });

  // Confirmed ESRCH settled process group -> translates to AttemptFailure with floor "replan".
  let caught: unknown;
  try {
    await settledCase.verifier.settleAttempt(
      settledCase.live,
      "verification",
      async () => {
        settledCase.runner.success(
          {
            outcome: "timeout",
            closed: true,
            exitCode: null,
            signal: "SIGKILL",
            durationMs: 1000,
            text: "timeout",
            output: "hung",
            truncated: false,
          },
          settledCase.step,
        );
      },
    );
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(AttemptFailure);
  expect((caught as AttemptFailure).escalateTo).toBe("replan");
  expect(timeoutErr).toBeDefined();
});

it("a mid-batch repair failure keeps both the original check and the repair evidence", async () => {
  let gateCalls = 0;
  let execCalls = 0;
  let diagCalls = 0;
  const gate = new VerificationGate({
    assertRunning() {},
    observe: async () => `obs-${execCalls}`,
    diagnose: async (failure, _prev, floor): Promise<RecoveryDecision> => {
      diagCalls++;
      if (diagCalls === 1) {
        expect(floor).toBe("replan");
        return {
          action: "continue",
          level: "replan",
          cause: "Escalated check failure",
          evidence: failure.steps,
          strategy: "Two-step replan",
          work: [
            { title: "Step 1", instructions: "Do 1", writes: ["src/a.ts"] },
            { title: "Step 2", instructions: "Do 2", writes: ["src/b.ts"] },
          ],
          scope: [],
          route: null,
          blocker: null,
        };
      }
      expect(failure.steps).toEqual(["check-1", "repair-1"]);
      return {
        action: "continue",
        level: "repair",
        cause: "Minor typo during step 1",
        evidence: failure.steps,
        strategy: "Fix typo",
        work: [
          { title: "Fix typo", instructions: "Fix", writes: ["src/a.ts"] },
        ],
        scope: [],
        route: null,
        blocker: null,
      };
    },
    record: () => diagCalls,
    execute: async () => {
      execCalls++;
      if (execCalls === 1)
        throw new AttemptFailure("Mid-batch failure", ["repair-1"], "typo");
    },
  });
  await gate.verify("verification", async () => {
    gateCalls++;
    if (gateCalls === 1)
      throw new AttemptFailure(
        "Check escalated",
        ["check-1"],
        "check:F01",
        "replan",
      );
  });
  expect([gateCalls, execCalls, diagCalls]).toEqual([2, 2, 2]);
});
