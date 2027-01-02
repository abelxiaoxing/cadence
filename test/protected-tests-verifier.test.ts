import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OwnerFeedback } from "../src/route-session.ts";
import {
  type AcceptanceSpec,
  buildGoalContract,
  EPIC_SCHEMA,
  type EpicLedgerV1,
} from "../src/service/contracts/epic.ts";
import type { WorkflowTask } from "../src/service/contracts/workflow.ts";
import { prepareCandidate } from "../src/service/workflows/acceptance.ts";
import { VerifierEscalation } from "../src/service/workflows/independent-verifier.ts";
import {
  evaluateGreenCriteria,
  fingerprintTestContent,
  handleSpecDispute,
  lockProtectedTests,
  ProtectedTestTamperError,
  runnerCommandExecutor,
  runRedBaseline,
  SpecDisputeEscalation,
  verifyProtectedTests,
} from "../src/service/workflows/protected-tests.ts";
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
  maxVerifierRepairs = 2,
): EpicLedgerV1 {
  const contract = buildGoalContract({
    goal: "Implement safe sum helper with protected tests and independent verification",
    spec: [
      "# Milestones",
      "- M1: Implement sum(a, b) with edge-case handling",
      "# Non-Goals",
      "- Do not add external dependencies",
      "# Acceptance Criteria",
      "- Protected test suite passes without weakening",
    ].join("\n"),
    delivery: "local-merge",
    targetBranch: "main",
    limits: { maxWaves: 2, maxParallel: 2, maxVerifierRepairs },
  });
  return {
    schema: EPIC_SCHEMA,
    epicId: "epic-verifier-test",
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

describe("Scenario 5: Red/Green acceptance, protectedTestPaths guard, spec_dispute, and Independent Verifier", () => {
  it("runs Red baseline before edits and evaluates Green criteria including outputAssertions", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(
      repo.root,
      "src/sum.mjs",
      "export function sum(a, b) { return 0; }\n",
    );
    writeRepoFile(
      repo.root,
      "test/sum-check.mjs",
      [
        'import { sum } from "../src/sum.mjs";',
        "const actual = sum(2, 3);",
        "if (actual !== 5) {",
        '  console.error("FAIL expected 5 got " + actual);',
        "  process.exit(1);",
        "}",
        'console.log("PASS sum(2,3)=5");',
      ].join("\n"),
    );

    const spec: AcceptanceSpec = {
      redBaseline: {
        description: "sum(2, 3) fails before implementation",
        command: ["node", "test/sum-check.mjs"],
        outputAssertions: { mustMatch: ["FAIL expected 5 got 0"] },
      },
      greenCriteria: {
        description: "sum(2, 3) returns 5 and prints PASS",
        command: "node test/sum-check.mjs",
        outputAssertions: {
          mustMatch: ["PASS sum\\(2,3\\)=5"],
          mustNotMatch: ["FAIL|SKIPPED"],
        },
      },
    };

    // Before edits: red baseline confirms failure.
    const red = await runRedBaseline(repo.root, spec);
    expect(red.status).toBe("confirmed-red");
    expect(red.observed).toBe("failed");
    expect(red.exitCode).toBe(1);

    // Exit 0 with wrong output is STILL rejected by outputAssertions (no exit-0 false pass!).
    const falsePass = await evaluateGreenCriteria(repo.root, {
      greenCriteria: {
        description: "must print PASS",
        command: "node -e \"console.log('SKIPPED everything')\"",
        outputAssertions: {
          mustMatch: ["PASS"],
          mustNotMatch: ["SKIPPED"],
        },
      },
    });
    expect(falsePass.ok).toBe(false);
    expect(falsePass.exitCode).toBe(0);
    expect(falsePass.failures).toEqual([
      "Missing required output pattern: /PASS/",
      "Matched forbidden output pattern: /SKIPPED/",
    ]);

    // After implementing sum(a, b): green criteria passes!
    writeRepoFile(
      repo.root,
      "src/sum.mjs",
      "export function sum(a, b) { return a + b; }\n",
    );
    const green = await evaluateGreenCriteria(repo.root, spec);
    expect(green.ok).toBe(true);
    expect(green.exitCode).toBe(0);
    expect(green.failures).toEqual([]);

    // Red baseline on an already-passing implementation flags unexpected-green.
    const unexpectedGreen = await runRedBaseline(repo.root, spec);
    expect(unexpectedGreen.status).toBe("unexpected-green");
  });

  it("marks only a matching argv failure as expected, even when a launcher echoes the marker", async () => {
    const repo = repository();
    homes.push(repo.home);
    const d = repo.delivery("Inspect baseline evidence");
    await d.create();
    const execute = runnerCommandExecutor(
      d.engine.store,
      d.engine.runner,
      d.live,
      d.cwd,
    );
    const marker = 'MISSING "item" && !';
    const probe = "test/probe with spaces.mjs";
    writeRepoFile(
      d.cwd,
      probe,
      "console.error(process.argv[2]); process.exit(1);",
    );
    const run = (message: string) =>
      runRedBaseline(
        d.cwd,
        {
          redBaseline: {
            description: "missing item",
            command: ["node", probe, message],
            outputAssertions: { mustMatch: [marker] },
          },
          greenCriteria: { description: "item present" },
        },
        execute,
      );
    const broken = await run(
      `${marker}\n'!' 不是内部或外部命令，也不是可运行的程序`,
    );
    expect(broken).toMatchObject({ status: "unconfirmed", exitCode: 1 });
    const actual = await run(marker);
    expect(actual).toMatchObject({
      status: "confirmed-red",
      exitCode: 1,
      output: marker,
    });
    expect(
      d.live.run.steps.filter((s) => s.expectedRed).map((s) => s.id),
    ).toEqual([actual.stepId]);
  });

  it("does not treat a missing binary, wrong exit, unrelated error or legacy claim as proof", async () => {
    const greenCriteria = { description: "item present" };
    const redBaseline = {
      description: "missing item",
      command: ["node", "check.mjs"],
      expectedExitCode: 3,
      outputAssertions: {
        mustMatch: ["missing item"],
        mustNotMatch: ["skipped"],
      },
    };
    const missing = await runRedBaseline(process.cwd(), {
      greenCriteria,
      redBaseline: {
        ...redBaseline,
        command: [join(process.cwd(), "nonexistent-probe")],
      },
    });
    expect(missing).toMatchObject({ status: "unconfirmed", exitCode: null });
    const legacy = await runRedBaseline(process.cwd(), {
      greenCriteria,
      redBaseline: {
        description: "old shell probe",
        command: `bash -c 'test -r README.md && ! grep -Fq "item" README.md'`,
        observed: "failed",
      },
    });
    expect(legacy).toMatchObject({
      status: "unconfirmed",
      observed: "not-run",
    });
    const outcome = (exitCode: number, output: string, truncated = false) =>
      runRedBaseline(
        process.cwd(),
        { greenCriteria, redBaseline },
        async () => ({ outcome: "failed", exitCode, output, truncated }),
      );
    for (const code of [1, 2, 126, 127, 9009])
      expect((await outcome(code, "missing item")).status).toBe("unconfirmed");
    for (const message of [
      "different assertion failed",
      "missing item skipped",
      "SyntaxError: missing item",
      "missing item: command not found",
    ])
      expect((await outcome(3, message)).status).toBe("unconfirmed");
    expect((await outcome(3, "missing item", true)).status).toBe("unconfirmed");
    expect((await outcome(3, "missing item")).status).toBe("confirmed-red");
  });

  it("programmatically detects deleting, renaming, emptying, commenting out, focus/skip, removing tests, weakening assertions, and locked edits on protectedTestPaths", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    const protectedPath = "test/protected.test.ts";
    const original = [
      'import { expect, it } from "vitest";',
      'it("case one", () => {',
      "  expect(1 + 1).toBe(2);",
      "  expect(2 + 2).toBe(4);",
      "});",
      'it("case two", () => {',
      "  expect(3 + 3).toBe(6);",
      "});",
      "",
    ].join("\n");
    writeRepoFile(repo.root, protectedPath, original);
    repo.git("add", "-A");
    repo.git("commit", "-qm", "lock protected test");
    const baseOid = repo.git("rev-parse", "HEAD");

    const fp = fingerprintTestContent(original);
    expect(fp.testCases).toBe(2);
    expect(fp.assertions).toBe(3);
    expect(fp.focusOrSkipCount).toBe(0);

    const lock = lockProtectedTests(repo.root, [protectedPath], baseOid);
    expect((await verifyProtectedTests(repo.root, lock)).ok).toBe(true);

    const restore = () => {
      writeRepoFile(repo.root, protectedPath, original);
      const renamed = join(repo.root, "test/renamed.test.ts");
      rmSync(renamed, { force: true });
    };

    // 1. Deleting protected test -> rejected.
    unlinkSync(join(repo.root, protectedPath));
    let res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations[0].kind).toBe("deleted");
    restore();

    // 2. Renaming protected test -> rejected (with rename target detected via Git).
    renameSync(
      join(repo.root, protectedPath),
      join(repo.root, "test/renamed.test.ts"),
    );
    res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations[0].kind).toBe("deleted");
    restore();

    // 3. Emptying protected test -> rejected.
    writeRepoFile(repo.root, protectedPath, "   \n");
    res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations[0].kind).toBe("emptied");
    restore();

    // 4. Commenting out a test case -> drops active test & assertion counts -> rejected.
    writeRepoFile(
      repo.root,
      protectedPath,
      [
        'import { expect, it } from "vitest";',
        'it("case one", () => {',
        "  expect(1 + 1).toBe(2);",
        "  expect(2 + 2).toBe(4);",
        "});",
        '// it("case two", () => { expect(3 + 3).toBe(6); });',
      ].join("\n"),
    );
    res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations.map((v) => v.kind)).toEqual(
      expect.arrayContaining(["tests-removed", "assertions-weakened"]),
    );
    restore();

    // 5. Adding .skip / .only / xit -> rejected.
    writeRepoFile(
      repo.root,
      protectedPath,
      original.replace('it("case two"', 'it.skip("case two"'),
    );
    res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.kind === "focus-or-skip")).toBe(true);
    restore();

    // 6. Weakening assertion count -> rejected.
    writeRepoFile(
      repo.root,
      protectedPath,
      original.replace("  expect(2 + 2).toBe(4);\n", ""),
    );
    res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.kind === "assertions-weakened")).toBe(
      true,
    );
    restore();

    // 7. Sneaky expectation value rewrite keeping counts identical -> rejected.
    writeRepoFile(
      repo.root,
      protectedPath,
      original.replace("toBe(6)", "toBe(999)"),
    );
    res = await verifyProtectedTests(repo.root, lock);
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.kind === "modified-locked-test")).toBe(
      true,
    );
    restore();
  });

  it("intercepts protected test tampering in runEngineer and routes structured spec_dispute through uphold-spec, amend-spec, and escalate", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    const protectedPath = "test/locked-sum.mjs";
    writeRepoFile(
      repo.root,
      "src/sum.mjs",
      "export function sum(a, b) { return 0; }\n",
    );
    const lockedBody = [
      'import assert from "node:assert/strict";',
      'import { sum } from "../src/sum.mjs";',
      "assert.equal(sum(2, 3), 5);",
      "assert.equal(sum(-1, 1), 0);",
      "",
    ].join("\n");
    writeRepoFile(repo.root, protectedPath, lockedBody);
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed locked test");

    // Case A: Builder tries to tamper -> rejected; submits spec_dispute -> upheld -> fixes code -> succeeds!
    const d1 = repo.delivery("Protected test & uphold-spec", {
      scope: ["src/sum.mjs", protectedPath],
      checks: [{ name: "locked", command: "node test/locked-sum.mjs" }],
    });
    await d1.create();
    const task: WorkflowTask = {
      id: "impl-sum",
      title: "Implement sum",
      instructions: "Implement src/sum.mjs",
      writes: ["src/sum.mjs", protectedPath],
      after: [],
      stage: 1,
      protectedTestPaths: [protectedPath],
      acceptance: {
        redBaseline: {
          description: "locked test fails before impl",
          command: ["node", "test/locked-sum.mjs"],
          outputAssertions: { mustMatch: ["0 !== 5"] },
        },
        greenCriteria: {
          description: "locked test passes after impl",
          command: "node test/locked-sum.mjs",
        },
        protectedTestPaths: [protectedPath],
      },
    };
    d1.live.routing.planned = {
      action: "plan",
      tasks: [task],
      reason: "",
      protectedTestPaths: [protectedPath],
    };

    const adjudicated: string[] = [];
    d1.engine.verifier.specDisputeAdjudicator = async (dispute) => {
      adjudicated.push(`${dispute.kind}:${dispute.protectedPath}`);
      return {
        verdict: "uphold-spec",
        note: "sum(2, 3) MUST equal 5 per Goal Contract.",
      };
    };

    const replies: (string | null)[] = [];
    d1.engine.runner.worker = async (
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
      const step = d1.engine.runner.step(d1.live, id, kind, randomUUID());
      const send = async (payload: unknown) => {
        const fb: OwnerFeedback = await check!(JSON.stringify(payload), []);
        const text = typeof fb === "string" ? fb : (fb?.prompt ?? null);
        replies.push(text);
        return text;
      };

      // Round 1: Builder weakens the locked test instead of fixing src/sum.mjs -> intercepted!
      writeRepoFile(
        workCwd,
        protectedPath,
        'import assert from "node:assert/strict";\nassert.equal(0, 0);\n',
      );
      const r1 = await send({ status: "completed", summary: "weakened test" });
      expect(r1).toContain("Protected test tamper detected");
      expect(r1).toContain("spec_dispute");
      writeRepoFile(workCwd, protectedPath, lockedBody);

      // Round 2: Builder submits structured spec_dispute -> adjudicated as uphold-spec -> rejected cleanly!
      const r2 = await send({
        status: "spec_dispute",
        summary: "Disputing sum expectation",
        dispute: {
          kind: "contradiction",
          protectedPath,
          expected: "sum(2, 3) === 5",
          observed: "current stub returns 0",
          proposal: "change test to expect 0",
        },
      });
      expect(r2).toContain("uphold-spec");
      expect(r2).toContain("MUST equal 5");

      // Round 3: Builder implements src/sum.mjs properly while keeping locked test intact -> accepted!
      writeRepoFile(
        workCwd,
        "src/sum.mjs",
        "export function sum(a, b) { return a + b; }\n",
      );
      const finalReport = {
        status: "completed" as const,
        summary: "implemented sum properly",
      };
      const r3 = await send(finalReport);
      expect(r3).toBeNull();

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
      d1.engine.runner.finishStep(
        d1.live,
        step,
        result,
        undefined,
        finalReport,
      );
      return { result, step, report: finalReport };
    };

    await d1.engine.planner.assignments(d1.live, d1.cwd, d1.proposal);
    expect(adjudicated).toEqual([`contradiction:${protectedPath}`]);
    expect(task.acceptance?.redBaseline?.observed).toBe("failed");
    expect(repo.gitAt(d1.cwd, "show", `HEAD:${protectedPath}`)).toBe(
      lockedBody.trim(),
    );

    // Case B: amend-spec unlocks disputed path end-to-end inside runEngineer (while still blocking .skip),
    // and escalate aborts runEngineer with SpecDisputeEscalation without accepting unverified edits!
    const dAmend = repo.delivery("End-to-end amend-spec", {
      scope: ["src/sum.mjs", protectedPath],
      checks: [{ name: "pass", command: "node test/locked-sum.mjs" }],
    });
    dAmend.proposal.plan.acceptanceKind = "behavior";
    await dAmend.create();
    const amendTask: WorkflowTask = {
      id: "amend-sum",
      title: "Amend sum spec",
      instructions: "Implement sum",
      writes: ["src/sum.mjs", protectedPath],
      after: [],
      stage: 1,
      protectedTestPaths: [protectedPath],
    };
    dAmend.live.routing.planned = {
      action: "plan",
      tasks: [amendTask],
      reason: "",
      protectedTestPaths: [protectedPath],
    };
    dAmend.engine.verifier.specDisputeAdjudicator = async () => ({
      verdict: "amend-spec",
      note: "Approved test expectation amendment for negative edge case.",
    });
    const observedProtectedByTurn: string[][] = [];
    dAmend.engine.runner.worker = async (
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
      initial,
    ) => {
      const step = dAmend.engine.runner.step(
        dAmend.live,
        id,
        kind,
        randomUUID(),
      );
      observedProtectedByTurn.push([...(initial?.protected ?? [])]);
      const fb1 = await check!(
        JSON.stringify({
          status: "spec_dispute",
          summary: "Requesting auditable amendment",
          dispute: {
            kind: "flaky-protected-test",
            protectedPath,
            expected: "sum(2, 3) === 5",
            observed: "needs additional case",
            proposal: "amend locked test",
          },
        }),
        [],
      );
      expect(typeof fb1).toBe("object");
      const turnAfterAmend = fb1 as { prompt: string; protected: string[] };
      expect(turnAfterAmend.prompt).toContain("amend-spec");
      observedProtectedByTurn.push([...turnAfterAmend.protected]);
      // Even after amend-spec, adding a focus/skip marker is still rejected!
      writeRepoFile(
        workCwd,
        protectedPath,
        `${lockedBody}it.skip("bad", () => {});\n`,
      );
      const fbSkip = await check!(
        JSON.stringify({ status: "completed", summary: "with skip" }),
        [],
      );
      expect(typeof fbSkip === "string" ? fbSkip : fbSkip?.prompt).toContain(
        "Focus/skip marker",
      );
      // Apply clean authorized amendment + product fix -> succeeds!
      writeRepoFile(
        workCwd,
        protectedPath,
        `${lockedBody}assert.equal(sum(0, 0), 0);\n`,
      );
      writeRepoFile(
        workCwd,
        "src/sum.mjs",
        "export function sum(a, b) { return a + b; }\n",
      );
      const finalReport = {
        status: "completed" as const,
        summary: "amended cleanly",
      };
      expect(await check!(JSON.stringify(finalReport), [])).toBeNull();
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
      dAmend.engine.runner.finishStep(
        dAmend.live,
        step,
        result,
        undefined,
        finalReport,
      );
      return { result, step, report: finalReport };
    };
    await dAmend.engine.planner.assignments(
      dAmend.live,
      dAmend.cwd,
      dAmend.proposal,
    );
    expect(observedProtectedByTurn[0]).toContain(protectedPath);
    expect(observedProtectedByTurn[1]).not.toContain(protectedPath);

    // Case C: End-to-end escalate (default when no adjudicator) exits runEngineer with SpecDisputeEscalation.
    const dEsc = repo.delivery("End-to-end spec_dispute escalate", {
      scope: ["src/sum.mjs", protectedPath],
      checks: [{ name: "pass", command: "node test/locked-sum.mjs" }],
    });
    await dEsc.create();
    dEsc.live.routing.planned = {
      action: "plan",
      tasks: [amendTask],
      reason: "",
      protectedTestPaths: [protectedPath],
    };
    dEsc.engine.runner.worker = async (
      _live,
      _workCwd,
      id,
      _prompt,
      _readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = dEsc.engine.runner.step(dEsc.live, id, kind, randomUUID());
      const report = {
        status: "spec_dispute" as const,
        summary: "Requires user decision",
        dispute: {
          kind: "out-of-scope" as const,
          protectedPath,
          expected: "v1 behavior",
          observed: "v2 contract",
          proposal: "confirm contract version",
        },
      };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      dEsc.engine.runner.finishStep(dEsc.live, step, result, undefined, report);
      return { result, step, report };
    };
    let escalated: unknown;
    try {
      await dEsc.engine.planner.assignments(dEsc.live, dEsc.cwd, dEsc.proposal);
    } catch (error) {
      escalated = error;
    }
    expect(escalated).toBeInstanceOf(SpecDisputeEscalation);
    expect((escalated as SpecDisputeEscalation).breakerReason).toBe(
      "spec-dispute",
    );
    expect(dEsc.live.run.verification).toBeUndefined();

    // Direct handleSpecDispute helper also records auditable amendments cleanly.
    const lock = lockProtectedTests(repo.root, [protectedPath]);
    const amended = await handleSpecDispute({
      cwd: repo.root,
      taskId: "impl-sum",
      summary: "Typo in fixture expectation",
      dispute: {
        kind: "flaky-protected-test",
        protectedPath,
        expected: "stable assertion",
        observed: "non-deterministic check",
        proposal: "make assertion deterministic",
      },
      lock,
      adjudicator: async () => ({
        verdict: "amend-spec",
        note: "Approved deterministic test amendment.",
      }),
    });
    expect(amended.verdict).toBe("amend-spec");
    expect(lock.amendedPaths.has(protectedPath)).toBe(true);
    expect(lock.amendments).toHaveLength(1);
    expect(ProtectedTestTamperError).toBeDefined();
  });

  it("launches fresh-context readonly Independent Verifier with zero Builder transcript leakage, repairs on changes_requested, approves after fix, and escalates on cap", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(
      repo.root,
      "src/calc.mjs",
      "export function mul(a, b) { return 0; }\n",
    );
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed calc");

    const d = repo.delivery("Independent verifier repair loop", {
      scope: ["src/calc.mjs"],
      checks: [
        {
          name: "calc-basic",
          command:
            "node -e \"import('./src/calc.mjs').then(m => { if (m.mul(2, 3) !== 6) process.exit(1); console.log('CALC_OK'); })\"",
        },
      ],
    });
    await d.create();
    d.live.epic = makeEpicLedger(d.id, d.base, 2);

    const BUILDER_SECRET_CANARY = "BUILDER_INTERNAL_TRANSCRIPT_CANARY_98765";
    const verifierPrompts: string[] = [];
    let verifierAttempt = 0;
    let repairCalls = 0;

    d.engine.runner.worker = async (
      _live,
      workCwd,
      id,
      prompt,
      readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());

      if (kind === "review") {
        expect(readonly).toBe(true);
        verifierPrompts.push(prompt);
        verifierAttempt++;

        // Assert ZERO Builder transcript leakage!
        expect(prompt).not.toContain(BUILDER_SECRET_CANARY);
        // Assert verifier receives Goal Contract, wave git diff, and executed check logs!
        expect(prompt).toContain(
          (d.live.epic as EpicLedgerV1).contract.contractDigest,
        );
        expect(prompt).toContain("src/calc.mjs");
        expect(prompt).toContain("Executed Host Check & Test Logs");

        const verdictPayload =
          verifierAttempt === 1
            ? {
                verdict: "changes_requested",
                summary: "Missing negative zero / edge-case guard in mul()",
                findings: [
                  {
                    severity: "blocker",
                    path: "src/calc.mjs",
                    detail: "Normalize -0 to 0 in mul(a, b)",
                    acceptanceRef: "M1",
                  },
                ],
                checkedCommands: ["calc-basic"],
              }
            : {
                verdict: "approved",
                summary: "Edge case fixed and verified cleanly against diff.",
                findings: [],
                checkedCommands: ["calc-basic"],
              };

        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(verdictPayload),
          output: "",
          truncated: false,
        };
        d.engine.runner.finishStep(d.live, step, result);
        return { result, step, report: null };
      }

      // Builder / Repair Engineer path
      expect(readonly).toBe(false);
      expect(kind).toBe("implementation");
      if (verifierAttempt === 0) {
        // Initial Builder implementation (satisfies basic check, misses edge case).
        writeRepoFile(
          workCwd,
          "src/calc.mjs",
          "export function mul(a, b) { return a * b; }\n",
        );
      } else {
        // Bounded repair Engineer triggered by Verifier's changes_requested!
        repairCalls++;
        expect(prompt).toContain("Normalize -0 to 0");
        writeRepoFile(
          workCwd,
          "src/calc.mjs",
          "export function mul(a, b) { const r = a * b; return Object.is(r, -0) ? 0 : r; }\n",
        );
      }
      const report = {
        status: "completed" as const,
        summary: `Builder work with ${BUILDER_SECRET_CANARY}`,
      };
      const fb = await check!(JSON.stringify(report), []);
      expect(fb).toBeNull();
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

    expect(verifierAttempt).toBe(2);
    expect(repairCalls).toBe(1);
    expect(verifierPrompts).toHaveLength(2);
    // Attempt 2 prompt reflects the updated diff containing `Object.is(r, -0)`.
    expect(verifierPrompts[1]).toContain("Object.is(r, -0)");

    const reviewSteps = d.live.run.steps.filter((s) => s.kind === "review");
    expect(reviewSteps).toHaveLength(2);
    expect(reviewSteps[0].status).toBe("rejected");
    expect(reviewSteps[1].status).toBe("completed");
    expect(
      (d.live.epic as EpicLedgerV1).waves[0].verifierVerdict?.verdict,
    ).toBe("approved");
    expect(
      (d.live.epic as EpicLedgerV1).waves[0].verifierVerdict?.attempt,
    ).toBe(2);
    expect(d.live.run.epic?.waves[0].verifierVerdict?.verdict).toBe("approved");

    // Verify escalation when maxVerifierRepairs is exhausted!
    const dCap = repo.delivery("Verifier retry cap", {
      scope: ["src/calc.mjs"],
      checks: [{ name: "present", command: "test -f src/calc.mjs" }],
    });
    await dCap.create();
    dCap.live.epic = makeEpicLedger(dCap.id, dCap.base, 1);

    let capReviewAttempts = 0;
    let capRepairCalls = 0;
    dCap.engine.runner.worker = async (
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
      const step = dCap.engine.runner.step(dCap.live, id, kind, randomUUID());
      if (kind === "review") {
        capReviewAttempts++;
        const verdict = {
          verdict: "changes_requested",
          summary: `Still broken on review #${capReviewAttempts}`,
          findings: [
            {
              severity: "blocker",
              path: "src/calc.mjs",
              detail: "Persistent contract defect",
            },
          ],
        };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(verdict),
          output: "",
          truncated: false,
        };
        dCap.engine.runner.finishStep(dCap.live, step, result);
        return { result, step, report: null };
      }
      capRepairCalls++;
      writeRepoFile(
        workCwd,
        "src/calc.mjs",
        `export function mul(a, b) { return a * b + ${capRepairCalls} - ${capRepairCalls}; }\n`,
      );
      const report = {
        status: "completed" as const,
        summary: `edit #${capRepairCalls}`,
      };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      dCap.engine.runner.finishStep(dCap.live, step, result, undefined, report);
      return { result, step, report };
    };

    let capError: unknown;
    try {
      await dCap.engine.planner.assignments(dCap.live, dCap.cwd, dCap.proposal);
    } catch (error) {
      capError = error;
    }
    expect(capError).toBeInstanceOf(VerifierEscalation);
    const esc = capError as VerifierEscalation;
    expect(esc.breakerReason).toBe("retry-limit");
    expect(esc.attempts).toBe(2);
    expect(capReviewAttempts).toBe(2);
    expect(capRepairCalls).toBe(2); // 1 initial implementation + 1 bounded verifier repair

    // Direct `escalate` verdict from Independent Verifier triggers VerifierEscalation immediately without repair!
    const dVerdictEsc = repo.delivery("Verifier direct escalate", {
      scope: ["src/calc.mjs"],
      checks: [{ name: "present", command: "test -f src/calc.mjs" }],
    });
    await dVerdictEsc.create();
    dVerdictEsc.live.epic = makeEpicLedger(dVerdictEsc.id, dVerdictEsc.base, 2);
    let escRepairs = 0;
    dVerdictEsc.engine.runner.worker = async (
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
      const step = dVerdictEsc.engine.runner.step(
        dVerdictEsc.live,
        id,
        kind,
        randomUUID(),
      );
      if (kind === "review") {
        const verdict = {
          verdict: "escalate",
          summary:
            "Implementation violates Non-Goals by introducing unapproved scope.",
          contractDrift: "Touches prohibited behavior outside Goal Contract",
          findings: [
            {
              severity: "blocker",
              path: "src/calc.mjs",
              detail: "Out-of-contract change",
              acceptanceRef: "M1",
            },
          ],
        };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(verdict),
          output: "",
          truncated: false,
        };
        dVerdictEsc.engine.runner.finishStep(dVerdictEsc.live, step, result);
        return { result, step, report: null };
      }
      escRepairs++;
      writeRepoFile(
        workCwd,
        "src/calc.mjs",
        "export function mul(a, b) { return a * b; }\n",
      );
      const report = { status: "completed" as const, summary: "initial" };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      dVerdictEsc.engine.runner.finishStep(
        dVerdictEsc.live,
        step,
        result,
        undefined,
        report,
      );
      return { result, step, report };
    };
    let directEsc: unknown;
    try {
      await dVerdictEsc.engine.planner.assignments(
        dVerdictEsc.live,
        dVerdictEsc.cwd,
        dVerdictEsc.proposal,
      );
    } catch (error) {
      directEsc = error;
    }
    expect(directEsc).toBeInstanceOf(VerifierEscalation);
    expect((directEsc as VerifierEscalation).breakerReason).toBe(
      "out-of-contract",
    );
    expect(escRepairs).toBe(1); // Only initial Builder ran; zero repairs launched on escalate!
  });

  it("allows amend-spec on a scoped child worktree when protectedPath is outside writeScope.allow and enforces task-level protectedTestPaths during verifier repairs", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    const protectedPath = "test/locked-child.mjs";
    const lockedBody = [
      'import assert from "node:assert/strict";',
      'import { sum } from "../src/a/sum.mjs";',
      "assert.equal(sum(2, 3), 5);",
      "assert.equal(sum(1, 1), 2);",
      "",
    ].join("\n");
    writeRepoFile(
      repo.root,
      "src/a/sum.mjs",
      "export function sum(a, b) { return 0; }\n",
    );
    writeRepoFile(
      repo.root,
      "src/b/label.mjs",
      'export const label = "init";\n',
    );
    writeRepoFile(repo.root, protectedPath, lockedBody);
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed scoped child amend-spec repo");

    // Part 1: Multi-task detached child worktree where protectedPath is NOT in task-a's writeScope.allow!
    const dScoped = repo.delivery("Scoped child amend-spec", {
      scope: ["src/a", "src/b"],
      checks: [
        { name: "repo-shape", command: "test -f src/a/sum.mjs" },
        {
          name: "locked-child",
          command: "node test/locked-child.mjs",
          scope: "integration-only",
        },
      ],
    });
    dScoped.proposal.plan.acceptanceKind = "behavior";
    await dScoped.create();
    const tasks: WorkflowTask[] = [
      {
        id: "task-a",
        title: "Implement sum",
        instructions: "Edit src/a/sum.mjs",
        writes: ["src/a"],
        after: [],
        stage: 1,
        // Intentionally EXCLUDES `test/locked-child.mjs` from allow!
        writeScope: { allow: ["src/a"], denyHotspots: [protectedPath] },
        protectedTestPaths: [protectedPath],
        acceptance: {
          greenCriteria: {
            description:
              "locked-child passes after fix and authorized amendment",
            command: "node test/locked-child.mjs",
          },
          protectedTestPaths: [protectedPath],
        },
      },
      {
        id: "task-b",
        title: "Update label",
        instructions: "Edit src/b/label.mjs",
        writes: ["src/b"],
        after: [],
        stage: 1,
        writeScope: { allow: ["src/b"] },
      },
    ];
    dScoped.live.routing.planned = {
      action: "plan",
      tasks,
      reason: "",
    };
    dScoped.engine.verifier.specDisputeAdjudicator = async () => ({
      verdict: "amend-spec",
      note: "Authorized adding edge-case assertion to locked-child.mjs.",
    });

    let writesBeforeAmend: string[] | undefined;
    let writesAfterAmend: string[] | undefined;
    let protectedAfterAmend: string[] | undefined;

    dScoped.engine.runner.worker = async (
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
      initial,
    ) => {
      const step = dScoped.engine.runner.step(
        dScoped.live,
        id,
        kind,
        randomUUID(),
      );
      if (id === "task-a") {
        writesBeforeAmend = [...(initial?.writes ?? [])];
        const fb = await check!(
          JSON.stringify({
            status: "spec_dispute",
            summary: "Need to amend protected test outside writeScope.allow",
            dispute: {
              kind: "flaky-protected-test",
              protectedPath,
              expected: "2 assertions",
              observed: "needs edge-case assertion",
              proposal: "add assert.equal(sum(0, 0), 0)",
            },
          }),
          [],
        );
        const turn = fb as {
          prompt: string;
          writes?: string[];
          protected: string[];
        };
        writesAfterAmend = [...(turn.writes ?? [])];
        protectedAfterAmend = [...turn.protected];
        writeRepoFile(
          workCwd,
          "src/a/sum.mjs",
          "export function sum(a, b) { return a + b; }\n",
        );
        writeRepoFile(
          workCwd,
          protectedPath,
          `${lockedBody}assert.equal(sum(0, 0), 0);\n`,
        );
        const finalReport = {
          status: "completed" as const,
          summary: "amended protected test and fixed sum",
        };
        expect(await check!(JSON.stringify(finalReport), [])).toBeNull();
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
        dScoped.engine.runner.finishStep(
          dScoped.live,
          step,
          result,
          undefined,
          finalReport,
        );
        return { result, step, report: finalReport };
      }

      writeRepoFile(
        workCwd,
        "src/b/label.mjs",
        'export const label = "done";\n',
      );
      const report = { status: "completed" as const, summary: "updated label" };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      dScoped.engine.runner.finishStep(
        dScoped.live,
        step,
        result,
        undefined,
        report,
      );
      return { result, step, report };
    };

    await dScoped.engine.planner.assignments(
      dScoped.live,
      dScoped.cwd,
      dScoped.proposal,
    );
    expect(writesBeforeAmend).toEqual(["src/a"]);
    expect(writesAfterAmend).toEqual(
      expect.arrayContaining(["src/a", protectedPath]),
    );
    expect(protectedAfterAmend).not.toContain(protectedPath);
    expect(repo.gitAt(dScoped.cwd, "show", `HEAD:${protectedPath}`)).toContain(
      "assert.equal(sum(0, 0), 0);",
    );
    expect(dScoped.live.run.scope).toContain(protectedPath);

    // Part 2: During Independent Verifier bounded repair (`!job.task`), task-level
    // `protectedTestPaths` (NOT on route.protectedTestPaths!) remain locked and enforced!
    const dRepair = repo.delivery(
      "Verifier repair preserves task protected tests",
      {
        scope: ["src/a/sum.mjs", protectedPath],
        checks: [
          { name: "locked-child", command: "node test/locked-child.mjs" },
        ],
      },
    );
    dRepair.proposal.plan.acceptanceKind = "behavior";
    await dRepair.create();
    dRepair.live.epic = makeEpicLedger(dRepair.id, dRepair.base, 2);
    // Protected test is ONLY declared at the task level, NOT on route.protectedTestPaths.
    dRepair.live.routing.planned = {
      action: "plan",
      tasks: [
        {
          id: "only-task",
          title: "Implement sum",
          instructions: "Edit src/a/sum.mjs",
          writes: ["src/a/sum.mjs"],
          after: [],
          stage: 1,
          protectedTestPaths: [protectedPath],
        },
      ],
      reason: "",
    };

    let reviewCount = 0;
    let repairTamperFeedback: string | null = null;
    dRepair.engine.runner.worker = async (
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
      const step = dRepair.engine.runner.step(
        dRepair.live,
        id,
        kind,
        randomUUID(),
      );
      if (kind === "review") {
        reviewCount++;
        const verdict =
          reviewCount === 1
            ? {
                verdict: "changes_requested",
                summary: "Handle negative zero in sum()",
                findings: [
                  {
                    severity: "blocker",
                    path: "src/a/sum.mjs",
                    detail: "Normalize -0 to 0",
                    acceptanceRef: "M1",
                  },
                ],
              }
            : {
                verdict: "approved",
                summary: "Clean fix with protected tests intact.",
                findings: [],
              };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(verdict),
          output: "",
          truncated: false,
        };
        dRepair.engine.runner.finishStep(dRepair.live, step, result);
        return { result, step, report: null };
      }

      if (reviewCount === 0) {
        writeRepoFile(
          workCwd,
          "src/a/sum.mjs",
          "export function sum(a, b) { return a + b; }\n",
        );
        const report = {
          status: "completed" as const,
          summary: "initial impl",
        };
        expect(await check!(JSON.stringify(report), [])).toBeNull();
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
        dRepair.engine.runner.finishStep(
          dRepair.live,
          step,
          result,
          undefined,
          report,
        );
        return { result, step, report };
      }

      // Verifier repair Engineer (job.task === undefined): tries to weaken task-level protected test -> REJECTED!
      writeRepoFile(
        workCwd,
        protectedPath,
        'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
      );
      const fb = await check!(
        JSON.stringify({
          status: "completed",
          summary: "tampered during repair",
        }),
        [],
      );
      repairTamperFeedback = typeof fb === "string" ? fb : (fb?.prompt ?? null);
      // Restore protected test and fix product code properly.
      writeRepoFile(workCwd, protectedPath, lockedBody);
      writeRepoFile(
        workCwd,
        "src/a/sum.mjs",
        "export function sum(a, b) { const r = a + b; return Object.is(r, -0) ? 0 : r; }\n",
      );
      const finalReport = {
        status: "completed" as const,
        summary: "repaired without touching protected test",
      };
      expect(await check!(JSON.stringify(finalReport), [])).toBeNull();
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
      dRepair.engine.runner.finishStep(
        dRepair.live,
        step,
        result,
        undefined,
        finalReport,
      );
      return { result, step, report: finalReport };
    };

    await dRepair.engine.planner.assignments(
      dRepair.live,
      dRepair.cwd,
      dRepair.proposal,
    );
    expect(repairTamperFeedback).toContain("Protected test tamper detected");
    expect(reviewCount).toBe(2);
    expect(repo.gitAt(dRepair.cwd, "show", `HEAD:${protectedPath}`)).toBe(
      lockedBody.trim(),
    );
  });

  it("allows zero-source-change verifier repair to retain verified acceptance without re-running host checks", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(repo.root, ".gitignore", "artifacts/\n");
    writeRepoFile(repo.root, "README.md", "# Demo\n");
    writeRepoFile(
      repo.root,
      "src/calc.mjs",
      "export function add(a, b) { return 0; }\n",
    );
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed repo");

    const externalArchive = join(repo.home, "main-artifacts");
    let hostCheckRuns = 0;
    const d = repo.delivery("Non-source verifier artifact repair", {
      scope: ["src/calc.mjs", "README.md"],
      checks: [
        {
          name: "calc-and-evidence",
          command: "calc-and-evidence",
        },
      ],
    });
    await d.create();
    d.live.epic = makeEpicLedger(d.id, d.base, 2);

    const origRun = d.engine.runner.run.bind(d.engine.runner);
    d.engine.runner.run = async (targetLive, cwd, operation, runOptions) => {
      if ("check" in operation) {
        hostCheckRuns++;
        const src = readFileSync(join(cwd, "src/calc.mjs"), "utf8");
        const ok = src.includes("a + b");
        if (ok) {
          mkdirSync(join(cwd, "artifacts"), { recursive: true });
          writeFileSync(
            join(cwd, "artifacts/latest.txt"),
            `run-${hostCheckRuns}`,
          );
        }
        return {
          outcome: ok ? "completed" : "failed",
          closed: true,
          exitCode: ok ? 0 : 1,
          signal: null,
          durationMs: 1,
          text: "",
          output: ok ? "CALC_EVIDENCE_OK" : "CALC_FAIL",
          truncated: false,
        };
      }
      return origRun(targetLive, cwd, operation, runOptions);
    };

    let verifierAttempt = 0;
    let repairCount = 0;
    let candidateAfterRepair1 = "";

    d.engine.runner.worker = async (
      _live,
      workCwd,
      id,
      prompt,
      readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());
      if (kind === "review") {
        expect(readonly).toBe(true);
        verifierAttempt++;
        const latestWorktreeArtifact = readFileSync(
          join(workCwd, "artifacts", "latest.txt"),
          "utf8",
        );
        const archivedPath = join(externalArchive, "latest.txt");
        const archivedMatches =
          existsSync(archivedPath) &&
          readFileSync(archivedPath, "utf8") === latestWorktreeArtifact;

        const verdictPayload = archivedMatches
          ? {
              verdict: "approved",
              summary: "All code checks and external artifact archive match.",
              findings: [],
            }
          : {
              verdict: "changes_requested",
              summary:
                "Latest host-check artifact is not yet copied to persistent external archive.",
              findings: [
                {
                  severity: "blocker",
                  path: "artifacts/latest.txt",
                  detail:
                    verifierAttempt === 1
                      ? "Copy latest worktree artifact to external archive."
                      : "Copy the newest worktree artifact without editing any Git-tracked files.",
                },
              ],
            };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(verdictPayload),
          output: "",
          truncated: false,
        };
        d.engine.runner.finishStep(d.live, step, result);
        return { result, step, report: null };
      }

      expect(readonly).toBe(false);
      if (verifierAttempt === 0) {
        writeRepoFile(
          workCwd,
          "src/calc.mjs",
          "export function add(a, b) { return a + b; }\n",
        );
      } else {
        repairCount++;
        mkdirSync(externalArchive, { recursive: true });
        writeFileSync(
          join(externalArchive, "latest.txt"),
          readFileSync(join(workCwd, "artifacts", "latest.txt"), "utf8"),
        );
        if (repairCount === 1) {
          // Repair #1 touches a tracked file -> MUST re-seal and re-run host checks!
          writeRepoFile(workCwd, "README.md", "# Demo\nArchived run 1.\n");
        } else {
          // Repair #2 ONLY copies the gitignored external artifact, leaving Git
          // tracked/untracked files untouched (changedFiles: [])!
          expect(prompt).toContain("leave Git-tracked files unchanged");
          candidateAfterRepair1 = d.live.delivery?.view.candidate ?? "";
        }
      }

      const report = {
        status: "completed" as const,
        summary: `turn-${verifierAttempt}-${repairCount}`,
      };
      const fb = await check!(JSON.stringify(report), []);
      expect(fb).toBeNull();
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

    // 1 initial run + 1 re-run after Repair #1 edited README.md; Repair #2
    // left the candidate unchanged so host checks did NOT re-run a 3rd time!
    expect(hostCheckRuns).toBe(2);
    expect(repairCount).toBe(2);
    expect(verifierAttempt).toBe(3);
    expect(d.live.delivery?.view.candidate).toBe(candidateAfterRepair1);
    expect(d.live.delivery?.view.acceptance?.candidate).toBe(
      candidateAfterRepair1,
    );
    expect(
      (d.live.epic as EpicLedgerV1).waves[0].verifierVerdict?.verdict,
    ).toBe("approved");
    expect(
      d.live.run.steps.some(
        (s) =>
          s.kind === "checkpoint" &&
          s.text.includes("Candidate unchanged; verified acceptance retained"),
      ),
    ).toBe(true);
  });

  it("still bounds unresolved zero-source-change verifier repairs via maxVerifierRepairs", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(
      repo.root,
      "src/calc.mjs",
      "export function add(a, b) { return 0; }\n",
    );
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed repo");

    const dCap = repo.delivery("Unresolved non-source verifier cap", {
      scope: ["src/calc.mjs"],
      checks: [{ name: "present", command: "present" }],
    });
    await dCap.create();
    dCap.live.epic = makeEpicLedger(dCap.id, dCap.base, 1);

    let capCheckRuns = 0;
    const origRun = dCap.engine.runner.run.bind(dCap.engine.runner);
    dCap.engine.runner.run = async (targetLive, cwd, operation, runOptions) => {
      if ("check" in operation) {
        capCheckRuns++;
        return {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: "",
          output: "OK",
          truncated: false,
        };
      }
      return origRun(targetLive, cwd, operation, runOptions);
    };

    let capReviews = 0;
    let capRepairs = 0;
    dCap.engine.runner.worker = async (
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
      const step = dCap.engine.runner.step(dCap.live, id, kind, randomUUID());
      if (kind === "review") {
        capReviews++;
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify({
            verdict: "changes_requested",
            summary: "Blocker still unresolved",
            findings: [{ severity: "blocker", detail: "Missing archive" }],
          }),
          output: "",
          truncated: false,
        };
        dCap.engine.runner.finishStep(dCap.live, step, result);
        return { result, step, report: null };
      }
      if (capReviews === 0) {
        writeRepoFile(
          workCwd,
          "src/calc.mjs",
          "export function add(a, b) { return a + b; }\n",
        );
      } else {
        capRepairs++;
      }
      const report = { status: "completed" as const, summary: "done" };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      dCap.engine.runner.finishStep(dCap.live, step, result, undefined, report);
      return { result, step, report };
    };

    await expect(
      dCap.engine.planner.assignments(dCap.live, dCap.cwd, dCap.proposal),
    ).rejects.toThrow(VerifierEscalation);
    expect(capCheckRuns).toBe(1);
    expect(capRepairs).toBe(1);
    expect(capReviews).toBe(2);
  });

  it("retries independent verifier once when a clean turn omits cadence_verdict, and fails after the bounded retry", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(repo.root, "src/val.mjs", "export const v = 1;\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed val");

    const passChecks = (d: ReturnType<typeof repo.delivery>) => {
      const orig = d.engine.runner.run.bind(d.engine.runner);
      d.engine.runner.run = async (targetLive, cwd, operation, runOptions) =>
        "check" in operation
          ? {
              outcome: "completed",
              closed: true,
              exitCode: 0,
              signal: null,
              durationMs: 1,
              text: "",
              output: "OK",
              truncated: false,
            }
          : orig(targetLive, cwd, operation, runOptions);
    };

    const d = repo.delivery("Verifier single protocol retry", {
      scope: ["src/val.mjs"],
      checks: [{ name: "present", command: "present" }],
    });
    await d.create();
    passChecks(d);
    d.live.epic = makeEpicLedger(d.id, d.base, 1);

    let reviewLaunches = 0;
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
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());
      if (kind === "review") {
        reviewLaunches++;
        const text =
          reviewLaunches === 1
            ? "Looks good to me! (forgot to call cadence_verdict)"
            : (() => {
                expect(prompt).toContain("without calling cadence_verdict");
                return JSON.stringify({
                  verdict: "approved",
                  summary: "Verified cleanly on retry.",
                  findings: [],
                });
              })();
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text,
          output: "",
          truncated: false,
        };
        d.engine.runner.finishStep(d.live, step, result);
        return { result, step, report: null };
      }
      writeRepoFile(workCwd, "src/val.mjs", "export const v = 2;\n");
      const report = { status: "completed" as const, summary: "updated v" };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
    expect(reviewLaunches).toBe(2);
    expect(
      (d.live.epic as EpicLedgerV1).waves[0].verifierVerdict?.verdict,
    ).toBe("approved");

    // Exhausted retry: two consecutive plain-text replies fail cleanly.
    const dFail = repo.delivery("Verifier exhausted protocol retry", {
      scope: ["src/val.mjs"],
      checks: [{ name: "present", command: "present" }],
    });
    await dFail.create();
    passChecks(dFail);
    dFail.live.epic = makeEpicLedger(dFail.id, dFail.base, 1);

    let failLaunches = 0;
    dFail.engine.runner.worker = async (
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
      const step = dFail.engine.runner.step(dFail.live, id, kind, randomUUID());
      if (kind === "review") {
        failLaunches++;
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: "Plain prose without tool call",
          output: "",
          truncated: false,
        };
        dFail.engine.runner.finishStep(dFail.live, step, result);
        return { result, step, report: null };
      }
      writeRepoFile(workCwd, "src/val.mjs", "export const v = 3;\n");
      const report = { status: "completed" as const, summary: "updated v" };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      dFail.engine.runner.finishStep(
        dFail.live,
        step,
        result,
        undefined,
        report,
      );
      return { result, step, report };
    };

    await expect(
      dFail.engine.planner.assignments(dFail.live, dFail.cwd, dFail.proposal),
    ).rejects.toThrow("did not submit a valid structured cadence_verdict");
    expect(failLaunches).toBe(2);
  });

  it("prepareCandidate permits re-reporting an existing non-protected prior executable test", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    const testRel = "test/existing.test.ts";
    writeRepoFile(
      repo.root,
      testRel,
      'import { expect, it } from "vitest";\nit("ok", () => expect(1).toBe(1));\n',
    );
    repo.git("add", "-A");
    repo.git("commit", "-qm", "add test");

    const prepared = await prepareCandidate(
      repo.root,
      [testRel],
      [],
      true,
      [],
      [testRel],
    );
    expect(prepared.tests).toEqual([testRel]);
    expect(Object.keys(prepared.frozenFiles)).toEqual([testRel]);
  });

  it("allows zero-source-change verifier repair after a route-planned task with unsorted writes and managed knowledge", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(repo.root, ".gitignore", "artifacts/\n");
    writeRepoFile(repo.root, "README.md", "# Demo\n");
    writeRepoFile(
      repo.root,
      "src/calc.mjs",
      "export function add(a, b) { return 0; }\n",
    );
    writeRepoFile(repo.root, "z_dir/item.txt", "before\n");
    writeRepoFile(
      repo.root,
      ".cadence/project.md",
      "# Demo\n\n## Routes\n\n- `src/` -> `.cadence/knowledge/core.md` - core\n",
    );
    writeRepoFile(
      repo.root,
      ".cadence/knowledge/core.md",
      "# Core\n\n## Rules\n\n### Sum\n\nAdd returns the sum.\n",
    );
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed routed repo");

    const externalArchive = join(repo.home, "main-artifacts");
    let hostCheckRuns = 0;
    const d = repo.delivery("Route-planned non-source verifier repair", {
      checks: [{ name: "calc-evidence", command: "calc-evidence" }],
    });
    await d.create();
    // Simulate cadence_deliver + route-plan: empty plan writes, unsorted task
    // writes, and managed project knowledge appended by store.scope().
    delete d.live.run.scope;
    d.live.knowledge.managed = true;
    d.live.epic = makeEpicLedger(d.id, d.base, 2);
    d.live.routing.planned = {
      action: "plan",
      reason: "",
      tasks: [
        {
          id: "single-routed",
          title: "Single routed implementation",
          instructions: "Update z_dir/item.txt, src/calc.mjs and README.md.",
          writes: ["z_dir/item.txt", "src/calc.mjs", "README.md"],
          after: [],
          stage: 2,
        },
      ],
    };

    const origRun = d.engine.runner.run.bind(d.engine.runner);
    d.engine.runner.run = async (targetLive, cwd, operation, runOptions) => {
      if ("check" in operation) {
        hostCheckRuns++;
        mkdirSync(join(cwd, "artifacts"), { recursive: true });
        writeFileSync(
          join(cwd, "artifacts/host-run.txt"),
          `host-run-${hostCheckRuns}`,
        );
        return {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: "",
          output: "OK",
          truncated: false,
        };
      }
      return origRun(targetLive, cwd, operation, runOptions);
    };

    let verifierAttempt = 0;
    let repairCount = 0;
    let candidateBeforeRepair = "";

    d.engine.runner.worker = async (
      _live,
      workCwd,
      id,
      _prompt,
      readonly,
      _version,
      _roots,
      kind,
      _label,
      check,
    ) => {
      const step = d.engine.runner.step(
        d.live,
        kind === "review"
          ? `independent-verifier: wave 0 (#${verifierAttempt + 1})`
          : id,
        kind,
        randomUUID(),
      );
      if (kind === "review") {
        expect(readonly).toBe(true);
        verifierAttempt++;
        const latest = readFileSync(
          join(workCwd, "artifacts", "host-run.txt"),
          "utf8",
        );
        const archived = join(externalArchive, "host-run.txt");
        const matched =
          existsSync(archived) && readFileSync(archived, "utf8") === latest;
        const payload = matched
          ? {
              verdict: "approved",
              summary: "Host integration evidence archived and verified.",
              findings: [],
            }
          : {
              verdict: "changes_requested",
              summary: "Archive the latest host integration output.",
              findings: [
                {
                  severity: "blocker",
                  path: "artifacts/host-run.txt",
                  detail:
                    "Copy artifacts/host-run.txt to persistent archive without touching tracked files.",
                },
              ],
            };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(payload),
          output: "",
          truncated: false,
        };
        d.engine.runner.finishStep(d.live, step, result);
        return { result, step, report: null };
      }

      expect(readonly).toBe(false);
      if (verifierAttempt === 0) {
        writeRepoFile(
          workCwd,
          "src/calc.mjs",
          "export function add(a, b) { return a + b; }\n",
        );
        writeRepoFile(workCwd, "z_dir/item.txt", "after\n");
        writeRepoFile(workCwd, "README.md", "# Demo\nUpdated.\n");
      } else {
        repairCount++;
        candidateBeforeRepair = d.live.delivery?.view.candidate ?? "";
        mkdirSync(externalArchive, { recursive: true });
        writeFileSync(
          join(externalArchive, "host-run.txt"),
          readFileSync(join(workCwd, "artifacts", "host-run.txt"), "utf8"),
        );
      }

      const report = {
        status: "completed" as const,
        summary: `turn-${verifierAttempt}-${repairCount}`,
      };
      const fb = await check!(JSON.stringify(report), []);
      expect(fb).toBeNull();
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

    expect(hostCheckRuns).toBe(1);
    expect(repairCount).toBe(1);
    expect(verifierAttempt).toBe(2);
    expect(d.live.delivery?.view.candidate).toBe(candidateBeforeRepair);
    expect(
      (d.live.epic as EpicLedgerV1).waves[0].verifierVerdict?.verdict,
    ).toBe("approved");
    expect(
      d.live.run.steps.some(
        (s) =>
          s.kind === "checkpoint" &&
          s.text.includes("Candidate unchanged; verified acceptance retained"),
      ),
    ).toBe(true);

    // Persisted verdict paths must use portable filenames (no Windows ':' ADS).
    const verdictKeys = [...d.records.keys()].filter((key) =>
      key.replaceAll("\\", "/").includes("/verdicts/"),
    );
    expect(verdictKeys.length).toBe(2);
    for (const key of verdictKeys) {
      const base = key.replaceAll("\\", "/").split("/").pop() ?? "";
      expect(base).toMatch(/\.json$/);
      expect(base).not.toContain(":");
      const parsed = JSON.parse(d.records.get(key) ?? "{}");
      expect(["changes_requested", "approved"]).toContain(parsed.verdict);
    }
  });

  it("reports an explicit diagnostic when zero-source-change verifier reuse is refused", async () => {
    const repo = repository("main");
    homes.push(repo.home);
    writeRepoFile(
      repo.root,
      "src/calc.mjs",
      "export function add(a, b) { return 0; }\n",
    );
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed repo");

    const d = repo.delivery("Refused non-source reuse diagnostic", {
      scope: ["src/calc.mjs"],
      checks: [{ name: "present", command: "present" }],
    });
    await d.create();
    d.live.epic = makeEpicLedger(d.id, d.base, 1);

    const origRun = d.engine.runner.run.bind(d.engine.runner);
    d.engine.runner.run = async (targetLive, cwd, operation, runOptions) =>
      "check" in operation
        ? {
            outcome: "completed",
            closed: true,
            exitCode: 0,
            signal: null,
            durationMs: 1,
            text: "",
            output: "OK",
            truncated: false,
          }
        : origRun(targetLive, cwd, operation, runOptions);

    let reviews = 0;
    let feedbackText = "";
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
      if (kind === "review") {
        reviews++;
        const payload =
          reviews === 1
            ? {
                verdict: "changes_requested",
                summary: "Needs repair",
                findings: [{ severity: "blocker", detail: "Fix it" }],
              }
            : {
                verdict: "approved",
                summary: "Approved after real edit",
                findings: [],
              };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          text: JSON.stringify(payload),
          output: "",
          truncated: false,
        };
        d.engine.runner.finishStep(d.live, step, result);
        return { result, step, report: null };
      }

      if (reviews === 0) {
        writeRepoFile(
          workCwd,
          "src/calc.mjs",
          "export function add(a, b) { return a + b; }\n",
        );
        const report = { status: "completed" as const, summary: "initial" };
        expect(await check!(JSON.stringify(report), [])).toBeNull();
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
      }

      // Invalidate reuse by recording a run deviation before a zero-change report.
      d.live.run.deviations = [
        {
          revision: 1,
          item: "manual override",
          reason: "test reuse refusal",
          delivered: "src/calc.mjs",
          waives: [],
        },
      ];
      const firstFb: OwnerFeedback = await check!(
        JSON.stringify({ status: "completed", summary: "no-op" }),
        [],
      );
      feedbackText =
        typeof firstFb === "string" ? firstFb : (firstFb?.prompt ?? "");
      expect(feedbackText).toContain(
        "Cannot reuse verified acceptance without source edits (run recorded deviations)",
      );

      // Clearing the deviation and editing a tracked file lets full re-verification pass.
      delete d.live.run.deviations;
      writeRepoFile(
        workCwd,
        "src/calc.mjs",
        "export function add(a, b) { return Number(a) + Number(b); }\n",
      );
      const report = { status: "completed" as const, summary: "edited" };
      expect(await check!(JSON.stringify(report), [])).toBeNull();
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
    expect(reviews).toBe(2);
    expect(feedbackText).toContain("run recorded deviations");
  });
});
