import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import { epicCheckpointRef } from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { readEpicLedger } from "../src/service/workflows/epic-store.ts";
import { Workflows } from "../src/service/workflows.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=Epic fixture",
  "-c",
  "user.email=epic@example.invalid",
  "-c",
  "core.hooksPath=/dev/null",
];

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
          const route = {
            action: "plan" as const,
            waveIndex,
            milestones: [live.epic!.waves[waveIndex].milestoneIds[0]],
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
        "- [m1] Wave 0 foundation — wave0.txt exists",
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

      const pausedLedger = readEpicLedger(f.workflows.store, runId)!;
      expect(pausedLedger.status).toBe("blocked");
      expect(pausedLedger.currentWave).toBe(1);
      expect(pausedLedger.waves[0].status).toBe("done");
      expect(pausedLedger.waves[0].checkpointCommit).toBeTruthy();
      const wave0Commit = pausedLedger.waves[0].checkpointCommit!;
      expect(f.git("rev-parse", "refs/heads/main")).toBe(wave0Commit);
      expect(f.git("rev-parse", pausedLedger.waves[0].checkpointRef!)).toBe(
        wave0Commit,
      );
      expect(pausedLedger.waves[1].status).toBe("blocked");
      expect(pausedLedger.waves[1].retries).toBe(2); // exceeded maxWaveRetries=1
      expect(pausedLedger.waves[2].status).toBe("pending");
      expect(pausedLedger.activeBreaker).not.toBeNull();
      expect(pausedLedger.activeBreaker?.reason).toBe("retry-limit");
      expect(pausedLedger.activeBreaker?.waveIndex).toBe(1);
      expect(pausedLedger.activeBreaker?.completedWaves).toEqual([0]);
      expect(pausedLedger.activeBreaker?.options).toEqual([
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

      // Now fix Wave 1 behavior and resume in-place with the active breakerId!
      allowWave1Success = true;
      const breakerId = pausedLedger.activeBreaker!.id;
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

      const finalLedger = readEpicLedger(f.workflows.store, runId)!;
      expect(finalLedger.status).toBe("completed");
      expect(finalLedger.activeBreaker).toBeNull();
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
      expect(finalLedger.waves[1].breaker?.resolution?.action).toBe(
        "retry-wave",
      );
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
  });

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

      const paused = readEpicLedger(f.workflows.store, runId)!;
      expect(paused.status).toBe("blocked");
      expect(paused.activeBreaker?.reason).toBe("budget-or-wave-cap");
      expect(paused.activeBreaker?.completedWaves).toEqual([0]);
      const wave0Commit = paused.waves[0].checkpointCommit!;

      const aborted = f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId: paused.activeBreaker!.id,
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
  });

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
          // Simulate Phase B attaching an approved verifierVerdict onto live.epic.
          if (live.epic?.waves[0]) {
            live.epic.waves[0].verifierVerdict = {
              verdict: "approved",
              summary: "Wave 0 diff satisfies m1 acceptance",
              findings: [],
              reviewedAt: Date.now(),
              attempt: 1,
            };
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

      const paused = readEpicLedger(f.workflows.store, runId)!;
      expect(paused.status).toBe("blocked");
      expect(paused.waves[0].verifierVerdict?.verdict).toBe("approved");
      expect(paused.activeBreaker?.reason).toBe("conflict-or-scope");
      expect(paused.activeBreaker?.taskId).toBe("w1");
      expect(paused.activeBreaker?.completedWaves).toEqual([0]);
      const wave0Commit = paused.waves[0].checkpointCommit!;

      // Resolve breaker via `decision: "rollback-wave"` -> restores Wave 0 checkpoint cleanly.
      f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId: paused.activeBreaker!.id,
        decision: "rollback-wave",
      });
      await f.workflows.join(runId);

      expect(f.git("rev-parse", "refs/heads/main")).toBe(wave0Commit);
      const afterRollback = readEpicLedger(f.workflows.store, runId)!;
      expect(afterRollback.activeBreaker).not.toBeNull();
      expect(afterRollback.activeBreaker?.waveIndex).toBe(1);
      expect(afterRollback.activeBreaker?.completedWaves).toEqual([0]);
      expect(afterRollback.waves[0].status).toBe("done");
      expect(afterRollback.waves[1].status).toBe("pending");
      expect(afterRollback.currentWave).toBe(1);
    } finally {
      f.close();
    }
  });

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
            const w1 = live.epic!.waves[1];
            w1.tasks[0].scopeViolations = 5;
            w1.tasks[0].specDispute = {
              id: "disp-w1",
              taskId: w1.tasks[0].id,
              kind: "contradiction",
              expected: "A",
              observed: "B",
              proposal: "Clarify",
            };
            w1.verifierVerdict = {
              verdict: "escalate",
              summary: "Needs user sign-off before proceeding",
              findings: [{ severity: "blocker", detail: "Scope drift" }],
              reviewedAt: Date.now(),
              attempt: 1,
            };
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

      const paused = readEpicLedger(f.workflows.store, runId)!;
      expect(paused.status).toBe("blocked");
      expect(paused.currentWave).toBe(1);
      expect(paused.activeBreaker).not.toBeNull();
      expect(paused.waves[1].verifierVerdict?.verdict).toBe("escalate");
      expect(paused.waves[1].tasks[0].scopeViolations).toBe(5);
      expect(paused.waves[1].tasks[0].specDispute?.id).toBe("disp-w1");

      // Resume with decision: "resume" -> clears stale violations/dispute/verdict and completes Wave 1!
      f.workflows.command(randomUUID(), f.epoch, {
        action: "resume",
        runId,
        breakerId: paused.activeBreaker!.id,
        decision: "resume",
        note: "Clarified requirement; proceed",
      });
      await f.workflows.join(runId);

      const done = readEpicLedger(f.workflows.store, runId)!;
      expect(done.status).toBe("completed");
      expect(done.activeBreaker).toBeNull();
      expect(done.waves[1].status).toBe("done");
      expect(existsSync(join(f.root, "wave1.txt"))).toBe(true);
    } finally {
      f.close();
    }
  });
});
