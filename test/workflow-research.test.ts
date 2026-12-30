import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  investigationId,
  recordedInvestigations,
  type WorkflowRun,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { INVESTIGATIONS } from "../src/service/investigations.ts";
import { MAX_PARALLEL_RESEARCH } from "../src/service/workflows/research.ts";
import { Workflows } from "../src/service/workflows.ts";
import type { RunResult } from "../src/task-types.ts";
import { message } from "./helpers/capture-frames.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

const worker = vi.hoisted(() => vi.fn());
vi.mock("../src/subagent-process.ts", async (original) => ({
  ...(await original<typeof import("../src/subagent-process.ts")>()),
  launchWorkflowWorker: worker,
}));
beforeEach(() => worker.mockReset());

// Owner-side research semantics against a stand-in worker launch: which
// questions are asked again, what is recorded and how the run settles. No SDK
// worker, provider or real process runs here.
type Launch = Parameters<
  typeof import("../src/subagent-process.ts").launchWorkflowWorker
>;
const native = (outcome: RunResult["outcome"], exitCode: number | null) => ({
  outcome,
  closure: "direct-child-closed",
  exitCode,
  signal: null,
  durationMs: 1,
  stdin: "delivered",
  final: outcome === "completed" ? "selected" : "missing",
  cleanup: "settled",
  capture: {
    observed: "complete",
    source: "sdk",
    redacted: false,
    omissions: [],
  },
});
/** A worker that answered: its final message is what the step records. */
const answer =
  (text: string) =>
  async (...[, , , options]: Launch): Promise<RunResult> => {
    const id = randomUUID();
    for (const f of message(id, [text])) options?.onFrame?.(f, []);
    options?.onNative?.(native("completed", 0) as never, id);
    return {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      signal: null,
      durationMs: 1,
      text: "",
      output: "",
      truncated: false,
    };
  };
/** A nonzero process exit, optionally with a terminal SDK diagnostic. */
const failedWorker =
  (diagnostic?: Record<string, unknown>) =>
  async (...[, , , options]: Launch): Promise<RunResult> => {
    options?.onNative?.(native("failed", 1) as never, undefined);
    return {
      outcome: "failed",
      closed: true,
      exitCode: 1,
      signal: null,
      durationMs: 1,
      text: "failed; direct child closed",
      output: diagnostic
        ? `${JSON.stringify({
            outcome: "failed",
            cleanupFailures: 0,
            cleanupSettled: true,
            ...diagnostic,
          })}\nSDK worker failed or returned an incomplete result.\n`
        : "",
      truncated: false,
    };
  };
const refusedByProvider = (error: string, retryAttempts: number) =>
  failedWorker({
    stage: "assistant-final",
    class: "model-request-failed",
    terminalStopReason: "error",
    actualResponseStatus: "UNKNOWN",
    retryAttempts,
    error,
  });
function fixture(runtime = fixtureRuntime()) {
  const home = mkdtempSync(join(tmpdir(), "workflow-research-"));
  const cwd = join(home, "project");
  mkdirSync(cwd, { mode: 0o700 });
  // An answer is reused only while a project file it cites reads the same.
  writeFileSync(join(cwd, "notes.md"), "# Notes\n");
  const coordination = new ServiceCoordination(cwd, join(home, "state"));
  coordination.files.directory(coordination.directory, true);
  const epoch = randomUUID();
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const owner = {
    state: "idle" as "idle" | "quarantined",
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      owner.state = "quarantined";
    },
    trackConversation(p: Promise<unknown>) {
      void p.catch(() => {});
    },
    trackConversationProcess(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  };
  const runtimes: (typeof runtime)[] = [];
  const workflows = new Workflows({
    coordination,
    owner,
    gate: new CheckoutGate(owner),
    cwd,
    secrets: () => [],
    models: {
      workerSettings: () => runtime,
      assertCurrent() {},
      prepareTracked: (input: { runtime: typeof runtime }) => {
        runtimes.push(input.runtime);
        return {
          result: Promise.resolve({ status: "prepared", prepared: {} }),
          settled: Promise.resolve(),
        };
      },
    },
    choice: {
      snapshot: () => ({
        version,
        selected: {
          sourceSelectionId: randomUUID(),
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          thinking: "off",
        },
      }),
    },
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  const research = async (questions: string[]): Promise<WorkflowRun> => {
    const id = randomUUID();
    workflows.command(id, epoch, {
      action: "research",
      goal: "Map the project",
      questions,
      model: version,
    });
    await workflows.join(id);
    const view = workflows.view(id);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw Error("run");
    return view.response.run;
  };
  return { workflows, research, owner, runtimes, epoch, version };
}
it("a question whose worker failed is asked once more, alone, and every answer is recorded as it settles", async () => {
  const runtime = fixtureRuntime({
    retry: { maxRetries: 2, maxAgentDelayMs: 5000 },
  });
  const f = fixture(runtime);
  const inFlight = { now: 0, most: 0, second: [] as number[] };
  const crash = failedWorker();
  worker.mockImplementation(async (...call: Launch) => {
    const n = worker.mock.calls.length;
    inFlight.now++;
    inFlight.most = Math.max(inFlight.most, inFlight.now);
    try {
      await setImmediate();
      if (n <= 2) return await crash(...call);
      if (n > 3) inFlight.second.push(inFlight.now);
      return await answer(`Answer ${n}`)(...call);
    } finally {
      inFlight.now--;
    }
  });
  try {
    const run = await f.research(["one", "two", "three"]);
    expect(worker).toHaveBeenCalledTimes(5);
    expect(inFlight.most).toBe(3);
    // Two failed workers get one more attempt each, never together.
    expect(inFlight.second).toEqual([1, 1]);
    expect(run.status).toBe("completed");
    expect(run.notice).toBe("");
    expect(run.steps.map((s) => [s.id.slice(0, 10), s.status])).toEqual([
      ["research-1", "failed"],
      ["research-2", "failed"],
      ["research-3", "completed"],
      ["research-1", "completed"],
      ["research-2", "completed"],
    ]);
    for (const step of run.steps.slice(0, 2)) {
      expect(step).not.toHaveProperty("investigation");
      expect(step.text).toBe("failed; direct child closed");
      expect(f.workflows.investigated(step.childRunId!)).toBe(false);
    }
    expect(recordedInvestigations([run])).toEqual(
      [3, 4, 2].map((i) => run.steps[i].childRunId),
    );
    for (const step of run.steps.slice(2)) {
      expect(step.text).toMatch(/^Answer \d$/u);
      // Named by the step's investigation identity or by the step's own id.
      expect(f.workflows.investigated(step.childRunId as string)).toBe(true);
      expect(f.workflows.investigated(investigationId(step.id) as string)).toBe(
        true,
      );
    }
    expect(f.runtimes).toHaveLength(5);
    for (const prepared of f.runtimes)
      expect(prepared.settings.retry).toEqual(runtime.settings.retry);
  } finally {
    f.workflows.closeHistory();
  }
});

it("an answered question survives its sibling failing twice; the run completes and says what is missing", async () => {
  const f = fixture();
  worker
    .mockImplementationOnce(failedWorker())
    .mockImplementationOnce(answer("The second answer, from notes.md"))
    .mockImplementation(failedWorker());
  try {
    const run = await f.research(["first", "second"]);
    // Asked twice, never a third time.
    expect(worker).toHaveBeenCalledTimes(3);
    expect(run.status).toBe("completed");
    expect(run.notice).toBe(
      "1 of 2 questions were answered.\nQuestion 1 was not answered (2 attempts): failed; direct child closed",
    );
    const answered = run.steps.filter((s) => s.status === "completed");
    expect(answered).toHaveLength(1);
    expect(recordedInvestigations([run])).toEqual([answered[0].childRunId]);
    expect(f.workflows.investigated(answered[0].childRunId as string)).toBe(
      true,
    );
    // The same question is now answered from its record: no worker.
    worker.mockClear();
    worker.mockImplementation(answer("unused"));
    const again = await f.research(["second"]);
    expect(worker).not.toHaveBeenCalled();
    expect(again.status).toBe("completed");
    expect(again.steps[0].text).toContain("The second answer");
    expect(
      f.workflows.investigated(investigationId(again.steps[0].id) as string),
    ).toBe(true);
  } finally {
    f.workflows.closeHistory();
  }
});

it("an exhausted rate limit keeps the provider evidence and sibling answer without a fresh worker budget", async () => {
  const f = fixture(fixtureRuntime({ retry: { maxRetries: 2 } }));
  const reason = "429 Too Many Requests: concurrency limit reached";
  worker
    .mockImplementationOnce(refusedByProvider(reason, 2))
    .mockImplementation(answer("Observation in notes.md"));
  try {
    const run = await f.research(["rate limited", "usable"]);
    expect(worker).toHaveBeenCalledTimes(2);
    expect(run.status).toBe("completed");
    const [failed, answered] = run.steps;
    expect(failed.status).toBe("failed");
    expect(failed.text).toBe(
      `The model request failed and automatic retries did not recover it.\nProvider: ${reason} (2 automatic retries)`,
    );
    expect(run.notice).toBe(
      `1 of 2 questions were answered.\nQuestion 1 was not answered (1 attempt): ${failed.text.replace("\n", " ")}`,
    );
    expect(failed).not.toHaveProperty("investigation");
    expect(recordedInvestigations([run])).toEqual([answered.childRunId]);
    expect(
      f.workflows.investigationSummary(answered.childRunId!),
    ).toMatchObject({ answer: "Observation in notes.md" });
    const detail = f.workflows.detail(run.id, failed.id);
    expect(detail.kind).toBe("file");
    if (detail.kind === "file")
      expect(JSON.parse(detail.text).result.output).toContain(reason);
  } finally {
    f.workflows.closeHistory();
  }
});

it.each([
  { enabled: false, maxRetries: 3 },
  { enabled: true, maxRetries: 0 },
])(
  "disabled retries ($enabled, $maxRetries) prevent both process and model reasks",
  async (retry) => {
    const f = fixture(fixtureRuntime({ retry }));
    worker
      .mockImplementationOnce(failedWorker())
      .mockImplementation(refusedByProvider("429 rate limited", 0));
    try {
      const run = await f.research(["worker failure", "model failure"]);
      expect(worker).toHaveBeenCalledTimes(2);
      expect(run.status).toBe("failed");
      expect(run.notice).toContain("Question 1 was not answered (1 attempt)");
      expect(run.notice).toContain("Question 2 was not answered (1 attempt)");
      expect(run.notice).toContain("429 rate limited (0 automatic retries)");
      expect(recordedInvestigations([run])).toEqual([]);
    } finally {
      f.workflows.closeHistory();
    }
  },
);

it("cache hits point to the original observation, not a newly dated copy of its preview", async () => {
  const f = fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  worker.mockImplementation(answer("Observation in notes.md"));
  try {
    const original = await f.research(["cached"]);
    const id = original.steps[0].childRunId!;
    expect(original.steps[0].investigation).toBe(id);
    clock.mockReturnValue(now + INVESTIGATIONS.reuseMs - 1);
    const hit = await f.research(["cached"]);
    const alias = investigationId(hit.steps[0].id)!;
    expect(worker).toHaveBeenCalledTimes(1);
    expect(hit.steps[0]).not.toHaveProperty("childRunId");
    expect(alias).not.toBe(id);
    expect(hit.steps[0].investigation).toBe(id);
    expect(recordedInvestigations([original, hit, hit])).toEqual([id]);
    expect(f.workflows.investigationSummary(alias)).toMatchObject({
      answer: "Observation in notes.md",
      observedAt: now,
    });
    clock.mockReturnValue(now + INVESTIGATIONS.reuseMs + 1);
    expect(f.workflows.investigationSummary(alias)).not.toHaveProperty(
      "answer",
    );
  } finally {
    clock.mockRestore();
    f.workflows.closeHistory();
  }
});

it("publication refuses an explicit unknown UUID even one character from its own recorded answer", async () => {
  const f = fixture();
  worker.mockImplementation(answer("Observation in notes.md"));
  try {
    const current = recordedInvestigations([await f.research(["fact"])]);
    const [id] = current;
    const typo = `${id.startsWith("0") ? "1" : "0"}${id.slice(1)}`;
    expect(investigationId(typo)).toBe(typo);
    expect(() =>
      f.workflows.command(randomUUID(), f.epoch, {
        action: "deliver",
        plan: workflowPlanInput(
          { ...plan(), investigations: [id, typo] },
          { current },
        ),
        model: f.version,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "invalid",
        detail: `investigations[1]: "${typo}" is not a recorded investigation in this project`,
      }),
    );
  } finally {
    f.workflows.closeHistory();
  }
});

it("a real answer beyond a display-sized whitespace prefix stays usable and reusable", async () => {
  const f = fixture();
  worker.mockImplementation(answer(`${" ".repeat(18432)}Evidence: notes.md`));
  try {
    const run = await f.research(["tail"]);
    expect(run.status).toBe("completed");
    expect(
      f.workflows.investigationSummary(run.steps[0].childRunId!),
    ).toMatchObject({
      answer: "Evidence: notes.md",
      sources: [{ path: "notes.md", digest: expect.any(String) }],
    });
    const reuse = await f.research(["tail"]);
    expect(reuse.status).toBe("completed");
    expect(worker).toHaveBeenCalledTimes(1);
  } finally {
    f.workflows.closeHistory();
  }
});

it("a zero exit with only whitespace yields no reusable evidence or retry", async () => {
  const f = fixture();
  worker.mockImplementation(answer(" ".repeat(18000)));
  try {
    const run = await f.research(["empty"]);
    expect(run.status).toBe("failed");
    expect(run.steps[0]).toMatchObject({
      status: "failed",
      exitCode: 0,
      text: "Research worker returned no usable answer.",
    });
    expect(run.steps[0]).not.toHaveProperty("investigation");
    expect(recordedInvestigations([run])).toEqual([]);
    const saved = f.workflows.detail(run.id, run.steps[0].id);
    expect(saved.kind).toBe("file");
    if (saved.kind === "file")
      expect(JSON.parse(saved.text).result).toMatchObject({
        outcome: "completed",
        closed: true,
        exitCode: 0,
      });
    expect(run.notice).toContain(
      "Question 1 was not answered (1 attempt): no usable answer",
    );
    expect(worker).toHaveBeenCalledTimes(1);
    expect(f.workflows.investigated(run.steps[0].childRunId!)).toBe(false);
  } finally {
    f.workflows.closeHistory();
  }
});

it("a run with no answer at all fails, and an unknown or timed-out worker is never asked again", async () => {
  const f = fixture();
  worker
    .mockImplementationOnce(refusedByProvider("400 invalid request", 0))
    .mockImplementation(
      failedWorker({
        stage: "auth-model",
        class: "owner-auth-refused",
        error: "Authentication refused",
      }),
    );
  try {
    const failed = await f.research(["first", "second"]);
    expect(worker).toHaveBeenCalledTimes(2);
    expect(failed.status).toBe("failed");
    expect(failed.notice).toContain("Question 1 was not answered (1 attempt)");
    expect(failed.notice).toContain("400 invalid request");
    expect(failed.notice).toContain("Question 2 was not answered (1 attempt)");
    expect(failed.notice).toContain("Authentication refused");
    worker.mockReset();
    worker.mockImplementation(async (...[, , , options]: Launch) => {
      options?.onNative?.(native("timeout", null) as never, undefined);
      return {
        outcome: "timeout",
        closed: true,
        exitCode: null,
        signal: "SIGTERM",
        durationMs: 1,
        text: "fixture timeout",
        output: "",
        truncated: false,
      } as RunResult;
    });
    const timedOut = await f.research(["third"]);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(timedOut.status).toBe("timeout");
    worker.mockClear();
    worker.mockImplementationOnce(answer("A fact from notes.md"));
    const mixed = await f.research(["usable", "timeout"]);
    expect(mixed.status).toBe("completed");
    expect(mixed.notice).toContain("Question 2 was not answered (1 attempt)");
    expect(worker).toHaveBeenCalledTimes(2);
  } finally {
    f.workflows.closeHistory();
  }
});

it.each(["canceled", "unknown"] as const)(
  "a %s worker is not asked again",
  async (outcome) => {
    const f = fixture();
    worker.mockImplementation(async (...[, , , options]: Launch) => {
      const closed = outcome === "canceled";
      options?.onNative?.(
        {
          ...native(outcome, null),
          closure: closed ? "direct-child-closed" : "unconfirmed",
          cleanup: closed ? "settled" : "unconfirmed",
        } as never,
        undefined,
      );
      return {
        outcome,
        closed,
        exitCode: null,
        signal: null,
        durationMs: 1,
        text: outcome,
        output: "",
        truncated: false,
      } satisfies RunResult;
    });
    try {
      const run = await f.research(["unanswered"]);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(run.status).toBe(outcome);
      expect(recordedInvestigations([run])).toEqual([]);
    } finally {
      f.workflows.closeHistory();
    }
  },
);

it("research bounds concurrent workers to MAX_PARALLEL_RESEARCH while completing all questions", async () => {
  const f = fixture();
  const inFlight = { now: 0, most: 0 };
  let calls = 0;
  worker.mockImplementation(async (...call: Launch) => {
    const n = ++calls;
    inFlight.now++;
    inFlight.most = Math.max(inFlight.most, inFlight.now);
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return await answer(`Bounded answer ${n} from notes.md`)(...call);
    } finally {
      inFlight.now--;
    }
  });
  try {
    const questions = Array.from({ length: 7 }, (_, i) => `Q${i + 1}`);
    const run = await f.research(questions);
    expect(run.status).toBe("completed");
    expect(worker).toHaveBeenCalledTimes(7);
    expect(inFlight.most).toBe(MAX_PARALLEL_RESEARCH);
    expect(run.steps.filter((s) => s.status === "completed")).toHaveLength(7);
  } finally {
    f.workflows.closeHistory();
  }
});

it("32 large research answers keep state.json within RECORD_BYTES while retaining full results", async () => {
  const f = fixture();
  const longBody = `See notes.md\n${"a".repeat(15000)} TAIL-MARKER`;
  worker.mockImplementation(answer(longBody));
  try {
    const questions = Array.from({ length: 32 }, (_, i) => `Large ${i + 1}`);
    const run = await f.research(questions);
    expect(run.status).toBe("completed");
    expect(run.steps).toHaveLength(32);
    expect(Buffer.byteLength(JSON.stringify(run))).toBeLessThan(384 * 1024);
    expect(run.steps[0].truncated).toBe(true);
    expect(Buffer.byteLength(run.steps[0].text)).toBeLessThanOrEqual(4096);
    const detail = f.workflows.detail(run.id, run.steps[0].id);
    expect(detail.kind).toBe("file");
    if (detail.kind === "file") expect(detail.text).toContain("TAIL-MARKER");
  } finally {
    f.workflows.closeHistory();
  }
});

it("subdirectory research isolates cache keys, normalizes citations, and reports custom relativeToolRoot", async () => {
  const home = realpathSync(
    mkdtempSync(join(tmpdir(), "workflow-research-sub-")),
  );
  const cwd = join(home, "project");
  const subA = join(cwd, "apps", "a");
  const subB = join(cwd, "apps", "b");
  mkdirSync(subA, { recursive: true, mode: 0o700 });
  mkdirSync(subB, { recursive: true, mode: 0o700 });
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(subA, "entry.ts"), "export const a = 1;\n");
  writeFileSync(join(subB, "entry.ts"), "export const b = 2;\n");
  const coordination = new ServiceCoordination(cwd, join(home, "state"));
  coordination.files.directory(coordination.directory, true);
  const epoch = randomUUID();
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  let activeCwd = subA;
  const instructionsSeen: string[] = [];
  const promptsSeen: string[] = [];
  const owner = {
    state: "idle" as "idle" | "quarantined",
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      owner.state = "quarantined";
    },
    trackConversation(p: Promise<unknown>) {
      void p.catch(() => {});
    },
    trackConversationProcess(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  };
  const workflows = new Workflows({
    coordination,
    owner,
    gate: new CheckoutGate(owner),
    cwd,
    secrets: () => [],
    contexts: {
      capture: () => ({
        cwd: activeCwd,
        checkoutRoot: cwd,
        version,
        model: {
          sourceSelectionId: randomUUID(),
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          thinking: "off",
        },
      }),
    },
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
      prepareTracked: (input: {
        request: { instructions: string; prompt?: string };
      }) => {
        instructionsSeen.push(input.request.instructions);
        promptsSeen.push(input.request.prompt ?? "");
        return {
          result: Promise.resolve({ status: "prepared", prepared: {} }),
          settled: Promise.resolve(),
        };
      },
    },
    choice: {
      snapshot: () => ({
        version,
        selected: {
          sourceSelectionId: randomUUID(),
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          thinking: "off",
        },
      }),
    },
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  const runResearch = async (roots?: string[]) => {
    const id = randomUUID();
    workflows.command(id, epoch, {
      action: "research",
      goal: "Inspect entry",
      questions: ["What does entry export?"],
      ...(roots ? { roots } : {}),
      model: version,
    });
    await workflows.join(id);
    const view = workflows.view(id);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw Error("run");
    return view.response.run;
  };
  worker.mockImplementation(async (...call: Launch) =>
    answer(`Found in entry.ts inside ${activeCwd}`)(...call),
  );
  try {
    const runA = await runResearch();
    expect(worker).toHaveBeenCalledTimes(1);
    const invA = workflows.investigationSummary(
      runA.steps[0].childRunId as string,
    );
    expect("sources" in invA ? invA.sources?.map((s) => s.path) : []).toEqual([
      "apps/a/entry.ts",
    ]);
    // Same question from apps/b must NOT collide with apps/a's cached answer.
    activeCwd = subB;
    const runB = await runResearch();
    expect(worker).toHaveBeenCalledTimes(2);
    const invB = workflows.investigationSummary(
      runB.steps[0].childRunId as string,
    );
    expect("sources" in invB ? invB.sources?.map((s) => s.path) : []).toEqual([
      "apps/b/entry.ts",
    ]);
    // Same question from checkout root targeting apps/a reuses apps/a's record.
    activeCwd = cwd;
    const reused = await runResearch(["apps/a"]);
    expect(worker).toHaveBeenCalledTimes(2);
    expect(reused.steps[0].text).toContain("Reused recorded investigation");
    // Custom roots different from runCwd expose relativeToolRoot in placement.
    worker.mockClear();
    instructionsSeen.length = 0;
    promptsSeen.length = 0;
    const customId = randomUUID();
    workflows.command(customId, epoch, {
      action: "research",
      goal: "Inspect apps/a",
      questions: ["Different question for placement check"],
      roots: ["apps/a", "apps/b"],
      model: version,
    });
    await workflows.join(customId);
    expect(instructionsSeen[0]).toContain('"relativeToolRoot":"apps/a"');
    expect(instructionsSeen[0]).toContain(
      "Readonly tools resolve relative paths from relativeToolRoot",
    );
    expect(promptsSeen[0]).toContain(
      "do NOT paste long verbatim source-code dumps",
    );
  } finally {
    workflows.closeHistory();
  }
});
