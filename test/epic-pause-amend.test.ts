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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareAmendEpicArguments,
  preparePlanArguments,
} from "../src/coordinator-tools.ts";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  decodeEpicLedgerV2,
  EPIC_SCHEMA_V2,
  epicCheckpointRef,
  isEpicLedgerV2,
} from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import {
  decodeWorkflowRequest,
  type WorkflowPlan,
  type WorkflowRequest,
} from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { deriveDeliveryRunId } from "../src/service/private-files.ts";
import { WorkflowRefusal } from "../src/service/workflow-git.ts";
import {
  loadRevisionAgreement,
  readEpicLedger,
} from "../src/service/workflows/epic-store.ts";
import { WorkflowReader } from "../src/service/workflows/reader.ts";
import { Workflows } from "../src/service/workflows.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=Epic Phase2",
  "-c",
  "user.email=phase2@example.invalid",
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

function expectRefusal(
  fn: () => unknown,
  code: string,
  detailPattern: RegExp,
): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof WorkflowRefusal) {
      expect(error.code).toBe(code);
      expect(error.detail).toMatch(detailPattern);
      return;
    }
    throw error;
  }
  throw new Error(
    `Expected WorkflowRefusal(${code}) matching ${detailPattern}`,
  );
}

function writeRepoFile(root: string, rel: string, body: string) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

interface HarnessOptions {
  conversationId?: string;
  onWaveStart?: (info: {
    waveIndex: number;
    milestoneId: string;
    workflows: Workflows;
    runId: string;
    epoch: string;
  }) => void;
  failVerifierOnWave?: (waveIndex: number, attempt: number) => boolean;
}

function createHarness(opts: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "epic-phase2-"));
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
  git("config", "user.name", "Epic Phase2");
  git("config", "user.email", "phase2@example.invalid");
  writeRepoFile(root, "README.md", "# Phase 2 fixture\n");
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
  const makeVersion = (convId?: string): ChoiceVersion => ({
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
    ...(convId
      ? {
          conversation: {
            id: convId,
            cwd: root,
          },
        }
      : {}),
  });

  const makeWorkflows = (customEpoch = epoch) => {
    const owner = {
      state: "idle" as const,
      lease: { registration: { epoch: customEpoch }, assert() {} },
      assertQuiescent() {},
      quarantine() {},
      trackConversation() {},
      trackConversationProcess() {},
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
        snapshot: () => ({
          version: makeVersion(opts.conversationId),
          selected: model,
        }),
      } as never,
      secrets: () => [],
    });

    const executedChecks: string[] = [];
    const executedWaveMilestones: string[] = [];
    const verifierCalls = new Map<number, number>();

    workflows.runner.run = async (
      targetLive,
      cwd,
      operation,
      runOptions = {},
    ) => {
      if (!runOptions.uninterruptible && targetLive.abort.signal.aborted)
        throw new Error("canceled");
      if ("check" in operation) {
        executedChecks.push(operation.check.name);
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
        opts.onWaveStart?.({
          waveIndex,
          milestoneId: mid,
          workflows,
          runId: live.run.id,
          epoch: customEpoch,
        });
        const fileName = `src/${mid}.txt`;
        const route = {
          action: "plan" as const,
          tasks: [
            {
              id: `task-${mid}`,
              title: `Implement ${mid}`,
              writes: [fileName],
              instructions: `Create ${fileName}`,
              stage: 1 as const,
              writeScope: { allow: [fileName] },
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
        const prevCount = verifierCalls.get(waveIndex) ?? 0;
        const attempt = prevCount + 1;
        verifierCalls.set(waveIndex, attempt);
        const shouldFail = opts.failVerifierOnWave?.(waveIndex, attempt);
        const verdict = shouldFail
          ? {
              verdict: "escalate",
              summary: `Forced pause on wave ${waveIndex}`,
              findings: [
                {
                  severity: "blocker",
                  detail: "Forced escalation for pause/amend test",
                },
              ],
            }
          : {
              verdict: "approved",
              summary: `Verified ${mid}`,
              findings: [],
              checkedCommands: ["repo-gate"],
            };
        const reply = JSON.stringify(verdict);
        const result = { ...OK_RESULT, text: reply };
        workflows.runner.finishStep(live, step, result);
        return { result, step, report: null };
      }

      if (ro && kind === "research") {
        const result = { ...OK_RESULT, text: "Readonly research ok." };
        workflows.runner.finishStep(live, step, result);
        return { result, step, report: null };
      }

      // Implementation builder
      executedWaveMilestones.push(mid);
      const rev = live.activeAgreement?.revision ?? 1;
      writeRepoFile(cwd, `src/${mid}.txt`, `${mid}:rev-${rev}\n`);
      const report = {
        status: "completed" as const,
        summary: `Wrote src/${mid}.txt at rev ${rev}`,
      };
      const feedback = await submit?.(JSON.stringify(report), []);
      expect(feedback).toBeNull();
      workflows.runner.finishStep(live, step, OK_RESULT, undefined, report);
      return { result: OK_RESULT, step, report };
    };

    return { workflows, executedChecks, executedWaveMilestones };
  };

  const coldReader = () =>
    new WorkflowReader({
      root: join(coordination.directory, "workflows-v1"),
      files: coordination.files,
      secrets: () => [],
      assertCurrent() {},
    });

  return {
    dir,
    root,
    state,
    git,
    coordination,
    epoch,
    makeVersion,
    makeWorkflows,
    coldReader,
  };
}

function makePlan(
  milestones: string[],
  extra?: Record<string, unknown>,
): WorkflowPlan {
  return preparePlanArguments({
    goal: "Deliver multi-wave Phase 2 Epic",
    spec: [
      "Global invariant: keep files under src/.",
      "## Milestones",
      ...milestones,
      "## Non-Goals",
      "- No network push",
    ].join("\n"),
    checks: "",
    delivery: "local-merge",
    installs: false,
    ...(extra ?? {}),
  }) as unknown as WorkflowPlan;
}

describe("Phase 2: Graceful pause, wave breakpoints, immutable amendments & main-line mutex", () => {
  it("rejects an expansion that would leave a single-wave engine reporting unexecuted work as done", async () => {
    const h = createHarness({ failVerifierOnWave: () => true });
    const { workflows } = h.makeWorkflows();
    const runId = randomUUID();
    workflows.command(runId, h.epoch, {
      action: "deliver",
      model: h.makeVersion(),
      plan: makePlan(["- [m1] First — Create src/m1.txt"], {
        limits: { maxParallel: 2 },
      }),
    });
    await workflows.join(runId);
    const paused = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(paused)) throw new Error("expected v2");
    expect(paused.status).toBe("paused");
    expect(paused.orchestrationMode).toBe("single-wave");
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-draft",
          runId,
          baseRevision: paused.contractRevision,
          baseContractDigest: paused.contractDigest,
          summary: "Append a second wave",
          operations: [
            {
              op: "insert",
              after: "m1",
              milestone: {
                id: "m2",
                title: "Second",
                acceptance: "Create src/m2.txt",
              },
            },
          ],
        }),
      "invalid",
      /single-wave/i,
    );
    expect(readEpicLedger(workflows.store, runId)).toEqual(paused);
    expect(() =>
      decodeEpicLedgerV2({ ...paused, status: "completed" }),
    ).toThrow("invalid");
  });

  it("retains the original draft and approval identity across both pre-CAS interruptions", async () => {
    const h = createHarness({
      onWaveStart({ workflows, epoch, runId, waveIndex }) {
        if (waveIndex === 0)
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
      },
    });
    const sendId = randomUUID();
    const runId = deriveDeliveryRunId(sendId);
    const imageModel = {
      provider: "codex",
      model: "art",
      api: "openai-images",
    };
    let { workflows } = h.makeWorkflows();
    const ledger = () => {
      const current = readEpicLedger(workflows.store, runId)!;
      if (!isEpicLedgerV2(current)) throw new Error("expected v2");
      return current;
    };
    workflows.command(runId, h.epoch, {
      action: "deliver",
      model: h.makeVersion(),
      imageGrant: { sendId, imageModel },
      plan: makePlan([
        "- [m1] First — First file",
        "- [m2] Second — Second file",
      ]),
    });
    await workflows.join(runId);
    const paused = ledger();
    const draft: WorkflowRequest = {
      action: "amend-draft",
      runId,
      baseRevision: 1,
      baseContractDigest: paused.contractDigest,
      summary: "Revise the second wave",
      globalSpec: "All results must be text",
      operations: [
        {
          op: "update",
          id: "m2",
          changes: { acceptance: "Write only src/m2.txt" },
        },
      ],
    };
    expect(() => decodeWorkflowRequest({ ...draft, imageModel })).toThrow();
    const interrupt = (commandId: string, request: WorkflowRequest) => {
      const { files } = workflows.store;
      const replace = files.replace.bind(files);
      const stamp = Date.now() - 1000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(stamp);
      const fault = vi
        .spyOn(files, "replace")
        .mockImplementation((path, ...args) => {
          if (path === workflows.store.path(runId, "epic.json"))
            throw new Error("interrupted before pointer CAS");
          return replace(path, ...args);
        });
      try {
        expect(() => workflows.command(commandId, h.epoch, request)).toThrow(
          "interrupted before pointer CAS",
        );
      } finally {
        fault.mockRestore();
        clock.mockRestore();
      }
      workflows = h.makeWorkflows().workflows;
      return stamp;
    };
    const stageId = randomUUID();
    const created = interrupt(stageId, draft);
    expect(ledger().pendingDraft).toBeNull();
    workflows.command(stageId, h.epoch, draft);
    const staged = ledger();
    expect(staged.pendingDraft?.createdAt).toBe(created);
    const details = JSON.stringify(h.coldReader().amendment(runId));
    expect(details).toContain("All results must be text");
    expect(details).toContain("Write only src/m2.txt");
    const confirmId = randomUUID();
    const request: WorkflowRequest = {
      action: "amend-decision",
      runId,
      decision: "apply",
      draftDigest: staged.pendingDraft!.draftDigest,
      controlRevision: staged.controlRevision,
    };
    const applied = interrupt(confirmId, request);
    expect(ledger().contractRevision).toBe(1);
    expect(() =>
      workflows.command(confirmId, h.epoch, {
        ...request,
        decision: "apply-and-resume",
      }),
    ).toThrow("conflict");
    workflows.command(confirmId, h.epoch, request);
    const replay = workflows.command(confirmId, h.epoch, request);
    expect(replay).toMatchObject({
      receipt: {
        commandId: confirmId,
        appliedContractRevision: 2,
        committedAt: applied,
      },
    });
    expect(ledger()).toMatchObject({
      status: "paused",
      contractRevision: 2,
      pendingDraft: null,
    });
    expect(ledger().revisions.at(-1)?.amendedAt).toBe(applied);
    expect(
      loadRevisionAgreement(workflows.store, runId, ledger(), 2).proposal.plan
        .imageModel,
    ).toEqual(imageModel);
  });

  it("binds cancellation to the new slice and replays the exact rollback receipt after restart", async () => {
    const h = createHarness({
      onWaveStart({ workflows, epoch, runId, waveIndex }) {
        if (waveIndex === 0)
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
      },
    });
    const { workflows } = h.makeWorkflows();
    const runId = randomUUID();
    workflows.command(runId, h.epoch, {
      action: "deliver",
      model: h.makeVersion(),
      plan: makePlan([
        "- [m1] First — First file",
        "- [m2] Second — Second file",
      ]),
    });
    await workflows.join(runId);
    const first = h.git("rev-parse", "HEAD");
    const paused = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(paused)) throw new Error("expected v2");
    workflows.command(randomUUID(), h.epoch, {
      action: "resume",
      runId,
      breakerId: paused.activePause!.id,
      controlRevision: paused.controlRevision,
      decision: "resume",
    });
    for (const identity of [{}, { executionId: runId }]) {
      expectRefusal(
        () =>
          workflows.command(randomUUID(), h.epoch, {
            action: "cancel",
            runId,
            ...identity,
          }),
        "stale",
        /slice/i,
      );
    }
    await workflows.join(runId);
    const done = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(done)) throw new Error("expected v2");
    expect(done.status).toBe("completed");
    const id = randomUUID();
    const request: WorkflowRequest = {
      action: "rollback-wave",
      runId,
      waveIndex: 0,
      controlRevision: done.controlRevision,
    };
    const lock = join(h.root, ".git", done.waves[1].checkpointRef + ".lock");
    writeFileSync(lock, "owned elsewhere", { flag: "wx" });
    workflows.command(id, h.epoch, request);
    await workflows.join(runId);
    expect(workflows.view(runId)).toMatchObject({
      response: {
        run: {
          status: "completed",
          notice: expect.stringMatching(/Rollback refused: conflict/),
          mergedCommit: done.waves[1].checkpointCommit,
        },
      },
    });
    expect(readEpicLedger(workflows.store, runId)).toEqual(done);
    expect(h.git("rev-parse", "HEAD")).toBe(done.waves[1].checkpointCommit);
    rmSync(lock);
    workflows.command(id, h.epoch, request);
    await workflows.join(runId);
    expect(h.git("rev-parse", "HEAD")).toBe(first);
    const epoch = randomUUID();
    const restarted = h.makeWorkflows(epoch).workflows;
    const replay = restarted.command(id, epoch, request);
    expect(replay).toMatchObject({
      receipt: {
        commandId: id,
        action: "rollback",
        appliedControlRevision: done.controlRevision + 1,
      },
      response: { run: { status: "paused" } },
    });
    expect(restarted.store.active.has(runId)).toBe(false);
    expect(() =>
      restarted.command(id, epoch, { ...request, waveIndex: 1 }),
    ).toThrow("conflict");
  });

  it("T09/T10: supports pause-after-wave cancellation, milestoneId breakpoints without contract bump, and completes final wave without zombie pause", async () => {
    let cancelPendingDone = false;
    let breakpointSet = false;
    let lastWavePauseSet = false;

    const h = createHarness({
      onWaveStart({ waveIndex, workflows, runId, epoch }) {
        if (waveIndex === 0 && !cancelPendingDone) {
          cancelPendingDone = true;
          // Request pause-after-wave then cancel it before wave 0 lands!
          const pRes = workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
          expect(pRes.kind).toBe("workflow");
          const cRes = workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "cancel-pending",
          });
          expect(cRes.kind).toBe("workflow");
        } else if (waveIndex === 1 && !breakpointSet) {
          breakpointSet = true;
          // Set breakpoint on wave 2 (`m3`) without bumping contractRevision.
          const bpRes = workflows.command(randomUUID(), epoch, {
            action: "breakpoints",
            runId,
            breakpoints: ["m3"],
          });
          expect(bpRes.kind).toBe("workflow");
        } else if (waveIndex === 2 && !lastWavePauseSet) {
          lastWavePauseSet = true;
          // Request pause-after-wave on the FINAL wave -> must complete cleanly, NOT zombie pause!
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
        }
      },
    });

    const { workflows } = h.makeWorkflows();
    const runId = randomUUID();
    workflows.command(runId, h.epoch, {
      action: "deliver",
      plan: makePlan([
        "- [m1] Wave 1 — Create src/m1.txt",
        "- [m2] Wave 2 — Create src/m2.txt",
        "- [m3] Wave 3 — Create src/m3.txt",
      ]),
      model: h.makeVersion(),
    });
    await workflows.join(runId);

    // Wave 0 did NOT pause (cancel-pending worked!), Wave 1 landed, then hit breakpoint on m3!
    const pausedLedger = readEpicLedger(workflows.store, runId);
    expect(pausedLedger && isEpicLedgerV2(pausedLedger)).toBe(true);
    if (!pausedLedger || !isEpicLedgerV2(pausedLedger)) return;

    expect(pausedLedger.status).toBe("paused");
    expect(pausedLedger.contractRevision).toBe(1); // Breakpoint did NOT bump contract revision!
    expect(pausedLedger.currentWave).toBe(2);
    expect(pausedLedger.waves[0].status).toBe("done");
    expect(pausedLedger.waves[1].status).toBe("done");
    expect(pausedLedger.waves[2].status).toBe("pending"); // Next wave stays strictly pending!
    expect(pausedLedger.waves[2].retries).toBe(0);
    expect(pausedLedger.breakpoints).toEqual([]); // Consumed on hit!
    expect(pausedLedger.activePause?.kind).toBe("breakpoint");
    expect(pausedLedger.activePause?.reason).toBe("breakpoint-hit");
    expect(pausedLedger.activePause?.waveMilestoneId).toBe("m3");

    // Resume from breakpoint -> Wave 2 runs, pause-after-wave requested on last wave -> completes cleanly!
    workflows.command(randomUUID(), h.epoch, {
      action: "resume",
      runId,
      breakerId: pausedLedger.activePause!.id,
      decision: "resume",
      controlRevision: pausedLedger.controlRevision,
    });
    await workflows.join(runId);

    const finalLedger = readEpicLedger(workflows.store, runId);
    expect(finalLedger && isEpicLedgerV2(finalLedger)).toBe(true);
    if (!finalLedger || !isEpicLedgerV2(finalLedger)) return;
    expect(finalLedger.status).toBe("completed");
    expect(finalLedger.activePause).toBeNull();
    expect(finalLedger.pauseRequest).toBeNull();
    expect(finalLedger.waves.every((w) => w.status === "done")).toBe(true);
    expect(existsSync(join(h.root, "src/m1.txt"))).toBe(true);
    expect(existsSync(join(h.root, "src/m2.txt"))).toBe(true);
    expect(existsSync(join(h.root, "src/m3.txt"))).toBe(true);
    // Clean between-wave pause must not leak the earlier slice's detached worktree!
    const wtCount = h
      .git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree ")).length;
    expect(wtCount).toBe(1);
  }, 15_000);

  it("T03/T04/T06/T07/T28: crash-safe draft staging, immutable revision files, decoupled Apply & Resume, and idempotent replay", async () => {
    let pauseRequested = false;
    const h = createHarness({
      onWaveStart({ waveIndex, workflows, runId, epoch }) {
        if (waveIndex === 0 && !pauseRequested) {
          pauseRequested = true;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
        }
      },
    });
    const { workflows } = h.makeWorkflows();
    const runId = randomUUID();
    workflows.command(runId, h.epoch, {
      action: "deliver",
      plan: makePlan([
        "- [m1] Wave 1 — Create src/m1.txt",
        "- [m2] Wave 2 — Create src/m2.txt",
      ]),
      model: h.makeVersion(),
    });
    await workflows.join(runId);

    const ledger1 = readEpicLedger(workflows.store, runId);
    expect(ledger1 && isEpicLedgerV2(ledger1)).toBe(true);
    if (!ledger1 || !isEpicLedgerV2(ledger1)) return;
    expect(ledger1.status).toBe("paused");
    expect(ledger1.activePause?.kind).toBe("user-pause");
    expect(ledger1.activePause?.reason).toBe("pause-after-wave");

    // 1. Stage Draft A
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-draft",
      runId,
      baseRevision: ledger1.contractRevision,
      baseContractDigest: ledger1.contractDigest,
      summary: "Insert m2b after m2 (Draft A)",
      operations: [
        {
          op: "insert",
          after: "m2",
          milestone: {
            id: "m2b",
            title: "Extra Wave A",
            acceptance: "Create src/m2b.txt",
          },
        },
      ],
    });
    const afterDraftA = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(afterDraftA)) throw new Error("expected v2");
    const draftA = afterDraftA.pendingDraft!;
    expect(draftA).toBeTruthy();

    // T03: Simulate orphan Draft B written by Owner before epic.json CAS -> cold reader still sees Draft A only!
    const orphanPath = workflows.store.path(
      runId,
      `pending-${"b".repeat(64)}.json`,
    );
    workflows.store.files.create(orphanPath, JSON.stringify({ bogus: true }));
    const coldAmendA = h.coldReader().amendment(runId);
    expect(coldAmendA.kind).toBe("workflow-amendment");
    if (coldAmendA.kind === "workflow-amendment") {
      expect(coldAmendA.amendment.pending?.draftDigest).toBe(
        draftA.draftDigest,
      );
    }

    // Plain resume MUST be refused while pending draft exists!
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "resume",
          runId,
          breakerId: afterDraftA.activePause!.id,
          decision: "resume",
          controlRevision: afterDraftA.controlRevision,
        }),
      "conflict",
      /pending amendment draft/i,
    );

    // 2. Replace with Draft B (cleanly removes Draft A file after CAS).
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-draft",
      runId,
      baseRevision: afterDraftA.contractRevision,
      baseContractDigest: afterDraftA.contractDigest,
      summary: "Insert m3 after m2 (Draft B)",
      operations: [
        {
          op: "insert",
          after: "m2",
          milestone: {
            id: "m3",
            title: "Wave 3 inserted",
            acceptance: "Create src/m3.txt",
          },
        },
      ],
    });
    const afterDraftB = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(afterDraftB)) throw new Error("expected v2");
    const draftB = afterDraftB.pendingDraft!;
    expect(draftB.draftDigest).not.toBe(draftA.draftDigest);
    expect(existsSync(workflows.store.path(runId, draftA.file))).toBe(false);

    // Confirming stale Draft A digest MUST fail!
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-decision",
          runId,
          draftDigest: draftA.draftDigest,
          decision: "apply",
          controlRevision: afterDraftB.controlRevision,
        }),
      "stale",
      /replaced/i,
    );

    // T28: Simulate an orphaned rev-2-<otherCmd>.json from an earlier crashed confirm attempt:
    const crashedCmd = randomUUID();
    const orphanRevPath = workflows.store.path(
      runId,
      `revisions/rev-2-${crashedCmd}.json`,
    );
    workflows.store.files.create(
      orphanRevPath,
      JSON.stringify({ orphaned: true }),
    );

    // T07: Decoupled Apply & Resume: switch branch away from main so post-apply resume fails!
    h.git("checkout", "-q", "-b", "other-branch");
    const applyCmd = randomUUID();
    const applyReq = {
      action: "amend-decision" as const,
      runId,
      draftDigest: draftB.draftDigest,
      decision: "apply-and-resume" as const,
      controlRevision: afterDraftB.controlRevision,
    };
    const applyRes = workflows.command(applyCmd, h.epoch, applyReq);
    expect(applyRes.kind).toBe("workflow");
    if (applyRes.kind === "workflow") {
      // Revision R2 IS committed despite resume failure!
      expect(applyRes.receipt?.appliedContractRevision).toBe(2);
      expect(applyRes.receipt?.resumeStatus).toBe("not-started");
      expect(applyRes.receipt?.resumeError).toMatch(/target branch/i);
      expect(applyRes.response.run.status).toBe("paused");
    }

    const afterApply = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(afterApply)) throw new Error("expected v2");
    expect(afterApply.contractRevision).toBe(2);
    expect(afterApply.pendingDraft).toBeNull();
    expect(afterApply.waves.map((w) => w.milestoneId)).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
    expect(
      existsSync(
        workflows.store.path(runId, `revisions/rev-2-${applyCmd}.json`),
      ),
    ).toBe(true);

    // T06: Replay same commandId with same request -> returns original receipt without re-applying or auto-resuming!
    const replayRes = workflows.command(applyCmd, h.epoch, applyReq);
    expect(replayRes.kind).toBe("workflow");
    if (replayRes.kind === "workflow") {
      expect(replayRes.receipt?.commandId).toBe(applyCmd);
      expect(replayRes.receipt?.resumeStatus).toBe("not-started");
    }
    // Replay same commandId with DIFFERENT payload -> conflict!
    expect(() =>
      workflows.command(applyCmd, h.epoch, {
        ...applyReq,
        decision: "dismiss",
      }),
    ).toThrow(/conflict|different/i);

    // Switch back to main and do a plain Resume -> executes m2 and newly inserted m3 on R2!
    h.git("checkout", "-q", "main");
    workflows.command(randomUUID(), h.epoch, {
      action: "resume",
      runId,
      breakerId: afterApply.activePause!.id,
      decision: "resume",
      controlRevision: afterApply.controlRevision,
    });
    await workflows.join(runId);

    const doneLedger = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(doneLedger)) throw new Error("expected v2");
    expect(doneLedger.status).toBe("completed");
    expect(readFileSync(join(h.root, "src/m2.txt"), "utf8")).toContain("rev-2");
    expect(readFileSync(join(h.root, "src/m3.txt"), "utf8")).toContain("rev-2");

    // Cold reader verifies revision chain & agreement at R1 vs R2!
    const revs = h.coldReader().revisions(runId);
    expect(revs.kind).toBe("workflow-revisions");
    if (revs.kind === "workflow-revisions") {
      expect(revs.revisions.currentRevision).toBe(2);
      expect(revs.revisions.revisions).toHaveLength(2);
    }
    const ag2 = h.coldReader().agreement(runId, 2, 1);
    expect(ag2.kind).toBe("file");
    if (ag2.kind === "file") {
      expect(ag2.text).toContain("[m3]");
    }
  }, 15_000);

  it("T05/T08: preserves R1 sealedCandidate when only future waves change (R1/R2 coexistence) and prevents ABA seal resurrection after invalidation", async () => {
    let failOnceOnWave1 = true;
    const h = createHarness({
      failVerifierOnWave(waveIndex) {
        if (waveIndex === 1 && failOnceOnWave1) {
          failOnceOnWave1 = false;
          return true;
        }
        return false;
      },
    });
    const { workflows } = h.makeWorkflows();
    const runId = randomUUID();
    workflows.command(runId, h.epoch, {
      action: "deliver",
      plan: makePlan([
        "- [m1] Wave 1 — Create src/m1.txt",
        "- [m2] Wave 2 — Create src/m2.txt",
        "- [m3] Wave 3 — Create src/m3.txt",
      ]),
      model: h.makeVersion(),
    });
    await workflows.join(runId);

    // Wave 0 done, Wave 1 paused with an immutable R1 sealedCandidate!
    const paused = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(paused)) throw new Error("expected v2");
    expect(paused.status).toBe("paused");
    expect(paused.currentWave).toBe(1);
    expect(paused.sealedCandidate).not.toBeNull();
    expect(paused.sealedCandidate?.milestoneId).toBe("m2");
    expect(paused.sealedCandidate?.agreementRevision).toBe(1);
    const originalSealFile = paused.sealedCandidate!.file;

    // 1. Future-only amend (insert m4 after m3) -> MUST keep R1 seal valid (R1/R2 coexistence)!
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-draft",
      runId,
      baseRevision: paused.contractRevision,
      baseContractDigest: paused.contractDigest,
      summary: "Add future wave m4",
      operations: [
        {
          op: "insert",
          after: "m3",
          milestone: {
            id: "m4",
            title: "Wave 4",
            acceptance: "Create src/m4.txt",
          },
        },
      ],
    });
    const amendView2 = h.coldReader().amendment(runId);
    expect(amendView2.kind).toBe("workflow-amendment");
    if (amendView2.kind === "workflow-amendment") {
      expect(amendView2.amendment.diff?.invalidatesCurrentSeal).toBe(false);
    }
    const ledgerWithDraft2 = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(ledgerWithDraft2)) throw new Error("expected v2");
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-decision",
      runId,
      draftDigest: ledgerWithDraft2.pendingDraft!.draftDigest,
      decision: "apply",
      controlRevision: ledgerWithDraft2.controlRevision,
    });

    const r2 = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(r2)) throw new Error("expected v2");
    expect(r2.contractRevision).toBe(2);
    expect(r2.sealedCandidate?.file).toBe(originalSealFile); // R1 seal preserved!
    expect(r2.waves[1].contractRevision).toBe(1); // Wave 1 stays bound to R1!
    expect(r2.waves[2].contractRevision).toBe(2); // Future waves bind R2!
    expect(r2.waves[3].contractRevision).toBe(2);

    // 2. Amend current wave m2 -> invalidates R1 seal permanently!
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-draft",
      runId,
      baseRevision: r2.contractRevision,
      baseContractDigest: r2.contractDigest,
      summary: "Change m2 acceptance",
      operations: [
        {
          op: "update",
          id: "m2",
          changes: { acceptance: "Create src/m2.txt with updated contract" },
        },
      ],
    });
    const amendView3 = h.coldReader().amendment(runId);
    if (amendView3.kind === "workflow-amendment") {
      expect(amendView3.amendment.diff?.invalidatesCurrentSeal).toBe(true);
    }
    const ledgerWithDraft3 = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(ledgerWithDraft3)) throw new Error("expected v2");
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-decision",
      runId,
      draftDigest: ledgerWithDraft3.pendingDraft!.draftDigest,
      decision: "apply",
      controlRevision: ledgerWithDraft3.controlRevision,
    });
    const r3 = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(r3)) throw new Error("expected v2");
    expect(r3.contractRevision).toBe(3);
    expect(r3.sealedCandidate).toBeNull(); // Permanently cleared!

    // 3. T08 ABA restoration: revert m2 acceptance back to original R2 text (same agreementDigest as R2!)
    //    -> MUST NEVER resurrect the invalidated R1 seal!
    const r2Agreement = loadRevisionAgreement(workflows.store, runId, r3, 2);
    const r2m2 = r2Agreement.contract.milestones.find((m) => m.id === "m2")!;
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-draft",
      runId,
      baseRevision: r3.contractRevision,
      baseContractDigest: r3.contractDigest,
      summary: "Restore original m2 acceptance (ABA test)",
      operations: [
        {
          op: "update",
          id: "m2",
          changes: { acceptance: r2m2.acceptance },
        },
      ],
    });
    const ledgerWithDraft4 = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(ledgerWithDraft4)) throw new Error("expected v2");
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-decision",
      runId,
      draftDigest: ledgerWithDraft4.pendingDraft!.draftDigest,
      decision: "apply",
      controlRevision: ledgerWithDraft4.controlRevision,
    });
    const r4 = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(r4)) throw new Error("expected v2");
    expect(r4.contractRevision).toBe(4);
    expect(r4.agreementDigest).toBe(r2.agreementDigest); // Exact ABA content match!
    expect(r4.sealedCandidate).toBeNull(); // Seal stays dead — never resurrected!
  }, 15_000);

  it("T11/T23/T27: enforces immutable completed waves, no usedMilestoneId reuse, protected repo gates, and elevated permission + auto maxWaves expansion", async () => {
    let pauseSet = false;
    const h = createHarness({
      onWaveStart({ waveIndex, workflows, runId, epoch }) {
        if (waveIndex === 0 && !pauseSet) {
          pauseSet = true;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
        }
      },
    });
    const { workflows, executedChecks } = h.makeWorkflows();
    const runId = randomUUID();
    workflows.command(runId, h.epoch, {
      action: "deliver",
      plan: makePlan(
        [
          "- [m1] Wave 1 — Create src/m1.txt",
          "- [m2] Wave 2 — Create src/m2.txt",
        ],
        { limits: { maxWaves: 2, maxParallel: 2 } },
      ),
      model: h.makeVersion(),
    });
    await workflows.join(runId);

    const paused = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(paused)) throw new Error("expected v2");
    expect(paused.limits.maxWaves).toBe(2);

    // Hard refusal: modifying completed wave m1
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-draft",
          runId,
          baseRevision: paused.contractRevision,
          baseContractDigest: paused.contractDigest,
          summary: "Bad: edit m1",
          operations: [
            { op: "update", id: "m1", changes: { title: "Tamper" } },
          ],
        }),
      "invalid",
      /immutable/i,
    );

    // T23: Hard refusal: reusing an already-executed milestoneId (m1)
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-draft",
          runId,
          baseRevision: paused.contractRevision,
          baseContractDigest: paused.contractDigest,
          summary: "Bad: reuse m1",
          operations: [
            {
              op: "insert",
              milestone: { id: "m1", title: "Dup", acceptance: "Dup" },
            },
          ],
        }),
      "invalid",
      /already exists|already executed/i,
    );

    // Hard refusal: removing all remaining waves
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-draft",
          runId,
          baseRevision: paused.contractRevision,
          baseContractDigest: paused.contractDigest,
          summary: "Bad: remove all remaining",
          operations: [{ op: "remove", id: "m2" }],
        }),
      "invalid",
      /cannot remove all remaining/i,
    );

    const configPath = join(h.root, ".cadence/config.json");
    const configBytes = readFileSync(configPath);
    writeFileSync(
      configPath,
      JSON.stringify({ concurrency: { maxWorkers: 2 } }),
    );
    try {
      expectRefusal(
        () =>
          workflows.command(randomUUID(), h.epoch, {
            action: "amend-draft",
            runId,
            baseRevision: 1,
            baseContractDigest: paused.contractDigest,
            summary: "Cannot drop gates during configuration drift",
            checks: [{ name: "custom", command: "test -f README.md" }],
          }),
        "stale",
        /repository gates/i,
      );
      expect(readEpicLedger(workflows.store, runId)).toEqual(paused);
    } finally {
      writeFileSync(configPath, configBytes);
    }

    // Hard refusal: removing repository-protected gate `repo-gate`
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-draft",
          runId,
          baseRevision: paused.contractRevision,
          baseContractDigest: paused.contractDigest,
          summary: "Bad: drop repo-gate",
          checks: [{ name: "custom-only", command: "true" }],
        }),
      "forbidden",
      /repository-protected gate/i,
    );

    // Hard refusal: forbidden shell command
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "amend-draft",
          runId,
          baseRevision: paused.contractRevision,
          baseContractDigest: paused.contractDigest,
          summary: "Bad: forbidden command",
          checks: [
            {
              name: "repo-gate",
              command: "test -f README.md",
              tier: "fast",
              scope: "worktree",
            },
            { name: "evil", command: "git push origin main" },
          ],
        }),
      "forbidden",
      /forbidden/i,
    );

    // Exercise both the coordinator input and Owner request codecs.
    const custom = {
      name: "added-custom-check",
      command: "printf verified",
      tier: "integration",
      scope: "integration-only",
      exclusive: true,
      resourceLock: "integration",
      timeoutMs: 10000,
      outputAssertions: { mustMatch: ["verified"] },
    };
    const prepared = prepareAmendEpicArguments({
      summary: "Add custom check, enable installs, and append wave m3",
      operations: [
        {
          op: "insert",
          after: "m2",
          milestone: {
            id: "m3",
            title: "Wave 3",
            acceptance: "Create src/m3.txt",
            dependsOn: ["m2"],
          },
        },
      ],
      checks: [
        {
          name: "repo-gate",
          command: "test -f README.md",
          tier: "fast",
          scope: "worktree",
        },
        custom,
      ],
      installs: true,
    });
    workflows.command(
      randomUUID(),
      h.epoch,
      decodeWorkflowRequest({
        ...prepared,
        action: "amend-draft",
        runId,
        baseRevision: paused.contractRevision,
        baseContractDigest: paused.contractDigest,
      }),
    );

    const view = h.coldReader().amendment(runId);
    expect(view.kind).toBe("workflow-amendment");
    if (view.kind === "workflow-amendment") {
      const diff = view.amendment.diff!;
      expect(diff.riskLevel).toBe("elevated");
      expect(diff.checksAdded).toEqual([
        { name: custom.name, command: custom.command },
      ]);
      expect(view.amendment.details?.checks).toEqual([custom]);
      expect(view.amendment.details?.milestones).toMatchObject([
        { id: "m3", acceptance: "Create src/m3.txt", dependsOn: ["m2"] },
      ]);
      expect(diff.installsChanged).toEqual({ from: false, to: true });
      expect(diff.limitsDelta.maxWaves).toEqual({ from: 2, to: 3 });
      expect(diff.riskReasons.length).toBeGreaterThanOrEqual(3);
    }

    const withDraft = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(withDraft)) throw new Error("expected v2");
    writeFileSync(
      configPath,
      JSON.stringify({ checks: [], runnerInputs: ["extra"] }),
    );
    try {
      expectRefusal(
        () =>
          workflows.command(randomUUID(), h.epoch, {
            action: "amend-decision",
            runId,
            decision: "apply-and-resume",
            draftDigest: withDraft.pendingDraft!.draftDigest,
            controlRevision: withDraft.controlRevision,
          }),
        "stale",
        /repository gates/i,
      );
      expect(readEpicLedger(workflows.store, runId)).toEqual(withDraft);
      expect(workflows.store.active.has(runId)).toBe(false);
    } finally {
      writeFileSync(configPath, configBytes);
    }
    workflows.command(randomUUID(), h.epoch, {
      action: "amend-decision",
      runId,
      draftDigest: withDraft.pendingDraft!.draftDigest,
      decision: "apply-and-resume",
      controlRevision: withDraft.controlRevision,
    });
    await workflows.join(runId);

    const finished = readEpicLedger(workflows.store, runId)!;
    if (!isEpicLedgerV2(finished)) throw new Error("expected v2");
    expect(finished.status).toBe("completed");
    expect(finished.limits.maxWaves).toBe(3);
    expect(executedChecks).toContain("added-custom-check");
    expect(existsSync(join(h.root, "src/m3.txt"))).toBe(true);
  }, 15_000);

  it("T22/T31: enforces conversation main-line mutex across paused Epics, restart recovery, readonly research exemption, and historical rollback conflict", async () => {
    const convA = `conv-${randomUUID().slice(0, 8)}`;
    const convB = `conv-${randomUUID().slice(0, 8)}`;
    let pauseOnRunA = true;
    let pauseOnRunB = false;
    let runAId = "";
    let runBId = "";

    const h = createHarness({
      conversationId: convA,
      onWaveStart({ waveIndex, workflows, runId, epoch }) {
        if (runId === runAId && waveIndex === 0 && pauseOnRunA) {
          pauseOnRunA = false;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
        }
        if (runId === runBId && waveIndex === 0 && pauseOnRunB) {
          pauseOnRunB = false;
          workflows.command(randomUUID(), epoch, {
            action: "pause",
            runId,
            mode: "after-wave",
          });
        }
      },
    });

    const { workflows } = h.makeWorkflows();
    runAId = randomUUID();
    workflows.command(runAId, h.epoch, {
      action: "deliver",
      plan: makePlan([
        "- [m1] Wave 1 — Create src/m1.txt",
        "- [m2] Wave 2 — Create src/m2.txt",
      ]),
      model: h.makeVersion(convA),
    });
    await workflows.join(runAId);

    // Epic A is now paused in convA -> second delivery in convA MUST be refused!
    expectRefusal(
      () =>
        workflows.command(randomUUID(), h.epoch, {
          action: "deliver",
          plan: makePlan(["- [x1] Competing — Create src/x1.txt"]),
          model: h.makeVersion(convA),
        }),
      "conflict",
      /active or paused delivery/i,
    );

    // Readonly research in convA while Epic A is paused MUST succeed!
    const researchId = randomUUID();
    workflows.command(researchId, h.epoch, {
      action: "research",
      goal: "Inspect repository while paused",
      questions: ["What files exist?"],
      model: h.makeVersion(convA),
    });
    await workflows.join(researchId);

    // Independent conversation convB CAN admit a delivery concurrently!
    const otherConvRun = randomUUID();
    workflows.command(otherConvRun, h.epoch, {
      action: "deliver",
      plan: makePlan(["- [b1] Independent — Create src/b1.txt"]),
      model: h.makeVersion(convB),
    });
    await workflows.join(otherConvRun);

    // Simulate Owner restart: new Workflows instance recovers paused Epic A's lane ownership!
    const restartedEpoch = randomUUID();
    const restarted = h.makeWorkflows(restartedEpoch);
    expectRefusal(
      () =>
        restarted.workflows.command(randomUUID(), restartedEpoch, {
          action: "deliver",
          plan: makePlan([
            "- [x2] Competing after restart — Create src/x2.txt",
          ]),
          model: { ...h.makeVersion(convA), epoch: restartedEpoch },
        }),
      "conflict",
      /active or paused delivery/i,
    );

    // Resume and complete Epic A on restarted Owner -> lane releases!
    const pausedA = readEpicLedger(restarted.workflows.store, runAId)!;
    if (!isEpicLedgerV2(pausedA)) throw new Error("expected v2");
    restarted.workflows.command(randomUUID(), restartedEpoch, {
      action: "resume",
      runId: runAId,
      breakerId: pausedA.activePause!.id,
      decision: "resume",
      controlRevision: pausedA.controlRevision,
    });
    await restarted.workflows.join(runAId);
    expect(readEpicLedger(restarted.workflows.store, runAId)?.status).toBe(
      "completed",
    );

    // Now start Epic B in convA and pause it after Wave 0!
    pauseOnRunB = true;
    runBId = randomUUID();
    restarted.workflows.command(runBId, restartedEpoch, {
      action: "deliver",
      plan: makePlan([
        "- [n1] New Epic B Wave 1 — Create src/n1.txt",
        "- [n2] New Epic B Wave 2 — Create src/n2.txt",
      ]),
      model: { ...h.makeVersion(convA), epoch: restartedEpoch },
    });
    await restarted.workflows.join(runBId);

    // T31: Attempting historical rollback on completed Epic A while Epic B occupies convA
    // MUST refuse BEFORE touching Git!
    const headBeforeRollbackAttempt = h.git("rev-parse", "HEAD");
    expectRefusal(
      () =>
        restarted.workflows.command(randomUUID(), restartedEpoch, {
          action: "rollback-wave",
          runId: runAId,
          waveIndex: 0,
        }),
      "conflict",
      /active or paused delivery/i,
    );
    expect(h.git("rev-parse", "HEAD")).toBe(headBeforeRollbackAttempt);

    // Abort Epic B -> lane frees, and verify Epic A checkpoint ref still exists!
    const pausedB = readEpicLedger(restarted.workflows.store, runBId)!;
    if (!isEpicLedgerV2(pausedB)) throw new Error("expected v2");
    restarted.workflows.command(randomUUID(), restartedEpoch, {
      action: "resume",
      runId: runBId,
      breakerId: pausedB.activePause!.id,
      decision: "abort",
      controlRevision: pausedB.controlRevision,
    });
    expect(
      h.git("rev-parse", epicCheckpointRef(pausedA.epicId, 0)).length,
    ).toBeGreaterThanOrEqual(40);
  }, 15_000);
});
