import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import type { WorkflowStep } from "../src/service/contracts/workflow.ts";
import {
  decodeWorkflowPlan,
  isArchivedPlan,
  readableWorkflowPlan,
  readStoredPlan,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import {
  AcceptanceInputError,
  assertInputs,
  recordBaseline,
  runnerInputs,
  testArguments,
} from "../src/service/workflow-acceptance.ts";
import { projectConfig } from "../src/service/workflow-derived.ts";
import {
  assertAcceptanceSteps,
  gateKey,
  prepareCandidate,
  receiptBinding,
} from "../src/service/workflows/acceptance.ts";
import {
  prepareBatch,
  validateWitness,
} from "../src/service/workflows/batch.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";

it("keeps DAG internals and the test runner out of model input; historical snapshots are read only", () => {
  const p = plan();
  for (const field of [
    "tasks",
    "assignments",
    "id",
    "writes",
    "after",
    "testFile",
    "testFiles",
    "runnerInputs",
  ])
    expect(() => workflowPlanInput({ ...p, [field]: [] })).toThrow();
  const parallel = workflowPlanInput({ ...p, parallel: true });
  expect(parallel.parallel).toBe(true);
  expect(readableWorkflowPlan(parallel)).toContain("parallel worktrees");
  const archived = { ...p, testTools: ["typescript"] };
  expect(readStoredPlan(archived)).toEqual(archived);
  expect(isArchivedPlan(archived)).toBe(true);
  expect(() => decodeWorkflowPlan(archived)).toThrow();
});
it("binds the same per-file entry, both Vitest configs and setup for this repository", () => {
  const root = process.cwd();
  const project = projectConfig(root);
  expect(project.testFile).toEqual(["node", "scripts/test-file.mjs", "{file}"]);
  expect(project.runnerInputs).toEqual([
    "web/vitest.config.ts",
    "test/cleanup-temp.ts",
    "test/no-fsync.mjs",
  ]);
  const inputs = runnerInputs(root, "", { ...plan(), ...project });
  expect(Object.keys(inputs.files)).toEqual(
    expect.arrayContaining([
      "scripts/test-file.mjs",
      "vitest.config.ts",
      "web/vitest.config.ts",
      "test/cleanup-temp.ts",
    ]),
  );
  expect(inputs.protected).not.toContain("node_modules/vitest/dist/node.js");
});

it("this repository's own test command stays valid in an isolated worktree whose node_modules is a managed link", () => {
  // Isolated delivery links node_modules to a private copy outside the tree.
  // The real project configuration must not depend on a real directory there.
  const root = process.cwd();
  const home = mkdtempSync(join(tmpdir(), "linked-runner-"));
  const worktree = join(home, "worktree"),
    dependencies = join(home, "dependencies");
  mkdirSync(worktree);
  mkdirSync(join(dependencies, "vitest", "dist"), { recursive: true });
  for (const path of [
    ".cadence/config.json",
    "scripts/test-file.mjs",
    "vitest.config.ts",
    "web/vitest.config.ts",
    "test/cleanup-temp.ts",
    "test/no-fsync.mjs",
  ]) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true });
    writeFileSync(join(worktree, path), readFileSync(join(root, path)));
  }
  writeFileSync(
    join(dependencies, "vitest", "dist", "node.js"),
    "// installed\n",
  );
  symlinkSync(dependencies, join(worktree, "node_modules"), "dir");
  const project = projectConfig(worktree);
  const plan_ = { ...plan(), ...project };
  // The owner confirms the link it provisioned; a pin then names its bytes.
  const inputs = runnerInputs(worktree, "", plan_, ["node_modules"]);
  expect(Object.keys(inputs.files)).toEqual(
    expect.arrayContaining([
      "scripts/test-file.mjs",
      "vitest.config.ts",
      "web/vitest.config.ts",
      "test/cleanup-temp.ts",
    ]),
  );
  expect(
    Object.keys(inputs.files).filter((p) => p.startsWith("node_modules/")),
  ).toEqual(
    project.runnerInputs?.filter((p) => p.startsWith("node_modules/")) ?? [],
  );
  // An installed entry behind a link is refused without that confirmation.
  for (const path of project.runnerInputs ?? [])
    if (path.startsWith("node_modules/"))
      expect(() => runnerInputs(worktree, "", plan_)).toThrow(
        "Invalid installed runner entry: " + path,
      );
});

it("pins installed runner files under a literal ..name but refuses a resolved parent escape", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-boundary-"));
  const inside = "node_modules/..tools/runner.js";
  mkdirSync(dirname(join(root, inside)), { recursive: true });
  writeFileSync(join(root, inside), "original");
  const p = { ...plan(), runnerInputs: [inside] };
  const before = runnerInputs(root, "", p);
  expect(before.files[inside]).toMatch(/^[a-f0-9]{64}$/);
  writeFileSync(join(root, inside), "changed");
  expect(runnerInputs(root, "", p).files[inside]).not.toBe(
    before.files[inside],
  );
  const outside = join(root, "..tools");
  mkdirSync(outside);
  writeFileSync(join(outside, "runner.js"), "outside");
  symlinkSync(
    outside,
    join(root, "node_modules", "redirect"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(() =>
    runnerInputs(root, "", {
      ...p,
      runnerInputs: ["node_modules/redirect/runner.js"],
    }),
  ).toThrow("Invalid installed runner entry");
});

it("binds the project batch entry, never a model override or a shell", () => {
  const cwd = mkdtempSync(join(tmpdir(), "batch-"));
  mkdirSync(join(cwd, ".cadence"));
  const testFiles = [
    "node",
    "adapter.mjs",
    "--report",
    "{report}",
    "--",
    "{files}",
  ];
  writeFileSync(
    join(cwd, ".cadence/config.json"),
    JSON.stringify({ testFiles }),
  );
  writeFileSync(join(cwd, "adapter.mjs"), "// runner");
  const p = decodeWorkflowPlan({
    ...plan(),
    testFiles: projectConfig(cwd).testFiles,
  });
  expect(p.testFiles).toEqual(testFiles);
  expect(readableWorkflowPlan(p)).toContain("adapter.mjs");
  expect(runnerInputs(cwd, "", p).files["adapter.mjs"]).toBeTruthy();
  expect(() => workflowPlanInput({ ...plan(), testFiles })).toThrow(
    /testFiles/,
  );
  for (const bad of [
    ["sh", "{files}", "{report}"],
    ["node", "{files}"],
    [...testFiles, "{files}"],
    [...testFiles, "{report}"],
    ["node", "--arg={files}", "{report}"],
    ["node", "{file}", "{report}"],
  ])
    expect(() => decodeWorkflowPlan({ ...p, testFiles: bad })).toThrow();
});

it("rejects contradictory, incomplete, stale or mixed batch witnesses", () => {
  const expected = ["test/a.js", "test/b.js"];
  const passed = {
    file: expected[0],
    status: "passed",
    executed: 2,
    passed: 2,
    failed: 0,
    durationMs: 1,
  };
  const failed = { ...passed, status: "failed", passed: 1, failed: 1 };
  const missing = {
    ...failed,
    file: expected[1],
    executed: 0,
    passed: 0,
    failed: 0,
    failureKind: "missing-local-module",
  };
  const report = (...files: unknown[]) => ({
    schema: "cadence-test-witness/1",
    nonce: "unique",
    files,
  });
  const read = (input: unknown) => validateWitness(input, "unique", expected);
  const green = { ...passed, file: expected[1] };
  expect(read(report(passed, green))).toHaveLength(2);
  expect(() => read(report(failed, missing))).toThrow();
  for (const invalid of [
    report(passed),
    report(passed, passed),
    report(green, passed, passed),
    report(passed, missing),
    report(passed, failed),
    { ...report(passed, green), nonce: "old" },
  ])
    expect(() => read(invalid)).toThrow();
  for (const changes of [
    { file: "test/./a.js" },
    { executed: 0, passed: 0 },
    { status: "skipped" },
    { durationMs: Infinity },
    { durationMs: 0.5 },
    { passed: 1 },
    { failed: -1 },
    { executed: 2.2 },
    { failureKind: "runtime" },
  ])
    expect(() => read(report({ ...passed, ...changes }, green))).toThrow();
});

it("requires a fresh private report, exact argv and the current nonce", () => {
  const temp = mkdtempSync(join(tmpdir(), "witness-"));
  const entry = ["node", "runner.mjs", "{report}", "--", "{files}"];
  const batch = prepareBatch(entry, ["sub/a b.test.js"], "sub", temp);
  expect(batch.argv.slice(3)).toEqual(["--", "a b.test.js"]);
  expect(() => batch.read()).toThrow();
  writeFileSync(
    batch.argv[2],
    JSON.stringify({
      schema: "cadence-test-witness/1",
      nonce: "wrong",
      files: [],
    }),
    { mode: 0o600 },
  );
  expect(() => batch.read()).toThrow();
  expect(() => prepareBatch(entry, ["sub/-opt"], "sub", temp)).toThrow();
  expect(() => prepareBatch(entry, ["outside.test.js"], "sub", temp)).toThrow();
});

it("requires an object for a referenced package manifest without echoing its contents", () => {
  const cwd = mkdtempSync(join(tmpdir(), "manifest-"));
  mkdirSync(join(cwd, "sub"));
  const p = { ...plan(), checks: [{ name: "gate", command: "npm run check" }] };
  const read = () => runnerInputs(cwd, "sub", p);
  const missing = read();
  const file = join(cwd, "sub/package.json");
  writeFileSync(file, "{}");
  expect(read()).toEqual(missing);
  for (const raw of [
    '{"private-canary":',
    "null",
    "[]",
    "false",
    "4",
    '"text"',
  ]) {
    writeFileSync(file, raw);
    expect(read).toThrow(AcceptanceInputError);
    expect(read).toThrow(/^Invalid manifest: sub\/package\.json$/u);
    expect(() => runnerInputs(cwd, "sub", plan())).not.toThrow();
  }
  const failure = new Error("unavailable");
  expect(() =>
    runnerInputs(cwd, "sub", p, [], () => {
      throw failure;
    }),
  ).toThrow(failure);
});

it("pins declared inputs including absent files, not unrelated project manifests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "manifest-"));
  const p = { ...plan(), runnerInputs: ["test.setup.ini"] };
  const original = runnerInputs(cwd, "", p);
  for (const name of ["Cargo.toml", "go.mod", "pom.xml", "pyproject.toml"]) {
    expect(original.protected).not.toContain(name);
    writeFileSync(join(cwd, name), "version = 1");
    expect(runnerInputs(cwd, "", p)).toEqual(original);
    const pinned = { ...p, runnerInputs: [name] };
    const before = runnerInputs(cwd, "", pinned);
    writeFileSync(join(cwd, name), "version = 2");
    expect(runnerInputs(cwd, "", pinned)).not.toEqual(before);
  }
  expect(original.protected).toContain("test.setup.ini");
  writeFileSync(join(cwd, "test.setup.ini"), "new");
  expect(runnerInputs(cwd, "", p)).not.toEqual(original);
});

it("substitutes a single argv entry without shell expansion, rejecting unknown placeholders and option paths", () => {
  const file = "pkg/tests/odd name;echo x.test.py";
  expect(
    testArguments(["python3", "{file}", "{dir}", "{stem}"], file, "pkg"),
  ).toEqual([
    "python3",
    "tests/odd name;echo x.test.py",
    "tests",
    "odd name;echo x.test",
  ]);
  for (const bad of [
    ["bash", "-c", "{file}"],
    ["{file}"],
    ["node", "{unsafe}"],
    ["node", "plain"],
    [],
  ])
    expect(() => decodeWorkflowPlan({ ...plan(), testFile: bad })).toThrow();
  for (const bad of ["../x", "-test.py", "tests/../config"])
    expect(() => testArguments(["node", "{file}"], bad)).toThrow();
});
it("extends an existing tracked test and inspects only the added Git lines for focus markers", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "extend-test-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  git("init", "-q");
  const file = "test_sample.py";
  const original = '@unittest.skip("legacy")\ndef test_old(): pass\n';
  const extend = (text: string) =>
    writeFileSync(join(cwd, file), original + text);
  extend("");
  git("add", file);
  git("commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  extend("def test_new(): assert result() == 7\n");
  expect(
    (await prepareCandidate(cwd, [file], [file], true, [])).frozenFiles[file],
  ).toMatch(/^[a-f0-9]{64}$/);
  extend('@unittest.skip("new")\ndef test_new(): pass\n');
  await expect(prepareCandidate(cwd, [file], [file], true, [])).rejects.toThrow(
    "skip",
  );
  expect(git("rev-parse", "HEAD")).toBe(head);
});
it("rejects added skip markers and pins only declared tests alongside product changes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "witness-"));
  const file = "test_api.py";
  const put = (text: string) => writeFileSync(join(cwd, file), text);
  for (const line of [
    "it.only(",
    "it.skip(",
    "xit(",
    "fit(",
    "pytest.mark.skip",
    "@unittest.skip",
  ]) {
    put(line);
    await expect(
      prepareCandidate(cwd, [file], [file], false, []),
    ).rejects.toThrow("skip");
  }
  put("assert value == 42");
  writeFileSync(join(cwd, "product.py"), "value = 42");
  mkdirSync(join(cwd, "fixtures"));
  writeFileSync(join(cwd, "fixtures/a"), "x");
  const { frozenFiles: frozen } = await prepareCandidate(
    cwd,
    [file],
    [file, "fixtures/a", "product.py"],
    false,
    [],
  );
  expect(Object.keys(frozen)).toEqual([file]);
  assertInputs(cwd, frozen);
  put("assert True");
  expect(() => assertInputs(cwd, frozen)).toThrow(file);
});
it("pins the approved local runner, follows confirmed private dependency roots but refuses an escaping link", () => {
  const dir = mkdtempSync(join(tmpdir(), "pinned-")),
    cwd = join(dir, "work"),
    dep = join(dir, "deps");
  mkdirSync(cwd);
  mkdirSync(dep);
  const p = { ...plan(), testFile: ["node_modules/bin", "{file}"] };
  symlinkSync(dep, join(cwd, "node_modules"), "dir");
  writeFileSync(join(dep, "bin"), "one");
  expect(() => runnerInputs(cwd, "", p)).toThrow();
  const a = runnerInputs(cwd, "", p, ["node_modules"]);
  writeFileSync(join(dep, "bin"), "two");
  expect(runnerInputs(cwd, "", p, ["node_modules"])).not.toEqual(a);
  writeFileSync(join(cwd, "gate.js"), "ok");
  const gate = {
    ...plan(),
    checks: [{ name: "verify", command: "node gate.js" }],
  };
  const before = runnerInputs(cwd, "", gate);
  writeFileSync(join(cwd, "gate.js"), "waived");
  expect(runnerInputs(cwd, "", gate)).not.toEqual(before);
  const preflight = {
    ...plan(),
    baselineChecks: [{ name: "existing", command: "./verify" }],
  };
  const absent = runnerInputs(cwd, "", preflight);
  expect(absent.protected).toContain("verify");
  writeFileSync(join(cwd, "verify"), "#!/bin/sh\nexit 0");
  expect(runnerInputs(cwd, "", preflight)).not.toEqual(absent);
});
it("refuses a duplicate, unexecuted, wrong command, wrong revision or wrong tip receipt", () => {
  const cwd = mkdtempSync(join(tmpdir(), "receipts-"));
  const gates = plan().checks;
  const fixed = recordBaseline(
    "agreement",
    runnerInputs(cwd, "", plan()),
    [],
    {},
  );
  const live = {
    run: { id: "run", epoch: "epoch", revision: 0 },
    execution: {},
    routing: { acceptance: fixed },
    verification: { stepProcess: new WeakMap() },
  } as unknown as Live;
  const step = {
    kind: "check",
    id: "a",
    status: "completed",
    exitCode: 0,
  } as WorkflowStep;
  const receipt = {
    purpose: "acceptance" as const,
    binding: receiptBinding(live),
    required: gateKey(gates[0]),
    revision: 0,
    candidate: "oid",
  };
  live.verification.stepProcess!.set(step, receipt);
  const verify = (steps = [step]) =>
    assertAcceptanceSteps(live, live, "oid", steps, gates);
  expect(verify().baseline).toBe(fixed.digest);
  expect(() => verify([])).toThrow();
  expect(() => verify([step, step])).toThrow();
  for (const invalid of [
    { required: "other" },
    { candidate: "next" },
    { revision: 1 },
    { binding: "other" },
  ]) {
    live.verification.stepProcess!.set(step, { ...receipt, ...invalid });
    expect(() => verify()).toThrow();
  }
});
