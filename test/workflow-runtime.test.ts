import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { canonicalJson } from "../src/service/contracts/core.ts";
import {
  type ChatTurn,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import type {
  WorkflowRun,
  WorkflowStep,
} from "../src/service/contracts/workflow.ts";
import {
  decodeRoutePlan,
  ROUTE_PLAN_BYTES,
} from "../src/service/workflow-controller.ts";
import {
  implementationReport,
  reviewReport,
  reviewVerdict,
  WorkflowTranscript,
} from "../src/service/workflow-report.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { runProcess } from "../src/subagent-process.ts";
import { CaptureEmitter, SdkCapture } from "../src/worker-capture.ts";
import type { CaptureFrame } from "../src/worker-public.ts";
import { recordedTurn } from "../web/src/client/turn-source.ts";
import { frame, message, submission } from "./helpers/capture-frames.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const turn = (): ChatTurn => ({
  id: randomUUID(),
  epoch: randomUUID(),
  status: "running",
  items: [],
  notice: "",
  omitted: { thinking: false, media: false, other: false },
});

it("review verdicts are read alone, fenced or inside prose; unreadable replies stay distinct", () => {
  expect(
    reviewVerdict('{"approved":true,"summary":"ok","blockingIssues":[]}'),
  ).toEqual({ approved: true, summary: "ok", blockingIssues: [] });
  expect(
    reviewVerdict(
      'Here is my verdict:\n```json\n{"approved":false,"summary":"gap {x}","blockingIssues":["missing \\"b\\" test"]}\n```\nThanks.',
    ),
  ).toEqual({
    approved: false,
    summary: "gap {x}",
    blockingIssues: ['missing "b" test'],
  });
  expect(
    reviewVerdict('{"approved":true,"blockingIssues":["one left"]}')?.approved,
  ).toBe(false);
  expect(reviewVerdict("Looks good to me!")).toBeNull();
  // An example next to a contrary answer is ambiguous, never an approval.
  expect(
    reviewVerdict(
      'Expected format {"approved":true,"summary":"","blockingIssues":[]}. Verdict: {"approved":false,"summary":"missing test","blockingIssues":["b.txt untested"]}',
    ),
  ).toBeNull();
  expect(
    reviewVerdict(
      'Draft {"approved":true,"blockingIssues":[]} then final {"approved":true,"summary":"ok","blockingIssues":[]}',
    )?.approved,
  ).toBe(true);
  expect(reviewVerdict('{"approved":true,"summary":"cut')).toBeNull();
});

it("only the complete decision envelope or retained tool result can submit a review", () => {
  const receipt = {
    approved: true,
    verifiedCases: [{ ref: "F01/x", evidence: "Read repaired x" }],
  };
  const json = JSON.stringify(receipt);
  const rejection = JSON.stringify({
    approved: false,
    blockingIssues: ["missing title"],
  });
  for (const source of [
    json,
    `\`\`\`json\n${json}\n\`\`\``,
    `Here is my verdict:\n~~~json\n${json}\n~~~\nDone.`,
  ])
    expect(reviewVerdict(source)).toMatchObject(receipt);
  for (const message of [
    `According to the implementer:\n${json}`,
    `Working draft verdict:\n${json}`,
    `I present the following draft verdict:\n${json}`,
    `I got ${json} from the implementer.\n\n${rejection}`,
    `${json}\nBy contrast, here is the final verdict:\n${rejection}`,
    `> Final verdict: ${json}`,
    `\`\`\`js\nconst example = ${json}\n\`\`\``,
    `I conditionally submit the following verdict:\n${json}`,
    `I submit the following verdict on rendering, conditional on tests passing:\n${json}`,
    `\`\`\`json\n${json}\n~~~`,
    `\`\`\`json\n${json}\n\`\`\`\n${rejection}`,
    `${json} ${rejection}`,
    JSON.stringify({ example: receipt }),
    JSON.stringify({ ...receipt, draft: true }),
    JSON.stringify({ ...receipt, summary: { example: receipt } }),
  ]) {
    expect(reviewVerdict(message), message).toBeNull();
    // The retained tool result, not its surrounding narration, decides in either direction.
    expect(reviewReport(message, [], json).verdict).toMatchObject(receipt);
    expect(reviewReport(message, [], rejection).verdict?.approved).toBe(false);
    expect(reviewReport(json, [], message).verdict).toBeNull();
  }
});

it("embedded verdicts must agree on obligations and evidence, not just approval", () => {
  const report = (draft: object, final: object) =>
    reviewReport(
      `Draft: ${JSON.stringify(draft)}. Final: ${JSON.stringify(final)}.`,
      [],
    ).verdict;
  const observation = { ref: "F01/x", evidence: "Title rendered" };
  const approved = { approved: true, verifiedCases: [observation] };
  for (const change of [
    { verifiedCases: [] },
    { verifiedCases: [{ ...observation, evidence: "Caption rendered" }] },
    { closedFamilies: ["F02"] },
    { pendingBrowser: ["Check title"] },
    {
      evidence: [
        {
          acceptance: "S",
          scope: "locator",
          summary: "Title renderer",
          refs: [{ path: "a.ts" }],
        },
      ],
    },
  ]) {
    const other = { ...approved, ...change };
    expect(reviewReport(JSON.stringify(other), []).verdict).not.toBeNull();
    expect(report(approved, other)).toBeNull();
    expect(report(other, approved)).toBeNull();
  }
  const caption = { ref: "F02/y", evidence: "Caption rendered" };
  const complete = {
    ...approved,
    closedFamilies: ["F01", "F02"],
    verifiedCases: [observation, caption],
  };
  const reordered = {
    ...complete,
    closedFamilies: ["F02", "F01"],
    verifiedCases: [caption, observation],
  };
  expect(report(complete, reordered)).toMatchObject(reordered);
  for (const change of [
    { closedFamilies: ["F02"] },
    { verifiedCases: [observation] },
    {
      verifiedCases: [
        { ...caption, evidence: observation.evidence },
        { ...observation, evidence: caption.evidence },
      ],
    },
    { verifiedCases: [caption, { ...observation, ref: "F01/z" }] },
  ]) {
    const other = { ...reordered, ...change };
    expect(report(complete, other)).toBeNull();
    expect(report(other, complete)).toBeNull();
  }
  const claim = {
    acceptance: "S",
    scope: "behavior",
    summary: "Renders the title and caption",
    refs: [{ path: "a.ts" }, { path: "b.ts" }],
    dependsOn: ["c.ts", "d.ts"],
  };
  const facts = {
    ...approved,
    evidence: [claim, { ...claim, summary: "Reads the heading" }],
  };
  const reversed = facts.evidence
    .map((c) => ({
      ...c,
      refs: [...c.refs].reverse(),
      dependsOn: [...c.dependsOn].reverse(),
    }))
    .reverse();
  expect(report(facts, { ...facts, evidence: reversed })).not.toBeNull();
  expect(
    report(facts, { ...facts, evidence: [reversed[0], reversed[0]] }),
  ).toBeNull();
  expect(
    report(facts, {
      ...facts,
      evidence: [reversed[0], { ...reversed[1], dependsOn: ["d.ts"] }],
    }),
  ).toBeNull();
  const pending = {
    approved: true,
    pendingBrowser: ["Read title", "Return focus"],
  };
  const reorderedPending = {
    ...pending,
    pendingBrowser: [...pending.pendingBrowser].reverse(),
  };
  expect(report(pending, reorderedPending)).toMatchObject(reorderedPending);
  for (const pendingBrowser of [["Read title"], ["Read title", "Read caption"]])
    expect(report(pending, { ...pending, pendingBrowser })).toBeNull();
  const issue = {
    id: "x",
    evidence: "Missing title",
    verify: "Read title",
    writes: ["a.ts", "b.ts"],
  };
  const rejected = { approved: false, blockingIssues: [issue] };
  const hints = {
    ...rejected,
    blockingIssues: [{ ...issue, writes: ["b.ts", "a.ts"] }],
  };
  expect(report(rejected, hints)).toMatchObject(hints);
  for (const change of [
    { writes: ["b.ts", "c.ts"] },
    { evidence: "Missing caption" },
  ])
    expect(
      report(rejected, {
        ...rejected,
        blockingIssues: [{ ...issue, ...change }],
      }),
    ).toBeNull();
  const blockers = [issue, { ...issue, id: "y" }];
  expect(
    report(
      { ...rejected, blockingIssues: blockers },
      { ...rejected, blockingIssues: [...blockers].reverse() },
    ),
  ).toBeNull();
  expect(
    report(rejected, {
      ...rejected,
      blockingIssues: [{ ...issue, verify: "Read description" }],
    }),
  ).toBeNull();
  expect(
    report(approved, {
      summary: "Final inspection",
      approved: true,
      closedFamilies: [],
      verifiedCases: [{ evidence: observation.evidence, ref: observation.ref }],
    }),
  ).toMatchObject(approved);
});

it.each([
  [
    '{"approved":true,"summary":"ok","blockingIssues":[]}',
    "completed",
    "approved",
  ],
  [
    '{"approved":false,"summary":"missing test","blockingIssues":["b.txt untested"]}',
    "rejected",
    "rejected",
  ],
  ["Not a verdict", "failed", "unparseable"],
])(
  "review keeps verdict status separate from native success: %s",
  async (text, status, verdict) => {
    const result = {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      text,
      output: "",
      signal: null,
      durationMs: 1,
      truncated: false,
    };
    const step = {
      id: "review",
      kind: "review",
      status: "running",
      text: "",
      exitCode: null,
    };
    const saved: string[] = [];
    const retained: unknown[] = [];
    const quarantine = vi.fn();
    const { store, runner, verifier } = createWorkflowStack({
      cwd: "unused",
      root: "unused",
      o: { secrets: () => [], owner: { quarantine } },
    });
    store.write = (_path: string, value: unknown) => {
      retained.push(value);
      return {} as never;
    };
    store.save = () => {
      saved.push(step.status);
    };
    runner.evidence = () => "";
    runner.worker = async () => {
      runner.finishStep(
        { run: { id: randomUUID() }, ...livePhases() } as unknown as Live,
        step as never,
        result as never,
      );
      return { result: result as never, step: step as never, report: null };
    };
    const review = () =>
      verifier.review(
        { run: { steps: [] }, ...livePhases() } as unknown as Live,
        "unused",
        { plan: { tasks: [] }, model: {} } as never,
        [],
      );
    await expect(review()).resolves.toMatchObject({ verdict, step });
    expect(step).toMatchObject({ status, exitCode: 0 });
    // No intermediate completed snapshot may end the panel's observation early.
    expect(saved).toEqual(["running", status]);
    expect(retained).toEqual([{ stepId: "review", result }]);
    // A plausible verdict cannot override failure, cancellation or uncertainty.
    for (const outcome of ["failed", "canceled", "timeout", "unknown"]) {
      result.outcome = outcome;
      result.closed = outcome !== "unknown";
      step.status = "running";
      await expect(review()).rejects.toThrow(`Operation ${outcome}`);
      expect(step.status).toBe(outcome);
      expect(retained.at(-1)).toEqual({ stepId: "review", result });
    }
    expect(quarantine).toHaveBeenCalledTimes(1);
  },
);

it("implementation reports distinguish blocked work from a complete assignment without interpreting prose", () => {
  expect(
    implementationReport('{"status":"completed","summary":"Built bundles"}'),
  ).toEqual({ status: "completed", summary: "Built bundles" });
  expect(
    implementationReport(
      '```json\n{"status":"blocked","summary":"Dependency missing"}\n```',
    ),
  ).toEqual({ status: "blocked", summary: "Dependency missing" });
  // Proposed lessons ride along; none is the usual case and is not a field.
  expect(
    implementationReport(
      '{"status":"completed","summary":"Built","lessons":["The bundler reads .ts first"]}',
    ),
  ).toEqual({
    status: "completed",
    summary: "Built",
    lessons: ["The bundler reads .ts first"],
  });
  expect(
    implementationReport('{"status":"blocked","summary":"Stuck","lessons":[]}'),
  ).toEqual({ status: "blocked", summary: "Stuck" });
  for (const reply of [
    '{"status":"completed","summary":"ok","lessons":"one"}',
    '{"status":"completed","summary":"ok","lessons":[1]}',
    '{"status":"completed","summary":"ok","lessons":[""]}',
    '{"status":"completed","summary":"ok","lessons":["a","b","c","d","e","f"]}',
    "Stopped without building anything.",
    "Completed everything!",
    '{"status":"completed","summary":""}',
    '{"status":"completed","summary":"ok","extra":true}',
    '{"status":"blocked","status":"completed","summary":"ambiguous"}',
    '{"status":"completed","summary":42}',
    JSON.stringify({ status: "completed", summary: "\u001b[0m" }),
    "null",
    '{"status":"failed","summary":"error"}',
    '{"status":"completed","summary":"cut',
    '{"status":"completed","summary":"draft"}\n{"status":"blocked","summary":"final"}',
  ])
    expect(implementationReport(reply), reply).toBeNull();
});

it("structured reports sanitize decoded fields without damaging delimiters or escaped credentials", () => {
  for (const summary of [
    "Implemented token: string",
    "Updated password=example",
    "Tested Bearer fixture-value",
  ]) {
    const report = implementationReport(
      JSON.stringify({ status: "completed", summary }),
    );
    expect(report?.status).toBe("completed");
    expect(report?.summary).toContain("[redacted]");
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  }
  const secret = 'fixture-"quoted"\\credential';
  const report = implementationReport(
    JSON.stringify({
      status: "completed",
      summary: `Unicode 😀, newline\n${secret}`,
    }),
    [secret],
  );
  expect(report).toEqual({
    status: "completed",
    summary: "Unicode 😀, newline\n[redacted]",
  });
  expect(
    implementationReport(
      JSON.stringify({ status: "completed", summary: "x".repeat(16384) }),
    ),
  ).toBeNull();
});

it("only complete selected reports authorize continuation; diagnostic clipping and native failure remain independent", async () => {
  // Real stderr clipping, then the independently selected complete report as
  // the worker boundary returns it; no model prose substitutes for native facts.
  const result = await runProcess({
    command: process.execPath,
    args: ["-e", 'process.stderr.write("w".repeat(90000))'],
    cwd: mkdtempSync(join(tmpdir(), "report-stderr-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
  });
  expect(result).toMatchObject({
    outcome: "completed",
    closed: true,
    exitCode: 0,
    truncated: true,
  });
  result.text = '{"status":"completed","summary":"Built file"}';
  let report = implementationReport(result.text);
  const step = { status: "completed", text: "", truncated: true };
  const { store, runner } = createWorkflowStack({
    cwd: "unused",
    root: "unused",
    o: { secrets: () => [] },
  });
  store.save = () => {};
  runner.worker = async () => ({
    result,
    step: step as never,
    report,
  });
  await expect(
    runner.implementation(
      { abort: new AbortController(), ...livePhases() } as unknown as Live,
      "unused",
      "build",
      "unused",
      {} as never,
    ),
  ).resolves.toBe(step);
  expect(step).toMatchObject({ status: "completed", truncated: true });
  // An unavailable or clipped selected message cannot fall back to the valid
  // looking native preview, regardless of the diagnostic flag.
  report = null;
  result.truncated = false;
  await expect(
    runner.implementation(
      { abort: new AbortController(), ...livePhases() } as unknown as Live,
      "unused",
      "build",
      "unused",
      {} as never,
    ),
  ).rejects.toThrow("structured completion report");
  report = implementationReport(result.text);
  result.outcome = "unknown";
  result.closed = false;
  await expect(
    runner.implementation(
      { abort: new AbortController(), ...livePhases() } as unknown as Live,
      "unused",
      "build",
      "unused",
      {} as never,
    ),
  ).rejects.toThrow("Operation unknown");
});

it("workflow process results retain diagnostic tails beyond the legacy preview and label actual clipping", async () => {
  const secret = "PRIVATE-FIXTURE-LITERAL";
  const spec = {
    command: process.execPath,
    args: [
      "-e",
      `process.stdout.write("BEGIN ${secret}\\n" + "漢".repeat(30000) + "\\nFAILURE_TAIL ${secret}\\n")`,
    ],
    cwd: mkdtempSync(join(tmpdir(), "workflow-output-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
    secrets: [secret],
  };
  const retained = await runProcess({ ...spec, retainOutput: true });
  expect(retained).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    closed: true,
    truncated: false,
  });
  expect(retained.output).toContain("FAILURE_TAIL [redacted]");
  expect(retained.output).not.toContain(secret);
  expect(retained.output).not.toContain("�");
  expect(Buffer.byteLength(retained.output)).toBeGreaterThan(65536);
  const preview = await runProcess(spec);
  expect(preview).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    truncated: true,
  });
  expect(Buffer.byteLength(preview.output)).toBeLessThanOrEqual(65536);
  expect(preview.output).toContain("[truncated]");
  const expanded = await runProcess({
    ...spec,
    retainOutput: true,
    secrets: ["x"],
    args: ["-e", 'process.stdout.write("x".repeat(40000))'],
  });
  expect(expanded).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    truncated: true,
  });
  expect(Buffer.byteLength(expanded.output)).toBeLessThanOrEqual(256 * 1024);
});

/** Controlled retained bytes and parent status, not a running owner or service.
 * The real reader decodes a fresh copy on every read; it never sees live items. */
function transcriptReader(retained: ChatTurn, bytes: () => string | undefined) {
  const step: WorkflowStep = {
    id: "implementation",
    childRunId: retained.id,
    kind: "implementation",
    status: "running",
    text: "",
    exitCode: null,
    truncated: false,
  };
  const run: Pick<WorkflowRun, "id" | "epoch" | "status" | "steps"> = {
    id: randomUUID(),
    epoch: retained.epoch,
    status: "running",
    steps: [step],
  };
  const root = "unused";
  const { queries } = createWorkflowStack({
    cwd: root,
    root,
    o: {
      secrets: () => [],
      coordination: {
        files: {
          read(path: string) {
            expect(path).toBe(
              join(root, "runs", run.id, `transcripts/${retained.id}.json`),
            );
            const body = bytes();
            return body === undefined
              ? undefined
              : { bytes: Buffer.from(body) };
          },
        },
      },
    },
  });
  queries.view = (id: string) => {
    expect(id).toBe(run.id);
    return { kind: "workflow", response: { type: "run", run } } as never;
  };
  return {
    run,
    step,
    read() {
      const result = decodeWorkbenchResult(queries.transcript(run.id, step.id));
      expect(result).toMatchObject({
        kind: "workflow-transcript",
        runId: run.id,
        stepId: step.id,
      });
      if (result.kind !== "workflow-transcript")
        throw Error("transcript expected");
      return result.turn;
    },
  };
}

async function toolTranscriptFixture() {
  const retained = turn();
  const recorder = new WorkflowTranscript(retained, () => []);
  const frames: CaptureFrame[] = [];
  const saved: { event: CaptureFrame["event"]["kind"]; body: string }[] = [];
  const reader = transcriptReader(retained, () => saved.at(-1)?.body);
  const emitter = new CaptureEmitter(
    retained.id,
    new Writable({
      write(chunk, _encoding, done) {
        const frame = JSON.parse(String(chunk)) as CaptureFrame;
        frames.push(frame);
        // This is the production publication boundary, not a reference to the
        // mutable turn. Chunks that do not request a save remain unobservable.
        if (recorder.accept(frame))
          saved.push({
            event: frame.event.kind,
            body: canonicalJson(retained),
          });
        done();
      },
    }),
    () => {
      throw Error("capture failed");
    },
  );
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  const sdk = new SdkCapture(emitter);
  const call = { toolCallId: "raw-call", toolName: "read" };
  return { ...reader, retained, frames, saved, sdk, call };
}

it("workflow tool-start publishes running state without any subsequent message", async () => {
  const f = await toolTranscriptFixture();
  expect(f.read()).toBeNull();
  await f.sdk.event({
    type: "tool_execution_start",
    ...f.call,
    args: { path: "file" },
  });
  const event = f.frames.at(-1)!.event;
  if (event.kind !== "tool-start") throw Error("tool-start expected");
  expect(f.saved.map((snapshot) => snapshot.event)).toEqual(["tool-start"]);
  const observed = f.read()!;
  expect(observed.status).toBe("running");
  expect(observed.items).toEqual([
    {
      id: event.callId,
      role: "tool",
      name: "read",
      args: '{"path":"file"}',
      text: "",
      error: false,
      state: "running",
    },
  ]);
  expect(observed.items[0]).not.toBe(f.retained.items[0]);
  expect(f.frames.some(({ event }) => event.kind === "message-end")).toBe(
    false,
  );
});

it("workflow tool-update publishes complete replacement snapshots with equal parts before tool-end", async () => {
  const f = await toolTranscriptFixture();
  await f.sdk.event({ type: "tool_execution_start", ...f.call, args: {} });
  const observations: ChatTurn[] = [];
  for (const text of ["first", "later"].map(
    (prefix) => `${prefix} ${"x".repeat(5000)}`,
  )) {
    const partialResult = { content: [{ type: "text", text }] };
    await f.sdk.event({
      type: "tool_execution_update",
      ...f.call,
      partialResult,
    });
    const observed = f.read();
    expect(observed).not.toBeNull();
    observations.push(observed!);
    const source = recordedTurn(observed!);
    expect(source.steps).toHaveLength(1);
    expect(source.steps[0]).toMatchObject({
      parts: 1,
      state: "running",
      error: false,
    });
    const detail = await source.detail(0, 1, new AbortController().signal);
    expect(JSON.parse(detail.text)).toEqual(partialResult);
    expect(observed!.items[0].text).toBe(canonicalJson(partialResult));
  }
  expect(observations[0].items[0].id).toBe(observations[1].items[0].id);
  expect(JSON.parse(observations[0].items[0].text).content[0].text).toMatch(
    /^first /,
  );
  expect(JSON.parse(observations[1].items[0].text).content[0].text).toMatch(
    /^later /,
  );
  expect(JSON.parse(f.saved[0].body).items[0].text).toBe("");
  expect(f.saved.map((snapshot) => snapshot.event)).toEqual([
    "tool-start",
    "tool-update",
    "tool-update",
  ]);
  const updates = f.frames.filter(({ event }) => event.kind === "tool-update");
  expect(updates).toHaveLength(2);
  for (const { event } of updates) {
    if (event.kind !== "tool-update") throw Error("tool-update expected");
    expect(
      f.frames.filter(
        ({ event: part }) =>
          part.kind === "detail-chunk" && part.detailId === event.detailId,
      ).length,
    ).toBeGreaterThan(1);
  }
  expect(
    f.frames.some(
      ({ event }) => event.kind === "tool-end" || event.kind === "message-end",
    ),
  ).toBe(false);
});

it("workflow tool success and failure follow their own tool-end by callId, not the parent outcome", async () => {
  const f = await toolTranscriptFixture();
  const calls = [f.call, { ...f.call, toolCallId: "other-raw-call" }];
  for (const call of calls)
    await f.sdk.event({ type: "tool_execution_start", ...call, args: {} });
  const ids = f.frames.flatMap(({ event }) =>
    event.kind === "tool-start" ? [event.callId] : [],
  );
  expect(new Set(ids).size).toBe(2);
  // Same tool name, reverse settlement, and empty results: neither the name,
  // output text nor parent success may manufacture a tool outcome.
  await f.sdk.event({
    type: "tool_execution_end",
    ...calls[1],
    result: { content: [] },
    isError: true,
  });
  expect(
    f.read()!.items.map(({ id, state, error }) => ({ id, state, error })),
  ).toEqual([
    { id: ids[0], state: "running", error: false },
    { id: ids[1], state: "failed", error: true },
  ]);
  await f.sdk.event({
    type: "tool_execution_end",
    ...calls[0],
    result: { content: [] },
    isError: false,
  });
  const completed = f.read()!;
  expect(f.run.status).toBe("running");
  expect(completed.status).toBe("running");
  expect(
    completed.items.map(({ id, state, error }) => ({ id, state, error })),
  ).toEqual([
    { id: ids[0], state: "completed", error: false },
    { id: ids[1], state: "failed", error: true },
  ]);
  f.run.status = "failed";
  f.step.status = "failed";
  expect(f.read()).toMatchObject({ status: "unknown", items: completed.items });
  expect(f.saved.map((snapshot) => snapshot.event)).toEqual([
    "tool-start",
    "tool-start",
    "tool-end",
    "tool-end",
  ]);
});

it.each(["canceled", "unknown", "failed", "completed"] as const)(
  "a %s parent without tool-end does not publish tool success",
  async (status) => {
    const f = await toolTranscriptFixture();
    await f.sdk.event({ type: "tool_execution_start", ...f.call, args: {} });
    await f.sdk.event({
      type: "tool_execution_update",
      ...f.call,
      partialResult: {
        content: [{ type: "text", text: "Output is not completion" }],
      },
    });
    f.run.status = status;
    f.step.status = status;
    const observed = f.read();
    expect(observed).not.toBeNull();
    expect(observed!.status).toBe("unknown");
    expect(observed!.items[0]).toMatchObject({
      state: "running",
      error: false,
    });
    expect(observed!.items[0].text).toContain("Output is not completion");
    expect(f.frames.some(({ event }) => event.kind === "tool-end")).toBe(false);
  },
);

it("legacy workflow tools stay readable without inferred state or association and without rewriting bytes", () => {
  const retained = turn();
  retained.status = "completed";
  retained.items = ["old-call-a", "old-call-b"].map((id) => ({
    id,
    role: "tool",
    name: "read",
    args: "{}",
    text: "Identical retained result",
    error: false,
  }));
  const bytes = canonicalJson(retained);
  const f = transcriptReader(retained, () => bytes);
  f.run.status = "completed";
  f.step.status = "completed";
  expect(f.read()).toEqual(retained);
  f.run.status = "failed";
  expect(f.read()!.items).toEqual(retained.items);
  for (const item of f.read()!.items) {
    expect(item).not.toHaveProperty("state");
    expect(item).not.toHaveProperty("renderId");
    expect(item).not.toHaveProperty("version");
  }
  expect(canonicalJson(retained)).toBe(bytes);
});

it("transcript overflow keeps a labelled prefix and still selects the sanitized final message", () => {
  const retained = turn();
  const recorder = new WorkflowTranscript(retained, () => ["SECRET-LITERAL"]);
  const saves: number[] = [];
  const accept = (f: CaptureFrame) => {
    if (recorder.accept(f)) saves.push(retained.items.length);
  };
  for (const f of message(randomUUID(), ["Starting."])) accept(f);
  const callId = randomUUID(),
    detailId = randomUUID();
  accept(frame({ kind: "tool-start", callId, name: "read" }));
  accept(
    frame({
      kind: "detail-begin",
      detailId,
      descriptor: {
        owner: {
          kind: "tool",
          callId,
          blockId: randomUUID(),
          index: 0,
          stage: "result",
        },
        field: "tool-result",
        encoding: "utf8",
      },
    }),
  );
  for (let i = 0; i < 40; i++)
    expect(() =>
      accept(frame({ kind: "detail-chunk", detailId, text: "z".repeat(8192) })),
    ).not.toThrow();
  accept(frame({ kind: "detail-end", detailId }));
  accept(frame({ kind: "tool-end", callId, name: "read", isError: false }));
  expect(recorder.overflowed).toBe(true);
  expect(retained.items.length).toBeLessThanOrEqual(256);
  expect(retained.omitted.other).toBe(true);
  expect(retained.notice).toContain("not retained");
  const finalId = randomUUID();
  for (const f of message(finalId, ["Final answer SECRET-", "LITERAL done."]))
    accept(f);
  expect(recorder.selected(finalId)).toBe("Final answer [redacted] done.");
  expect(retained.items.some((i) => i.id === finalId)).toBe(false);
  expect(recorder.complete).toBe(false);
  expect(saves.length).toBeGreaterThan(0);
});

it("a final message beyond every bound is reported unavailable, never a raw preview", () => {
  const recorder = new WorkflowTranscript(turn(), () => []);
  const finalId = randomUUID();
  for (const f of message(
    finalId,
    Array.from({ length: 40 }, () => "y".repeat(8192)),
  ))
    expect(() => recorder.accept(f)).not.toThrow();
  expect(recorder.selected(finalId)).toBeUndefined();
  expect(recorder.complete).toBe(false);
});

it("coordinator bridge refuses one call without stopping the coordinator and redacts forwarded arguments", async () => {
  const seen: { name: string; args: unknown }[] = [];
  const script = `
    const calls = [
      { id: 1, name: "cadence_plan", args: { design: "Add a token: string field; SECRET-LITERAL" } },
      { id: 2, name: "cadence_plan", args: { design: "x".repeat(400000) } },
      ...Array.from({ length: 22 }, (_, i) => ({ id: i + 3, name: "cadence_status", args: {} })),
    ];
    const replies = [];
    process.on("message", (reply) => {
      replies.push(reply);
      const next = calls[replies.length];
      if (next) process.send(next);
      else {
        process.stdout.write(JSON.stringify(replies));
        process.disconnect();
      }
    });
    process.send(calls[0]);`;
  const result = await runProcess({
    command: process.execPath,
    args: ["-e", script],
    cwd: mkdtempSync(join(tmpdir(), "bridge-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
    secrets: ["SECRET-LITERAL"],
    onCoordinator: async (name, args) => {
      seen.push({ name, args });
      return { observed: name };
    },
  });
  expect(result.outcome, JSON.stringify(result)).toBe("completed");
  const replies = JSON.parse(result.output);
  expect(replies.map((r: { id: number; ok: boolean }) => [r.id, r.ok])).toEqual(
    [
      [1, true],
      [2, false],
      ...Array.from({ length: 22 }, (_, i) => [i + 3, true]),
    ],
  );
  // The refusal says why with a fixed code, never with exception text.
  expect(replies[1]).toEqual({ id: 2, ok: false, code: "oversize" });
  expect(seen.map((s) => s.name)).toEqual([
    "cadence_plan",
    ...Array(22).fill("cadence_status"),
  ]);
  expect(seen[0].args).toEqual({
    design: "Add a token: [redacted] field; [redacted]",
  });
});

it("both coordinator bridge ends permit more than sixteen calls and preserve cancellation", {
  tags: ["slow"],
}, async () => {
  const script = `
    import { createCoordinatorTools } from ${JSON.stringify(new URL("../src/coordinator-tools.ts", import.meta.url).href)};
    const tool = createCoordinatorTools().tools.find(t => t.name === "cadence_status");
    const abort = new AbortController();
    abort.abort();
    try { await tool.execute("canceled", {}, abort.signal); }
    catch (error) { process.stdout.write(error.message + "\\n"); }
    for (let i = 0; i < 24; i++) {
      const result = await tool.execute(String(i), {});
      if (!result.content[0].text.includes("observed")) throw new Error("Missing reply");
    }
    process.stdout.write("completed 24 calls\\n");
    const queuedAbort = new AbortController();
    const first = tool.execute("first", {});
    const queued = tool.execute("queued", {}, queuedAbort.signal);
    const observed = queued.then(() => "unexpected send", error => error.message);
    queuedAbort.abort();
    await first;
    process.stdout.write("queued: " + await observed);
    process.disconnect();`;
  let calls = 0;
  const result = await runProcess({
    command: process.execPath,
    args: ["--input-type=module", "-e", script],
    cwd: mkdtempSync(join(tmpdir(), "bridge-quota-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
    onCoordinator: async () => ({ observed: ++calls }),
  });
  expect(result.outcome, JSON.stringify(result)).toBe("completed");
  expect(calls).toBe(25);
  expect(result.output).toContain("Coordinator canceled");
  expect(result.output).toContain("completed 24 calls");
  expect(result.output).toContain("queued: Coordinator canceled");
});

it("an uninterruptible process is never signalled by timeout, cancellation or output bounds", {
  tags: ["slow"],
}, async () => {
  const late = new AbortController();
  const running = runProcess({
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write("x".repeat(400000)); setTimeout(() => process.exit(0), 300)',
    ],
    cwd: mkdtempSync(join(tmpdir(), "uninterruptible-")),
    timeoutMs: 20,
    signal: late.signal,
    uninterruptible: true,
  });
  late.abort();
  const result = await running;
  expect(result).toMatchObject({
    outcome: "completed",
    closed: true,
    exitCode: 0,
    truncated: true,
  });
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(256 * 1024);
  // The ordinary runner still honours its bound.
  const bounded = await runProcess({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    cwd: mkdtempSync(join(tmpdir(), "bounded-")),
    timeoutMs: 50,
    signal: new AbortController().signal,
  });
  expect(bounded.outcome).toBe("timeout");
});
it("structured assignment reports survive transcript overflow and inspection, but not later effects", () => {
  const retained = turn();
  retained.items = Array.from({ length: 256 }, () => ({
    id: randomUUID(),
    role: "assistant" as const,
    name: "",
    args: "",
    text: "retained prefix",
    error: false,
  }));
  const recorder = new WorkflowTranscript(retained, () => []);
  recorder.accept(
    frame({
      kind: "message-start",
      messageId: randomUUID(),
      role: "assistant",
    }),
  );
  expect(recorder.overflowed).toBe(true);
  const callId = randomUUID(),
    detailId = randomUUID();
  const report = { status: "completed", summary: "Implemented actual work" };
  for (const event of [
    { kind: "tool-start", callId, name: "cadence_report" },
    {
      kind: "detail-begin",
      detailId,
      descriptor: {
        owner: { kind: "tool", callId, stage: "result" },
        field: "tool-result",
        encoding: "canonical-json",
      },
    },
    {
      kind: "detail-chunk",
      detailId,
      text: canonicalJson({
        content: [{ type: "text", text: JSON.stringify(report) }],
      }),
    },
    { kind: "detail-end", detailId },
    { kind: "tool-end", callId, name: "cadence_report", isError: false },
  ])
    recorder.accept(frame(event));
  expect(implementationReport(recorder.submission("cadence_report")!)).toEqual(
    report,
  );
  // A submission belongs to the tool that made it; another role's tool sees none.
  expect(recorder.submission("cadence_route")).toBeUndefined();
  for (const name of ["read", "find", "grep", "ls"]) {
    recorder.accept(frame({ kind: "tool-start", callId: randomUUID(), name }));
    expect(
      implementationReport(recorder.submission("cadence_report")!),
    ).toEqual(report);
  }
  recorder.accept(
    frame({ kind: "tool-start", callId: randomUUID(), name: "edit" }),
  );
  expect(recorder.submission("cadence_report")).toBeUndefined();
});

it("a near-maximum route submission survives the escaping of its retained JSON envelope", () => {
  const recorder = new WorkflowTranscript(turn(), () => []);
  // Within the tool's 64KiB submission bound; its quote-dense instructions
  // are escaped again by the retained envelope, pushing that wrapper's bytes
  // past 64KiB even though the submission itself is within its bound.
  const plan = JSON.stringify({
    tasks: Array.from({ length: 4 }, (_, i) => ({
      id: `t${i}`,
      title: `Task ${i}`,
      instructions: '"q"'.repeat(2666),
      writes: [`f${i}.txt`],
    })),
  });
  expect(Buffer.byteLength(plan)).toBeLessThanOrEqual(ROUTE_PLAN_BYTES);
  expect(
    Buffer.byteLength(
      JSON.stringify({ content: [{ type: "text", text: plan }] }),
    ),
  ).toBeGreaterThan(65536);
  for (const event of submission("cadence_route", plan)) recorder.accept(event);
  const retained = recorder.submission("cadence_route");
  expect(retained).toBe(plan);
  expect(decodeRoutePlan(retained!).tasks).toHaveLength(4);
});

it("review never approves contradictory duplicate keys or an uninspected suffix", () => {
  expect(
    reviewVerdict('{"approved":false,"approved":true,"blockingIssues":[]}'),
  ).toBeNull();
  expect(
    reviewVerdict(
      'Verdict {"approved":false,"approved":true,"example":{"approved":true}}',
    ),
  ).toBeNull();
  const positive = '{"approved":true,"blockingIssues":[]}';
  const negative =
    '{"approved":false,"blockingIssues":["missing requirement"]}';
  const full = `${positive}\n${"context ".repeat(3000)}\n${negative}`;
  const result = reviewReport(full, []);
  expect(reviewVerdict(result.text)).toBeNull();
  expect(
    reviewVerdict(`${Array(64).fill(positive).join("\n")}\n${negative}`),
  ).toBeNull();
});
it("retains complete actionable findings within the result budget, but never dispatches a redacted path", () => {
  const issue = {
    id: "reading",
    source: "AC-1",
    evidence: "有条件的阻塞".repeat(40),
    verify: "the reading position stays put",
    writes: ["src/public.ts", "src/private-literal.ts"],
  };
  const reply = JSON.stringify({
    approved: true,
    summary: "one issue",
    blockingIssues: [issue],
  });
  const full = reviewReport(reply, []);
  expect(full.truncated).toBe(false);
  expect(reviewVerdict(full.text)).toMatchObject({
    approved: false,
    blockingIssues: [issue],
  });
  const safe = reviewReport(reply, ["private-literal"]);
  expect(safe.text).not.toContain("private-literal");
  expect(reviewVerdict(safe.text)?.blockingIssues[0]).toEqual({
    ...issue,
    writes: [],
  });
  expect(safe.verdict?.blockingIssues[0]).toEqual({ ...issue, writes: [] });
  for (const source of ["private-literal", "AC-[redacted]"]) {
    const sanitized = reviewReport(
      JSON.stringify({
        approved: false,
        blockingIssues: [{ ...issue, source, writes: ["a.txt"] }],
      }),
      ["private-literal"],
    );
    expect(typeof sanitized.verdict?.blockingIssues[0]).toBe("string");
    expect(JSON.stringify(sanitized)).not.toContain("private-literal");
  }
});
it("review uses complete sanitized findings even when two submissions have identical displays", async () => {
  const { store, runner, verifier } = createWorkflowStack({
    cwd: "unused",
    root: "unused",
    o: { secrets: () => [] },
  });
  store.save = () => {};
  runner.evidence = () => "";
  const displays: string[] = [];
  for (const suffix of ["A", "B"]) {
    const source = `AC-${"s".repeat(100)}${suffix}`;
    const evidence = `Mismatch: ${"e".repeat(800)}${suffix}`;
    const payload = {
      approved: false,
      summary: "blocked",
      blockingIssues: Array.from({ length: 18 }, (_, i) => ({
        id: `case-${i}`,
        source,
        evidence,
        verify: "recheck this input",
        writes: i === 17 ? [] : ["a.txt"],
      })),
    };
    const recorder = new WorkflowTranscript(turn(), () => []);
    const messageId = randomUUID();
    const frames =
      suffix === "A"
        ? submission("cadence_review", payload)
        : message(messageId, [JSON.stringify(payload)]);
    for (const frame of frames) recorder.accept(frame);
    const parsed = reviewReport(
      recorder.submission("cadence_review") ?? recorder.selected(messageId)!,
      [],
    );
    expect(parsed.truncated).toBe(true);
    displays.push(parsed.text);
    runner.worker = async () => ({
      result: {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        text: parsed.text,
        truncated: true,
        output: "",
        durationMs: 1,
        signal: null,
      },
      review: parsed.verdict,
      step: { id: "review" } as never,
      report: null,
    });
    const review = await verifier.review(
      { run: { steps: [] }, ...livePhases() } as unknown as Live,
      "unused",
      { plan: { tasks: [] }, model: {} } as never,
      [],
    );
    expect(review.blockers).toEqual(payload.blockingIssues);
  }
  expect(displays[1]).toBe(displays[0]);
  expect(Buffer.byteLength(displays[0])).toBeLessThanOrEqual(16384);
});

it("large review fields are projected as valid JSON without changing their complete verdict", () => {
  const issues = Array.from({ length: 40 }, () =>
    "Concrete missing behavior. ".repeat(40),
  );
  const result = reviewReport(
    JSON.stringify({
      approved: true,
      summary: "Details ".repeat(8000),
      blockingIssues: issues,
    }),
    [],
  );
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(16384);
  expect(reviewVerdict(result.text)?.approved).toBe(false);
  const approved = reviewReport(
    JSON.stringify({
      approved: true,
      summary: "Inspected ".repeat(8000),
      blockingIssues: [],
    }),
    [],
  );
  expect(approved.truncated).toBe(true);
  expect(reviewVerdict(approved.text)?.approved).toBe(true);
});

it.each(["partial", "blocked"] as const)(
  "a settled %s report preserves progress but cannot satisfy an assignment",
  async (status) => {
    const report = implementationReport(
      JSON.stringify({ status, summary: "Output preserved; setup unresolved" }),
    );
    expect(report?.status).toBe(status);
    const result = {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      text: "",
      output: "",
      durationMs: 1,
      truncated: false,
      signal: null,
    };
    const step = {
      id: "repair-step",
      kind: "implementation",
      status: "running",
      text: "",
      truncated: false,
    };
    const { store, runner } = createWorkflowStack({
      cwd: "unused",
      root: "unused",
      o: { secrets: () => [] },
    });
    store.save = () => {};
    runner.worker = async () => ({
      result: result as never,
      step: step as never,
      report,
    });
    await expect(
      runner.implementation(
        { abort: new AbortController(), ...livePhases() } as unknown as Live,
        "unused",
        "repair-1",
        "unused",
        {} as never,
      ),
    ).rejects.toThrow(`Assignment ${status}`);
    expect(step.status).toBe(status);
    expect(result.outcome).toBe("completed");
  },
);

it("timed-out POSIX shell checks confirm ESRCH after SIGKILLing surviving process-group descendants, while refused signaling stays unsettled", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "cadence-pgid-settle-"));
  let settled: boolean | undefined;
  // Direct sh exits on SIGTERM while background child (trapping TERM and
  // closing inherited stdio so sh's close event fires immediately) stays in
  // the same POSIX process group until post-close SIGKILL + ESRCH reaps it.
  const script =
    "trap '' TERM; sleep 60 >/dev/null 2>&1 & child=$!; trap 'exit 143' TERM; wait $child";
  const res = await runProcess({
    command: "/bin/sh",
    args: ["-c", script],
    cwd: dir,
    signal: new AbortController().signal,
    timeoutMs: 100,
    onGroupSettled: (ok) => {
      settled = ok;
    },
  });
  expect(res.outcome).toBe("timeout");
  expect(res.closed).toBe(true);
  expect(settled).toBe(true);

  // When maySignal refuses SIGKILL while a descendant remains in the PGID,
  // groupSettled must conservatively stay false (we reap the descendant ourselves).
  let refusedSettled: boolean | undefined;
  let allowSignal = true;
  const refused = await runProcess({
    command: "/bin/sh",
    args: ["-c", `echo $$; ${script}`],
    cwd: dir,
    signal: new AbortController().signal,
    timeoutMs: 100,
    maySignal: () => {
      const ok = allowSignal;
      // Allow initial SIGTERM so sh exits, then refuse post-close SIGKILL.
      allowSignal = false;
      return ok;
    },
    onGroupSettled: (ok) => {
      refusedSettled = ok;
    },
  });
  const spawnedPid = Number(refused.output.trim());
  try {
    expect(refused.outcome).toBe("timeout");
    expect(refused.closed).toBe(true);
    expect(refusedSettled).toBe(false);
  } finally {
    if (Number.isInteger(spawnedPid) && spawnedPid > 0) {
      try {
        process.kill(-spawnedPid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
});
