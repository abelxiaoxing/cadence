/** Durable rolling-wave Epic/Wave ledger persistence (`runs/<runId>/epic.json`),
 * v2 single-authority CAS control-plane mutations (`mutateEpic`), per-wave
 * detail & immutable seal storage, private local Git wave checkpoints
 * (`refs/cadence/epics/<epicId>/wave-<n>`), state.json projection sync, and
 * lease-protected per-wave rollback. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { gitArguments, gitEnvironment } from "../../git-environment.ts";
import { sanitizeData } from "../../worker-redaction.ts";
import {
  ContractError,
  canonicalJson,
  decodeId,
  parseWireJson,
} from "../contracts/core.ts";
import {
  type CommandReceipt,
  createPauseState,
  decodeCommandReceipt,
  decodeEpicEntityId,
  decodeEpicLedger,
  decodeEpicLedgerV2,
  decodeEpicProjection,
  decodeMilestoneId,
  decodeSealedCandidateRecord,
  decodeWaveDetailV2,
  EPIC_RECENT_COMMANDS_MAX,
  EPIC_SCHEMA,
  EPIC_SCHEMA_V2,
  type EpicLedger,
  type EpicLedgerV1,
  type EpicLedgerV2,
  type EpicProjection,
  epicCheckpointRef,
  type GoalContract,
  type GoalMilestone,
  isEpicLedgerV2,
  type OrchestrationMode,
  projectEpicLedger,
  SEAL_SCHEMA,
  type SealedCandidatePointer,
  type SealedCandidateRecord,
  WAVE_AGENT_KINDS,
  type WaveAgentRecord,
  type WaveDetailV2,
  type WaveRecord,
  type WaveSummaryV2,
} from "../contracts/epic.ts";
import {
  decodeWorkflowRun,
  type WorkflowRun,
  type WorkflowStep,
} from "../contracts/workflow.ts";
import { RepositoryCoordination } from "../repository-coordination.ts";
import {
  deliveryTarget,
  gitHead,
  gitRead,
  gitRun,
  gitText,
  WorkflowRefusal,
} from "../workflow-git.ts";
import { observeTarget, uncommitted } from "../workflow-landing.ts";
import {
  collectWaveDetailsFromFiles,
  readSealedCandidateFromFiles,
  readWaveDetailFromFiles,
  resolveRevisionAgreement,
  sealRelativePath,
  waveDetailRelativePath,
} from "./epic-records.ts";
import {
  createCircuitBreaker,
  isLocalTargetBranch,
} from "./policy-evaluator.ts";
import { readAcceptedWorkflow } from "./reader.ts";
import type { WorkflowStore } from "./store.ts";
import {
  type ActiveWaveAgreement,
  type Live,
  OBJECT,
  RECORD_BYTES,
  WorkflowFailure,
} from "./types.ts";

export {
  collectWaveDetailsFromFiles,
  pendingDraftRelativePath,
  readPendingAmendmentFromFiles,
  readRevisionSnapshotFromFiles,
  readSealedCandidateFromFiles,
  readWaveDetailFromFiles,
  resolveRevisionAgreement,
  revisionRelativePath,
  sealRelativePath,
  waveDetailRelativePath,
} from "./epic-records.ts";

export function epicLedgerPath(store: WorkflowStore, runId: string): string {
  return store.path(decodeId(runId), "epic.json");
}

export function waveDetailPath(
  store: WorkflowStore,
  runId: string,
  milestoneId: string,
): string {
  return store.path(decodeId(runId), waveDetailRelativePath(milestoneId));
}

/** Return the `checkpointCommit` of the highest-index wave with
 * `status === "done" || status === "merged"`, or `null` if none has landed. */
export function latestCompletedWaveCommit(ledger?: EpicLedger): string | null {
  if (!ledger) return null;
  let bestIndex = -1;
  let bestCommit: string | null = null;
  for (const wave of ledger.waves) {
    if (
      (wave.status === "done" || wave.status === "merged") &&
      wave.checkpointCommit &&
      wave.index > bestIndex
    ) {
      bestIndex = wave.index;
      bestCommit = wave.checkpointCommit;
    }
  }
  return bestCommit;
}

/** Sanitize an EpicProjection before writing to public `state.json` or views. */
export function sanitizeEpicProjection(
  ledger: EpicLedger,
  secrets: readonly string[],
  options?: {
    waveDetails?: ReadonlyMap<string, WaveDetailV2>;
    contract?: GoalContract;
  },
): EpicProjection {
  return decodeEpicProjection(
    JSON.parse(sanitizeData(projectEpicLedger(ledger, options), secrets)),
  );
}

/** Build a sanitized bounded EpicProjection for a live or persisted ledger,
 * automatically resolving the active + latest done `WaveDetailV2` and active
 * contract for v2 ledgers. */
export function projectStoreEpic(
  store: WorkflowStore,
  ledger: EpicLedger,
  options: { live?: Live; contract?: GoalContract } = {},
): EpicProjection {
  const secrets = store.secrets();
  if (!isEpicLedgerV2(ledger)) {
    return sanitizeEpicProjection(ledger, secrets);
  }
  let waveDetails: Map<string, WaveDetailV2>;
  if (options.live) {
    waveDetails = new Map<string, WaveDetailV2>();
    const curWave = ledger.waves[ledger.currentWave];
    if (
      curWave &&
      options.live.waveDetail?.milestoneId === curWave.milestoneId
    ) {
      waveDetails.set(curWave.milestoneId, options.live.waveDetail);
    }
    let latestDoneIdx = -1;
    for (const w of ledger.waves) {
      if (w.status === "done") latestDoneIdx = Math.max(latestDoneIdx, w.index);
    }
    if (latestDoneIdx >= 0) {
      const doneWave = ledger.waves[latestDoneIdx];
      if (
        options.live.latestDoneWaveDetail?.milestoneId === doneWave.milestoneId
      ) {
        waveDetails.set(
          doneWave.milestoneId,
          options.live.latestDoneWaveDetail,
        );
      } else {
        try {
          const loaded = readWaveDetailFromFiles(
            store.files,
            store.root,
            ledger.runId,
            doneWave.milestoneId,
          );
          if (loaded) {
            options.live.latestDoneWaveDetail = loaded;
            waveDetails.set(doneWave.milestoneId, loaded);
          }
        } catch {
          /* Ignore unreadable detail during projection. */
        }
      }
    }
  } else {
    waveDetails = collectWaveDetailsFromFiles(
      store.files,
      store.root,
      ledger.runId,
      ledger,
    );
  }
  let contract =
    options.contract ??
    (options.live?.activeAgreement?.revision === ledger.contractRevision
      ? options.live.activeAgreement.contract
      : undefined);
  if (!contract) {
    try {
      contract = loadRevisionAgreement(store, ledger.runId, ledger).contract;
    } catch {
      contract = options.live?.activeAgreement?.contract;
    }
  }
  const effectiveLedger =
    options.live?.pendingCostUsd && options.live.pendingCostUsd > 0
      ? {
          ...ledger,
          spentBudgetUsd: Number(
            (ledger.spentBudgetUsd + options.live.pendingCostUsd).toFixed(6),
          ),
        }
      : ledger;
  return sanitizeEpicProjection(effectiveLedger, secrets, {
    waveDetails,
    contract,
  });
}

const WAVE_AGENT_KIND_SET = new Set<string>(WAVE_AGENT_KINDS);
const MAX_WAVE_AGENTS = 32;

function stepAgentLabel(stepId: string): string {
  return stepId.replace(
    /(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})+$/iu,
    "",
  );
}

function upsertWaveAgents(
  tasks: WaveDetailV2["tasks"],
  existingAgents: WaveAgentRecord[] | undefined,
  matchingSteps: readonly WorkflowStep[],
): { changed: boolean; agents: WaveAgentRecord[] } {
  let changed = false;
  let agents = existingAgents ? [...existingAgents] : [];
  for (const step of matchingSteps) {
    if (!step.childRunId || !WAVE_AGENT_KIND_SET.has(step.kind)) continue;
    const label = stepAgentLabel(step.id).slice(0, 160) || step.kind;
    const matchedTask = tasks.find((task) => task.id === label);
    if (matchedTask) {
      if (
        matchedTask.stepId !== step.id ||
        matchedTask.childRunId !== step.childRunId
      ) {
        matchedTask.stepId = step.id;
        matchedTask.childRunId = step.childRunId;
        changed = true;
      }
    }
    const nextEntry: WaveAgentRecord = {
      stepId: step.id,
      childRunId: step.childRunId,
      label,
      kind: step.kind as WaveAgentRecord["kind"],
      status: step.status,
      ...(matchedTask ? { taskId: matchedTask.id } : {}),
    };
    const existingIndex = agents.findIndex((entry) => entry.stepId === step.id);
    if (existingIndex >= 0) {
      const prev = agents[existingIndex];
      if (
        prev.status !== nextEntry.status ||
        prev.label !== nextEntry.label ||
        prev.taskId !== nextEntry.taskId ||
        prev.childRunId !== nextEntry.childRunId
      ) {
        agents[existingIndex] = nextEntry;
        changed = true;
      }
    } else {
      agents = [...agents, nextEntry];
      while (agents.length > MAX_WAVE_AGENTS) {
        const dropIdx = agents.findIndex(
          (entry) =>
            entry.status !== "running" &&
            entry.status !== "completed" &&
            entry.stepId !== step.id,
        );
        const fallbackIdx = agents.findIndex(
          (entry) => entry.status !== "running" && entry.stepId !== step.id,
        );
        const removeAt = dropIdx >= 0 ? dropIdx : Math.max(0, fallbackIdx);
        agents.splice(removeAt, 1);
      }
      changed = true;
    }
  }
  return { changed, agents };
}

/** Synchronize durable per-wave subagent pointers (`wave.agents` and
 * `wave.tasks[].stepId/childRunId`) for legacy `cadence-epic/1` ledgers. */
export function syncEpicWaveAgents(
  ledger: EpicLedgerV1,
  steps: readonly WorkflowStep[],
): boolean {
  let changed = false;
  for (const step of steps) {
    if (
      !step.childRunId ||
      step.waveIndex === undefined ||
      !WAVE_AGENT_KIND_SET.has(step.kind)
    )
      continue;
    const wave = ledger.waves[step.waveIndex];
    if (!wave) continue;
    const res = upsertWaveAgents(wave.tasks, wave.agents, [step]);
    if (res.changed) {
      wave.agents = res.agents;
      changed = true;
    }
  }
  return changed;
}

/** Synchronize durable per-wave subagent pointers into a v2 `WaveDetailV2`
 * file (`waves/<hash(milestoneId)>.json`) without ever touching `epic.json`. */
export function syncWaveDetailAgents(
  detail: WaveDetailV2,
  waveIndex: number,
  steps: readonly WorkflowStep[],
): boolean {
  const matching = steps.filter(
    (step) =>
      Boolean(step.childRunId) &&
      WAVE_AGENT_KIND_SET.has(step.kind) &&
      (step.milestoneId !== undefined
        ? step.milestoneId === detail.milestoneId
        : step.waveIndex === waveIndex),
  );
  if (!matching.length) return false;
  const res = upsertWaveAgents(detail.tasks, detail.agents, matching);
  if (res.changed) {
    detail.agents = res.agents;
    detail.updatedAt = Date.now();
  }
  return res.changed;
}

/** Deterministically order milestones respecting `dependsOn`, preserving input
 * declaration order among ready milestones. */
export function orderMilestones(
  milestones: readonly GoalMilestone[],
): GoalMilestone[] {
  const byId = new Map(milestones.map((m) => [m.id, m]));
  const remaining = new Map<string, Set<string>>();
  for (const m of milestones) {
    remaining.set(m.id, new Set(m.dependsOn ?? []));
  }
  const ordered: GoalMilestone[] = [];
  const emitted = new Set<string>();
  while (ordered.length < milestones.length) {
    let progressed = false;
    for (const m of milestones) {
      if (emitted.has(m.id)) continue;
      const deps = remaining.get(m.id)!;
      if ([...deps].every((dep) => emitted.has(dep))) {
        ordered.push(byId.get(m.id)!);
        emitted.add(m.id);
        progressed = true;
        break;
      }
    }
    if (!progressed) throw new ContractError("invalid");
  }
  return ordered;
}

/** Build a legacy `cadence-epic/1` EpicLedger (retained for v1 regression tests). */
export function createInitialEpicLedger(params: {
  runId: string;
  contract: GoalContract;
  targetBranch: string;
  baseCommit: string;
  epicId?: string;
  now?: number;
}): EpicLedgerV1 {
  const runId = decodeId(params.runId);
  const epicId = decodeEpicEntityId(params.epicId ?? `epic-${runId}`);
  const ordered = orderMilestones(params.contract.milestones);
  const waves: WaveRecord[] = ordered.map((milestone, index) => ({
    index,
    milestoneIds: [milestone.id],
    status: "pending",
    baseCommit: params.baseCommit,
    checkpointCommit: null,
    checkpointRef: null,
    retries: 0,
    tasks: [],
  }));
  const decoded = decodeEpicLedger({
    schema: EPIC_SCHEMA,
    epicId,
    runId,
    contract: params.contract,
    contractDigest: params.contract.contractDigest,
    targetBranch: params.targetBranch,
    status: "active",
    currentWave: 0,
    waves,
    activeBreaker: null,
    updatedAt: params.now ?? Date.now(),
  });
  if (isEpicLedgerV2(decoded)) throw new ContractError("invalid");
  return decoded;
}

/** Build a new `cadence-epic/2` lightweight authoritative EpicLedger. */
export function createInitialEpicLedgerV2(params: {
  runId: string;
  contract: GoalContract;
  agreementDigest: string;
  targetBranch: string;
  baseCommit: string;
  orchestrationMode: OrchestrationMode;
  activeExecutionId: string;
  epicId?: string;
  now?: number;
}): EpicLedgerV2 {
  const runId = decodeId(params.runId);
  const epicId = decodeEpicEntityId(params.epicId ?? `epic-${runId}`);
  const now = params.now ?? Date.now();
  const ordered = orderMilestones(params.contract.milestones);
  const waves: WaveSummaryV2[] = ordered.map((milestone, index) => ({
    index,
    milestoneId: milestone.id,
    title: milestone.title,
    status: "pending",
    attemptNo: 0,
    contractRevision: 1,
    agreementDigest: params.agreementDigest,
    baseCommit: params.baseCommit,
    checkpointCommit: null,
    checkpointRef: null,
    retries: 0,
    taskCount: 0,
    completedTaskCount: 0,
  }));
  return decodeEpicLedgerV2({
    schema: EPIC_SCHEMA_V2,
    epicId,
    runId,
    orchestrationMode: params.orchestrationMode,
    delivery: params.contract.delivery,
    targetBranch: params.targetBranch,
    status: "active",
    controlRevision: 0,
    contractRevision: 1,
    agreementDigest: params.agreementDigest,
    contractDigest: params.contract.contractDigest,
    limits: { ...params.contract.limits },
    activeExecutionId: decodeId(params.activeExecutionId),
    currentWave: 0,
    revisions: [
      {
        revision: 1,
        parentRevision: null,
        parentAgreementDigest: null,
        file: null,
        commandId: runId,
        agreementDigest: params.agreementDigest,
        contractDigest: params.contract.contractDigest,
        summary: "Initial admitted agreement",
        amendedAt: now,
      },
    ],
    waves,
    usedMilestoneIds: [],
    breakpoints: [],
    pauseRequest: null,
    activePause: null,
    pendingDraft: null,
    sealedCandidate: null,
    spentBudgetUsd: 0,
    recentCommands: [],
    updatedAt: now,
  });
}

/** Read and strictly decode `<workflows-v1>/runs/<runId>/epic.json` (v1 or v2). */
export function readEpicLedger(
  store: WorkflowStore,
  runId: string,
): EpicLedger | undefined {
  const id = decodeId(runId);
  const snap = store.files.read(epicLedgerPath(store, id), RECORD_BYTES);
  if (!snap) return undefined;
  let ledger: EpicLedger;
  try {
    ledger = decodeEpicLedger(
      parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES),
    );
  } catch {
    throw new ContractError("corrupt-selected");
  }
  if (ledger.runId !== id) throw new ContractError("corrupt-selected");
  return ledger;
}

export function readWaveDetail(
  store: WorkflowStore,
  runId: string,
  milestoneId: string,
): WaveDetailV2 | undefined {
  return readWaveDetailFromFiles(store.files, store.root, runId, milestoneId);
}

export function ensureWaveDetail(
  store: WorkflowStore,
  runId: string,
  milestoneId: string,
  cached?: WaveDetailV2,
): WaveDetailV2 {
  const mid = decodeMilestoneId(milestoneId);
  if (cached && cached.milestoneId === mid) return cached;
  const existing = readWaveDetail(store, runId, mid);
  if (existing) return existing;
  return decodeWaveDetailV2({
    milestoneId: mid,
    latestAttemptNo: 0,
    tasks: [],
    agents: [],
    attemptHistory: [],
    updatedAt: Date.now(),
  });
}

/** Persist a wave's detailed task/agent/verdict/attempt record to
 * `runs/<runId>/waves/<hash(milestoneId)>.json` (never writes `epic.json`). */
export function saveWaveDetail(
  store: WorkflowStore,
  runId: string,
  detail: WaveDetailV2,
  live?: Live,
): WaveDetailV2 {
  const id = decodeId(runId);
  const validated = decodeWaveDetailV2({
    ...detail,
    updatedAt: Date.now(),
  });
  store.persist(waveDetailPath(store, id, validated.milestoneId), validated);
  if (live) {
    const activeMid =
      live.epic && isEpicLedgerV2(live.epic)
        ? live.epic.waves[live.epic.currentWave]?.milestoneId
        : undefined;
    if (!activeMid || activeMid === validated.milestoneId) {
      live.waveDetail = validated;
    }
  }
  return validated;
}

/** Write an immutable v2 seal record (`waves/seal-<hash>-<attemptNo>-<seq>.json`)
 * after checking the full `RECORD_BYTES` budget, returning its pointer for `epic.json`. */
export function writeSealedCandidate(
  store: WorkflowStore,
  runId: string,
  record: Omit<SealedCandidateRecord, "schema" | "runId" | "createdAt"> & {
    createdAt?: number;
  },
): {
  file: string;
  record: SealedCandidateRecord;
  pointer: SealedCandidatePointer;
} {
  const id = decodeId(runId);
  const validated = decodeSealedCandidateRecord({
    ...record,
    schema: SEAL_SCHEMA,
    runId: id,
    createdAt: record.createdAt ?? Date.now(),
  });
  const relFile = sealRelativePath(
    validated.milestoneId,
    validated.attemptNo,
    validated.checkpointSeq,
  );
  const fullPath = store.path(id, relFile);
  const body = canonicalJson(validated, RECORD_BYTES);
  const existing = store.files.read(fullPath, RECORD_BYTES);
  if (existing) {
    if (existing.bytes.toString("utf8") !== body) {
      throw new WorkflowRefusal(
        "conflict",
        `Immutable seal ${relFile} already exists with different content.`,
      );
    }
  } else {
    store.write(fullPath, validated);
  }
  const pointer: SealedCandidatePointer = {
    file: relFile,
    milestoneId: validated.milestoneId,
    attemptNo: validated.attemptNo,
    checkpointSeq: validated.checkpointSeq,
    checkpointRef: validated.checkpointRef,
    oid: validated.oid,
    base: validated.base,
    agreementRevision: validated.agreementRevision,
    agreementDigest: validated.agreementDigest,
  };
  return { file: relFile, record: validated, pointer };
}

export function readSealedCandidate(
  store: WorkflowStore,
  runId: string,
  pointer: SealedCandidatePointer,
): SealedCandidateRecord {
  return readSealedCandidateFromFiles(store.files, store.root, runId, pointer);
}

/** Load and cryptographically verify revision `targetRevision` (defaulting to
 * `ledger.contractRevision`) for a `cadence-epic/2` run. */
export function loadRevisionAgreement(
  store: WorkflowStore,
  runId: string,
  ledger: EpicLedgerV2,
  targetRevision = ledger.contractRevision,
): ActiveWaveAgreement {
  const id = decodeId(runId);
  const accepted = readAcceptedWorkflow(store.files, store.root, id);
  const proposalId = accepted?.proposalId ?? id;
  const baseProposal = store.readProposal(proposalId);
  return resolveRevisionAgreement(
    store.files,
    store.root,
    id,
    ledger,
    baseProposal,
    targetRevision,
  );
}

/** Find a previously committed control command receipt inside the 32-entry
 * sliding window. Throws `conflict` if the same `commandId` carried a different
 * `requestDigest`. */
export function findCommandReceipt(
  ledger: EpicLedgerV2,
  commandId: string,
  requestDigest: string,
): CommandReceipt | undefined {
  const id = decodeId(commandId);
  const found = ledger.recentCommands.find((c) => c.commandId === id);
  if (!found) return undefined;
  if (found.requestDigest !== requestDigest) {
    throw new WorkflowRefusal(
      "conflict",
      `Command ${id} was already committed with different parameters.`,
    );
  }
  return found;
}

/** Append a small control command receipt into `ledger.recentCommands` (capped
 * at `EPIC_RECENT_COMMANDS_MAX = 32`). */
export function recordCommandReceipt(
  ledger: EpicLedgerV2,
  receipt: CommandReceipt,
): void {
  const validated = decodeCommandReceipt(receipt);
  const filtered = ledger.recentCommands.filter(
    (entry) => entry.commandId !== validated.commandId,
  );
  filtered.push(validated);
  if (filtered.length > EPIC_RECENT_COMMANDS_MAX) {
    filtered.splice(0, filtered.length - EPIC_RECENT_COMMANDS_MAX);
  }
  ledger.recentCommands = filtered;
}

export interface MutateEpicOptions {
  /** Business optimistic concurrency guard against stale client tabs. */
  expectedControlRevision?: number;
  /** Execution-slice guard (prevents stale slices from mutating a new slice). */
  expectedExecutionId?: string | null;
  /** Increment `controlRevision` on commit (true for user/control-plane changes;
   * false for pure worker telemetry/cost updates). */
  bumpControlRevision?: boolean;
  /** Live run handle to refresh in-memory `live.epic` and `live.run.epic`. */
  live?: Live;
  /** Optional active contract for fast projection without re-reading disk. */
  contract?: GoalContract;
  /** When true and `live?.file` exists, also persist `state.json`. Defaults to false. */
  saveState?: boolean;
}

/** Single synchronous CAS mutation entry point for `cadence-epic/2` `epic.json`.
 * Always reads the original `FileSnapshot`, checks optimistic concurrency,
 * validates via `decodeEpicLedgerV2`, and commits with `files.replace(path, originalSnap)`
 * so no concurrent writer or stale async closure can ever clobber control state. */
export function mutateEpic(
  store: WorkflowStore,
  runId: string,
  options: MutateEpicOptions,
  mutator: (draft: EpicLedgerV2) => void,
): EpicLedgerV2 {
  const id = decodeId(runId);
  const path = epicLedgerPath(store, id);
  const originalSnap = store.files.read(path, RECORD_BYTES);
  if (!originalSnap)
    throw new WorkflowRefusal(
      "unavailable",
      `No rolling-wave epic ledger exists for run ${id}.`,
    );
  let current: EpicLedger;
  try {
    current = decodeEpicLedger(
      parseWireJson(originalSnap.bytes.toString("utf8"), RECORD_BYTES),
    );
  } catch {
    throw new ContractError("corrupt-selected");
  }
  if (!isEpicLedgerV2(current) || current.runId !== id) {
    throw new ContractError("invalid");
  }
  if (
    options.expectedControlRevision !== undefined &&
    current.controlRevision !== options.expectedControlRevision
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Epic control revision changed (expected ${options.expectedControlRevision}, current ${current.controlRevision}); refresh and retry.`,
    );
  }
  if (
    options.expectedExecutionId !== undefined &&
    current.activeExecutionId !== options.expectedExecutionId
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Epic execution slice changed (expected ${options.expectedExecutionId ?? "none"}, current ${current.activeExecutionId ?? "none"}).`,
    );
  }

  const draft: EpicLedgerV2 = structuredClone(current);
  mutator(draft);
  if (options.bumpControlRevision) {
    draft.controlRevision = current.controlRevision + 1;
  }
  draft.updatedAt = Date.now();
  const validated = decodeEpicLedgerV2(draft);
  store.write(path, validated, originalSnap);

  if (options.live) {
    options.live.epic = validated;
    options.live.run.epic = projectStoreEpic(store, validated, {
      live: options.live,
      contract: options.contract,
    });
    if (options.saveState && options.live.file) {
      store.save(options.live);
    }
  }
  return validated;
}

/** Atomically write `epic.json` (used for v1 ledgers and initial creation of
 * v2 `epic.json`; steady-state v2 updates MUST go through `mutateEpic`). */
export function saveEpicLedger(
  store: WorkflowStore,
  ledger: EpicLedgerV2,
  live?: Live,
  options?: { saveState?: boolean; contract?: GoalContract },
): EpicLedgerV2;
export function saveEpicLedger(
  store: WorkflowStore,
  ledger: EpicLedgerV1,
  live?: Live,
  options?: { saveState?: boolean; contract?: GoalContract },
): EpicLedgerV1;
export function saveEpicLedger(
  store: WorkflowStore,
  ledger: EpicLedger,
  live?: Live,
  options?: { saveState?: boolean; contract?: GoalContract },
): EpicLedger;
export function saveEpicLedger(
  store: WorkflowStore,
  ledger: EpicLedger,
  live?: Live,
  options: { saveState?: boolean; contract?: GoalContract } = {},
): EpicLedger {
  const validated = decodeEpicLedger({
    ...ledger,
    updatedAt: Date.now(),
  });
  store.persist(epicLedgerPath(store, validated.runId), validated);
  if (live) {
    live.epic = validated;
    live.run.epic = projectStoreEpic(store, validated, {
      live,
      contract: options.contract,
    });
    if (options.saveState !== false && live.file) {
      store.save(live);
    }
  }
  return validated;
}

/** Sync an updated EpicLedger (and optional run overrides) into a settled or
 * paused run's durable `state.json`. */
export function syncEpicStateFile(
  store: WorkflowStore,
  runId: string,
  ledger: EpicLedger,
  patch?: Partial<
    Pick<WorkflowRun, "goal" | "status" | "phase" | "notice" | "mergedCommit">
  >,
  contract?: GoalContract,
): WorkflowRun {
  const statePath = store.path(runId, "state.json");
  const snap = store.files.read(statePath, RECORD_BYTES);
  if (!snap) throw new ContractError("unavailable");
  const run = decodeWorkflowRun(
    parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES),
  );
  if (run.id !== runId) throw new ContractError("corrupt-selected");
  const updated: WorkflowRun = {
    ...run,
    ...(patch ?? {}),
    epic: projectStoreEpic(store, ledger, { contract }),
  };
  store.write(statePath, updated, snap);
  return updated;
}

/** Normalize a local branch name or ref to its full `refs/heads/<name>` form. */
export function localBranchRef(branch: string): string {
  if (!isLocalTargetBranch(branch))
    throw new WorkflowRefusal(
      "invalid",
      `Target branch ${JSON.stringify(branch)} is not a valid local Git branch.`,
    );
  return branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
}

/** The same identity must survive every rewrite of the landing journal,
 * including the last write after a grouped or WIP landing. */
export function waveLandingWitness(
  live: Live,
  ownCommit: string,
  groupTip: string,
) {
  const ledger = live.epic;
  if (!ledger || !isEpicLedgerV2(ledger)) return {};
  const wave = ledger.waves[ledger.currentWave];
  if (!wave) throw new ContractError("stale");
  return {
    runId: live.run.id,
    epicId: ledger.epicId,
    executionId: ledger.activeExecutionId,
    waveIndex: wave.index,
    milestoneId: wave.milestoneId,
    attemptNo: wave.attemptNo,
    ownCommit,
    groupTip,
  };
}

/** Pin a merged wave checkpoint under `refs/cadence/epics/<epicId>/wave-<n>`
 * and read it back to prove exact OID persistence. Caller holds the repo lease. */
export async function pinWaveCheckpoint(
  cwd: string,
  epicId: string,
  waveIndex: number,
  commitOid: string,
  git?: (args: string[]) => Promise<unknown>,
): Promise<string> {
  if (!OBJECT.test(commitOid))
    throw new WorkflowRefusal(
      "invalid",
      `Invalid checkpoint OID: ${commitOid}`,
    );
  const verifiedCommit = await gitRun(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${commitOid}^{commit}`,
  ]);
  if (verifiedCommit.code !== 0 || verifiedCommit.stdout.trim() !== commitOid)
    throw new WorkflowRefusal(
      "stale",
      `Checkpoint commit ${commitOid} does not exist in repository.`,
    );
  const ref = epicCheckpointRef(epicId, waveIndex);
  if ((await verifyWaveCheckpoint(cwd, ref, commitOid)).valid) return ref;
  const create = [
    "update-ref",
    "--no-deref",
    ref,
    commitOid,
    "0".repeat(commitOid.length),
  ];
  if (git) await git(create);
  else await gitText(cwd, create);
  if (!(await verifyWaveCheckpoint(cwd, ref, commitOid)).valid)
    throw new ContractError("stale");
  return ref;
}

/** Only a direct commit ref is a checkpoint, never a peeled tag or a symref. */
export function checkpointQuery(ref: string): string[] {
  return [
    "for-each-ref",
    "--format=%(refname) %(objecttype) %(objectname)%(symref)",
    ref,
  ];
}

/** Verify a private wave checkpoint ref resolves to the exact recorded OID. */
export async function verifyWaveCheckpoint(
  cwd: string,
  ref: string,
  expectedOid: string,
): Promise<{ valid: boolean; observed: string | null }> {
  const entry = (await gitText(cwd, checkpointQuery(ref))).trim();
  const prefix = `${ref} commit `;
  const observed = entry.startsWith(prefix) ? entry.slice(prefix.length) : null;
  return { valid: observed === expectedOid, observed };
}

export interface RollbackValidation {
  ledger: EpicLedger;
  branchRef: string;
  checkpointCommit: string;
  checkpointRef: string;
}

/** Synchronous pre-flight validation for rolling back a run to `waveIndex`. */
export function validateRollbackTarget(
  store: WorkflowStore,
  runId: string,
  waveIndex: number,
  options: {
    allowActiveRunId?: boolean;
    expectedControlRevision?: number;
  } = {},
): RollbackValidation {
  const id = decodeId(runId);
  if (!options.allowActiveRunId && store.active.has(id)) {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} is currently active; wait for it to pause or finish before rolling back a wave.`,
    );
  }
  const ledger = readEpicLedger(store, id);
  if (!ledger) {
    throw new WorkflowRefusal(
      "unavailable",
      `No rolling-wave epic ledger exists for run ${id}.`,
    );
  }
  // Never resurrect a canceled or failed Epic; active, paused, legacy blocked,
  // and settled completed ledgers remain eligible for rollback/reopen.
  if (ledger.status === "canceled" || ledger.status === "failed") {
    throw new WorkflowRefusal(
      "conflict",
      `Run ${id} is terminal (${ledger.status}); rollback is not permitted.`,
    );
  }
  if (
    isEpicLedgerV2(ledger) &&
    options.expectedControlRevision !== undefined &&
    ledger.controlRevision !== options.expectedControlRevision
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Epic control revision changed (expected ${options.expectedControlRevision}, current ${ledger.controlRevision}).`,
    );
  }
  const delivery = isEpicLedgerV2(ledger)
    ? ledger.delivery
    : ledger.contract.delivery;
  if (delivery !== "local-merge") {
    throw new WorkflowRefusal(
      "invalid",
      "Per-wave rollback is only supported for local-merge deliveries.",
    );
  }
  if (
    !Number.isSafeInteger(waveIndex) ||
    waveIndex < 0 ||
    waveIndex >= ledger.waves.length
  ) {
    throw new WorkflowRefusal(
      "invalid",
      `waveIndex ${waveIndex} is out of range (0..${ledger.waves.length - 1}).`,
    );
  }
  const targetWave = ledger.waves[waveIndex];
  const expectedRef = epicCheckpointRef(ledger.epicId, waveIndex);
  if (
    ledger.waves.some((wave, index) => wave.index !== index) ||
    (targetWave.status !== "done" && targetWave.status !== "merged") ||
    !targetWave.checkpointCommit ||
    !targetWave.checkpointRef ||
    targetWave.checkpointRef !== expectedRef
  ) {
    throw new WorkflowRefusal(
      "stale",
      `Wave ${waveIndex} has no verified checkpoint ref to roll back to.`,
    );
  }
  const branchRef = localBranchRef(ledger.targetBranch);
  // Refuse known conflicts before a historical delivery is reopened or its
  // state overwritten. Recheck under the repository lease before moving Git.
  if (
    !options.allowActiveRunId &&
    latestCompletedWaveCommit(ledger) !== targetWave.checkpointCommit
  ) {
    assertRollbackChain(
      ledger,
      waveIndex,
      targetWave.checkpointCommit,
      gitRead(store.cwd, rollbackRefs(ledger)),
    );
  }
  return {
    ledger,
    branchRef,
    checkpointCommit: targetWave.checkpointCommit,
    checkpointRef: targetWave.checkpointRef,
  };
}

function rollbackRefs(ledger: EpicLedger): string[] {
  return [
    "for-each-ref",
    "--format=%(refname) %(objecttype) %(objectname) %(symref)%(parent)",
    `refs/cadence/epics/${ledger.epicId}/wave-*`,
  ];
}

/** A wave may have been replayed onto an external commit, or landed with
 * siblings. Only retract a contiguous chain of individually pinned commits,
 * each with exactly one parent: the preceding wave's own checkpoint. */
function assertRollbackChain(
  ledger: EpicLedger,
  waveIndex: number,
  checkpointCommit: string,
  refs: string,
): void {
  const expected = new Set<string>();
  let parent = checkpointCommit;
  for (let i = waveIndex + 1; i < ledger.waves.length; i++) {
    const wave = ledger.waves[i];
    const landed = wave.status === "done" || wave.status === "merged";
    if (!landed && !wave.checkpointCommit && !wave.checkpointRef) continue;
    if (
      !landed ||
      i !== waveIndex + 1 + expected.size ||
      !wave.checkpointCommit ||
      wave.checkpointRef !== epicCheckpointRef(ledger.epicId, i)
    ) {
      throw new WorkflowRefusal(
        "stale",
        `Wave ${i} is not part of a contiguous checkpoint chain.`,
      );
    }
    expected.add(
      `${wave.checkpointRef} commit ${wave.checkpointCommit} ${parent}`,
    );
    parent = wave.checkpointCommit;
  }
  for (const line of refs.split("\n")) expected.delete(line);
  if (expected.size) {
    throw new WorkflowRefusal(
      "conflict",
      `Cannot prove every commit after wave ${waveIndex} belongs only to this Epic; refusing to remove external commits or unverified checkpoints.`,
    );
  }
}

/** Prepare the exact checkpoint deletions BEFORE touching the checkout. An
 * unavailable lock or changed OID aborts the whole batch. A checked-out
 * branch must still move via Git's own reset --keep, not a bare ref update.
 * Closing stdin without commit aborts a prepared Git transaction. */
async function commitRollback(
  cwd: string,
  validation: RollbackValidation,
  waveIndex: number,
  head: string,
  holder: string | null,
  checkOwner: () => void,
): Promise<void> {
  const { ledger, branchRef, checkpointCommit, checkpointRef } = validation;
  const commands = ["start", `verify ${checkpointRef} ${checkpointCommit}`];
  for (const later of ledger.waves) {
    if (
      later.index <= waveIndex ||
      (!later.checkpointRef && !later.checkpointCommit)
    )
      continue;
    if (
      later.checkpointRef !== epicCheckpointRef(ledger.epicId, later.index) ||
      !later.checkpointCommit
    )
      throw new ContractError("corrupt-selected");
    commands.push(`delete ${later.checkpointRef} ${later.checkpointCommit}`);
  }
  if (!holder) commands.push(`update ${branchRef} ${checkpointCommit} ${head}`);
  const git = spawn(
    "git",
    gitArguments(["update-ref", "--no-deref", "--stdin"]),
    {
      cwd,
      env: gitEnvironment(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 120_000,
    },
  );
  let broken = false;
  const failed = () => {
    broken = true;
  };
  git.on("error", failed);
  git.stdin.on("error", failed);
  const closed = new Promise<number | null>((resolve) =>
    git.once("close", resolve),
  );
  const replies = createInterface({ input: git.stdout });
  try {
    git.stdin.write(commands.join("\n") + "\nprepare\n");
    for await (const reply of replies) {
      if (reply !== "prepare: ok") continue;
      checkOwner();
      if (holder && head !== checkpointCommit) {
        await gitText(holder, ["reset", "--keep", checkpointCommit]);
        if ((await gitHead(holder)) !== checkpointCommit)
          throw new WorkflowFailure(
            "unknown",
            "The checkout changed during rollback. Checkpoint evidence was retained.",
          );
      }
      git.stdin.end("commit\n");
      const code = await closed;
      if (broken || code !== 0)
        throw new WorkflowFailure(
          "unknown",
          "Git could not confirm the rollback checkpoint transaction. Inspect the branch and retry rollback before resuming.",
        );
      return;
    }
    throw new WorkflowRefusal(
      "conflict",
      "Git could not lock the exact wave checkpoints. The rollback was not started.",
    );
  } finally {
    git.stdin.end();
    await closed;
    replies.close();
  }
}

/** Roll back only the verified Epic suffix while holding the checkout gate
 * (if checked out) and repository Git mutation lease. */
export async function rollbackWave(
  store: WorkflowStore,
  runId: string,
  waveIndex: number,
  options: {
    signal?: AbortSignal;
    live?: Live;
    allowActiveRunId?: boolean;
    expectedControlRevision?: number;
    commandId?: string;
    requestDigest?: string;
  } = {},
): Promise<EpicLedger> {
  store.current();
  const id = decodeId(runId);
  const validation = validateRollbackTarget(store, id, waveIndex, {
    allowActiveRunId: options.allowActiveRunId,
    expectedControlRevision: options.expectedControlRevision,
  });
  const { ledger, branchRef, checkpointCommit, checkpointRef } = validation;
  const signal = options.signal ?? new AbortController().signal;
  const latestEpicCommit = latestCompletedWaveCommit(ledger);

  // Verify exact checkpoint OID before acquiring locks.
  const preCheck = await verifyWaveCheckpoint(
    store.cwd,
    checkpointRef,
    checkpointCommit,
  );
  if (!preCheck.valid) {
    throw new WorkflowRefusal(
      "stale",
      `Checkpoint ref ${checkpointRef} does not match recorded OID ${checkpointCommit.slice(0, 12)} (observed ${preCheck.observed ? preCheck.observed.slice(0, 12) : "missing"}).`,
    );
  }

  const initialTarget = await observeTarget(store.cwd, branchRef);
  if (initialTarget.head === null) {
    throw new WorkflowRefusal(
      "unavailable",
      `Target branch ${branchRef} no longer exists.`,
    );
  }
  if (initialTarget.busy) {
    throw new WorkflowRefusal(
      "conflict",
      `Target branch ${branchRef} cannot roll back right now: ${initialTarget.busy}.`,
    );
  }
  // Never erase external/user commits or another delivery landed on top of this Epic.
  if (
    latestEpicCommit &&
    initialTarget.head !== latestEpicCommit &&
    initialTarget.head !== checkpointCommit
  ) {
    throw new WorkflowRefusal(
      "conflict",
      `Target branch ${branchRef} has moved to ${initialTarget.head.slice(0, 12)} beyond this Epic's latest checkpoint ${latestEpicCommit.slice(0, 12)}; refusing to overwrite external commits.`,
    );
  }

  const repoTarget = deliveryTarget(store.cwd, {
    head: initialTarget.head,
    branch: branchRef,
  });
  const resources =
    options.live?.delivery?.resources ??
    new RepositoryCoordination(
      store.o.coordination,
      store.cwd,
      store.o.owner.lease.registration.epoch,
      id,
      () => store.o.owner.lease.assert(),
      () => store.o.owner.quarantine(),
    );

  // Acquire checkout permit first (same lock ordering as WorkflowLander.integrate)
  // whenever a worktree has the target branch checked out.
  const permitId = randomUUID();
  const permit = initialTarget.holder
    ? await store.o.gate.acquire(initialTarget.holder, permitId, signal)
    : undefined;
  try {
    await resources.mutate(
      repoTarget.repository,
      signal,
      async () => {
        store.current();
        const check = await verifyWaveCheckpoint(
          store.cwd,
          checkpointRef,
          checkpointCommit,
        );
        if (!check.valid) {
          throw new WorkflowRefusal(
            "stale",
            `Checkpoint ref ${checkpointRef} changed before rollback could run.`,
          );
        }
        if (latestEpicCommit !== checkpointCommit) {
          assertRollbackChain(
            ledger,
            waveIndex,
            checkpointCommit,
            await gitText(store.cwd, rollbackRefs(ledger)),
          );
        }
        const current = await observeTarget(store.cwd, branchRef);
        if (current.head === null) {
          throw new WorkflowRefusal(
            "unavailable",
            `Target branch ${branchRef} no longer exists.`,
          );
        }
        if (current.busy) {
          throw new WorkflowRefusal(
            "conflict",
            `Target branch ${branchRef} is busy: ${current.busy}.`,
          );
        }
        if (current.holder !== initialTarget.holder) {
          throw new WorkflowRefusal(
            "conflict",
            `Target branch ${branchRef} checkout changed concurrently; retry rollback.`,
          );
        }
        if (
          latestEpicCommit &&
          current.head !== latestEpicCommit &&
          current.head !== checkpointCommit
        ) {
          throw new WorkflowRefusal(
            "conflict",
            `Target branch ${branchRef} advanced to ${current.head.slice(0, 12)} beyond this Epic's latest checkpoint ${latestEpicCommit.slice(0, 12)}; refusing to overwrite external commits.`,
          );
        }
        if (current.holder) {
          const dirty = await uncommitted(current.holder);
          if (dirty.length > 0) {
            throw new WorkflowRefusal(
              "conflict",
              `Target checkout ${current.holder} has uncommitted changes (${dirty.slice(0, 8).join(", ")}); commit or stash them before rolling back to wave ${waveIndex}.`,
            );
          }
        }
        await commitRollback(
          store.cwd,
          validation,
          waveIndex,
          current.head,
          current.holder,
          () => {
            store.current();
            if (signal.aborted) throw new ContractError("stale");
            if (isEpicLedgerV2(ledger)) {
              validateRollbackTarget(store, id, waveIndex, {
                allowActiveRunId: options.allowActiveRunId,
                expectedControlRevision: ledger.controlRevision,
              });
            }
          },
        );
        const afterBranch = (
          await gitText(store.cwd, [
            "rev-parse",
            "--verify",
            `${branchRef}^{commit}`,
          ])
        ).trim();
        if (afterBranch !== checkpointCommit)
          throw new WorkflowFailure(
            "unknown",
            "Target branch changed during rollback settlement.",
          );
      },
      () =>
        store.o.owner.state === "idle" || store.o.owner.state === "stopping",
    );
  } finally {
    if (permit && store.o.owner.state === "idle") permit.release();
  }

  // Reopen any WIP backups associated with this run whenever a completed run
  // returns to paused so backup expiry never deletes them prematurely.
  const hasRemaining = waveIndex + 1 < ledger.waves.length;
  if (hasRemaining) {
    store.reopenBackupsForRun(id);
  }

  if (isEpicLedgerV2(ledger)) {
    const nextWaveIndex = Math.min(waveIndex + 1, ledger.waves.length);
    const completedWaves = ledger.waves
      .filter((w) => w.index <= waveIndex && w.status === "done")
      .map((w) => w.index);
    const nextMilestoneId =
      ledger.waves[nextWaveIndex]?.milestoneId ??
      ledger.waves[waveIndex].milestoneId;
    const rollbackPause = hasRemaining
      ? createPauseState({
          id: `pause-rollback-w${waveIndex}-${Date.now().toString(36)}`,
          kind: "rollback",
          reason: "rolled-back",
          waveMilestoneId: nextMilestoneId,
          waveIndex: nextWaveIndex,
          summary: `Rolled back ${branchRef} to wave ${waveIndex} checkpoint (${checkpointCommit.slice(0, 12)}). Completed waves [${completedWaves.join(", ")}] preserved; resume from wave ${nextWaveIndex} or abort.`,
          completedWaves,
          evidence: [`${checkpointRef}=${checkpointCommit}`],
        })
      : null;

    const saved = mutateEpic(
      store,
      id,
      {
        expectedControlRevision: ledger.controlRevision,
        bumpControlRevision: true,
        live: options.live,
        saveState: Boolean(options.live?.file),
      },
      (draft) => {
        draft.waves = draft.waves.map((wave): WaveSummaryV2 => {
          if (wave.index <= waveIndex) return wave;
          return {
            ...wave,
            // Preserve monotonic `attemptNo` so re-executed waves never reuse seal keys.
            status: "pending",
            baseCommit: checkpointCommit,
            checkpointCommit: null,
            checkpointRef: null,
            retries: 0,
            taskCount: 0,
            completedTaskCount: 0,
            verdictSummary: undefined,
            startedAt: undefined,
            settledAt: undefined,
          };
        });
        draft.currentWave = nextWaveIndex;
        draft.status = hasRemaining ? "paused" : "completed";
        draft.activeExecutionId = null;
        draft.pauseRequest = null;
        draft.activePause = rollbackPause;
        draft.sealedCandidate = null;
        if (options.commandId && options.requestDigest) {
          recordCommandReceipt(draft, {
            commandId: options.commandId,
            requestDigest: options.requestDigest,
            action: "rollback",
            appliedControlRevision: draft.controlRevision + 1,
            appliedContractRevision: draft.contractRevision,
            committedAt: Date.now(),
          });
        }
      },
    );

    if (!options.live?.file) {
      syncEpicStateFile(store, id, saved, {
        status: hasRemaining ? "paused" : "completed",
        phase: "finished",
        mergedCommit: checkpointCommit,
        notice: store.notice(
          `Rolled back ${branchRef} to wave ${waveIndex} checkpoint (${checkpointCommit.slice(0, 12)}, ${checkpointRef}). Completed waves 0..${waveIndex} preserved; waves after ${waveIndex} reset to pending.`,
        ),
      });
    }
    return saved;
  }

  // Legacy cadence-epic/1 update: preserve waves <= waveIndex, reset waves > waveIndex to pending.
  const nextWaves: WaveRecord[] = ledger.waves.map((wave) => {
    if (wave.index <= waveIndex) return structuredClone(wave);
    return {
      index: wave.index,
      milestoneIds: [...wave.milestoneIds],
      status: "pending",
      baseCommit: checkpointCommit,
      checkpointCommit: null,
      checkpointRef: null,
      retries: 0,
      tasks: [],
    };
  });
  const nextWaveIndex = Math.min(waveIndex + 1, nextWaves.length);
  let activeBreaker =
    ledger.activeBreaker && ledger.activeBreaker.waveIndex <= waveIndex
      ? ledger.activeBreaker
      : null;
  if (hasRemaining) {
    const completedWaves = nextWaves
      .filter(
        (w) =>
          w.index <= waveIndex &&
          (w.status === "merged" || w.status === "done"),
      )
      .map((w) => w.index);
    const rollbackBreaker = createCircuitBreaker({
      id: `breaker-rollback-w${waveIndex}-${Date.now().toString(36)}`,
      reason: "retry-limit",
      waveIndex: nextWaveIndex,
      summary: `Rolled back ${branchRef} to wave ${waveIndex} checkpoint (${checkpointCommit.slice(0, 12)}). Completed waves [${completedWaves.join(", ")}] preserved; resume from wave ${nextWaveIndex} or abort.`,
      completedWaves,
      evidence: [`${checkpointRef}=${checkpointCommit}`],
    });
    activeBreaker = rollbackBreaker;
    nextWaves[nextWaveIndex] = {
      ...nextWaves[nextWaveIndex],
      breaker: rollbackBreaker,
    };
  }
  const updatedLedger: EpicLedgerV1 = {
    ...ledger,
    status: hasRemaining ? "blocked" : "completed",
    currentWave: nextWaveIndex,
    waves: nextWaves,
    activeBreaker,
    updatedAt: Date.now(),
  };

  const saved = saveEpicLedger(store, updatedLedger, options.live, {
    saveState: Boolean(options.live?.file),
  });
  if (!options.live?.file) {
    syncEpicStateFile(store, id, saved, {
      status: hasRemaining ? "paused" : "completed",
      phase: "finished",
      mergedCommit: checkpointCommit,
      notice: store.notice(
        `Rolled back ${branchRef} to wave ${waveIndex} checkpoint (${checkpointCommit.slice(0, 12)}, ${checkpointRef}). Completed waves 0..${waveIndex} preserved; waves after ${waveIndex} reset to pending.`,
      ),
    });
  }
  return saved;
}
