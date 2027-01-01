import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HistoryReadBudget } from "../src/history/files.ts";
import type { LocatedBatch } from "../src/history/navigation.ts";
import { READ_PROOF_PLAINTEXT_BYTES } from "../src/history/read-proof.ts";
import { freshProgress } from "../src/history/retained-progress.ts";
import {
  collectRun,
  decodeRunProgressState,
  freshRun,
  materializeRun,
  type RunProgressState,
} from "../src/history/run-progress-state.ts";
import { RunState } from "../src/history/run-state.ts";
import { type SourceRow, SourceRows } from "../src/history/source-row.ts";
import { COMPLETE, type JournalRow } from "../src/history/types.ts";
import { freshValidator } from "../src/history/validator.ts";
import type { AdmissionIntent } from "../src/service/ports.ts";
import {
  type CheckSelection,
  type ContextVersion,
  canonicalJson,
  LIMITS,
  type OwnerFact,
  publicError,
  type RunIdentity,
  type StoredCommand,
  type WorkerCompletion,
} from "../src/service-contract.ts";

interface Harness {
  runId: string;
  taskId: string;
  epoch: string;
  operationId: string;
  commandId: string;
  sourceSelectionId: string;
  cwdId: string;
  context: ContextVersion;
  checkSelection: CheckSelection;
  parent: RunProgressState;
  child: RunProgressState | null;
  runState: RunState;
  rows: Map<string, JournalRow>;
  seq: number;
  offset: number;
}

function makeHarness(
  options: {
    kind?: RunIdentity["kind"];
    taskKind?: "code" | "research";
    childIds?: string[];
    trackChildId?: string | null;
  } = {},
): Harness {
  const runId = randomUUID();
  const taskId = randomUUID();
  const epoch = randomUUID();
  const operationId = randomUUID();
  const commandId = randomUUID();
  const sourceSelectionId = randomUUID();
  const cwdId = randomUUID();
  const taskKind = options.taskKind ?? "research";
  const context: ContextVersion = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    controlRev: 1,
    workspaceId: randomUUID(),
    cwdId,
    model: {
      sourceSelectionId,
      provider: "fixture",
      model: "fixed",
      api: "openai-completions",
      thinking: "off",
    },
    checkEnvGeneration: 1,
    checkoutGeneration: 0,
    observation: { identity: "a".repeat(64), complete: true },
    task: {
      id: taskId,
      kind: taskKind,
      revision: 1,
      identity: "a".repeat(64),
      graphRevision: null,
      graphIdentity: null,
    },
  };
  const checkSelection: CheckSelection = {
    kind: "configured",
    name: "unit",
    command: "true",
    timeoutMs: 1000,
  };
  const trackChildId =
    options.trackChildId !== undefined
      ? options.trackChildId
      : (options.childIds?.[0] ?? null);
  return {
    runId,
    taskId,
    epoch,
    operationId,
    commandId,
    sourceSelectionId,
    cwdId,
    context,
    checkSelection,
    parent: freshRun(runId, null, 0),
    child: trackChildId ? freshRun(runId, trackChildId, 1) : null,
    runState: new RunState(runId),
    rows: new Map(),
    seq: 0,
    offset: 0,
  };
}

function makeBatch(h: Harness, value: JournalRow["value"]): LocatedBatch {
  const seq = String(++h.seq);
  const offset = h.offset;
  h.offset += 100;
  const row: JournalRow = {
    kind: "record",
    seq,
    id: randomUUID(),
    value,
  };
  const sha256 = createHash("sha256").update(canonicalJson(row)).digest("hex");
  const locator: SourceRow = {
    segment: 1,
    offset,
    bytes: 100,
    sha256,
    seq,
  };
  h.rows.set(`${locator.segment}/${locator.offset}`, row);
  return {
    pointer: { segment: 1, offset, bytes: 100, seq },
    rows: [row],
    previous: String(h.seq - 1),
    next: { segment: 1, offset: h.offset },
    sourceRow: () => locator,
  };
}

function feedOne(state: RunProgressState, batch: LocatedBatch): void {
  const row = batch.rows[0];
  const eventCount =
    row.value.kind === "capture" || row.value.kind === "owner"
      ? row.value.events.length
      : 1;
  for (let i = 0; i < eventCount; i++) collectRun(state, batch, 0, i);
}

function applyAll(h: Harness, value: JournalRow["value"]): LocatedBatch {
  const batch = makeBatch(h, value);
  h.runState.apply(batch.rows[0], batch.pointer.seq);
  feedOne(h.parent, batch);
  h.parent = decodeRunProgressState(
    JSON.parse(canonicalJson(h.parent, READ_PROOF_PLAINTEXT_BYTES)),
  );
  if (h.child) {
    feedOne(h.child, batch);
    h.child = decodeRunProgressState(
      JSON.parse(canonicalJson(h.child, READ_PROOF_PLAINTEXT_BYTES)),
    );
  }
  return batch;
}

function expectBothReject(h: Harness, value: JournalRow["value"]): void {
  const batch = makeBatch(h, value);
  const runCopy = h.runState.copy();
  const parentCopy = structuredClone(h.parent);
  expect(() => runCopy.apply(batch.rows[0], batch.pointer.seq)).toThrowError(
    "corrupt-selected",
  );
  expect(() => feedOne(parentCopy, batch)).toThrowError("corrupt-selected");
  if (h.child) {
    const childCopy = structuredClone(h.child);
    expect(() => feedOne(childCopy, batch)).toThrowError("corrupt-selected");
  }
}

function admissionRow(
  h: Harness,
  kind: RunIdentity["kind"] = "generate-plan",
): JournalRow["value"] {
  const action =
    kind === "check"
      ? {
          kind: "check" as const,
          taskId: h.taskId,
          check: h.checkSelection,
        }
      : kind === "start"
        ? {
            kind: "start" as const,
            taskId: h.taskId,
            graph: {
              recordId: randomUUID(),
              revision: 1,
              sha256: "b".repeat(64),
            },
          }
        : { kind: "generate-plan" as const, taskId: h.taskId };
  const identity = {
    kind: "action" as const,
    expected: h.context,
    action,
  };
  const intent: AdmissionIntent = {
    commandId: h.commandId,
    operationId: h.operationId,
    runId: h.runId,
    createdTaskId: null,
    identity,
  };
  const record: StoredCommand = {
    identity,
    receipt: {
      commandId: h.commandId,
      operationId: h.operationId,
      runId: h.runId,
      admission: "accepted",
      created: null,
      committedSeq: "1",
      publication: "pending",
      execution: null,
      settlement: null,
    },
  };
  return { kind: "admission", intent, record };
}

function ownerRow(
  h: Harness,
  fact: OwnerFact,
  linkOverrides: Partial<{
    epoch: string;
    taskId: string;
    runId: string;
    operationId: string;
  }> = {},
): JournalRow["value"] {
  return {
    kind: "owner",
    observedMs: 0,
    link: {
      epoch: linkOverrides.epoch ?? h.epoch,
      taskId: linkOverrides.taskId ?? h.taskId,
      runId: linkOverrides.runId ?? h.runId,
      operationId: linkOverrides.operationId ?? h.operationId,
    },
    events: [
      { kind: "owner", id: randomUUID(), value: { kind: "fact", fact } },
    ],
  };
}

function parentAdmittedFact(
  h: Harness,
  childIds: string[],
  kind: RunIdentity["kind"] = "generate-plan",
): Extract<OwnerFact, { kind: "parent-admitted" }> {
  return {
    kind: "parent-admitted",
    runId: h.runId,
    identity: {
      operationId: h.operationId,
      commandId: h.commandId,
      kind,
      context: h.context,
      graph: null,
      assignments: childIds.map((childRunId, i) => ({
        assignmentId: `a-${i}`,
        childRunId,
      })),
    },
  };
}

function completionFor(childRunId: string): WorkerCompletion {
  return {
    childRunId,
    native: {
      outcome: "completed",
      closure: "direct-child-closed",
      exitCode: 0,
      signal: null,
      durationMs: 5,
      stdin: "delivered",
      final: "valid",
      cleanup: "settled",
      capture: COMPLETE,
    },
    selected: null,
    recording: {
      status: "refused",
      selected: null,
      error: publicError("unavailable"),
    },
  };
}

function parentSettledFact(
  h: Harness,
  childIds: string[],
  settled: Map<string, { completion: WorkerCompletion; seq: string }>,
): Extract<OwnerFact, { kind: "parent-settled" }> {
  return {
    kind: "parent-settled",
    runId: h.runId,
    settlement: {
      kind: "parent",
      outcome: "completed",
      required: childIds.map((childRunId, i) => {
        const done = settled.get(childRunId);
        return {
          assignmentId: `a-${i}`,
          childRunId,
          native: done?.completion.native ?? null,
          settlementSeq: done?.seq ?? null,
          recording: done?.completion.recording ?? {
            status: "refused",
            selected: null,
            error: publicError("unavailable"),
          },
        };
      }),
    },
  };
}

function sourcesFor(h: Harness): SourceRows {
  return new SourceRows(
    null as never,
    new HistoryReadBudget(),
    (source: SourceRow) => {
      const found = h.rows.get(`${source.segment}/${source.offset}`);
      if (!found) throw new Error("missing fixture row");
      return found;
    },
  );
}

describe("collectRun state-transition parity with RunState", () => {
  it("rejects duplicate admission, duplicate parent-admitted, and premature/duplicate parent-settled", () => {
    const childId = randomUUID();
    const h = makeHarness({ childIds: [childId] });

    // parent-settled before admission is rejected.
    expectBothReject(
      h,
      ownerRow(h, parentSettledFact(h, [childId], new Map())),
    );

    applyAll(h, admissionRow(h));
    // Duplicate admission is rejected.
    expectBothReject(h, admissionRow(h));

    applyAll(h, ownerRow(h, parentAdmittedFact(h, [childId])));
    // Duplicate parent-admitted is rejected.
    expectBothReject(h, ownerRow(h, parentAdmittedFact(h, [childId])));
    // Admission after parent-admitted is rejected.
    expectBothReject(h, admissionRow(h));

    // Settle without launching child (valid unlaunched settlement).
    applyAll(h, ownerRow(h, parentSettledFact(h, [childId], new Map())));
    // Duplicate parent-settled is rejected.
    expectBothReject(
      h,
      ownerRow(h, parentSettledFact(h, [childId], new Map())),
    );
  });

  it("rejects duplicate admission-closed, admission-closed before admission, and admission-closed after settlement", () => {
    const childId = randomUUID();
    const h = makeHarness({ childIds: [childId] });

    expectBothReject(
      h,
      ownerRow(h, { kind: "admission-closed", reason: "wait-expired" }),
    );

    applyAll(h, admissionRow(h));
    applyAll(h, ownerRow(h, parentAdmittedFact(h, [childId])));
    applyAll(
      h,
      ownerRow(h, { kind: "admission-closed", reason: "wait-expired" }),
    );
    expectBothReject(
      h,
      ownerRow(h, { kind: "admission-closed", reason: "canceled" }),
    );

    // Also test admission-closed after parent-settled.
    const h2 = makeHarness({ childIds: [childId] });
    applyAll(h2, admissionRow(h2));
    applyAll(h2, ownerRow(h2, parentAdmittedFact(h2, [childId])));
    applyAll(h2, ownerRow(h2, parentSettledFact(h2, [childId], new Map())));
    expectBothReject(
      h2,
      ownerRow(h2, { kind: "admission-closed", reason: "canceled" }),
    );
  });

  it("enforces check-start and check-settled ordering, uniqueness, and non-collision with parent-settled", () => {
    const checkId = randomUUID();
    const before = { ...hBefore("a"), checkoutGeneration: 0 };
    const otherBefore = { ...hBefore("b"), checkoutGeneration: 1 };

    const makeStart = (
      id = checkId,
      obs = before,
    ): Extract<OwnerFact, { kind: "check-start" }> => ({
      kind: "check-start",
      checkId: id,
      selection: h.checkSelection,
      cwdId: h.cwdId,
      cwdLabel: "fixture",
      checkEnvGeneration: 1,
      before: obs,
    });
    const makeSettled = (
      id = checkId,
      obs = before,
    ): Extract<OwnerFact, { kind: "check-settled" }> => ({
      kind: "check-settled",
      checkId: id,
      before: obs,
      after: obs,
      output: null,
      coverage: COMPLETE,
      status: "passed",
      native: {
        outcome: "completed",
        closure: "direct-child-closed",
        exitCode: 0,
        signal: null,
        durationMs: 2,
        stdin: "not-required",
      },
    });

    const h = makeHarness({ kind: "check", taskKind: "code", childIds: [] });

    // Before admission
    expectBothReject(h, ownerRow(h, makeStart()));
    expectBothReject(h, ownerRow(h, makeSettled()));

    applyAll(h, admissionRow(h, "check"));
    applyAll(h, ownerRow(h, parentAdmittedFact(h, [], "check")));

    // check-settled without check-start
    expectBothReject(h, ownerRow(h, makeSettled()));
    // parent-settled on a check run
    expectBothReject(h, ownerRow(h, parentSettledFact(h, [], new Map())));

    applyAll(h, ownerRow(h, makeStart()));
    // Duplicate check-start
    expectBothReject(h, ownerRow(h, makeStart()));
    // Mismatched checkId or before observation
    expectBothReject(h, ownerRow(h, makeSettled(randomUUID(), before)));
    expectBothReject(h, ownerRow(h, makeSettled(checkId, otherBefore)));

    applyAll(h, ownerRow(h, makeSettled()));
    // Duplicate check-settled or collision with parent-settled
    expectBothReject(h, ownerRow(h, makeSettled()));
    expectBothReject(h, ownerRow(h, parentSettledFact(h, [], new Map())));

    expect(materializeRun(h.parent, sourcesFor(h), h.epoch).projection).toEqual(
      h.runState.projections(h.epoch)[0],
    );

    // Non-check run cannot emit check-start
    const nonCheck = makeHarness({ childIds: [randomUUID()] });
    applyAll(nonCheck, admissionRow(nonCheck));
    applyAll(
      nonCheck,
      ownerRow(
        nonCheck,
        parentAdmittedFact(nonCheck, [nonCheck.child!.childId!]),
      ),
    );
    expectBothReject(
      nonCheck,
      ownerRow(nonCheck, {
        kind: "check-start",
        checkId,
        selection: nonCheck.checkSelection,
        cwdId: nonCheck.cwdId,
        cwdLabel: "fixture",
        checkEnvGeneration: 1,
        before,
      }),
    );
  });

  it("enforces child auth-preparation, auth-settlement, launch, capture, and settlement invariants on parent and child projections", () => {
    const child1 = randomUUID();
    const child2 = randomUUID();
    const h = makeHarness({ childIds: [child1, child2], trackChildId: child1 });

    const authOp1 = randomUUID();
    const authOp2 = randomUUID();
    const authPrep = (
      childRunId: string,
      opId: string,
    ): JournalRow["value"] => ({
      kind: "auth-preparation",
      intent: {
        operationId: opId,
        epoch: h.epoch,
        runId: h.runId,
        childRunId,
        sourceSelectionId: h.sourceSelectionId,
        validityMs: 1000,
      },
    });
    const authSettle = (
      opId: string,
      outcome: "resolved" | "refused" | "failed" = "resolved",
      admissionClosed = false,
    ): JournalRow["value"] => ({
      kind: "auth-settlement",
      result: { operationId: opId, outcome, admissionClosed },
    });
    const launchRow = (childRunId: string): JournalRow["value"] => ({
      kind: "launch",
      operationId: h.operationId,
      link: { epoch: h.epoch, taskId: h.taskId, runId: h.runId, childRunId },
    });
    const captureRow = (
      childRunId: string,
    ): Extract<JournalRow["value"], { kind: "capture" }> => ({
      kind: "capture",
      link: { epoch: h.epoch, taskId: h.taskId, runId: h.runId, childRunId },
      source: { first: 1, last: 1, firstObservedMs: 1, lastObservedMs: 1 },
      events: [],
    });
    const settlementRow = (
      childRunId: string,
      completion: WorkerCompletion,
    ): JournalRow["value"] => ({
      kind: "settlement",
      link: { epoch: h.epoch, taskId: h.taskId, runId: h.runId, childRunId },
      completion,
    });

    // Before admission: auth-preparation, launch, settlement all rejected.
    expectBothReject(h, authPrep(child1, authOp1));
    expectBothReject(h, launchRow(child1));
    expectBothReject(h, settlementRow(child1, completionFor(child1)));

    applyAll(h, admissionRow(h));
    applyAll(h, ownerRow(h, parentAdmittedFact(h, [child1, child2])));

    // Launch without auth & settlement without launch rejected.
    expectBothReject(h, launchRow(child1));
    expectBothReject(h, settlementRow(child1, completionFor(child1)));
    // Unknown childRunId rejected.
    expectBothReject(h, authPrep(randomUUID(), randomUUID()));

    // Prepare auth for child1.
    applyAll(h, authPrep(child1, authOp1));
    // Duplicate auth-preparation for same child or same operationId rejected.
    expectBothReject(h, authPrep(child1, randomUUID()));
    expectBothReject(h, authPrep(child2, authOp1));
    // Launch while auth still pending rejected.
    expectBothReject(h, launchRow(child1));
    // parent-settled while auth still pending rejected.
    expectBothReject(
      h,
      ownerRow(h, parentSettledFact(h, [child1, child2], new Map())),
    );

    // Unrelated auth-settlement from another run is ignored cleanly.
    applyAll(h, authSettle(randomUUID(), "resolved", false));

    // Settle auth for child1 as resolved.
    applyAll(h, authSettle(authOp1, "resolved", false));
    // Duplicate auth-settlement for same operationId rejected.
    expectBothReject(h, authSettle(authOp1, "resolved", false));

    // Launch child1.
    applyAll(h, launchRow(child1));
    // Duplicate launch for same child rejected.
    expectBothReject(h, launchRow(child1));
    // parent-settled while launched child is not settled rejected.
    expectBothReject(
      h,
      ownerRow(h, parentSettledFact(h, [child1, child2], new Map())),
    );

    // Prepare & refuse auth for child2 -> launch must be rejected!
    applyAll(h, authPrep(child2, authOp2));
    applyAll(h, authSettle(authOp2, "refused", false));
    expectBothReject(h, launchRow(child2));

    // Settle child1.
    const c1Completion = completionFor(child1);
    const c1Batch = applyAll(h, settlementRow(child1, c1Completion));
    // Duplicate settlement for child1 rejected.
    expectBothReject(h, settlementRow(child1, c1Completion));
    // Launch after settlement for child1 rejected.
    expectBothReject(h, launchRow(child1));
    // Capture with an event after child1 settlement rejected.
    const captureWithEvent: JournalRow["value"] = {
      ...captureRow(child1),
      events: [
        {
          kind: "capture",
          id: randomUUID(),
          value: {
            source: {
              first: 1,
              last: 1,
              firstObservedMs: 1,
              lastObservedMs: 1,
            },
            event: {
              kind: "message-start",
              messageId: randomUUID(),
              role: "assistant",
              source: { disposition: "unavailable", value: null },
              resultCallId: null,
            },
          },
        },
      ],
    };
    expectBothReject(h, captureWithEvent);

    // Settle parent run cleanly.
    applyAll(
      h,
      ownerRow(
        h,
        parentSettledFact(
          h,
          [child1, child2],
          new Map([
            [child1, { completion: c1Completion, seq: c1Batch.pointer.seq }],
          ]),
        ),
      ),
    );
    expect(h.parent.auth).toBe(2);
    expect(h.parent.children).toBe(1);
    expect(h.parent.closed).toBe(1);

    const sources = sourcesFor(h);
    const expected = h.runState.projections(h.epoch);
    expect(materializeRun(h.parent, sources, h.epoch).projection).toEqual(
      expected[0],
    );
    expect(materializeRun(h.child!, sources, h.epoch).projection).toEqual(
      expected[1],
    );
  });

  it("enforces publicationTransition guards and accepts valid multi-step and pre-effect publications", () => {
    const childId = randomUUID();
    const rev1 = "a".repeat(64);
    const rev2 = "b".repeat(64);
    const rev3 = "c".repeat(64);
    const pub1 = randomUUID();
    const pub2 = randomUUID();
    const pub3 = randomUUID();

    // Case 1: valid multi-step publication + rejections at each step
    const h = makeHarness({ childIds: [childId] });
    applyAll(h, admissionRow(h));
    // publication-intent before parent-admitted rejected.
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: pub1,
        expectedRevision: 1,
        expectedIdentity: rev1,
        nextRevision: 2,
        nextIdentity: rev2,
      }),
    );

    applyAll(h, ownerRow(h, parentAdmittedFact(h, [childId])));

    // publication-settled ("published" or "conflict") without open intent rejected.
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "published",
        observed: { revision: 2, identity: rev2 },
      }),
    );
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "conflict",
        observed: null,
      }),
    );
    // publication-intent with wrong expectedRevision/expectedIdentity rejected.
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: pub1,
        expectedRevision: 2,
        expectedIdentity: rev1,
        nextRevision: 3,
        nextIdentity: rev2,
      }),
    );

    // Step 1: intent 1 -> 2
    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: pub1,
        expectedRevision: 1,
        expectedIdentity: rev1,
        nextRevision: 2,
        nextIdentity: rev2,
      }),
    );
    // Duplicate publication-intent while open intent is pending rejected.
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: pub2,
        expectedRevision: 2,
        expectedIdentity: rev2,
        nextRevision: 3,
        nextIdentity: rev3,
      }),
    );
    // publication-settled with wrong publicationId or mismatched observed rejected.
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub2,
        status: "published",
        observed: { revision: 2, identity: rev2 },
      }),
    );
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "published",
        observed: { revision: 2, identity: rev3 },
      }),
    );

    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "published",
        observed: { revision: 2, identity: rev2 },
      }),
    );
    expect(h.parent.publication).toBe("published");

    // Duplicate publication-settled with same publicationId rejected (even uncertain/null).
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "uncertain",
        observed: null,
      }),
    );

    // Step 2: second intent 2 -> 3 -> published
    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: pub2,
        expectedRevision: 2,
        expectedIdentity: rev2,
        nextRevision: 3,
        nextIdentity: rev3,
      }),
    );
    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub2,
        status: "published",
        observed: { revision: 3, identity: rev3 },
      }),
    );

    // Step 3: pre-effect uncertain after published with a fresh publicationId succeeds,
    // and then blocks further intents and settlements.
    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pub3,
        status: "uncertain",
        observed: null,
      }),
    );
    expect(h.parent.publication).toBe("uncertain");
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: randomUUID(),
        expectedRevision: 3,
        expectedIdentity: rev3,
        nextRevision: 4,
        nextIdentity: "d".repeat(64),
      }),
    );
    expectBothReject(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: randomUUID(),
        status: "uncertain",
        observed: null,
      }),
    );

    // Case 2: conflict blocks subsequent publication-intent and publication-settled.
    const hConflict = makeHarness({ childIds: [childId] });
    applyAll(hConflict, admissionRow(hConflict));
    applyAll(
      hConflict,
      ownerRow(hConflict, parentAdmittedFact(hConflict, [childId])),
    );
    applyAll(
      hConflict,
      ownerRow(hConflict, {
        kind: "publication-intent",
        publicationId: pub1,
        expectedRevision: 1,
        expectedIdentity: rev1,
        nextRevision: 2,
        nextIdentity: rev2,
      }),
    );
    applyAll(
      hConflict,
      ownerRow(hConflict, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "conflict",
        observed: null,
      }),
    );
    expectBothReject(
      hConflict,
      ownerRow(hConflict, {
        kind: "publication-intent",
        publicationId: pub2,
        expectedRevision: 2,
        expectedIdentity: rev2,
        nextRevision: 3,
        nextIdentity: rev3,
      }),
    );
    expectBothReject(
      hConflict,
      ownerRow(hConflict, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "conflict",
        observed: null,
      }),
    );

    // Case 3: pre-effect uncertain with no prior intent succeeds once and blocks reuse.
    const hPre = makeHarness({ childIds: [childId] });
    applyAll(hPre, admissionRow(hPre));
    applyAll(hPre, ownerRow(hPre, parentAdmittedFact(hPre, [childId])));
    applyAll(
      hPre,
      ownerRow(hPre, {
        kind: "publication-settled",
        publicationId: pub1,
        status: "uncertain",
        observed: null,
      }),
    );
    expect(hPre.parent.publication).toBe("uncertain");
    expectBothReject(
      hPre,
      ownerRow(hPre, {
        kind: "publication-intent",
        publicationId: pub2,
        expectedRevision: 1,
        expectedIdentity: rev1,
        nextRevision: 2,
        nextIdentity: rev2,
      }),
    );
  });

  it("projects a maximal 16-assignment run identically to RunState within the 6000-byte read-proof checkpoint budget", () => {
    const childIds = Array.from({ length: LIMITS.assignments }, () =>
      randomUUID(),
    );
    const h = makeHarness({ childIds, trackChildId: childIds[15] });
    applyAll(h, admissionRow(h));
    applyAll(h, ownerRow(h, parentAdmittedFact(h, childIds)));

    const settled = new Map<
      string,
      { completion: WorkerCompletion; seq: string }
    >();
    for (const childId of childIds) {
      const authOpId = randomUUID();
      applyAll(h, {
        kind: "auth-preparation",
        intent: {
          operationId: authOpId,
          epoch: h.epoch,
          runId: h.runId,
          childRunId: childId,
          sourceSelectionId: h.sourceSelectionId,
          validityMs: 1000,
        },
      });
      applyAll(h, {
        kind: "auth-settlement",
        result: {
          operationId: authOpId,
          outcome: "resolved",
          admissionClosed: false,
        },
      });
      applyAll(h, {
        kind: "launch",
        operationId: h.operationId,
        link: {
          epoch: h.epoch,
          taskId: h.taskId,
          runId: h.runId,
          childRunId: childId,
        },
      });
      const completion = completionFor(childId);
      const batch = applyAll(h, {
        kind: "settlement",
        link: {
          epoch: h.epoch,
          taskId: h.taskId,
          runId: h.runId,
          childRunId: childId,
        },
        completion,
      });
      settled.set(childId, { completion, seq: batch.pointer.seq });
    }
    applyAll(h, ownerRow(h, parentSettledFact(h, childIds, settled)));
    const pubId = randomUUID();
    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-intent",
        publicationId: pubId,
        expectedRevision: 1,
        expectedIdentity: "a".repeat(64),
        nextRevision: 2,
        nextIdentity: "b".repeat(64),
      }),
    );
    applyAll(
      h,
      ownerRow(h, {
        kind: "publication-settled",
        publicationId: pubId,
        status: "published",
        observed: { revision: 2, identity: "b".repeat(64) },
      }),
    );

    // Verify full list-progress checkpoint envelope fits comfortably inside 6000 bytes.
    const checkpointEnvelope = {
      phase: "read",
      traversal: freshProgress(),
      point: {
        pos: { segment: 1, offset: 0 },
        row: 0,
        event: 0,
        byte: 0,
        snapshot: 0,
      },
      target: {
        phase: "scan",
        proof: freshValidator(),
        row: 0,
        event: 0,
        entity: null,
        run: h.child,
        stop: null,
      },
      seek: null,
      ordinal: 16,
      legacy: 0,
      legacyIdentity: null,
    };
    const encoded = canonicalJson(
      checkpointEnvelope,
      READ_PROOF_PLAINTEXT_BYTES,
    );
    expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(
      READ_PROOF_PLAINTEXT_BYTES,
    );

    const sources = sourcesFor(h);
    const expected = h.runState.projections(h.epoch);
    expect(materializeRun(h.parent, sources, h.epoch).projection).toEqual(
      expected[0],
    );
    expect(materializeRun(h.child!, sources, h.epoch).projection).toEqual(
      expected[16],
    );
  });

  it("keeps decodeRunProgressState backward-compatible for legacy checkpoints and rejects counter divergence", () => {
    const runId = randomUUID();
    const legacy = {
      id: runId,
      childId: null,
      ordinal: 0,
      admission: null,
      settlement: null,
      gate: null,
      completion: null,
      recovered: false,
      check: false,
      prepared: false,
      launched: false,
      children: 0,
      auth: 0,
      closed: 0,
      uncertain: false,
      publication: "pending" as const,
      coverage: { ...COMPLETE, omissions: [] },
      childCoverage: { ...COMPLETE, omissions: [] },
    };
    const decoded = decodeRunProgressState(legacy);
    expect(decoded.command).toBe(false);
    expect(decoded.meta).toBeNull();
    expect(decoded.checkState).toBeNull();
    expect(decoded.pubState).toBeNull();
    expect(decoded.reservationGate).toBe(false);
    expect(decoded.slots).toEqual([]);

    // Counter divergence is rejected.
    expect(() =>
      decodeRunProgressState({ ...legacy, children: 1, auth: 0 }),
    ).toThrowError("corrupt-selected");
    expect(() =>
      decodeRunProgressState({ ...legacy, closed: 1, children: 0, auth: 1 }),
    ).toThrowError("corrupt-selected");
    expect(() =>
      decodeRunProgressState({ ...legacy, launched: true, prepared: false }),
    ).toThrowError("corrupt-selected");
    expect(() =>
      decodeRunProgressState({ ...legacy, check: true }),
    ).toThrowError("corrupt-selected");
    // Slot count mismatch is rejected.
    const validFresh = freshRun(runId, null, 0);
    expect(() =>
      decodeRunProgressState({ ...validFresh, auth: 1 }),
    ).toThrowError("corrupt-selected");
  });
});

function hBefore(ch: string) {
  return { identity: ch.repeat(64), complete: true };
}
