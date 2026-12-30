import { expect, it, vi } from "vitest";
import type { OwnerFeedback } from "../src/route-session.ts";
import { AcceptanceInputError } from "../src/service/workflow-acceptance.ts";
import { AttemptFailure } from "../src/service/workflow-controller.ts";
import {
  EngineerSession,
  MAX_SPEC_AMENDMENT_ROUNDS,
  MAX_WARM_FEEDBACK_ROUNDS,
} from "../src/service/workflows/engineer.ts";
import type { WorkflowRunner } from "../src/service/workflows/runner.ts";
import type { WorkflowStore } from "../src/service/workflows/store.ts";
import type { Live } from "../src/service/workflows/types.ts";

const initial = "Implement";
const unrestricted = () => ({ protected: [] });
const completed = { status: "completed", summary: "done" };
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
it("keeps one original through two corrections, then joins it", async () => {
  const f = fixture([completed, completed, completed]);
  let checks = 0;
  const result = await f.session.run(
    "engineer",
    initial,
    () => ({ protected: ["config"] }),
    async () => {
      if (++checks < 3) throw new AttemptFailure("wrong answer", []);
      return "source";
    },
  );
  expect(result.value).toBe("source");
  expect(f.runner.worker).toHaveBeenCalledTimes(1);
  expect(f.turns).toEqual([
    { protected: ["config"], prompt: expect.stringContaining("wrong answer") },
    { protected: ["config"], prompt: expect.stringContaining("wrong answer") },
    null,
  ]);
  expect(f.runner.checkpoint).toHaveBeenCalledTimes(2);
});
it("carries only current owner evidence and prior authorized amendments through later corrections", async () => {
  const f = fixture(Array(4).fill(completed));
  f.live.epic = { currentWave: 2 } as Live["epic"];
  class Amendment extends AcceptanceInputError {
    readonly countTowardFeedbackLimit = false;
  }
  let reports = 0;
  await f.session.run(
    "stage-2",
    initial,
    unrestricted,
    async () => {
      if (++reports === 1)
        throw new Amendment("Audited amendment: unlock test/a.ts");
      if (reports === 2) throw new AttemptFailure("previous failure", []);
      if (reports === 3) throw new AttemptFailure("current failure", []);
      return true;
    },
    () => [`src/version-${reports}.ts`],
  );
  const turn = f.turns[2];
  if (!turn || typeof turn === "string")
    throw Error("Missing owner checkpoint");
  expect(turn.prompt).toContain('"waveIndex":2');
  expect(turn.prompt).toContain('"checkpoint":"feedback"');
  expect(turn.prompt).toContain("src/version-3.ts");
  expect(turn.prompt).toContain("Audited amendment: unlock test/a.ts");
  expect(turn.prompt).toContain("current failure");
  expect(turn.prompt).not.toMatch(/previous failure|version-2/);
  expect(f.runner.worker).toHaveBeenCalledOnce();
});
it("bounds feedback and never cites a running launch as failed evidence", async () => {
  const f = fixture(Array(12).fill(completed));
  let round = 0;
  await expect(
    f.session.run("id", initial, unrestricted, async () => {
      throw new AttemptFailure(`failure ${++round}`, ["worker"]);
    }),
  ).rejects.toThrow("Feedback stopped");
  expect(round).toBe(MAX_WARM_FEEDBACK_ROUNDS);
  expect(f.turns.at(-1)).toBeNull();
});
it("ends a repeated diagnostic early and refuses an altered final report", async () => {
  const f = fixture(Array(8).fill(completed));
  await expect(
    f.session.run("id", initial, unrestricted, async () => {
      throw new AttemptFailure("same failure", []);
    }),
  ).rejects.toThrow("Feedback stopped");
  expect(f.turns.length).toBeLessThan(MAX_WARM_FEEDBACK_ROUNDS);
  const stale = fixture([completed], { ...completed, summary: "different" });
  await expect(
    stale.session.run("id", initial, unrestricted, async () => true),
  ).rejects.toThrow("acknowledged");
});
it("does not recover a canceled checkpoint or treat a blocker as completion", async () => {
  const f = fixture([completed]);
  await expect(
    f.session.run("id", initial, unrestricted, async () => {
      f.live.abort.abort(new Error("cancel"));
      throw new AttemptFailure("failed", []);
    }),
  ).rejects.toThrow("cancel");
  expect(f.runner.worker).toHaveBeenCalledTimes(1);
  const stop = fixture([{ ...completed, status: "blocked" }]);
  await expect(
    stop.session.run("id", initial, unrestricted, async () => true),
  ).rejects.toThrow("blocked");
});
it("bounds exempt spec-amendment feedback rounds separately from warm feedback", async () => {
  const f = fixture(Array(MAX_SPEC_AMENDMENT_ROUNDS + 4).fill(completed));
  let calls = 0;
  class ExemptAmendment extends AcceptanceInputError {
    readonly countTowardFeedbackLimit = false;
  }
  await expect(
    f.session.run("id", initial, unrestricted, async () => {
      calls++;
      throw new ExemptAmendment("amended");
    }),
  ).rejects.toThrow(/exceeded 4 spec-amendment rounds/u);
  expect(calls).toBe(MAX_SPEC_AMENDMENT_ROUNDS + 1);
  expect(f.turns.at(-1)).toBeNull();
});
