import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { canonicalJson } from "../src/service/contracts/core.ts";
import type { WorkflowStep } from "../src/service/contracts/workflow.ts";
import { hash } from "../src/service/private-files.ts";
import {
  bindOutcomes,
  caseOutcome,
  decodeRequired,
  runnerInputs,
} from "../src/service/workflow-acceptance.ts";
import { DirectCheckRepair } from "../src/service/workflow-controller.ts";
import {
  assertAcceptanceSteps,
  gateKey,
  prepareAcceptance,
  probeBatches,
  receiptBinding,
  requiredCaseArguments,
} from "../src/service/workflows/acceptance.ts";
import { WorkflowPlanner } from "../src/service/workflows/planner.ts";
import type { WorkflowRunner } from "../src/service/workflows/runner.ts";
import type { Live, StepProcess } from "../src/service/workflows/types.ts";
import { WorkflowVerifier } from "../src/service/workflows/verifier.ts";
import { plan } from "./helpers/workflow-plan.ts";

const selected = {
  runner: "node" as const,
  file: "export.test.js",
  name: "selected rows",
  inputs: [],
  expectation: "selected rows only",
  red: "wrong row count",
};
const probes = [null, "csv"].map((task) => ({ task, ...selected }));
const outcomes = ["Export selected rows only", "Mask phone numbers"].map(
  (result) => ({ result, conditions: [] }),
);
const agreement = { ...plan(), delivery: "working-copy" as const, outcomes };
const store = {
  save() {},
  write() {},
  path() {
    return "";
  },
  assertRunning() {},
  secrets() {
    return [];
  },
  cwdRelative() {
    return "";
  },
  confirmedLinks() {
    return [];
  },
};
async function preflight(required: unknown[], writes = ["export.js"]) {
  let objection: string | null | undefined;
  const runner = {
    boundedPrompt(s: string) {
      return s;
    },
    async worker(...args: unknown[]) {
      const validate = args[9] as (
        text: string,
        secrets: string[],
      ) => Promise<string | null>;
      objection = await validate(
        JSON.stringify({
          tasks: [
            { id: "csv", title: "CSV", writes, instructions: "Update export" },
          ],
          required,
        }),
        [],
      );
      throw new Error("stop at preflight");
    },
  };
  const planner = new WorkflowPlanner(
    store as never,
    runner as never,
    {} as never,
    {} as never,
  );
  await expect(
    planner.planRoute({ run: {} } as Live, "/example", {
      plan: agreement,
    } as never),
  ).rejects.toThrow("stop at preflight");
  return objection;
}
it("refuses a planner that omitted the second approved result, even with overall and task rows", async () => {
  expect(await preflight(probes)).toMatch(/outcome/i);
  const first = probes.map((p) => ({ ...p, outcomes: ["O1"] }));
  expect(await preflight(first)).toMatch(/O2/);
  const second = {
    ...first[0],
    name: "phones masked",
    outcomes: ["O2"],
    red: "plain phone",
  };
  expect(await preflight([...first, { ...second, red: undefined }])).toMatch(
    /O2/,
  );
  expect(await preflight([...first, second])).toBeNull();
  expect(await preflight([...first, second], ["export.test.js"])).toMatch(
    /immutable|fixed/,
  );
  expect(
    await preflight(
      [...first, { ...second, inputs: ["fixtures/data.json"] }],
      ["fixtures"],
    ),
  ).toMatch(/immutable|fixed/);
});
it("distinguishes a preservation baseline from a new behavior and rejects duplicate obligations", () => {
  const preserve = { ...plan(), acceptanceKind: "preserve" as const };
  expect(() => bindOutcomes(preserve, probes)).toThrow(/without red/);
  const green = probes.map(({ red: _red, ...row }) => row);
  expect(bindOutcomes(preserve, green)).toHaveLength(2);
  expect(() => bindOutcomes(preserve, [...green, green[0]])).toThrow(
    /duplicate/,
  );
});

it("keeps a green preservation row in a mixed route without turning empty red into assertion evidence", () => {
  const mixed = {
    ...agreement,
    outcomes: [outcomes[0], { ...outcomes[1], kind: "preserve" as const }],
  };
  const first = probes.map((p) => ({ ...p, outcomes: ["O1"] }));
  const green = {
    ...selected,
    task: null,
    outcomes: ["O1", "O2"],
    name: "keeps formatting",
    red: "",
  };
  const rows = decodeRequired([...first, green], ["csv"]);
  expect(rows[2]).not.toHaveProperty("red");
  const bound = bindOutcomes(mixed, rows);
  expect(bound).toHaveLength(3);
  expect(probeBatches(bound, true).map((batch) => batch.length)).toEqual([
    2, 1,
  ]);
  expect(probeBatches(bound)).toHaveLength(1);
  expect(() =>
    bindOutcomes(
      mixed,
      decodeRequired([{ ...first[0], red: "" }, first[1], green], ["csv"]),
    ),
  ).toThrow(/O1.*red/);
  expect(() =>
    bindOutcomes(
      mixed,
      decodeRequired([...first, { ...green, red: "bogus" }], ["csv"]),
    ),
  ).toThrow(/O2.*without red/);
  expect(() =>
    bindOutcomes(
      agreement,
      decodeRequired([{ ...first[0], red: null }, first[1], green], ["csv"]),
    ),
  ).toThrow(/O1, O2.*red/);
  expect(() =>
    decodeRequired([...first, { ...green, red: 42 }], ["csv"]),
  ).toThrow(/required\[2\]\.red/);
  expect(() => decodeRequired([green], ["csv", "phone"])).toThrow(
    /missing acceptance for csv, phone/,
  );
});

it("never substitutes two different executions of gate A for A and B", () => {
  const id = "run",
    digest = "a".repeat(64),
    tip = "b".repeat(40);
  const stepProcess = new WeakMap<WorkflowStep, StepProcess>();
  const [probe] = decodeRequired(probes, ["csv"]);
  const live = {
    run: { id, epoch: "test", revision: 1 },
    execution: { cwd: "/example" },
    routing: { acceptance: { probes: [probe], digest } },
    verification: { stepProcess },
  } as unknown as Live;
  const step = (id: string, required: string) => {
    const s = {
      id,
      kind: "check",
      status: "completed",
      exitCode: 0,
    } as WorkflowStep;
    stepProcess.set(s, {
      purpose: "acceptance",
      binding: receiptBinding(live),
      candidate: tip,
      revision: 1,
      required,
    });
    return s;
  };
  const c = step("case", hash(canonicalJson([id, digest, probe])));
  const a = { name: "A", command: "typecheck" },
    b = { name: "B", command: "verify" };
  const verify = (...gates: WorkflowStep[]) =>
    assertAcceptanceSteps(live, live, tip, [c, ...gates], [a, b]);
  expect(() =>
    verify(step("A-1", gateKey(a)), step("A-2", gateKey(a))),
  ).toThrow();
  expect(() =>
    verify(step("B", gateKey(b)), step("A", gateKey(a))),
  ).not.toThrow();
  const firstGate = step("A", gateKey(a)),
    secondGate = step("B", gateKey(b));
  live.execution.cwd = "/other";
  expect(() => verify(firstGate, secondGate)).toThrow();
  for (const altered of [
    { cwdRelative: "elsewhere" },
    { tier: "heavy" as const },
    { timeoutMs: 3000 },
  ])
    expect(gateKey({ ...a, ...altered })).not.toBe(gateKey(a));
});
it("does not accept all the right IDs attached to the wrong runner and gate", () => {
  const fixed = { digest: "baseline", probes: decodeRequired(probes, ["csv"]) };
  const stepProcess = new WeakMap<WorkflowStep, StepProcess>();
  const live = {
    run: { id: "run", epoch: "epoch", revision: 1 },
    execution: { cwd: "/project" },
    routing: { acceptance: fixed },
    verification: { stepProcess },
  } as unknown as Live;
  const keys = fixed.probes.map((p) =>
    hash(canonicalJson([live.run.id, fixed.digest, p])),
  );
  const gate = { name: "lint", command: "lint" };
  const step = (id: string, required: string, ...additional: string[]) => {
    const s = {
      id,
      kind: "check",
      status: "completed",
      exitCode: 0,
    } as WorkflowStep;
    stepProcess.set(s, {
      purpose: "acceptance",
      candidate: "tip",
      revision: 1,
      binding: receiptBinding(live),
      required,
      additional,
    });
    return s;
  };
  const verify = (a: WorkflowStep, b: WorkflowStep) =>
    assertAcceptanceSteps(live, live, "tip", [a, b], [gate]);
  expect(() =>
    verify(step("runner", keys[0]), step("lint", gateKey(gate), keys[1])),
  ).toThrow();
  expect(
    verify(step("lint", gateKey(gate)), step("runner", keys[1], keys[0]))
      .caseCount,
  ).toBe(1);
});

it("a named project case uses only an approved reporting command, not Node discovery or a bare exit code", () => {
  const project = {
    ...selected,
    task: null,
    runner: "project",
    check: "pytest",
    file: "test_export.py",
    outcomes: ["O1", "O2"],
  };
  const bound = bindOutcomes(agreement, decodeRequired([project], ["csv"]));
  expect(bound).toHaveLength(2);
  expect(probeBatches(bound)).toHaveLength(1);
  expect(requiredCaseArguments(bound[0], "report.json")).toBeUndefined();
  expect(() =>
    decodeRequired([{ ...project, check: undefined }], ["csv"]),
  ).toThrow();
  expect(() =>
    bindOutcomes(
      agreement,
      bound.map(({ file, ...row }) => row),
    ),
  ).toThrow();
  expect(() => caseOutcome({ exitCode: 1 }, "/fixture", project)).toThrow();
  expect(() =>
    caseOutcome(
      {
        testResults: [
          {
            name: join("/fixture", project.file),
            assertionResults: [{ fullName: project.name, status: "skipped" }],
          },
        ],
      },
      "/fixture",
      project,
    ),
  ).toThrow();
});

it("observes distinct assertion errors in one real node:test batch without accepting a missing case", () => {
  const cwd = mkdtempSync(join(tmpdir(), "case-batch-"));
  const report = join(cwd, "observed.json");
  const second = { ...selected, name: "mask (phone)", red: "plain phone" };
  const batch = [
    { task: null, ...selected },
    { task: "csv", ...second },
  ];
  expect(probeBatches(batch, true)).toHaveLength(1);
  expect(
    probeBatches(
      [...batch, { ...batch[0], name: "preserved", red: undefined }],
      true,
    ),
  ).toHaveLength(2);
  writeFileSync(
    join(cwd, selected.file),
    `import {test} from "node:test"; import assert from "node:assert/strict";
    test("selected rows",()=>assert.fail("wrong row count"));
    test("mask (phone)",()=>assert.fail("plain phone"));
    test("unrelated",()=>assert.fail("must not run"));`,
  );
  const r = spawnSync(
    process.execPath,
    requiredCaseArguments(batch[0], report, batch)!,
    { cwd, encoding: "utf8" },
  );
  expect(r.status, r.stderr).toBe(1);
  const actual = JSON.parse(readFileSync(report, "utf8")),
    names = new Set(batch.map((p) => p.name));
  for (const p of batch) expect(caseOutcome(actual, cwd, p, names)).toBe("red");
  expect(() =>
    caseOutcome(actual, cwd, { ...second, name: "missing" }, names),
  ).toThrow();
  expect(() =>
    caseOutcome(actual, cwd, { ...second, red: selected.red }, names),
  ).toThrow();
});

it("prepares only authored test sources and freezes the post-format bytes after a type repair", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "draft-"));
  const file = "export.test.ts";
  const path = join(cwd, file);
  writeFileSync(join(cwd, selected.file), "original");
  for (const entry of [
    "node_modules/@biomejs/biome/bin/biome",
    "node_modules/typescript/lib/typescript.js",
    "tsconfig.json",
  ]) {
    mkdirSync(dirname(join(cwd, entry)), { recursive: true });
    writeFileSync(join(cwd, entry), "{}");
  }
  const required = [
    ...probes,
    { ...selected, file, task: null, inputs: ["fixtures/data.ts"] },
  ];
  const live = {
    run: { id: "run" },
    delivered: new Set(),
    routing: { planned: { required } },
  } as unknown as Live;
  let tries = 0,
    baselines = 0;
  const calls: string[] = [];
  const check: WorkflowRunner["check"] = async (
    _live,
    dir,
    command,
    title,
    process,
    args,
  ) => {
    expect(live.routing.acceptance).toBeUndefined();
    expect(dir).toBe(cwd);
    expect(process?.purpose).toBe("test-draft");
    expect(command.cwdRelative).toBe("");
    expect(args?.at(-1)).toBe(file);
    expect(args).not.toContain(selected.file);
    expect(args).not.toContain("fixtures/data.ts");
    calls.push(title);
    if (args?.includes("--write")) {
      expect(args[1]).toBe("format");
      expect(readFileSync(path, "utf8")).toBe(tries ? "repaired" : "draft");
      writeFileSync(path, tries ? "formatted" : "formatted draft");
    }
    const failed = !!args?.includes("-e") && ++tries === 1;
    return {
      step: { id: title },
      result: {
        closed: true,
        exitCode: failed ? 1 : 0,
        outcome: failed ? "failed" : "completed",
        output: failed ? file + "(163,7): error TS7023: return type" : "",
      },
    } as never;
  };
  const verifier = new WorkflowVerifier(
    store as never,
    {
      check,
      success(result: { exitCode: number }) {
        expect(result.exitCode).toBe(0);
      },
    } as never,
    {} as never,
    {} as never,
  );
  await prepareAcceptance(
    store as never,
    {
      async editAttempt() {
        writeFileSync(path, "draft");
        mkdirSync(join(cwd, "fixtures"));
        writeFileSync(join(cwd, "fixtures/data.ts"), "literal");
      },
      prepareDraft: verifier.prepareDraft.bind(verifier),
      async runAssignment(
        _l: Live,
        _cwd: string,
        _p: unknown,
        _s: string,
        lifecycle: { initial(): Promise<void>; postCheck(): Promise<void> },
      ) {
        await lifecycle.initial();
        const first = lifecycle.postCheck();
        await expect(first).rejects.toBeInstanceOf(DirectCheckRepair);
        await expect(first).rejects.toMatchObject({
          decision: { work: [{ writes: [file] }] },
        });
        expect(live.routing.acceptance).toBeUndefined();
        writeFileSync(path, "repaired");
        await lifecycle.postCheck();
      },
      async requiredChecks() {
        baselines++;
        expect(live.routing.acceptance?.inputs[file]).toBe(hash("formatted"));
        return [];
      },
    } as never,
    live,
    cwd,
    {
      digest: "abc",
      plan: { ...plan(), testTools: ["biome", "typescript"] },
    } as never,
  );
  expect(baselines).toBe(1);
  expect(tries).toBe(2);
  expect(calls).toHaveLength(6);
  expect(calls.slice(0, 3)).toEqual(calls.slice(3));
  await expect(
    verifier.prepareDraft(live, cwd, [file], required, ["biome"]),
  ).rejects.toThrow(/stale/);
  expect(live.routing.acceptance?.inputs).toEqual({
    [file]: hash("formatted"),
    [selected.file]: hash("original"),
    "fixtures/data.ts": hash("literal"),
  });
});

it("does not give the author an existing test file or launch it just to reuse existing cases", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "existing-"));
  writeFileSync(join(cwd, selected.file), "original assertions");
  const live = {
    run: { id: "run" },
    routing: { planned: { required: probes } },
  } as unknown as Live;
  let observed = false;
  await prepareAcceptance(
    store as never,
    {
      async requiredChecks() {
        observed = true;
        return [];
      },
      async runAssignment() {
        throw Error("unexpected author");
      },
    } as never,
    live,
    cwd,
    { digest: "abc", plan: plan() } as never,
  );
  expect(observed).toBe(true);
  expect(live.routing.acceptance?.inputs[selected.file]).toBe(
    hash("original assertions"),
  );
  expect(live.routing.acceptance?.runner).toEqual(
    runnerInputs(cwd, "", [], probes),
  );
});
