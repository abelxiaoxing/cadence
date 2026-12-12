/** Fast owner-loop regression: no service, SDK subprocess, provider or Git process. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan, sampleTasks } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

vi.mock("../src/service/workflow-git.ts", async (original) => {
  const actual =
    await original<typeof import("../src/service/workflow-git.ts")>();
  return {
    ...actual,
    workingSnapshot: async (cwd: string, scope: string[]) => ({
      git: false,
      paths: new Map(
        scope
          .filter((p) => existsSync(join(cwd, p)))
          .map((p) => [p, readFileSync(join(cwd, p), "utf8")]),
      ),
    }),
    sourceIdentityAsync: async () => "known-source-state",
  };
});
it("one admitted delivery recovers implement failure, preserves partial work, learns and verifies without user Send", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cadence-delivery-"));
  const definition = plan();
  definition.delivery = "working-copy";
  const tasks = sampleTasks().slice(0, 1);
  definition.documents = ["knowledge.md"];
  definition.acceptanceKind = "command";
  const records = new Map<string, unknown>();
  const phases: string[] = [];
  let implementations = 0,
    checks = 0,
    cleanups = 0;
  const proposal = {
    plan: definition,
    digest: "d".repeat(64),
    model: {},
  } as unknown as WorkflowProposal;
  const live = {
    execution: { cwd },
    environment: { forWorkspace: () => ({ TMPDIR: tmpdir() }) },
    abort: new AbortController(),
    proposal,
    delivered: new Set<string>(),
    notes: [] as string[],
    ...livePhases({
      routing: {
        planned: {
          tasks,
          documents: [],
          supportingReads: [],
          required: [null, "a"].map((task) => ({
            task,
            expectation: "output",
            check: "outputs",
            inputs: [],
          })),
        },
      },
    }),
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      goal: definition.goal,
      status: "running",
      phase: "implementing",
      scope: ["a.txt"],
      steps: [],
      revision: 0,
    },
  } as unknown as Live;
  const { workflows, store, runner } = createWorkflowStack({
    cwd,
    root: cwd,
    o: {
      owner: { state: "idle", lease: { assert() {} } },
      secrets: () => [],
      coordination: {
        files: {
          read: (path: string) =>
            records.has(path)
              ? { bytes: Buffer.from(JSON.stringify(records.get(path))) }
              : undefined,
          create: (path: string, body: string) => {
            records.set(path, body.startsWith("{") ? JSON.parse(body) : body);
          },
          replace: (path: string, _expected: unknown, body: string) => {
            records.set(path, body.startsWith("{") ? JSON.parse(body) : body);
          },
        },
      },
    },
  });
  store.assertRunning = () => {
    if (live.abort.signal.aborted) throw new Error("canceled");
  };
  store.save = () => {
    phases.push(live.run.phase);
  };
  store.write = (path: string, value: unknown) => {
    records.set(path, value);
    return { bytes: Buffer.from(JSON.stringify(value)) } as never;
  };
  // Start with the controlled post-planning route above.
  workflows.planner.planRoute = vi.fn(async () => {});
  const setup = vi.fn(async () => {});
  runner.setup = setup;
  runner.check = async (_live, _cwd, _check, title, process) => {
    checks++;
    const step = runner.step(live, title, "check");
    if (process) store.recordProcess(live, step, process);
    const failed = implementations === 1;
    const result = {
      outcome: failed ? ("failed" as const) : ("completed" as const),
      closed: true,
      exitCode: failed ? 1 : 0,
      text: "",
      output: "real fixture check evidence",
      durationMs: 1,
      truncated: false,
      signal: null,
    };
    runner.finishStep(live, step, result);
    return { result, step };
  };
  runner.worker = async (
    _live,
    _cwd,
    id,
    prompt,
    readonly,
    _version,
    _roots,
    kind,
  ) => {
    const step = runner.step(live, id, kind ?? "implementation", randomUUID());
    let text: string,
      report: {
        status: "completed" | "partial" | "blocked";
        summary: string;
      } | null = null;
    if (kind === "diagnosis") {
      const failed = live.run.steps.find((s: { status: string }) =>
        ["failed", "partial", "blocked"].includes(s.status),
      )! as { id: string };
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("preserved");
      text = JSON.stringify({
        action: "continue",
        cause: "report after partial output",
        evidence: [failed.id],
        strategy: "finish the missing assignment using preserved output",
        work: [],
      });
      expect(prompt).toContain("native facts");
    } else if (kind === "knowledge") {
      expect(prompt).toContain("Behavior check evidence");
      writeFileSync(
        join(cwd, "knowledge.md"),
        "Verified fixture fact, with test reference.",
      );
      report = {
        status: "completed",
        summary: "Updated existing topic using evidence",
      };
      text = JSON.stringify(report);
    } else if (kind === "quality") {
      cleanups++;
      report = { status: "completed", summary: "No cleanup edits" };
      text = JSON.stringify(report);
    } else {
      expect(readonly).toBe(false);
      implementations++;
      writeFileSync(join(cwd, "a.txt"), "preserved");
      report =
        implementations === 1
          ? {
              status: "blocked",
              summary: "Partial output retained; remaining behavior needed",
            }
          : {
              status: "completed",
              summary: "Remaining behavior implemented",
            };
      text = JSON.stringify(report);
    }
    const result = {
      outcome: "completed" as const,
      closed: true,
      exitCode: 0,
      text,
      output: "",
      durationMs: 1,
      truncated: false,
      signal: null,
    };
    runner.finishStep(live, step, result);
    return { result, step, report };
  };
  await workflows.implement(live, proposal);
  expect(implementations).toBe(2);
  expect(live.run.revision).toBe(1);
  expect(phases).toContain("recovering");
  expect(phases).toContain("learning");
  expect(checks).toBe(5);
  expect(cleanups).toBe(1);
  expect(live.run.steps.some((s) => s.kind === "review")).toBe(false);
  expect(readFileSync(join(cwd, "knowledge.md"), "utf8")).toContain("Verified");
  expect(setup).toHaveBeenCalledTimes(2); // candidate, then per-worktree preparation
  expect([...records.keys()].some((p) => p.endsWith("report.json"))).toBe(true);
  expect([...records.keys()].some((p) => p.includes("revisions/1.json"))).toBe(
    true,
  );
  expect(
    live.run.steps.some((s: { status: string }) => s.status === "blocked"),
  ).toBe(true);
});
