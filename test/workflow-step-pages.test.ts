import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { WorkflowRun } from "../src/service/contracts/workflow.ts";
import { hash } from "../src/service/private-files.ts";
import { type Live, RECORD_BYTES } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

it("step bounds are readonly page bounds, not a lifetime execution quota; archived membership remains inspectable", () => {
  const records = new Map<string, unknown>();
  const run: WorkflowRun = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Long delivery fixture-private-literal",
    status: "running",
    phase: "implementing",
    steps: [],
    stepsBefore: 0,
    revision: 0,
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
  const live = { run, ...livePhases() } as unknown as Live;
  const o = {
    secrets: () => [] as string[],
    owner: { lease: { assert() {} } },
    coordination: {
      files: {
        read: (p: string) =>
          records.has(p)
            ? { bytes: Buffer.from(JSON.stringify(records.get(p))) }
            : undefined,
      },
    },
  };
  const { store, runner, queries } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    active: new Map([[run.id, live]]),
    o,
  });
  store.save = () => {};
  store.write = (p: string, value: unknown) => {
    records.set(p, structuredClone(value));
    return {} as never;
  };
  let first = "";
  for (let i = 0; i < 600; i++) {
    const step = runner.step(live, "attempt", "implementation");
    step.status = "completed";
    step.text = "fixture-private-literal";
    if (!first) first = step.id;
  }
  expect(run.steps.length).toBeLessThanOrEqual(256);
  expect(run.stepsBefore).toBe(384);
  const previousRes = queries.view(run.id, run.stepsBefore);
  if (previousRes.kind !== "workflow" || previousRes.response.type !== "run")
    throw new Error("expected workflow run");
  const previous = previousRes.response.run;
  expect(previous.stepsBefore).toBe(256);
  expect(previous.steps).toHaveLength(128);
  const initialRes = queries.view(run.id, 128);
  if (initialRes.kind !== "workflow" || initialRes.response.type !== "run")
    throw new Error("expected workflow run");
  const initial = initialRes.response.run;
  expect(initial.stepsBefore).toBe(0);
  expect(initial.steps[0].id).toBe(first);
  expect(store.findStep(run, first)?.id).toBe(first);
  expect(store.findStep(run, "foreign-step")).toBeUndefined();
  expect(() => queries.view(run.id, 99999)).toThrow();
  expect(
    records.has(`/fixture/runs/${run.id}/members/${hash(first)}.json`),
  ).toBe(true);
  // Old steps have no timing or source receipts. The report indexes them
  // without reconstructing a launch from the status, title or current page.
  store.keep = (path, value) => {
    records.set(path, value);
    return true;
  };
  store.writePrivateReport(live, plan(), []);
  const report = records.get(`/fixture/runs/${run.id}/report.json`);
  expect(report).toMatchObject({
    stepIndex: { total: 600, archived: 384 },
    timing: { acceptedAt: null, acquiredAt: null, settledAt: null },
    steps: expect.arrayContaining([
      expect.objectContaining({ status: "completed", started: null }),
    ]),
  });
  expect(initial.steps[0].timing).toBeUndefined();
  expect(
    records.has(`/fixture/runs/${run.id}/results/${hash(first)}.process.json`),
  ).toBe(false);
  expect(run.stepsBefore).toBe(384); // reads never rebase the running state
  const retained = JSON.stringify([...records]);
  o.secrets = () => ["fixture-private-literal"];
  expect(JSON.stringify(queries.view(run.id))).not.toContain(
    "fixture-private-literal",
  );
  expect(JSON.stringify(queries.view(run.id, 128))).not.toContain(
    "fixture-private-literal",
  );
  expect(JSON.stringify([...records])).toBe(retained);
  expect(run.goal).toContain("fixture-private-literal"); // projection, never a rewrite
  // Rich worker previews must page by bytes before a snapshot write overflows.
  for (let i = 0; i < 256; i++) {
    const step = runner.step(
      live,
      "rich-attempt",
      "implementation",
      randomUUID(),
    );
    step.status = "completed";
    step.text = "x".repeat(1024);
    step.runtime = { sdkVersion: "fixture", workerHash: "a".repeat(64) };
    expect(Buffer.byteLength(JSON.stringify(run))).toBeLessThan(384 * 1024);
  }
  expect(run.stepsBefore).toBeGreaterThan(384);
});
it("a step that is still running stays in view while older settled steps are paged around it", () => {
  const records = new Map<string, unknown>();
  const run: WorkflowRun = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Parallel delivery",
    status: "running",
    phase: "implementing",
    steps: [],
    stepsBefore: 0,
    revision: 0,
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
  const live = { run, ...livePhases() } as unknown as Live;
  const { store, runner } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    active: new Map([[run.id, live]]),
    o: { secrets: () => [], owner: { lease: { assert() {} } } },
  });
  store.save = () => {};
  store.write = (p: string, value: unknown) => {
    records.set(p, structuredClone(value));
    return {} as never;
  };
  // The first step outlives hundreds of its siblings' steps.
  const long = runner.step(live, "long-task", "implementation");
  const settled: string[] = [];
  for (let i = 0; i < 300; i++) {
    const step = runner.step(live, "sibling", "check");
    step.status = "completed";
    settled.push(step.id);
  }
  expect(run.steps[0].id).toBe(long.id);
  expect(run.steps[0].status).toBe("running");
  expect(run.stepsBefore).toBe(128);
  const page = records.get(`/fixture/runs/${run.id}/pages/0.json`) as {
    steps: { id: string }[];
  };
  expect(page.steps.map((s) => s.id)).toEqual(settled.slice(0, 128));
  expect(run.steps.map((s) => s.id)).toEqual([long.id, ...settled.slice(128)]);
});

it("settleInterrupted clips step previews when recovery notices would push state.json over RECORD_BYTES", () => {
  const id = randomUUID();
  const nearLimit: WorkflowRun = {
    id,
    epoch: randomUUID(),
    goal: "Near-limit interrupted run",
    status: "running",
    phase: "research",
    steps: Array.from({ length: 24 }, (_, i) => ({
      id: `research-${i + 1}-${randomUUID()}`,
      kind: "research" as const,
      status: i === 23 ? ("running" as const) : ("completed" as const),
      text: "",
      exitCode: i === 23 ? null : 0,
      truncated: false,
    })),
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
  // Leave one byte free so recovery must clip regardless of notice wording.
  const room = RECORD_BYTES - Buffer.byteLength(JSON.stringify(nearLimit)) - 1;
  const width = Math.floor(room / nearLimit.steps.length);
  for (const step of nearLimit.steps) step.text = "x".repeat(width);
  nearLimit.steps[0].text += "x".repeat(room % nearLimit.steps.length);
  const initialJson = JSON.stringify(nearLimit);
  expect(Buffer.byteLength(initialJson)).toBe(RECORD_BYTES - 1);
  const records = new Map<string, string>([
    [`/fixture/runs/${id}/state.json`, initialJson],
  ]);
  let written: WorkflowRun | undefined;
  const { store } = createWorkflowStack({
    cwd: "/fixture",
    root: "/fixture",
    o: {
      secrets: () => [],
      owner: { lease: { assert() {} }, quarantine() {} },
      coordination: {
        files: {
          read: (p: string) =>
            records.has(p)
              ? { bytes: Buffer.from(records.get(p) as string) }
              : undefined,
          replace: (
            p: string,
            _expected: unknown,
            body: string,
            max: number,
          ) => {
            expect(Buffer.byteLength(body)).toBeLessThanOrEqual(max);
            records.set(p, body);
            written = JSON.parse(body) as WorkflowRun;
            return { bytes: Buffer.from(body) };
          },
          create: (p: string, body: string, max: number) => {
            expect(Buffer.byteLength(body)).toBeLessThanOrEqual(max);
            records.set(p, body);
            written = JSON.parse(body) as WorkflowRun;
            return { bytes: Buffer.from(body) };
          },
        },
      },
    },
  });
  expect(() => store.settleInterrupted(id)).not.toThrow();
  expect(written?.status).toBe("unknown");
  expect(written?.phase).toBe("finished");
  expect(written?.steps[23].status).toBe("unknown");
  expect(written?.steps.every((s) => Buffer.byteLength(s.text) <= 256)).toBe(
    true,
  );
  expect(written?.notice).toContain("step previews were clipped");
});
