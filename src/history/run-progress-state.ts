import { createHash } from "node:crypto";
import {
  type CaptureCoverage,
  ContractError,
  canonicalJson,
  decodeCoverage,
  type HistoryRecord,
  LIMITS,
  type RunIdentity,
  type StoredCommand,
  type TaskKind,
} from "../service-contract.ts";
import {
  closed,
  decodeHash,
  decodeId,
  integer,
  list,
  nullable,
  oneOf,
  text,
} from "../worker-public.ts";
import { sourceAt } from "./entity-state.ts";
import type { LocatedBatch } from "./navigation.ts";
import {
  projectRunObservation,
  type RunObservation,
  uncertainSettlement,
} from "./run-state.ts";
import {
  decodeSourceEvent,
  type SourceEvent,
  type SourceRows,
} from "./source-row.ts";
import { COMPLETE, captureCoverage, combineCoverage } from "./types.ts";

export interface RunMetaProgress {
  kind: RunIdentity["kind"];
  taskKind: TaskKind;
  epoch: string;
  taskId: string;
  operationId: string;
  sourceSelectionId: string;
}
export interface CheckProgress {
  checkId: string;
  beforeHash: string;
}
export interface PublicationProgress {
  expectedRevision: number;
  expectedIdentity: string | null;
  intent: {
    publicationId: string;
    nextRevision: number;
    nextIdentity: string;
  } | null;
}
type SlotStage = "0" | "1" | "2" | "3" | "4" | "5";
type AssignCode = "-" | "w" | "r" | "p" | "c" | "u";
interface DecodedSlot {
  child: string;
  stage: SlotStage;
  assign: AssignCode;
  auth: string | null;
}

const ASSIGN_CODES: Record<
  "waiting" | "ready" | "preparing" | "closing" | "unstarted",
  AssignCode
> = {
  waiting: "w",
  ready: "r",
  preparing: "p",
  closing: "c",
  unstarted: "u",
};

/** Fixed one-run/one-child projection slots, not a per-history map. */
export interface RunProgressState {
  id: string;
  childId: string | null;
  ordinal: number;
  admission: SourceEvent | null;
  settlement: SourceEvent | null;
  gate: SourceEvent | null;
  assignment: SourceEvent | null;
  admissionClosed: SourceEvent | null;
  unknownGate: boolean;
  completion: SourceEvent | null;
  recovered: boolean;
  check: boolean;
  prepared: boolean;
  launched: boolean;
  children: number;
  auth: number;
  closed: number;
  uncertain: boolean;
  publication: StoredCommand["receipt"]["publication"];
  coverage: CaptureCoverage;
  childCoverage: CaptureCoverage;
  command: boolean;
  meta: RunMetaProgress | null;
  checkState: CheckProgress | null;
  pubState: PublicationProgress | null;
  reservationGate: boolean;
  slots: string[];
}
export function freshRun(
  id: string,
  childId: string | null,
  ordinal: number,
): RunProgressState {
  return {
    id,
    childId,
    ordinal,
    admission: null,
    settlement: null,
    gate: null,
    assignment: null,
    admissionClosed: null,
    unknownGate: false,
    completion: null,
    recovered: false,
    check: false,
    prepared: false,
    launched: false,
    children: 0,
    auth: 0,
    closed: 0,
    uncertain: false,
    publication: "pending",
    coverage: { ...COMPLETE, omissions: [] },
    childCoverage: { ...COMPLETE, omissions: [] },
    command: false,
    meta: null,
    checkState: null,
    pubState: null,
    reservationGate: false,
    slots: [],
  };
}
function bad(): never {
  throw new ContractError("corrupt-selected");
}
function packId(uuid: string): string {
  const checked = decodeId(uuid);
  return Buffer.from(checked.replace(/-/g, ""), "hex").toString("base64url");
}
function unpackId(packed: unknown): string {
  if (typeof packed !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(packed)) bad();
  const buf = Buffer.from(packed, "base64url");
  if (buf.length !== 16 || buf.toString("base64url") !== packed) bad();
  const hex = buf.toString("hex");
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  try {
    return decodeId(uuid);
  } catch {
    return bad();
  }
}
function encodeSlot(slot: DecodedSlot): string {
  return `${slot.child}${slot.stage}${slot.assign}${slot.auth ?? ""}`;
}
function decodeSlot(raw: unknown): DecodedSlot {
  if (typeof raw !== "string" || (raw.length !== 24 && raw.length !== 46))
    bad();
  const child = raw.slice(0, 22);
  unpackId(child);
  const stage = raw[22] as SlotStage;
  if (!["0", "1", "2", "3", "4", "5"].includes(stage)) bad();
  const assign = raw[23] as AssignCode;
  if (!["-", "w", "r", "p", "c", "u"].includes(assign)) bad();
  const auth = raw.length === 46 ? raw.slice(24) : null;
  if (stage === "0" ? auth !== null : auth === null) bad();
  if (auth !== null) unpackId(auth);
  return { child, stage, assign, auth };
}
function hashBefore(before: unknown): string {
  return createHash("sha256").update(canonicalJson(before)).digest("hex");
}
function decodeMeta(value: unknown): RunMetaProgress {
  const o = closed(value, [
    "kind",
    "taskKind",
    "epoch",
    "taskId",
    "operationId",
    "sourceSelectionId",
  ]);
  const packed = (v: unknown) => {
    unpackId(v);
    return v as string;
  };
  return {
    kind: oneOf(o.kind, ["start", "generate-plan", "check"]),
    taskKind: oneOf(o.taskKind, ["code", "research", "diagnosis"]),
    epoch: packed(o.epoch),
    taskId: packed(o.taskId),
    operationId: packed(o.operationId),
    sourceSelectionId: packed(o.sourceSelectionId),
  };
}
function decodeCheckState(value: unknown): CheckProgress {
  const o = closed(value, ["checkId", "beforeHash"]);
  return {
    checkId: decodeId(o.checkId),
    beforeHash: decodeHash(o.beforeHash),
  };
}
function decodePubState(value: unknown): PublicationProgress {
  const o = closed(value, ["expectedRevision", "expectedIdentity", "intent"]);
  return {
    expectedRevision: integer(o.expectedRevision),
    expectedIdentity: nullable(o.expectedIdentity, decodeHash),
    intent: nullable(o.intent, (v) => {
      const i = closed(v, ["publicationId", "nextRevision", "nextIdentity"]);
      return {
        publicationId: decodeId(i.publicationId),
        nextRevision: integer(i.nextRevision, 1),
        nextIdentity: decodeHash(i.nextIdentity),
      };
    }),
  };
}
export function decodeRunProgressState(value: unknown): RunProgressState {
  const additions = [
    "assignment",
    "admissionClosed",
    "unknownGate",
    "command",
    "meta",
    "checkState",
    "pubState",
    "reservationGate",
    "slots",
  ];
  const has = (k: string) =>
    typeof value === "object" && value !== null && Object.hasOwn(value, k);
  const o = closed(
    value,
    Object.keys(freshRun("", null, 0)).filter(
      (k) => !additions.includes(k) || has(k),
    ),
  );
  const flag = (key: string) => {
    if (typeof o[key] !== "boolean") bad();
    return o[key] as boolean;
  };
  const at = (v: unknown) => (v === null ? null : decodeSourceEvent(v));
  const hasSlots = o.slots !== undefined;
  const slots = hasSlots
    ? list(o.slots, LIMITS.assignments, (v) => {
        const raw = text(v, 46, true);
        decodeSlot(raw);
        return raw;
      })
    : [];
  const state: RunProgressState = {
    id: decodeId(o.id),
    childId: o.childId === null ? null : decodeId(o.childId),
    ordinal: integer(o.ordinal, 0, LIMITS.assignments),
    admission: at(o.admission),
    settlement: at(o.settlement),
    gate: at(o.gate),
    assignment: at(o.assignment ?? null),
    admissionClosed: at(o.admissionClosed ?? null),
    unknownGate: o.unknownGate === undefined ? false : flag("unknownGate"),
    completion: at(o.completion),
    recovered: flag("recovered"),
    check: flag("check"),
    prepared: flag("prepared"),
    launched: flag("launched"),
    uncertain: flag("uncertain"),
    children: integer(o.children, 0, LIMITS.assignments),
    auth: integer(o.auth, 0, LIMITS.assignments),
    closed: integer(o.closed, 0, LIMITS.assignments),
    publication: oneOf(o.publication, [
      "pending",
      "published",
      "conflict",
      "uncertain",
    ]),
    coverage: decodeCoverage(o.coverage),
    childCoverage: decodeCoverage(o.childCoverage),
    command: o.command === undefined ? false : flag("command"),
    meta: o.meta === undefined ? null : nullable(o.meta, decodeMeta),
    checkState:
      o.checkState === undefined
        ? null
        : nullable(o.checkState, decodeCheckState),
    pubState:
      o.pubState === undefined ? null : nullable(o.pubState, decodePubState),
    reservationGate:
      o.reservationGate === undefined ? false : flag("reservationGate"),
    slots,
  };
  if (state.closed > state.children || state.children > state.auth) bad();
  if (
    (state.settlement || state.admissionClosed || state.check) &&
    !state.admission
  )
    bad();
  if (state.launched && !state.prepared) bad();
  if (state.completion && !state.launched) bad();
  if (state.gate && state.reservationGate) bad();
  if (has("meta") && (state.admission !== null) !== (state.meta !== null))
    bad();
  if (
    has("pubState") &&
    (state.admission !== null) !== (state.pubState !== null)
  )
    bad();
  if (has("checkState") && state.check !== (state.checkState !== null)) bad();
  if (hasSlots) {
    if (!state.admission && state.slots.length > 0) bad();
    const seenChildren = new Set<string>();
    const seenAuth = new Set<string>();
    let authCount = 0;
    let launchedCount = 0;
    let closedCount = 0;
    let targetSlot: DecodedSlot | null = null;
    const packedTarget = state.childId ? packId(state.childId) : null;
    for (const raw of state.slots) {
      const slot = decodeSlot(raw);
      if (seenChildren.has(slot.child)) bad();
      seenChildren.add(slot.child);
      if (slot.auth !== null) {
        if (seenAuth.has(slot.auth)) bad();
        seenAuth.add(slot.auth);
      }
      if (slot.stage >= "1") authCount++;
      if (slot.stage >= "4") launchedCount++;
      if (slot.stage === "5") closedCount++;
      if (packedTarget && slot.child === packedTarget) targetSlot = slot;
    }
    if (
      authCount !== state.auth ||
      launchedCount !== state.children ||
      closedCount !== state.closed
    )
      bad();
    if (state.admission && packedTarget) {
      if (!targetSlot) bad();
      if (
        targetSlot.stage >= "1" !== state.prepared ||
        targetSlot.stage >= "4" !== state.launched ||
        (targetSlot.stage === "5") !== (state.completion !== null)
      )
        bad();
    }
  }
  return state;
}
function findSlotByChild(
  s: RunProgressState,
  packedChild: string,
): { index: number; slot: DecodedSlot } | null {
  for (let i = 0; i < s.slots.length; i++) {
    const slot = decodeSlot(s.slots[i]);
    if (slot.child === packedChild) return { index: i, slot };
  }
  return null;
}
function findSlotByAuth(
  s: RunProgressState,
  packedAuth: string,
): { index: number; slot: DecodedSlot } | null {
  for (let i = 0; i < s.slots.length; i++) {
    const slot = decodeSlot(s.slots[i]);
    if (slot.auth === packedAuth) return { index: i, slot };
  }
  return null;
}
export function collectRun(
  s: RunProgressState,
  batch: LocatedBatch,
  row: number,
  index: number,
): void {
  const v = batch.rows[row].value;
  const at = () => sourceAt(batch, row, index);
  if (index === 0) {
    if (v.kind === "recovery" && (s.command || s.admission)) s.recovered = true;
    if (
      v.kind === "admission" &&
      v.intent.runId === s.id &&
      v.intent.identity.kind === "action"
    ) {
      if (s.command || s.admission) bad();
      s.command = true;
    }
    if (v.kind === "auth-preparation" && v.intent.runId === s.id) {
      if (!s.admission || !s.meta || s.settlement || s.admissionClosed) bad();
      if (
        packId(v.intent.epoch) !== s.meta.epoch ||
        packId(v.intent.sourceSelectionId) !== s.meta.sourceSelectionId
      )
        bad();
      const packedChild = packId(v.intent.childRunId);
      const packedOp = packId(v.intent.operationId);
      const found = findSlotByChild(s, packedChild);
      if (!found) bad();
      if (found.slot.stage !== "0" || found.slot.auth !== null) bad();
      if (findSlotByAuth(s, packedOp)) bad();
      s.slots[found.index] = encodeSlot({
        ...found.slot,
        stage: "1",
        auth: packedOp,
      });
      s.auth++;
      if (s.auth > s.slots.length || s.auth > LIMITS.assignments) bad();
      if (v.intent.childRunId === s.childId) s.prepared = true;
    }
    if (v.kind === "auth-settlement") {
      const found = findSlotByAuth(s, packId(v.result.operationId));
      if (found) {
        if (found.slot.stage !== "1") bad();
        const nextStage: SlotStage =
          v.result.outcome === "resolved" && !v.result.admissionClosed
            ? "2"
            : "3";
        s.slots[found.index] = encodeSlot({ ...found.slot, stage: nextStage });
      }
    }
    if (v.kind === "launch" && v.link.runId === s.id) {
      if (!s.admission || !s.meta || s.settlement || s.admissionClosed) bad();
      if (
        packId(v.link.epoch) !== s.meta.epoch ||
        packId(v.link.taskId) !== s.meta.taskId ||
        packId(v.operationId) !== s.meta.operationId
      )
        bad();
      const found = findSlotByChild(s, packId(v.link.childRunId));
      if (!found) bad();
      if (found.slot.stage !== "2") bad();
      s.slots[found.index] = encodeSlot({ ...found.slot, stage: "4" });
      s.children++;
      if (s.children > s.auth || s.children > s.slots.length) bad();
      if (v.link.childRunId === s.childId) s.launched = true;
    }
    if (v.kind === "settlement" && v.link.runId === s.id) {
      if (!s.admission || !s.meta || s.settlement) bad();
      if (
        packId(v.link.epoch) !== s.meta.epoch ||
        packId(v.link.taskId) !== s.meta.taskId
      )
        bad();
      const found = findSlotByChild(s, packId(v.link.childRunId));
      if (!found) bad();
      if (found.slot.stage !== "4") bad();
      s.slots[found.index] = encodeSlot({ ...found.slot, stage: "5" });
      s.closed++;
      if (s.closed > s.children) bad();
      s.uncertain ||= uncertainSettlement(v.completion);
      s.coverage = combineCoverage(s.coverage, v.completion.native.capture);
      if (v.link.childRunId === s.childId) s.completion = at();
    }
  }
  if (v.kind === "capture" && v.link.runId === s.id) {
    if (!s.admission || !s.meta) bad();
    if (
      packId(v.link.epoch) !== s.meta.epoch ||
      packId(v.link.taskId) !== s.meta.taskId
    )
      bad();
    const found = findSlotByChild(s, packId(v.link.childRunId));
    if (!found) bad();
    if (found.slot.stage !== "4") bad();
    const e = v.events[index],
      coverage =
        e?.kind === "end"
          ? e.detail.coverage
          : e?.kind === "capture"
            ? captureCoverage(e.value.event)
            : null;
    if (coverage) {
      s.coverage = combineCoverage(s.coverage, coverage);
      if (v.link.childRunId === s.childId)
        s.childCoverage = combineCoverage(s.childCoverage, coverage);
    }
  }
  if (v.kind !== "owner" || v.link.runId !== s.id) return;
  const e = v.events[index];
  if (e?.kind !== "owner" || e.value.kind !== "fact") return;
  const f = e.value.fact;
  if (f.kind === "parent-admitted") {
    if (s.admission || f.runId !== s.id) bad();
    const task = f.identity.context.task;
    if (!task) bad();
    if (
      v.link.taskId !== task.id ||
      v.link.epoch !== f.identity.context.epoch ||
      v.link.operationId !== f.identity.operationId
    )
      bad();
    if (f.identity.assignments.length > LIMITS.assignments) bad();
    const seen = new Set<string>();
    const slots: string[] = [];
    for (const a of f.identity.assignments) {
      const packed = packId(a.childRunId);
      if (seen.has(packed)) bad();
      seen.add(packed);
      slots.push(
        encodeSlot({ child: packed, stage: "0", assign: "-", auth: null }),
      );
    }
    if (s.childId !== null && !seen.has(packId(s.childId))) bad();
    s.admission = at();
    s.meta = {
      kind: f.identity.kind,
      taskKind: task.kind,
      epoch: packId(f.identity.context.epoch),
      taskId: packId(task.id),
      operationId: packId(f.identity.operationId),
      sourceSelectionId: packId(f.identity.context.model.sourceSelectionId),
    };
    s.pubState = {
      expectedRevision: task.revision,
      expectedIdentity: task.identity,
      intent: null,
    };
    s.slots = slots;
    return;
  }
  if (f.kind === "review" || f.kind === "changes" || f.kind === "handoff") {
    if (!s.admission || !s.meta) bad();
    if (packId(v.link.taskId) !== s.meta.taskId) bad();
    if (f.kind === "handoff" && packId(v.link.epoch) !== s.meta.epoch) bad();
    return;
  }
  if (!s.admission && f.kind === "publication-settled") {
    if (
      s.publication !== "pending" ||
      s.pubState?.intent ||
      f.status !== "uncertain" ||
      f.observed !== null
    )
      bad();
    s.publication = "uncertain";
    return;
  }
  if (!s.admission || !s.meta) bad();
  if (
    packId(v.link.taskId) !== s.meta.taskId ||
    packId(v.link.epoch) !== s.meta.epoch ||
    packId(v.link.operationId) !== s.meta.operationId
  )
    bad();
  switch (f.kind) {
    case "parent-settled": {
      if (s.meta.kind === "check" || s.settlement || f.runId !== s.id) bad();
      if (f.settlement.required.length !== s.slots.length) bad();
      for (let i = 0; i < s.slots.length; i++) {
        const slot = decodeSlot(s.slots[i]);
        const required = f.settlement.required[i];
        if (packId(required.childRunId) !== slot.child) bad();
        if (slot.stage === "1" || slot.stage === "4") bad();
        if (slot.stage === "5") {
          if (required.native === null || required.settlementSeq === null)
            bad();
        } else if (
          required.native !== null ||
          required.settlementSeq !== null ||
          required.recording.status === "committed" ||
          required.recording.selected !== null
        ) {
          bad();
        }
      }
      s.settlement = at();
      break;
    }
    case "check-start":
      if (s.meta.kind !== "check" || s.check || s.checkState || s.settlement)
        bad();
      s.check = true;
      s.checkState = {
        checkId: f.checkId,
        beforeHash: hashBefore(f.before),
      };
      break;
    case "check-settled":
      if (s.meta.kind !== "check" || !s.check || !s.checkState || s.settlement)
        bad();
      if (
        f.checkId !== s.checkState.checkId ||
        hashBefore(f.before) !== s.checkState.beforeHash
      )
        bad();
      if (f.ownAdvance) {
        const advance = f.ownAdvance;
        if (
          packId(advance.operationId) !== s.meta.operationId ||
          advance.reservationId !== s.checkState.checkId ||
          f.before.checkoutGeneration !== advance.from ||
          f.after.checkoutGeneration !== advance.to ||
          advance.to !== advance.from + 1
        )
          bad();
      }
      s.settlement = at();
      s.coverage = combineCoverage(s.coverage, f.coverage);
      break;
    case "gate":
      if ((f.lane === "check") !== (s.meta.kind === "check")) bad();
      if (
        f.lane === "writer" &&
        (s.meta.kind !== "start" || s.meta.taskKind !== "code")
      )
        bad();
      if (
        (f.state === "waiting" || f.state === "held") &&
        (s.settlement || s.admissionClosed)
      )
        bad();
      if (f.reservationId) {
        if (s.gate) bad();
        if (s.meta.kind === "check") {
          if (s.checkState?.checkId !== f.reservationId) bad();
        } else if (!findSlotByChild(s, packId(f.reservationId))) {
          bad();
        }
        s.reservationGate = true;
      } else {
        if (s.reservationGate) bad();
        s.gate = at();
      }
      s.unknownGate ||= f.state === "unknown";
      break;
    case "assignment-state": {
      if (s.settlement) bad();
      const found = findSlotByChild(s, packId(f.childRunId));
      if (!found) bad();
      const launched = found.slot.stage >= "4";
      const prev = found.slot.assign;
      if (prev === "u") bad();
      if (f.state === "unstarted" && launched) bad();
      if (
        ["waiting", "ready", "preparing"].includes(f.state) &&
        (launched || s.admissionClosed || prev === "c")
      )
        bad();
      if (prev === "p" && f.state !== "closing" && f.state !== "unstarted")
        bad();
      s.slots[found.index] = encodeSlot({
        ...found.slot,
        assign: ASSIGN_CODES[f.state],
      });
      if (f.childRunId === s.childId) s.assignment = at();
      break;
    }
    case "admission-closed":
      if (s.settlement || s.admissionClosed) bad();
      s.admissionClosed = at();
      break;
    case "publication-intent": {
      if (!s.pubState) bad();
      const intent = s.pubState.intent;
      if (
        !(
          (!intent && s.publication === "pending") ||
          s.publication === "published"
        )
      )
        bad();
      if (
        f.expectedRevision !==
          (intent?.nextRevision ?? s.pubState.expectedRevision) ||
        f.expectedIdentity !==
          (intent?.nextIdentity ?? s.pubState.expectedIdentity)
      )
        bad();
      s.pubState.intent = {
        publicationId: f.publicationId,
        nextRevision: f.nextRevision,
        nextIdentity: f.nextIdentity,
      };
      s.publication = "pending";
      break;
    }
    case "publication-settled": {
      if (!s.pubState) bad();
      const intent = s.pubState.intent;
      if (
        ((!intent && s.publication === "pending") ||
          (intent &&
            s.publication === "published" &&
            f.publicationId !== intent.publicationId)) &&
        f.status === "uncertain" &&
        f.observed === null
      ) {
        s.publication = "uncertain";
        break;
      }
      if (
        !intent ||
        s.publication !== "pending" ||
        f.publicationId !== intent.publicationId
      )
        bad();
      if (
        f.status === "published" &&
        (f.observed?.revision !== intent.nextRevision ||
          f.observed.identity !== intent.nextIdentity)
      )
        bad();
      s.publication = f.status;
      break;
    }
  }
}
export function materializeRun(
  s: RunProgressState,
  sources: SourceRows,
  epoch: string,
): Extract<HistoryRecord, { kind: "run" }> {
  if (!s.admission) bad();
  const a = sources.event(s.admission).event;
  if (
    a.kind !== "owner" ||
    a.value.kind !== "fact" ||
    a.value.fact.kind !== "parent-admitted"
  )
    bad();
  const observation: RunObservation = {
    admission: a.value.fact.identity,
    recovered: s.recovered,
    publication: s.publication,
    gate: null,
    unknownGate: s.unknownGate,
    settlement: null,
    coverage: s.coverage,
    children: s.children,
    auth: s.auth,
    closed: s.closed,
    uncertain: s.uncertain,
    check: s.check,
  };
  if (s.gate) {
    const e = sources.event(s.gate).event;
    if (
      e.kind !== "owner" ||
      e.value.kind !== "fact" ||
      e.value.fact.kind !== "gate"
    )
      bad();
    observation.gate = e.value.fact;
  }
  let assignmentState = null;
  if (s.assignment) {
    const e = sources.event(s.assignment).event;
    if (
      e.kind !== "owner" ||
      e.value.kind !== "fact" ||
      e.value.fact.kind !== "assignment-state"
    )
      bad();
    assignmentState = e.value.fact;
  }
  if (s.admissionClosed) {
    const e = sources.event(s.admissionClosed).event;
    if (
      e.kind !== "owner" ||
      e.value.kind !== "fact" ||
      e.value.fact.kind !== "admission-closed"
    )
      bad();
    observation.admissionClosed = e.value.fact;
  }
  if (s.settlement) {
    const e = sources.event(s.settlement).event;
    if (e.kind !== "owner" || e.value.kind !== "fact") bad();
    const f = e.value.fact;
    if (f.kind === "parent-settled") {
      if (
        observation.admission.kind === "check" ||
        canonicalJson(
          f.settlement.required.map(({ assignmentId, childRunId }) => ({
            assignmentId,
            childRunId,
          })),
        ) !== canonicalJson(observation.admission.assignments)
      )
        bad();
      observation.settlement = f.settlement;
    } else if (f.kind === "check-settled") {
      if (observation.admission.kind !== "check" || !s.check) bad();
      observation.settlement = {
        kind: "check",
        native: f.native,
        capture: f.coverage,
        settlementSeq: s.settlement.seq,
      };
    } else bad();
  }
  const c = s.completion ? sources.read(s.completion).value : null;
  if (c && c.kind !== "settlement") bad();
  const assignment = s.childId
    ? observation.admission.assignments.find((a) => a.childRunId === s.childId)
    : null;
  if (s.childId && !assignment) bad();
  return {
    kind: "run",
    projection: projectRunObservation(
      s.id,
      epoch,
      observation,
      assignment
        ? {
            ...assignment,
            state: assignmentState,
            prepared: s.prepared,
            launched: s.launched,
            completion: c?.kind === "settlement" ? c.completion : null,
            settlementSeq: s.completion?.seq ?? null,
            coverage: s.childCoverage,
          }
        : null,
    ),
  };
}
