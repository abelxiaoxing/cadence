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
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import type {
  ModelSelection,
  ModelSelector,
} from "../src/service/contracts/domain.ts";
import {
  buildGoalContract,
  type EpicLedgerV1,
  epicCheckpointRef,
  isEpicLedgerV2,
} from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowRun } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { encoded } from "../src/service/private-files.ts";
import {
  healOrphanWaveWorktrees,
  healProjectAt,
  inspectOrphanWaveWorktrees,
} from "../src/service/self-heal.ts";
import { proposalDigest } from "../src/service/workflow-acceptance.ts";
import { repositoryIdentity } from "../src/service/workflow-git.ts";
import {
  createInitialEpicLedger,
  pinWaveCheckpoint,
  readEpicLedger,
  rollbackWave,
  saveEpicLedger,
} from "../src/service/workflows/epic-store.ts";
import { Workflows } from "../src/service/workflows.ts";
import { projectWorktreeRoot } from "../src/workspace.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=Recovery fixture",
  "-c",
  "user.email=recovery@example.invalid",
  "-c",
  "core.hooksPath=/dev/null",
];

function readV1Ledger(
  store: Parameters<typeof readEpicLedger>[0],
  runId: string,
): EpicLedgerV1 {
  const ledger = readEpicLedger(store, runId);
  if (!ledger || isEpicLedgerV2(ledger)) {
    throw new Error(`Expected cadence-epic/1 ledger for ${runId}`);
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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "epic-crash-rollback-"));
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
  git("config", "user.name", "Recovery fixture");
  git("config", "user.email", "recovery@example.invalid");
  mkdirSync(join(root, ".cadence"), { recursive: true });
  writeFileSync(
    join(root, ".cadence", "config.json"),
    JSON.stringify({
      checks: [{ name: "present", command: "test -f wave0.txt" }],
    }),
  );
  writeFileSync(join(root, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseCommit = git("rev-parse", "HEAD");

  writeFileSync(join(root, "wave0.txt"), "wave 0 committed\n");
  git("add", "wave0.txt");
  git("commit", "-qm", "wave 0 merged");
  const wave0Commit = git("rev-parse", "HEAD");

  const coordination = new ServiceCoordination(root, state);
  const worktreeBase = projectWorktreeRoot(
    coordination.stateHome,
    coordination.store.privateRoot,
  );
  mkdirSync(worktreeBase, { recursive: true, mode: 0o700 });
  return {
    dir,
    root,
    state,
    coordination,
    worktreeBase,
    baseCommit,
    wave0Commit,
    git,
  };
}

function createWorkflows(
  coordination: ServiceCoordination,
  root: string,
  port: number,
) {
  const lease = coordination.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: `http://127.0.0.1:${port}`,
    policyIdentity: "b".repeat(64),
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
    model: "fake-recover",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  const execution = { cwd: root, checkoutRoot: root, version, model };
  const currentIds = new Set<string>([model.sourceSelectionId]);
  let unavailable = "";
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
      retainSelection(choice: ModelSelector) {
        if (choice.model === unavailable) throw new Error("model unavailable");
        const sourceSelectionId = randomUUID();
        currentIds.add(sourceSelectionId);
        return { ...choice, sourceSelectionId };
      },
      workerSettings(_cwd: string, selected: ModelSelection) {
        if (!currentIds.has(selected.sourceSelectionId))
          throw new Error("stale owner");
        return fixtureRuntime();
      },
      assertCurrent(selected: ModelSelection) {
        if (!currentIds.has(selected.sourceSelectionId))
          throw new Error("stale role");
      },
    } as never,
    choice: {
      snapshot: () => ({ version, selected: model }),
    } as never,
    secrets: () => [],
  });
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
    lease,
    epoch,
    version,
    execution,
    owner,
    workflows,
    setUnavailable(value: string) {
      unavailable = value;
    },
  };
}

describe("Epic crash recovery, orphan wave worktree self-heal, and per-wave rollback (Scenario 8)", () => {
  it("Scenario 8: self-heal cleans orphan mid-wave worktrees without touching retained diagnostics, recovers from latest wave checkpoint, resumes, and rolls back cleanly", async () => {
    const repo = initGitRepo();
    const deadEpoch = randomUUID();
    const runId = randomUUID();
    const retainedRunId = randomUUID();

    // Seed a realistic mid-wave crash state using an initial owner lease, then simulate crash.
    const initial = createWorkflows(repo.coordination, repo.root, 31481);
    const contract = buildGoalContract({
      goal: "Crash-safe rolling epic",
      spec: [
        "## Milestones",
        "- [m1] Wave 0 base — wave0.txt committed",
        "- [m2] Wave 1 addition — wave1.txt committed",
      ].join("\n"),
      delivery: "local-merge",
      targetBranch: "refs/heads/main",
    });

    // Pin verified Wave 0 checkpoint ref.
    const wave0Ref = await pinWaveCheckpoint(
      repo.root,
      `epic-${runId}`,
      0,
      repo.wave0Commit,
    );
    expect(wave0Ref).toBe(epicCheckpointRef(`epic-${runId}`, 0));

    // Create real detached orphan wave worktrees (integration + child task) simulating a crash in Wave 1.
    const orphanIntegration = join(repo.worktreeBase, runId, "integration");
    const orphanChild = join(repo.worktreeBase, runId, "tasks", "w1-worker");
    mkdirSync(join(repo.worktreeBase, runId, "tasks"), { recursive: true });
    repo.git(
      "worktree",
      "add",
      "--detach",
      orphanIntegration,
      repo.wave0Commit,
    );
    repo.git("worktree", "add", "--detach", orphanChild, repo.wave0Commit);
    writeFileSync(
      join(orphanChild, "partial-crash.tmp"),
      "uncommitted mid-wave\n",
    );

    // Also create a user-retained diagnostic worktree for a settled failed non-epic run.
    const retainedWt = join(repo.worktreeBase, retainedRunId, "integration");
    mkdirSync(join(repo.worktreeBase, retainedRunId), { recursive: true });
    repo.git("worktree", "add", "--detach", retainedWt, repo.wave0Commit);
    writeFileSync(join(retainedWt, "diagnostic.txt"), "keep me\n");

    // Persist interrupted Epic run (Wave 0 done, Wave 1 executing) + proposal + accepted.json.
    const ledger = createInitialEpicLedger({
      runId,
      contract,
      targetBranch: "refs/heads/main",
      baseCommit: repo.baseCommit,
    });
    ledger.waves[0].status = "done";
    ledger.waves[0].checkpointCommit = repo.wave0Commit;
    ledger.waves[0].checkpointRef = wave0Ref;
    ledger.waves[0].settledAt = Date.now() - 1000;
    ledger.waves[1].status = "executing";
    ledger.waves[1].baseCommit = repo.wave0Commit;
    ledger.waves[1].tasks = [
      {
        id: "w1-worker",
        title: "Wave 1 task",
        stage: 1,
        after: [],
        writeScope: { allow: ["wave1.txt"] },
        state: "running",
        retries: 0,
        scopeViolations: 0,
        evidence: [],
        worktreePath: orphanChild,
      },
    ];
    ledger.currentWave = 1;
    saveEpicLedger(initial.workflows.store, ledger);

    const proposal = {
      id: runId,
      epoch: initial.epoch,
      digest: "c".repeat(64),
      observation: "d".repeat(64),
      model: initial.version,
      cwd: repo.root,
      checkoutRoot: repo.root,
      plan: {
        agreementVersion: 1 as const,
        goal: contract.goal,
        spec: contract.spec,
        contract,
        design: "Wave design",
        decisions: "",
        acceptance: "Wave acceptance",
        assumptions: "",
        investigations: [],
        areas: [],
        documents: [],
        policy: { installs: false },
        build: [],
        links: [],
        checks: [{ name: "present", command: "test -f wave0.txt" }],
        setup: [],
        baselineChecks: [],
        delivery: "local-merge" as const,
      },
    };
    proposal.digest = proposalDigest(proposal.plan, undefined, undefined);
    initial.workflows.store.write(
      join(initial.workflows.store.root, "proposals", `${runId}.json`),
      proposal,
    );
    const { agreementVersion: _agreementVersion, ...requestPlan } =
      proposal.plan;
    initial.workflows.store.write(
      initial.workflows.store.path(runId, "accepted.json"),
      {
        epoch: initial.epoch,
        request: {
          action: "deliver",
          plan: requestPlan,
          model: initial.version,
        },
        proposalId: runId,
        digest: proposal.digest,
        execution: initial.execution,
        acceptedAt: Date.now() - 2000,
      },
    );
    const crashedRun: WorkflowRun = {
      id: runId,
      epoch: initial.epoch,
      goal: contract.goal,
      execution: initial.execution,
      roleModels: {
        implementation: {
          requested: {
            provider: "fixture",
            model: "pinned-engineer",
            api: "openai-completions",
            thinking: "high",
          },
          selected: {
            ...initial.execution.model,
            model: "pinned-engineer",
            thinking: "high",
            sourceSelectionId: randomUUID(),
          },
        },
      },
      status: "running",
      phase: "implementing",
      steps: [],
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
      delivery: {
        binding: {
          target: {
            checkoutRoot: repo.root,
            ...repositoryIdentity(repo.root),
            branch: "refs/heads/main",
            head: repo.baseCommit,
          },
        },
        taskBranch: `refs/heads/cadence/crash-${runId}`,
        worktreeRoot: orphanIntegration,
        artifacts: [
          {
            id: "w1-worker",
            path: orphanChild,
            base: repo.wave0Commit,
            head: repo.wave0Commit,
            applied: null,
            state: "ready",
          },
        ],
        preparation: "ready",
        workspace: {
          head: repo.wave0Commit,
          candidateBase: repo.wave0Commit,
          state: "ready",
          mode: "detached",
        },
        candidate: null,
        acceptance: null,
        integration: {
          status: "pending",
          before: repo.baseCommit,
          after: null,
          reason: "",
        },
        cleanup: { status: "pending", reason: "" },
      },
    };
    initial.workflows.store.write(
      initial.workflows.store.path(runId, "state.json"),
      crashedRun,
    );

    // Record user-retained diagnostic run state.json.
    const retainedRun: WorkflowRun = {
      id: retainedRunId,
      epoch: initial.epoch,
      goal: "User retained diagnosis",
      status: "failed",
      phase: "finished",
      steps: [],
      notice: "Retained for user inspection",
      mergedCommit: null,
      humanReviewed: false,
      delivery: {
        binding: crashedRun.delivery!.binding,
        taskBranch: `refs/heads/cadence/retained-${retainedRunId}`,
        worktreeRoot: retainedWt,
        preparation: "ready",
        workspace: {
          head: repo.wave0Commit,
          candidateBase: repo.wave0Commit,
          state: "retained",
          mode: "detached",
        },
        candidate: null,
        acceptance: null,
        integration: {
          status: "blocked",
          before: repo.wave0Commit,
          after: null,
          reason: "kept",
        },
        cleanup: {
          status: "retained",
          reason: "Retained for diagnosis",
        },
      },
    };
    initial.workflows.store.write(
      initial.workflows.store.path(retainedRunId, "state.json"),
      retainedRun,
    );

    // Release live lease and write a provably dead owner lock (simulating crash).
    initial.lease.release();
    const serviceDir = join(repo.coordination.store.privateRoot, "service-v1");
    repo.coordination.files.create(
      join(serviceDir, "owner.lock"),
      encoded({
        schema: "cadence-service-owner-lock/1",
        epoch: deadEpoch,
        token: randomUUID(),
        pid: 999_999_991,
        host: hostname(),
        boot: "dead-boot-id",
        started: "1",
      }),
    );

    // 1. Readonly inspection finds ONLY orphan wave worktrees, protects retained diagnostic worktree,
    //    verifies Wave 0 checkpoint integrity, and mutates NOTHING on disk!
    const inspected = await inspectOrphanWaveWorktrees(
      repo.coordination,
      repo.root,
    );
    expect(inspected.outcome.kind).toBe("inspect");
    expect(inspected.outcome.status).toBe("reclaimable");
    expect(inspected.orphans.map((o) => o.path).sort()).toEqual(
      [orphanIntegration, orphanChild].sort(),
    );
    expect(inspected.retained).toEqual([retainedWt]);
    expect(inspected.checkpoints).toHaveLength(1);
    expect(inspected.checkpoints[0].valid).toBe(true);
    expect(existsSync(orphanIntegration)).toBe(true);
    expect(existsSync(orphanChild)).toBe(true);

    // 2. Startup dead-owner self-heal cleans dead owner locks AND orphan wave worktrees,
    //    while keeping user-retained diagnostic worktree and Wave 0 checkpoint intact!
    const healed = await healProjectAt(repo.coordination, repo.root);
    expect(healed.kind).toBe("heal");
    expect(healed.status).toBe("healed");
    expect(existsSync(orphanIntegration)).toBe(false);
    expect(existsSync(orphanChild)).toBe(false);
    expect(existsSync(retainedWt)).toBe(true);
    expect(readFileSync(join(retainedWt, "diagnostic.txt"), "utf8")).toBe(
      "keep me\n",
    );
    expect(repo.git("rev-parse", wave0Ref)).toBe(repo.wave0Commit);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(
      orphanIntegration,
    );
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(
      orphanChild,
    );

    // 3. New owner boots -> WorkflowStore.recover() preserves Wave 0 checkpoint and marks run paused/resumable.
    const restarted = createWorkflows(repo.coordination, repo.root, 31481);
    try {
      const recoveredView = restarted.workflows.view(runId);
      if (
        recoveredView.kind !== "workflow" ||
        recoveredView.response.type !== "run"
      )
        throw new Error("expected recovered run");
      const recoveredRun = recoveredView.response.run;
      expect(recoveredRun.status).toBe("paused");
      expect(recoveredRun.phase).toBe("finished");
      expect(recoveredRun.mergedCommit).toBe(repo.wave0Commit);

      const recoveredLedger = readV1Ledger(restarted.workflows.store, runId);
      expect(recoveredLedger.status).toBe("blocked");
      expect(recoveredLedger.currentWave).toBe(1);
      expect(recoveredLedger.waves[0].status).toBe("done");
      expect(recoveredLedger.waves[0].checkpointCommit).toBe(repo.wave0Commit);
      expect(recoveredLedger.waves[1].status).toBe("blocked");
      expect(recoveredLedger.activeBreaker).not.toBeNull();
      expect(recoveredLedger.activeBreaker?.completedWaves).toEqual([0]);

      // Resume Wave 1 on the restarted owner (new epoch!) and verify Wave 0 never re-runs.
      const executedWaves: number[] = [];
      restarted.workflows.runner.worker = async (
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
        const step = restarted.workflows.runner.step(
          live,
          name,
          kind,
          randomUUID(),
        );
        if (ro && kind === "review") {
          const verdict = JSON.stringify({
            verdict: "approved",
            summary: `Wave ${waveIndex} verified cleanly`,
            findings: [],
          });
          const result = { ...OK_RESULT, text: verdict };
          restarted.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        if (ro && kind === "planning") {
          const reply = JSON.stringify({
            action: "plan",
            tasks: [
              {
                id: `w${waveIndex}-finish`,
                title: `Finish wave ${waveIndex}`,
                instructions: "Write wave1.txt",
                writes: ["wave1.txt"],
                after: [],
              },
            ],
          });
          await submit?.(reply, []);
          const result = { ...OK_RESULT, text: reply };
          restarted.workflows.runner.finishStep(live, step, result);
          return { result, step, report: null };
        }
        executedWaves.push(waveIndex);
        writeFileSync(join(cwd, "wave1.txt"), "wave 1 resumed\n");
        const report = { status: "completed" as const, summary: "wave 1 done" };
        await submit?.(JSON.stringify(report), []);
        restarted.workflows.runner.finishStep(
          live,
          step,
          OK_RESULT,
          undefined,
          report,
        );
        return { result: OK_RESULT, step, report };
      };

      restarted.execution.model.model = "different-current-default";
      const resume = {
        action: "resume" as const,
        runId,
        breakerId: recoveredLedger.activeBreaker!.id,
        decision: "resume" as const,
      };
      restarted.setUnavailable("pinned-engineer");
      expect(() =>
        restarted.workflows.command(randomUUID(), restarted.epoch, resume),
      ).toThrow("model unavailable");
      expect(
        readV1Ledger(restarted.workflows.store, runId).activeBreaker?.id,
      ).toBe(resume.breakerId);
      restarted.setUnavailable("");
      restarted.workflows.command(randomUUID(), restarted.epoch, resume);
      const resumed = restarted.workflows.store.active.get(runId)!;
      expect(resumed.execution.model?.model).toBe(
        initial.execution.model.model,
      );
      expect(resumed.execution.model?.sourceSelectionId).not.toBe(
        initial.execution.model.sourceSelectionId,
      );
      expect(resumed.run.roleModels?.implementation?.selected).toMatchObject({
        model: "pinned-engineer",
        thinking: "high",
      });
      await restarted.workflows.join(runId);

      expect(executedWaves).toEqual([1]);
      const completedLedger = readV1Ledger(restarted.workflows.store, runId);
      expect(completedLedger.status).toBe("completed");
      const wave1Commit = completedLedger.waves[1].checkpointCommit!;
      const wave1Ref = completedLedger.waves[1].checkpointRef!;
      expect(repo.git("rev-parse", "refs/heads/main")).toBe(wave1Commit);
      expect(repo.git("rev-parse", wave1Ref)).toBe(wave1Commit);
      expect(existsSync(join(repo.root, "wave1.txt"))).toBe(true);

      // 4. Per-wave rollback via `action: "rollback-wave"` restores target branch cleanly back to Wave 0!
      restarted.workflows.command(randomUUID(), restarted.epoch, {
        action: "rollback-wave",
        runId,
        waveIndex: 0,
      });
      await restarted.workflows.join(runId);

      expect(repo.git("rev-parse", "refs/heads/main")).toBe(repo.wave0Commit);
      expect(existsSync(join(repo.root, "wave0.txt"))).toBe(true);
      expect(existsSync(join(repo.root, "wave1.txt"))).toBe(false);
      // Wave 0 ref preserved; rolled-back Wave 1 ref removed by exact OID.
      expect(repo.git("rev-parse", wave0Ref)).toBe(repo.wave0Commit);
      expect(() => repo.git("rev-parse", "--verify", wave1Ref)).toThrow();

      const rolledLedger = readV1Ledger(restarted.workflows.store, runId);
      expect(rolledLedger.currentWave).toBe(1);
      expect(rolledLedger.waves[0].status).toBe("done");
      expect(rolledLedger.waves[0].checkpointCommit).toBe(repo.wave0Commit);
      expect(rolledLedger.waves[1].status).toBe("pending");
      expect(rolledLedger.waves[1].checkpointCommit).toBeNull();
      expect(rolledLedger.waves[1].checkpointRef).toBeNull();
      expect(rolledLedger.waves[1].tasks).toEqual([]);
      expect(rolledLedger.activeBreaker).not.toBeNull();
      expect(rolledLedger.activeBreaker?.waveIndex).toBe(1);
      expect(rolledLedger.activeBreaker?.completedWaves).toEqual([0]);

      // 5. Resuming directly after rollback-wave executes Wave 1 cleanly without re-running Wave 0!
      restarted.workflows.command(randomUUID(), restarted.epoch, {
        action: "resume",
        runId,
        breakerId: rolledLedger.activeBreaker!.id,
        decision: "resume",
      });
      await restarted.workflows.join(runId);

      expect(executedWaves).toEqual([1, 1]); // Wave 1 ran twice (post-crash + post-rollback); Wave 0 NEVER ran
      const reCompleted = readV1Ledger(restarted.workflows.store, runId);
      expect(reCompleted.status).toBe("completed");
      expect(reCompleted.activeBreaker).toBeNull();
      expect(reCompleted.waves[1].status).toBe("done");
      expect(existsSync(join(repo.root, "wave1.txt"))).toBe(true);
      expect(repo.git("rev-parse", "refs/heads/main")).toBe(
        reCompleted.waves[1].checkpointCommit,
      );
    } finally {
      restarted.lease.release();
    }
  }, 15_000);

  it("preserves user-retained continuation worktrees for failed 1-wave deliveries that carry epic.json with blocked wave", async () => {
    const repo = initGitRepo();
    const failedRunId = randomUUID();
    const initial = createWorkflows(repo.coordination, repo.root, 31484);

    const retainedWt = join(repo.worktreeBase, failedRunId, "integration");
    mkdirSync(join(repo.worktreeBase, failedRunId), { recursive: true });
    repo.git("worktree", "add", "--detach", retainedWt, repo.wave0Commit);
    writeFileSync(
      join(retainedWt, "partial-work.ts"),
      "export const wip = 1;\n",
    );

    const contract = buildGoalContract({
      goal: "Single-wave task that failed and retained continuation worktree",
      spec: "Update one file.",
      delivery: "local-merge",
      targetBranch: "refs/heads/main",
    });
    const failedLedger = createInitialEpicLedger({
      runId: failedRunId,
      contract,
      targetBranch: "refs/heads/main",
      baseCommit: repo.wave0Commit,
    });
    failedLedger.status = "failed";
    failedLedger.waves[0].status = "blocked";
    saveEpicLedger(initial.workflows.store, failedLedger);

    const failedRun: WorkflowRun = {
      id: failedRunId,
      epoch: initial.epoch,
      goal: contract.goal,
      status: "failed",
      phase: "finished",
      steps: [],
      notice: "Failed; worktree retained for continuation",
      mergedCommit: null,
      humanReviewed: false,
      delivery: {
        binding: {
          target: {
            checkoutRoot: repo.root,
            repository: join(repo.root, ".git"),
            repositoryIdentity: "f".repeat(64),
            branch: "refs/heads/main",
            head: repo.wave0Commit,
          },
        },
        taskBranch: `refs/heads/cadence/failed-1w-${failedRunId}`,
        worktreeRoot: retainedWt,
        preparation: "ready",
        workspace: {
          head: repo.wave0Commit,
          candidateBase: repo.wave0Commit,
          state: "retained",
          mode: "detached",
        },
        candidate: null,
        acceptance: null,
        integration: {
          status: "pending",
          before: repo.wave0Commit,
          after: null,
          reason: "",
        },
        cleanup: {
          status: "retained",
          reason: "Worktree retained; no automatic replay or cleanup.",
        },
      },
    };
    initial.workflows.store.write(
      initial.workflows.store.path(failedRunId, "state.json"),
      failedRun,
    );
    initial.lease.release();

    const inspected = await inspectOrphanWaveWorktrees(
      repo.coordination,
      repo.root,
    );
    expect(inspected.outcome.status).toBe("clean");
    expect(inspected.orphans).toEqual([]);
    expect(inspected.retained).toEqual([retainedWt]);

    const healed = await healProjectAt(repo.coordination, repo.root);
    expect(healed.status).toBe("clean");
    expect(existsSync(retainedWt)).toBe(true);
    expect(readFileSync(join(retainedWt, "partial-work.ts"), "utf8")).toBe(
      "export const wip = 1;\n",
    );
  });

  it("refuses a legacy merged wave whose second parent would disappear on rollback", async () => {
    const repo = initGitRepo();
    const owner = createWorkflows(repo.coordination, repo.root, 31484);
    try {
      repo.git("switch", "-c", "sibling");
      writeFileSync(join(repo.root, "sibling.txt"), "sibling work\n");
      repo.git("add", "sibling.txt");
      repo.git("commit", "-qm", "sibling delivery");
      repo.git("switch", "main");
      repo.git("merge", "--no-ff", "-qm", "merged wave", "sibling");
      const merge = repo.git("rev-parse", "HEAD");
      const runId = randomUUID();
      const targetBranch = "refs/heads/main";
      const ledger = createInitialEpicLedger({
        runId,
        contract: buildGoalContract({
          goal: "Keep sibling work",
          spec: "## Milestones\n- [m1] W0 — ok\n- [m2] W1 — ok",
          delivery: "local-merge",
          targetBranch,
        }),
        targetBranch,
        baseCommit: repo.baseCommit,
      });
      for (const wave of ledger.waves) {
        const commit = wave.index === 0 ? repo.wave0Commit : merge;
        wave.status = wave.index === 0 ? "done" : "merged";
        wave.checkpointCommit = commit;
        wave.checkpointRef = await pinWaveCheckpoint(
          repo.root,
          ledger.epicId,
          wave.index,
          commit,
        );
      }
      saveEpicLedger(owner.workflows.store, ledger);
      await expect(
        rollbackWave(owner.workflows.store, runId, 0),
      ).rejects.toThrow("conflict");
      expect(repo.git("rev-parse", targetBranch)).toBe(merge);
      expect(repo.git("rev-parse", ledger.waves[1].checkpointRef!)).toBe(merge);
      expect(readFileSync(join(repo.root, "sibling.txt"), "utf8")).toBe(
        "sibling work\n",
      );
    } finally {
      owner.lease.release();
    }
  });

  it("refuses orphan cleanup on live owners or tampered checkpoint refs, and refuses rollback on dirty checkout or tampered checkpoint", async () => {
    const repo = initGitRepo();
    const runId = randomUUID();
    const liveOwner = createWorkflows(repo.coordination, repo.root, 31483);

    try {
      const contract = buildGoalContract({
        goal: "Safety guards",
        spec: "## Milestones\n- [m1] W0 — ok\n- [m2] W1 — ok",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
      });
      const wave0Ref = await pinWaveCheckpoint(
        repo.root,
        `epic-${runId}`,
        0,
        repo.wave0Commit,
      );
      const ledger = createInitialEpicLedger({
        runId,
        contract,
        targetBranch: "refs/heads/main",
        baseCommit: repo.baseCommit,
      });
      ledger.waves[0].status = "done";
      ledger.waves[0].checkpointCommit = repo.wave0Commit;
      ledger.waves[0].checkpointRef = wave0Ref;
      ledger.waves[1].status = "executing";
      saveEpicLedger(liveOwner.workflows.store, ledger);

      const orphanDir = join(repo.worktreeBase, runId, "integration");
      mkdirSync(join(repo.worktreeBase, runId), { recursive: true });
      repo.git("worktree", "add", "--detach", orphanDir, repo.wave0Commit);

      // While owner is live, inspect & heal MUST return status: "live" and touch nothing!
      const liveInspect = await inspectOrphanWaveWorktrees(
        repo.coordination,
        repo.root,
      );
      expect(liveInspect.outcome.status).toBe("live");
      const liveHeal = await healOrphanWaveWorktrees(
        repo.coordination,
        repo.root,
      );
      expect(liveHeal.outcome.status).toBe("live");
      expect(existsSync(orphanDir)).toBe(true);

      // Dirty target checkout refuses rollback without overwriting user's files.
      writeFileSync(join(repo.root, "uncommitted.txt"), "user draft\n");
      await expect(
        rollbackWave(liveOwner.workflows.store, runId, 0),
      ).rejects.toThrow(/conflict|uncommitted/i);
      expect(readFileSync(join(repo.root, "uncommitted.txt"), "utf8")).toBe(
        "user draft\n",
      );
      rmSync(join(repo.root, "uncommitted.txt"));

      // Tampering checkpoint ref to point to another commit blocks rollback AND blocks self-heal!
      repo.git("update-ref", wave0Ref, repo.baseCommit);
      await expect(
        rollbackWave(liveOwner.workflows.store, runId, 0),
      ).rejects.toThrow(/stale|does not match/i);

      liveOwner.lease.release();
      const tamperedInspect = await inspectOrphanWaveWorktrees(
        repo.coordination,
        repo.root,
      );
      expect(tamperedInspect.outcome.status).toBe("blocked");
      if (tamperedInspect.outcome.status === "blocked") {
        expect(tamperedInspect.outcome.reason).toBe("state-conflict");
      }
      const tamperedHeal = await healOrphanWaveWorktrees(
        repo.coordination,
        repo.root,
      );
      expect(tamperedHeal.outcome.status).toBe("blocked");
      expect(existsSync(orphanDir)).toBe(true);
    } finally {
      try {
        liveOwner.lease.release();
      } catch {
        /* already released */
      }
    }
  });
});
