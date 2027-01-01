/** Phase 2 v2 Epic control & immutable amendment engine:
 * - Graceful pause requests (`after-wave`, `cancel-pending`)
 * - Wave breakpoints bound by stable `milestoneId`
 * - 4-verb incremental amendment drafting with Owner-computed diff, risk/permission
 *   analysis, R1/R2 seal coexistence, strict byte preflight, and crash-safe staging
 * - Atomic `apply` / `apply-and-resume` / `dismiss` with immutable revision files,
 *   ABA seal prevention, and decoupled post-apply resume semantics. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sanitizeData, sanitizeText } from "../../worker-redaction.ts";
import {
  ContractError,
  canonicalJson,
  decodeId,
  integer,
  parseWireJson,
  utf8Bytes,
} from "../contracts/core.ts";
import {
  type AmendmentDiff,
  type AmendmentMilestoneChange,
  type AmendmentOperation,
  buildGoalContract,
  type CommandReceipt,
  decodeMilestoneId,
  EPIC_AMENDMENT_DIFF_BYTES,
  EPIC_LIMIT_BOUNDS,
  EPIC_MAX_WAVES,
  EPIC_SCHEMA_V2,
  type EpicLedgerV2,
  type EpicLimits,
  type GoalContract,
  type GoalMilestone,
  isEpicLedgerV2,
  type RevisionRef,
  verifyGoalContractDigest,
  type WaveSummaryV2,
} from "../contracts/epic.ts";
import {
  agreementText,
  clipUtf8WithNotice,
  decodeStoredWorkflowPlan,
  deliveryOutcomes,
  IMAGE_PERMISSION_HEADROOM,
  PLAN_SUMMARY_TRUNCATION_NOTICE,
  WORKFLOW_LIMITS,
  type WorkflowCheck,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowRequest,
} from "../contracts/workflow.ts";
import { hash } from "../private-files.ts";
import { proposalDigest } from "../workflow-acceptance.ts";
import { type ProjectConfig, projectConfig } from "../workflow-derived.ts";
import { WorkflowRefusal } from "../workflow-git.ts";
import { declaredAssets } from "./asset-declarations.ts";
import {
  AMENDMENT_DRAFT_SCHEMA,
  computeDraftDigest,
  type PendingAmendmentRecord,
  pendingDraftRelativePath,
  REVISION_SCHEMA,
  type RevisionSnapshotRecord,
  readPendingAmendmentFromFiles,
  revisionRelativePath,
} from "./epic-records.ts";
import {
  findCommandReceipt,
  latestCompletedWaveCommit,
  loadRevisionAgreement,
  mutateEpic,
  readEpicLedger,
  recordCommandReceipt,
  syncEpicStateFile,
} from "./epic-store.ts";
import { findForbiddenCommand } from "./policy-evaluator.ts";
import type { WorkflowStore } from "./store.ts";
import { clipBytes, RECORD_BYTES } from "./types.ts";

const ZERO_OID = "0".repeat(40);

export interface ControlCommandOutcome {
  ledger: EpicLedgerV2;
  receipt: CommandReceipt;
  replay: boolean;
}

export interface DraftAmendmentOutcome {
  ledger: EpicLedgerV2;
  draft: PendingAmendmentRecord;
}

const PROSE_PLAN_FIELDS = new Set([
  "goal",
  "design",
  "decisions",
  "acceptance",
  "assumptions",
  "outcomes",
  "spec",
]);

function executableFields(plan: WorkflowPlan): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(plan)) {
    if (PROSE_PLAN_FIELDS.has(key)) continue;
    if (key === "contract" && value && typeof value === "object") {
      const bound: Record<string, unknown> = {};
      for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) {
        if (
          ck === "goal" ||
          ck === "spec" ||
          ck === "milestones" ||
          ck === "nonGoals"
        )
          continue;
        bound[ck] = cv;
      }
      out[key] = bound;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function assertPlanClean(plan: WorkflowPlan, secrets: readonly string[]): void {
  if (
    sanitizeData(plan, secrets, { heuristics: false }) !== canonicalJson(plan)
  ) {
    throw new ContractError("forbidden");
  }
  const bound = executableFields(plan);
  if (sanitizeData(bound, secrets) !== canonicalJson(bound)) {
    throw new ContractError("forbidden");
  }
}

function assertShellChecksValid(cwd: string, checks: WorkflowCheck[]): void {
  for (const [index, check] of checks.entries()) {
    const forbidden = findForbiddenCommand(check.command);
    if (forbidden) {
      throw new WorkflowRefusal(
        "forbidden",
        `checks[${index}].command ("${check.name}") is forbidden: ${forbidden}`,
      );
    }
    if (process.platform !== "win32") {
      const parsed = spawnSync("/bin/sh", ["-n", "-c", check.command], {
        cwd,
        env: {},
        stdio: "ignore",
      });
      if (parsed.error || parsed.signal || parsed.status === null) {
        throw new WorkflowRefusal(
          "unavailable",
          "Could not check /bin/sh command syntax.",
        );
      }
      if (parsed.status !== 0) {
        throw new WorkflowRefusal(
          "invalid",
          `checks[${index}].command ("${check.name}"): invalid /bin/sh syntax; check quoting and shell operators`,
        );
      }
    }
  }
}

/** The active agreement carries the R1 repository prefix. Never reclassify
 * gates as user-editable by reading a temporarily changed working tree. */
function assertProtectedInputs(
  plan: WorkflowProposal["plan"],
  checks: WorkflowCheck[],
  config: ProjectConfig,
): void {
  const count = plan.repositoryCheckCount;
  if (
    count === undefined ||
    config.checks.length !== count ||
    canonicalJson(config.checks) !==
      canonicalJson(plan.checks.slice(0, count)) ||
    canonicalJson(config.runnerInputs ?? []) !==
      canonicalJson(plan.runnerInputs ?? []) ||
    canonicalJson(config.testFiles ?? config.testFile ?? []) !==
      canonicalJson(plan.testFiles ?? plan.testFile ?? []) ||
    Boolean(config.testFiles) !== Boolean(plan.testFiles)
  ) {
    throw new WorkflowRefusal(
      "stale",
      "Repository gates or runner inputs differ from admission; restore .cadence/config.json before amending.",
    );
  }
  for (const [index, gate] of config.checks.entries()) {
    if (
      !checks[index] ||
      canonicalJson(checks[index]) !== canonicalJson(gate)
    ) {
      throw new WorkflowRefusal(
        "forbidden",
        `checks: repository-protected gate "${gate.name}" from .cadence/config.json cannot be removed, reordered or modified by an amendment.`,
      );
    }
  }
}

function assertExecutableAcceptance(plan: WorkflowPlan): void {
  if (
    deliveryOutcomes(plan).some((row) => row.kind === "preserve") &&
    !plan.baselineChecks.length
  ) {
    throw new WorkflowRefusal(
      "invalid",
      "baselineChecks: preserve requires an explicit check of existing behavior that passes before editing.",
    );
  }
}

function requireV2Ledger(store: WorkflowStore, runId: string): EpicLedgerV2 {
  const ledger = readEpicLedger(store, runId);
  if (!ledger) {
    throw new WorkflowRefusal(
      "unavailable",
      `Run ${runId} has no rolling-wave epic ledger.`,
    );
  }
  if (!isEpicLedgerV2(ledger)) {
    throw new WorkflowRefusal(
      "invalid",
      `Run ${runId} uses legacy schema ${ledger.schema}; pause/breakpoints/amendment require ${EPIC_SCHEMA_V2}.`,
    );
  }
  return ledger;
}

/** An interrupted CAS can leave an immutable file without a ledger pointer.
 * Reuse its original timestamp only if every other byte matches this request. */
function stageRecord(
  store: WorkflowStore,
  path: string,
  record: PendingAmendmentRecord | RevisionSnapshotRecord,
): void {
  const existing = store.files.read(path, RECORD_BYTES);
  if (!existing) {
    store.files.create(path, canonicalJson(record, RECORD_BYTES), RECORD_BYTES);
    return;
  }
  const body = existing.bytes.toString("utf8");
  const saved = parseWireJson(body, RECORD_BYTES) as Record<string, unknown>;
  if (record.schema === AMENDMENT_DRAFT_SCHEMA)
    record.createdAt = integer(saved?.createdAt, 0);
  else record.appliedAt = integer(saved?.appliedAt, 0);
  if (body !== canonicalJson(record, RECORD_BYTES))
    throw new ContractError("conflict");
}

function removeUnreferencedPrivateFile(
  store: WorkflowStore,
  runId: string,
  relPath: string,
): void {
  try {
    const full = store.path(runId, relPath);
    const snap = store.files.read(full, RECORD_BYTES);
    if (snap) store.files.remove(full, snap, RECORD_BYTES);
  } catch {
    /* Best-effort cleanup of unreferenced staged drafts only. */
  }
}

/** Handle `pause` (`after-wave`, `now`, or `cancel-pending`) on a running v2 Epic. */
export function requestEpicPause(
  store: WorkflowStore,
  runId: string,
  commandId: string,
  request: Extract<WorkflowRequest, { action: "pause" }>,
): ControlCommandOutcome {
  const id = decodeId(runId);
  const cmdId = decodeId(commandId);
  const requestDigest = hash(canonicalJson(request));
  const ledger = requireV2Ledger(store, id);

  const prior = findCommandReceipt(ledger, cmdId, requestDigest);
  if (prior) return { ledger, receipt: prior, replay: true };

  if (
    request.controlRevision !== undefined &&
    request.controlRevision !== ledger.controlRevision
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Epic control revision changed (expected ${request.controlRevision}, current ${ledger.controlRevision}); refresh and retry.`,
    );
  }
  if (
    request.executionId !== undefined &&
    ledger.activeExecutionId !== request.executionId
  ) {
    throw new WorkflowRefusal(
      "stale",
      "Execution slice changed; refresh before sending a pause command.",
    );
  }
  const live = store.active.get(id);
  if (ledger.status !== "active" || !live || !ledger.activeExecutionId) {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} is not actively executing (status: ${ledger.status}).`,
    );
  }

  const now = Date.now();
  if (request.mode === "after-wave") {
    if (ledger.pauseRequest?.mode === "now" && ledger.pauseRequest.settling) {
      throw new WorkflowRefusal(
        "conflict",
        "Immediate pause is already settling.",
      );
    }
    let receipt!: CommandReceipt;
    const updated = mutateEpic(
      store,
      id,
      {
        expectedControlRevision: ledger.controlRevision,
        bumpControlRevision: true,
        live,
        saveState: true,
      },
      (draft) => {
        if (draft.status !== "active" || !draft.activeExecutionId) {
          throw new WorkflowRefusal(
            "conflict",
            `Run ${id} is no longer active.`,
          );
        }
        draft.pauseRequest = {
          mode: "after-wave",
          executionId: draft.activeExecutionId,
          requestedAt: now,
          commandId: cmdId,
        };
        receipt = {
          commandId: cmdId,
          requestDigest,
          action: "pause",
          appliedControlRevision: draft.controlRevision + 1,
          appliedContractRevision: draft.contractRevision,
          executionId: draft.activeExecutionId,
          committedAt: now,
        };
        recordCommandReceipt(draft, receipt);
      },
    );
    return { ledger: updated, receipt, replay: false };
  }

  if (request.mode === "now") {
    if (ledger.pauseRequest?.mode === "now" && ledger.pauseRequest.settling) {
      throw new WorkflowRefusal(
        "conflict",
        "Immediate pause is already settling.",
      );
    }
    let receipt!: CommandReceipt;
    const updated = mutateEpic(
      store,
      id,
      {
        expectedControlRevision: ledger.controlRevision,
        bumpControlRevision: true,
        live,
        saveState: true,
      },
      (draft) => {
        if (draft.status !== "active" || !draft.activeExecutionId) {
          throw new WorkflowRefusal(
            "conflict",
            `Run ${id} is no longer active.`,
          );
        }
        draft.pauseRequest = {
          mode: "now",
          executionId: draft.activeExecutionId,
          requestedAt: now,
          commandId: cmdId,
          settling: true,
        };
        receipt = {
          commandId: cmdId,
          requestDigest,
          action: "pause",
          appliedControlRevision: draft.controlRevision + 1,
          appliedContractRevision: draft.contractRevision,
          executionId: draft.activeExecutionId,
          committedAt: now,
        };
        recordCommandReceipt(draft, receipt);
      },
    );
    // Fire ONLY the wave-level pause signal (never terminal live.abort!).
    // Uninterruptible Git landing / post-move checkpoints finish cleanly first.
    if (live.pauseSignal && !live.pauseSignal.signal.aborted) {
      live.pauseSignal.abort({
        source: "user",
        reason: "pause-now",
        target: id,
      });
    }
    return { ledger: updated, receipt, replay: false };
  }

  // `cancel-pending`: clear a pending graceful pause before the wave finishes.
  if (!ledger.pauseRequest) {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} has no pending pause request to cancel.`,
    );
  }
  if (ledger.pauseRequest.mode === "now" && ledger.pauseRequest.settling) {
    throw new WorkflowRefusal(
      "conflict",
      "Immediate pause is already settling and cannot be canceled.",
    );
  }
  let receipt!: CommandReceipt;
  const updated = mutateEpic(
    store,
    id,
    {
      expectedControlRevision: ledger.controlRevision,
      bumpControlRevision: true,
      live,
      saveState: true,
    },
    (draft) => {
      if (!draft.pauseRequest) {
        throw new WorkflowRefusal(
          "conflict",
          `Run ${id} no longer has a pending pause request.`,
        );
      }
      draft.pauseRequest = null;
      receipt = {
        commandId: cmdId,
        requestDigest,
        action: "cancel-pause",
        appliedControlRevision: draft.controlRevision + 1,
        appliedContractRevision: draft.contractRevision,
        ...(draft.activeExecutionId
          ? { executionId: draft.activeExecutionId }
          : {}),
        committedAt: now,
      };
      recordCommandReceipt(draft, receipt);
    },
  );
  return { ledger: updated, receipt, replay: false };
}

/** Update `milestoneId`-bound wave breakpoints without creating a contract revision. */
export function updateEpicBreakpoints(
  store: WorkflowStore,
  runId: string,
  commandId: string,
  request: Extract<WorkflowRequest, { action: "breakpoints" }>,
): ControlCommandOutcome {
  const id = decodeId(runId);
  const cmdId = decodeId(commandId);
  const requestDigest = hash(canonicalJson(request));
  const ledger = requireV2Ledger(store, id);

  const prior = findCommandReceipt(ledger, cmdId, requestDigest);
  if (prior) return { ledger, receipt: prior, replay: true };

  if (
    request.controlRevision !== undefined &&
    request.controlRevision !== ledger.controlRevision
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Epic control revision changed (expected ${request.controlRevision}, current ${ledger.controlRevision}); refresh and retry.`,
    );
  }
  if (
    ledger.status === "completed" ||
    ledger.status === "failed" ||
    ledger.status === "canceled"
  ) {
    throw new WorkflowRefusal(
      "conflict",
      `Cannot update breakpoints on a settled Epic (status: ${ledger.status}).`,
    );
  }

  const waveById = new Map(ledger.waves.map((w) => [w.milestoneId, w]));
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rawId of request.breakpoints) {
    const mid = decodeMilestoneId(rawId);
    const wave = waveById.get(mid);
    if (!wave) {
      throw new WorkflowRefusal(
        "invalid",
        `breakpoints: milestone "${mid}" does not exist in this Epic.`,
      );
    }
    if (wave.status === "done") {
      throw new WorkflowRefusal(
        "invalid",
        `breakpoints: milestone "${mid}" is already completed.`,
      );
    }
    if (!seen.has(mid)) {
      seen.add(mid);
      unique.push(mid);
    }
  }

  const now = Date.now();
  const live = store.active.get(id);
  let receipt!: CommandReceipt;
  const updated = mutateEpic(
    store,
    id,
    {
      expectedControlRevision: ledger.controlRevision,
      bumpControlRevision: true,
      live,
      saveState: true,
    },
    (draft) => {
      draft.breakpoints = unique;
      receipt = {
        commandId: cmdId,
        requestDigest,
        action: "breakpoints",
        appliedControlRevision: draft.controlRevision + 1,
        appliedContractRevision: draft.contractRevision,
        ...(draft.activeExecutionId
          ? { executionId: draft.activeExecutionId }
          : {}),
        committedAt: now,
      };
      recordCommandReceipt(draft, receipt);
    },
  );
  if (!live) {
    syncEpicStateFile(store, id, updated);
  }
  return { ledger: updated, receipt, replay: false };
}

function applyOperationsToMilestones(
  original: readonly GoalMilestone[],
  ledger: EpicLedgerV2,
  operations: readonly AmendmentOperation[],
): {
  nextMilestones: GoalMilestone[];
  milestoneChanges: AmendmentMilestoneChange[];
  donePrefixCount: number;
} {
  let donePrefixCount = 0;
  while (
    donePrefixCount < ledger.waves.length &&
    ledger.waves[donePrefixCount].status === "done"
  ) {
    donePrefixCount++;
  }
  const doneIds = new Set(
    ledger.waves.filter((w) => w.status === "done").map((w) => w.milestoneId),
  );
  const usedIds = new Set(ledger.usedMilestoneIds);
  const list: GoalMilestone[] = original.map((m) => ({
    id: m.id,
    title: m.title,
    acceptance: m.acceptance,
    ...(m.dependsOn?.length ? { dependsOn: [...m.dependsOn] } : {}),
  }));

  for (const [opIdx, op] of operations.entries()) {
    const prefix = `operations[${opIdx}]`;
    if (op.op === "insert") {
      const mid = decodeMilestoneId(op.milestone.id);
      if (list.some((m) => m.id === mid)) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}.milestone.id: milestone "${mid}" already exists.`,
        );
      }
      if (usedIds.has(mid)) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}.milestone.id: milestone "${mid}" was already executed in this Epic and cannot be reused.`,
        );
      }
      if (list.length >= EPIC_MAX_WAVES) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}: inserting "${mid}" exceeds the maximum of ${EPIC_MAX_WAVES} waves.`,
        );
      }
      let insertAt = list.length;
      if (op.before !== undefined) {
        const targetIdx = list.findIndex((m) => m.id === op.before);
        if (targetIdx === -1) {
          throw new WorkflowRefusal(
            "invalid",
            `${prefix}.before: milestone "${op.before}" was not found.`,
          );
        }
        if (targetIdx < donePrefixCount) {
          throw new WorkflowRefusal(
            "invalid",
            `${prefix}.before: cannot insert before completed wave "${op.before}".`,
          );
        }
        insertAt = targetIdx;
      } else if (op.after !== undefined) {
        const targetIdx = list.findIndex((m) => m.id === op.after);
        if (targetIdx === -1) {
          throw new WorkflowRefusal(
            "invalid",
            `${prefix}.after: milestone "${op.after}" was not found.`,
          );
        }
        if (targetIdx < donePrefixCount - 1) {
          throw new WorkflowRefusal(
            "invalid",
            `${prefix}.after: cannot insert between completed waves after "${op.after}".`,
          );
        }
        insertAt = targetIdx + 1;
      }
      const nextM: GoalMilestone = {
        id: mid,
        title: op.milestone.title,
        acceptance: op.milestone.acceptance,
        ...(op.milestone.dependsOn?.length
          ? { dependsOn: [...new Set(op.milestone.dependsOn)] }
          : {}),
      };
      list.splice(insertAt, 0, nextM);
      continue;
    }

    if (op.op === "update") {
      const idx = list.findIndex((m) => m.id === op.id);
      if (idx === -1) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}.id: milestone "${op.id}" was not found.`,
        );
      }
      if (doneIds.has(op.id)) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}.id: completed wave "${op.id}" is immutable and cannot be modified.`,
        );
      }
      const cur = list[idx];
      const updated: GoalMilestone = {
        id: cur.id,
        title: op.changes.title ?? cur.title,
        acceptance: op.changes.acceptance ?? cur.acceptance,
        ...(op.changes.dependsOn !== undefined
          ? op.changes.dependsOn.length
            ? { dependsOn: [...new Set(op.changes.dependsOn)] }
            : {}
          : cur.dependsOn?.length
            ? { dependsOn: [...cur.dependsOn] }
            : {}),
      };
      list[idx] = updated;
      continue;
    }

    if (op.op === "remove") {
      const idx = list.findIndex((m) => m.id === op.id);
      if (idx === -1) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}.id: milestone "${op.id}" was not found.`,
        );
      }
      if (doneIds.has(op.id)) {
        throw new WorkflowRefusal(
          "invalid",
          `${prefix}.id: completed wave "${op.id}" is immutable and cannot be removed; use rollback-wave to revert completed Git commits.`,
        );
      }
      list.splice(idx, 1);
      continue;
    }

    // `move`
    const srcIdx = list.findIndex((m) => m.id === op.id);
    if (srcIdx === -1) {
      throw new WorkflowRefusal(
        "invalid",
        `${prefix}.id: milestone "${op.id}" was not found.`,
      );
    }
    if (doneIds.has(op.id)) {
      throw new WorkflowRefusal(
        "invalid",
        `${prefix}.id: completed wave "${op.id}" is immutable and cannot be moved.`,
      );
    }
    const anchor = op.before ?? op.after;
    if (!anchor || anchor === op.id) {
      throw new WorkflowRefusal(
        "invalid",
        `${prefix}: move target cannot reference "${op.id}" itself.`,
      );
    }
    const [moving] = list.splice(srcIdx, 1);
    const anchorIdx = list.findIndex((m) => m.id === anchor);
    if (anchorIdx === -1) {
      throw new WorkflowRefusal(
        "invalid",
        `${prefix}: anchor milestone "${anchor}" was not found.`,
      );
    }
    const destIdx = op.before !== undefined ? anchorIdx : anchorIdx + 1;
    if (destIdx < donePrefixCount) {
      throw new WorkflowRefusal(
        "invalid",
        `${prefix}: cannot move "${op.id}" into the completed wave prefix.`,
      );
    }
    list.splice(destIdx, 0, moving);
  }

  if (list.length <= donePrefixCount) {
    throw new WorkflowRefusal(
      "invalid",
      "operations: cannot remove all remaining uncompleted waves; use abort to end the Epic cleanly instead.",
    );
  }

  // Validate completed prefix invariance and dependency DAG ordering.
  for (let i = 0; i < donePrefixCount; i++) {
    if (canonicalJson(list[i]) !== canonicalJson(original[i])) {
      throw new WorkflowRefusal(
        "invalid",
        `operations: completed wave prefix at index ${i} cannot be altered.`,
      );
    }
  }
  const indexById = new Map(list.map((m, idx) => [m.id, idx]));
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    for (const dep of m.dependsOn ?? []) {
      const depIdx = indexById.get(dep);
      if (depIdx === undefined) {
        throw new WorkflowRefusal(
          "invalid",
          `milestone "${m.id}": dependsOn references unknown or removed milestone "${dep}".`,
        );
      }
      if (depIdx === i) {
        throw new WorkflowRefusal(
          "invalid",
          `milestone "${m.id}": cannot depend on itself.`,
        );
      }
      if (depIdx > i) {
        throw new WorkflowRefusal(
          "invalid",
          `milestone "${m.id}" (wave ${i}) cannot depend on later milestone "${dep}" (wave ${depIdx}); reorder waves or adjust dependsOn.`,
        );
      }
    }
  }

  // Compute canonical before -> after milestone diff (net effective changes).
  const beforeMap = new Map(original.map((m, idx) => [m.id, { m, idx }]));
  const afterMap = new Map(list.map((m, idx) => [m.id, { m, idx }]));
  const milestoneChanges: AmendmentMilestoneChange[] = [];

  for (const [id, before] of beforeMap) {
    if (!afterMap.has(id)) {
      milestoneChanges.push({
        id,
        op: "remove",
        title: before.m.title,
        beforeIndex: before.idx,
      });
    }
  }
  for (const [id, after] of afterMap) {
    const before = beforeMap.get(id);
    if (!before) {
      milestoneChanges.push({
        id,
        op: "insert",
        title: after.m.title,
        afterIndex: after.idx,
      });
      continue;
    }
    const changedFields: string[] = [];
    if (before.m.title !== after.m.title) changedFields.push("title");
    if (before.m.acceptance !== after.m.acceptance)
      changedFields.push("acceptance");
    if (
      canonicalJson(before.m.dependsOn ?? []) !==
      canonicalJson(after.m.dependsOn ?? [])
    ) {
      changedFields.push("dependsOn");
    }
    if (changedFields.length) {
      milestoneChanges.push({
        id,
        op: "update",
        title: after.m.title,
        changedFields,
        beforeIndex: before.idx,
        afterIndex: after.idx,
      });
    }
    if (before.idx !== after.idx) {
      milestoneChanges.push({
        id,
        op: "move",
        title: after.m.title,
        beforeIndex: before.idx,
        afterIndex: after.idx,
      });
    }
  }

  return { nextMilestones: list, milestoneChanges, donePrefixCount };
}

function computeLimitsDelta(
  before: EpicLimits,
  after: EpicLimits,
): Record<string, { from: number | null; to: number | null }> {
  const delta: Record<string, { from: number | null; to: number | null }> = {};
  const keys: (keyof EpicLimits)[] = [
    "maxWaves",
    "maxParallel",
    "maxTaskRetries",
    "maxWaveRetries",
    "maxScopeViolations",
    "maxVerifierRepairs",
    "maxBudgetUsd",
  ];
  for (const key of keys) {
    const from = before[key] ?? null;
    const to = after[key] ?? null;
    if (from !== to) {
      delta[key] = { from, to };
    }
  }
  return delta;
}

function diffChecks(
  before: readonly WorkflowCheck[],
  after: readonly WorkflowCheck[],
): {
  checksAdded: { name: string; command: string }[];
  checksRemoved: string[];
  checksModified: { name: string; command: string }[];
} {
  const beforeMap = new Map(before.map((c) => [c.name, c]));
  const afterMap = new Map(after.map((c) => [c.name, c]));
  const checksAdded: { name: string; command: string }[] = [];
  const checksRemoved: string[] = [];
  const checksModified: { name: string; command: string }[] = [];
  for (const [name] of beforeMap) {
    if (!afterMap.has(name)) checksRemoved.push(name);
  }
  for (const [name, c] of afterMap) {
    const prev = beforeMap.get(name);
    if (!prev) {
      checksAdded.push({ name: c.name, command: c.command });
    } else if (canonicalJson(prev) !== canonicalJson(c)) {
      checksModified.push({ name: c.name, command: c.command });
    }
  }
  return { checksAdded, checksRemoved, checksModified };
}

/** Validate an incremental amendment request on a paused v2 Epic, compute the
 * full Owner-verified diff & permission impact, preflight every file budget,
 * and stage `pending-<draftDigest>.json` crash-safely before updating `epic.json`. */
export function submitAmendmentDraft(
  store: WorkflowStore,
  runId: string,
  request: Extract<WorkflowRequest, { action: "amend-draft" }>,
): DraftAmendmentOutcome {
  const id = decodeId(runId);
  const ledger = requireV2Ledger(store, id);
  if (
    store.active.has(id) ||
    ledger.status !== "paused" ||
    !ledger.activePause
  ) {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} must be paused before drafting an amendment (current status: ${ledger.status}).`,
    );
  }
  if (
    request.baseRevision !== ledger.contractRevision ||
    request.baseContractDigest !== ledger.contractDigest
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Amendment base mismatch (expected revision ${ledger.contractRevision} / ${ledger.contractDigest.slice(0, 12)}, got ${request.baseRevision} / ${request.baseContractDigest.slice(0, 12)}).`,
    );
  }

  const currentAgreement = loadRevisionAgreement(
    store,
    id,
    ledger,
    ledger.contractRevision,
  );
  const basePlan = currentAgreement.proposal.plan;
  const baseContract = currentAgreement.contract;
  const secrets = store.secrets();

  // 1. Apply incremental milestone operations.
  const { nextMilestones, milestoneChanges } = applyOperationsToMilestones(
    baseContract.milestones,
    ledger,
    request.operations ?? [],
  );

  if (
    ledger.orchestrationMode === "single-wave" &&
    nextMilestones.length !== 1
  ) {
    throw new WorkflowRefusal(
      "invalid",
      "A single-wave delivery cannot expand into multiple waves. Start a new rolling Epic instead.",
    );
  }

  // 2. Apply top-level fields with strict validation & repo-gate protection.
  const nextGoal = request.goal ?? baseContract.goal;
  const nextGlobalSpec = request.globalSpec ?? baseContract.spec;
  const nextNonGoals = request.nonGoals ?? baseContract.nonGoals;
  const nextInstalls = request.installs ?? baseContract.installs;

  let nextChecks = basePlan.checks;
  if (request.checks !== undefined) {
    if (!request.checks.length) {
      throw new WorkflowRefusal(
        "invalid",
        "checks: at least one executable verification check is required.",
      );
    }
    if (
      new Set(request.checks.map((c) => c.name)).size !== request.checks.length
    ) {
      throw new WorkflowRefusal(
        "invalid",
        "checks: duplicate check names are not allowed.",
      );
    }
    assertShellChecksValid(store.cwd, request.checks);
    nextChecks = request.checks;
  }

  // Merge limits & auto-raise maxWaves when newly inserted waves exceed old cap.
  const config = projectConfig(store.cwd);
  assertProtectedInputs(basePlan, nextChecks, config);
  const mergedLimitsInput: Partial<EpicLimits> = {
    ...baseContract.limits,
    ...(request.limits ?? {}),
  };
  if (
    request.limits?.maxWaves !== undefined &&
    request.limits.maxWaves < nextMilestones.length
  ) {
    throw new WorkflowRefusal(
      "invalid",
      `limits.maxWaves (${request.limits.maxWaves}) cannot be smaller than the amended wave count (${nextMilestones.length}).`,
    );
  }
  if (
    request.limits?.maxWaves === undefined &&
    nextMilestones.length > (mergedLimitsInput.maxWaves ?? 0)
  ) {
    mergedLimitsInput.maxWaves = Math.min(
      EPIC_MAX_WAVES,
      nextMilestones.length,
    );
  }
  if (
    config.concurrency?.maxWorkers !== undefined &&
    mergedLimitsInput.maxParallel !== undefined
  ) {
    mergedLimitsInput.maxParallel = Math.min(
      mergedLimitsInput.maxParallel,
      config.concurrency.maxWorkers,
    );
  }
  // Enforce bounds on merged limits.
  for (const [key, bounds] of Object.entries(EPIC_LIMIT_BOUNDS)) {
    const val = mergedLimitsInput[key as keyof typeof EPIC_LIMIT_BOUNDS];
    if (val === undefined) continue;
    if ("minExclusive" in bounds) {
      if (
        typeof val !== "number" ||
        !Number.isFinite(val) ||
        val <= bounds.minExclusive ||
        val > bounds.max
      ) {
        throw new WorkflowRefusal(
          "invalid",
          `limits.${key}: must be a number greater than ${bounds.minExclusive} and at most ${bounds.max}.`,
        );
      }
    } else if (
      !Number.isSafeInteger(val) ||
      val < bounds.min ||
      val > bounds.max
    ) {
      throw new WorkflowRefusal(
        "invalid",
        `limits.${key}: must be an integer between ${bounds.min} and ${bounds.max}.`,
      );
    }
  }

  const nextContract: GoalContract = buildGoalContract({
    goal: nextGoal,
    spec: nextGlobalSpec,
    delivery: baseContract.delivery,
    installs: nextInstalls,
    ...(baseContract.targetBranch
      ? { targetBranch: baseContract.targetBranch }
      : {}),
    limits: mergedLimitsInput,
    milestones: nextMilestones,
    nonGoals: nextNonGoals,
    ...(baseContract.submittedDesign
      ? { submittedDesign: baseContract.submittedDesign }
      : {}),
    strict: false,
    stripMilestones: false,
  });
  declaredAssets(nextContract);

  const nextDecisionsRaw =
    request.nonGoals !== undefined
      ? nextNonGoals.length
        ? nextNonGoals.map((n) => `- ${n}`).join("\n")
        : "None."
      : basePlan.decisions;
  const nextDesignRaw =
    request.globalSpec !== undefined
      ? nextGlobalSpec ||
        basePlan.design ||
        `Amended plan for: ${clipBytes(nextGoal, 256)}`
      : basePlan.design;
  const amendOverhead =
    utf8Bytes(
      agreementText({
        ...basePlan,
        goal: nextGoal,
        design: request.globalSpec !== undefined ? "" : nextDesignRaw,
        decisions: request.nonGoals !== undefined ? "" : nextDecisionsRaw,
      }),
    ) + (basePlan.imageModel ? 0 : IMAGE_PERMISSION_HEADROOM);
  const amendAvail = Math.max(0, WORKFLOW_LIMITS.context - amendOverhead);
  const amendDecisionsCap =
    request.nonGoals !== undefined
      ? Math.min(
          16384,
          request.globalSpec !== undefined
            ? Math.min(utf8Bytes(nextDecisionsRaw), 4096, amendAvail)
            : amendAvail,
        )
      : 0;
  const amendDesignCap =
    request.globalSpec !== undefined
      ? Math.min(32768, Math.max(0, amendAvail - amendDecisionsCap))
      : 0;

  const candidate = {
    ...basePlan,
    goal: nextGoal,
    checks: nextChecks,
    policy: { installs: nextInstalls },
    limits: nextContract.limits,
    contract: nextContract,
    ...(request.globalSpec !== undefined
      ? {
          design:
            clipUtf8WithNotice(
              nextDesignRaw,
              amendDesignCap,
              PLAN_SUMMARY_TRUNCATION_NOTICE,
            ) || `Amended plan for: ${clipBytes(nextGoal, 256)}`,
        }
      : {}),
    ...(request.nonGoals !== undefined
      ? {
          decisions: clipUtf8WithNotice(
            nextDecisionsRaw,
            amendDecisionsCap,
            PLAN_SUMMARY_TRUNCATION_NOTICE,
          ),
        }
      : {}),
  };
  delete candidate.spec;
  const nextPlan = decodeStoredWorkflowPlan(candidate);

  assertExecutableAcceptance(nextPlan);
  assertPlanClean(nextPlan, secrets);

  const nextProposal: WorkflowProposal = {
    ...currentAgreement.proposal,
    plan: nextPlan,
  };
  const proposedAgreementDigest = proposalDigest(
    nextProposal.plan,
    nextProposal.delivery,
    nextProposal.roleModels,
    nextProposal.continuation,
  );
  const proposedContractDigest = nextContract.contractDigest;

  // 3. Compute exact Owner-verified diff, seal invalidation & permission risks.
  const changedTopFields: string[] = [];
  if (nextGoal !== baseContract.goal) changedTopFields.push("goal");
  if (nextGlobalSpec !== baseContract.spec) changedTopFields.push("globalSpec");
  if (canonicalJson(nextNonGoals) !== canonicalJson(baseContract.nonGoals)) {
    changedTopFields.push("nonGoals");
  }
  const checkDiff = diffChecks(basePlan.checks, nextChecks);
  if (
    checkDiff.checksAdded.length ||
    checkDiff.checksRemoved.length ||
    checkDiff.checksModified.length
  ) {
    changedTopFields.push("checks");
  }
  const installsChanged =
    nextInstalls !== baseContract.installs
      ? { from: baseContract.installs, to: nextInstalls }
      : undefined;
  if (installsChanged) changedTopFields.push("installs");
  const limitsDelta = computeLimitsDelta(
    baseContract.limits,
    nextContract.limits,
  );
  if (Object.keys(limitsDelta).length) changedTopFields.push("limits");

  if (!milestoneChanges.length && !changedTopFields.length) {
    throw new WorkflowRefusal(
      "invalid",
      "Amendment makes no effective changes to the current execution agreement.",
    );
  }

  // Seal coexistence analysis: modifying ONLY future waves (after currentWave)
  // without changing global fields/checks/installs/limits keeps R1 seal valid.
  const sealInvalidationReasons: string[] = [];
  if (ledger.sealedCandidate) {
    const curMid = ledger.sealedCandidate.milestoneId;
    const curIdx = ledger.currentWave;
    for (const field of changedTopFields) {
      sealInvalidationReasons.push(`Global field "${field}" changed.`);
    }
    const nextCurIdx = nextMilestones.findIndex((m) => m.id === curMid);
    if (nextCurIdx === -1) {
      sealInvalidationReasons.push(
        `Current sealed wave "${curMid}" was removed.`,
      );
    } else if (nextCurIdx !== curIdx) {
      sealInvalidationReasons.push(
        `Current sealed wave "${curMid}" moved from wave ${curIdx} to wave ${nextCurIdx}.`,
      );
    } else {
      const beforeCur = baseContract.milestones.find((m) => m.id === curMid);
      const afterCur = nextMilestones[nextCurIdx];
      if (beforeCur && canonicalJson(beforeCur) !== canonicalJson(afterCur)) {
        sealInvalidationReasons.push(
          `Current sealed wave "${curMid}" specification changed.`,
        );
      }
    }
  }
  const invalidatesCurrentSeal = sealInvalidationReasons.length > 0;

  const riskReasons: string[] = [];
  for (const added of checkDiff.checksAdded) {
    riskReasons.push(
      `Adds executable check "${added.name}": ${clipBytes(added.command, 160)}`,
    );
  }
  for (const mod of checkDiff.checksModified) {
    riskReasons.push(
      `Modifies executable check "${mod.name}": ${clipBytes(mod.command, 160)}`,
    );
  }
  for (const removed of checkDiff.checksRemoved) {
    riskReasons.push(`Removes verification check "${removed}"`);
  }
  if (installsChanged?.to === true) {
    riskReasons.push(
      "Authorizes package installation commands (policy.installs: true)",
    );
  }
  for (const [key, delta] of Object.entries(limitsDelta)) {
    const expanded =
      delta.to !== null && (delta.from === null || delta.to > delta.from);
    if (expanded) {
      riskReasons.push(
        `Raises limit ${key}: ${delta.from ?? "unset"} -> ${delta.to}`,
      );
    }
  }
  const riskLevel: "standard" | "elevated" = riskReasons.length
    ? "elevated"
    : "standard";

  const diff: AmendmentDiff = {
    milestoneChanges,
    changedTopFields,
    checksAdded: checkDiff.checksAdded,
    checksRemoved: checkDiff.checksRemoved,
    checksModified: checkDiff.checksModified,
    ...(installsChanged ? { installsChanged } : {}),
    limitsDelta,
    invalidatesCurrentSeal,
    sealInvalidationReasons,
    riskLevel,
    riskReasons,
  };

  // 4. Strict canonical byte preflight on EVERY file that will be written (T26).
  if (utf8Bytes(canonicalJson(nextPlan)) > WORKFLOW_LIMITS.bytes) {
    throw new ContractError("oversize");
  }
  if (utf8Bytes(canonicalJson(diff)) > EPIC_AMENDMENT_DIFF_BYTES) {
    throw new ContractError("oversize");
  }

  const now = Date.now();
  const content = {
    runId: id,
    baseRevision: ledger.contractRevision,
    baseAgreementDigest: ledger.agreementDigest,
    baseContractDigest: ledger.contractDigest,
    proposedContractDigest,
    proposedAgreementDigest,
    summary: request.summary,
    diff,
    plan: nextPlan,
    ...(request.conversationId
      ? { conversationId: request.conversationId }
      : {}),
  };
  const draftDigest = computeDraftDigest(content);
  const draftRecord: PendingAmendmentRecord = {
    schema: AMENDMENT_DRAFT_SCHEMA,
    ...content,
    draftDigest,
    createdAt: now,
  };

  // Preflight the future immutable revision snapshot BEFORE staging the draft!
  const sampleRevision: RevisionSnapshotRecord = {
    schema: REVISION_SCHEMA,
    runId: id,
    revision: ledger.contractRevision + 1,
    parentRevision: ledger.contractRevision,
    parentAgreementDigest: ledger.agreementDigest,
    agreementDigest: proposedAgreementDigest,
    contractDigest: proposedContractDigest,
    commandId: randomUUID(),
    requestDigest: draftDigest,
    draftDigest,
    summary: request.summary,
    diff,
    plan: nextPlan,
    appliedAt: now,
    ...(invalidatesCurrentSeal && ledger.sealedCandidate
      ? {
          invalidatedSeal: {
            file: ledger.sealedCandidate.file,
            oid: ledger.sealedCandidate.oid,
            reason: clipBytes(sealInvalidationReasons.join(" "), 512),
          },
        }
      : {}),
  };
  canonicalJson(sampleRevision, RECORD_BYTES);

  // 5. Crash-safe draft staging (T03): write new pending-<digest>.json FIRST,
  // CAS epic.json pointer SECOND, then best-effort remove any older unreferenced draft.
  const draftRel = pendingDraftRelativePath(draftDigest);
  const draftPath = store.path(id, draftRel);
  stageRecord(store, draftPath, draftRecord);

  const previousDraftFile = ledger.pendingDraft?.file;
  const updatedLedger = mutateEpic(
    store,
    id,
    {
      expectedControlRevision: ledger.controlRevision,
      bumpControlRevision: true,
      contract: baseContract,
    },
    (draft) => {
      if (draft.status !== "paused" || !draft.activePause) {
        throw new WorkflowRefusal("conflict", `Run ${id} is no longer paused.`);
      }
      if (
        draft.contractRevision !== request.baseRevision ||
        draft.contractDigest !== request.baseContractDigest
      ) {
        throw new WorkflowRefusal(
          "stale",
          "Epic contract changed while staging amendment draft.",
        );
      }
      draft.pendingDraft = {
        draftDigest,
        file: draftRel,
        baseRevision: draft.contractRevision,
        baseAgreementDigest: draft.agreementDigest,
        summary: request.summary,
        riskLevel: diff.riskLevel,
        createdAt: draftRecord.createdAt,
      };
    },
  );
  syncEpicStateFile(store, id, updatedLedger);

  if (previousDraftFile && previousDraftFile !== draftRel) {
    removeUnreferencedPrivateFile(store, id, previousDraftFile);
  }
  return { ledger: updatedLedger, draft: draftRecord };
}

export interface AmendmentDecisionOutcome {
  ledger: EpicLedgerV2;
  receipt: CommandReceipt;
  replay: boolean;
  /** True when revision was newly committed and caller should follow up with resume. */
  shouldResume: boolean;
}

/** Commit (`apply` / `apply-and-resume`) or `dismiss` a staged pending amendment draft.
 * Revision commit is atomic & durable BEFORE any resume attempt (T04, T07, T08, T28). */
export function commitAmendmentDecision(
  store: WorkflowStore,
  runId: string,
  commandId: string,
  request: Extract<WorkflowRequest, { action: "amend-decision" }>,
): AmendmentDecisionOutcome {
  const id = decodeId(runId);
  const cmdId = decodeId(commandId);
  const requestDigest = hash(canonicalJson(request));
  const ledger = requireV2Ledger(store, id);

  const prior = findCommandReceipt(ledger, cmdId, requestDigest);
  if (prior) {
    return { ledger, receipt: prior, replay: true, shouldResume: false };
  }

  if (
    request.controlRevision !== undefined &&
    request.controlRevision !== ledger.controlRevision
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Epic control revision changed (expected ${request.controlRevision}, current ${ledger.controlRevision}); refresh and retry.`,
    );
  }
  if (store.active.has(id) || ledger.status !== "paused") {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} must be paused to resolve an amendment draft (status: ${ledger.status}).`,
    );
  }
  const pointer = ledger.pendingDraft;
  if (!pointer) {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} has no pending amendment draft.`,
    );
  }
  if (pointer.draftDigest !== request.draftDigest) {
    throw new WorkflowRefusal(
      "stale",
      "Pending amendment draft was replaced; review the latest draft before confirming.",
    );
  }

  const now = Date.now();
  if (request.decision === "dismiss") {
    let receipt!: CommandReceipt;
    const updated = mutateEpic(
      store,
      id,
      {
        expectedControlRevision: ledger.controlRevision,
        bumpControlRevision: true,
      },
      (draft) => {
        if (draft.pendingDraft?.draftDigest !== request.draftDigest) {
          throw new WorkflowRefusal(
            "stale",
            "Pending amendment draft changed before dismiss.",
          );
        }
        draft.pendingDraft = null;
        receipt = {
          commandId: cmdId,
          requestDigest,
          action: "amend-dismiss",
          appliedControlRevision: draft.controlRevision + 1,
          appliedContractRevision: draft.contractRevision,
          committedAt: now,
        };
        recordCommandReceipt(draft, receipt);
      },
    );
    syncEpicStateFile(store, id, updated);
    removeUnreferencedPrivateFile(store, id, pointer.file);
    return { ledger: updated, receipt, replay: false, shouldResume: false };
  }

  // `apply` or `apply-and-resume`: load & verify full pending draft + base agreement.
  const draft = readPendingAmendmentFromFiles(
    store.files,
    store.root,
    id,
    pointer.file,
  );
  if (!draft) {
    throw new ContractError("corrupt-selected");
  }
  if (
    draft.baseRevision !== ledger.contractRevision ||
    draft.baseAgreementDigest !== ledger.agreementDigest ||
    draft.baseContractDigest !== ledger.contractDigest
  ) {
    throw new WorkflowRefusal(
      "stale",
      "Pending amendment draft no longer matches the current contract revision.",
    );
  }
  if (draft.draftDigest !== pointer.draftDigest) {
    throw new ContractError("corrupt-selected");
  }
  if (
    !draft.plan.contract ||
    !verifyGoalContractDigest(draft.plan.contract) ||
    draft.plan.contract.contractDigest !== draft.proposedContractDigest
  ) {
    throw new ContractError("corrupt-selected");
  }
  const baseAgreement = loadRevisionAgreement(
    store,
    id,
    ledger,
    ledger.contractRevision,
  );
  const recomputedAgreement = proposalDigest(
    draft.plan,
    baseAgreement.proposal.delivery,
    baseAgreement.proposal.roleModels,
    baseAgreement.proposal.continuation,
  );
  if (
    recomputedAgreement !== draft.proposedAgreementDigest ||
    canonicalJson(draft.plan.imageModel ?? null) !==
      canonicalJson(baseAgreement.proposal.plan.imageModel ?? null)
  ) {
    throw new ContractError("corrupt-selected");
  }

  assertProtectedInputs(
    baseAgreement.proposal.plan,
    draft.plan.checks,
    projectConfig(store.cwd),
  );

  // Write immutable `revisions/rev-<N>-<commandId>.json` BEFORE CAS on `epic.json` (T04, T28).
  const nextRevision = ledger.contractRevision + 1;
  const revRel = revisionRelativePath(nextRevision, cmdId);
  const revPath = store.path(id, revRel);
  const invalidatedSeal =
    draft.diff.invalidatesCurrentSeal && ledger.sealedCandidate
      ? {
          file: ledger.sealedCandidate.file,
          oid: ledger.sealedCandidate.oid,
          reason: clipBytes(
            draft.diff.sealInvalidationReasons.join(" ") ||
              "Amended agreement invalidated prior seal.",
            512,
          ),
        }
      : undefined;
  const revRecord: RevisionSnapshotRecord = {
    schema: REVISION_SCHEMA,
    runId: id,
    revision: nextRevision,
    parentRevision: ledger.contractRevision,
    parentAgreementDigest: ledger.agreementDigest,
    agreementDigest: draft.proposedAgreementDigest,
    contractDigest: draft.proposedContractDigest,
    commandId: cmdId,
    requestDigest,
    draftDigest: draft.draftDigest,
    summary: draft.summary,
    diff: draft.diff,
    plan: draft.plan,
    appliedAt: now,
    ...(invalidatedSeal ? { invalidatedSeal } : {}),
  };
  stageRecord(store, revPath, revRecord);

  // Single authoritative CAS commit on `epic.json`.
  const nextContract = draft.plan.contract;
  const wantResume = request.decision === "apply-and-resume";
  let receipt!: CommandReceipt;
  const committed = mutateEpic(
    store,
    id,
    {
      expectedControlRevision: ledger.controlRevision,
      bumpControlRevision: true,
      contract: nextContract,
    },
    (d) => {
      if (
        d.status !== "paused" ||
        d.pendingDraft?.draftDigest !== request.draftDigest ||
        d.contractRevision !== draft.baseRevision
      ) {
        throw new WorkflowRefusal(
          "stale",
          "Epic state changed before amendment could be applied.",
        );
      }

      const prevWaveById = new Map(d.waves.map((w) => [w.milestoneId, w]));
      const fallbackBase =
        latestCompletedWaveCommit(d) ?? d.waves[0]?.baseCommit ?? ZERO_OID;
      const keepSealedCurrent =
        Boolean(d.sealedCandidate) && !draft.diff.invalidatesCurrentSeal;
      const nextWaves: WaveSummaryV2[] = nextContract.milestones.map(
        (m, idx) => {
          const prev = prevWaveById.get(m.id);
          if (prev && prev.status === "done") {
            return { ...prev, index: idx };
          }
          if (
            prev &&
            keepSealedCurrent &&
            d.sealedCandidate?.milestoneId === m.id &&
            idx === d.currentWave
          ) {
            // R1/R2 coexistence: keep R1 binding on the currently sealed wave!
            return { ...prev, index: idx, title: m.title };
          }
          return {
            index: idx,
            milestoneId: m.id,
            title: m.title,
            status:
              prev &&
              idx === d.currentWave &&
              prev.status === "paused" &&
              keepSealedCurrent
                ? "paused"
                : "pending",
            attemptNo: prev?.attemptNo ?? 0,
            contractRevision: nextRevision,
            agreementDigest: draft.proposedAgreementDigest,
            baseCommit: prev?.baseCommit ?? fallbackBase,
            checkpointCommit: null,
            checkpointRef: null,
            retries: prev?.retries ?? 0,
            taskCount: prev && keepSealedCurrent ? prev.taskCount : 0,
            completedTaskCount:
              prev && keepSealedCurrent ? prev.completedTaskCount : 0,
            ...(prev?.startedAt !== undefined
              ? { startedAt: prev.startedAt }
              : {}),
          };
        },
      );

      // Find first uncompleted wave as authoritative `currentWave`.
      const nextCurrent = nextWaves.findIndex((w) => w.status !== "done");
      d.currentWave = nextCurrent === -1 ? nextWaves.length : nextCurrent;
      d.waves = nextWaves;
      d.contractRevision = nextRevision;
      d.contractDigest = draft.proposedContractDigest;
      d.agreementDigest = draft.proposedAgreementDigest;
      d.limits = nextContract.limits;
      const revRef: RevisionRef = {
        revision: nextRevision,
        parentRevision: draft.baseRevision,
        parentAgreementDigest: draft.baseAgreementDigest,
        file: revRel,
        commandId: cmdId,
        agreementDigest: draft.proposedAgreementDigest,
        contractDigest: draft.proposedContractDigest,
        summary: draft.summary,
        amendedAt: revRecord.appliedAt,
      };
      d.revisions = [...d.revisions, revRef];
      d.pendingDraft = null;
      // Permanent seal invalidation (T08): once invalidated, ABA restoration
      // in a future revision can NEVER revive the old seal.
      if (draft.diff.invalidatesCurrentSeal) {
        d.sealedCandidate = null;
      }
      // Keep breakpoints strictly valid against remaining uncompleted milestones.
      const remainingIds = new Set(
        nextWaves.filter((w) => w.status !== "done").map((w) => w.milestoneId),
      );
      d.breakpoints = d.breakpoints.filter((mid) => remainingIds.has(mid));
      // Keep activePause anchored to the current uncompleted wave.
      if (d.activePause && d.waves[d.currentWave]) {
        const curWave = d.waves[d.currentWave];
        d.activePause = {
          ...d.activePause,
          waveIndex: d.currentWave,
          waveMilestoneId: curWave.milestoneId,
          completedWaves: d.waves
            .filter((w) => w.status === "done")
            .map((w) => w.index),
        };
      }

      receipt = {
        commandId: cmdId,
        requestDigest,
        action: "amend-apply",
        appliedControlRevision: d.controlRevision + 1,
        appliedContractRevision: nextRevision,
        ...(wantResume ? { resumeStatus: "not-started" as const } : {}),
        committedAt: revRecord.appliedAt,
      };
      recordCommandReceipt(d, receipt);
    },
  );

  // Sync state.json goal/projection immediately after revision commit.
  const statePath = store.path(id, "state.json");
  const stateSnap = store.files.read(statePath, RECORD_BYTES);
  if (stateSnap) {
    syncEpicStateFile(store, id, committed, {
      goal: clipBytes(sanitizeText(draft.plan.goal, store.secrets()), 8192),
      notice: store.notice(
        `Applied contract revision R${nextRevision}: ${draft.summary}.${draft.diff.invalidatesCurrentSeal ? " Prior wave candidate was invalidated and will replan cleanly." : ""}`,
      ),
    });
  }
  removeUnreferencedPrivateFile(store, id, pointer.file);
  return {
    ledger: committed,
    receipt,
    replay: false,
    shouldResume: wantResume,
  };
}

/** Update the `resumeStatus` / `executionId` / `resumeError` on the already
 * committed `amend-apply` receipt after attempting post-apply resume (T07). */
export function recordPostAmendResumeOutcome(
  store: WorkflowStore,
  runId: string,
  commandId: string,
  outcome:
    | { status: "admitted"; executionId: string }
    | { status: "not-started" | "unknown"; error: string },
): { ledger: EpicLedgerV2; receipt?: CommandReceipt } {
  const id = decodeId(runId);
  const cmdId = decodeId(commandId);
  const live = store.active.get(id);
  let updatedReceipt: CommandReceipt | undefined;
  const updated = mutateEpic(
    store,
    id,
    { live, bumpControlRevision: false },
    (draft) => {
      const target = draft.recentCommands.find((c) => c.commandId === cmdId);
      if (!target) return;
      if (outcome.status === "admitted") {
        target.resumeStatus = "admitted";
        target.executionId = outcome.executionId;
        delete target.resumeError;
      } else {
        target.resumeStatus = outcome.status;
        target.resumeError = clipBytes(
          sanitizeText(outcome.error, store.secrets()),
          512,
        );
      }
      updatedReceipt = { ...target };
    },
  );
  if (outcome.status !== "admitted") {
    syncEpicStateFile(store, id, updated, {
      notice: store.notice(
        `Applied contract revision R${updated.contractRevision}, but resume did not start: ${updatedReceipt?.resumeError ?? outcome.error}. You can resume directly once ready without re-confirming the amendment.`,
      ),
    });
  }
  return { ledger: updated, receipt: updatedReceipt };
}
