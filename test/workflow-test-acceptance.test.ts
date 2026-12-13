import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { WorkflowStep } from "../src/service/contracts/workflow.ts";
import {
  decodeWorkflowPlan,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import type { Live, StepProcess } from "../src/service/workflows/types.ts";

import { plan } from "./helpers/workflow-plan.ts";

it("publishes one agreement shape, without versions, assignments or obsolete gate switches", () => {
  const draft = plan();
  expect(draft).not.toHaveProperty("version");
  expect(draft).not.toHaveProperty("tasks");
  expect(workflowPlanInput(draft)).toEqual(draft);
  expect(decodeWorkflowPlan(draft)).toEqual(draft);
  for (const extra of [
    { version: 6 },
    { version: 7 },
    { tasks: [] },
    { reviewReads: [] },
    { checks: [{ name: "test", command: "test", target: "skip" }] },
  ]) {
    expect(() => decodeWorkflowPlan({ ...draft, ...extra })).toThrow();
    expect(() => workflowPlanInput({ ...draft, ...extra })).toThrow();
  }
  expect(() =>
    workflowPlanInput({
      ...draft,
      setup: [{ name: "prepare", command: "build", placement: "target" }],
    }),
  ).toThrow(/target/);
});

const cwd = "/repo";
const item = {
  file: "test/output.test.ts",
  name: "output combines both tasks",
  red: "expected 0 to be 2",
};
const report = (status: string, failureMessages: string[] = []) => ({
  testResults: [
    {
      name: join(cwd, item.file),
      assertionResults: [{ fullName: item.name, status, failureMessages }],
    },
  ],
});
it("only a named assertion failure qualifies as the expected red", async () => {
  const { caseOutcome } = await import("../src/service/workflow-acceptance.ts");
  expect(
    caseOutcome(
      report("failed", ["AssertionError: expected 0 to be 2"]),
      cwd,
      item,
    ),
  ).toBe("red");
  expect(caseOutcome(report("passed"), cwd, item)).toBe("passed");
  for (const invalid of [
    report("pending"),
    report("skipped"),
    report("failed", ["missing dependency"]),
    report("failed", [
      "AssertionError: expected 0 to be 2",
      "Error: fixture teardown failed",
    ]),
    {
      testResults: [
        {
          ...report("failed", ["AssertionError: expected 0 to be 2"])
            .testResults[0],
          message: "fixture teardown failed",
        },
      ],
    },
    report("failed", ["AssertionError: fixture crashed"]),
    report("failed", [
      "Error: fixture crashed mentioning AssertionError: expected 0 to be 2",
    ]),
    report("failed", ["AssertionError: unrelated\n    at expected 0 to be 2"]),
    { testResults: [] },
    report("passed").testResults,
    {
      testResults: [
        ...report("passed").testResults,
        ...report("passed").testResults,
      ],
    },
  ])
    expect(() => caseOutcome(invalid, cwd, item)).toThrow();
  expect(() => caseOutcome(report("passed"), "/other", item)).toThrow();
});
it("binds test, fixture and execution entry bytes without freezing unrelated tests", async () => {
  const { freezeInputs, assertInputs } = await import(
    "../src/service/workflow-acceptance.ts"
  );
  const dir = mkdtempSync(join(tmpdir(), "required-inputs-"));
  const paths = ["case.ts", "fixture", "runner"];
  for (const path of paths) writeFileSync(join(dir, path), randomUUID());
  const pinned = freezeInputs(dir, paths);
  writeFileSync(join(dir, "development.test.ts"), "additional case");
  expect(() => assertInputs(dir, pinned)).not.toThrow();
  for (const path of paths) {
    const digest = freezeInputs(dir, paths);
    writeFileSync(join(dir, path), "weakened");
    expect(() => assertInputs(dir, digest)).toThrow();
  }
});

it("rejects another candidate, baseline, revision, duplicate receipt and unexecuted gate", async () => {
  const { assertAcceptanceSteps, gateKey } = await import(
    "../src/service/workflows/acceptance.ts"
  );
  const { hash } = await import("../src/service/private-files.ts");
  const { canonicalJson } = await import("../src/service/contracts/core.ts");
  const probe = {
    task: null,
    check: "present",
    inputs: [],
    expectation: "present",
  };
  const id = randomUUID(),
    digest = "a".repeat(64),
    tip = "b".repeat(40);
  const required = {
    id: "required",
    kind: "check" as const,
    status: "completed" as const,
    exitCode: 0,
    truncated: false,
    text: "",
  };
  const gate = { ...required, id: "gate" };
  const receipt = {
    purpose: "acceptance" as const,
    binding: hash(canonicalJson([id, "epoch", digest, { cwd: "/test" }])),
    candidate: tip,
    revision: 7,
  };
  const receipts = new WeakMap<WorkflowStep, StepProcess>();
  const fixed = {
    probes: [probe],
    digest,
    runner: { node: process.version, scripts: {}, files: {} },
    inputs: {},
  };
  const live = {
    run: { id, epoch: "epoch", revision: 7 },
    execution: { cwd: "/test" },
    routing: { acceptance: fixed },
    verification: { stepProcess: receipts },
  } as unknown as Live;
  const claim = hash(canonicalJson([id, digest, probe]));
  const expected = { name: "gate", command: "verify" };
  receipts.set(gate, { ...receipt, required: gateKey(expected) });
  const verify = (steps = [required, gate]) =>
    assertAcceptanceSteps(live, live, tip, steps, [expected]);
  for (const change of [
    { candidate: "different" },
    { purpose: "baseline" as const },
    { revision: 6 },
    { required: "another member" },
  ]) {
    receipts.set(required, { ...receipt, required: claim, ...change });
    expect(() => verify()).toThrow();
  }
  receipts.set(required, { ...receipt, required: claim });
  expect(() => verify()).not.toThrow();
  expect(() => verify([required, required])).toThrow();
  expect(() => verify([required])).toThrow();
  receipts.delete(gate);
  expect(() => verify()).toThrow();
});

it("pins a literal Vitest script in a confirmed private dependency copy without accepting arbitrary links", async () => {
  const { runnerInputs, freezeInputs } = await import(
    "../src/service/workflow-acceptance.ts"
  );
  const base = mkdtempSync(join(tmpdir(), "literal-runner-"));
  const dir = join(base, "checkout"),
    deps = join(base, "private");
  mkdirSync(dir);
  mkdirSync(join(deps, "vitest/dist"), { recursive: true });
  for (const file of ["vitest.mjs", "dist/cli.js", "package.json"])
    writeFileSync(join(deps, "vitest", file), "runner");
  symlinkSync(deps, join(dir, "node_modules"), "junction");
  const cli = "node_modules/vitest/vitest.mjs";
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      scripts: { verify: `node ${cli} run --config unit/vitest.config.ts` },
    }),
  );
  const observe = (confirmed: string[]) =>
    runnerInputs(
      dir,
      "",
      ["bun run verify"],
      [
        {
          task: null,
          file: "panel.test.ts",
          name: "rounded",
          inputs: [],
          expectation: "emit once",
        },
      ],
      confirmed,
    );
  const before = observe(["node_modules"]);
  expect(before.files[cli]).toMatch(/^[0-9a-f]{64}$/);
  expect(() => observe([])).toThrow();
  expect(() => freezeInputs(dir, [cli])).toThrow();
  writeFileSync(join(dir, cli), "substituted");
  expect(observe(["node_modules"]).files[cli]).not.toEqual(before.files[cli]);
  symlinkSync(dir, join(deps, "foreign"), "junction");
  writeFileSync(join(dir, "outside.js"), "outside");
  expect(() =>
    runnerInputs(
      dir,
      "",
      ["node node_modules/foreign/outside.js"],
      [],
      ["node_modules"],
    ),
  ).toThrow();
});

it("binds the script selected by the approved package command and the default runner configuration", async () => {
  const { runnerInputs } = await import(
    "../src/service/workflow-acceptance.ts"
  );
  const dir = mkdtempSync(join(tmpdir(), "required-entries-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ scripts: { verify: "node gate.js" } }),
  );
  writeFileSync(join(dir, "gate.js"), "original gate");
  const probe = {
    task: null,
    file: "case.test.ts",
    name: "registered",
    inputs: [],
    expectation: "result",
  };
  mkdirSync(join(dir, "node_modules/vitest/dist"), { recursive: true });
  for (const entry of ["vitest.mjs", "package.json", "dist/cli.js"])
    writeFileSync(join(dir, "node_modules/vitest", entry), "runner");
  const observe = () => runnerInputs(dir, "", ["bun run verify"], [probe]);
  const fixed = observe();
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "unrelated", scripts: { verify: "node gate.js" } }),
  );
  expect(observe()).toEqual(fixed);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ scripts: { verify: "node ./gate.js" } }),
  );
  const revised = observe();
  expect(revised.wiring).not.toEqual(fixed.wiring);
  expect({ ...revised, wiring: fixed.wiring }).toEqual(fixed);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ scripts: { verify: "node gate.js" } }),
  );
  symlinkSync(join(dir, "gate.js"), join(dir, "vite.config.mts"));
  expect(observe).toThrow();
  const { unlinkSync } = await import("node:fs");
  unlinkSync(join(dir, "vite.config.mts"));
  writeFileSync(
    join(dir, "node_modules/vitest/dist/cli.js"),
    "different runner",
  );
  expect(observe()).not.toEqual(fixed);
  writeFileSync(join(dir, "node_modules/vitest/dist/cli.js"), "runner");
  writeFileSync(join(dir, "gate.js"), "weakened");
  expect(observe()).not.toEqual(fixed);
  writeFileSync(join(dir, "gate.js"), "original gate");
  writeFileSync(join(dir, "vitest.config.ts"), "changed budget");
  expect(observe()).not.toEqual(fixed);
});
