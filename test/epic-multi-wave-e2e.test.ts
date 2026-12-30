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
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preparePlanArguments } from "../src/coordinator-tools.ts";
import {
  formatEpicCliSummary,
  formatWaveDagLines,
} from "../src/native-workflow-summary.ts";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  EPIC_SCHEMA_V2,
  epicCheckpointRef,
  isEpicLedgerV2,
} from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { PrivateFiles } from "../src/service/private-files.ts";
import { parseWorktrees } from "../src/service/workflow-landing.ts";
import {
  loadRevisionAgreement,
  readEpicLedger,
  readWaveDetail,
} from "../src/service/workflows/epic-store.ts";
import { WorkflowReader } from "../src/service/workflows/reader.ts";
import { Workflows } from "../src/service/workflows.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=Epic E2E",
  "-c",
  "user.email=e2e@example.invalid",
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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeRepoFile(root: string, rel: string, body: string) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

describe("Cross-module multi-wave rolling Epic E2E (Scenario 3)", () => {
  it("executes slim { goal, spec } across 2 waves with parallel Stage 1 worktrees, Stage 2 integration, independent verifier, clean Wave 1 context, checkpoint refs, and readonly projection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "epic-multi-wave-e2e-"));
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
    git("config", "user.name", "Epic E2E");
    git("config", "user.email", "e2e@example.invalid");
    writeRepoFile(root, "README.md", "# Multi-wave E2E fixture\n");
    writeRepoFile(root, ".gitignore", "node_modules/\n");
    writeRepoFile(
      root,
      ".cadence/config.json",
      JSON.stringify(
        {
          concurrency: { maxWorkers: 2 },
          checks: [
            {
              name: "unit-fast",
              command: "test -f README.md && echo FAST_OK",
              tier: "fast",
              scope: "worktree",
              outputAssertions: {
                mustMatch: ["FAST_OK"],
                mustNotMatch: ["FAIL_MARKER"],
              },
            },
            {
              name: "integration-gate",
              command:
                "test -f src/index.ts && grep -q alpha src/index.ts && grep -q beta src/index.ts && echo INTEGRATION_OK",
              tier: "integration",
              scope: "integration-only",
              resourceLock: "e2e-integration-db",
              outputAssertions: {
                mustMatch: ["INTEGRATION_OK"],
                mustNotMatch: ["FAIL_MARKER"],
              },
            },
          ],
        },
        null,
        2,
      ),
    );
    git("add", "-A");
    git("commit", "-qm", "initial");

    const coordination = new ServiceCoordination(root, state);
    const lease = coordination.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: "http://127.0.0.1:31490",
      policyIdentity: "c".repeat(64),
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
      model: "fake-e2e",
      api: "openai-completions" as const,
      thinking: "off" as const,
    };
    const execution = { cwd: root, checkoutRoot: root, version, model };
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

    const checkExecutions: { name: string; cwd: string; scope?: string }[] = [];
    workflows.runner.run = async (
      targetLive,
      cwd,
      operation,
      runOptions = {},
    ) => {
      if (!runOptions.uninterruptible && targetLive.abort.signal.aborted)
        throw new Error("canceled");
      if ("check" in operation) {
        checkExecutions.push({
          name: operation.check.name,
          cwd,
          scope: operation.check.scope,
        });
      }
      const runCwd =
        "check" in operation
          ? workflows.store.executionCwd(
              targetLive,
              cwd,
              runOptions.cwdRelative,
            )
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
                ...(runOptions.index
                  ? { GIT_INDEX_FILE: runOptions.index }
                  : {}),
              },
            });
      return {
        ...OK_RESULT,
        outcome: done.status === 0 ? "completed" : "failed",
        exitCode: done.status,
        output: `${done.stdout}${done.stderr}`.trim(),
      };
    };

    const WAVE0_PLANNER_SECRET = "WAVE0_PLANNER_INTERNAL_REASONING_TOKEN";
    const WAVE0_BUILDER_SECRET = "WAVE0_BUILDER_TRANSCRIPT_SECRET_TOKEN";
    const stage1Worktrees = new Map<string, string>();
    const observedPlannerPrompts = new Map<number, string>();
    const observedEngineerPrompts = new Map<string, string>();
    const observedPlannerDesigns = new Map<number, string>();
    const observedVerifierPrompts = new Map<number, string>();
    let wave1PlannerObservedHead = "";
    let wave1PlannerObservedFiles: Record<string, string> = {};
    let wave0MergedCommitAtWave1Start = "";

    workflows.runner.worker = async (
      live,
      cwd,
      name,
      prompt,
      ro,
      _version,
      _roots,
      kind,
      _label,
      submit,
    ) => {
      const waveIndex = live.epic?.currentWave ?? 0;
      const step = workflows.runner.step(live, name, kind, randomUUID());

      if (ro && kind === "planning") {
        observedPlannerPrompts.set(waveIndex, prompt);
        observedPlannerDesigns.set(waveIndex, live.proposal?.plan.design ?? "");

        if (waveIndex === 0) {
          const route = {
            action: "plan" as const,
            waveIndex: 0,
            milestones: ["m1"],
            hotspots: ["src/index.ts"],
            reason: `Stage 1 parallel alpha/beta + Stage 2 index (${WAVE0_PLANNER_SECRET})`,
            tasks: [
              {
                id: "w0-alpha",
                title: "Create src/alpha.ts",
                instructions: "Write src/alpha.ts",
                writes: ["src/alpha.ts"],
                after: [],
                stage: 1 as const,
                writeScope: {
                  allow: ["src/alpha.ts"],
                  denyHotspots: ["src/index.ts"],
                },
                acceptance: {
                  greenCriteria: {
                    description: "src/alpha.ts exports ALPHA",
                  },
                },
              },
              {
                id: "w0-beta",
                title: "Create src/beta.ts",
                instructions: "Write src/beta.ts",
                writes: ["src/beta.ts"],
                after: [],
                stage: 1 as const,
                writeScope: {
                  allow: ["src/beta.ts"],
                  denyHotspots: ["src/index.ts"],
                },
                acceptance: {
                  greenCriteria: {
                    description: "src/beta.ts exports BETA",
                  },
                },
              },
              {
                id: "w0-index",
                title: "Wire src/index.ts",
                instructions: "Combine alpha and beta in src/index.ts",
                writes: ["src/index.ts"],
                after: ["w0-alpha", "w0-beta"],
                stage: 2 as const,
                writeScope: { allow: ["src/index.ts"] },
                acceptance: {
                  greenCriteria: {
                    description: "src/index.ts re-exports alpha and beta",
                  },
                },
              },
            ],
          };
          const reply = JSON.stringify(route);
          const feedback = await submit?.(reply, []);
          expect(feedback).toBeNull();
          const result = { ...OK_RESULT, text: reply };
          workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }

        // Wave 1 Planner: inspect actual HEAD and committed Wave 0 files in `cwd`.
        wave1PlannerObservedHead = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd,
          encoding: "utf8",
        }).trim();
        wave0MergedCommitAtWave1Start =
          live.epic?.waves[0]?.checkpointCommit ?? "";
        wave1PlannerObservedFiles = {
          alpha: readFileSync(join(cwd, "src/alpha.ts"), "utf8"),
          beta: readFileSync(join(cwd, "src/beta.ts"), "utf8"),
          index: readFileSync(join(cwd, "src/index.ts"), "utf8"),
        };

        const route = {
          action: "plan" as const,
          waveIndex: 1,
          milestones: ["m2"],
          tasks: [
            {
              id: "w1-consumer",
              title: "Create src/consumer.ts",
              instructions: "Consume src/index.ts from Wave 0 HEAD",
              writes: ["src/consumer.ts"],
              after: [],
              stage: 1 as const,
              writeScope: { allow: ["src/consumer.ts"] },
              acceptance: {
                greenCriteria: {
                  description: "src/consumer.ts references Wave 0 index",
                },
              },
            },
          ],
        };
        const reply = JSON.stringify(route);
        const feedback = await submit?.(reply, []);
        expect(feedback).toBeNull();
        const result = { ...OK_RESULT, text: reply };
        workflows.runner.finishStep(live, step, result);
        return { result, step, report: null };
      }

      if (ro && kind === "review") {
        observedVerifierPrompts.set(waveIndex, prompt);
        const verdict = JSON.stringify({
          verdict: "approved",
          summary: `Independent verifier approved wave ${waveIndex} diff and host checks`,
          findings: [],
          checkedCommands: ["unit-fast", "integration-gate"],
        });
        const result = { ...OK_RESULT, text: verdict };
        workflows.runner.finishStep(live, step, result);
        return { result, step, report: null };
      }

      // Implementation builders (Stage 1 parallel worktrees, Stage 2 integration, Wave 1).
      observedEngineerPrompts.set(name, prompt);
      let summary = `implemented ${name}`;
      if (name === "w0-alpha") {
        stage1Worktrees.set("w0-alpha", cwd);
        writeRepoFile(cwd, "src/alpha.ts", 'export const ALPHA = "alpha";\n');
        summary = `wrote src/alpha.ts (${WAVE0_BUILDER_SECRET})`;
      } else if (name === "w0-beta") {
        stage1Worktrees.set("w0-beta", cwd);
        writeRepoFile(cwd, "src/beta.ts", 'export const BETA = "beta";\n');
        summary = `wrote src/beta.ts (${WAVE0_BUILDER_SECRET})`;
      } else if (name === "w0-index") {
        // Stage 2 runs on the integration worktree where both Stage 1 commits are integrated.
        const alpha = readFileSync(join(cwd, "src/alpha.ts"), "utf8");
        const beta = readFileSync(join(cwd, "src/beta.ts"), "utf8");
        expect(alpha).toContain("ALPHA");
        expect(beta).toContain("BETA");
        writeRepoFile(
          cwd,
          "src/index.ts",
          'export { ALPHA } from "./alpha.ts";\nexport { BETA } from "./beta.ts";\n',
        );
        summary = `integrated src/index.ts (${WAVE0_BUILDER_SECRET})`;
      } else if (name === "w1-consumer") {
        const indexBody = readFileSync(join(cwd, "src/index.ts"), "utf8");
        expect(indexBody).toContain("./alpha.ts");
        expect(indexBody).toContain("./beta.ts");
        writeRepoFile(
          cwd,
          "src/consumer.ts",
          'import { ALPHA, BETA } from "./index.ts";\nexport const COMBINED = `${ALPHA}+${BETA}`;\n',
        );
        summary = "wrote src/consumer.ts against Wave 0 HEAD";
      } else {
        throw new Error(`unexpected worker invocation: ${name} (${kind})`);
      }

      const report = { status: "completed" as const, summary };
      const feedback = await submit?.(JSON.stringify(report), []);
      expect(feedback).toBeNull();
      workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
      return { result: OK_RESULT, step, report };
    };

    const runId = randomUUID();
    try {
      // Phase 0 slim `cadence_deliver` normalization (with benign empty placeholders)
      // feeding straight into Phase A rolling-wave Epic admission.
      const normalizedPlan = preparePlanArguments({
        goal: "Build alpha/beta core in Wave 0 and consumer in Wave 1",
        spec: [
          "## Milestones",
          "- [m1] Core alpha/beta modules and index — src/index.ts exports ALPHA and BETA [preserve-asset:src/alpha.ts]",
          "- [m2] Consumer module — src/consumer.ts imports ALPHA and BETA from Wave 0 HEAD",
          "## Non-Goals",
          "- No remote git push",
        ].join("\n"),
        checks: "",
        delivery: "local-merge",
        installs: false,
        limits: { maxWaves: 4, maxParallel: 2 },
      }) as unknown as WorkflowPlan;

      workflows.command(runId, epoch, {
        action: "deliver",
        plan: normalizedPlan,
        model: version,
      });
      await workflows.join(runId);

      // 1. Parallel Stage 1 tasks ran in distinct isolated detached worktrees.
      const alphaWt = stage1Worktrees.get("w0-alpha");
      const betaWt = stage1Worktrees.get("w0-beta");
      expect(alphaWt).toBeTruthy();
      expect(betaWt).toBeTruthy();
      expect(alphaWt).not.toBe(betaWt);
      expect(alphaWt).not.toBe(root);
      expect(betaWt).not.toBe(root);

      // 2. Integration-only check NEVER ran inside Stage 1 child worktrees, and DID run on integration!
      const integrationChecks = checkExecutions.filter(
        (c) => c.name === "integration-gate",
      );
      expect(integrationChecks.length).toBeGreaterThanOrEqual(2);
      for (const exec of integrationChecks) {
        expect(exec.cwd).not.toBe(alphaWt);
        expect(exec.cwd).not.toBe(betaWt);
      }

      // 3. Wave 1 Planner ran in a brand-new clean context (ZERO Wave 0 transcript leakage)
      //    AND read the real committed files from Wave 0's merged HEAD!
      const wave1Prompt = observedPlannerPrompts.get(1) ?? "";
      const wave1Design = observedPlannerDesigns.get(1) ?? "";
      expect(wave1Prompt).not.toContain(WAVE0_PLANNER_SECRET);
      expect(wave1Prompt).not.toContain(WAVE0_BUILDER_SECRET);
      expect(wave1Design).not.toContain(WAVE0_PLANNER_SECRET);
      expect(wave1Design).not.toContain(WAVE0_BUILDER_SECRET);
      expect(wave1Design).toContain(wave0MergedCommitAtWave1Start);
      expect(wave1Design).toContain("Wave 0 [m1]");
      expect(wave1PlannerObservedHead).toBe(wave0MergedCommitAtWave1Start);
      const evidence = JSON.parse(wave1Prompt.split("\n").at(-1)!)
        .progressLedger.previousWave;
      expect(evidence.checkpoint).toBe(wave0MergedCommitAtWave1Start);
      expect(evidence.changedFiles).toEqual([
        "src/alpha.ts",
        "src/beta.ts",
        "src/index.ts",
      ]);
      expect(wave1PlannerObservedFiles.alpha).toContain("ALPHA");
      expect(wave1PlannerObservedFiles.beta).toContain("BETA");
      expect(wave1PlannerObservedFiles.index).toContain("./alpha.ts");
      const blob = git(
        "rev-parse",
        `${wave0MergedCommitAtWave1Start}:src/alpha.ts`,
      );
      const downstream = observedEngineerPrompts.get("w0-index")!;
      expect(downstream).toContain(
        `HEAD blob=${blob}; HEAD blob integrated at`,
      );
      expect(downstream).not.toContain(alphaWt!);
      const wave1Engineer = observedEngineerPrompts.get("w1-consumer")!;
      for (const prompt of [wave1Prompt, wave1Engineer]) {
        expect(prompt).toContain(
          `Wave 0 recoverable at ${wave0MergedCommitAtWave1Start} blob=${blob}`,
        );
        expect(prompt).not.toContain(WAVE0_BUILDER_SECRET);
        expect(prompt).not.toContain(alphaWt!);
      }

      // 4. Independent Readonly Verifier ran on BOTH waves in clean context (no Builder transcript)
      //    and saw actual wave diffs + host check logs.
      const v0 = observedVerifierPrompts.get(0) ?? "";
      const v1 = observedVerifierPrompts.get(1) ?? "";
      expect(v0).not.toContain(WAVE0_BUILDER_SECRET);
      expect(v0).toContain("src/index.ts");
      expect(v0).toContain("unit-fast");
      expect(v0).toContain("integration-gate");
      expect(v0).toContain('"exitCode":0');
      expect(v1).not.toContain(WAVE0_BUILDER_SECRET);
      expect(v1).toContain("src/consumer.ts");
      expect(v1).not.toContain('export const ALPHA = "alpha"');

      // 5. Durable `epic.json` (cadence-epic/2) ledger + Git target branch + private checkpoint refs.
      const ledger = readEpicLedger(workflows.store, runId)!;
      expect(ledger).toBeDefined();
      expect(isEpicLedgerV2(ledger)).toBe(true);
      if (!isEpicLedgerV2(ledger)) throw new Error("expected cadence-epic/2");
      expect(ledger.schema).toBe(EPIC_SCHEMA_V2);
      expect(ledger.status).toBe("completed");
      expect(ledger.activePause).toBeNull();
      const agreement = loadRevisionAgreement(workflows.store, runId, ledger);
      expect(agreement.contract.allowAutoPush).toBe(false);
      expect(agreement.contract.milestones.map((m) => m.id)).toEqual([
        "m1",
        "m2",
      ]);
      expect(ledger.waves).toHaveLength(2);
      expect(ledger.waves.map((w) => w.status)).toEqual(["done", "done"]);

      const wave0Commit = ledger.waves[0].checkpointCommit!;
      const wave1Commit = ledger.waves[1].checkpointCommit!;
      expect(wave0Commit).toBe(wave0MergedCommitAtWave1Start);
      expect(ledger.waves[1].baseCommit).toBe(wave0Commit);
      expect(wave1Commit).not.toBe(wave0Commit);
      expect(ledger.waves[0].verdictSummary?.verdict).toBe("approved");
      expect(ledger.waves[1].verdictSummary?.verdict).toBe("approved");
      expect(
        readWaveDetail(workflows.store, runId, "m1")?.verifierVerdict?.verdict,
      ).toBe("approved");
      expect(
        readWaveDetail(workflows.store, runId, "m2")?.verifierVerdict?.verdict,
      ).toBe("approved");

      const ref0 = epicCheckpointRef(ledger.epicId, 0);
      const ref1 = epicCheckpointRef(ledger.epicId, 1);
      expect(ledger.waves[0].checkpointRef).toBe(ref0);
      expect(ledger.waves[1].checkpointRef).toBe(ref1);
      expect(git("rev-parse", ref0)).toBe(wave0Commit);
      expect(git("rev-parse", ref1)).toBe(wave1Commit);
      expect(git("rev-parse", "refs/heads/main")).toBe(wave1Commit);

      // All delivered files exist cleanly on main checkout.
      expect(readFileSync(join(root, "src/alpha.ts"), "utf8")).toContain(
        "ALPHA",
      );
      expect(readFileSync(join(root, "src/beta.ts"), "utf8")).toContain("BETA");
      expect(readFileSync(join(root, "src/index.ts"), "utf8")).toContain(
        "./beta.ts",
      );
      expect(readFileSync(join(root, "src/consumer.ts"), "utf8")).toContain(
        "COMBINED",
      );

      // Zero leftover worktrees (only main checkout remains).
      const activeWorktrees = parseWorktrees(
        git("worktree", "list", "--porcelain", "-z"),
      );
      expect(activeWorktrees).toHaveLength(1);
      expect(existsSync(alphaWt!)).toBe(false);
      expect(existsSync(betaWt!)).toBe(false);
      expect(
        existsSync(join(dirname(dirname(alphaWt!)), ".cadence-retain")),
      ).toBe(false);
      // Neither assignment paths nor disposable development pins are needed
      // to recover the exact blob advertised to Wave 1.
      expect(git("for-each-ref", "refs/cadence/runs")).toBe("");
      const pinned = git("show-ref", "--verify", "--hash", ref0);
      expect(git("rev-parse", `${pinned}:src/alpha.ts`)).toBe(blob);
      expect(git("cat-file", "blob", blob)).toBe(
        wave1PlannerObservedFiles.alpha.trim(),
      );
    } finally {
      lease.release();
    }

    // 6. Stopped-owner pure readonly `WorkflowReader` cold read + CLI summary formatter.
    const workflowRoot = join(coordination.directory, "workflows-v1");
    const coldReader = new WorkflowReader({
      root: workflowRoot,
      files: new PrivateFiles(workflowRoot),
      secrets: () => [],
      assertCurrent() {},
    });
    const coldView = coldReader.view(runId);
    if (coldView.kind !== "workflow" || coldView.response.type !== "run")
      throw new Error("expected cold readonly workflow run");
    const coldRun = coldView.response.run;
    expect(coldRun.status).toBe("completed");
    expect(coldRun.epic).toBeDefined();
    expect(coldRun.epic?.status).toBe("completed");
    expect(coldRun.epic?.milestones.map((m) => m.status)).toEqual([
      "done",
      "done",
    ]);
    expect(coldRun.epic?.waves.map((w) => w.status)).toEqual(["done", "done"]);
    expect(coldRun.epic?.waves.every((w) => Boolean(w.checkpointRef))).toBe(
      true,
    );
    expect(coldRun.epic?.activeBreaker).toBeNull();
    const summary = formatEpicCliSummary(coldRun);
    expect(summary).toContain("milestones 2/2");
    expect(summary).toContain("verifier: approved");
    expect(formatWaveDagLines(coldRun).join("\n")).toContain("Wave 1");
  }, 15_000);
});
