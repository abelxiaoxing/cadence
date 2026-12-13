import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { WorkflowStep } from "../src/service/contracts/workflow.ts";
import type { Live } from "../src/service/workflows/types.ts";
import type { RunResult } from "../src/task-types.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

// Unit boundary only: retained-record reads, not fabricated process success.
function fixture() {
  const records = new Map<
    string,
    { stepId: string; result: RunResult; operation?: unknown }
  >();
  const reads: string[] = [];
  const secret = "fixture-private-literal";
  const live = {
    run: { id: randomUUID() },
    ...livePhases(),
  } as unknown as Live;
  const { runner } = createWorkflowStack({
    cwd: "unused",
    root: "unused",
    o: {
      secrets: () => [secret],
      coordination: {
        files: {
          read(path: string) {
            reads.push(path);
            const key = path.split(/[\\/]/).at(-1) ?? "";
            const record = records.get(key);
            return record
              ? { bytes: Buffer.from(JSON.stringify(record)) }
              : undefined;
          },
        },
      },
    },
  });
  const step = (overrides: Partial<WorkflowStep> = {}): WorkflowStep => ({
    id: `check-${randomUUID()}`,
    kind: "check",
    status: "failed",
    text: "Generic status preview, not the actual diagnostic",
    exitCode: 1,
    truncated: false,
    ...overrides,
  });
  const record = (
    s: WorkflowStep,
    value: Partial<RunResult> = {},
    operation?: unknown,
  ) => {
    const body = {
      stepId: s.id,
      ...(operation ? { operation } : {}),
      result: {
        outcome: "failed",
        exitCode: 1,
        closed: true,
        signal: null,
        durationMs: 1,
        truncated: false,
        text: "generic summary",
        output: "actual check diagnostic",
        ...value,
      } satisfies RunResult,
    };
    records.set(
      `${createHash("sha256").update(s.id).digest("hex")}.json`,
      body,
    );
    return body;
  };
  return {
    evidence: (steps: WorkflowStep[], operations = false) =>
      runner.evidence(live, steps, operations),
    reads,
    secret,
    step,
    record,
  };
}
it("passes native outcomes and bounded redacted head/tail diagnostics, not generic previews", () => {
  const f = fixture();
  const step = f.step({ id: `check-${f.secret}-${randomUUID()}` });
  f.record(step, {
    output: `DIAGNOSTIC_START ${f.secret}\n${"漢字".repeat(10000)}\nDIAGNOSTIC_END ${f.secret}`,
  });
  const text = f.evidence([step]);
  expect(text).toContain('"exitCode":1');
  expect(text).toContain('"closed":true');
  expect(text).toContain("DIAGNOSTIC_START");
  expect(text).toContain("DIAGNOSTIC_END");
  expect(text).toContain("[excerpt: middle omitted]");
  expect(text).toContain("[redacted]");
  expect(text).not.toContain(f.secret);
  expect(text).not.toContain(step.text);
  expect(text).not.toContain("�");
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
});
it("reads only the requested round and keeps review rejection distinct from native zero", () => {
  const f = fixture();
  const old = f.step(),
    current = f.step(),
    review = f.step({ kind: "review", exitCode: 0 });
  f.record(old, { output: "OLD_FAILURE" });
  f.record(current, { output: "CURRENT_FAILURE", truncated: true });
  f.record(review, {
    outcome: "completed",
    exitCode: 0,
    text: '{"approved":false,"blockingIssues":["REVIEW_REASON"]}',
    output: "not the selected review verdict",
  });
  const text = f.evidence([current, review]);
  expect(f.reads).toHaveLength(2);
  expect(text).not.toContain("OLD_FAILURE");
  expect(text).toContain("CURRENT_FAILURE");
  expect(text).toContain('"truncated":true');
  expect(text).toContain("REVIEW_REASON");
  expect(text).not.toContain("not the selected review verdict");
  expect(text).toContain('"outcome":"completed"');
  expect(text).toContain('"status":"failed"');
  expect(text).toContain('"exitCode":0');
});
it("keeps every check identity within the prompt budget and refuses missing or mismatched evidence", () => {
  const f = fixture();
  const steps = Array.from({ length: 17 }, () =>
    f.step({ id: `${"驗".repeat(80)}-${randomUUID()}` }),
  );
  for (const step of steps) f.record(step, { output: "x".repeat(20000) });
  const text = f.evidence(steps);
  for (const step of steps) expect(text).toContain(step.id);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  const missing = f.step();
  expect(() => f.evidence([missing])).toThrow("unavailable");
  f.record(missing).stepId = randomUUID();
  expect(() => f.evidence([missing])).toThrow("corrupt-selected");
});

it("silent setup failure carries its exact command, cwd and unset environment into diagnosis and repair", () => {
  const f = fixture(),
    step = f.step();
  f.record(
    step,
    { output: "" },
    {
      command: {
        name: "branch",
        command: `git symbolic-ref -q HEAD; echo ${f.secret}`,
      },
      cwd: "/owned/child/subdir",
      checkoutRoot: "/owned/child",
      placement: "child",
      target: { checkoutRoot: "/target", branch: "refs/heads/main" },
      environment: { TMPDIR: null, TEMP: null, TMP: null },
    },
  );
  const evidence = f.evidence([step], true);
  expect(evidence).toContain("git symbolic-ref -q HEAD");
  expect(evidence).toContain("/owned/child/subdir");
  expect(evidence).toContain('"placement":"child"');
  expect(evidence).toContain('"TMPDIR":null');
  expect(evidence).toContain('"branch":"refs/heads/main"');
  expect(evidence).not.toContain(f.secret);
  expect(evidence).toContain("[redacted]");
  expect(Buffer.byteLength(evidence)).toBeLessThanOrEqual(8192);
  expect(f.evidence([step])).not.toContain("Recorded execution context");
});
it("retained results without context explicitly report it unrecorded instead of inventing a resource", () => {
  const f = fixture(),
    step = f.step();
  f.record(step);
  expect(f.evidence([step], true)).toContain(
    "No permission to inspect private records or invent missing prerequisites",
  );
});

it("filters settled check noise before budgeting without rewriting retained output or losing a related hint", () => {
  const f = fixture();
  const failed = f.step(),
    passed = f.step({ status: "completed", exitCode: 0 });
  const issue = `src/panel.ts format ━━━━━\n\n  × Wrong layout ${f.secret}\n\n  i Use this layout:\n    - bad\n    + good`;
  const output = [
    "✓ web types 1.2s",
    "✗ lint 0.5s",
    "src/other.ts:1:4 lint/style/useTemplate ━━━━━\n\n  i Irrelevant tip.\n    1 │ unrelated code",
    "src/theme.css:9:4 lint/style/noDescendingSpecificity ━━━━━\n\n  ! Unrelated warning.",
    issue,
    issue,
    "Found 1 error.",
    "Found 45 warnings.",
    "Found 71 infos.",
    "    Tests  1000 passed (1000)",
  ].join("\r\n");
  const kept = f.record(failed, { output });
  f.record(passed, {
    outcome: "completed",
    exitCode: 0,
    output: "very noisy successful output",
  });
  const text = f.evidence([passed, failed]);
  expect(text).toContain("✗ lint");
  expect(text).toContain("src/panel.ts format");
  expect(text).not.toContain("━━━");
  expect(text.match(/Wrong layout/g)).toHaveLength(1);
  expect(text).toContain("Use this layout");
  expect(text).toContain("+ good");
  expect(text).toContain("[redacted]");
  expect(text).not.toContain(f.secret);
  expect(text).not.toMatch(
    /other\.ts|theme\.css|Irrelevant|unrelated code|Unrelated warning|infos|45 warnings|1000 passed|web types|very noisy/i,
  );
  expect(text).toContain(passed.id);
  expect(f.evidence([passed])).not.toContain("very noisy");
  expect(kept.result.output).toBe(output);
  expect(kept.result.truncated).toBe(false);
});

it("keeps missing-diagnostic notices instead of implicating unrelated files when the tool hid all blocking details", () => {
  const f = fixture(),
    step = f.step();
  f.record(step, {
    output: [
      "✗ lint 0.7s",
      ...Array.from(
        { length: 20 },
        (_, i) =>
          `noise${i}.ts:2:3 lint/style/useTemplate ━━━━━\n\n  i ${"tip ".repeat(140)}`,
      ),
      "Diagnostics not shown: 98.",
      "Found 2 errors.",
      "Found 45 warnings.",
      "Found 71 infos.",
      "verify FAILED",
    ].join("\n"),
  });
  const evidence = f.evidence([step]);
  expect(evidence).toContain("Diagnostics not shown: 98.");
  expect(evidence).toContain("Found 2 errors.");
  expect(evidence).not.toMatch(/noise|tip /);
  expect(Buffer.byteLength(evidence)).toBeLessThan(512);
});

it("keeps blocking warnings, unknown failures and non-check content even when they look like noise", () => {
  const f = fixture(),
    step = f.step();
  const warning = "src/legacy.ts:7:8: warning: removed API";
  const error = "src/main.ts(7,4): error TS2322: wrong result";
  f.record(
    step,
    { output: warning + "\nError: invalid state" },
    { command: { command: "eslint --max-warnings=0 ." } },
  );
  expect(f.evidence([step])).toContain(warning);
  for (const output of [
    warning + '\nerror: script "lint" exited with code 1',
    warning + "\nWarnings treated as errors",
    "[info] no targets selected",
    "Unrecognized: pipeline returned 14",
  ]) {
    f.record(step, { output });
    expect(f.evidence([step])).toContain(output);
  }
  const worker = f.step({ kind: "implementation" });
  f.record(worker, { output: warning + "\n" + error });
  expect(f.evidence([worker])).toContain(warning);
  f.record(step, {
    output: [
      warning,
      "[info] compiled",
      error,
      error,
      "src/b.ts(3,4): error TS2322: wrong result",
    ].join("\n"),
  });
  const text = f.evidence([step]);
  expect(text).not.toContain(warning);
  expect(text).not.toContain("compiled");
  expect(text.match(/error TS2322/g)).toHaveLength(2);
  expect(text).toContain("src/b.ts");
});

it("preserves warnings under a strict policy and does not mistake an exit wrapper for the root cause", () => {
  const f = fixture(),
    step = f.step();
  const issue = "src/a.ts:1:3 lint/style/useConst ━━━━━\n\n  ! Use const.";
  for (const tail of [
    "Error: Process completed with exit code 1.",
    "✖ 1 problem (0 errors, 1 warning)",
    "check ━━━━━\n\n  × Some warnings were emitted while running checks.",
  ]) {
    f.record(step, {
      output: "[info] scanning workspace\n" + issue + "\n" + tail,
    });
    const prompt = f.evidence([step]);
    expect(prompt).toContain("Use const.");
    expect(prompt).not.toContain("scanning workspace");
  }
});

it("keeps failure excerpts for timeouts, unconfirmed exits and unfamiliar output unchanged", () => {
  const f = fixture(),
    step = f.step();
  const output = "warning: last observed progress\nerror: still running";
  for (const result of [
    { outcome: "timeout" as const },
    { closed: false },
    { exitCode: null },
  ]) {
    f.record(step, { output, ...result });
    expect(f.evidence([step])).toContain(output);
  }
});

it("does not mistake source file names for log levels or deduplicate different continuations", () => {
  const f = fixture(),
    step = f.step();
  f.record(step, {
    output: [
      "info.ts(1,2): error TS2352: invalid type",
      "  Missing field one",
      "info.ts(1,2): error TS2352: invalid type",
      "  Missing field two",
      "warn.ts(4,1): error TS1005: missing comma",
    ].join("\n"),
  });
  const prompt = f.evidence([step]);
  expect(prompt.match(/TS2352/g)).toHaveLength(2);
  expect(prompt).toContain("Missing field one");
  expect(prompt).toContain("Missing field two");
  expect(prompt).toContain("warn.ts(4,1): error TS1005");
});

it("retains the blocking location and its continuation before clipping long generic logs", () => {
  const f = fixture(),
    step = f.step();
  const filler = "progress: loading data\n".repeat(600);
  const error =
    "\u001b[31msrc/main.ts:18:5: error: invalid import\u001b[0m\r\n  note: exported from src/old.ts:3:1";
  f.record(step, { output: filler + error + "\n" + filler });
  const prompt = f.evidence([step]);
  expect(prompt).toContain("src/main.ts:18:5: error: invalid import");
  expect(prompt).toContain("note: exported from src/old.ts:3:1");
  expect(prompt).not.toContain("\u001b");
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(8192);
});

it("redistributes unused space from short failures before clipping larger ones", () => {
  const f = fixture(),
    large = f.step(),
    small = f.step();
  const errors = Array.from(
    { length: 105 },
    (_, i) => `src/t.ts(${i + 1},1): error TS2322: wrong value for field ${i}`,
  ).join("\n");
  f.record(large, { output: errors });
  f.record(small, { output: "Error: missing config" });
  const text = f.evidence([large, small]);
  expect(text).toContain(errors);
  expect(text).toContain("missing config");
  expect(text.indexOf(large.id)).toBeLessThan(text.indexOf(small.id));
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
});

it("never spends a late failure's budget on passing commands and skipped stages", () => {
  const f = fixture();
  const successes = Array.from({ length: 48 }, () =>
    f.step({ status: "completed", exitCode: 0 }),
  );
  for (const step of successes)
    f.record(step, {
      outcome: "completed",
      exitCode: 0,
      output: "PASS unrelated.test.ts",
    });
  const failed = f.step();
  f.record(failed, {
    output:
      "AssertionError: unexpected panel width\nExpected: 123\nReceived: 456",
  });
  const evidence = f.evidence([...successes, failed], true);
  expect(evidence).toContain(failed.id);
  expect(evidence).toContain("Expected: 123");
  expect(evidence).toContain("Received: 456");
  expect(Buffer.byteLength(evidence)).toBeLessThanOrEqual(8192);
});

it("failure-focused evidence preserves verify-gate ✗ lint diagnostics amidst verbose passing output", () => {
  const f = fixture(),
    step = f.step({ id: `check-verify-${randomUUID()}` });
  const filler = Array.from(
    { length: 120 },
    (_, i) => `warning line ${i} ${"w".repeat(60)}`,
  ).join("\n");
  f.record(step, {
    output: [
      "✓ types (1200ms)",
      filler,
      "✗ lint (1400ms)",
      "test/service-private-files.test.ts:1:1 lint/correctness/organizeImports",
      "Found 1 error.",
      filler,
      "verify FAILED: lint",
    ].join("\n"),
  });
  const text = f.evidence([step]);
  expect(text).toContain("✗ lint");
  expect(text).toContain("organizeImports");
  expect(text).toContain("Found 1 error.");
});
