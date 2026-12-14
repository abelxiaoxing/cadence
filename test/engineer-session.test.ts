import { expect, it, vi } from "vitest";
import type { EngineerTurn, OwnerFeedback } from "../src/route-session.ts";
import { InvalidRoute } from "../src/service/workflow-controller.ts";
import { EngineerSession } from "../src/service/workflows/engineer.ts";
import type { WorkflowRunner } from "../src/service/workflows/runner.ts";
import type { Live } from "../src/service/workflows/types.ts";

const step = { id: "native-step", kind: "implementation" };
const turn: EngineerTurn = {
  phase: "implement",
  prompt: "implement",
  writes: ["a"],
  protected: ["a.test.js"],
};
const report = { status: "completed", summary: "Done" };
function session(worker: unknown) {
  const live = { execution: { version: {} }, routing: {} } as Live;
  return new EngineerSession(
    { worker, success: vi.fn() } as unknown as WorkflowRunner,
    live,
    "/fixture",
  );
}

type Checkpoint = (text: string, secrets: string[]) => Promise<OwnerFeedback>;
it("one native lifetime parks through plan correction, draft, failing check feedback and finish", async () => {
  const turns: OwnerFeedback[] = [];
  const worker = vi.fn(async (...args: unknown[]) => {
    const send = args[9] as Checkpoint;
    (args[10] as (s: typeof step) => void)(step);
    expect(await send("invalid", [])).toBe("required[0]");
    let next = await send("route", []);
    while (next) {
      turns.push(next);
      next = await send(JSON.stringify(report), []);
    }
    return { step, report };
  });
  const engineer = session(worker);
  expect(
    await engineer.plan("inspect", async (text) => {
      if (text !== "route") throw new InvalidRoute("required[0]");
    }),
  ).toBe("route");
  const draft = {
    ...turn,
    phase: "draft" as const,
    writes: ["a.test.js"],
    protected: [],
  };
  await engineer.resume("tests", draft);
  expect(await engineer.resume("a", turn)).toBe(step);
  engineer.correct("owner observed an assertion");
  await engineer.resume("a", turn);
  const cleanup = { ...turn, phase: "cleanup" as const };
  await engineer.resume("finish", cleanup);
  await engineer.close();
  expect(worker).toHaveBeenCalledTimes(1);
  expect(turns).toEqual([
    draft,
    turn,
    { ...turn, prompt: "owner observed an assertion" },
    cleanup,
  ]);
  expect(engineer.available).toBe(false);
});

it("never acknowledges a report that did not survive original closure", async () => {
  const engineer = session(async (...args: unknown[]) => {
    (args[10] as (s: typeof step) => void)(step);
    await (args[9] as Checkpoint)(JSON.stringify(report), []);
    return { step, report: { ...report, summary: "changed after report" } };
  });
  await engineer.resume("child", turn);
  await expect(engineer.close()).rejects.toThrow("acknowledged submission");
});

it("a lost child settles once and cannot take a recovery turn", async () => {
  const worker = vi.fn(async () => {
    throw Error("native failed");
  });
  const engineer = session(worker);
  await expect(engineer.resume("child", turn)).rejects.toThrow("native failed");
  expect(engineer.available).toBe(false);
  await engineer.close();
  await expect(engineer.resume("child", turn)).rejects.toThrow("stale");
  expect(worker).toHaveBeenCalledTimes(1);
});
