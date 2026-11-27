import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { decodeWorkbenchResult } from "../src/service/contracts/workbench.ts";
import type { RunResult } from "../src/task-types.ts";
import { canonicalJson, LIMITS } from "../src/worker-public.mjs";
import { createWorkflowStack } from "./helpers/workflow-stack.ts";

// Encoding/read projection only; these unit values are not native execution evidence.
const result = (output: string): RunResult => ({
  outcome: "completed",
  closed: true,
  exitCode: 0,
  signal: null,
  durationMs: 1,
  text: "completed",
  output,
  truncated: false,
});
function fixture(secrets: string[] = [], retained?: string) {
  const id = randomUUID(),
    stepId = `check-${randomUUID()}`;
  const { runner, queries } = createWorkflowStack({
    cwd: "unused",
    root: "unused",
    o: {
      secrets: () => secrets,
      coordination: {
        files: {
          read: () => (retained ? { bytes: Buffer.from(retained) } : null),
        },
      },
    },
  });
  queries.view = () =>
    ({
      kind: "workflow",
      response: { type: "run", run: { steps: [{ id: stepId }] } },
    }) as never;
  return { id, stepId, runner, queries };
}
it.each(['"', "\\", "\n", "漢😀", '"😀'])(
  "bounded results account for JSON encoding of %j, preserving native facts and head/tail",
  (unit) => {
    const { runner, stepId } = fixture();
    const original = result(
      `HEAD\n${unit.repeat(250000 / Buffer.byteLength(unit))}\nTAIL`,
    );
    const bounded = runner.sanitizeResult(original);
    expect(bounded).toMatchObject({
      outcome: "completed",
      closed: true,
      exitCode: 0,
    });
    expect(bounded.output).toContain("HEAD");
    expect(bounded.output).toContain("TAIL");
    expect(bounded.output).not.toContain("�");
    expect(bounded.truncated).toBe(true);
    expect(bounded.output).toContain("[truncated: middle omitted]");
    const bytes = canonicalJson({ stepId, result: bounded }, 384 * 1024);
    const detail = {
      kind: "file",
      path: `workflow/fixture/${stepId}`,
      text: bytes,
      limited: bounded.truncated,
    };
    expect(() => decodeWorkbenchResult(detail)).not.toThrow();
    expect(() =>
      canonicalJson({ kind: "ok", value: detail }, LIMITS.pageBytes),
    ).not.toThrow();
    expect(original.truncated).toBe(false);
  },
);
it("retention budgets include final text and redaction expansion, not just raw output bytes", () => {
  const { runner, stepId } = fixture(["x"]);
  const original = {
    ...result(`HEAD${"x".repeat(50000)}TAIL`),
    text: "x".repeat(16000),
  };
  const bounded = runner.sanitizeResult(original);
  expect(bounded.truncated).toBe(true);
  expect(bounded.output).toContain("HEAD");
  expect(bounded.output).toContain("TAIL");
  expect(bounded.text).toContain("[redacted]");
  expect(bounded.output).toContain("[redacted]");
  const encoded = canonicalJson({ stepId, result: bounded }, 384 * 1024);
  expect(() =>
    decodeWorkbenchResult({
      kind: "file",
      path: "fixture",
      text: encoded,
      limited: true,
    }),
  ).not.toThrow();
});
it.each([
  ['"'.repeat(150000), []],
  [`HEAD${"x".repeat(30000)}TAIL`, ["x"]],
] as const)(
  "readonly detail bounds existing records and newly known redaction without rewriting them (%#)",
  (output, secrets) => {
    const bytes = canonicalJson(
      { stepId: "retained", result: result(output) },
      384 * 1024,
    );
    const { queries, id, stepId } = fixture([...secrets], bytes);
    const detail = queries.detail(id, stepId);
    expect(() => decodeWorkbenchResult(detail)).not.toThrow();
    if (detail.kind !== "file") throw new Error("expected file detail");
    expect(detail.limited).toBe(true);
    expect(JSON.parse(detail.text).result.truncated).toBe(true);
    expect(bytes).not.toContain("[truncated]");
  },
);
