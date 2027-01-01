import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  collectEntity,
  entityDetail,
  freshEntity,
  materializeEntity,
  sourceAt,
} from "../src/history/entity-state.ts";
import { type HistoryFiles, HistoryReadBudget } from "../src/history/files.ts";
import type { LocatedBatch } from "../src/history/navigation.ts";
import { type SourceRow, SourceRows } from "../src/history/source-row.ts";
import {
  COMPLETE,
  type JournalRow,
  type SavedEvent,
} from "../src/history/types.ts";
import type { AdmissionIntent } from "../src/service/ports.ts";
import {
  type ContextVersion,
  ContractError,
  canonicalJson,
  type Graph,
  type RecordingLink,
  type SanitizedCaptureEvent,
  type StoredCommand,
} from "../src/service-contract.ts";

const SOURCE_UNAVAILABLE = { disposition: "unavailable" as const, value: null };
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function makeHarness() {
  const rows = new Map<string, JournalRow>();
  let seq = 0;

  const makeBatch = (batchRows: JournalRow[]): LocatedBatch => {
    const startOffset = seq * 100;
    const sources: SourceRow[] = batchRows.map((row, index) => {
      const rowSeq = String(++seq);
      const assigned: JournalRow = { ...row, seq: rowSeq };
      batchRows[index] = assigned;
      const offset = startOffset + index;
      const raw = canonicalJson(assigned);
      const source: SourceRow = {
        segment: 1,
        offset,
        bytes: Buffer.byteLength(raw),
        sha256: sha256(raw),
        seq: rowSeq,
      };
      rows.set(`${source.segment}/${source.offset}`, assigned);
      return source;
    });
    const lastSeq = sources.at(-1)?.seq ?? "0";
    return {
      pointer: {
        segment: 1,
        offset: startOffset,
        bytes: sources.reduce((sum, s) => sum + s.bytes, 0) || 1,
        seq: lastSeq,
      },
      sourceRow: (index) => sources[index],
      rows: batchRows,
      previous: String(Math.max(0, Number(lastSeq) - batchRows.length)),
      next: { segment: 1, offset: startOffset + batchRows.length },
    };
  };

  const sources = new SourceRows(
    {} as HistoryFiles,
    new HistoryReadBudget(),
    (source) => {
      const row = rows.get(`${source.segment}/${source.offset}`);
      if (!row) throw new ContractError("corrupt-selected");
      return row;
    },
  );

  return { makeBatch, sources };
}

function makeLink(overrides: Partial<RecordingLink> = {}): RecordingLink {
  return {
    epoch: randomUUID(),
    taskId: randomUUID(),
    runId: randomUUID(),
    childRunId: randomUUID(),
    ...overrides,
  };
}

function captureRow(
  link: RecordingLink,
  events: (SanitizedCaptureEvent | Extract<SavedEvent, { kind: "end" }>)[],
): JournalRow {
  let workerSeq = 0;
  return {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: {
      kind: "capture",
      link,
      source: {
        first: 1,
        last: Math.max(1, events.length),
        firstObservedMs: 0,
        lastObservedMs: 0,
      },
      events: events.map((entry) => {
        if ("detail" in entry) return entry;
        const n = ++workerSeq;
        return {
          kind: "capture" as const,
          id: randomUUID(),
          value: {
            source: {
              first: n,
              last: n,
              firstObservedMs: 0,
              lastObservedMs: 0,
            },
            event: entry,
          },
        };
      }),
    },
  };
}

function makeContext(task: ContextVersion["task"] = null): ContextVersion {
  return {
    epoch: randomUUID(),
    accessGeneration: 1,
    configRev: 1,
    controlRev: 1,
    workspaceId: randomUUID(),
    cwdId: randomUUID(),
    model: {
      sourceSelectionId: randomUUID(),
      provider: "fixture",
      model: "fixed",
      api: "openai-completions",
      thinking: "off",
    },
    checkEnvGeneration: 1,
    checkoutGeneration: 0,
    observation: { identity: "a".repeat(64), complete: true },
    task,
  };
}

function admissionRow(intent: AdmissionIntent): JournalRow {
  const record: StoredCommand = {
    identity: intent.identity,
    receipt: {
      commandId: intent.commandId,
      operationId: intent.operationId,
      runId: intent.runId,
      admission: "accepted",
      committedSeq: "1",
      execution: null,
      settlement: null,
      created: intent.createdTaskId
        ? { kind: "task", taskId: intent.createdTaskId, state: "reserved" }
        : null,
      publication: "pending",
    },
  };
  return {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: {
      kind: "admission",
      intent,
      record,
    },
  };
}

function createTaskRow(taskId: string, goal = "initial goal"): JournalRow {
  return admissionRow({
    commandId: randomUUID(),
    operationId: randomUUID(),
    runId: null,
    createdTaskId: taskId,
    identity: {
      kind: "action",
      expected: makeContext(null),
      action: { kind: "create", taskKind: "research", goal },
    },
  });
}

function savePlanRows(
  taskId: string,
  expectedRevision: number,
  planRevision: number,
  planText = "plan body",
): { admission: JournalRow; detailRow: JournalRow; plan: Graph["plan"] } {
  const operationId = randomUUID();
  const detailId = randomUUID();
  const planRecordId = randomUUID();
  const plan: Graph["plan"] = {
    recordId: planRecordId,
    version: planRevision,
    field: "plan",
    bytes: Buffer.byteLength(planText),
    sha256: sha256(planText),
  };
  const context = makeContext({
    id: taskId,
    kind: "research",
    revision: expectedRevision,
    identity: "b".repeat(64),
    graphRevision: null,
    graphIdentity: null,
  });
  const graph: Graph = {
    schema: "cadence-graph/2",
    taskId,
    taskKind: "research",
    taskRevision: expectedRevision,
    revision: planRevision,
    planRevision,
    plan,
    assignments: [
      {
        id: "one",
        purpose: "research",
        instructions: "Inspect",
        expectedOutput: "Findings",
        role: { role: "design-explorer", sha256: "a".repeat(64) },
        model: context.model,
        dependencies: [],
      },
    ],
  };
  const admission = admissionRow({
    commandId: randomUUID(),
    operationId,
    runId: null,
    createdTaskId: null,
    identity: {
      kind: "action",
      expected: context,
      action: { kind: "save-plan", taskId, plan: planText, graph },
    },
  });
  const detailRow: JournalRow = {
    kind: "record",
    id: randomUUID(),
    seq: "1",
    value: {
      kind: "owner",
      link: {
        epoch: context.epoch,
        operationId,
        taskId,
        runId: null,
      },
      observedMs: 0,
      events: [
        {
          kind: "end",
          source: null,
          detail: {
            detailId,
            origin: { kind: "owner", id: operationId },
            owner: {
              taskId,
              runId: null,
              childRunId: null,
              entity: { kind: "task", id: taskId, version: planRevision },
            },
            descriptor: null,
            content: plan,
            coverage: COMPLETE,
          },
        },
      ],
    },
  };
  return { admission, detailRow, plan };
}

function runCollect(
  state: ReturnType<typeof freshEntity>,
  batches: LocatedBatch[],
): void {
  for (const batch of batches) {
    for (let row = 0; row < batch.rows.length; row++) {
      const v = batch.rows[row].value;
      const count =
        v.kind === "capture" || v.kind === "owner" ? v.events.length : 1;
      for (let event = 0; event < count; event++) {
        collectEntity(state, batch, row, event);
        if (state.done) return;
      }
    }
  }
  if (state.detailId && !state.detail) {
    for (const batch of batches) {
      for (let row = 0; row < batch.rows.length; row++) {
        const v = batch.rows[row].value;
        if (v.kind !== "capture" && v.kind !== "owner") continue;
        for (let event = 0; event < v.events.length; event++) {
          if (entityDetail(state, batch.rows[row], event)) {
            state.detail = sourceAt(batch, row, event);
            return;
          }
        }
      }
    }
  }
}

describe("collectEntity state transitions", () => {
  it("rejects duplicate message-start (before and after message-end) and duplicate message-end", () => {
    const link = makeLink();
    const messageId = randomUUID();
    const start: SanitizedCaptureEvent = {
      kind: "message-start",
      messageId,
      role: "assistant",
      source: SOURCE_UNAVAILABLE,
      resultCallId: null,
    };
    const end: SanitizedCaptureEvent = {
      kind: "message-end",
      messageId,
      finalDetailId: null,
      finalBlockCount: 0,
      stopReason: "stop",
    };

    // Duplicate message-start before message-end
    {
      const h = makeHarness();
      const batch = h.makeBatch([captureRow(link, [start, start])]);
      const state = freshEntity("message", messageId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }

    // Duplicate message-start after message-end (must not reset version to 1)
    {
      const h = makeHarness();
      const batch = h.makeBatch([captureRow(link, [start, end, start])]);
      const state = freshEntity("message", messageId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }

    // Duplicate message-end
    {
      const h = makeHarness();
      const batch = h.makeBatch([captureRow(link, [start, end, end])]);
      const state = freshEntity("message", messageId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }

    // message-end without message-start
    {
      const h = makeHarness();
      const batch = h.makeBatch([captureRow(link, [end])]);
      const state = freshEntity("message", messageId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }
  });

  it("materializes valid message-start and message-end sequences", () => {
    const link = makeLink();
    const messageId = randomUUID();
    const detailId = randomUUID();
    const finalContent = {
      recordId: randomUUID(),
      version: 1,
      field: "final-text" as const,
      bytes: 5,
      sha256: sha256("hello"),
    };
    const start: SanitizedCaptureEvent = {
      kind: "message-start",
      messageId,
      role: "assistant",
      source: SOURCE_UNAVAILABLE,
      resultCallId: null,
    };
    const endDetail: Extract<SavedEvent, { kind: "end" }> = {
      kind: "end",
      source: null,
      detail: {
        detailId,
        origin: { kind: "worker", id: link.childRunId },
        owner: {
          taskId: link.taskId,
          runId: link.runId,
          childRunId: link.childRunId,
          entity: { kind: "message", id: messageId, version: 1 },
        },
        descriptor: {
          owner: { kind: "message-final", messageId },
          field: "final-text",
          encoding: "utf8",
        },
        content: finalContent,
        coverage: COMPLETE,
      },
    };
    const end: SanitizedCaptureEvent = {
      kind: "message-end",
      messageId,
      finalDetailId: detailId,
      finalBlockCount: 1,
      stopReason: "stop",
    };

    const h = makeHarness();
    const batch = h.makeBatch([captureRow(link, [start, endDetail, end])]);

    const latest = freshEntity("message", messageId, null);
    runCollect(latest, [batch]);
    expect(materializeEntity(latest, h.sources)).toMatchObject({
      kind: "message",
      version: 2,
      state: "final",
      finalBlockCount: 1,
      finalText: finalContent,
    });

    const partial = freshEntity("message", messageId, 1);
    runCollect(partial, [batch]);
    expect(materializeEntity(partial, h.sources)).toMatchObject({
      kind: "message",
      version: 1,
      state: "partial",
      finalBlockCount: null,
      finalText: null,
    });
  });

  it("rejects duplicate task create (including after save-plan) and regressing save-plan revisions", () => {
    const taskId = randomUUID();

    // Duplicate create immediately after create
    {
      const h = makeHarness();
      const batch = h.makeBatch([
        createTaskRow(taskId, "first"),
        createTaskRow(taskId, "second"),
      ]);
      const state = freshEntity("task", taskId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }

    // Duplicate create after save-plan
    {
      const h = makeHarness();
      const saved = savePlanRows(taskId, 1, 1);
      const batch = h.makeBatch([
        createTaskRow(taskId, "first"),
        saved.admission,
        saved.detailRow,
        createTaskRow(taskId, "reset"),
      ]);
      const state = freshEntity("task", taskId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }

    // Regressing save-plan expected revision (revision 2 -> 3, then 1 -> 2)
    {
      const h = makeHarness();
      const plan1 = savePlanRows(taskId, 1, 1, "plan 1");
      const plan2 = savePlanRows(taskId, 2, 2, "plan 2");
      const stale = savePlanRows(taskId, 1, 3, "stale plan");
      const batch = h.makeBatch([
        createTaskRow(taskId),
        plan1.admission,
        plan1.detailRow,
        plan2.admission,
        plan2.detailRow,
        stale.admission,
        stale.detailRow,
      ]);
      const state = freshEntity("task", taskId, null);
      expect(() => runCollect(state, [batch])).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }
  });

  it("materializes valid task create -> save-plan sequences and ignores save-plan for legacy tasks", () => {
    const taskId = randomUUID();
    const h = makeHarness();
    const plan1 = savePlanRows(taskId, 1, 1, "plan 1");
    const planRetry = savePlanRows(taskId, 1, 1, "plan 1 retry");
    const plan2 = savePlanRows(taskId, 2, 2, "plan 2");
    const batch = h.makeBatch([
      createTaskRow(taskId, "ship feature"),
      plan1.admission,
      plan1.detailRow,
      planRetry.admission,
      planRetry.detailRow,
      plan2.admission,
      plan2.detailRow,
    ]);
    const state = freshEntity("task", taskId, null);
    runCollect(state, [batch]);
    expect(materializeEntity(state, h.sources)).toMatchObject({
      kind: "task",
      version: 3,
      goal: "ship feature",
      plan: plan2.plan,
    });

    // Legacy task without create admission stays undefined for legacy fallback
    const legacyId = randomUUID();
    const hLegacy = makeHarness();
    const legacyPlan = savePlanRows(legacyId, 1, 1, "legacy plan");
    const legacyBatch = hLegacy.makeBatch([
      legacyPlan.admission,
      legacyPlan.detailRow,
    ]);
    const legacyState = freshEntity("task", legacyId, null);
    runCollect(legacyState, [legacyBatch]);
    expect(legacyState.first).toBeNull();
    expect(materializeEntity(legacyState, hLegacy.sources)).toBeUndefined();
  });

  it("rejects duplicate tool-start, duplicate tool-end, post-tool-end events, and invalid tool transitions", () => {
    const link = makeLink();
    const messageId = randomUUID();
    const blockId = randomUUID();
    const callId = randomUUID();
    const declaration = { messageId, blockId };

    const declPartial: SanitizedCaptureEvent = {
      kind: "call-declaration",
      callId,
      declaration,
      index: 0,
      source: SOURCE_UNAVAILABLE,
      name: "read",
      argsDetailId: null,
      stage: "partial",
    };
    const declFinal: SanitizedCaptureEvent = {
      ...declPartial,
      stage: "final",
    };
    const startDeclared: SanitizedCaptureEvent = {
      kind: "tool-start",
      callId,
      declaration,
      source: SOURCE_UNAVAILABLE,
      name: "read",
      argsDetailId: null,
    };
    const endObserved: SanitizedCaptureEvent = {
      kind: "tool-end",
      callId,
      declaration,
      source: SOURCE_UNAVAILABLE,
      name: "read",
      resultDetailId: randomUUID(),
      isError: false,
      association: "declared",
      startObserved: true,
    };
    const endUnobserved: SanitizedCaptureEvent = {
      ...endObserved,
      declaration: null,
      association: "orphan",
      startObserved: false,
    };

    const invalidSequences: [string, SanitizedCaptureEvent[]][] = [
      ["duplicate tool-start", [startDeclared, startDeclared]],
      ["duplicate tool-end", [startDeclared, endObserved, endObserved]],
      [
        "call-declaration after tool-end",
        [declFinal, startDeclared, endObserved, declPartial],
      ],
      [
        "tool-start after tool-end",
        [startDeclared, endObserved, startDeclared],
      ],
      ["call-declaration after tool-start", [startDeclared, declFinal]],
      ["call-declaration after final declaration", [declFinal, declFinal]],
      ["partial declaration after final declaration", [declFinal, declPartial]],
      ["tool-end startObserved=true without tool-start", [endObserved]],
      [
        "tool-end startObserved=false after tool-start",
        [startDeclared, endUnobserved],
      ],
    ];

    for (const [label, events] of invalidSequences) {
      const h = makeHarness();
      const batch = h.makeBatch([captureRow(link, events)]);
      const state = freshEntity("tool", callId, null);
      expect(() => runCollect(state, [batch]), label).toThrow(
        expect.objectContaining({ code: "corrupt-selected" }),
      );
    }
  });

  it("materializes valid tool event sequences identically", () => {
    const link = makeLink();
    const messageId = randomUUID();
    const blockId = randomUUID();
    const declaration = { messageId, blockId };

    // 1. call-declaration partial -> partial -> final -> tool-start -> tool-end
    {
      const callId = randomUUID();
      const h = makeHarness();
      const end: SanitizedCaptureEvent = {
        kind: "tool-end",
        callId,
        declaration,
        source: SOURCE_UNAVAILABLE,
        name: "read",
        resultDetailId: randomUUID(),
        isError: false,
        association: "declared",
        startObserved: true,
      };
      const batch = h.makeBatch([
        captureRow(link, [
          {
            kind: "call-declaration",
            callId,
            declaration,
            index: 0,
            source: SOURCE_UNAVAILABLE,
            name: "read",
            argsDetailId: null,
            stage: "partial",
          },
          {
            kind: "call-declaration",
            callId,
            declaration,
            index: 0,
            source: SOURCE_UNAVAILABLE,
            name: "read",
            argsDetailId: null,
            stage: "partial",
          },
          {
            kind: "call-declaration",
            callId,
            declaration,
            index: 0,
            source: SOURCE_UNAVAILABLE,
            name: "read",
            argsDetailId: null,
            stage: "final",
          },
          {
            kind: "tool-start",
            callId,
            declaration,
            source: SOURCE_UNAVAILABLE,
            name: "read",
            argsDetailId: null,
          },
          end,
        ]),
      ]);
      const state = freshEntity("tool", callId, null);
      runCollect(state, [batch]);
      expect(materializeEntity(state, h.sources)).toMatchObject({
        kind: "tool",
        version: 5,
        declaration,
        declarationStage: "final",
        startObserved: true,
        result: end,
      });
    }

    // 2. tool-start without declaration -> tool-end
    {
      const callId = randomUUID();
      const h = makeHarness();
      const end: SanitizedCaptureEvent = {
        kind: "tool-end",
        callId,
        declaration: null,
        source: SOURCE_UNAVAILABLE,
        name: "bash",
        resultDetailId: randomUUID(),
        isError: false,
        association: "execution-only",
        startObserved: true,
      };
      const batch = h.makeBatch([
        captureRow(link, [
          {
            kind: "tool-start",
            callId,
            declaration: null,
            source: SOURCE_UNAVAILABLE,
            name: "bash",
            argsDetailId: null,
          },
          end,
        ]),
      ]);
      const state = freshEntity("tool", callId, null);
      runCollect(state, [batch]);
      expect(materializeEntity(state, h.sources)).toMatchObject({
        kind: "tool",
        version: 2,
        declaration: null,
        declarationStage: null,
        startObserved: true,
        result: end,
      });
    }

    // 3. orphan tool-end with startObserved=false
    {
      const callId = randomUUID();
      const h = makeHarness();
      const end: SanitizedCaptureEvent = {
        kind: "tool-end",
        callId,
        declaration: null,
        source: SOURCE_UNAVAILABLE,
        name: "read",
        resultDetailId: randomUUID(),
        isError: true,
        association: "orphan",
        startObserved: false,
      };
      const batch = h.makeBatch([captureRow(link, [end])]);
      const state = freshEntity("tool", callId, null);
      runCollect(state, [batch]);
      expect(materializeEntity(state, h.sources)).toMatchObject({
        kind: "tool",
        version: 1,
        declaration: null,
        declarationStage: null,
        startObserved: false,
        result: end,
      });
    }
  });
});
