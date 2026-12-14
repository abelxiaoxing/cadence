/** Owner-observed handoff, deterministic failure triage and knowledge signals. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import { recoveryInstructions } from "../src/service/workflow-controller.ts";
import { implementationReport } from "../src/service/workflow-report.ts";
import {
  extractLocalizedFailurePaths,
  triageCheckFailure,
} from "../src/service/workflow-triage.ts";
import { WorkflowKnowledge } from "../src/service/workflows/knowledge.ts";
import type { Live } from "../src/service/workflows/types.ts";
import {
  prepareReportArguments,
  RECOVERY_PARAMETERS,
} from "../src/worker-toolkit.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const temps: string[] = [];
const makeTempRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-evidence-"));
  temps.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  return dir;
};

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("cause-based failure triage and deterministic-first scheduling", () => {
  it("does not implicate Biome info and warnings in an unrelated formatting failure", () => {
    const notes =
      "src/other.ts:19:6 lint/style/useTemplate  FIXABLE  ━━━━━\n\n  i Prefer a template.\n\nsrc/theme.css:2:9 lint/style/noDescendingSpecificity ━━━━━\n\n  ! Selector order.\n";
    expect(
      extractLocalizedFailurePaths(notes + "Found 2 errors.\n", "/repo"),
    ).toEqual([]);
    expect(
      extractLocalizedFailurePaths(
        notes +
          "test/scroll.test.tsx format ━━━━━\n\n  × Formatter would have printed the following content:\n",
        "/repo",
      ),
    ).toEqual(["test/scroll.test.tsx"]);
  });
  it("uses the same blocking diagnostics for repair scope, including warning-as-error policies", () => {
    const warning = "src/warn.ts:3:4: warning: legacy API";
    const output = [
      "[info] src/extra.ts:2:1 unrelated",
      warning,
      "src/main.ts:1:2: error: bad result",
    ].join("\n");
    const triage = (command: string) =>
      triageCheckFailure({
        verdict: "heavy-failed",
        failedChecks: [
          { name: "lint", status: "failed", exitCode: 1, output, command },
        ],
        candidateScope: ["src/main.ts"],
        cwd: "/repo",
      });
    expect(triage("lint")).toMatchObject({
      route: "direct-repair",
      inScope: ["src/main.ts"],
      outOfScope: [],
    });
    expect(triage("lint --error-on-warnings")).toMatchObject({
      route: "diagnose",
      outOfScope: ["src/warn.ts"],
    });
    expect(
      extractLocalizedFailurePaths(
        "src/important.ts:2:3 lint/style/useTemplate ━━━━━\n\n  ! Too many warnings.\nFound 1 warning.",
        "/repo",
      ),
    ).toEqual(["src/important.ts"]);
  });
  it("keeps ESLint file headings with their blocking rows only", () => {
    const output =
      "/repo/test/other.ts\n   1:4  warning  Unrelated   sample\n\n/repo/src/a.ts\n   3:6  error    Bad import  sample\n\n✖ 2 problems (1 error, 1 warning)";
    expect(extractLocalizedFailurePaths(output, "/repo")).toEqual(["src/a.ts"]);
    expect(
      extractLocalizedFailurePaths(output, "/repo", "eslint --max-warnings 0"),
    ).toEqual(["src/a.ts", "test/other.ts"]);
  });
  it("routes localized in-scope heavy check failures to direct repair and escalates out-of-scope or unsettled failures to diagnosis", () => {
    const cwd = "/repo";
    const tsOutput =
      "web/src/layout/StatusItem.tsx(42,11): error TS2322: Type 'null' is not assignable to type 'string'.\n" +
      "web/src/client/latency.ts:18:5 lint/style/useConst: Use const.\n";
    expect(extractLocalizedFailurePaths(tsOutput, cwd)).toEqual([
      "web/src/client/latency.ts",
      "web/src/layout/StatusItem.tsx",
    ]);

    const inScope = triageCheckFailure({
      verdict: "heavy-failed",
      failedChecks: [
        { name: "verify", status: "failed", exitCode: 1, output: tsOutput },
      ],
      candidateScope: [
        "web/src/layout/StatusItem.tsx",
        "web/src/client/latency.ts",
      ],
      cwd,
    });
    expect(inScope.route).toBe("direct-repair");
    expect(inScope.reason).toBe("localized-in-scope");
    expect(inScope.inScope).toEqual([
      "web/src/client/latency.ts",
      "web/src/layout/StatusItem.tsx",
    ]);

    // Out-of-scope file implicated -> diagnose (needs scope revision or root-cause analysis).
    const outOfScope = triageCheckFailure({
      verdict: "heavy-failed",
      failedChecks: [
        {
          name: "verify",
          status: "failed",
          exitCode: 1,
          output:
            "src/service/http.ts(10,2): error TS2345: Argument of type 'string' is not assignable.\n",
        },
      ],
      candidateScope: ["web/src/layout/StatusItem.tsx"],
      cwd,
    });
    expect(outOfScope.route).toBe("diagnose");
    expect(outOfScope.reason).toBe("out-of-scope-implicated");
    expect(outOfScope.outOfScope).toEqual(["src/service/http.ts"]);

    // Timeout / unsettled exit -> diagnose.
    const timedOut = triageCheckFailure({
      verdict: "fast-failed",
      failedChecks: [
        { name: "unit", status: "timeout", exitCode: null, output: tsOutput },
      ],
      candidateScope: [
        "web/src/layout/StatusItem.tsx",
        "web/src/client/latency.ts",
      ],
      cwd,
    });
    expect(timedOut.route).toBe("diagnose");
    expect(timedOut.reason).toBe("unsettled-or-timeout");

    // Heavy check with unlocalized failure output -> diagnose.
    const unlocalizedHeavy = triageCheckFailure({
      verdict: "heavy-failed",
      failedChecks: [
        {
          name: "verify",
          status: "failed",
          exitCode: 1,
          output: "Process exited with code 1\n",
        },
      ],
      candidateScope: ["web/src/layout/StatusItem.tsx"],
      cwd,
    });
    expect(unlocalizedHeavy.route).toBe("diagnose");
    expect(unlocalizedHeavy.reason).toBe("heavy-unlocalized");

    // Fast check with unlocalized failure stays direct-repair.
    const unlocalizedFast = triageCheckFailure({
      verdict: "fast-failed",
      failedChecks: [
        {
          name: "unit",
          status: "failed",
          exitCode: 1,
          output: "AssertionError: expected 1 to be 2\n",
        },
      ],
      candidateScope: ["web/src/layout/StatusItem.tsx"],
      cwd,
    });
    expect(unlocalizedFast.route).toBe("direct-repair");
    expect(unlocalizedFast.reason).toBe("fast-default");
  });
});

describe("zero-signal project knowledge fast-path", () => {
  it("skips spawning a curator worker when managed store is clean and no curation signal exists, and runs it when a signal appears", async () => {
    const dir = makeTempRepo();
    mkdirSync(join(dir, ".cadence/knowledge"), { recursive: true });
    writeFileSync(
      join(dir, "src/a.ts"),
      "export const keptSymbol = 1;\n",
      "utf8",
    );
    writeFileSync(
      join(dir, ".cadence/project.md"),
      "# Project\n\n- `src/a.ts` -> `.cadence/knowledge/a.md`\n",
      "utf8",
    );
    writeFileSync(
      join(dir, ".cadence/knowledge/a.md"),
      "# A\n\n- `src/a.ts#keptSymbol` keeps invariant.\n",
      "utf8",
    );

    const runLearn = async (
      overrides: { revision?: number; documents?: string[] } = {},
    ) => {
      let workerCalls = 0;
      const p = plan();
      p.delivery = "local-merge";
      p.documents = overrides.documents ?? [];
      const proposal = {
        id: randomUUID(),
        epoch: randomUUID(),
        cwd: dir,
        checkoutRoot: dir,
        digest: "a".repeat(64),
        observation: "b".repeat(64),
        plan: p,
      } as unknown as WorkflowProposal;
      const live = {
        abort: new AbortController(),
        delivered: new Set<string>(["src/a.ts"]),
        notes: [] as string[],
        ...livePhases({ knowledge: { managed: true } }),
        run: {
          id: randomUUID(),
          epoch: proposal.epoch,
          steps: [],
          revision: overrides.revision ?? 0,
          phase: "verifying",
        },
        proposal,
      } as unknown as Live;
      const records = new Map<string, string>();
      const stack = createWorkflowStack({
        cwd: dir,
        root: resolve(dir, ".state"),
        o: {
          owner: { state: "idle", lease: { assert() {} }, quarantine() {} },
          secrets: () => [],
          coordination: {
            files: {
              read: (path: string) =>
                records.has(path)
                  ? { bytes: Buffer.from(records.get(path)!) }
                  : undefined,
              create: (path: string, body: string) => {
                records.set(path, body);
                return { bytes: Buffer.from(body) };
              },
              replace: (path: string, _expected: unknown, body: string) => {
                records.set(path, body);
                return { bytes: Buffer.from(body) };
              },
            },
          },
        },
      });
      stack.store.save = () => {};
      stack.runner.worker = async () => {
        workerCalls++;
        return {
          result: {
            outcome: "completed",
            closed: true,
            exitCode: 0,
            signal: null,
            durationMs: 0,
            text: '{"status":"completed","summary":"checked"}',
            output: "",
            truncated: false,
          },
          step: {
            id: "k-1",
            name: "project-knowledge",
            kind: "knowledge",
            status: "completed",
            exitCode: 0,
            text: "",
            truncated: false,
          },
          report: { status: "completed", summary: "checked" },
        };
      };
      stack.verifier.runAssignment = async (_live, _cwd, _p, _stage, life) => {
        await life.initial();
      };
      const knowledge = new WorkflowKnowledge(stack.store, stack.runner);
      await knowledge.learn(live, dir, proposal, stack.verifier);
      return {
        workerCalls,
        done: live.knowledge.done,
        wrote: live.knowledge.wrote,
      };
    };

    // Clean store + zero revision + zero documents + zero findings -> skips curator worker!
    const skipped = await runLearn();
    expect(skipped).toEqual({ workerCalls: 0, done: true, wrote: false });

    expect((await runLearn({ revision: 1 })).workerCalls).toBe(0);
    const withSignal = await runLearn({ documents: ["guide.md"] });
    expect(withSignal.workerCalls).toBe(1);
    expect(withSignal.done).toBe(true);
  });
});

describe("end-to-end producer -> consumer evidence handoff and localized heavy triage", () => {
  it("passes only actual changed paths and summaries to a localized heavy repair without diagnosis", async () => {
    const dir = makeTempRepo();
    const stateRoot = resolve(dir, ".state");
    writeFileSync(
      join(dir, "src/unchanged.ts"),
      "export const UNCHANGED = 1;\n",
      "utf8",
    );
    writeFileSync(join(dir, "src/a.ts"), "export const value = 0;\n", "utf8");

    const p = plan();
    p.acceptanceKind = "command";
    p.delivery = "working-copy";
    p.checks = [
      { name: "probe", command: "probe" },
      { name: "verify", command: "bun run verify", tier: "heavy" },
    ];
    const runId = randomUUID();
    const proposal = {
      id: randomUUID(),
      epoch: randomUUID(),
      cwd: dir,
      checkoutRoot: dir,
      digest: "e".repeat(64),
      observation: "f".repeat(64),
      plan: p,
    } as unknown as WorkflowProposal;
    const live = {
      abort: new AbortController(),
      delivered: new Set<string>(),
      notes: [] as string[],
      proposal,
      environment: { forWorkspace: () => ({ TMPDIR: process.env.TMPDIR }) },
      execution: {
        cwd: dir,
        checkoutRoot: dir,
        model: null,
        version: {
          epoch: proposal.epoch,
          accessGeneration: 1,
          configRev: 1,
          catalogId: randomUUID(),
        },
      },
      ...livePhases(),
      run: {
        id: runId,
        epoch: proposal.epoch,
        goal: p.goal,
        status: "running",
        phase: "planning",
        steps: [],
        revision: 0,
        notice: "",
        mergedCommit: null,
        humanReviewed: false,
      },
    } as unknown as Live;

    const records = new Map<string, string>();
    const stack = createWorkflowStack({
      cwd: dir,
      root: stateRoot,
      active: new Map([[runId, live]]),
      o: {
        owner: { state: "idle", lease: { assert() {} }, quarantine() {} },
        secrets: () => [],
        coordination: {
          directory: dir,
          store: { root: dir },
          files: {
            read: (path: string) =>
              records.has(path)
                ? { bytes: Buffer.from(records.get(path)!) }
                : undefined,
            create: (path: string, body: string) => {
              records.set(path, body);
              return { bytes: Buffer.from(body) };
            },
            replace: (path: string, _expected: unknown, body: string) => {
              records.set(path, body);
              return { bytes: Buffer.from(body) };
            },
          },
        },
      },
    });
    stack.store.save = () => {};

    const promptsByKind: { kind: string; name: string; prompt: string }[] = [];
    let heavyChecks = 0;

    let repairs = 0;

    stack.runner.run = async (_live, _cwd, operation) => {
      if (
        "check" in operation &&
        operation.check.command === "bun run verify"
      ) {
        heavyChecks++;
        if (heavyChecks === 1) {
          return {
            outcome: "failed",
            closed: true,
            exitCode: 1,
            signal: null,
            durationMs: 1200,
            text: "",
            output:
              "src/a.ts(2,1): error TS2322: Type 'string' is not assignable to type 'number'.\n",
            truncated: false,
          };
        }
        return {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 900,
          text: "",
          output: "verify passed\n",
          truncated: false,
        };
      }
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
    };

    stack.runner.worker = async (
      wLive,
      _cwd,
      name,
      prompt,
      _readonly,
      _model,
      _roots,
      kind,
      stepLabel,
    ) => {
      const k = kind ?? "implementation";
      promptsByKind.push({ kind: k, name: stepLabel ?? name, prompt });
      const step = stack.runner.step(wLive, stepLabel ?? name, k, randomUUID());
      let text = "";
      let report: {
        status: "completed" | "partial" | "blocked";
        summary: string;
      } | null = null;

      if (k === "planning") {
        text = JSON.stringify({
          tasks: [
            {
              id: "feat-1",
              title: "Update value",
              instructions: "Update src/a.ts cleanly",
              writes: ["src/a.ts"],
              after: [],
              reads: [],
            },
          ],
          required: [null, "feat-1"].map((task) => ({
            task,
            check: "probe",
            inputs: [],
            expectation: "export value",
          })),
          documents: [],
        });
      } else if (k === "implementation" && !name.startsWith("repair-")) {
        writeFileSync(
          join(dir, "src/a.ts"),
          'export const value: number = "bad";\n',
          "utf8",
        );
        report = {
          status: "completed",
          summary: "Initial edit to src/a.ts",
        };
        text = JSON.stringify(report);
      } else if (k === "implementation" && name.startsWith("repair-")) {
        repairs++;
        writeFileSync(
          join(dir, "src/a.ts"),
          repairs === 1
            ? "export const value: number = 1;\n"
            : "export const value: number = 2;\n",
          "utf8",
        );
        report = {
          status: "completed",
          summary:
            repairs === 1
              ? "Fixed TS2322 type error in src/a.ts"
              : "Fixed review blocker to return 2",
        };
        text = JSON.stringify(report);
      } else {
        throw new Error(`Unexpected worker kind: ${k}`);
      }

      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 5,
        text,
        output: "",
        truncated: false,
      };
      stack.runner.finishStep(wLive, step, result);
      return { result, step, report };
    };

    await stack.planner.planRoute(live, dir, proposal);
    const { prepareAcceptance } = await import(
      "../src/service/workflows/acceptance.ts"
    );
    await prepareAcceptance(stack.store, stack.verifier, live, dir, proposal);
    await stack.planner.assignments(live, dir, proposal);
    await stack.verifier.verifyAndRepair(live, dir, proposal);
    expect(promptsByKind.filter((x) => x.kind === "diagnosis")).toHaveLength(0);
    expect(heavyChecks).toBe(2);
    expect(repairs).toBe(1);
    expect(promptsByKind.some((x) => x.kind === "review")).toBe(false);

    // No speculative behavioral claims accompany the assignment.
    const implPrompt = promptsByKind.find(
      (x) => x.kind === "implementation" && !x.name.startsWith("repair-"),
    )!.prompt;
    expect(implPrompt).not.toContain("Structured evidence handoff");
    expect(implPrompt).toContain("src/a.ts");
    expect(implPrompt).not.toContain("src/unchanged.ts");

    // Direct check repair for localized heavy failure received owner context + localized path + evidence.
    const repairPrompts = promptsByKind.filter(
      (x) => x.kind === "implementation" && x.name.startsWith("repair-"),
    );
    expect(repairPrompts[0].prompt).toContain(
      "Localized failing file(s) inside approved scope: src/a.ts",
    );
    expect(repairPrompts[0].prompt).toContain(
      "Implementation owner work context",
    );
    expect(repairPrompts[0].prompt).toContain("Initial edit to src/a.ts");

    expect(records.has(stack.store.path(runId, "evidence.json"))).toBe(false);

    const persistedOwner = JSON.parse(
      records.get(stack.store.path(runId, "owner-context.json"))!,
    ) as { entries: Array<{ summary: string; files: string[] }> };
    expect(persistedOwner.entries[0].files).toEqual(["src/a.ts"]);
    expect(persistedOwner.entries.map((e) => e.summary)).toEqual([
      "Initial edit to src/a.ts",
      "Fixed TS2322 type error in src/a.ts",
    ]);
  });

  it("instructs diagnosis to coalesce sequential recovery work into one owner and preserves multiple repair entries in owner-context", () => {
    expect(recoveryInstructions()).toContain(
      "All items in work run sequentially",
    );
    expect(recoveryInstructions()).toContain(
      "Default to ONE cohesive work item",
    );
    expect(
      (RECOVERY_PARAMETERS.properties.work as { description?: string })
        .description,
    ).toContain("default to ONE cohesive item");

    const dir = makeTempRepo();
    const stack = createWorkflowStack({
      cwd: dir,
      root: resolve(dir, ".state"),
      o: {
        owner: { state: "idle", lease: { assert() {} }, quarantine() {} },
        secrets: () => [],
      },
    });
    const live = {
      abort: new AbortController(),
      delivered: new Set<string>(),
      notes: [] as string[],
      ...livePhases(),
      run: { id: "" },
    } as unknown as Live;

    stack.store.recordOwnerWork(live, {
      taskId: "feat-1",
      title: "Feature",
      summary: "First pass",
      files: ["src/a.ts"],
      stepId: "feat-1-1",
    });
    // Named assignment updates in place on continuation.
    stack.store.recordOwnerWork(live, {
      taskId: "feat-1",
      title: "Feature",
      summary: "Final pass",
      files: ["src/a.ts"],
      stepId: "feat-1-2",
    });
    // Multiple repair items sharing the same revision taskId ("repair-1") accumulate without clobbering.
    stack.store.recordOwnerWork(live, {
      taskId: "repair-1",
      title: "Repair code",
      summary: "Updated WorkspaceNotice",
      files: ["web/src/WorkspaceNotice.tsx"],
      stepId: "repair-1-a",
    });
    stack.store.recordOwnerWork(live, {
      taskId: "repair-1",
      title: "Repair tests",
      summary: "Added negative FolderSetup test",
      files: ["test/web/workbench.test.tsx"],
      stepId: "repair-1-b",
    });
    expect(live.routing.ownerContext?.map((e) => e.summary)).toEqual([
      "Final pass",
      "Updated WorkspaceNotice",
      "Added negative FolderSetup test",
    ]);
  });
});
