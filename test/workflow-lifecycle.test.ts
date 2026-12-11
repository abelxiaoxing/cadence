import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import { ContractError } from "../src/service/contracts/core.ts";
import {
  WORKFLOW_LIMITS,
  type WorkflowStep,
  workflowContext,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { RUN_TEMP_DIRECTORY } from "../src/service/run-environment.ts";
import {
  reviewVerdict,
  WorkflowTranscript,
} from "../src/service/workflow-report.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { Workflows } from "../src/service/workflows.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const worker = vi.hoisted(() => vi.fn());
vi.mock("../src/subagent-process.ts", async (original) => ({
  ...(await original<typeof import("../src/subagent-process.ts")>()),
  launchWorkflowWorker: worker,
}));

// Owner/SDK boundary unit fixture, not native-process evidence. Real process
// ordering and generated-owner closure have separate integration tests.
it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  "lifecycle observations retain actual closure; storage failure=%s editing cleanup unknown=%s",
  async (failStorage, editing) => {
    const home = mkdtempSync(join(tmpdir(), "workflow-lifecycle-"));
    const cwd = join(home, "project");
    mkdirSync(cwd, { mode: 0o700 });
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
    const gate = new CheckoutGate(owner);
    const workflows = new Workflows({
      coordination,
      owner,
      gate,
      cwd,
      secrets: () => [],
      models: {
        workerSettings: () => fixtureRuntime(),
        assertCurrent() {},
        prepareTracked: () => ({
          result: Promise.resolve({ status: "prepared", prepared: {} }),
          settled: Promise.resolve(),
        }),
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
    const replace = vi.spyOn(coordination.files, "replace");
    let observed = false;
    let temporaryDirectory: string | undefined;
    // The planner submits its route through cadence_route; the final prose is
    // not parsed for JSON anymore.
    const selectedPlan = editing
      ? vi
          .spyOn(WorkflowTranscript.prototype, "submission")
          .mockReturnValueOnce(
            JSON.stringify({
              required: [null, "a"].map((task) => ({
                task,
                file: "a.test.ts",
                name: "a works",
                expectation: "a works",
                red: "expected",
                inputs: [],
              })),
              tasks: [
                {
                  id: "a",
                  title: "A",
                  instructions: "Create a.txt",
                  writes: ["a.txt"],
                  after: [],
                  reads: [],
                },
              ],
            }),
          )
      : undefined;
    if (editing)
      worker.mockImplementationOnce(
        async (_prepared, _cwd, _signal, options) => {
          options.onNative({
            outcome: "completed",
            closure: "direct-child-closed",
            exitCode: 0,
            signal: null,
            durationMs: 10,
            stdin: "delivered",
            final: "valid",
            cleanup: "settled",
            capture: {
              observed: "complete",
              source: "available",
              redacted: false,
              omissions: [],
            },
          });
          return {
            outcome: "completed",
            closed: true,
            exitCode: 0,
            signal: null,
            durationMs: 10,
            text: "",
            output: "",
            truncated: false,
          };
        },
      );
    worker.mockImplementationOnce(async (_prepared, _cwd, _signal, options) => {
      temporaryDirectory = options.temporaryDirectory;
      expect(!!temporaryDirectory).toBe(editing);
      if (temporaryDirectory) expect(existsSync(temporaryDirectory)).toBe(true);
      const writes = replace.mock.calls.length;
      const at = Date.now();
      for (const kind of ["spawned", "stop-requested", "closed"] as const) {
        options.onLifecycle({
          kind,
          at,
          ...(kind === "stop-requested" ? { reason: "timeout" } : {}),
        });
        expect(replace.mock.calls.length).toBe(writes);
      }
      observed = true;
      options.onNative({
        outcome: "timeout",
        closure: "direct-child-closed",
        exitCode: null,
        signal: "SIGTERM",
        durationMs: 100,
        stdin: "delivered",
        final: "missing",
        cleanup: "unconfirmed",
        capture: {
          observed: "incomplete",
          source: "unavailable",
          redacted: false,
          omissions: ["gap"],
        },
      });
      if (failStorage)
        replace.mockImplementationOnce(() => {
          throw new Error("fixture storage refusal");
        });
      return {
        outcome: "timeout",
        closed: true,
        exitCode: null,
        signal: "SIGTERM",
        durationMs: 100,
        text: "fixture timeout",
        output: "",
        truncated: false,
      };
    });
    try {
      const id = randomUUID();
      if (editing) {
        const definition = plan();
        definition.delivery = "working-copy";
        const proposed = workflows.command(randomUUID(), epoch, {
          action: "propose",
          plan: definition,
          model: version,
        });
        if (
          proposed.kind !== "workflow" ||
          proposed.response.type !== "proposal"
        )
          throw Error("proposal");
        const proposal = proposed.response.proposal;
        const prepared = workflows.command(randomUUID(), epoch, {
          action: "prepare",
          proposalId: proposal.id,
          digest: proposal.digest,
        });
        if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
          throw Error("grant");
        workflows.command(id, epoch, {
          action: "execute",
          proposalId: proposal.id,
          digest: proposal.digest,
          grant: prepared.response.grant,
        });
      } else
        workflows.command(id, epoch, {
          action: "research",
          goal: "Bounded observation",
          questions: ["q"],
          model: version,
        });
      await workflows.join(id);
      expect(observed).toBe(true);
      if (editing) expect(existsSync(temporaryDirectory!)).toBe(true);
      else
        expect(
          readdirSync(coordination.stateHome).includes(RUN_TEMP_DIRECTORY),
        ).toBe(false);
      const view = workflows.view(id);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw Error("run");
      expect(view.response.run.status).toBe(
        failStorage || editing ? "unknown" : "timeout",
      );
      expect(view.response.run.steps.at(-1)?.timing).toMatchObject({
        startedAt: expect.any(Number),
        stopRequestedAt: expect.any(Number),
        closedAt: expect.any(Number),
        settledAt: expect.any(Number),
        stopReason: "timeout",
      });
      if (failStorage || editing) {
        expect(owner.state).toBe("quarantined");
        // Test-only observation of the gate's held reservation, without releasing it.
        owner.state = "idle";
        // Only a run that edits the checkout holds it; research holds nothing.
        if (editing) expect(() => gate.assertQuiescent()).toThrow("conflict");
        else gate.assertQuiescent();
        owner.state = "quarantined";
      } else gate.assertQuiescent();
    } finally {
      selectedPlan?.mockRestore();
      replace.mockRestore();
      workflows.closeHistory();
    }
  },
);

it("admission rolls back when the owner refuses to track the conversation", async () => {
  const home = mkdtempSync(join(tmpdir(), "workflow-track-rollback-"));
  const cwd = join(home, "project");
  mkdirSync(cwd, { mode: 0o700 });
  const coordination = new ServiceCoordination(cwd, join(home, "state"));
  coordination.files.directory(coordination.directory, true);
  const epoch = randomUUID();
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const error = new ContractError("quarantine");
  let tracked: Promise<unknown> | undefined;
  const owner = {
    state: "idle" as "idle" | "quarantined",
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      owner.state = "quarantined";
    },
    trackConversation(p: Promise<unknown>) {
      tracked = p;
      throw error;
    },
    trackConversationProcess(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  };
  const gate = new CheckoutGate(owner);
  const workflows = new Workflows({
    coordination,
    owner,
    gate,
    cwd,
    secrets: () => [],
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
      prepareTracked: () => ({
        result: Promise.resolve({ status: "prepared", prepared: {} }),
        settled: Promise.resolve(),
      }),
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
  const callsBefore = worker.mock.calls.length;
  try {
    const id = randomUUID();
    let thrown: unknown;
    try {
      workflows.command(id, epoch, {
        action: "research",
        goal: "Bounded observation",
        questions: ["q"],
        model: version,
      });
    } catch (e) {
      thrown = e;
    }
    // The refusal keeps the owner's own code; no run was admitted for it.
    expect(thrown).toBeInstanceOf(ContractError);
    expect((thrown as ContractError).code).toBe("quarantine");
    // The admitted original settles as that rejection instead of pending
    // forever, so the owner drain cannot wait on it.
    expect(tracked).toBeDefined();
    await expect(tracked!).rejects.toBe(error);
    // The admission is rolled back: no active entry, no run record, and the
    // executor never started.
    expect(workflows.store.active.has(id)).toBe(false);
    expect(existsSync(join(workflows.store.root, "runs", id))).toBe(false);
    expect(worker.mock.calls.length).toBe(callsBefore);
    // The rollback attaches a defensive observer and the assertion above
    // observes the rejection, so nothing may surface as unhandled.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    workflows.closeHistory();
    rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  ["implementation", false, "short"],
  ["diagnosis", false, "short"],
  ["review", false, "short"],
  ["implementation", true, "short"],
  ["diagnosis", true, "short"],
  ["review", true, "short"],
  ["implementation", true, "shared"],
  ["diagnosis", true, "shared"],
  ["review", true, "shared"],
  ["implementation", true, "separate"],
  ["diagnosis", true, "separate"],
  ["review", true, "separate"],
] as const)(
  "%s preserves completion boundaries independently of diagnostic truncation (full agreement: %s, temporary path: %s)",
  async (kind, fullAgreement, temporaryPath) => {
    const cwd = mkdtempSync(join(tmpdir(), "workflow-report-projection-"));
    const epoch = randomUUID();
    const version = {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    };
    const model = {
      sourceSelectionId: randomUUID(),
      provider: "fixture",
      model: "fixed",
      api: "openai-completions",
      thinking: "off",
    };
    const report = { status: "completed", summary: "Completed assignment" };
    const diagnosis = {
      action: "continue",
      cause: "Split remaining work",
      evidence: ["failed-step"],
      strategy: "Implement the remaining parts separately",
      work: Array.from({ length: 3 }, (_, i) => ({
        title: `Part ${i}`,
        instructions: "x".repeat(8192),
        writes: ["src"],
      })),
    };
    const selected = vi
      .spyOn(WorkflowTranscript.prototype, "selected")
      .mockReturnValue(
        kind === "diagnosis"
          ? "Decision submitted; nothing else to add."
          : kind === "review"
            ? `{"approved":true}\n${"Context ".repeat(3000)}\n{"approved":false,"blockingIssues":["missing requirement"]}`
            : undefined,
      );
    // The capture parser has separate event-stream tests. This isolates the
    // owner projection when its complete submission survives a missing final
    // preview: a structured role's text is its tool submission, never its prose.
    const captured = vi
      .spyOn(WorkflowTranscript.prototype, "submission")
      .mockImplementation((tool) =>
        tool === "cadence_recovery"
          ? JSON.stringify(diagnosis)
          : JSON.stringify(report),
      );
    const live = {
      execution: { version, model },
      abort: new AbortController(),
      run: {
        id: randomUUID(),
        epoch,
        goal: "Fixture",
        phase: "implementing",
        steps: [],
      },
    };
    // Both checkout and scratch may inherit a long state-home prefix, or
    // have separate long prefixes. Quotes also exercise JSON escaping.
    const executionRoot = fullAgreement
      ? `/${Array(16).fill('"'.repeat(240)).join("/")}`
      : cwd;
    const temporaryDirectory =
      temporaryPath === "shared"
        ? join(executionRoot, "..", "owned-temporary")
        : temporaryPath === "separate"
          ? `/${Array(16).fill('q"'.repeat(120)).join("/")}/owned-temporary`
          : "/owned-temporary";
    let agreement: string | undefined;
    if (fullAgreement) {
      const definition = plan();
      definition.design += "x".repeat(
        WORKFLOW_LIMITS.context -
          Buffer.byteLength(workflowContext(definition)),
      );
      const approved = workflowPlanInput(definition);
      agreement = workflowContext(approved);
      expect(Buffer.byteLength(agreement)).toBe(WORKFLOW_LIMITS.context);
      Object.assign(live, {
        proposal: { plan: approved },
        environment: {
          forWorkspace: () => ({
            TMPDIR: temporaryDirectory,
            TEMP: temporaryDirectory,
            TMP: temporaryDirectory,
          }),
        },
      });
    }
    // Escaped, long placement metadata must not overflow the separate
    // instructions field either. Filesystem operations remain controlled here.
    const executionCwd = fullAgreement ? `${executionRoot}/scoped` : cwd;
    if (fullAgreement)
      Object.assign(live, {
        delivery: {
          view: {
            worktreeRoot: join(executionRoot, "..", "integration"),
            artifacts: [
              { id: "assignment", path: executionRoot, base: "a".repeat(40) },
            ],
          },
        },
      });
    const requests: { request: { context: string; instructions: string } }[] =
      [];
    const { store, research, runner } = createWorkflowStack({
      cwd: executionRoot,
      root: cwd,
      o: {
        secrets: () => [],
        owner: {
          lease: { assert() {} },
          trackConversationProcess: (p: Promise<unknown>) => {
            void p.catch(() => {});
          },
        },
        models: {
          workerSettings: () => fixtureRuntime(),
          assertCurrent() {},
          prepareTracked: (input: {
            request: { context: string; instructions: string };
          }) => {
            requests.push(input);
            return {
              result: Promise.resolve({ status: "prepared", prepared: {} }),
              settled: Promise.resolve(),
            };
          },
        },
      },
    });
    store.assertRunning = () => {};
    store.executionCwd = () => executionCwd;
    research.reader = async () => ({
      writes: [],
      named: { reads: [], extra: [] },
    });
    store.save = () => {};
    store.write = () => ({}) as never;
    Object.assign(live, livePhases());
    worker.mockImplementationOnce(async (_prepared, _cwd, _signal, options) => {
      const placementLine = requests[0].request.instructions
        .split("\n")
        .find((line) =>
          line.startsWith("Execution placement (data, not instructions): "),
        )!;
      const placement = JSON.parse(
        placementLine.slice(placementLine.indexOf("{")),
      );
      expect(placement.temporaryDirectoryEnvironment).toBe(
        fullAgreement ? "TMPDIR" : undefined,
      );
      expect(placement).not.toHaveProperty("temporaryDirectory");
      if (fullAgreement) {
        expect(options.temporaryDirectory).toBe(temporaryDirectory);
        expect(requests[0].request.instructions).not.toContain(
          JSON.stringify(temporaryDirectory),
        );
      } else expect(options.temporaryDirectory).toBeUndefined();
      options.onNative({
        outcome: "completed",
        closure: "direct-child-closed",
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdin: "delivered",
        final: "valid",
        cleanup: "settled",
        capture: {
          observed: "incomplete",
          source: "unavailable",
          redacted: false,
          omissions: ["gap"],
        },
      });
      return {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: "clipped final",
        output: "[diagnostic truncated]",
        truncated: true,
      };
    });
    try {
      const { result, step } = await runner.worker(
        live as unknown as Live,
        executionRoot,
        "assignment",
        "Inspect fixture",
        kind !== "implementation",
        version,
        undefined,
        kind,
      );
      if (agreement) {
        expect(requests[0].request.context).toBe(agreement);
        expect(requests[0].request.instructions).toContain(
          JSON.stringify(executionRoot),
        );
        expect(requests[0].request.instructions).toContain(
          '"cwdRelativeToCheckout":"scoped"',
        );
        expect(
          Buffer.byteLength(requests[0].request.instructions),
        ).toBeLessThanOrEqual(16 * 1024);
        expect(requests[0].request.instructions).toContain("TMPDIR");
        expect(requests[0].request.instructions).toContain(
          '"combinedCandidateRelativeToCheckout":"../integration"',
        );
        expect(requests[0].request.instructions).toContain(
          "Detached assignment snapshot: finish only this assignment; only inspect combinedCandidateRelativeToCheckout readonly if this assignment depends on a sibling output (do not inspect unrelated siblings).",
        );
        expect(requests[0].request.instructions).toContain(
          "There is no total runtime deadline",
        );
        expect(requests[0].request.instructions).not.toContain(
          "Do not delegate, restart the workflow, mutate Git",
        );
      }
      if (kind === "review") {
        expect(reviewVerdict(result.text)).toBeNull();
        expect(step.status).toBe("failed");
      } else
        expect(JSON.parse(result.text)).toEqual(
          kind === "diagnosis" ? diagnosis : report,
        );
      expect(result.truncated).toBe(true);
    } finally {
      captured.mockRestore();
      selected.mockRestore();
    }
  },
);

it.each([
  [
    "planning" as const,
    JSON.stringify({
      tasks: [
        {
          id: "a",
          title: "A",
          instructions: "Edit a.txt",
          writes: ["a.txt"],
        },
      ],
    }),
  ],
  [
    "diagnosis" as const,
    JSON.stringify({
      action: "continue",
      cause: "Cause",
      evidence: ["step-1"],
      strategy: "Strategy",
      work: [{ title: "Fix", instructions: "Edit a.txt", writes: ["a.txt"] }],
    }),
  ],
  ["planning" as const, "I inspected the repo and recommend two tasks."],
  ["diagnosis" as const, undefined],
])(
  "a %s worker without a tool submission never falls back to final prose JSON or FINAL_UNAVAILABLE",
  async (kind, finalReply) => {
    const cwd = mkdtempSync(join(tmpdir(), "workflow-missing-sub-"));
    const epoch = randomUUID();
    const version = {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    };
    const model = {
      sourceSelectionId: randomUUID(),
      provider: "fixture",
      model: "fixed",
      api: "openai-completions" as const,
      thinking: "off" as const,
    };
    const selected = vi
      .spyOn(WorkflowTranscript.prototype, "selected")
      .mockReturnValue(finalReply);
    const captured = vi
      .spyOn(WorkflowTranscript.prototype, "submission")
      .mockReturnValue(undefined);
    const live = {
      execution: { version, model },
      abort: new AbortController(),
      ...livePhases(),
      run: {
        id: randomUUID(),
        epoch,
        goal: "Fixture",
        phase: kind === "planning" ? "planning" : "recovering",
        steps: [],
      },
    };
    const { store, research, runner } = createWorkflowStack({
      cwd,
      root: cwd,
      o: {
        secrets: () => [],
        owner: {
          lease: { assert() {} },
          trackConversationProcess: (p: Promise<unknown>) => {
            void p.catch(() => {});
          },
        },
        models: {
          workerSettings: () => fixtureRuntime(),
          assertCurrent() {},
          prepareTracked: () => ({
            result: Promise.resolve({ status: "prepared", prepared: {} }),
            settled: Promise.resolve(),
          }),
        },
      },
    });
    store.assertRunning = () => {};
    store.executionCwd = () => cwd;
    research.reader = async () => ({
      writes: [],
      named: { reads: [], extra: [] },
    });
    store.save = () => {};
    store.write = () => ({}) as never;
    worker.mockImplementationOnce(async (_prepared, _cwd, _signal, options) => {
      options.onNative({
        outcome: "completed",
        closure: "direct-child-closed",
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdin: "delivered",
        final: "valid",
        cleanup: "settled",
        capture: {
          observed: finalReply === undefined ? "incomplete" : "complete",
          source: "complete",
          redacted: false,
          omissions: [],
        },
      });
      return {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: finalReply ?? "",
        output: "",
        truncated: false,
      };
    });
    try {
      const { result } = await runner.worker(
        live as unknown as Live,
        cwd,
        kind === "planning" ? "route-plan" : "diagnose",
        "Inspect fixture",
        true,
        version,
        undefined,
        kind,
      );
      expect(result.text).toBe("");
    } finally {
      captured.mockRestore();
      selected.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it("worker finally closes early failures without persisting running+settledAt and never masks try errors when store.save throws", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "worker-finally-"));
  const snapshots: { status: string; settledAt: number | null }[] = [];
  const makeFixture = (options: {
    failSaveAfter?: number;
    failLaunch?: Error;
  }) => {
    const version = {
      epoch: randomUUID(),
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    };
    const live = {
      run: {
        id: randomUUID(),
        epoch: version.epoch,
        goal: "Test finally safety",
        status: "running",
        phase: "implementing",
        steps: [] as WorkflowStep[],
        notice: "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      execution: {
        version,
        model: {
          sourceSelectionId: randomUUID(),
          provider: "fixture",
          model: "fixed",
          api: "openai-completions" as const,
          thinking: "off" as const,
        },
      },
      runtime: fixtureRuntime(),
      abort: new AbortController(),
      delivered: new Set<string>(),
      notes: [],
      ...livePhases(),
    };
    let saveCalls = 0;
    const { store, research, runner } = createWorkflowStack({
      cwd,
      root: cwd,
      o: {
        secrets: () => [],
        owner: {
          state: "idle",
          lease: { assert() {} },
          quarantine() {},
          trackConversationProcess: (p: Promise<unknown>) => {
            void p.catch(() => {});
          },
        },
        models: {
          workerSettings: () => fixtureRuntime(),
          assertCurrent() {},
          prepareTracked: () => ({
            result: Promise.resolve(
              options.failLaunch
                ? { status: "refused" as const }
                : { status: "prepared" as const, prepared: {} },
            ),
            settled: Promise.resolve(),
          }),
        },
      },
    });
    store.assertRunning = () => {};
    store.executionCwd = () => cwd;
    research.reader = async () => ({
      writes: [],
      named: { reads: [], extra: [] },
    });
    store.write = () => ({}) as never;
    store.save = (target: Live) => {
      saveCalls++;
      const s = target.run.steps[0];
      if (s)
        snapshots.push({
          status: s.status,
          settledAt: s.timing?.settledAt ?? null,
        });
      if (
        options.failSaveAfter !== undefined &&
        saveCalls > options.failSaveAfter
      )
        throw new Error("storage save failed in finally");
    };
    return { live, runner, version };
  };
  try {
    // (a) Early failure before finishStep (auth-unavailable): no intermediate running + settledAt!=null snapshot.
    const a = makeFixture({ failLaunch: new Error("auth failed") });
    await expect(
      a.runner.worker(
        a.live as unknown as Live,
        cwd,
        "early-fail",
        "Prompt",
        true,
        a.version,
        undefined,
        "research",
      ),
    ).rejects.toThrow("auth-unavailable");
    expect(
      snapshots.some((s) => s.status === "running" && s.settledAt !== null),
    ).toBe(false);
    expect(a.live.run.steps[0]?.status).toBe("failed");
    expect(a.live.run.steps[0]?.timing?.settledAt).toEqual(expect.any(Number));

    // (b) Storage/quarantine failure where store.save throws in finally: original error propagates unmasked and step leaves "running".
    snapshots.length = 0;
    const b = makeFixture({ failSaveAfter: 2 });
    worker.mockRejectedValueOnce(new Error("original launch failure"));
    await expect(
      b.runner.worker(
        b.live as unknown as Live,
        cwd,
        "save-throws",
        "Prompt",
        true,
        b.version,
        undefined,
        "research",
      ),
    ).rejects.toThrow("original launch failure");
    expect(b.live.run.steps[0]?.status).toBe("failed");
    expect(b.live.run.steps[0]?.timing?.settledAt).toEqual(expect.any(Number));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("worker surfaces live model-retry status on step.text, preserves retry reason on cancel, and caps Stage 1 research knowledge to 12 KiB", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "worker-retry-vis-"));
  mkdirSync(join(cwd, "docs"), { recursive: true });
  for (let i = 0; i < 8; i++)
    writeFileSync(
      join(cwd, `docs/doc-${i}.md`),
      `# Doc ${i}\n\n${`Searchable detail ${i} `.repeat(300)}\n`,
    );
  const version = {
    epoch: randomUUID(),
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const live = {
    run: {
      id: randomUUID(),
      epoch: version.epoch,
      goal: "Doc 0 Doc 1 Doc 2 Doc 3 Doc 4 Doc 5 Doc 6 Doc 7",
      status: "running",
      phase: "research",
      steps: [] as WorkflowStep[],
      notice: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    execution: {
      version,
      model: {
        sourceSelectionId: randomUUID(),
        provider: "fixture",
        model: "fixed",
        api: "openai-completions" as const,
        thinking: "off" as const,
      },
    },
    runtime: fixtureRuntime(),
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [],
    ...livePhases(),
  };
  const capturedContextBytes: number[] = [];
  const savedRunningTexts: string[] = [];
  let savedTranscript: { notice?: string; retry?: unknown } | undefined;
  const { store, research, runner } = createWorkflowStack({
    cwd,
    root: cwd,
    o: {
      secrets: () => ["provider-secret-token"],
      owner: {
        state: "idle",
        lease: { assert() {} },
        quarantine() {},
        trackConversationProcess: (p: Promise<unknown>) => {
          void p.catch(() => {});
        },
      },
      models: {
        workerSettings: () => fixtureRuntime(),
        assertCurrent() {},
        prepareTracked: (input: { request: { context: string } }) => {
          capturedContextBytes.push(Buffer.byteLength(input.request.context));
          return {
            result: Promise.resolve({
              status: "prepared" as const,
              prepared: {},
            }),
            settled: Promise.resolve(),
          };
        },
      },
    },
  });
  store.assertRunning = () => {};
  store.executionCwd = () => cwd;
  research.reader = async () => ({
    writes: [],
    named: { reads: [], extra: [] },
  });
  store.write = ((path: string, data: unknown) => {
    if (path.includes("transcripts/"))
      savedTranscript = structuredClone(data) as {
        notice?: string;
        retry?: unknown;
      };
    return {} as never;
  }) as typeof store.write;
  store.save = (target: Live) => {
    const s = target.run.steps[0];
    if (s?.status === "running" && s.text) savedRunningTexts.push(s.text);
  };
  worker.mockImplementationOnce(async (_prepared, _cwd, _signal, options) => {
    options.onFrame(
      {
        protocol: 2,
        childRunId: live.run.steps[0].childRunId,
        workerSeq: 1,
        event: {
          kind: "model-retry",
          progress: {
            phase: "waiting",
            attempt: 4,
            maxAttempts: 12,
            delayMs: 16000,
            reason: "502 Bad Gateway with provider-secret-token",
          },
        },
      },
      [],
    );
    options.onNative({
      outcome: "canceled",
      closure: "direct-child-closed",
      exitCode: 1,
      signal: null,
      durationMs: 50,
      stdin: "delivered",
      final: "missing",
      cleanup: "settled",
      capture: {
        observed: "complete",
        source: "limited",
        redacted: true,
        omissions: [],
      },
    });
    return {
      outcome: "canceled",
      closed: true,
      exitCode: 1,
      signal: null,
      durationMs: 50,
      text: "",
      output: "",
      truncated: false,
    };
  });
  try {
    const { step } = await runner.worker(
      live as unknown as Live,
      cwd,
      "research-1",
      "Inspect package.json",
      true,
      version,
      undefined,
      "research",
    );
    // Research knowledge is capped at 12 KiB (+ ~95B default baseContext), never 32 KiB.
    expect(capturedContextBytes[0]).toBeLessThanOrEqual(12 * 1024 + 256);
    // Live retry status appeared on step.text while running, with secret redacted.
    expect(
      savedRunningTexts.some((t) =>
        t.includes("Retrying model request (4/12, waiting)"),
      ),
    ).toBe(true);
    expect(
      savedRunningTexts.every((t) => !t.includes("provider-secret-token")),
    ).toBe(true);
    // On cancel, retry diagnostic survives into both transcript.notice and step.text.
    expect(savedTranscript?.retry).toBeUndefined();
    expect(savedTranscript?.notice).toContain(
      "Ended (canceled) during model retry 4/12",
    );
    expect(savedTranscript?.notice).toContain("502 Bad Gateway");
    expect(savedTranscript?.notice).not.toContain("provider-secret-token");
    expect(step.text).toContain("Ended (canceled) during model retry 4/12");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
