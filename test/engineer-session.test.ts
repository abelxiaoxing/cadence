import { expect, it, vi } from "vitest";
import type { OwnerFeedback } from "../src/route-session.ts";
import { AttemptFailure } from "../src/service/workflow-controller.ts";
import {
  EngineerSession,
  MAX_WARM_FEEDBACK_ROUNDS,
} from "../src/service/workflows/engineer.ts";
import type { WorkflowRunner } from "../src/service/workflows/runner.ts";
import type { WorkflowStore } from "../src/service/workflows/store.ts";
import type { Live } from "../src/service/workflows/types.ts";

const initial = { prompt: "Implement", protected: ["config"] };
const completed = { status: "completed", summary: "done" };
const baseline = { status: "baseline", summary: "red", tests: ["test_a.py"] };
function fixture(reports: unknown[], retained: unknown = completed) {
  const turns: OwnerFeedback[] = [];
  const worker = vi.fn(async (...args: unknown[]) => {
    const checkpoint = args[9] as (
      report: string,
      secrets: string[],
    ) => Promise<OwnerFeedback>;
    for (const report of reports) {
      const turn = await checkpoint(JSON.stringify(report), []);
      turns.push(turn);
      if (!turn) break;
    }
    return {
      result: { closed: true },
      step: { id: "worker" },
      report: retained,
    };
  });
  const runner = {
    worker,
    success: vi.fn(),
    checkpoint: vi.fn(() => ({ id: "feedback" })),
    evidence: () => "",
  };
  const live = {
    abort: new AbortController(),
    execution: { version: {} },
  } as Live;
  const store = {
    assertRunning() {
      live.abort.signal.throwIfAborted();
    },
    findStep: () => ({ status: "running" }),
  } as unknown as WorkflowStore;
  return {
    session: new EngineerSession(
      store,
      runner as unknown as WorkflowRunner,
      live,
      "cwd",
    ),
    turns,
    runner,
    live,
  };
}
it("keeps one original through baseline and two corrections, then joins it", async () => {
  const f = fixture([baseline, completed, completed, completed]);
  let checks = 0;
  const result = await f.session.run(
    "engineer",
    initial,
    () => ["config", "test_a.py"],
    async (report) => {
      if (report.status === "baseline") return;
      if (++checks < 3) throw new AttemptFailure("wrong answer", []);
      return "source";
    },
  );
  expect(result.value).toBe("source");
  expect(f.runner.worker).toHaveBeenCalledTimes(1);
  expect(f.turns[0]).toMatchObject({ protected: ["config", "test_a.py"] });
  expect(f.runner.checkpoint).toHaveBeenCalledTimes(2);
});
it("bounds feedback and never cites a running launch as failed evidence", async () => {
  const f = fixture(Array(12).fill(completed));
  let round = 0;
  await expect(
    f.session.run(
      "id",
      initial,
      () => [],
      async () => {
        throw new AttemptFailure(`failure ${++round}`, ["worker"]);
      },
    ),
  ).rejects.toThrow("Feedback stopped");
  expect(round).toBe(MAX_WARM_FEEDBACK_ROUNDS);
  expect(f.turns.at(-1)).toBeNull();
});
it("ends a repeated diagnostic early and refuses an altered final report", async () => {
  const f = fixture(Array(8).fill(completed));
  await expect(
    f.session.run(
      "id",
      initial,
      () => [],
      async () => {
        throw new AttemptFailure("same failure", []);
      },
    ),
  ).rejects.toThrow("Feedback stopped");
  expect(f.turns.length).toBeLessThan(MAX_WARM_FEEDBACK_ROUNDS);
  const stale = fixture([completed], { ...completed, summary: "different" });
  await expect(
    stale.session.run(
      "id",
      initial,
      () => [],
      async () => true,
    ),
  ).rejects.toThrow("acknowledged");
});
it("does not recover a canceled checkpoint or treat a blocker as completion", async () => {
  const f = fixture([completed]);
  await expect(
    f.session.run(
      "id",
      initial,
      () => [],
      async () => {
        f.live.abort.abort(new Error("cancel"));
        throw new AttemptFailure("failed", []);
      },
    ),
  ).rejects.toThrow("cancel");
  expect(f.runner.worker).toHaveBeenCalledTimes(1);
  const stop = fixture([{ ...completed, status: "blocked" }]);
  await expect(
    stop.session.run(
      "id",
      initial,
      () => [],
      async () => true,
    ),
  ).rejects.toThrow("blocked");
});
