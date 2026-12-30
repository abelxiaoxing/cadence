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
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  epicCheckpointRef,
  isEpicLedgerV2,
} from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { MergeQueue } from "../src/service/merge-queue.ts";
import { WorkflowRefusal } from "../src/service/workflow-git.ts";
import { readEpicLedger } from "../src/service/workflows/epic-store.ts";
import {
  dispatchSignal,
  WorkflowFailure,
} from "../src/service/workflows/types.ts";
import { Workflows } from "../src/service/workflows.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=Epic Phase4",
  "-c",
  "user.email=phase4@example.invalid",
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

function twoWavePlan(maxParallel = 2, declarations = ""): WorkflowPlan {
  return preparePlanArguments({
    goal: "Two-wave Epic for Phase 4 pause-now fault injection",
    spec: [
      "Global spec for pause-now testing.",
      "",
      "## Milestones",
      `- m1: Create first wave outputs | Acceptance: wave 1 files exist${declarations}`,
      "- m2: Create second wave output | Acceptance: src/m2.txt exists",
      "",
      "## Acceptance",
      "- Repository gate passes.",
    ].join("\n"),
    checks: "",
    delivery: "local-merge",
    installs: false,
    limits: { maxParallel },
  }) as unknown as WorkflowPlan;
}

interface FaultHooks {
  /** Return route tasks for a given wave. Defaults to single task `task-<mid>`. */
  routeForWave?: (
    waveIndex: number,
    mid: string,
  ) => Array<{
    id: string;
    title: string;
    writes: string[];
    instructions: string;
    stage: 1;
    writeScope: { allow: string[] };
  }>;
  /** Custom engineer behavior per task (can pause, quarantine, or sleep on abort). */
  onEngineer?: (ctx: {
    waveIndex: number;
    taskName: string;
    cwd: string;
    live: import("../src/service/workflows/types.ts").Live;
    workflows: Workflows;
    owner: { state: "idle" | "stopping" | "quarantined"; quarantine(): void };
    epoch: string;
  }) => Promise<"handled" | undefined>;
  /** Hook inside independent verifier review step. */
  onVerifier?: (ctx: {
    waveIndex: number;
    live: import("../src/service/workflows/types.ts").Live;
    workflows: Workflows;
    epoch: string;
  }) => Promise<void>;
  /** Hook wrapping `lander.move` (before / after target branch moves). */
  onMove?: (ctx: {
    waveIndex: number;
    phase: "before" | "after";
    live: import("../src/service/workflows/types.ts").Live;
    workflows: Workflows;
    epoch: string;
  }) => Promise<void>;
  /** Hook right before `lander.land` (after candidate is verified/sealed). */
  onBeforeLand?: (ctx: {
    waveIndex: number;
    live: import("../src/service/workflows/types.ts").Live;
    workflows: Workflows;
    epoch: string;
  }) => Promise<void>;
}

function createFaultHarness(hooks: FaultHooks = {}) {
  const dir = mkdtempSync(join(tmpdir(), "epic-phase4-"));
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
  git("config", "user.name", "Epic Phase4");
  git("config", "user.email", "phase4@example.invalid");
  writeRepoFile(root, "README.md", "# Phase 4 fixture\n");
  writeRepoFile(
    root,
    ".cadence/config.json",
    JSON.stringify(
      {
        concurrency: { maxWorkers: 2 },
        checks: [
          {
            name: "repo-gate",
            command: "test -f README.md",
            tier: "fast",
            scope: "worktree",
          },
        ],
      },
      null,
      2,
    ),
  );
  git("add", "-A");
  git("commit", "-q", "-m", "initial");

  const coordination = new ServiceCoordination(root, state);
  mkdirSync(coordination.directory, { recursive: true, mode: 0o700 });
  const epoch = randomUUID();
  const model = {
    sourceSelectionId: randomUUID(),
    provider: "openai",
    model: "gpt-5",
    api: "openai-responses" as const,
    thinking: "medium" as const,
  };
  const convId = randomUUID();
  const version: ChoiceVersion = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
    conversation: { id: convId, cwd: root },
  };

  const owner = {
    state: "idle" as "idle" | "stopping" | "quarantined",
    lease: { registration: { epoch }, assert() {} },
    assertQuiescent() {},
    quarantine() {
      owner.state = "quarantined";
    },
    trackConversation() {},
    trackConversationProcess() {},
    trackCheck() {},
  };

  const gate = new CheckoutGate(owner as never);
  const workflows = new Workflows({
    cwd: root,
    coordination,
    owner: owner as never,
    gate,
    contexts: {
      capture: (v: ChoiceVersion) => ({
        cwd: root,
        checkoutRoot: root,
        model,
        version: v,
      }),
    } as never,
    models: {
      workerSettings: () => fixtureRuntime(),
      retainSelection: () => model,
      assertCurrent() {},
    } as never,
    choice: {
      snapshot: () => ({ version, selected: model }),
    } as never,
    secrets: () => [],
  });

  const dispatchedTasks: string[] = [];

  workflows.runner.run = async (
    targetLive,
    cwd,
    operation,
    runOptions = {},
  ) => {
    const unint = Boolean(
      runOptions.uninterruptible || runOptions.protectedSettlement,
    );
    if (!unint && dispatchSignal(targetLive).aborted) {
      return {
        ...OK_RESULT,
        outcome: "canceled",
        exitCode: null,
        text: "aborted",
        output: "aborted",
      };
    }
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

  workflows.runner.worker = async (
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
    const step = workflows.runner.step(live, name, kind, randomUUID());
    const mid = live.epic
      ? isEpicLedgerV2(live.epic)
        ? (live.epic.waves[waveIndex]?.milestoneId ?? `m${waveIndex + 1}`)
        : (live.epic.waves[waveIndex]?.milestoneIds[0] ?? `m${waveIndex + 1}`)
      : "m1";

    if (ro && kind === "planning") {
      const tasks = hooks.routeForWave?.(waveIndex, mid) ?? [
        {
          id: `task-${mid}`,
          title: `Implement ${mid}`,
          writes: [`src/${mid}.txt`],
          instructions: `Create src/${mid}.txt`,
          stage: 1 as const,
          writeScope: { allow: [`src/${mid}.txt`] },
        },
      ];
      const reply = JSON.stringify({ action: "plan" as const, tasks });
      const feedback = await submit?.(reply, []);
      expect(feedback).toBeNull();
      const result = { ...OK_RESULT, text: reply };
      workflows.runner.finishStep(live, step, result);
      return { result, step, report: null };
    }

    if (ro && kind === "review") {
      if (hooks.onVerifier) {
        await hooks.onVerifier({ waveIndex, live, workflows, epoch });
      }
      if (dispatchSignal(live).aborted) {
        const canceled = {
          ...OK_RESULT,
          outcome: "canceled" as const,
          exitCode: null,
          text: "canceled",
        };
        workflows.runner.finishStep(live, step, canceled);
        throw new WorkflowFailure("canceled", "Verifier interrupted", step.id);
      }
      const verdict = {
        verdict: "approved",
        summary: `Verified ${mid}`,
        findings: [],
        checkedCommands: ["repo-gate"],
      };
      const reply = JSON.stringify(verdict);
      const result = { ...OK_RESULT, text: reply };
      workflows.runner.finishStep(live, step, result);
      return { result, step, report: null, submission: reply };
    }

    dispatchedTasks.push(name);
    if (hooks.onEngineer) {
      const handled = await hooks.onEngineer({
        waveIndex,
        taskName: name,
        cwd,
        live,
        workflows,
        owner,
        epoch,
      });
      if (handled === "handled") {
        const canceled = {
          ...OK_RESULT,
          outcome: "canceled" as const,
          exitCode: null,
          text: "interrupted",
        };
        workflows.runner.finishStep(live, step, canceled);
        throw new WorkflowFailure(
          "canceled",
          `Worker ${name} stopped`,
          step.id,
        );
      }
    }

    // Default engineer work: write target file for this task
    const targetFile = name.startsWith("t-")
      ? `src/${name}.txt`
      : `src/${mid}.txt`;
    writeRepoFile(cwd, targetFile, `content:${targetFile}\n`);
    const report = {
      status: "completed" as const,
      summary: `Wrote ${targetFile}`,
    };
    const feedback = await submit?.(JSON.stringify(report), []);
    expect(feedback).toBeNull();
    workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
    return { result: OK_RESULT, step, report };
  };

  if (hooks.onMove) {
    const origMove = workflows.lander.move.bind(workflows.lander);
    workflows.lander.move = async (
      live,
      candidate,
      before,
      landing,
      changed,
      options,
    ) => {
      const waveIndex = live.epic?.currentWave ?? 0;
      await hooks.onMove?.({
        waveIndex,
        phase: "before",
        live,
        workflows,
        epoch,
      });
      const res = await origMove(
        live,
        candidate,
        before,
        landing,
        changed,
        options,
      );
      await hooks.onMove?.({
        waveIndex,
        phase: "after",
        live,
        workflows,
        epoch,
      });
      return res;
    };
  }

  if (hooks.onBeforeLand) {
    const origLand = workflows.lander.land.bind(workflows.lander);
    workflows.lander.land = async (live, integration, proposal) => {
      const waveIndex = live.epic?.currentWave ?? 0;
      await hooks.onBeforeLand?.({ waveIndex, live, workflows, epoch });
      return origLand(live, integration, proposal);
    };
  }

  const worktreeCount = () =>
    git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree ")).length;

  const deliver = (plan: WorkflowPlan) => {
    const reply = workflows.command(randomUUID(), epoch, {
      action: "deliver",
      plan,
      model: version,
    });
    if (reply.kind !== "workflow" || reply.response.type !== "run") {
      throw new Error(`Expected workflow run reply: ${JSON.stringify(reply)}`);
    }
    return reply.response.run.id;
  };

  return {
    root,
    epoch,
    owner,
    workflows,
    git,
    deliver,
    dispatchedTasks,
    worktreeCount,
  };
}

describe("cadence-epic/2 Phase 4: pause-now, 3-tier signals & protected settlement", () => {
  const detachedPair = () =>
    ["t-a", "t-b"].map((id) => ({
      id,
      title: id,
      writes: [`src/${id}.txt`],
      instructions: `Write src/${id}.txt`,
      stage: 1 as const,
      writeScope: { allow: [`src/${id}.txt`] },
    }));

  it("keeps sole ignored integration and untracked child assets on pause-now", async () => {
    let child = "";
    let integration = "";
    const h = createFaultHarness({
      routeForWave: detachedPair,
      async onEngineer({ cwd, live, workflows, epoch }) {
        child = cwd;
        integration = live.delivery!.view.worktreeRoot;
        writeRepoFile(child, "src/t-a.txt", "only child copy");
        writeRepoFile(integration, "render.png", "only integration copy");
        workflows.command(randomUUID(), epoch, {
          action: "pause",
          runId: live.run.id,
          mode: "now",
        });
        return "handled";
      },
    });
    writeRepoFile(h.root, ".git/info/exclude", "render.png\n");
    const runId = h.deliver(
      twoWavePlan(
        1,
        " [preserve-asset:render.png] [preserve-asset:src/t-a.txt]",
      ),
    );
    await h.workflows.join(runId);
    const view = h.workflows.view(runId);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw new Error("expected run");
    const run = view.response.run;
    expect(run.status, run.notice).toBe("paused");
    expect(run.delivery?.cleanup.reason).toContain("render.png");
    expect(run.delivery?.cleanup.reason).toContain("ignored");
    expect(run.delivery?.artifacts?.[0]).toMatchObject({
      state: "retained",
      path: child,
    });
    expect(run.notice).toContain(child);
    expect(child).not.toBe(integration);
    expect(readFileSync(join(child, "src/t-a.txt"), "utf8")).toBe(
      "only child copy",
    );
    expect(readFileSync(join(integration, "render.png"), "utf8")).toBe(
      "only integration copy",
    );
    expect(
      readFileSync(join(dirname(integration), ".cadence-retain"), "utf8"),
    ).toBe(runId);
    expect(h.git("ls-files", "--", "render.png", "src/t-a.txt")).toBe("");
  });

  it("retains an ignored integration asset before an assignment pick can replace it", async () => {
    let integration = "";
    const path = "src/t-a.txt";
    const h = createFaultHarness({
      routeForWave: detachedPair,
      async onEngineer({ taskName, live }) {
        if (taskName === "t-a") {
          integration = live.delivery!.view.worktreeRoot;
          // Only the integration worktree ignores this output. An ordinary
          // assignment commit can therefore replace it via cherry-pick.
          writeRepoFile(integration, ".gitignore", `${path}\n`);
          writeRepoFile(integration, path, "only ignored copy");
        }
        return undefined;
      },
    });
    writeRepoFile(h.root, ".git/info/exclude", ".gitignore\n");
    const runId = h.deliver(twoWavePlan(1, ` [preserve-asset:${path}]`));
    await h.workflows.join(runId);
    const view = h.workflows.view(runId);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw new Error("expected run");
    const run = view.response.run;
    expect(run.status, run.notice).toBe("paused");
    expect(run.delivery?.cleanup.reason, run.notice).toContain("ignored");
    expect(run.notice).toContain(integration);
    expect(h.dispatchedTasks).toEqual(["t-a"]);
    const child = run.delivery?.artifacts?.[0];
    expect(child).toMatchObject({ state: "retained", applied: null });
    expect(h.git("-C", child!.path, "show", `HEAD:${path}`)).toBe(
      `content:${path}`,
    );
    expect(readFileSync(join(integration, path), "utf8")).toBe(
      "only ignored copy",
    );
    expect(h.git("ls-files", "--", path)).toBe("");
  });

  it("stops a forced retry alignment rather than overwriting a changed declared output", async () => {
    let cwd = "";
    const h = createFaultHarness({
      async onEngineer(ctx) {
        cwd = ctx.cwd;
        writeRepoFile(cwd, "src/m1.txt", "sole changed bytes");
        throw new Error("interrupted before report");
      },
    });
    writeRepoFile(h.root, "src/m1.txt", "original");
    h.git("add", "--", "src/m1.txt");
    h.git("commit", "-qm", "prior version");
    const runId = h.deliver(twoWavePlan(1, " [preserve-asset:src/m1.txt]"));
    await h.workflows.join(runId);
    const view = h.workflows.view(runId);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw new Error("expected run");
    const run = view.response.run;
    expect(run.status, run.notice).toBe("paused");
    expect(run.delivery?.cleanup.reason).toContain("changed vs HEAD");
    expect(run.notice).toContain(cwd);
    expect(readFileSync(join(cwd, "src/m1.txt"), "utf8")).toBe(
      "sole changed bytes",
    );
    expect(readFileSync(join(h.root, "src/m1.txt"), "utf8")).toBe("original");
  });
  it("T15: mid-Phase-1 parallel pause-now stops new dispatch, joins all started workers, settles cleanly without retries, and resumes to completion", async () => {
    const started = new Set<string>();
    const settled = new Set<string>();
    let pauseSent = false;
    let duplicateRefusedCode = "";

    const h = createFaultHarness({
      routeForWave(waveIndex, mid) {
        if (waveIndex === 0) {
          return [
            {
              id: "t-a",
              title: "Parallel A",
              writes: ["src/t-a.txt"],
              instructions: "Write src/t-a.txt",
              stage: 1,
              writeScope: { allow: ["src/t-a.txt"] },
            },
            {
              id: "t-b",
              title: "Parallel B",
              writes: ["src/t-b.txt"],
              instructions: "Write src/t-b.txt",
              stage: 1,
              writeScope: { allow: ["src/t-b.txt"] },
            },
            {
              id: "t-c",
              title: "Parallel C (queued behind maxParallel=2)",
              writes: ["src/t-c.txt"],
              instructions: "Write src/t-c.txt",
              stage: 1,
              writeScope: { allow: ["src/t-c.txt"] },
            },
          ];
        }
        return [
          {
            id: `task-${mid}`,
            title: `Implement ${mid}`,
            writes: [`src/${mid}.txt`],
            instructions: `Write src/${mid}.txt`,
            stage: 1,
            writeScope: { allow: [`src/${mid}.txt`] },
          },
        ];
      },
      async onEngineer({ waveIndex, taskName, live, workflows, epoch }) {
        if (waveIndex !== 0 || pauseSent) return undefined;
        started.add(taskName);
        if (started.size < 2) {
          // Wait until both parallel workers start, then let dispatchSignal abort us.
          await new Promise<void>((resolve) => {
            const sig = dispatchSignal(live);
            if (sig.aborted) return resolve();
            sig.addEventListener("abort", () => resolve(), { once: true });
          });
          settled.add(taskName);
          return "handled";
        }
        // Second parallel worker triggers pause-now while both t-a and t-b are live!
        pauseSent = true;
        workflows.command(randomUUID(), epoch, {
          action: "pause",
          runId: live.run.id,
          mode: "now",
          executionId: live.executionId,
        });
        // Duplicate pause-now while settling must be refused cleanly.
        try {
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId: live.run.id,
            mode: "now",
            executionId: live.executionId,
          });
        } catch (err) {
          if (err instanceof WorkflowRefusal) duplicateRefusedCode = err.code;
        }
        // Verify ONLY pauseSignal fired — terminal live.abort stayed untouched!
        expect(live.pauseSignal?.signal.aborted).toBe(true);
        expect(live.abort.signal.aborted).toBe(false);
        settled.add(taskName);
        return "handled";
      },
    });

    const runId = h.deliver(twoWavePlan(2));
    await h.workflows.join(runId);

    // Both started workers joined & settled; queued 3rd task t-c NEVER dispatched!
    expect([...started].sort()).toEqual(["t-a", "t-b"]);
    expect([...settled].sort()).toEqual(["t-a", "t-b"]);
    expect(h.dispatchedTasks).not.toContain("t-c");
    expect(duplicateRefusedCode).toBe("conflict");

    const ledger = readEpicLedger(h.workflows.store, runId);
    expect(ledger && isEpicLedgerV2(ledger)).toBe(true);
    if (!ledger || !isEpicLedgerV2(ledger)) return;
    expect(ledger.status).toBe("paused");
    expect(ledger.activePause?.kind).toBe("user-pause");
    expect(ledger.activePause?.reason).toBe("pause-now");
    expect(ledger.waves[0].retries).toBe(0);
    expect(ledger.sealedCandidate).toBeNull();
    // Temporary interrupted worktrees cleaned up — zero leaked detached worktrees!
    expect(h.worktreeCount()).toBe(1);

    // Resume cleanly and run both waves to completion on main!
    const resumed = h.workflows.command(randomUUID(), h.epoch, {
      action: "resume",
      runId,
      breakerId: ledger.activePause!.id,
      decision: "resume",
      controlRevision: ledger.controlRevision,
    });
    expect(resumed.kind).toBe("workflow");
    await h.workflows.join(runId);

    const finalLedger = readEpicLedger(h.workflows.store, runId);
    expect(finalLedger && isEpicLedgerV2(finalLedger)).toBe(true);
    if (!finalLedger || !isEpicLedgerV2(finalLedger)) return;
    expect(finalLedger.status).toBe("completed");
    expect(existsSync(join(h.root, "src/t-a.txt"))).toBe(true);
    expect(existsSync(join(h.root, "src/t-b.txt"))).toBe(true);
    expect(existsSync(join(h.root, "src/t-c.txt"))).toBe(true);
    expect(existsSync(join(h.root, "src/m2.txt"))).toBe(true);
    expect(h.worktreeCount()).toBe(1);
  }, 15_000);

  it("T16a: pause-now mid-Verifier refuses incomplete approval and settles paused cleanly", async () => {
    let verifierPaused = false;
    const hA = createFaultHarness({
      async onVerifier({ waveIndex, live, workflows, epoch }) {
        if (waveIndex === 0 && !verifierPaused) {
          verifierPaused = true;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId: live.run.id,
            mode: "now",
          });
        }
      },
    });
    const runA = hA.deliver(twoWavePlan(1));
    await hA.workflows.join(runA);
    const ledgerA = readEpicLedger(hA.workflows.store, runA);
    expect(ledgerA && isEpicLedgerV2(ledgerA)).toBe(true);
    if (ledgerA && isEpicLedgerV2(ledgerA)) {
      expect(ledgerA.status).toBe("paused");
      expect(ledgerA.activePause?.reason).toBe("pause-now");
      expect(ledgerA.waves[0].verdictSummary).toBeUndefined();
      expect(ledgerA.waves[0].status).toBe("paused");
      expect(hA.worktreeCount()).toBe(1);
    }
  }, 15_000);

  it("T16b: pause-now after verification preserves immutable seal & checkpoint ref, cleans worktree, and resumes via seal", async () => {
    let preLandPaused = false;
    const hB = createFaultHarness({
      async onBeforeLand({ waveIndex, live, workflows, epoch }) {
        if (waveIndex === 0 && !preLandPaused) {
          preLandPaused = true;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId: live.run.id,
            mode: "now",
          });
        }
      },
    });
    const runB = hB.deliver(twoWavePlan(1, " [preserve-asset:src/m1.txt]"));
    await hB.workflows.join(runB);
    const ledgerB = readEpicLedger(hB.workflows.store, runB);
    expect(ledgerB && isEpicLedgerV2(ledgerB)).toBe(true);
    if (!ledgerB || !isEpicLedgerV2(ledgerB)) return;
    expect(ledgerB.status).toBe("paused");
    expect(ledgerB.activePause?.reason).toBe("pause-now");
    expect(ledgerB.sealedCandidate).not.toBeNull();
    const sealRef = ledgerB.sealedCandidate!.checkpointRef;
    // Active seal ref MUST remain pinned in Git even after paused worktree cleanup!
    expect(hB.git("rev-parse", "--verify", sealRef)).toBe(
      ledgerB.sealedCandidate!.oid,
    );
    expect(hB.worktreeCount()).toBe(1);
    const blob = hB.git("rev-parse", `${sealRef}:src/m1.txt`);
    expect(hB.git("cat-file", "blob", blob)).toBe("content:src/m1.txt");

    // Resume restores from the immutable seal, re-verifies, and finishes both waves!
    hB.workflows.command(randomUUID(), hB.epoch, {
      action: "resume",
      runId: runB,
      breakerId: ledgerB.activePause!.id,
      decision: "resume",
      controlRevision: ledgerB.controlRevision,
    });
    await hB.workflows.join(runB);
    const doneB = readEpicLedger(hB.workflows.store, runB);
    expect(doneB && isEpicLedgerV2(doneB) && doneB.status).toBe("completed");
    expect(existsSync(join(hB.root, "src/m1.txt"))).toBe(true);
    expect(existsSync(join(hB.root, "src/m2.txt"))).toBe(true);
    expect(hB.git("rev-parse", "HEAD:src/m1.txt")).toBe(blob);
    expect(hB.worktreeCount()).toBe(1);
  }, 15_000);

  it("T17: pause-now during uninterruptible Git landing lets Wave 0 finish + checkpoint cleanly and pauses before Wave 1; MergeQueue enforces pre-hold vs post-hold", async () => {
    let pausedInMove = false;
    const h = createFaultHarness({
      async onMove({ waveIndex, phase, live, workflows, epoch }) {
        if (waveIndex === 0 && phase === "before" && !pausedInMove) {
          pausedInMove = true;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId: live.run.id,
            mode: "now",
          });
        }
      },
    });

    const runId = h.deliver(twoWavePlan(1));
    await h.workflows.join(runId);

    const ledger = readEpicLedger(h.workflows.store, runId);
    expect(ledger && isEpicLedgerV2(ledger)).toBe(true);
    if (!ledger || !isEpicLedgerV2(ledger)) return;
    // Wave 0's uninterruptible branch move & protected checkpoint MUST complete!
    expect(ledger.waves[0].status).toBe("done");
    expect(ledger.waves[0].checkpointCommit).toBeTruthy();
    expect(ledger.waves[0].checkpointRef).toBe(
      epicCheckpointRef(ledger.epicId, 0),
    );
    expect(existsSync(join(h.root, "src/m1.txt"))).toBe(true);
    // Wave 1 stayed strictly pending and Epic paused cleanly!
    expect(ledger.status).toBe("paused");
    expect(ledger.currentWave).toBe(1);
    expect(ledger.waves[1].status).toBe("pending");
    expect(ledger.activePause?.reason).toBe("pause-now");
    expect(h.worktreeCount()).toBe(1);

    // Also verify MergeQueue pre-hold exit vs post-hold completion semantics under pauseSignal:
    const queue = new MergeQueue<string, string>();
    const t1 = queue.ticket();
    const t2 = queue.ticket();
    const t3 = queue.ticket();
    const s1 = new AbortController();
    const s2 = new AbortController();
    const s3 = new AbortController();

    const entered1 = await queue.join("lane", "leader", t1, s1.signal, "o1");
    expect("turn" in entered1).toBe(true);
    if (!("turn" in entered1)) return;
    const p2 = queue.join("lane", "held-follower", t2, s2.signal, "o2");
    const p3 = queue.join("lane", "unheld-follower", t3, s3.signal, "o3");
    // Hold follower 2; leave follower 3 unheld.
    expect(entered1.turn.hold(["held-follower"])).toBe(true);
    // Fire pause-now on BOTH followers!
    s2.abort({ source: "user", reason: "pause-now" });
    s3.abort({ source: "user", reason: "pause-now" });
    // Unheld follower 3 exits immediately with stale!
    await expect(p3).rejects.toThrow("stale");
    // Held follower 2 CANNOT abandon the group; leader settles it with carried result!
    entered1.turn.settle(new Map([["held-follower", "landed-in-group"]]));
    await expect(p2).resolves.toEqual({ carried: "landed-in-group" });
    entered1.turn.release();
  });

  it("T18: terminal Cancel arriving after pause-now overrides pause and settles to canceled", async () => {
    let raced = false;
    const h = createFaultHarness({
      async onEngineer({ waveIndex, live, workflows, epoch }) {
        if (waveIndex === 0 && !raced) {
          raced = true;
          // 1. User requests pause-now first (AbortSignal.any records pause-now as first reason!)
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId: live.run.id,
            mode: "now",
          });
          // 2. Terminal Cancel arrives immediately after before settlement finishes!
          workflows.command(randomUUID(), epoch, {
            action: "cancel",
            runId: live.run.id,
          });
          expect(live.pauseSignal?.signal.aborted).toBe(true);
          expect(live.abort.signal.aborted).toBe(true);
          return "handled";
        }
        return undefined;
      },
    });

    const runId = h.deliver(twoWavePlan(1));
    await h.workflows.join(runId);

    const view = h.workflows.view(runId);
    expect(view.kind === "workflow" && view.response.type === "run").toBe(true);
    if (view.kind === "workflow" && view.response.type === "run") {
      expect(view.response.run.status).toBe("canceled");
    }
    const ledger = readEpicLedger(h.workflows.store, runId);
    expect(ledger && isEpicLedgerV2(ledger)).toBe(true);
    if (ledger && isEpicLedgerV2(ledger)) {
      expect(ledger.status).toBe("canceled");
      expect(ledger.activePause).toBeNull();
    }
  });

  it("T20: owner quarantine / unknown worker closure during parallel pause-now settles as unknown, never fake paused", async () => {
    const started = new Set<string>();
    const h = createFaultHarness({
      routeForWave() {
        return [
          {
            id: "t-a",
            title: "Worker A (pauses cleanly)",
            writes: ["src/t-a.txt"],
            instructions: "Write src/t-a.txt",
            stage: 1,
            writeScope: { allow: ["src/t-a.txt"] },
          },
          {
            id: "t-b",
            title: "Worker B (unconfirmed closure -> quarantine)",
            writes: ["src/t-b.txt"],
            instructions: "Write src/t-b.txt",
            stage: 1,
            writeScope: { allow: ["src/t-b.txt"] },
          },
        ];
      },
      async onEngineer({ taskName, live, workflows, owner, epoch }) {
        started.add(taskName);
        if (taskName === "t-a") {
          await new Promise<void>((resolve) => {
            const sig = dispatchSignal(live);
            if (sig.aborted) return resolve();
            sig.addEventListener("abort", () => resolve(), { once: true });
          });
          return "handled";
        }
        // Wait briefly for t-a to be in flight, then pause-now and fail closure on t-b!
        await new Promise((r) => setTimeout(r, 10));
        workflows.command(randomUUID(), epoch, {
          action: "pause",
          runId: live.run.id,
          mode: "now",
        });
        owner.quarantine();
        throw new WorkflowFailure(
          "unknown",
          "Simulated unconfirmed worker process closure",
        );
      },
    });

    const runId = h.deliver(twoWavePlan(2));
    await h.workflows.join(runId);

    const view = h.workflows.view(runId);
    expect(view.kind === "workflow" && view.response.type === "run").toBe(true);
    if (view.kind === "workflow" && view.response.type === "run") {
      expect(view.response.run.status).toBe("unknown");
    }
    const ledger = readEpicLedger(h.workflows.store, runId);
    expect(ledger && isEpicLedgerV2(ledger)).toBe(true);
    if (ledger && isEpicLedgerV2(ledger)) {
      expect(ledger.status).not.toBe("paused");
    }
  });

  it("T32: terminal Cancel after target branch moves still completes protected pinWaveCheckpoint and settles canceled without starting next wave", async () => {
    let canceledAfterMove = false;
    const h = createFaultHarness({
      async onMove({ waveIndex, phase, live, workflows, epoch }) {
        if (waveIndex === 0 && phase === "after" && !canceledAfterMove) {
          canceledAfterMove = true;
          // Target branch has ALREADY moved; fire terminal Cancel BEFORE pinWaveCheckpoint!
          workflows.command(randomUUID(), epoch, {
            action: "cancel",
            runId: live.run.id,
          });
        }
      },
    });

    const runId = h.deliver(twoWavePlan(1));
    await h.workflows.join(runId);

    const view = h.workflows.view(runId);
    expect(view.kind === "workflow" && view.response.type === "run").toBe(true);
    if (view.kind === "workflow" && view.response.type === "run") {
      expect(view.response.run.status).toBe("canceled");
      expect(view.response.run.mergedCommit).toBeTruthy();
    }

    const ledger = readEpicLedger(h.workflows.store, runId);
    expect(ledger && isEpicLedgerV2(ledger)).toBe(true);
    if (!ledger || !isEpicLedgerV2(ledger)) return;
    // Wave 0's real merge and Git checkpoint MUST be recorded despite terminal Cancel!
    expect(ledger.waves[0].status).toBe("done");
    expect(ledger.waves[0].checkpointCommit).toBeTruthy();
    expect(ledger.waves[0].checkpointRef).toBe(
      epicCheckpointRef(ledger.epicId, 0),
    );
    expect(h.git("rev-parse", "--verify", ledger.waves[0].checkpointRef!)).toBe(
      ledger.waves[0].checkpointCommit,
    );
    expect(existsSync(join(h.root, "src/m1.txt"))).toBe(true);
    // Wave 1 MUST NOT have started!
    expect(ledger.waves[1].status).toBe("pending");
    expect(existsSync(join(h.root, "src/m2.txt"))).toBe(false);
    expect(ledger.status).toBe("canceled");
    expect(readFileSync(join(h.root, "src/m1.txt"), "utf8")).toContain(
      "src/m1.txt",
    );
  });
});
