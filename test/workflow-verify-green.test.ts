import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OwnerFeedback } from "../src/route-session.ts";
import {
  decodeWorkflowPlan,
  effectiveVerificationMode,
  readableWorkflowPlan,
  type WorkflowProposal,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import {
  AcceptanceInputError,
  executableTestPath,
} from "../src/service/workflow-acceptance.ts";
import { prepareVerifyGreenCandidate } from "../src/service/workflows/acceptance.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "cadence-verify-green-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("verify-green contract and candidate validation", () => {
  it("defaults new plans to verify-green while preserving historical semantics when omitted", () => {
    const fresh = workflowPlanInput(plan());
    expect(fresh.verificationMode).toBe("verify-green");
    expect(effectiveVerificationMode(fresh)).toBe("verify-green");
    expect(readableWorkflowPlan(fresh)).toContain(
      "Verification mode: verify-green",
    );

    const strict = workflowPlanInput({
      ...plan(),
      verificationMode: "red-green",
    });
    expect(strict.verificationMode).toBe("red-green");
    expect(effectiveVerificationMode(strict)).toBe("red-green");
    expect(readableWorkflowPlan(strict)).toContain(
      "Verification mode: red-green",
    );

    // Historical stored plans without verificationMode keep original semantics.
    const historicalBehavior = decodeWorkflowPlan(plan());
    expect(historicalBehavior.verificationMode).toBeUndefined();
    expect(effectiveVerificationMode(historicalBehavior)).toBe("red-green");

    const historicalCommand = decodeWorkflowPlan({
      ...plan(),
      acceptanceKind: "command",
    });
    expect(historicalCommand.verificationMode).toBeUndefined();
    expect(effectiveVerificationMode(historicalCommand)).toBe("verify-green");

    const historicalPreserve = decodeWorkflowPlan({
      ...plan(),
      acceptanceKind: "preserve",
    });
    expect(effectiveVerificationMode(historicalPreserve)).toBe("verify-green");
  });

  it("distinguishes executable test modules from test helpers and fixtures", () => {
    for (const p of [
      "test/foo.test.ts",
      "test/web/workflow.test.tsx",
      "tests/test_api.py",
      "src/service/bar_test.go",
      "test/helpers/helper.test.ts",
    ])
      expect(executableTestPath(p), p).toBe(true);

    for (const p of [
      "test/helpers/delivery-engine.ts",
      "test/helpers/mock-server.ts",
      "test/fixtures/data.json",
      "tests/__mocks__/client.ts",
      "src/service/workflows.ts",
    ])
      expect(executableTestPath(p), p).toBe(false);
  });

  it("validates declared executable tests, guards helpers against focus/skip and empty files, and pins only declared tests", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(join(cwd, "test/helpers"), { recursive: true });
    mkdirSync(join(cwd, "test/fixtures"), { recursive: true });
    writeFileSync(join(cwd, "src/feature.ts"), "export const ok = true;\n");
    writeFileSync(
      join(cwd, "test/helpers/mock.ts"),
      "export const mockValue = 1;\n",
    );
    writeFileSync(join(cwd, "test/fixtures/sample.json"), '{"ok":true}\n');
    writeFileSync(
      join(cwd, "test/feature.test.ts"),
      'import { expect, it } from "vitest";\nit("works", () => expect(1).toBe(1));\n',
    );
    const changed = [
      "src/feature.ts",
      "test/helpers/mock.ts",
      "test/fixtures/sample.json",
      "test/feature.test.ts",
    ];

    const prepared = await prepareVerifyGreenCandidate(
      cwd,
      ["test/feature.test.ts"],
      changed,
      false,
      [],
    );
    expect(prepared.tests).toEqual(["test/feature.test.ts"]);
    expect(Object.keys(prepared.frozenFiles)).toEqual(["test/feature.test.ts"]);

    // Helper-only changes with omitted tests succeed with empty frozenFiles (no exit 126).
    const helperOnly = await prepareVerifyGreenCandidate(
      cwd,
      undefined,
      ["src/feature.ts", "test/helpers/mock.ts", "test/fixtures/sample.json"],
      false,
      [],
    );
    expect(helperOnly).toEqual({ tests: [], frozenFiles: {} });

    // Listing a helper or fixture as an executable test is refused with warm feedback.
    await expect(
      prepareVerifyGreenCandidate(
        cwd,
        ["test/helpers/mock.ts"],
        changed,
        false,
        [],
      ),
    ).rejects.toThrow(AcceptanceInputError);
    await expect(
      prepareVerifyGreenCandidate(
        cwd,
        ["test/fixtures/sample.json"],
        changed,
        false,
        [],
      ),
    ).rejects.toThrow(AcceptanceInputError);

    // Focus/skip markers in either declared tests or changed helpers are refused.
    writeFileSync(
      join(cwd, "test/feature.test.ts"),
      'it.only("works", () => {});\n',
    );
    await expect(
      prepareVerifyGreenCandidate(
        cwd,
        ["test/feature.test.ts"],
        changed,
        false,
        [],
      ),
    ).rejects.toThrow(/focus\/skip/i);

    writeFileSync(
      join(cwd, "test/feature.test.ts"),
      'it("works", () => {});\n',
    );
    writeFileSync(join(cwd, "test/helpers/mock.ts"), "   \n");
    await expect(
      prepareVerifyGreenCandidate(
        cwd,
        ["test/feature.test.ts"],
        changed,
        false,
        [],
      ),
    ).rejects.toThrow(/cannot be empty/i);
  });

  type Completion = { status: "completed"; summary: string; tests?: string[] };
  async function verify(
    rounds: (
      cwd: string,
      live: Live,
      submit: (report: Completion) => Promise<OwnerFeedback>,
    ) => Promise<void>,
  ) {
    const cwd = tempDir();
    const proposal = {
      digest: "a".repeat(64),
      plan: {
        ...plan(),
        parallel: true,
        delivery: "working-copy",
        acceptanceKind: "behavior",
        verificationMode: "verify-green",
        testFile: ["python3", "{file}"],
        checks: [{ name: "gate", command: "test -s manual.md", tier: "heavy" }],
      },
    } as WorkflowProposal;
    const live = {
      execution: { cwd, checkoutRoot: cwd },
      run: {
        id: randomUUID(),
        epoch: randomUUID(),
        status: "running",
        steps: [],
        revision: 0,
      },
      abort: new AbortController(),
      delivered: new Set<string>(),
      notes: [],
      proposal,
      ...livePhases(),
    } as unknown as Live;
    const { workflows, store, runner, planner } = createWorkflowStack({
      cwd,
      root: cwd,
      o: { owner: { state: "idle" }, secrets: () => [] },
    });
    store.save = () => {};
    store.write = () => ({}) as never;
    store.persist = () => {};
    store.assertRunning = () => live.abort.signal.throwIfAborted();
    store.writePrivateReport = vi.fn();
    planner.planRoute = vi.fn();
    runner.evidence = () => "";
    const commands: string[] = [];
    runner.run = async (_l, tree, operation) => {
      if (!("check" in operation)) throw Error("unexpected git mutation");
      const [exe, ...args] = operation.argv ?? [
        "sh",
        "-c",
        operation.check.command,
      ];
      commands.push(exe);
      const done = spawnSync(exe, args, {
        cwd: tree,
        encoding: "utf8",
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      return {
        outcome: done.status === 0 ? "completed" : "failed",
        closed: true,
        exitCode: done.status,
        signal: done.signal,
        text: "",
        output: done.stderr || "",
        durationMs: 1,
        truncated: false,
      };
    };

    runner.worker = async (
      _live,
      _cwd,
      id,
      _prompt,
      _readonly,
      _model,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = runner.step(live, id, kind, randomUUID());
      let lastReport: Completion = { status: "completed", summary: "done" };
      await rounds(cwd, live, async (report) => {
        lastReport = report;
        return check!(JSON.stringify(report), []);
      });
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        text: "",
        output: "",
        durationMs: 0,
        truncated: false,
      };
      runner.finishStep(live, step, result, undefined, lastReport);
      return { step, result, report: lastReport };
    };

    await workflows.implement(live, proposal);
    return { commands, live };
  }
  const feedbackText = (reply: OwnerFeedback) =>
    typeof reply === "string" ? reply : reply?.prompt;

  it("retains previously declared failing verify-green test obligation across warm repairs even when omitted or emptied", async () => {
    const { commands, live } = await verify(async (cwd, _live, submit) => {
      writeFileSync(join(cwd, "test_api.py"), "assert False, 'never green'\n");
      writeFileSync(join(cwd, "manual.md"), "first");
      const first = await submit({
        status: "completed",
        summary: "round 1",
        tests: ["test_api.py"],
      });
      expect(feedbackText(first)).toContain("failed");

      // Round 2: edit unrelated file and omit tests -> failing test_api.py must still run!
      writeFileSync(join(cwd, "manual.md"), "second");
      const omittedReply = await submit({
        status: "completed",
        summary: "round 2",
      });
      expect(feedbackText(omittedReply)).toContain("failed");

      // Round 3: fix test_api.py; even if tests is omitted, retained test runs & passes.
      writeFileSync(
        join(cwd, "test_api.py"),
        "assert open('manual.md').read() == 'second'\n",
      );
      const finalReply = await submit({
        status: "completed",
        summary: "round 3",
      });
      expect(finalReply).toBeNull();
    });
    expect(commands.filter((c) => c === "python3")).toHaveLength(3);
    expect(live.run.verification?.testFileCount).toBe(1);
  });

  it.each([false, true])(
    "refuses deleting a previously declared test without replacement (another test survives: %s)",
    async (survives) => {
      const remaining = survives ? ["test_other.py"] : [];
      const { live } = await verify(async (cwd, live, submit) => {
        for (const file of remaining)
          writeFileSync(join(cwd, file), "assert True\n");
        writeFileSync(join(cwd, "test_api.py"), "assert False\n");
        writeFileSync(join(cwd, "manual.md"), "ok");
        expect(
          feedbackText(
            await submit({
              status: "completed",
              summary: "round 1",
              tests: ["test_api.py", ...remaining],
            }),
          ),
        ).toContain("failed");

        expect(live.routing.acceptance).toMatchObject({
          tests: ["test_api.py", ...remaining],
          frozenFiles: {},
        });
        // Passing tests: [] cannot drop test_api.py
        writeFileSync(join(cwd, "manual.md"), "ok2");
        expect(
          feedbackText(
            await submit({
              status: "completed",
              summary: "round 2",
              tests: [],
            }),
          ),
        ).toContain("failed");

        // Deleting test_api.py without replacement is refused, and replacing it with test_api_v2.py passes
        unlinkSync(join(cwd, "test_api.py"));
        const deleted = await submit({
          status: "completed",
          summary: "round 3",
        });
        expect(feedbackText(deleted)).toContain("removed without replacement");

        writeFileSync(join(cwd, "test_api_v2.py"), "assert True\n");
        expect(
          await submit({
            status: "completed",
            summary: "round 4",
            tests: ["test_api_v2.py"],
          }),
        ).toBeNull();
      });
      expect(live.run.verification?.testFileCount).toBe(1 + remaining.length);
      expect(live.routing.acceptance?.tests).toEqual([
        "test_api_v2.py",
        ...remaining,
      ]);
    },
  );

  it("tracks the replacement rather than the deleted name if verification fails again", async () => {
    const { live, commands } = await verify(async (cwd, live, submit) => {
      writeFileSync(join(cwd, "manual.md"), "ok");
      const old = "test_old.py",
        replacement = "test_new.py";
      const submitTests = (path: string) =>
        submit({ status: "completed", summary: path, tests: [path] });
      writeFileSync(join(cwd, old), "assert False\n");
      expect(feedbackText(await submitTests(old))).toContain("failed");
      unlinkSync(join(cwd, old));
      writeFileSync(join(cwd, replacement), "assert False\n");
      expect(feedbackText(await submitTests(replacement))).toContain("failed");
      expect(live.routing.acceptance?.tests).toEqual([replacement]);
      expect(live.routing.acceptance?.frozenFiles).toEqual({});
      writeFileSync(join(cwd, replacement), "assert True\n");
      expect(
        await submit({ status: "completed", summary: "repaired" }),
      ).toBeNull();
    });
    expect(commands).toEqual(["python3", "python3", "python3", "sh"]);
    expect(live.run.verification?.testFileCount).toBe(1);
  });
});
