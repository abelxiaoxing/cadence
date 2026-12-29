import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OwnerFeedback } from "../src/route-session.ts";
import {
  buildGoalContract,
  EPIC_SCHEMA,
  type EpicLedgerV1,
} from "../src/service/contracts/epic.ts";
import type { WorkflowTask } from "../src/service/contracts/workflow.ts";
import {
  effectiveWriteScope,
  evaluateWriteScope,
  matchesScopePattern,
  patternsOverlap,
  ScopeViolationEscalation,
  scopesOverlap,
  verifyWriteScope,
  WriteScopeTracker,
} from "../src/service/workflows/write-scope-guard.ts";
import { repository } from "./helpers/delivery-engine.ts";

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

function writeRepoFile(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function makeEpicLedger(
  runId: string,
  baseCommit: string,
  maxScopeViolations = 2,
): EpicLedgerV1 {
  const contract = buildGoalContract({
    goal: "Deliver modular 3-stage wave",
    spec: "# Milestones\n- M1: Build feature A and B with shared wiring\n# Non-Goals\n- Do not touch CI\n",
    delivery: "local-merge",
    targetBranch: "main",
    limits: { maxWaves: 2, maxParallel: 2, maxScopeViolations },
  });
  return {
    schema: EPIC_SCHEMA,
    epicId: "epic-guard-test",
    runId,
    contract,
    contractDigest: contract.contractDigest,
    targetBranch: "main",
    status: "active",
    currentWave: 0,
    waves: [
      {
        index: 0,
        milestoneIds: ["M1"],
        status: "executing",
        baseCommit,
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        tasks: [],
      },
    ],
    activeBreaker: null,
    updatedAt: Date.now(),
  };
}

describe("write-scope pattern matching and pure evaluation", () => {
  it("matches exact files, directory prefixes, and globs while giving denyHotspots precedence", () => {
    expect(matchesScopePattern("src/a.ts", "src/a.ts")).toBe(true);
    expect(matchesScopePattern("src/a", "src/a/nested/file.ts")).toBe(true);
    expect(matchesScopePattern("src/a", "src/ab/file.ts")).toBe(false);
    expect(matchesScopePattern("src/a/*.ts", "src/a/foo.ts")).toBe(true);
    expect(matchesScopePattern("src/a/*.ts", "src/a/sub/foo.ts")).toBe(false);
    expect(matchesScopePattern("src/a/**/*.ts", "src/a/sub/foo.ts")).toBe(true);
    expect(matchesScopePattern("src/?.ts", "src/a.ts")).toBe(true);
    expect(matchesScopePattern("src/?.ts", "src/ab.ts")).toBe(false);

    const res = evaluateWriteScope(
      ["src/a/ok.ts", "src/a/index.ts", "src/b/other.ts", "../escape.ts"],
      { allow: ["src/a"], denyHotspots: ["src/a/index.ts"] },
    );
    expect(res.ok).toBe(false);
    expect(res.violations).toEqual([
      { path: "../escape.ts", reason: "outside-boundary" },
      {
        path: "src/a/index.ts",
        reason: "denied-hotspot",
        rule: "src/a/index.ts",
      },
      { path: "src/b/other.ts", reason: "outside-allow" },
    ]);
  });

  it("detects overlapping vs pairwise-disjoint write scopes", () => {
    expect(patternsOverlap("src/a", "src/b")).toBe(false);
    expect(patternsOverlap("src/a/*.ts", "src/a/*.css")).toBe(false);
    expect(patternsOverlap("src/a", "src/a/sub.ts")).toBe(true);
    expect(patternsOverlap("src/a/**/*.ts", "src/a/sub/x.ts")).toBe(true);
    expect(
      scopesOverlap(
        { allow: ["src/a", "test/a.test.ts"] },
        { allow: ["src/b"] },
      ),
    ).toBe(false);
    expect(
      scopesOverlap({ allow: ["src/a"] }, { allow: ["src/a/util.ts"] }),
    ).toBe(true);

    // Route-level hotspots apply to Stage 0/1 tasks, not Stage 2 serial integration tasks.
    const stage1 = effectiveWriteScope({ writes: ["src/a"], stage: 1 }, [
      "src/index.ts",
      "README.md",
    ]);
    expect(stage1.denyHotspots).toEqual(["src/index.ts", "README.md"]);
    const stage2 = effectiveWriteScope(
      { writes: ["src/index.ts", "README.md"], stage: 2 },
      ["src/index.ts", "README.md"],
    );
    expect(stage2.denyHotspots).toBeUndefined();
  });

  it("tracks violations and throws ScopeViolationEscalation past maxScopeViolations", () => {
    const tracker = new WriteScopeTracker(2);
    const bad = evaluateWriteScope(["src/forbidden.ts"], { allow: ["src/a"] });
    expect(() => tracker.assertOrRecord("task-a", bad)).toThrow(
      /violation 1\/2/u,
    );
    expect(() => tracker.assertOrRecord("task-a", bad)).toThrow(
      /violation 2\/2/u,
    );
    let escalated: unknown;
    try {
      tracker.assertOrRecord("task-a", bad);
    } catch (error) {
      escalated = error;
    }
    expect(escalated).toBeInstanceOf(ScopeViolationEscalation);
    const esc = escalated as ScopeViolationEscalation;
    expect(esc.breakerReason).toBe("conflict-or-scope");
    expect(esc.taskId).toBe("task-a");
    expect(esc.violationCount).toBe(3);
    expect(esc.limit).toBe(2);
    expect(esc.violations).toEqual([
      { path: "src/forbidden.ts", reason: "outside-allow" },
    ]);
  });
});

describe("Scenario 4: real Git worktrees, programmatic write-scope guard, and 3-stage Wave DAG", () => {
  it("programmatically rejects out-of-whitelist and denied-hotspot edits, and escalates repeated breaches", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(repo.root, "src/a/mod.ts", "export const a = 0;\n");
    writeRepoFile(repo.root, "src/a/index.ts", "export * from './mod.ts';\n");
    writeRepoFile(repo.root, "src/b/mod.ts", "export const b = 0;\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed src");

    const d = repo.delivery("Write-scope guard test", {
      scope: ["src/a", "src/b"],
      checks: [{ name: "present", command: "test -f src/a/mod.ts" }],
    });
    await d.create();

    // Direct real-Git verifyWriteScope catches tracked edits, untracked files, and hotspots.
    writeRepoFile(d.cwd, "src/a/mod.ts", "export const a = 1;\n");
    writeRepoFile(d.cwd, "src/a/index.ts", "// hotspot edit\n");
    writeRepoFile(d.cwd, "src/b/sneaky.ts", "export const leak = true;\n");
    const direct = await verifyWriteScope(d.cwd, d.base, {
      allow: ["src/a"],
      denyHotspots: ["src/a/index.ts"],
    });
    expect(direct.ok).toBe(false);
    expect(direct.violations).toEqual([
      {
        path: "src/a/index.ts",
        reason: "denied-hotspot",
        rule: "src/a/index.ts",
      },
      { path: "src/b/sneaky.ts", reason: "outside-allow" },
    ]);

    // Clean working tree before running full planner + Engineer flow.
    repo.gitAt(d.cwd, "checkout", "--", "src/a/mod.ts", "src/a/index.ts");
    unlinkSync(join(d.cwd, "src/b/sneaky.ts"));

    const tasks: WorkflowTask[] = [
      {
        id: "feat-a",
        title: "Feature A",
        instructions: "Edit src/a/mod.ts only",
        writes: ["src/a"],
        after: [],
        stage: 1,
        writeScope: {
          allow: ["src/a"],
          denyHotspots: ["src/a/index.ts"],
        },
      },
      {
        id: "feat-b",
        title: "Feature B",
        instructions: "Edit src/b/mod.ts only",
        writes: ["src/b"],
        after: [],
        stage: 1,
        writeScope: { allow: ["src/b"] },
      },
    ];
    d.live.routing.planned = {
      action: "plan",
      tasks,
      reason: "",
      hotspots: ["src/a/index.ts"],
    };
    const feedbackLog: Record<string, string[]> = {
      "feat-a": [],
      "feat-b": [],
    };

    d.engine.runner.worker = async (
      _live,
      workCwd,
      id,
      _prompt,
      _readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());
      const lastReport = {
        status: "completed" as const,
        summary: `done ${id}`,
      };
      const submit = async () => {
        const reply: OwnerFeedback = await check!(
          JSON.stringify(lastReport),
          [],
        );
        return typeof reply === "string" ? reply : (reply?.prompt ?? null);
      };

      if (id === "feat-a") {
        // Attempt 1: touch a file outside writeScope.allow (src/b/leak.ts) -> REJECTED.
        writeRepoFile(workCwd, "src/a/mod.ts", "export const a = 42;\n");
        writeRepoFile(workCwd, "src/b/leak.ts", "export const bad = 1;\n");
        const r1 = await submit();
        expect(r1).toContain("outside writeScope.allow: src/b/leak.ts");
        feedbackLog["feat-a"].push(r1!);
        unlinkSync(join(workCwd, "src/b/leak.ts"));

        // Attempt 2: touch a denied hotspot inside allowed directory (src/a/index.ts) -> REJECTED.
        writeRepoFile(workCwd, "src/a/index.ts", "// tampered hotspot\n");
        const r2 = await submit();
        expect(r2).toContain("denied hotspot(s): src/a/index.ts");
        feedbackLog["feat-a"].push(r2!);
        repo.gitAt(workCwd, "checkout", "--", "src/a/index.ts");

        // Attempt 3: clean in-scope edit -> ACCEPTED!
        const r3 = await submit();
        expect(r3).toBeNull();
      } else {
        writeRepoFile(workCwd, "src/b/mod.ts", "export const b = 99;\n");
        expect(await submit()).toBeNull();
      }

      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: "",
        output: "",
        truncated: false,
      };
      d.engine.runner.finishStep(d.live, step, result, undefined, lastReport);
      return { result, step, report: lastReport };
    };

    await d.engine.planner.assignments(d.live, d.cwd, d.proposal);
    expect(feedbackLog["feat-a"]).toHaveLength(2);
    expect(repo.gitAt(d.cwd, "show", "HEAD:src/a/mod.ts")).toContain(
      "export const a = 42;",
    );
    expect(repo.gitAt(d.cwd, "show", "HEAD:src/b/mod.ts")).toContain(
      "export const b = 99;",
    );
    expect(repo.gitAt(d.cwd, "show", "HEAD:src/a/index.ts")).toContain(
      "export * from './mod.ts';",
    );

    // Repeated write-scope breaches past maxScopeViolations escalate with ScopeViolationEscalation.
    const d2 = repo.delivery("Escalation test", {
      scope: ["src/a", "src/b"],
      checks: [{ name: "present", command: "test -f src/a/mod.ts" }],
    });
    await d2.create();
    d2.live.epic = makeEpicLedger(d2.id, d2.base, 2);
    d2.live.routing.planned = {
      action: "plan",
      tasks: [tasks[0]],
      reason: "",
    };

    let attempts = 0;
    d2.engine.runner.worker = async (
      _live,
      workCwd,
      id,
      _prompt,
      _readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = d2.engine.runner.step(d2.live, id, kind, randomUUID());
      const report = {
        status: "completed" as const,
        summary: "keep violating",
      };
      for (let i = 0; i < 4; i++) {
        attempts++;
        writeRepoFile(
          workCwd,
          "src/b/unauthorized.ts",
          `export const v = ${i};\n`,
        );
        const reply = await check!(JSON.stringify(report), []);
        if (reply === null) break;
      }
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: "",
        output: "",
        truncated: false,
      };
      d2.engine.runner.finishStep(d2.live, step, result, undefined, report);
      return { result, step, report };
    };

    let caught: unknown;
    try {
      await d2.engine.planner.assignments(d2.live, d2.cwd, d2.proposal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ScopeViolationEscalation);
    const esc = caught as ScopeViolationEscalation;
    expect(esc.breakerReason).toBe("conflict-or-scope");
    expect(esc.violationCount).toBe(3);
    expect(esc.limit).toBe(2);
    expect(attempts).toBe(3);
    expect(
      (d2.live.epic as EpicLedgerV1).waves[0].tasks[0].scopeViolations,
    ).toBe(3);
  });

  it("enforces strict Phase 0 (serial) -> Phase 1 (parallel disjoint) -> Phase 2 (serial integration) order and skips integration-only checks in child worktrees", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(repo.root, "src/index.ts", "// entry\n");
    writeRepoFile(repo.root, "README.md", "# Demo\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed repo");

    const d = repo.delivery("3-stage wave DAG", {
      scope: [
        "src/contracts.ts",
        "src/a",
        "src/b",
        "src/index.ts",
        "README.md",
      ],
      checks: [
        {
          name: "fast-check",
          command: "test -f src/contracts.ts",
          tier: "fast",
          scope: "worktree",
        },
        {
          name: "integration-wire",
          command:
            "grep -q 'export \\* from \"./a/mod.ts\"' src/index.ts && grep -q 'export \\* from \"./b/mod.ts\"' src/index.ts",
          tier: "fast",
          scope: "integration-only",
        },
      ],
    });
    await d.create();

    const tasks: WorkflowTask[] = [
      {
        id: "contracts",
        title: "Phase 0 contract skeleton",
        instructions: "Create src/contracts.ts",
        writes: ["src/contracts.ts"],
        after: [],
        stage: 0,
        writeScope: { allow: ["src/contracts.ts"] },
      },
      {
        id: "feat-a",
        title: "Phase 1 feature A",
        instructions: "Create src/a/mod.ts using contracts",
        writes: ["src/a"],
        after: ["contracts"],
        stage: 1,
        writeScope: {
          allow: ["src/a"],
          denyHotspots: ["src/index.ts", "README.md"],
        },
      },
      {
        id: "feat-b",
        title: "Phase 1 feature B",
        instructions: "Create src/b/mod.ts using contracts",
        writes: ["src/b"],
        after: ["contracts"],
        stage: 1,
        writeScope: {
          allow: ["src/b"],
          denyHotspots: ["src/index.ts", "README.md"],
        },
      },
      {
        id: "wire-all",
        title: "Phase 2 serial integration",
        instructions: "Wire src/index.ts and README.md",
        writes: ["src/index.ts", "README.md"],
        after: ["feat-a", "feat-b"],
        stage: 2,
        writeScope: { allow: ["src/index.ts", "README.md"] },
      },
    ];
    d.live.routing.planned = {
      action: "plan",
      tasks,
      reason: "",
      hotspots: ["src/index.ts", "README.md"],
    };

    const timeline: string[] = [];
    let activeStage1 = 0;
    let peakStage1 = 0;
    const workerCwds: Record<string, string> = {};
    const workerPrompts: Record<string, string> = {};

    // Barrier so Stage 1 tasks prove genuine concurrent execution in separate worktrees.
    let releaseStage1!: () => void;
    let arrivedStage1 = 0;
    const stage1Barrier = new Promise<void>((resolve) => {
      releaseStage1 = resolve;
    });

    d.engine.runner.worker = async (
      _live,
      workCwd,
      id,
      prompt,
      _readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      timeline.push(`start:${id}`);
      workerCwds[id] = workCwd;
      workerPrompts[id] = prompt;
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());
      const report = { status: "completed" as const, summary: `built ${id}` };

      if (id === "contracts") {
        writeRepoFile(
          workCwd,
          "src/contracts.ts",
          "export interface Item { id: string }\n",
        );
      } else if (id === "feat-a" || id === "feat-b") {
        activeStage1++;
        peakStage1 = Math.max(peakStage1, activeStage1);
        // Both Stage 1 detached worktrees MUST already have Stage 0's integrated contract file.
        expect(repo.gitAt(workCwd, "show", "HEAD:src/contracts.ts")).toContain(
          "interface Item",
        );
        arrivedStage1++;
        if (arrivedStage1 === 2) releaseStage1();
        await stage1Barrier;
        if (id === "feat-a") {
          writeRepoFile(
            workCwd,
            "src/a/mod.ts",
            'import type { Item } from "../contracts.ts";\nexport const itemA: Item = { id: "a" };\n',
          );
        } else {
          writeRepoFile(
            workCwd,
            "src/b/mod.ts",
            'import type { Item } from "../contracts.ts";\nexport const itemB: Item = { id: "b" };\n',
          );
        }
        activeStage1--;
      } else if (id === "wire-all") {
        // Stage 2 MUST run directly on the integration worktree with BOTH Stage 1 files present.
        expect(workCwd).toBe(d.cwd);
        expect(repo.gitAt(workCwd, "show", "HEAD:src/a/mod.ts")).toContain(
          'id: "a"',
        );
        expect(repo.gitAt(workCwd, "show", "HEAD:src/b/mod.ts")).toContain(
          'id: "b"',
        );
        writeRepoFile(
          workCwd,
          "src/index.ts",
          'export * from "./contracts.ts";\nexport * from "./a/mod.ts";\nexport * from "./b/mod.ts";\n',
        );
        writeRepoFile(workCwd, "README.md", "# Demo\nWired A and B.\n");
      }

      const reply = await check!(JSON.stringify(report), []);
      expect(reply).toBeNull();
      timeline.push(`end:${id}`);
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: "",
        output: "",
        truncated: false,
      };
      d.engine.runner.finishStep(d.live, step, result, undefined, report);
      return { result, step, report };
    };

    await d.engine.planner.assignments(d.live, d.cwd, d.proposal);

    // Phase 0 finished before ANY Phase 1 task started.
    expect(timeline.indexOf("end:contracts")).toBeLessThan(
      timeline.indexOf("start:feat-a"),
    );
    expect(timeline.indexOf("end:contracts")).toBeLessThan(
      timeline.indexOf("start:feat-b"),
    );
    // Phase 1 ran genuinely concurrently in two distinct detached worktrees.
    expect(peakStage1).toBe(2);
    expect(workerCwds["feat-a"]).not.toBe(d.cwd);
    expect(workerCwds["feat-b"]).not.toBe(d.cwd);
    expect(workerCwds["feat-a"]).not.toBe(workerCwds["feat-b"]);
    // Phase 2 started ONLY after BOTH Phase 1 tasks ended and ran directly on integration cwd.
    expect(timeline.indexOf("end:feat-a")).toBeLessThan(
      timeline.indexOf("start:wire-all"),
    );
    expect(timeline.indexOf("end:feat-b")).toBeLessThan(
      timeline.indexOf("start:wire-all"),
    );
    expect(workerCwds["wire-all"]).toBe(d.cwd);
    // Stage 1 prompts received Stage 0 diffstat; Stage 2 received both Stage 1 diffstats.
    expect(workerPrompts["feat-a"]).toContain("src/contracts.ts");
    expect(workerPrompts["wire-all"]).toContain("src/a/mod.ts");
    expect(workerPrompts["wire-all"]).toContain("src/b/mod.ts");
    // Integration-only check did NOT run in child worktrees, and DID run on integration cwd!
    const integrationCheckRuns = d.commands.filter((c) =>
      c.command.includes("./a/mod.ts"),
    );
    expect(integrationCheckRuns.length).toBeGreaterThanOrEqual(1);
    expect(integrationCheckRuns.every((c) => c.cwd === d.cwd)).toBe(true);
    expect(d.live.run.tasks?.map((t) => t.state)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
    ]);
  });

  it("keeps the active milestone and the last planning refusal in a long Epic without replaying the backlog", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    const d = repo.delivery("Route for wave 2");
    await d.create();
    const ledger = makeEpicLedger(d.id, d.base);
    ledger.contract.milestones = Array.from({ length: 28 }, (_, i) => ({
      id: `m${i + 1}`,
      title: `W${i + 1}`,
      acceptance: i === 1 ? "当前波次验收条件" : "后续目标".repeat(125),
    }));
    ledger.contract.spec = ledger.contract.milestones
      .map((m) => m.acceptance)
      .join("\n")
      .slice(0, 9000);
    ledger.currentWave = 1;
    ledger.waves = ledger.contract.milestones.map((m, i) => ({
      ...ledger.waves[0],
      index: i,
      milestoneIds: [m.id],
      status: i === 0 ? "done" : "pending",
      retries: i === 1 ? 1 : 0,
    }));
    d.live.epic = ledger;
    const last = d.engine.runner.step(
      d.live,
      "route-plan",
      "planning",
      randomUUID(),
    );
    last.status = "failed";
    last.text =
      "tasks[0].acceptance.redBaseline.expectedExitCode: integer 1–125";
    d.engine.runner.checkpoint(
      d.live,
      "wave-align-head",
      "owner prepared a new attempt",
    );
    let received = "";
    d.engine.runner.worker = async (
      live,
      _cwd,
      id,
      prompt,
      _ro,
      _version,
      _roots,
      kind,
    ) => {
      received = prompt;
      const step = d.engine.runner.step(live, id, kind, randomUUID());
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: JSON.stringify({
          tasks: [
            {
              id: "core",
              title: "Core",
              instructions: "Build",
              writes: ["src/core.ts"],
            },
          ],
        }),
        output: "",
        truncated: false,
      };
      d.engine.runner.finishStep(live, step, result);
      return { step, result, report: null };
    };
    await d.engine.planner.planRoute(d.live, d.cwd, d.proposal);
    const payload = JSON.parse(received.split("\n").at(-1)!);
    expect(payload.progressLedger).toMatchObject({
      currentWave: 1,
      activeMilestones: ["m2"],
      completedWaves: [0],
    });
    expect(payload.goalContract.milestones).toEqual([
      ledger.contract.milestones[1],
    ]);
    expect(payload.previousRefusal).toBe(last.text);
    expect(received).not.toContain("后续目标");
  });

  it("planRoute validates fresh-context 3-stage plans and refuses stage inversion or overlapping Stage 1 writeScopes", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    const d = repo.delivery("Route plan validation");
    await d.create();
    d.live.epic = makeEpicLedger(d.id, d.base, 2);

    const objections: (string | null)[] = [];
    let receivedPrompt = "";

    d.engine.runner.worker = async (
      _live,
      _cwd,
      id,
      prompt,
      readonly,
      _version,
      _roots,
      kind,
      _label,
      checkRoute,
    ) => {
      expect(readonly).toBe(true);
      expect(kind).toBe("planning");
      receivedPrompt = prompt;
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());

      // 1. Stage inversion: stage 0 depending on stage 1 -> refused.
      const inverted = JSON.stringify({
        tasks: [
          {
            id: "s0",
            title: "s0",
            instructions: "x",
            writes: ["src/a.ts"],
            after: ["s1"],
            stage: 0,
          },
          {
            id: "s1",
            title: "s1",
            instructions: "y",
            writes: ["src/b.ts"],
            after: [],
            stage: 1,
          },
        ],
      });
      objections.push((await checkRoute!(inverted, [])) as string | null);

      // 2. Overlapping Stage 1 parallel writeScopes -> refused.
      const overlapping = JSON.stringify({
        tasks: [
          {
            id: "p1",
            title: "p1",
            instructions: "x",
            writes: ["src/shared/a.ts"],
            after: [],
            stage: 1,
            writeScope: { allow: ["src/shared"] },
          },
          {
            id: "p2",
            title: "p2",
            instructions: "y",
            writes: ["src/shared/b.ts"],
            after: [],
            stage: 1,
            writeScope: { allow: ["src/shared/b.ts"] },
          },
        ],
      });
      objections.push((await checkRoute!(overlapping, [])) as string | null);
      const implicit = {
        tasks: ["p1", "p2"].map((id) => ({
          id,
          title: id,
          instructions: "work",
          writes: ["src/shared"],
        })),
      };
      expect(await checkRoute!(JSON.stringify(implicit), [])).toContain(
        "overlapping writeScope",
      );
      expect(
        await checkRoute!(
          JSON.stringify({
            hotspots: ["src/shared"],
            tasks: implicit.tasks.slice(0, 1),
          }),
          [],
        ),
      ).toContain("conflict");
      expect(
        await checkRoute!(
          JSON.stringify({
            tasks: [implicit.tasks[0], { ...implicit.tasks[1], after: ["p1"] }],
          }),
          [],
        ),
      ).toBeNull();

      // 3. Valid 3-stage plan with pairwise-disjoint Stage 1 writeScopes -> accepted!
      const valid = JSON.stringify({
        waveIndex: 0,
        milestones: ["M1"],
        hotspots: ["src/index.ts"],
        tasks: [
          {
            id: "p0",
            title: "contracts",
            instructions: "define contract",
            writes: ["src/contracts.ts"],
            after: [],
            stage: 0,
            writeScope: { allow: ["src/contracts.ts"] },
          },
          {
            id: "p1a",
            title: "module a",
            instructions: "impl a",
            writes: ["src/a"],
            after: ["p0"],
            stage: 1,
            writeScope: { allow: ["src/a"], denyHotspots: ["src/index.ts"] },
          },
          {
            id: "p1b",
            title: "module b",
            instructions: "impl b",
            writes: ["src/b"],
            after: ["p0"],
            stage: 1,
            writeScope: { allow: ["src/b"], denyHotspots: ["src/index.ts"] },
          },
          {
            id: "p2",
            title: "wire",
            instructions: "wire exports",
            writes: ["src/index.ts"],
            after: ["p1a", "p1b"],
            stage: 2,
            writeScope: { allow: ["src/index.ts"] },
          },
        ],
      });
      objections.push((await checkRoute!(valid, [])) as string | null);

      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: valid,
        output: "",
        truncated: false,
      };
      d.engine.runner.finishStep(d.live, step, result);
      return { result, step, report: null };
    };

    await d.engine.planner.planRoute(d.live, d.cwd, d.proposal);
    expect(receivedPrompt).toContain("goalContract");
    expect(receivedPrompt).toContain("progressLedger");
    expect(receivedPrompt).toContain(d.base);
    expect(objections[0]).toContain("cannot depend on later stage");
    expect(objections[1]).toContain("overlapping writeScope");
    expect(objections[2]).toBeNull();
    expect(d.live.routing.planned?.tasks.map((t) => t.stage)).toEqual([
      0, 1, 1, 2,
    ]);
  });
});
