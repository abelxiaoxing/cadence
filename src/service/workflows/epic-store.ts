/** Durable rolling-wave Epic/Wave ledger persistence (`runs/<runId>/epic.json`),
 * private local Git wave checkpoints (`refs/cadence/epics/<epicId>/wave-<n>`),
 * state.json projection sync, and lease-protected per-wave rollback. */
import { randomUUID } from "node:crypto";
import { sanitizeData } from "../../worker-redaction.ts";
import { ContractError, decodeId, parseWireJson } from "../contracts/core.ts";
import {
  decodeEpicEntityId,
  decodeEpicLedger,
  decodeEpicProjection,
  EPIC_SCHEMA,
  type EpicLedger,
  type EpicProjection,
  epicCheckpointRef,
  type GoalContract,
  type GoalMilestone,
  projectEpicLedger,
  WAVE_AGENT_KINDS,
  type WaveAgentRecord,
  type WaveRecord,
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
  gitRun,
  gitText,
  WorkflowRefusal,
} from "../workflow-git.ts";
import { observeTarget, uncommitted } from "../workflow-landing.ts";
import {
  createCircuitBreaker,
  isLocalTargetBranch,
} from "./policy-evaluator.ts";
import type { WorkflowStore } from "./store.ts";
import { type Live, OBJECT, RECORD_BYTES } from "./types.ts";

export function epicLedgerPath(store: WorkflowStore, runId: string): string {
  return store.path(decodeId(runId), "epic.json");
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
): EpicProjection {
  return decodeEpicProjection(
    JSON.parse(sanitizeData(projectEpicLedger(ledger), secrets)),
  );
}

const WAVE_AGENT_KIND_SET = new Set<string>(WAVE_AGENT_KINDS);
const MAX_WAVE_AGENTS = 32;

function stepAgentLabel(stepId: string): string {
  return stepId.replace(
    /(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})+$/iu,
    "",
  );
}

/** Synchronize durable per-wave subagent pointers (`wave.agents` and
 * `wave.tasks[].stepId/childRunId`) from recorded child-run steps carrying
 * `waveIndex`. Preserves already-recorded entries from archived step pages. */
export function syncEpicWaveAgents(
  ledger: EpicLedger,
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
    const label = stepAgentLabel(step.id).slice(0, 160) || step.kind;
    const matchedTask = wave.tasks.find((task) => task.id === label);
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
    const agents = wave.agents ?? [];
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
        wave.agents = agents;
        changed = true;
      }
    } else {
      const updated = [...agents, nextEntry];
      while (updated.length > MAX_WAVE_AGENTS) {
        const dropIdx = updated.findIndex(
          (entry) =>
            entry.status !== "running" &&
            entry.status !== "completed" &&
            entry.stepId !== step.id,
        );
        const fallbackIdx = updated.findIndex(
          (entry) => entry.status !== "running" && entry.stepId !== step.id,
        );
        const removeAt = dropIdx >= 0 ? dropIdx : Math.max(0, fallbackIdx);
        updated.splice(removeAt, 1);
      }
      wave.agents = updated;
      changed = true;
    }
  }
  return changed;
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

/** Build the initial durable EpicLedger for an admitted delivery.
 * Ordinary single-milestone tasks naturally degenerate to 1 Wave. */
export function createInitialEpicLedger(params: {
  runId: string;
  contract: GoalContract;
  targetBranch: string;
  baseCommit: string;
  epicId?: string;
  now?: number;
}): EpicLedger {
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
  return decodeEpicLedger({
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
}

/** Read and strictly decode `<workflows-v1>/runs/<runId>/epic.json`. */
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

/** Atomically write `epic.json` and optionally sync the sanitized bounded
 * `EpicProjection` into `live.run.epic` & `state.json`. */
export function saveEpicLedger(
  store: WorkflowStore,
  ledger: EpicLedger,
  live?: Live,
  options: { saveState?: boolean } = {},
): EpicLedger {
  const validated = decodeEpicLedger({
    ...ledger,
    updatedAt: Date.now(),
  });
  store.persist(epicLedgerPath(store, validated.runId), validated);
  if (live) {
    live.epic = validated;
    live.run.epic = sanitizeEpicProjection(validated, store.secrets());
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
    Pick<WorkflowRun, "status" | "phase" | "notice" | "mergedCommit">
  >,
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
    epic: sanitizeEpicProjection(ledger, store.secrets()),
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
  if (git) {
    await git(["update-ref", "--no-deref", ref, commitOid]);
  } else {
    await gitText(cwd, ["update-ref", "--no-deref", ref, commitOid]);
  }
  const observed = await gitRun(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  if (observed.code !== 0 || observed.stdout.trim() !== commitOid)
    throw new ContractError("stale");
  return ref;
}

/** Verify a private wave checkpoint ref resolves to the exact recorded OID. */
export async function verifyWaveCheckpoint(
  cwd: string,
  ref: string,
  expectedOid: string,
): Promise<{ valid: boolean; observed: string | null }> {
  const res = await gitRun(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  if (res.code !== 0) return { valid: false, observed: null };
  const observed = res.stdout.trim();
  return { valid: observed === expectedOid, observed };
}

/** Delete a private wave checkpoint ref ONLY while it still holds `expectedOid`. */
export async function deleteWaveCheckpoint(
  cwd: string,
  ref: string,
  expectedOid: string,
  git?: (args: string[]) => Promise<unknown>,
): Promise<boolean> {
  const check = await verifyWaveCheckpoint(cwd, ref, expectedOid);
  if (!check.valid) return false;
  if (git) {
    await git(["update-ref", "-d", ref, expectedOid]);
  } else {
    await gitText(cwd, ["update-ref", "-d", ref, expectedOid]);
  }
  return true;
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
  options: { allowActiveRunId?: boolean } = {},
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
  if (ledger.contract.delivery !== "local-merge") {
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
  return {
    ledger,
    branchRef,
    checkpointCommit: targetWave.checkpointCommit,
    checkpointRef: targetWave.checkpointRef,
  };
}

/** Safely roll back a local-merge Epic's target branch to `wave-<waveIndex>`'s
 * verified checkpoint commit, acquiring target checkout gate (if checked out)
 * and the repository Git mutation lease. Preserves waves `<= waveIndex` intact
 * and resets waves `> waveIndex` back to `"pending"`. */
export async function rollbackWave(
  store: WorkflowStore,
  runId: string,
  waveIndex: number,
  options: {
    signal?: AbortSignal;
    live?: Live;
    allowActiveRunId?: boolean;
  } = {},
): Promise<EpicLedger> {
  store.current();
  const id = decodeId(runId);
  const { ledger, branchRef, checkpointCommit, checkpointRef } =
    validateRollbackTarget(store, id, waveIndex, {
      allowActiveRunId: options.allowActiveRunId,
    });
  const signal = options.signal ?? new AbortController().signal;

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
        if (current.holder) {
          const dirty = await uncommitted(current.holder);
          if (dirty.length > 0) {
            throw new WorkflowRefusal(
              "conflict",
              `Target checkout ${current.holder} has uncommitted changes (${dirty.slice(0, 8).join(", ")}); commit or stash them before rolling back to wave ${waveIndex}.`,
            );
          }
          if (current.head !== checkpointCommit) {
            await gitText(current.holder, [
              "reset",
              "--hard",
              checkpointCommit,
            ]);
          }
          const afterHead = await gitHead(current.holder);
          const afterBranch = (
            await gitText(store.cwd, [
              "rev-parse",
              "--verify",
              `${branchRef}^{commit}`,
            ])
          ).trim();
          if (
            afterHead !== checkpointCommit ||
            afterBranch !== checkpointCommit
          )
            throw new ContractError("stale");
        } else {
          if (current.head !== checkpointCommit) {
            await gitText(store.cwd, [
              "update-ref",
              branchRef,
              checkpointCommit,
              current.head,
            ]);
          }
          const afterBranch = (
            await gitText(store.cwd, [
              "rev-parse",
              "--verify",
              `${branchRef}^{commit}`,
            ])
          ).trim();
          if (afterBranch !== checkpointCommit)
            throw new ContractError("stale");
        }

        // Remove private checkpoint refs of waves strictly after `waveIndex` by exact OID.
        for (const later of ledger.waves) {
          if (
            later.index > waveIndex &&
            later.checkpointRef &&
            later.checkpointCommit
          ) {
            await deleteWaveCheckpoint(
              store.cwd,
              later.checkpointRef,
              later.checkpointCommit,
            ).catch(() => false);
          }
        }
      },
      () =>
        store.o.owner.state === "idle" || store.o.owner.state === "stopping",
    );
  } finally {
    if (permit && store.o.owner.state === "idle") permit.release();
  }

  // Update ledger: preserve waves <= waveIndex, reset waves > waveIndex to pending.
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
  const hasRemaining = waveIndex + 1 < nextWaves.length;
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
  const updatedLedger: EpicLedger = {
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
