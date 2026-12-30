/** Pure readonly v2 Epic record paths, decoders, and revision-chain verification.
 * Shared by live `epic-store.ts` and stopped-owner readonly `WorkflowReader`
 * with zero circular imports and zero disk mutations. */
import { join } from "node:path";
import {
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  integer,
  literal,
  parseWireJson,
  text,
} from "../contracts/core.ts";
import {
  type AmendmentDiff,
  decodeAmendmentDiff,
  decodeMilestoneId,
  decodeSealedCandidateRecord,
  decodeWaveDetailV2,
  type EpicLedgerV2,
  hashMilestoneKey,
  type SealedCandidatePointer,
  type SealedCandidateRecord,
  verifyGoalContractDigest,
  type WaveDetailV2,
} from "../contracts/epic.ts";
import {
  decodeStoredWorkflowPlan,
  type WorkflowPlan,
  type WorkflowProposal,
} from "../contracts/workflow.ts";
import { hash, type PrivateFiles } from "../private-files.ts";
import { proposalDigest } from "../workflow-acceptance.ts";
import { type ActiveWaveAgreement, RECORD_BYTES } from "./types.ts";

export const REVISION_SCHEMA = "cadence-revision/1" as const;
export const AMENDMENT_DRAFT_SCHEMA = "cadence-amendment-draft/1" as const;

export interface RevisionSnapshotRecord {
  schema: typeof REVISION_SCHEMA;
  runId: string;
  revision: number;
  parentRevision: number;
  parentAgreementDigest: string;
  agreementDigest: string;
  contractDigest: string;
  commandId: string;
  requestDigest: string;
  draftDigest: string;
  summary: string;
  diff: AmendmentDiff;
  plan: WorkflowPlan;
  appliedAt: number;
  invalidatedSeal?: {
    file: string;
    oid: string;
    reason: string;
  };
}

export interface PendingAmendmentRecord {
  schema: typeof AMENDMENT_DRAFT_SCHEMA;
  runId: string;
  draftDigest: string;
  baseRevision: number;
  baseAgreementDigest: string;
  baseContractDigest: string;
  proposedContractDigest: string;
  proposedAgreementDigest: string;
  summary: string;
  diff: AmendmentDiff;
  plan: WorkflowPlan;
  createdAt: number;
  conversationId?: string;
}

/** Staging time is not part of the authorization being reviewed. */
export function computeDraftDigest(
  content: Omit<PendingAmendmentRecord, "schema" | "createdAt" | "draftDigest">,
): string {
  return hash(canonicalJson(content, RECORD_BYTES));
}

export function waveDetailRelativePath(milestoneId: string): string {
  return `waves/${hashMilestoneKey(decodeMilestoneId(milestoneId))}.json`;
}

export function sealRelativePath(
  milestoneId: string,
  attemptNo: number,
  checkpointSeq: number,
): string {
  const mKey = hashMilestoneKey(decodeMilestoneId(milestoneId));
  const attempt = integer(attemptNo, 1, 10_000);
  const seq = integer(checkpointSeq, 1, 1_000_000);
  return `waves/seal-${mKey}-${attempt}-${seq}.json`;
}

export function revisionRelativePath(
  revision: number,
  commandId: string,
): string {
  return `revisions/rev-${integer(revision, 2, 10_000)}-${decodeId(commandId)}.json`;
}

export function pendingDraftRelativePath(draftDigest: string): string {
  return `pending-${decodeHash(draftDigest)}.json`;
}

function has(v: unknown, key: string): boolean {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.hasOwn(v, key)
  );
}

export function decodeRevisionSnapshotRecord(
  v: unknown,
  expectedRunId?: string,
): RevisionSnapshotRecord {
  const o = closed(v, [
    "schema",
    "runId",
    "revision",
    "parentRevision",
    "parentAgreementDigest",
    "agreementDigest",
    "contractDigest",
    "commandId",
    "summary",
    "diff",
    "plan",
    "appliedAt",
    "requestDigest",
    "draftDigest",
    ...(has(v, "invalidatedSeal") ? ["invalidatedSeal"] : []),
  ]);
  const runId = decodeId(o.runId);
  if (expectedRunId && runId !== expectedRunId)
    throw new ContractError("corrupt-selected");
  const revision = integer(o.revision, 2, 10_000);
  const parentRevision = integer(o.parentRevision, 1, 10_000);
  if (parentRevision !== revision - 1)
    throw new ContractError("corrupt-selected");
  const plan = decodeStoredWorkflowPlan(o.plan);
  if (!plan.contract || !verifyGoalContractDigest(plan.contract))
    throw new ContractError("corrupt-selected");
  const contractDigest = decodeHash(o.contractDigest);
  if (plan.contract.contractDigest !== contractDigest)
    throw new ContractError("corrupt-selected");
  const invalidatedSeal =
    o.invalidatedSeal === undefined
      ? undefined
      : (() => {
          const s = closed(o.invalidatedSeal, ["file", "oid", "reason"]);
          return {
            file: text(s.file, 256, true),
            oid: text(s.oid, 64, true),
            reason: text(s.reason, 512, true),
          };
        })();
  return {
    schema: literal(o.schema, REVISION_SCHEMA),
    runId,
    revision,
    parentRevision,
    parentAgreementDigest: decodeHash(o.parentAgreementDigest),
    agreementDigest: decodeHash(o.agreementDigest),
    contractDigest,
    commandId: decodeId(o.commandId),
    requestDigest: decodeHash(o.requestDigest),
    draftDigest: decodeHash(o.draftDigest),
    summary: text(o.summary, 2048, true),
    diff: decodeAmendmentDiff(o.diff),
    plan,
    appliedAt: integer(o.appliedAt, 0),
    ...(invalidatedSeal ? { invalidatedSeal } : {}),
  };
}

export function decodePendingAmendmentRecord(
  v: unknown,
  expectedRunId?: string,
): PendingAmendmentRecord {
  const o = closed(v, [
    "schema",
    "runId",
    "draftDigest",
    "baseRevision",
    "baseAgreementDigest",
    "baseContractDigest",
    "proposedContractDigest",
    "proposedAgreementDigest",
    "summary",
    "diff",
    "plan",
    "createdAt",
    ...(has(v, "conversationId") ? ["conversationId"] : []),
  ]);
  const runId = decodeId(o.runId);
  if (expectedRunId && runId !== expectedRunId)
    throw new ContractError("corrupt-selected");
  const plan = decodeStoredWorkflowPlan(o.plan);
  if (!plan.contract || !verifyGoalContractDigest(plan.contract))
    throw new ContractError("corrupt-selected");
  const proposedContractDigest = decodeHash(o.proposedContractDigest);
  if (plan.contract.contractDigest !== proposedContractDigest)
    throw new ContractError("corrupt-selected");
  const content = {
    runId,
    baseRevision: integer(o.baseRevision, 1, 10_000),
    baseAgreementDigest: decodeHash(o.baseAgreementDigest),
    baseContractDigest: decodeHash(o.baseContractDigest),
    proposedContractDigest,
    proposedAgreementDigest: decodeHash(o.proposedAgreementDigest),
    summary: text(o.summary, 2048, true),
    diff: decodeAmendmentDiff(o.diff),
    plan,
    ...(o.conversationId === undefined
      ? {}
      : { conversationId: text(o.conversationId, 128, true) }),
  };
  const draftDigest = decodeHash(o.draftDigest);
  if (computeDraftDigest(content) !== draftDigest)
    throw new ContractError("corrupt-selected");
  return {
    schema: literal(o.schema, AMENDMENT_DRAFT_SCHEMA),
    ...content,
    draftDigest,
    createdAt: integer(o.createdAt, 0),
  };
}

function runPath(root: string, runId: string, rel: string): string {
  return join(root, "runs", decodeId(runId), rel);
}

/** Pure readonly lookup of `runs/<runId>/waves/<hash(milestoneId)>.json`,
 * verifying the embedded `milestoneId` matches the requested key. */
export function readWaveDetailFromFiles(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
  milestoneId: string,
): WaveDetailV2 | undefined {
  const id = decodeId(runId);
  const mid = decodeMilestoneId(milestoneId);
  const snap = files.read(
    runPath(root, id, waveDetailRelativePath(mid)),
    RECORD_BYTES,
  );
  if (!snap) return undefined;
  let detail: WaveDetailV2;
  try {
    detail = decodeWaveDetailV2(
      parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES),
    );
  } catch {
    throw new ContractError("corrupt-selected");
  }
  if (detail.milestoneId !== mid) throw new ContractError("corrupt-selected");
  return detail;
}

/** Pure readonly lookup of an immutable `waves/seal-*.json` record verified
 * against every identity field in its `SealedCandidatePointer`. */
export function readSealedCandidateFromFiles(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
  pointer: SealedCandidatePointer,
): SealedCandidateRecord {
  const id = decodeId(runId);
  const snap = files.read(runPath(root, id, pointer.file), RECORD_BYTES);
  if (!snap) throw new ContractError("stale");
  let record: SealedCandidateRecord;
  try {
    record = decodeSealedCandidateRecord(
      parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES),
    );
  } catch {
    throw new ContractError("corrupt-selected");
  }
  if (
    record.runId !== id ||
    record.milestoneId !== pointer.milestoneId ||
    record.attemptNo !== pointer.attemptNo ||
    record.checkpointSeq !== pointer.checkpointSeq ||
    record.checkpointRef !== pointer.checkpointRef ||
    record.oid !== pointer.oid ||
    record.base !== pointer.base ||
    record.agreementRevision !== pointer.agreementRevision ||
    record.agreementDigest !== pointer.agreementDigest
  ) {
    throw new ContractError("stale");
  }
  return record;
}

export function readRevisionSnapshotFromFiles(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
  relFile: string,
): RevisionSnapshotRecord {
  const id = decodeId(runId);
  if (
    !relFile.startsWith("revisions/rev-") ||
    relFile.includes("..") ||
    relFile.includes("\\")
  )
    throw new ContractError("corrupt-selected");
  const snap = files.read(runPath(root, id, relFile), RECORD_BYTES);
  if (!snap) throw new ContractError("stale");
  try {
    return decodeRevisionSnapshotRecord(
      parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES),
      id,
    );
  } catch {
    throw new ContractError("corrupt-selected");
  }
}

export function readPendingAmendmentFromFiles(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
  relFile: string,
): PendingAmendmentRecord | undefined {
  const id = decodeId(runId);
  if (
    !relFile.startsWith("pending-") ||
    relFile.includes("..") ||
    relFile.includes("/") ||
    relFile.includes("\\")
  )
    throw new ContractError("corrupt-selected");
  const snap = files.read(runPath(root, id, relFile), RECORD_BYTES);
  if (!snap) return undefined;
  return decodePendingAmendmentRecord(
    parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES),
    id,
  );
}

/** Resolve and cryptographically verify the effective `ActiveWaveAgreement` for
 * `targetRevision` (defaults to `ledger.contractRevision`) by verifying the
 * complete revision chain `1..targetRevision` from the immutable R1 proposal
 * and recomputing both `contractDigest` and `agreementDigest`. */
export function resolveRevisionAgreement(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
  ledger: EpicLedgerV2,
  baseProposal: WorkflowProposal,
  targetRevision = ledger.contractRevision,
): ActiveWaveAgreement {
  const id = decodeId(runId);
  if (ledger.runId !== id) throw new ContractError("corrupt-selected");
  if (
    !Number.isSafeInteger(targetRevision) ||
    targetRevision < 1 ||
    targetRevision > ledger.revisions.length
  ) {
    throw new ContractError("stale");
  }

  // Verify revision 1 anchor against immutable baseProposal.
  const rev1 = ledger.revisions[0];
  if (!rev1 || rev1.revision !== 1 || rev1.parentRevision !== null)
    throw new ContractError("corrupt-selected");
  const baseContract = baseProposal.plan.contract;
  if (!baseContract || !verifyGoalContractDigest(baseContract))
    throw new ContractError("corrupt-selected");
  const computedBaseDigest = proposalDigest(
    baseProposal.plan,
    baseProposal.delivery,
    baseProposal.roleModels,
    baseProposal.continuation,
  );
  if (
    baseProposal.digest !== computedBaseDigest ||
    computedBaseDigest !== rev1.agreementDigest ||
    baseContract.contractDigest !== rev1.contractDigest
  ) {
    throw new ContractError("stale");
  }

  if (targetRevision === 1) {
    return {
      revision: 1,
      agreementDigest: computedBaseDigest,
      contractDigest: baseContract.contractDigest,
      proposal: baseProposal,
      contract: baseContract,
    };
  }

  // Walk and verify every link 2..targetRevision so no broken chain or skipped
  // revision can ever execute.
  let prevDigest = rev1.agreementDigest;
  let activeProposal: WorkflowProposal = baseProposal;
  let activeContract = baseContract;
  for (let revNum = 2; revNum <= targetRevision; revNum++) {
    const ref = ledger.revisions[revNum - 1];
    if (
      !ref ||
      ref.revision !== revNum ||
      ref.parentRevision !== revNum - 1 ||
      ref.parentAgreementDigest !== prevDigest ||
      !ref.file
    ) {
      throw new ContractError("corrupt-selected");
    }
    const snapshot = readRevisionSnapshotFromFiles(files, root, id, ref.file);
    if (
      snapshot.revision !== revNum ||
      snapshot.parentRevision !== revNum - 1 ||
      snapshot.parentAgreementDigest !== prevDigest ||
      snapshot.contractDigest !== ref.contractDigest ||
      snapshot.agreementDigest !== ref.agreementDigest ||
      snapshot.commandId !== ref.commandId ||
      canonicalJson(snapshot.plan.imageModel ?? null) !==
        canonicalJson(baseProposal.plan.imageModel ?? null)
    ) {
      throw new ContractError("corrupt-selected");
    }
    const contract = snapshot.plan.contract;
    if (!contract || !verifyGoalContractDigest(contract))
      throw new ContractError("corrupt-selected");
    if (contract.contractDigest !== ref.contractDigest)
      throw new ContractError("corrupt-selected");
    const effectiveDigest = proposalDigest(
      snapshot.plan,
      baseProposal.delivery,
      baseProposal.roleModels,
      baseProposal.continuation,
    );
    if (effectiveDigest !== ref.agreementDigest)
      throw new ContractError("stale");
    activeProposal = {
      ...baseProposal,
      plan: snapshot.plan,
      digest: effectiveDigest,
    };
    activeContract = contract;
    prevDigest = effectiveDigest;
  }

  return {
    revision: targetRevision,
    agreementDigest: prevDigest,
    contractDigest: activeContract.contractDigest,
    proposal: activeProposal,
    contract: activeContract,
  };
}

/** Load only the active wave and latest completed wave `WaveDetailV2` files for
 * bounded `EpicProjection` rendering (at most 2 small reads regardless of 64 waves). */
export function collectWaveDetailsFromFiles(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
  ledger: EpicLedgerV2,
  liveWaveDetail?: WaveDetailV2,
): Map<string, WaveDetailV2> {
  const map = new Map<string, WaveDetailV2>();
  let latestDoneIdx = -1;
  for (const w of ledger.waves) {
    if (w.status === "done") latestDoneIdx = Math.max(latestDoneIdx, w.index);
  }
  const wantedIndices = new Set<number>();
  if (ledger.currentWave >= 0 && ledger.currentWave < ledger.waves.length) {
    wantedIndices.add(ledger.currentWave);
  }
  if (latestDoneIdx >= 0) wantedIndices.add(latestDoneIdx);

  for (const idx of wantedIndices) {
    const summary = ledger.waves[idx];
    if (!summary) continue;
    if (liveWaveDetail && liveWaveDetail.milestoneId === summary.milestoneId) {
      map.set(summary.milestoneId, liveWaveDetail);
      continue;
    }
    try {
      const detail = readWaveDetailFromFiles(
        files,
        root,
        runId,
        summary.milestoneId,
      );
      if (detail) map.set(summary.milestoneId, detail);
    } catch {
      /* Projection degrades gracefully to summary-only if a detail file is absent/unreadable. */
    }
  }
  return map;
}
