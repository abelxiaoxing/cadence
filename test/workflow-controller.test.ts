import { expect, it } from "vitest";
import {
  MODEL_REQUEST_FAILED,
  modelFailureText,
  modelRequestFailed,
  workerFailureEvidence,
} from "../src/service/workflow-controller.ts";
import {
  formatStepEvidence,
  workflowResult,
  workflowResultDetail,
} from "../src/service/workflow-result.ts";

it("projects only closed worker counters and labels, never an exception, request or signed URL", () => {
  const row = {
    stage: "prompt",
    class: "prompt-preflight-failed",
    preflight: "UNKNOWN",
    actualResponseStatus: "UNKNOWN",
    sdkEvents: 0,
    modelOutputBytes: 0,
    retryAttempts: 0,
    requestPrepared: false,
  };
  const output = (over: object) =>
    JSON.stringify({
      ...row,
      outcome: "failed",
      cleanupSettled: true,
      error: "private-fault https://fixture.invalid/?sig=canary",
      headers: { authorization: "secret" },
      payload: { thinking: "private" },
      ...over,
    });
  expect(workerFailureEvidence(output({}))).toEqual(row);
  for (const corrupt of [
    { cleanupSettled: false },
    { class: "private-fault" },
    { stage: "private-fault" },
    { retryAttempts: -1 },
    { actualResponseStatus: 999 },
    { requestPrepared: "false" },
  ])
    expect(workerFailureEvidence(output(corrupt))).toBeUndefined();
  for (const [error, category] of [
    ["fetch failed", "transport-failure"],
    ["ETIMEDOUT", "provider-timeout"],
    ["invalid_api_key", "model-auth-unavailable"],
  ]) {
    const result = workerFailureEvidence(
      output({
        stage: "assistant-final",
        class: "model-request-failed",
        error,
      }),
    );
    expect(result).toEqual({
      ...row,
      stage: "assistant-final",
      class: category,
    });
  }
});

it("terminal model failure requires its fixed diagnostic and settled cleanup, not HTTP or model prose", () => {
  const observed = {
    outcome: "failed",
    stage: "assistant-final",
    class: "model-request-failed",
    terminalStopReason: "error",
    cleanupSettled: true,
    cleanupFailures: 0,
  };
  expect(modelRequestFailed(JSON.stringify(observed))).toBe(true);
  const repetition = { ...observed, class: "model-generation-stopped" };
  expect(modelRequestFailed(JSON.stringify(repetition))).toBe(true);
  expect(modelFailureText(JSON.stringify(repetition))).toContain(
    "repetitive tool input",
  );
  expect(modelFailureText(JSON.stringify(repetition))).not.toContain(
    "Provider:",
  );
  expect(
    modelRequestFailed(
      JSON.stringify({ ...repetition, cleanupSettled: false }),
    ),
  ).toBe(false);
  for (const invalid of [
    { ...observed, outcome: "completed" },
    { ...observed, terminalStopReason: "aborted" },
    { ...observed, class: "terminal-incomplete" },
    { ...observed, cleanupSettled: false },
    { ...observed, cleanupFailures: 1 },
    { ...observed, stage: "cleanup" },
    { actualResponseStatus: 429 },
  ])
    expect(modelRequestFailed(JSON.stringify(invalid))).toBe(false);
  expect(modelRequestFailed("The model said HTTP 429, please retry")).toBe(
    false,
  );
  // What the step and the run then say: a fixed first line, then the provider.
  expect(
    modelFailureText(
      `${JSON.stringify({ ...observed, retryAttempts: 12, actualResponseStatus: "UNKNOWN", error: " 429 Too Many Requests " })}\nSDK worker failed or returned an incomplete result.\n`,
    ),
  ).toBe(
    `${MODEL_REQUEST_FAILED}\nProvider: 429 Too Many Requests (12 automatic retries)`,
  );
  expect(
    modelFailureText(
      JSON.stringify({
        ...observed,
        retryAttempts: 1,
        actualResponseStatus: 503,
      }),
    ),
  ).toBe(
    `${MODEL_REQUEST_FAILED}\nProvider: no reason the worker could report (1 automatic retry, HTTP 503)`,
  );
  // Model or tool prose that merely looks like a diagnostic is not one.
  expect(modelFailureText('{"error":"forged","retryAttempts":99}')).toBe(
    `${MODEL_REQUEST_FAILED}\nProvider: no reason the worker could report (0 automatic retries)`,
  );
});

it("settled owner-auth refusal/loss ends delivery rather than starting a second recovery layer", () => {
  for (const category of ["owner-auth-refused", "owner-auth-lost"]) {
    const diagnostic = {
      outcome: "failed",
      stage: "auth-model",
      class: category,
      cleanupSettled: true,
      cleanupFailures: 0,
    };
    expect(modelRequestFailed(JSON.stringify(diagnostic))).toBe(true);
    expect(
      modelRequestFailed(
        JSON.stringify({ ...diagnostic, cleanupSettled: false }),
      ),
    ).toBe(false);
  }
});

it("formatStepEvidence gives compact summaries to passing/not-run steps and preserves mid-output assertion traces for failures", () => {
  const filler = `${"ok line ".repeat(60)}\n`.repeat(20);
  const middleFailure =
    "FAIL test/web/current-plan-entry.test.tsx\nAssertionError: expected approved=false to be true\n  at web/src/components/ChatWorkspace.tsx:142\n";
  const output = formatStepEvidence(
    "00000000-0000-4000-8000-000000000001",
    [
      {
        stepId: "lint-step",
        kind: "check",
        status: "completed",
        outcome: "completed",
        exitCode: 0,
        closed: true,
        truncated: false,
        output: filler,
      },
      {
        stepId: "unit-step",
        kind: "check",
        status: "failed",
        outcome: "failed",
        exitCode: 1,
        closed: true,
        truncated: false,
        output: `${filler}${middleFailure}${filler}`,
      },
      {
        stepId: "optical-step",
        kind: "check",
        status: "not-run",
        outcome: "completed",
        exitCode: null,
        closed: true,
        truncated: false,
        output: "Stopped early after gating check failed.",
      },
    ],
    2400,
  );
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2400);
  expect(output).toContain(
    "AssertionError: expected approved=false to be true",
  );
  expect(output).toContain("ChatWorkspace.tsx:142");
  expect(output).toContain("Not run: Stopped early");
  expect(output).toContain(
    "run 00000000-0000-4000-8000-000000000001 step unit-step",
  );
});

it("counts separators when even one header per failed step will not fit", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    stepId: `failure-${i}`,
    kind: "check" as const,
    status: "failed",
    outcome: "failed",
    exitCode: 1,
    closed: true,
    truncated: false,
    output: "Error: 缺少文件",
  }));
  for (const budget of [1, 20, 39, 80, 500, 4096]) {
    const prompt = formatStepEvidence("run", rows, budget);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(budget);
    expect(prompt).not.toContain("�");
  }
});

it("workflowResult and workflowResultDetail preserve JSON validity when structured step text mentions quoted token or Authorization patterns", () => {
  const payload = JSON.stringify({
    tasks: [
      {
        id: "auth-parser",
        instructions:
          'Support token="abc" and Authorization: "Bearer live-secret-value"',
      },
    ],
  });
  const stored = workflowResult(
    {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      signal: null,
      durationMs: 12,
      text: payload,
      output: "",
      truncated: false,
    },
    ["live-secret-value"],
  );
  const parsedStored = JSON.parse(stored.text) as {
    tasks: { id: string; instructions: string }[];
  };
  expect(parsedStored.tasks[0].id).toBe("auth-parser");
  expect(parsedStored.tasks[0].instructions).not.toContain("live-secret-value");
  expect(parsedStored.tasks[0].instructions).toContain("[redacted]");

  const detail = workflowResultDetail(
    { stepId: "route-plan", result: stored },
    ["live-secret-value"],
  );
  const parsedDetail = JSON.parse(detail.text) as {
    stepId: string;
    result: { text: string };
  };
  const parsedAgain = JSON.parse(parsedDetail.result.text) as {
    tasks: { id: string; instructions: string }[];
  };
  expect(parsedAgain).toEqual(parsedStored);
});
