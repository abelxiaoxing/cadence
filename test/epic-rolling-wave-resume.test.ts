import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import { canonicalJson } from "../src/service/contracts/core.ts";
import {
  type EpicLedgerV2,
  epicCheckpointRef,
  isEpicLedgerV2,
} from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { parseWorktrees } from "../src/service/workflow-landing.ts";
import { decodeAssignmentReport } from "../src/service/workflow-report.ts";
import {
  ensureWaveDetail,
  mutateEpic,
  readEpicLedger,
  readWaveDetail,
  saveWaveDetail,
} from "../src/service/workflows/epic-store.ts";
import { Workflows } from "../src/service/workflows.ts";
import type {
  CaptureFrame,
  WorkerPublicRequest,
} from "../src/worker-public.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const launchWorkerOverride = vi.hoisted(() => ({
  impl: null as
    | null
    | typeof import("../src/subagent-process.ts").launchWorkflowWorker,
}));
vi.mock("../src/subagent-process.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/subagent-process.ts")>();
  return {
    ...actual,
    launchWorkflowWorker: (
      ...args: Parameters<typeof actual.launchWorkflowWorker>
    ) =>
      launchWorkerOverride.impl
        ? launchWorkerOverride.impl(...args)
        : actual.launchWorkflowWorker(...args),
  };
});

const GIT_IDENTITY = [
  "-c",
  "user.name=Epic fixture",
  "-c",
  "user.email=epic@example.invalid",
  "-c",
  "core.hooksPath=/dev/null",
];

function readV2Ledger(
  store: Parameters<typeof readEpicLedger>[0],
  runId: string,
): EpicLedgerV2 {
  const ledger = readEpicLedger(store, runId);
  if (!ledger || !isEpicLedgerV2(ledger)) {
    throw new Error(`Expected cadence-epic/2 ledger for ${runId}`);
  }
  return ledger;
}

const OK_RESULT = {
  outcome: "completed" as const,
  closed: true,
  exitCode: 0,
  signal: null,
  durationMs: 1,
  output: "",
  text: "",
  truncated: false,
};

const tempDirs: string[] = [];

afterEach(() => {
  launchWorkerOverride.impl = null;
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createEpicRepoFixture(
  options: {
    config?: Record<string, unknown>;
    packageJson?: Record<string, unknown>;
    createNodeModules?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "epic-rolling-wave-"));
  tempDirs.push(dir);
  const root = join(dir, "repo");
  const state = join(dir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });

  const git = (...args: string[]) =>
    execFileSync("git", [...GIT_IDENTITY, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Epic fixture");
  git("config", "user.email", "epic@example.invalid");
  writeFileSync(join(root, "README.md"), "# Fixture\n");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  if (options.config) {
    mkdirSync(join(root, ".cadence"), { recursive: true });
    writeFileSync(
      join(root, ".cadence", "config.json"),
      JSON.stringify(options.config, null, 2),
    );
  }
  if (options.packageJson) {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify(options.packageJson, null, 2),
    );
  }
  git("add", "-A");
  git("commit", "-qm", "initial");
  if (options.createNodeModules) {
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "pkg", "index.js"),
      "export {};\n",
    );
  }

  const coordination = new ServiceCoordination(root, state);
  const lease = coordination.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: "http://127.0.0.1:31480",
    policyIdentity: "a".repeat(64),
  });
  const epoch = lease.registration.epoch;
  const version: ChoiceVersion = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const model = {
    sourceSelectionId: randomUUID(),
    provider: "fixture",
    model: "fake-epic",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  const execution = {
    cwd: root,
    checkoutRoot: root,
    version,
    model,
  };
  const owner = {
    lease,
    state: "idle" as "idle" | "stopping" | "quarantined",
    quarantine() {
      owner.state = "quarantined";
    },
    trackConversation() {},
    trackConversationProcess() {},
  };
  const gate = new CheckoutGate(owner);
  const workflows = new Workflows({
    cwd: root,
    coordination,
    owner: owner as never,
    gate,
    contexts: { capture: () => execution } as never,
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
      catalog: () => ({ entries: [] }),
      prepareTracked: (arg: { request: unknown }) => ({
        result: Promise.resolve({
          status: "prepared",
          prepared: { request: arg.request },
        }),
        settled: Promise.resolve(),
      }),
    } as never,
    choice: {
      snapshot: () => ({ version, selected: model }),
    } as never,
    secrets: () => [],
  });

  // Run real git & shell checks through spawnSync (fast & deterministic).
  workflows.runner.run = async (
    targetLive,
    cwd,
    operation,
    runOptions = {},
  ) => {
    if (!runOptions.uninterruptible && targetLive.abort.signal.aborted)
      throw new Error("canceled");
    const runCwd =
      "check" in operation
        ? workflows.store.executionCwd(targetLive, cwd, runOptions.cwdRelative)
        : cwd;
    const done =
      "check" in operation
        ? spawnSync(
            operation.argv?.[0] ?? "/bin/sh",
            operation.argv?.slice(1) ?? ["-c", operation.check.command],
            { cwd: runCwd, encoding: "utf8" },
          )
        : spawnSync("git", [...GIT_IDENTITY, ...operation.git], {
            cwd,
            encoding: "utf8",
            env: {
              ...process.env,
              ...(runOptions.index ? { GIT_INDEX_FILE: runOptions.index } : {}),
            },
          });
    return {
      ...OK_RESULT,
      outcome: done.status === 0 ? "completed" : "failed",
      exitCode: done.status,
      output: `${done.stdout}${done.stderr}`.trim(),
    };
  };

  return {
    root,
    state,
    coordination,
    lease,
    epoch,
    version,
    owner,
    workflows,
    git,
    close: () => lease.release(),
  };
}

describe("Epic rolling-wave admission, 1-wave degeneration, circuit breaker, and resume (Scenario 7)", () => {
  it("freezes immutable GoalContract from slim { goal, spec }, auto-derives config/links/checks, and wires concurrency.maxWorkers", () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [
          { name: "repo-check", command: "test -f README.md", tier: "fast" },
        ],
        testFile: ["node", "--test", "{file}"],
        runnerInputs: ["README.md"],
        concurrency: { maxWorkers: 2 },
      },
      createNodeModules: true,
    });
    try {
      vi.spyOn(f.workflows, "execute").mockResolvedValue({ status: "settled" });
      // Verify WorkflowPlanner inherited concurrency.maxWorkers (2).
      expect(
        (f.workflows.planner as unknown as { maxParallel: number }).maxParallel,
      ).toBe(2);

      const runId = randomUUID();
      const slimPlan = {
        goal: "Ship modular pipeline",
        spec: [
          "## Milestones",
          "- [m1] Foundation — core file exists",
          "- [m2] Integration — wired cleanly",
          "## Non-Goals",
          "- No remote push",
        ].join("\n"),
      } as unknown as WorkflowPlan;

      const submittedDesign = {
        id: randomUUID(),
        revision: 1,
        choices: { layout: "inline" },
      };
      const ack = f.workflows.command(
        runId,
        f.epoch,
        { action: "deliver", plan: slimPlan, model: f.version },
        { submittedDesign },
      );
      expect(ack.kind).toBe("workflow");
      const proposal = f.workflows.proposal(runId);
      expect(proposal.plan.checks).toEqual([
        { name: "repo-check", command: "test -f README.md", tier: "fast" },
      ]);
      expect(proposal.plan.testFile).toEqual(["node", "--test", "{file}"]);
      expect(proposal.plan.runnerInputs).toEqual(["README.md"]);
      expect(proposal.plan.links).toEqual([
        { path: "node_modules", placement: "worktree" },
      ]);
      const contract = proposal.plan.contract;
      expect(contract).toBeDefined();
      expect(contract?.allowAutoPush).toBe(false);
      expect(contract?.targetBranch).toBe("refs/heads/main");
      expect(contract?.milestones.map((m) => m.id)).toEqual(["m1", "m2"]);
      expect(contract?.nonGoals).toEqual(["No remote push"]);
      expect(contract?.limits.maxParallel).toBe(2);
      expect(contract?.submittedDesign?.choices).toEqual({ layout: "inline" });
      expect(contract?.contractDigest).toMatch(/^[0-9a-f]{64}$/u);

      // Idempotent receipt lookup and readonly agreement view succeed on slim admission.
      const dup = f.workflows.command(
        runId,
        f.epoch,
        { action: "deliver", plan: slimPlan, model: f.version },
        { submittedDesign },
      );
      expect(dup.kind).toBe("workflow");
      const agreement = f.workflows.agreement(runId);
      expect(agreement.kind).toBe("file");
    } finally {
      f.close();
    }

    // Without .cadence/config.json checks, slim { goal, spec } probes package.json readonly.
    const probed = createEpicRepoFixture({
      packageJson: {
        name: "probed-fixture",
        scripts: { test: "vitest run" },
      },
    });
    try {
      vi.spyOn(probed.workflows, "execute").mockResolvedValue({
        status: "settled",
      });
      const id = randomUUID();
      probed.workflows.command(id, probed.epoch, {
        action: "deliver",
        plan: {
          goal: "Probe checks from package.json",
          spec: "Update one module and verify tests pass.",
        } as unknown as WorkflowPlan,
        model: probed.version,
      });
      expect(probed.workflows.proposal(id).plan.checks).toEqual([
        { name: "test", command: "npm test", tier: "fast" },
      ]);
    } finally {
      probed.close();
    }
  });

  it("degenerates a single-milestone slim delivery to 1 Wave without invoking route planning", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "check-single", command: "test -f single.txt" }],
      },
    });
    try {
      const planRouteSpy = vi.spyOn(f.workflows.planner, "planRoute");
      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: "single-wave diff verified",
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, "single.txt"), "single wave done\n");
        const report = {
          status: "completed" as const,
          summary: "implemented single.txt",
        };
        const feedback = await submit?.(JSON.stringify(report), []);
        expect(feedback).toBeNull();
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      const slimSingle = {
        goal: "Create single.txt",
        spec: "Add single.txt and verify it exists.",
      } as unknown as WorkflowPlan;

      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: slimSingle,
        model: f.version,
      });
      await f.workflows.join(runId);

      // Single-milestone task degenerated cleanly with zero route-planner overhead.
      expect(planRouteSpy).not.toHaveBeenCalled();

      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw new Error("expected workflow run");
      const run = view.response.run;
      expect(run.status, run.notice).toBe("completed");
      expect(run.mergedCommit).toBe(f.git("rev-parse", "refs/heads/main"));
      expect(readFileSync(join(f.root, "single.txt"), "utf8")).toBe(
        "single wave done\n",
      );

      const ledger = readEpicLedger(f.workflows.store, runId);
      expect(ledger).toBeDefined();
      expect(ledger?.status).toBe("completed");
      expect(ledger?.waves).toHaveLength(1);
      expect(ledger?.waves[0].status).toBe("done");
      expect(ledger?.waves[0].checkpointCommit).toBe(run.mergedCommit);
      expect(ledger?.waves[0].checkpointRef).toBe(
        epicCheckpointRef(ledger!.epicId, 0),
      );
      expect(f.git("rev-parse", ledger!.waves[0].checkpointRef!)).toBe(
        run.mergedCommit,
      );
      expect(run.epic?.milestones).toHaveLength(1);
      expect(run.epic?.milestones[0].status).toBe("done");
    } finally {
      f.close();
    }
  });

  it("resumes the private seal on a moved branch, retaining dirty repair files but not accepting them", async () => {
    const f = createEpicRepoFixture({
      config: {
        testFile: ["node", "{file}"],
        checks: [
          { name: "readme", command: "test -f README.md" },
          {
            name: "integrated",
            tier: "integration",
            scope: "integration-only",
            command: "test -f fixed.txt && test ! -f draft.txt",
          },
        ],
      },
    });
    try {
      const runId = randomUUID();
      const locked = "test_upstream.js";
      let planned = 0,
        repairs = 0;
      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        _ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (kind === "review" || kind === "planning") {
          const answer =
            kind === "review"
              ? {
                  verdict: "approved",
                  summary: "Checked both tasks",
                  findings: [],
                }
              : {
                  action: "plan",
                  tasks:
                    live.epic!.currentWave === 0
                      ? [
                          {
                            id: "upstream",
                            title: "Upstream",
                            stage: 1,
                            instructions: "Write test",
                            writes: [locked],
                            after: [],
                          },
                          {
                            id: "docs",
                            title: "Docs",
                            stage: 2,
                            instructions: "Update README",
                            writes: ["README.md"],
                            after: ["upstream"],
                            acceptance: {
                              protectedTestPaths: [locked],
                              greenCriteria: { description: "Docs present" },
                            },
                          },
                        ]
                      : [
                          {
                            id: "end",
                            title: "End",
                            instructions: "Finish",
                            writes: ["end.txt"],
                            after: [],
                          },
                        ],
                };
          const result = { ...OK_RESULT, text: JSON.stringify(answer) };
          if (kind === "planning") {
            if (live.epic!.currentWave === 0) planned++;
            expect(await submit!(result.text, [])).toBeNull();
          }
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (name.startsWith("repair-") && ++repairs === 1) {
          writeFileSync(join(cwd, "draft.txt"), "unreported work");
          mkdirSync(join(cwd, "node_modules"));
          writeFileSync(join(cwd, "node_modules/cache"), "ignored");
          const report = {
            status: "spec_dispute" as const,
            summary: "Check scope",
            dispute: {
              kind: "contradiction" as const,
              protectedPath: locked,
              expected: "Test is locked",
              observed: "Need a separate fix",
              proposal: "Keep the test",
            },
          };
          await submit!(JSON.stringify(report), []);
          f.workflows.runner.finishStep(
            live,
            step,
            OK_RESULT,
            undefined,
            report,
          );
          return { result: OK_RESULT, step, report };
        }
        if (name === "upstream")
          writeFileSync(join(cwd, locked), "console.log('checked')\n");
        else if (name === "docs")
          writeFileSync(join(cwd, "README.md"), "# Updated\n");
        else if (name === "end") writeFileSync(join(cwd, "end.txt"), "done");
        else {
          expect(live.routing.acceptance?.tests).toEqual([locked]);
          expect(existsSync(join(cwd, "draft.txt"))).toBe(false);
          writeFileSync(join(cwd, "fixed.txt"), "verified");
        }
        const submission = {
          status: "completed",
          summary: name,
          tests: name === "upstream" ? [locked] : [],
        };
        expect(await submit!(JSON.stringify(submission), [])).toBeNull();
        const report = decodeAssignmentReport(submission);
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        model: f.version,
        plan: {
          goal: "Integrate locked tests",
          spec: "## Milestones\n- [m1] Work — write test and update docs\n- [m2] Finish — end.txt exists",
          limits: { maxParallel: 2, maxWaveRetries: 0 },
        } as unknown as WorkflowPlan,
      });
      await f.workflows.join(runId);
      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw Error("missing run");
      const paused = view.response.run;
      expect(paused.epic?.activeBreaker?.reason, paused.notice).toBe(
        "spec-dispute",
      );
      const { worktreeRoot, candidate, checkpointCount } = paused.delivery!;
      expect(readFileSync(join(worktreeRoot, "draft.txt"), "utf8")).toBe(
        "unreported work",
      );
      expect(
        readFileSync(join(worktreeRoot, "node_modules/cache"), "utf8"),
      ).toBe("ignored");
      const request = {
        action: "resume" as const,
        runId,
        breakerId: paused.epic!.activeBreaker!.id,
        decision: "resume" as const,
        note: "Keep upstream test unchanged",
      };
      const ref = `refs/cadence/runs/${runId}/checkpoints/${checkpointCount}`;
      f.git("update-ref", ref, "HEAD", candidate!);
      expect(() =>
        f.workflows.command(randomUUID(), f.epoch, request),
      ).toThrow();
      expect(readV2Ledger(f.workflows.store, runId).activePause?.id).toBe(
        request.breakerId,
      );
      f.git("update-ref", ref, candidate!, "HEAD");
      writeFileSync(join(f.root, "moved.txt"), "other commit");
      f.git("add", "moved.txt");
      f.git("commit", "-qm", "advance target");
      f.workflows.command(randomUUID(), f.epoch, request);
      await f.workflows.join(runId);
      const done = f.workflows.view(runId);
      if (done.kind !== "workflow" || done.response.type !== "run")
        throw Error("missing result");
      const result = done.response.run;
      expect(result.status, result.notice).toBe("completed");
      expect(planned).toBe(1);
      expect(repairs).toBe(2);
      expect(
        result.steps
          .slice(paused.steps.length)
          .some(
            (s) => s.id.startsWith("integrated-") && s.status === "completed",
          ),
      ).toBe(true);
      expect(f.git("show", "HEAD:moved.txt")).toBe("other commit");
      expect(f.git("show", `HEAD:${locked}`)).toBe("console.log('checked')");
      expect(f.git("show", "HEAD:fixed.txt")).toBe("verified");
      expect(existsSync(join(f.root, "draft.txt"))).toBe(false);
    } finally {
      f.close();
    }
  }, 15000);

  it("Scenario 7: pauses on retry exhaustion in Wave 1 and resumes in-place to finish remaining waves without re-running Wave 0", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [
          {
            name: "wave-gate",
            command:
              "test -f wave0.txt && ( ! test -f wave1.txt || grep -q PASS wave1.txt )",
          },
        ],
      },
    });
    try {
      const plannedWaves: number[] = [];
      const implementedWaves: number[] = [];
      const observedWaveDesigns: Record<number, string> = {};
      const WAVE0_TRANSCRIPT_SECRET =
        "VERBOSE_WAVE0_TRANSCRIPT_SHOULD_NOT_LEAK";
      let allowWave1Success = false;
      let resumedEngineer = "";

      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());

        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: `Wave ${waveIndex} verified cleanly`,
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }

        if (ro && kind === "planning") {
          plannedWaves.push(waveIndex);
          observedWaveDesigns[waveIndex] = live.proposal?.plan.design ?? "";
          const activeWave = live.epic!.waves[waveIndex];
          const activeMid =
            "milestoneId" in activeWave
              ? activeWave.milestoneId
              : activeWave.milestoneIds[0];
          const route = {
            action: "plan" as const,
            waveIndex,
            milestones: [activeMid],
            tasks: [
              {
                id: `wave-${waveIndex}-task`,
                title: `Implement wave ${waveIndex}`,
                instructions: `Create wave${waveIndex}.txt`,
                writes: [`wave${waveIndex}.txt`],
                after: [],
                stage: 1 as const,
                writeScope: { allow: [`wave${waveIndex}.txt`] },
                acceptance: {
                  greenCriteria: {
                    description: `wave${waveIndex}.txt passes gate`,
                  },
                },
              },
            ],
          };
          const reply = JSON.stringify(route);
          const feedback = await submit?.(reply, []);
          expect(feedback).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }

        implementedWaves.push(waveIndex);
        let summary = `completed wave ${waveIndex}`;
        if (allowWave1Success && waveIndex === 1) resumedEngineer = _prompt;
        if (waveIndex === 0) {
          writeFileSync(join(cwd, "wave0.txt"), "wave0 OK\n");
          summary = `completed wave 0 (${WAVE0_TRANSCRIPT_SECRET})`;
        } else if (waveIndex === 1) {
          writeFileSync(
            join(cwd, "wave1.txt"),
            allowWave1Success ? "wave1 PASS\n" : "wave1 FAIL\n",
          );
        } else {
          writeFileSync(
            join(cwd, `wave${waveIndex}.txt`),
            `wave${waveIndex} OK\n`,
          );
        }
        const report = { status: "completed" as const, summary };
        const feedback = await submit?.(JSON.stringify(report), []);
        if (feedback) {
          // On failing verification, keep failing until Wave 1 retry budget exhausts.
          const feedbackText =
            typeof feedback === "string" ? feedback : feedback.prompt;
          f.workflows.runner.finishStep(
            live,
            step,
            {
              ...OK_RESULT,
              outcome: "failed",
              exitCode: 1,
              output: feedbackText,
            },
            feedbackText,
          );
          throw new Error(feedbackText);
        }
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      const spec = [
        "## Milestones",
        "- [m1] Wave 0 foundation — wave0.txt exists [preserve-asset:wave0.txt]",
        "- [m2] Wave 1 feature — wave1.txt contains OK",
        "- [m3] Wave 2 polish — wave2.txt exists",
        "## Non-Goals",
        "- No remote push",
      ].join("\n");

      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Three-wave rolling epic",
          spec,
          limits: { maxWaves: 4, maxWaveRetries: 1, maxTaskRetries: 1 },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      // Run paused cleanly after Wave 0 merged and Wave 1 exhausted maxWaveRetries.
      const pausedView = f.workflows.view(runId);
      if (pausedView.kind !== "workflow" || pausedView.response.type !== "run")
        throw new Error("expected paused run");
      const pausedRun = pausedView.response.run;
      expect(pausedRun.status, pausedRun.notice).toBe("paused");
      expect(pausedRun.phase).toBe("finished");
      expect(f.workflows.activeRuns().runs).toHaveLength(0);

      const pausedLedger = readV2Ledger(f.workflows.store, runId);
      expect(pausedLedger.status).toBe("paused");
      expect(pausedLedger.currentWave).toBe(1);
      expect(pausedLedger.waves[0].status).toBe("done");
      expect(pausedLedger.waves[0].checkpointCommit).toBeTruthy();
      const wave0Commit = pausedLedger.waves[0].checkpointCommit!;
      expect(f.git("rev-parse", "refs/heads/main")).toBe(wave0Commit);
      expect(f.git("rev-parse", pausedLedger.waves[0].checkpointRef!)).toBe(
        wave0Commit,
      );
      expect(pausedLedger.waves[1].status).toBe("paused");
      expect(pausedLedger.waves[1].retries).toBe(2); // exceeded maxWaveRetries=1
      expect(pausedLedger.waves[2].status).toBe("pending");
      expect(pausedLedger.activePause).not.toBeNull();
      expect(pausedLedger.activePause?.reason).toBe("retry-limit");
      expect(pausedLedger.activePause?.waveIndex).toBe(1);
      expect(pausedLedger.activePause?.completedWaves).toEqual([0]);
      expect(pausedLedger.activePause?.options).toEqual([
        "resume",
        "retry-wave",
        "rollback-wave",
        "abort",
      ]);
      // Clean per-wave context check: Wave 1 saw Wave 0's checkpoint summary & baseCommit,
      // and NEVER received Wave 0's verbose transcript marker!
      expect(observedWaveDesigns[1]).toContain(wave0Commit);
      expect(observedWaveDesigns[1]).toContain("Wave 0 [m1]");
      expect(observedWaveDesigns[1]).not.toContain(WAVE0_TRANSCRIPT_SECRET);

      // Wrong breakerId is strictly refused without mutating state.
      expect(() =>
        f.workflows.command(randomUUID(), f.epoch, {
          action: "resume",
          runId,
          breakerId: "wrong-breaker-id",
          decision: "retry-wave",
        }),
      ).toThrow();

      // Now fix Wave 1 behavior and resume in-place with the active pause id!
      allowWave1Success = true;
      const breakerId = pausedLedger.activePause!.id;
      const resumedAck = f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId,
        decision: "retry-wave",
        note: "wave 1 fixture fixed",
      });
      expect(resumedAck.kind).toBe("workflow");
      await f.workflows.join(runId);

      const doneView = f.workflows.view(runId);
      if (doneView.kind !== "workflow" || doneView.response.type !== "run")
        throw new Error("expected completed run");
      const doneRun = doneView.response.run;
      expect(doneRun.status, doneRun.notice).toBe("completed");
      expect(doneRun.phase).toBe("finished");

      // CRITICAL: Wave 0 NEVER re-executed after resume!
      expect(plannedWaves.filter((w) => w === 0)).toHaveLength(1);
      expect(implementedWaves.filter((w) => w === 0)).toHaveLength(1);
      expect(plannedWaves).toContain(1);
      expect(plannedWaves).toContain(2);
      const blob = f.git("rev-parse", `${wave0Commit}:wave0.txt`);
      expect(resumedEngineer).toContain(
        `Wave 0 recoverable at ${wave0Commit} blob=${blob}`,
      );
      expect(resumedEngineer).not.toContain(WAVE0_TRANSCRIPT_SECRET);

      const finalLedger = readV2Ledger(f.workflows.store, runId);
      expect(finalLedger.status).toBe("completed");
      expect(finalLedger.activePause).toBeNull();
      expect(finalLedger.currentWave).toBe(3);
      expect(finalLedger.waves.map((w) => w.status)).toEqual([
        "done",
        "done",
        "done",
      ]);
      expect(finalLedger.waves[1].baseCommit).toBe(wave0Commit);
      expect(finalLedger.waves[2].baseCommit).toBe(
        finalLedger.waves[1].checkpointCommit,
      );
      expect(
        finalLedger.recentCommands.some((c) => c.action === "resume"),
      ).toBe(true);
      for (const idx of [0, 1, 2]) {
        const ref = epicCheckpointRef(finalLedger.epicId, idx);
        expect(finalLedger.waves[idx].checkpointRef).toBe(ref);
        expect(f.git("rev-parse", ref)).toBe(
          finalLedger.waves[idx].checkpointCommit,
        );
      }
      expect(f.git("rev-parse", "refs/heads/main")).toBe(
        finalLedger.waves[2].checkpointCommit,
      );
      expect(existsSync(join(f.root, "wave0.txt"))).toBe(true);
      expect(existsSync(join(f.root, "wave1.txt"))).toBe(true);
      expect(existsSync(join(f.root, "wave2.txt"))).toBe(true);
    } finally {
      f.close();
    }
  }, 15_000);

  it("pauses on maxWaves cap and supports abort decision while keeping already-merged waves", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "exists", command: "test -f wave0.txt" }],
      },
    });
    try {
      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: `Wave ${waveIndex} verified cleanly`,
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: `w${waveIndex}`,
                title: `Wave ${waveIndex}`,
                instructions: `Write wave${waveIndex}.txt`,
                writes: [`wave${waveIndex}.txt`],
                after: [],
              },
            ],
          });
          await submit?.(reply, []);
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, `wave${waveIndex}.txt`), `wave${waveIndex}\n`);
        const report = { status: "completed" as const, summary: "done" };
        await submit?.(JSON.stringify(report), []);
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Cap test",
          spec: [
            "## Milestones",
            "- [m1] First — wave0.txt",
            "- [m2] Second — wave1.txt",
          ].join("\n"),
          limits: { maxWaves: 1 },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const paused = readV2Ledger(f.workflows.store, runId);
      expect(paused.status).toBe("paused");
      expect(paused.activePause?.reason).toBe("budget-or-wave-cap");
      expect(paused.activePause?.completedWaves).toEqual([0]);
      const wave0Commit = paused.waves[0].checkpointCommit!;

      const aborted = f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId: paused.activePause!.id,
        decision: "abort",
        note: "Stop after wave 0",
      });
      if (aborted.kind !== "workflow" || aborted.response.type !== "run")
        throw new Error("expected canceled run");
      expect(aborted.response.run.status).toBe("canceled");
      expect(f.git("rev-parse", "refs/heads/main")).toBe(wave0Commit);
      expect(readEpicLedger(f.workflows.store, runId)?.status).toBe("canceled");
    } finally {
      f.close();
    }
  }, 15_000);

  it("pauses on Phase B structured breaker escalation and supports rollback-wave decision via resume", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "exists", command: "test -f wave0.txt" }],
      },
    });
    try {
      const origAssignments = f.workflows.planner.assignments.bind(
        f.workflows.planner,
      );
      vi.spyOn(f.workflows.planner, "assignments").mockImplementation(
        async (live, cwd, proposal) => {
          if ((live.epic?.currentWave ?? 0) === 1) {
            throw Object.assign(
              new Error(
                "Repeated write-scope violation on hotspot src/index.ts",
              ),
              {
                breakerReason: "conflict-or-scope",
                taskId: "w1",
                evidence: ["touched src/index.ts outside writeScope.allow"],
              },
            );
          }
          await origAssignments(live, cwd, proposal);
          // Simulate Phase B attaching an approved verifierVerdict onto Wave 0 detail + summary.
          if (live.epic && isEpicLedgerV2(live.epic)) {
            const detail = ensureWaveDetail(
              f.workflows.store,
              live.run.id,
              live.epic.waves[0].milestoneId,
              live.waveDetail,
            );
            detail.verifierVerdict = {
              verdict: "approved",
              summary: "Wave 0 diff satisfies m1 acceptance",
              findings: [],
              reviewedAt: Date.now(),
              attempt: 1,
            };
            saveWaveDetail(f.workflows.store, live.run.id, detail, live);
            mutateEpic(f.workflows.store, live.run.id, { live }, (draft) => {
              draft.waves[0].verdictSummary = {
                verdict: "approved",
                attempt: 1,
              };
            });
          }
        },
      );
      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: `Wave ${waveIndex} verified cleanly`,
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: `w${waveIndex}`,
                title: `Wave ${waveIndex}`,
                instructions: `Write wave${waveIndex}.txt`,
                writes: [`wave${waveIndex}.txt`],
                after: [],
              },
            ],
          });
          await submit?.(reply, []);
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, `wave${waveIndex}.txt`), `wave${waveIndex}\n`);
        const report = { status: "completed" as const, summary: "done" };
        await submit?.(JSON.stringify(report), []);
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Phase B escalation seam test",
          spec: [
            "## Milestones",
            "- [m1] Wave 0 — wave0.txt",
            "- [m2] Wave 1 — triggers scope escalation",
          ].join("\n"),
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const paused = readV2Ledger(f.workflows.store, runId);
      expect(paused.status).toBe("paused");
      expect(paused.waves[0].verdictSummary?.verdict).toBe("approved");
      expect(paused.activePause?.reason).toBe("conflict-or-scope");
      expect(paused.activePause?.taskId).toBe("w1");
      expect(paused.activePause?.completedWaves).toEqual([0]);
      const wave0Commit = paused.waves[0].checkpointCommit!;

      // Resolve breaker via `decision: "rollback-wave"` -> restores Wave 0 checkpoint cleanly.
      f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId: paused.activePause!.id,
        decision: "rollback-wave",
      });
      await f.workflows.join(runId);

      expect(f.git("rev-parse", "refs/heads/main")).toBe(wave0Commit);
      const afterRollback = readV2Ledger(f.workflows.store, runId);
      expect(afterRollback.activePause).not.toBeNull();
      expect(afterRollback.activePause?.waveIndex).toBe(1);
      expect(afterRollback.activePause?.completedWaves).toEqual([0]);
      expect(afterRollback.waves[0].status).toBe("done");
      expect(afterRollback.waves[1].status).toBe("pending");
      expect(afterRollback.currentWave).toBe(1);
    } finally {
      f.close();
    }
  }, 15_000);

  it("clears stale scopeViolations, escalated specDispute, and verifierVerdict on resume without infinite re-pause loop", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "exists", command: "test -f wave0.txt" }],
      },
    });
    try {
      let wave1Attempt = 0;
      const origAssignments = f.workflows.planner.assignments.bind(
        f.workflows.planner,
      );
      vi.spyOn(f.workflows.planner, "assignments").mockImplementation(
        async (live, cwd, proposal) => {
          const waveIndex = live.epic?.currentWave ?? 0;
          await origAssignments(live, cwd, proposal);
          if (waveIndex === 1 && wave1Attempt === 0) {
            wave1Attempt++;
            const w1Detail = live.waveDetail!;
            w1Detail.tasks[0].scopeViolations = 5;
            w1Detail.tasks[0].specDispute = {
              id: "disp-w1",
              taskId: w1Detail.tasks[0].id,
              kind: "contradiction",
              expected: "A",
              observed: "B",
              proposal: "Clarify",
            };
            w1Detail.verifierVerdict = {
              verdict: "escalate",
              summary: "Needs user sign-off before proceeding",
              findings: [{ severity: "blocker", detail: "Scope drift" }],
              reviewedAt: Date.now(),
              attempt: 1,
            };
            saveWaveDetail(f.workflows.store, live.run.id, w1Detail, live);
          }
        },
      );
      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: `Wave ${waveIndex} verified cleanly`,
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: `w${waveIndex}`,
                title: `Wave ${waveIndex}`,
                instructions: `Write wave${waveIndex}.txt`,
                writes: [`wave${waveIndex}.txt`],
                after: [],
              },
            ],
          });
          await submit?.(reply, []);
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, `wave${waveIndex}.txt`), `wave${waveIndex}\n`);
        const report = { status: "completed" as const, summary: "done" };
        await submit?.(JSON.stringify(report), []);
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Resume after scopeViolations, specDispute, and verifier escalate",
          spec: [
            "## Milestones",
            "- [m1] Wave 0 — wave0.txt",
            "- [m2] Wave 1 — escalates once then succeeds on resume",
          ].join("\n"),
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const paused = readV2Ledger(f.workflows.store, runId);
      expect(paused.status).toBe("paused");
      expect(paused.currentWave).toBe(1);
      expect(paused.activePause).not.toBeNull();
      const pausedDetail = readWaveDetail(
        f.workflows.store,
        runId,
        paused.waves[1].milestoneId,
      )!;
      expect(pausedDetail.verifierVerdict?.verdict).toBe("escalate");
      expect(pausedDetail.tasks[0].scopeViolations).toBe(5);
      expect(pausedDetail.tasks[0].specDispute?.id).toBe("disp-w1");

      // Resume with decision: "resume" -> clears stale violations/dispute/verdict and completes Wave 1!
      f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId: paused.activePause!.id,
        decision: "resume",
        note: "Clarified requirement; proceed",
      });
      await f.workflows.join(runId);

      const done = readV2Ledger(f.workflows.store, runId);
      expect(done.status).toBe("completed");
      expect(done.activePause).toBeNull();
      expect(done.waves[1].status).toBe("done");
      expect(existsSync(join(f.root, "wave1.txt"))).toBe(true);
    } finally {
      f.close();
    }
  }, 15_000);

  it("releases workspace leases via forceRemoveChild and scopes child paths when a Stage 1 child fails before integrateChild and the wave retries with the same task.id", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [
          {
            name: "worktree-ok",
            command: "test -f README.md",
            tier: "fast",
            scope: "worktree",
          },
          {
            name: "alpha-beta",
            command:
              "test -f alpha.txt && test -f beta.txt && ( ! test -f wave1.txt || grep -q DONE wave1.txt )",
            tier: "integration",
            scope: "integration-only",
          },
        ],
      },
    });
    const workspaceLockDir = join(
      f.coordination.files.namespace,
      "delivery-resources-v1",
      "workspace",
    );
    const listWorkspaceLocks = () =>
      existsSync(workspaceLockDir) ? readdirSync(workspaceLockDir) : [];
    try {
      const childPathsByAttempt: Record<string, string[]> = {
        alpha: [],
        beta: [],
      };
      let alphaAttempts = 0;
      let locksObservedAfterRetryCleanup = -1;

      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: `Wave ${waveIndex} verified`,
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          if (waveIndex === 0 && (live.epic?.waves[0]?.retries ?? 0) === 1) {
            // After attempt-0 failure and alignWaveWorktree cleanup, only the
            // integration worktree lock (1 file) should remain — zero child locks!
            locksObservedAfterRetryCleanup = listWorkspaceLocks().length;
          }
          const route =
            waveIndex === 0
              ? {
                  action: "plan" as const,
                  tasks: [
                    {
                      id: "alpha",
                      title: "Write alpha",
                      instructions: "Write alpha.txt",
                      writes: ["alpha.txt"],
                      after: [],
                      stage: 1 as const,
                      writeScope: { allow: ["alpha.txt"] },
                    },
                    {
                      id: "beta",
                      title: "Write beta",
                      instructions: "Write beta.txt",
                      writes: ["beta.txt"],
                      after: [],
                      stage: 1 as const,
                      writeScope: { allow: ["beta.txt"] },
                    },
                  ],
                }
              : {
                  action: "plan" as const,
                  tasks: [
                    {
                      id: "alpha",
                      title: "Write wave 1",
                      instructions: "Write wave1.txt",
                      writes: ["wave1.txt"],
                      after: [],
                      stage: 1 as const,
                      writeScope: { allow: ["wave1.txt"] },
                    },
                  ],
                };
          const reply = JSON.stringify(route);
          expect(await submit?.(reply, [])).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }

        if (waveIndex === 0 && name === "alpha") {
          childPathsByAttempt.alpha.push(cwd);
          writeFileSync(join(cwd, "alpha.txt"), "alpha\n");
          alphaAttempts += 1;
          if (alphaAttempts === 1) {
            // Fail Stage 1 child BEFORE integrateChild runs (leaving child worktree & lease active).
            f.workflows.runner.finishStep(live, step, {
              ...OK_RESULT,
              outcome: "failed",
              exitCode: 1,
              output: "transient alpha failure before integration",
            });
            throw new Error("transient alpha failure before integration");
          }
        } else if (waveIndex === 0 && name === "beta") {
          childPathsByAttempt.beta.push(cwd);
          writeFileSync(join(cwd, "beta.txt"), "beta\n");
        } else {
          writeFileSync(join(cwd, "wave1.txt"), "DONE\n");
        }
        const report = { status: "completed" as const, summary: `${name} ok` };
        expect(await submit?.(JSON.stringify(report), [])).toBeNull();
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Retry Stage 1 parallel worktrees cleanly",
          spec: [
            "## Milestones",
            "- [m1] Parallel wave — alpha.txt and beta.txt",
            "- [m2] Follow-up wave — wave1.txt",
          ].join("\n"),
          limits: {
            maxWaves: 4,
            maxParallel: 2,
            maxWaveRetries: 2,
            maxTaskRetries: 2,
          },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw new Error("expected workflow run");
      expect(view.response.run.status, view.response.run.notice).toBe(
        "completed",
      );
      // Attempt 0 and Attempt 1 used distinct wave/retry-scoped child directories for the same task.id.
      expect(childPathsByAttempt.alpha).toHaveLength(2);
      expect(childPathsByAttempt.alpha[0]).toMatch(/tasks[/\\]w0-r0-alpha$/u);
      expect(childPathsByAttempt.alpha[1]).toMatch(/tasks[/\\]w0-r1-alpha$/u);
      expect(existsSync(childPathsByAttempt.alpha[0])).toBe(false);
      expect(existsSync(childPathsByAttempt.alpha[1])).toBe(false);
      // Retry cleanup released all child workspace leases (leaving only the 1 integration worktree lock).
      expect(locksObservedAfterRetryCleanup).toBe(1);
      // Zero leftover workspace locks and zero leftover detached worktrees after completion.
      expect(listWorkspaceLocks()).toHaveLength(0);
      expect(
        parseWorktrees(f.git("worktree", "list", "--porcelain", "-z")),
      ).toHaveLength(1);
      expect(readFileSync(join(f.root, "alpha.txt"), "utf8")).toBe("alpha\n");
      expect(readFileSync(join(f.root, "beta.txt"), "utf8")).toBe("beta\n");
      expect(readFileSync(join(f.root, "wave1.txt"), "utf8")).toBe("DONE\n");
    } finally {
      f.close();
    }
  }, 15_000);

  it("forceRemoveChild releases held RepositoryCoordination workspace leases even when the child directory is already absent on disk", async () => {
    const f = createEpicRepoFixture();
    const workspaceLockDir = join(
      f.coordination.files.namespace,
      "delivery-resources-v1",
      "workspace",
    );
    const listWorkspaceLocks = () =>
      existsSync(workspaceLockDir) ? readdirSync(workspaceLockDir) : [];
    try {
      const dirOnlyRunId = randomUUID();
      const { deliveryTarget } = await import("../src/service/workflow-git.ts");
      const { deliveryObservation, WorkflowDelivery } = await import(
        "../src/service/workflow-delivery.ts"
      );
      const { RepositoryCoordination } = await import(
        "../src/service/repository-coordination.ts"
      );
      const target = deliveryTarget(f.root, {
        head: f.git("rev-parse", "refs/heads/main"),
        branch: "refs/heads/main",
      });
      const obs = deliveryObservation(
        { target },
        f.workflows.store.worktreeRoot,
        dirOnlyRunId,
        "force-remove-absent",
      );
      const rc = new RepositoryCoordination(
        f.coordination,
        f.root,
        f.epoch,
        dirOnlyRunId,
        () => f.lease.assert(),
        () => f.owner.quarantine(),
      );
      const del = new WorkflowDelivery(obs, rc, () => {});
      del.prepareHome();
      await del.create(async (args) => {
        f.git(...args);
      });
      const childPath = await del.createChild(
        "vanished",
        async (args) => {
          f.git(...args);
        },
        { waveIndex: 0, retry: 0 },
      );
      expect(childPath).toMatch(/tasks[/\\]w0-r0-vanished$/u);
      expect(listWorkspaceLocks()).toHaveLength(2);
      // Remove directory externally before forceRemoveChild runs.
      f.git("worktree", "remove", "--force", childPath);
      expect(existsSync(childPath)).toBe(false);
      const removed = await del.forceRemoveChild(childPath, async () => {
        throw new Error("should not call remove when directory is absent");
      });
      expect(removed).toBe(true);
      expect(obs.artifacts?.[0].state).toBe("removed");
      expect(listWorkspaceLocks()).toHaveLength(1);
      f.git("worktree", "remove", "--force", obs.worktreeRoot);
      del.finish();
      expect(listWorkspaceLocks()).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  it("triggers planRoute and parallel worktrees for single-milestone limits.maxParallel > 1 while keeping 1-Engineer default when omitted even with concurrency.maxWorkers: 4", async () => {
    const f = createEpicRepoFixture({
      config: {
        concurrency: { maxWorkers: 4 },
        checks: [{ name: "present", command: "test -f README.md" }],
      },
    });
    try {
      const planRouteSpy = vi.spyOn(f.workflows.planner, "planRoute");
      const observedWorktrees = new Map<string, string>();

      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: "ok",
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: "part-a",
                title: "Part A",
                instructions: "Write part-a.txt",
                writes: ["part-a.txt"],
                after: [],
                stage: 1,
                writeScope: { allow: ["part-a.txt"] },
              },
              {
                id: "part-b",
                title: "Part B",
                instructions: "Write part-b.txt",
                writes: ["part-b.txt"],
                after: [],
                stage: 1,
                writeScope: { allow: ["part-b.txt"] },
              },
            ],
          });
          expect(await submit?.(reply, [])).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        observedWorktrees.set(name, cwd);
        writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
        const report = { status: "completed" as const, summary: `${name} ok` };
        expect(await submit?.(JSON.stringify(report), [])).toBeNull();
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      // 1. Omitting limits.maxParallel (even when .cadence/config.json has concurrency.maxWorkers: 4)
      //    still degenerates cleanly to 1 direct Engineer without calling planRoute.
      const defaultRunId = randomUUID();
      f.workflows.command(defaultRunId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Single milestone default",
          spec: "Create one file.",
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(defaultRunId);
      expect(f.workflows.proposal(defaultRunId).plan.parallel).toBeUndefined();
      expect(planRouteSpy).not.toHaveBeenCalled();

      // 2. Explicit limits: { maxParallel: 4 } on a 1-milestone delivery triggers planRoute
      //    and runs Stage 1 tasks in distinct parallel child worktrees!
      const parallelRunId = randomUUID();
      f.workflows.command(parallelRunId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Single milestone parallel",
          spec: "Create part-a.txt and part-b.txt in parallel.",
          limits: { maxParallel: 4 },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(parallelRunId);
      expect(f.workflows.proposal(parallelRunId).plan.parallel).toBe(true);
      expect(planRouteSpy).toHaveBeenCalledTimes(1);
      const wtA = observedWorktrees.get("part-a");
      const wtB = observedWorktrees.get("part-b");
      expect(wtA).toBeTruthy();
      expect(wtB).toBeTruthy();
      expect(wtA).not.toBe(wtB);
      expect(wtA).toMatch(/tasks[/\\]w0-r0-part-a$/u);
      expect(wtB).toMatch(/tasks[/\\]w0-r0-part-b$/u);
      expect(existsSync(join(f.root, "part-a.txt"))).toBe(true);
      expect(existsSync(join(f.root, "part-b.txt"))).toBe(true);
    } finally {
      f.close();
    }
  }, 15_000);

  it("accumulates real event.usage.costUsd through runner.worker onto ledger.spentBudgetUsd and trips maxBudgetUsd circuit breaker", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "ok", command: "test -f README.md" }],
      },
    });
    try {
      const workerCosts: number[] = [];
      let planCalls = 0;
      const origWorker = f.workflows.runner.worker.bind(f.workflows.runner);
      vi.spyOn(f.workflows.runner, "worker").mockImplementation(
        async (...args) => {
          const out = await origWorker(...args);
          if (out.costUsd !== undefined) workerCosts.push(out.costUsd);
          return out;
        },
      );

      // Drive real WorkflowRunner.worker() -> launchWorkflowWorker -> onFrame(message-end.usage.costUsd).
      launchWorkerOverride.impl = async (prepared, cwd, _signal, options) => {
        const req = (prepared as unknown as { request: WorkerPublicRequest })
          .request;
        let seq = 1;
        const coverage = {
          observed: "complete" as const,
          source: "complete" as const,
          redacted: false,
          omissions: [],
        };
        const source = {
          disposition: "unavailable" as const,
          value: null,
        };
        const emit = (event: CaptureFrame["event"]) =>
          options.onFrame(
            {
              protocol: 2,
              childRunId: req.childRunId,
              workerSeq: seq++,
              observedMs: Date.now(),
              event,
            },
            [],
          );
        const submitTool = async (
          toolName: "cadence_route" | "cadence_report" | "cadence_verdict",
          payload: Record<string, unknown>,
          costUsd: number,
        ) => {
          if (options.onRouteCheck) {
            const objection = await options.onRouteCheck(
              JSON.stringify(payload),
              [],
            );
            expect(objection).toBeNull();
          }
          const body = canonicalJson({
            content: [{ type: "text", text: "ok" }],
            details: payload,
          });
          emit({
            kind: "message-start",
            messageId: "m1",
            role: "assistant",
            source,
            resultCallId: null,
          });
          emit({
            kind: "tool-start",
            callId: "c1",
            declaration: null,
            source,
            name: toolName,
            argsDetailId: null,
          });
          emit({
            kind: "detail-begin",
            detailId: "d1",
            descriptor: {
              field: "tool-result",
              encoding: "canonical-json",
              owner: {
                kind: "tool",
                callId: "c1",
                blockId: "b1",
                index: 0,
                stage: "result",
              },
            },
          });
          emit({
            kind: "detail-chunk",
            detailId: "d1",
            offset: 0,
            text: body,
          });
          emit({
            kind: "detail-end",
            detailId: "d1",
            bytes: Buffer.byteLength(body, "utf8"),
            sha256: "0".repeat(64),
            coverage,
          });
          emit({
            kind: "tool-end",
            callId: "c1",
            declaration: null,
            source,
            name: toolName,
            resultDetailId: "d1",
            isError: false,
            association: "execution-only",
            startObserved: true,
          });
          emit({
            kind: "message-end",
            messageId: "m1",
            finalDetailId: null,
            finalBlockCount: 0,
            stopReason: "stop",
            usage: {
              input: 120,
              output: 80,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 200,
              costUsd,
            },
          });
          options.onNative(
            {
              outcome: "completed",
              closure: "direct-child-closed",
              exitCode: 0,
              signal: null,
              durationMs: 5,
              stdin: "delivered",
              final: "valid",
              cleanup: "settled",
              capture: coverage,
            },
            "m1",
          );
          return { ...OK_RESULT };
        };

        if (req.purpose === "plan") {
          planCalls += 1;
          return submitTool(
            "cadence_route",
            {
              action: "plan",
              tasks: [
                {
                  id: "w0-step",
                  title: "Wave 0",
                  instructions: "Create budget-w0.txt",
                  writes: ["budget-w0.txt"],
                  after: [],
                  stage: 1,
                  writeScope: { allow: ["budget-w0.txt"] },
                },
              ],
            },
            0.35,
          );
        }
        if (req.purpose === "verify") {
          return submitTool(
            "cadence_verdict",
            {
              verdict: "approved",
              summary: "Verified cleanly",
              findings: [],
            },
            0.25,
          );
        }
        writeFileSync(join(cwd, "budget-w0.txt"), "ok\n");
        return submitTool(
          "cadence_report",
          { status: "completed", summary: "wrote budget-w0.txt" },
          0.4,
        );
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Track real USD budget across workers",
          spec: [
            "## Milestones",
            "- [m1] Wave 0 — budget-w0.txt",
            "- [m2] Wave 1 — halted by maxBudgetUsd",
          ].join("\n"),
          limits: { maxWaves: 4, maxBudgetUsd: 0.75 },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      // Planner ($0.35) + Engineer ($0.40) + Verifier ($0.25) = $1.00 >= $0.75 maxBudgetUsd!
      // Wave 0 was already verified before the cap was crossed, so it MUST land and
      // checkpoint cleanly onto main, and pause cleanly at Wave 1 BEFORE Wave 1's Planner runs!
      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw new Error("expected paused run");
      expect(workerCosts, view.response.run.notice).toEqual([0.35, 0.4, 0.25]);
      expect(planCalls).toBe(1);
      expect(view.response.run.status).toBe("paused");
      const ledger = readV2Ledger(f.workflows.store, runId);
      expect(ledger.spentBudgetUsd).toBe(1);
      expect(ledger.waves[0].status).toBe("done");
      expect(ledger.waves[0].checkpointCommit).toBeTruthy();
      expect(f.git("rev-parse", "refs/heads/main")).toBe(
        ledger.waves[0].checkpointCommit,
      );
      expect(f.git("rev-parse", ledger.waves[0].checkpointRef!)).toBe(
        ledger.waves[0].checkpointCommit,
      );
      expect(existsSync(join(f.root, "budget-w0.txt"))).toBe(true);
      expect(readFileSync(join(f.root, "budget-w0.txt"), "utf8")).toBe("ok\n");
      expect(ledger.activePause?.waveIndex).toBe(1);
      expect(ledger.activePause?.completedWaves).toEqual([0]);
      expect(ledger.activePause?.reason).toBe("budget-or-wave-cap");
      expect(ledger.activePause?.summary).toContain("$1.00");
      expect(view.response.run.mergedCommit).toBe(
        ledger.waves[0].checkpointCommit,
      );
    } finally {
      f.close();
    }
  }, 15_000);

  it("resets live.run.mergedCommit in alignWaveWorktree and preserves prior per-task retries/scopeViolations/evidence across wave retries", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [
          {
            name: "wave-files",
            command: "test -f README.md",
          },
        ],
      },
    });
    try {
      let wave0Attempt = 0;
      let wave1MergedCommitBeforeLand: string | null | undefined;
      let wave1IntegrationBeforeLand:
        | { status: string; after: string | null }
        | undefined;
      let observedKeepTaskOnRetry:
        | { retries: number; scopeViolations: number; evidence: string[] }
        | undefined;
      let observedFreshTaskOnRetry:
        | { retries: number; scopeViolations: number; evidence: string[] }
        | undefined;

      const origAssignments = f.workflows.planner.assignments.bind(
        f.workflows.planner,
      );
      vi.spyOn(f.workflows.planner, "assignments").mockImplementation(
        async (live, cwd, proposal) => {
          const waveIndex = live.epic?.currentWave ?? 0;
          if (waveIndex === 0 && wave0Attempt === 0) {
            wave0Attempt += 1;
            const keep = live.waveDetail!.tasks.find(
              (t) => t.id === "keep-task",
            )!;
            keep.state = "failed";
            keep.scopeViolations = 1;
            keep.evidence = ["attempt-0-violation"];
            throw new Error("wave 0 attempt 0 retryable failure");
          }
          if (waveIndex === 0 && wave0Attempt === 1) {
            wave0Attempt += 1;
            const keep = live.waveDetail!.tasks.find(
              (t) => t.id === "keep-task",
            )!;
            const fresh = live.waveDetail!.tasks.find(
              (t) => t.id === "fresh-task",
            )!;
            observedKeepTaskOnRetry = {
              retries: keep.retries,
              scopeViolations: keep.scopeViolations,
              evidence: [...keep.evidence],
            };
            observedFreshTaskOnRetry = {
              retries: fresh.retries,
              scopeViolations: fresh.scopeViolations,
              evidence: [...fresh.evidence],
            };
          }
          if (waveIndex === 1) {
            wave1MergedCommitBeforeLand = live.run.mergedCommit;
            wave1IntegrationBeforeLand = live.delivery
              ? {
                  status: live.delivery.view.integration.status,
                  after: live.delivery.view.integration.after,
                }
              : undefined;
          }
          return origAssignments(live, cwd, proposal);
        },
      );

      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: "ok",
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const tasks =
            waveIndex === 0
              ? wave0Attempt === 0
                ? [
                    {
                      id: "keep-task",
                      title: "Keep task",
                      instructions: "Write keep-task.txt",
                      writes: ["keep-task.txt"],
                      after: [],
                      stage: 1,
                      writeScope: { allow: ["keep-task.txt"] },
                    },
                  ]
                : [
                    {
                      id: "keep-task",
                      title: "Keep task",
                      instructions: "Write keep-task.txt",
                      writes: ["keep-task.txt"],
                      after: [],
                      stage: 1,
                      writeScope: { allow: ["keep-task.txt"] },
                    },
                    {
                      id: "fresh-task",
                      title: "Fresh task",
                      instructions: "Write fresh-task.txt",
                      writes: ["fresh-task.txt"],
                      after: ["keep-task"],
                      stage: 2,
                      writeScope: { allow: ["fresh-task.txt"] },
                    },
                  ]
              : [
                  {
                    id: "wave1-task",
                    title: "Wave 1",
                    instructions: "Write wave1-task.txt",
                    writes: ["wave1-task.txt"],
                    after: [],
                    stage: 1,
                    writeScope: { allow: ["wave1-task.txt"] },
                  },
                ];
          const reply = JSON.stringify({ action: "plan", tasks });
          expect(await submit?.(reply, [])).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
        const report = { status: "completed" as const, summary: `${name} ok` };
        expect(await submit?.(JSON.stringify(report), [])).toBeNull();
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Verify alignWaveWorktree mergedCommit reset and retry task counter preservation",
          spec: [
            "## Milestones",
            "- [m1] Wave 0 — keep.txt and fresh.txt",
            "- [m2] Wave 1 — w1.txt",
          ].join("\n"),
          limits: {
            maxWaves: 4,
            maxParallel: 2,
            maxWaveRetries: 2,
            maxTaskRetries: 2,
            maxScopeViolations: 3,
          },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      // 1. Wave retry preserved prior retries, scopeViolations, and evidence for matching task.id
      //    while initializing new task IDs at 0 / [].
      expect(observedKeepTaskOnRetry).toEqual({
        retries: 1,
        scopeViolations: 1,
        evidence: ["attempt-0-violation"],
      });
      expect(observedFreshTaskOnRetry).toEqual({
        retries: 0,
        scopeViolations: 0,
        evidence: [],
      });

      const ledger = readEpicLedger(f.workflows.store, runId)!;
      expect(ledger.status).toBe("completed");
      expect(ledger.waves[0].checkpointCommit).not.toBe(
        ledger.waves[1].checkpointCommit,
      );

      // 2. alignWaveWorktree reset delivery.view.integration to pending/after:null before Wave 1 landed
      //    while preserving live.run.mergedCommit === wave0Commit!
      expect(wave1IntegrationBeforeLand).toEqual({
        status: "pending",
        after: null,
      });
      expect(wave1MergedCommitBeforeLand).toBe(
        ledger.waves[0].checkpointCommit,
      );

      const w0Detail = readWaveDetail(
        f.workflows.store,
        runId,
        readV2Ledger(f.workflows.store, runId).waves[0].milestoneId,
      )!;
      const settledKeep = w0Detail.tasks.find((t) => t.id === "keep-task")!;
      expect(settledKeep.retries).toBe(1);
      expect(settledKeep.scopeViolations).toBe(1);
      expect(settledKeep.evidence).toEqual(["attempt-0-violation"]);
    } finally {
      f.close();
    }
  }, 15_000);

  it("lands and completes a verified single-wave delivery even when its final Verifier crosses maxBudgetUsd", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "single-ok", command: "test -f single-budget.txt" }],
      },
    });
    try {
      launchWorkerOverride.impl = async (prepared, cwd, _signal, options) => {
        const req = (prepared as unknown as { request: WorkerPublicRequest })
          .request;
        let seq = 1;
        const coverage = {
          observed: "complete" as const,
          source: "complete" as const,
          redacted: false,
          omissions: [],
        };
        const source = {
          disposition: "unavailable" as const,
          value: null,
        };
        const emit = (event: CaptureFrame["event"]) =>
          options.onFrame(
            {
              protocol: 2,
              childRunId: req.childRunId,
              workerSeq: seq++,
              observedMs: Date.now(),
              event,
            },
            [],
          );
        const submitTool = async (
          toolName: "cadence_report" | "cadence_verdict",
          payload: Record<string, unknown>,
          costUsd: number,
        ) => {
          if (options.onRouteCheck) {
            const objection = await options.onRouteCheck(
              JSON.stringify(payload),
              [],
            );
            expect(objection).toBeNull();
          }
          const body = canonicalJson({
            content: [{ type: "text", text: "ok" }],
            details: payload,
          });
          emit({
            kind: "message-start",
            messageId: "m1",
            role: "assistant",
            source,
            resultCallId: null,
          });
          emit({
            kind: "tool-start",
            callId: "c1",
            declaration: null,
            source,
            name: toolName,
            argsDetailId: null,
          });
          emit({
            kind: "detail-begin",
            detailId: "d1",
            descriptor: {
              field: "tool-result",
              encoding: "canonical-json",
              owner: {
                kind: "tool",
                callId: "c1",
                blockId: "b1",
                index: 0,
                stage: "result",
              },
            },
          });
          emit({
            kind: "detail-chunk",
            detailId: "d1",
            offset: 0,
            text: body,
          });
          emit({
            kind: "detail-end",
            detailId: "d1",
            bytes: Buffer.byteLength(body, "utf8"),
            sha256: "0".repeat(64),
            coverage,
          });
          emit({
            kind: "tool-end",
            callId: "c1",
            declaration: null,
            source,
            name: toolName,
            resultDetailId: "d1",
            isError: false,
            association: "execution-only",
            startObserved: true,
          });
          emit({
            kind: "message-end",
            messageId: "m1",
            finalDetailId: null,
            finalBlockCount: 0,
            stopReason: "stop",
            usage: {
              input: 100,
              output: 50,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 150,
              costUsd,
            },
          });
          options.onNative(
            {
              outcome: "completed",
              closure: "direct-child-closed",
              exitCode: 0,
              signal: null,
              durationMs: 5,
              stdin: "delivered",
              final: "valid",
              cleanup: "settled",
              capture: coverage,
            },
            "m1",
          );
          return { ...OK_RESULT };
        };

        if (req.purpose === "verify") {
          return submitTool(
            "cadence_verdict",
            { verdict: "approved", summary: "ok", findings: [] },
            0.35,
          );
        }
        writeFileSync(join(cwd, "single-budget.txt"), "verified\n");
        return submitTool(
          "cadence_report",
          { status: "completed", summary: "wrote single-budget.txt" },
          0.4,
        );
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Single-wave budget finish",
          spec: "Create single-budget.txt and verify it exists.",
          limits: { maxBudgetUsd: 0.5 },
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw new Error("expected completed run");
      expect(view.response.run.status, view.response.run.notice).toBe(
        "completed",
      );
      expect(readFileSync(join(f.root, "single-budget.txt"), "utf8")).toBe(
        "verified\n",
      );
      const ledger = readEpicLedger(f.workflows.store, runId)!;
      expect(ledger.status).toBe("completed");
      expect(ledger.spentBudgetUsd).toBe(0.75);
      expect(view.response.run.mergedCommit).toBe(
        ledger.waves[0].checkpointCommit,
      );
    } finally {
      f.close();
    }
  });

  const runWave1PreservationScenario = async (
    mode: "pause" | "cancel" | "fail",
  ) => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "w0-ok", command: "test -f wave0.txt" }],
      },
    });
    try {
      const origBranchHead = f.workflows.merge.branchHead.bind(
        f.workflows.merge,
      );
      if (mode === "fail") {
        vi.spyOn(f.workflows.merge, "branchHead").mockImplementation(
          async (live) => {
            if ((live.epic?.currentWave ?? 0) === 1) {
              // Also clear mergedCommit to prove defense-in-depth restore in
              // runMultiWaveEpic / workflows.ts finally settlement!
              live.run.mergedCommit = null;
              throw new Error("unhandled wave 1 git failure");
            }
            return origBranchHead(live);
          },
        );
      }
      const origAssignments = f.workflows.planner.assignments.bind(
        f.workflows.planner,
      );
      vi.spyOn(f.workflows.planner, "assignments").mockImplementation(
        async (live, cwd, proposal) => {
          const waveIndex = live.epic?.currentWave ?? 0;
          if (waveIndex === 1) {
            if (mode === "pause") {
              throw Object.assign(new Error("Wave 1 scope breaker"), {
                breakerReason: "conflict-or-scope",
                taskId: "w1",
                evidence: ["touched protected file"],
              });
            }
            if (mode === "cancel") {
              f.workflows.command(randomUUID(), f.epoch, {
                action: "cancel",
                runId: live.run.id,
              });
              throw new Error("canceled mid-wave-1");
            }
          }
          return origAssignments(live, cwd, proposal);
        },
      );

      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: "ok",
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: `w${waveIndex}`,
                title: `Wave ${waveIndex}`,
                instructions: `Write wave${waveIndex}.txt`,
                writes: [`wave${waveIndex}.txt`],
                after: [],
              },
            ],
          });
          expect(await submit?.(reply, [])).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, `wave${waveIndex}.txt`), `wave${waveIndex}\n`);
        const report = { status: "completed" as const, summary: "done" };
        expect(await submit?.(JSON.stringify(report), [])).toBeNull();
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: `Preserve mergedCommit on Wave 1 ${mode}`,
          spec: [
            "## Milestones",
            "- [m1] Wave 0 — wave0.txt",
            "- [m2] Wave 1 — wave1.txt",
          ].join("\n"),
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const ledger = readEpicLedger(f.workflows.store, runId)!;
      const wave0Commit = ledger.waves[0].checkpointCommit;
      expect(wave0Commit).toBeTruthy();
      expect(f.git("rev-parse", "refs/heads/main")).toBe(wave0Commit);

      const rawState = JSON.parse(
        readFileSync(f.workflows.store.path(runId, "state.json"), "utf8"),
      ) as { status: string; mergedCommit: string | null };
      expect(rawState.mergedCommit, mode).toBe(wave0Commit);
      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw new Error("expected workflow run");
      expect(view.response.run.mergedCommit, mode).toBe(wave0Commit);
      if (mode === "pause") expect(rawState.status).toBe("paused");
      if (mode === "cancel") expect(rawState.status).toBe("canceled");
      if (mode === "fail") expect(rawState.status).toBe("failed");
    } finally {
      f.close();
    }
  };

  it("preserves wave0 mergedCommit in state.json when Wave 1 pauses on a circuit breaker after Wave 0 merged", async () => {
    await runWave1PreservationScenario("pause");
  }, 15_000);

  it("preserves wave0 mergedCommit in state.json when Wave 1 is canceled after Wave 0 merged", async () => {
    await runWave1PreservationScenario("cancel");
  }, 15_000);

  it("preserves wave0 mergedCommit in state.json when Wave 1 fails after Wave 0 merged", async () => {
    await runWave1PreservationScenario("fail");
  }, 15_000);

  it("refuses with quarantine instead of reusing wave0Commit as wave-1 if lander.land returns without updating delivery.view.integration", async () => {
    const f = createEpicRepoFixture({
      config: {
        checks: [{ name: "w0-ok", command: "test -f wave0.txt" }],
      },
    });
    try {
      const origLand = f.workflows.lander.land.bind(f.workflows.lander);
      vi.spyOn(f.workflows.lander, "land").mockImplementation(
        async (live, integration, proposal) => {
          if ((live.epic?.currentWave ?? 0) === 1) {
            // Stale-OID simulation: return on Wave 1 without setting
            // delivery.view.integration.status = "applied" / after = newCommit,
            // while live.run.mergedCommit still holds wave0Commit!
            return;
          }
          return origLand(live, integration, proposal);
        },
      );

      f.workflows.runner.worker = async (
        live,
        cwd,
        name,
        _prompt,
        ro,
        _version,
        _roots,
        kind,
        _label,
        submit,
      ) => {
        const waveIndex = live.epic?.currentWave ?? 0;
        const step = f.workflows.runner.step(live, name, kind, randomUUID());
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: "ok",
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: `w${waveIndex}`,
                title: `Wave ${waveIndex}`,
                instructions: `Write wave${waveIndex}.txt`,
                writes: [`wave${waveIndex}.txt`],
                after: [],
              },
            ],
          });
          expect(await submit?.(reply, [])).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          f.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        writeFileSync(join(cwd, `wave${waveIndex}.txt`), `wave${waveIndex}\n`);
        const report = { status: "completed" as const, summary: "done" };
        expect(await submit?.(JSON.stringify(report), [])).toBeNull();
        f.workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
        return { result: OK_RESULT, step, report };
      };

      const runId = randomUUID();
      f.workflows.command(runId, f.epoch, {
        action: "deliver",
        plan: {
          goal: "Reject stale-OID wave-1 checkpoint reuse",
          spec: [
            "## Milestones",
            "- [m1] Wave 0 — wave0.txt",
            "- [m2] Wave 1 — lander returns without integration.after",
          ].join("\n"),
        } as unknown as WorkflowPlan,
        model: f.version,
      });
      await f.workflows.join(runId);

      const view = f.workflows.view(runId);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw new Error("expected workflow run");
      const run = view.response.run;
      expect(run.status).toBe("failed");
      expect(run.notice).toContain("quarantine");

      const ledger = readEpicLedger(f.workflows.store, runId)!;
      const wave0Commit = ledger.waves[0].checkpointCommit;
      expect(wave0Commit).toBeTruthy();
      expect(ledger.waves[0].status).toBe("done");
      expect(ledger.waves[1].checkpointCommit).toBeNull();
      expect(ledger.waves[1].checkpointRef).toBeNull();
      expect(ledger.waves[1].status).not.toBe("done");
      expect(ledger.waves[1].status).not.toBe("merged");

      // Wave 1 checkpoint ref MUST NOT have been pinned to wave0Commit!
      expect(() =>
        f.git("rev-parse", "--verify", epicCheckpointRef(ledger.epicId, 1)),
      ).toThrow();

      // Already-merged Wave 0 commit is STILL preserved in state.json!
      const rawState = JSON.parse(
        readFileSync(f.workflows.store.path(runId, "state.json"), "utf8"),
      ) as { status: string; mergedCommit: string | null };
      expect(rawState.status).toBe("failed");
      expect(rawState.mergedCommit).toBe(wave0Commit);
    } finally {
      f.close();
    }
  }, 15_000);
});
