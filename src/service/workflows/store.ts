/** Workflow durable storage, owner-health guards, crash recovery, WIP backup expiry, managed links, and private reports. */
import {
  lstatSync,
  opendirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { LIMITS } from "../../worker-public.ts";
import { sanitizeData, sanitizeText } from "../../worker-redaction.ts";
import { executionDirectory } from "../../worker-workspace.ts";
import {
  projectWorktreeRoot,
  removeDirectoryTreeSafe,
  resolveWorkspace,
  retryWindowsFileOperation,
  safeDirectory,
  toWindowsLongPath,
  withinWorkspace,
} from "../../workspace.ts";
import {
  ContractError,
  canonicalJson,
  decodeId,
  parseWireJson,
} from "../contracts/core.ts";
import {
  createPauseState,
  decodeEpicLedger,
  decodeEpicLedgerV2,
  type EpicLedgerV2,
  epicCheckpointRef,
  isEpicLedgerV2,
  type WaveRecord,
  type WaveSummaryV2,
} from "../contracts/epic.ts";
import { type ChoiceVersion, modelLabel } from "../contracts/models.ts";
import {
  decodeWorkflowRun,
  deliveryOutcomes,
  readableCheckAcceptance,
  readableContinuation,
  readableWorkflowPlan,
  stepDisplayState,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowRun,
  type WorkflowStep,
  workflowCovers,
  workflowWrites,
} from "../contracts/workflow.ts";
import { ConversationContexts } from "../conversation-contexts.ts";
import { KNOWLEDGE_SCOPE } from "../knowledge-store.ts";
import { type FileSnapshot, hash } from "../private-files.ts";
import { RecoveryLog } from "../recovery-log.ts";
import type { CheckpointEntry } from "../workflow-delivery.ts";
import {
  gitAnswer,
  gitRead,
  repositoryIdentity,
  worktreeResidue,
} from "../workflow-git.ts";
import { wipBackupRef } from "../workflow-landing.ts";
import {
  confirmedManagedLinkPaths,
  type ManagedLinkJournal,
  type ManagedLinkRecord,
  provisionPrivateLinks,
  unlinkManagedLinks,
} from "../workflow-links.ts";
import { protectedAssets } from "./asset-evidence.ts";
import {
  checkpointQuery,
  epicLedgerPath,
  localBranchRef,
  projectStoreEpic,
  sanitizeEpicProjection,
  saveWaveDetail,
  syncEpicWaveAgents,
  syncWaveDetailAgents,
} from "./epic-store.ts";
import { createCircuitBreaker } from "./policy-evaluator.ts";
import {
  boundChangedFiles,
  findWorkflowStep,
  readAcceptedWorkflow,
  readWorkflowProposal,
  readWorkflowStepPage,
} from "./reader.ts";
import {
  clipBytes,
  type Live,
  MAX_STEPS,
  markdownLiteral,
  OBJECT,
  RECORD_BYTES,
  RESTARTED,
  type StepProcess,
  WIP_BACKUP_MS,
  type WorkflowOptions,
} from "./types.ts";

/** Same projection for a retained step page and for the current report tail. */
export function reportStep(step: WorkflowStep) {
  return {
    id: step.id,
    kind: step.kind,
    ...(step.model ? { model: step.model } : {}),
    status: step.status,
    ...(step.expectedRed ? { expectedRed: true } : {}),
    exitCode: step.exitCode ?? null,
    started:
      step.status === "not-run"
        ? false
        : step.timing?.startedAt != null
          ? true
          : step.timing && step.status !== "unknown"
            ? false
            : null,
  };
}

export class WorkflowStore {
  readonly root: string;
  readonly cwd: string;
  readonly contexts: ConversationContexts;
  readonly worktreeRoot: string;
  readonly active = new Map<string, Live>();
  /** Authoritative per-conversation index of non-terminal (queued/running/paused)
   * delivery runs, populated from disk at startup and maintained live. Research
   * runs never enter this map. */
  private readonly laneDeliveries = new Map<string, Set<string>>();
  private readonly recoveredLaneDeliveries: {
    runId: string;
    conversationId: string;
  }[] = [];

  constructor(readonly o: WorkflowOptions) {
    this.contexts = o.contexts ?? new ConversationContexts(o);
    this.root = join(o.coordination.directory, "workflows-v1");
    this.cwd = realpathSync(o.coordination.store.root);
    // Outside the private service namespace (access material, journals): a
    // worker's relative path from its worktree cannot land on them.
    this.worktreeRoot = projectWorktreeRoot(
      o.coordination.stateHome,
      o.coordination.store.privateRoot,
    );
  }

  get files() {
    return this.o.coordination.files;
  }

  secrets(): readonly string[] {
    return this.o.secrets();
  }

  path(id: string, name: string): string {
    return join(this.root, "runs", decodeId(id), name);
  }

  /** Where the record of a run's backup reference is kept; startup reads
   * these to let old backups go. v2 multi-wave runs pass a per-backup UUID
   * (`<runId>--<backupId>.json`) so distinct wave carry-overs never collide. */
  backupRecord(run: string, backupId?: string): string {
    return join(
      this.root,
      "wip-backups",
      backupId
        ? `${decodeId(run)}--${decodeId(backupId)}.json`
        : `${decodeId(run)}.json`,
    );
  }

  readProposal(id: string): WorkflowProposal {
    return readWorkflowProposal(this.files, this.root, id);
  }

  write(
    path: string,
    value: unknown,
    expected?: FileSnapshot,
    max = RECORD_BYTES,
    mode: "required" | "preview" = "required",
  ): FileSnapshot {
    try {
      this.o.owner.lease.assert();
    } catch (error) {
      if (mode === "preview") throw new ContractError("quarantine");
      throw error;
    }
    const body = canonicalJson(value, max);
    let snapshot = expected;
    if (!snapshot) {
      const name = basename(path);
      if (name === "route.json" || name === "acceptance-baseline.json") {
        const runId = basename(dirname(path));
        if (this.active.get(runId)?.epic) {
          snapshot = this.files.read(path, max);
        }
      }
    }
    try {
      return snapshot
        ? this.files.replace(path, snapshot, body, max)
        : this.files.create(path, body, max);
    } catch (e) {
      // Only TranscriptWriter distinguishes a dropped display snapshot from
      // a private identity or lease failure. Required evidence fails closed.
      if (mode === "required") this.o.owner.quarantine();
      throw e;
    }
  }

  /** Durable overwrite-or-create write for intent-before-mutation journals
   * (checkpoints, branch updates, managed links). Never swallows failures. */
  persist(path: string, value: unknown): void {
    this.o.owner.lease.assert();
    const existing = this.files.read(path, RECORD_BYTES);
    this.write(path, value, existing ?? undefined);
  }

  /** Source changes already integrated, for the fresh repair context. */
  ownerContextBrief(live: Live, maxBytes = 2048): string {
    const entries = live.routing.ownerContext;
    if (!entries?.length) return "";
    const lines = entries
      .slice(-6)
      .map(
        (entry) =>
          `- ${entry.taskId} (${entry.title}, step ${entry.stepId}${entry.files.length ? `; files: ${entry.files.slice(0, 12).join(", ")}${entry.files.length > 12 ? ` +${entry.files.length - 12}` : ""}` : ""}): ${diagnosticText(entry.summary, 320, this.o.secrets())}`,
      );
    return diagnosticText(
      `Implementation owner work context (settled prior steps; continue from here without redoing completed edits):\n${lines.join("\n")}`,
      maxBytes,
      this.o.secrets(),
    );
  }

  recordOwnerWork(
    live: Live,
    entry: {
      taskId: string;
      title: string;
      summary: string;
      files: readonly string[];
      stepId: string;
    },
  ): void {
    live.routing.ownerContext ??= [];
    const existing = entry.taskId.startsWith("repair-")
      ? -1
      : live.routing.ownerContext.findIndex((e) => e.taskId === entry.taskId);
    const normalized = {
      taskId: entry.taskId,
      title: entry.title,
      summary: diagnosticText(entry.summary, 1024, this.o.secrets()),
      files: [...new Set(entry.files)].sort().slice(0, 64),
      stepId: entry.stepId,
    };
    if (existing >= 0) live.routing.ownerContext[existing] = normalized;
    else live.routing.ownerContext.push(normalized);
    if (live.routing.ownerContext.length > 16)
      live.routing.ownerContext.splice(
        0,
        live.routing.ownerContext.length - 16,
      );
    if (live.run?.id)
      this.keep(this.path(live.run.id, "owner-context.json"), {
        version: 1,
        entries: live.routing.ownerContext,
      });
  }

  /** Advisory private records (which question an investigation answered, how
   * the knowledge store was used): losing one costs a repeated read, so a
   * failure to keep it never fails the work or the owner. */
  keep(path: string, value: unknown): boolean {
    try {
      this.o.owner.lease.assert();
      const body = canonicalJson(value, RECORD_BYTES);
      const existing = this.files.read(path, RECORD_BYTES);
      if (existing) this.files.replace(path, existing, body, RECORD_BYTES);
      else this.files.create(path, body, RECORD_BYTES);
      return true;
    } catch {
      return false;
    }
  }

  notice(...parts: string[]): string {
    return diagnosticText(
      parts.filter(Boolean).join("\n"),
      2048,
      this.o.secrets(),
    );
  }

  /** Interrupted runs settle as `unknown`: never a startup fence, never a replay.
   * Returns only runs settled from interrupted nonterminal state during this startup
   * that carry conversation attribution, so the caller can repair missing conversation
   * indexes without re-inserting evicted historical runs. */
  recover(): { runId: string; conversationId: string }[] {
    const runs = join(this.root, "runs");
    if (!this.files.directory(runs)) return [];
    const ids: string[] = [];
    const dir = opendirSync(runs);
    try {
      for (let e = dir.readSync(); e; e = dir.readSync()) {
        if (!e.isDirectory()) continue;
        try {
          ids.push(decodeId(e.name));
        } catch {
          /* Unexpected entries are retained, not interpreted. */
        }
      }
    } finally {
      dir.closeSync();
    }
    const recovered: { runId: string; conversationId: string }[] = [];
    for (const id of ids) {
      const link = this.settleInterrupted(id);
      if (link) recovered.push(link);
      this.indexRecoveredLaneDelivery(id);
    }
    return recovered;
  }

  private indexRecoveredLaneDelivery(runId: string): void {
    const stateSnap = this.retained(this.path(runId, "state.json"));
    if (!stateSnap) return;
    let run: WorkflowRun;
    try {
      run = decodeWorkflowRun(
        parseWireJson(stateSnap.bytes.toString("utf8"), RECORD_BYTES),
      );
    } catch {
      return;
    }
    if (run.id !== runId) return;
    const conversationId = run.execution?.version.conversation?.id;
    if (!conversationId) return;
    const isDelivery = Boolean(
      run.delivery || run.epic || run.phase !== "research",
    );
    if (!isDelivery) return;
    // Authoritative status check: prefer v2 epic.json when present.
    let nonTerminal =
      run.status === "queued" ||
      run.status === "running" ||
      run.status === "paused";
    const epicSnap = this.retained(this.path(runId, "epic.json"));
    if (epicSnap) {
      try {
        const ledger = decodeEpicLedger(
          parseWireJson(epicSnap.bytes.toString("utf8"), RECORD_BYTES),
        );
        if (ledger.runId === runId) {
          nonTerminal =
            ledger.status === "active" ||
            ledger.status === "paused" ||
            ledger.status === "blocked";
        }
      } catch {
        nonTerminal = true;
      }
    }
    if (nonTerminal) {
      this.trackDeliveryLane(conversationId, runId);
      this.recoveredLaneDeliveries.push({ runId, conversationId });
    }
  }

  getRecoveredLaneDeliveries(): readonly {
    runId: string;
    conversationId: string;
  }[] {
    return this.recoveredLaneDeliveries;
  }

  trackDeliveryLane(conversationId: string | undefined, runId: string): void {
    if (!conversationId) return;
    let set = this.laneDeliveries.get(conversationId);
    if (!set) {
      set = new Set();
      this.laneDeliveries.set(conversationId, set);
    }
    set.add(runId);
  }

  releaseDeliveryLane(conversationId: string | undefined, runId: string): void {
    if (!conversationId) return;
    const set = this.laneDeliveries.get(conversationId);
    if (!set) return;
    set.delete(runId);
    if (set.size === 0) this.laneDeliveries.delete(conversationId);
  }

  /** Whether a recorded run ID is still non-terminal (`queued`/`running`/`paused`)
   * or unreadable/unsettled (fail-closed for conversation main-line mutex). */
  isDeliveryStillNonTerminal(runId: string): boolean {
    if (this.active.has(runId)) {
      const live = this.active.get(runId)!;
      return Boolean(live.proposal || live.epic);
    }
    const epicSnap = this.retained(this.path(runId, "epic.json"));
    if (epicSnap === null) return true; // Corrupt epic.json: fail closed.
    if (epicSnap) {
      try {
        const ledger = decodeEpicLedger(
          parseWireJson(epicSnap.bytes.toString("utf8"), RECORD_BYTES),
        );
        if (ledger.runId !== runId) return true;
        return (
          ledger.status === "active" ||
          ledger.status === "paused" ||
          ledger.status === "blocked"
        );
      } catch {
        return true;
      }
    }
    const stateSnap = this.retained(this.path(runId, "state.json"));
    if (stateSnap === null) return true;
    if (!stateSnap) return false;
    try {
      const run = decodeWorkflowRun(
        parseWireJson(stateSnap.bytes.toString("utf8"), RECORD_BYTES),
      );
      if (run.id !== runId) return true;
      return (
        run.status === "queued" ||
        run.status === "running" ||
        run.status === "paused"
      );
    } catch {
      return true;
    }
  }

  /** Return all other non-terminal delivery runIds occupying `conversationId`. */
  nonTerminalDeliveriesForConversation(
    conversationId: string,
    excludeRunId?: string,
  ): string[] {
    const found = new Set<string>();
    for (const live of this.active.values()) {
      if (
        (live.proposal || live.epic) &&
        live.execution.version.conversation?.id === conversationId &&
        live.run.id !== excludeRunId
      ) {
        found.add(live.run.id);
      }
    }
    const tracked = this.laneDeliveries.get(conversationId);
    if (tracked) {
      for (const id of [...tracked]) {
        if (id === excludeRunId) continue;
        if (this.isDeliveryStillNonTerminal(id)) {
          found.add(id);
        } else {
          tracked.delete(id);
        }
      }
      if (tracked.size === 0) this.laneDeliveries.delete(conversationId);
    }
    return [...found];
  }

  /** Determine whether a run's backups are still protected because the run is
   * live, paused, or unreadable on disk (conservative retention). Returns false
   * only when the run is confirmed terminal or has no remaining run directory. */
  private isBackupRunProtected(runId: string): boolean {
    if (this.active.has(runId)) return true;
    const epicPath = this.path(runId, "epic.json");
    const epicSnap = this.retained(epicPath);
    if (epicSnap === null) return true; // Corrupt epic.json: preserve conservatively.
    if (epicSnap) {
      try {
        const ledger = decodeEpicLedger(
          parseWireJson(epicSnap.bytes.toString("utf8"), RECORD_BYTES),
        );
        if (ledger.runId !== runId) return true;
        if (
          ledger.status === "active" ||
          ledger.status === "paused" ||
          ledger.status === "blocked"
        )
          return true;
        return false;
      } catch {
        return true;
      }
    }
    const statePath = this.path(runId, "state.json");
    const stateSnap = this.retained(statePath);
    if (stateSnap === null) return true; // Corrupt state.json: preserve conservatively.
    if (stateSnap) {
      try {
        const run = decodeWorkflowRun(
          parseWireJson(stateSnap.bytes.toString("utf8"), RECORD_BYTES),
        );
        if (run.id !== runId) return true;
        if (
          run.phase !== "finished" ||
          run.status === "queued" ||
          run.status === "running" ||
          run.status === "paused"
        )
          return true;
        return false;
      } catch {
        return true;
      }
    }
    return false;
  }

  /** Lets go of backups of uncommitted changes whose run settled long ago.
   * A reference is deleted only while it still holds exactly the commit
   * recorded for it. One that holds something else is not this owner's to
   * delete: it is left, and its record says so. Active, paused, reopened or
   * unreadable runs are always preserved. A record that cannot be read goes to
   * the recovery archive; it is never deleted. Nothing here stops a start. */
  expireBackups(): void {
    const directory = join(this.root, "wip-backups");
    let names: string[] = [];
    try {
      if (!this.files.directory(directory)) return;
      const dir = opendirSync(directory);
      try {
        for (let e = dir.readSync(); e; e = dir.readSync())
          if (e.isFile() && e.name.endsWith(".json")) names.push(e.name);
      } finally {
        dir.closeSync();
      }
    } catch {
      names = [];
    }
    for (const name of names) {
      const path = join(directory, name);
      try {
        const file = this.files.read(path, RECORD_BYTES);
        if (!file) continue;
        let runId: string;
        let backupId: string | undefined;
        let record: {
          ref: string;
          oid: string;
          at: number;
          settledAt?: number;
          left?: string;
        };
        try {
          const stem = name.slice(0, -5);
          const sepIdx = stem.indexOf("--");
          if (sepIdx >= 0) {
            runId = decodeId(stem.slice(0, sepIdx));
            backupId = decodeId(stem.slice(sepIdx + 2));
          } else {
            runId = decodeId(stem);
          }
          const o = parseWireJson(
            file.bytes.toString("utf8"),
            RECORD_BYTES,
          ) as Record<string, unknown>;
          if (
            o.ref !== wipBackupRef(runId, backupId) ||
            typeof o.oid !== "string" ||
            !OBJECT.test(o.oid) ||
            typeof o.at !== "number"
          )
            throw new Error("Unexpected backup record");
          record = o as typeof record;
        } catch {
          const log = new RecoveryLog(this.files);
          const archive = log.archive();
          archive.keep(path);
          log.record({
            scope: "project",
            path: this.cwd,
            cause: "storage",
            actions: ["archived-state"],
            workers: 0,
            archive: archive.name,
          });
          continue;
        }
        if (record.left || this.isBackupRunProtected(runId)) continue;
        // For v2 per-backup records on an existing run, require an explicit
        // terminal settledAt before ageing out; legacy or orphaned records
        // retain fallback to `at`.
        const baseTime = record.settledAt ?? record.at;
        if (
          backupId !== undefined &&
          record.settledAt === undefined &&
          this.files.directory(join(this.root, "runs", runId))
        )
          continue;
        if (Date.now() < baseTime + WIP_BACKUP_MS) continue;
        const current = gitAnswer(this.cwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          record.ref,
        ])?.trim();
        if (current && current !== record.oid) {
          this.files.replace(
            path,
            file,
            canonicalJson({ ...record, left: "holds another commit" }),
            RECORD_BYTES,
          );
          continue;
        }
        if (current)
          gitRead(this.cwd, ["update-ref", "-d", record.ref, current]);
        this.files.remove(path, file, RECORD_BYTES);
      } catch {
        /* Looked at again at the next start. */
      }
    }
  }

  private listBackupRecordPaths(runId: string): string[] {
    const id = decodeId(runId);
    const directory = join(this.root, "wip-backups");
    const paths: string[] = [];
    try {
      if (!this.files.directory(directory)) return paths;
      const prefix = `${id}--`;
      const exact = `${id}.json`;
      const dir = opendirSync(directory);
      try {
        for (let e = dir.readSync(); e; e = dir.readSync()) {
          if (!e.isFile() || !e.name.endsWith(".json")) continue;
          if (e.name === exact || e.name.startsWith(prefix)) {
            paths.push(join(directory, e.name));
          }
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      /* Fallback to legacy single path if directory scan fails. */
      paths.push(this.backupRecord(id));
    }
    return paths;
  }

  /** Mark every WIP backup belonging to a terminally settled run so its 30-day
   * retention window starts now. Never called on `paused` settlement. */
  settleBackupsForRun(runId: string): void {
    const now = Date.now();
    for (const path of this.listBackupRecordPaths(runId)) {
      try {
        const file = this.files.read(path, RECORD_BYTES);
        if (!file) continue;
        this.files.replace(
          path,
          file,
          canonicalJson({
            ...(parseWireJson(
              file.bytes.toString("utf8"),
              RECORD_BYTES,
            ) as object),
            settledAt: now,
          }),
          RECORD_BYTES,
        );
      } catch {
        /* Its own time of writing is used instead. */
      }
    }
  }

  /** Clear `settledAt` on every WIP backup belonging to a run reopened from
   * `completed` back to `paused` via rollback so active backups never expire. */
  reopenBackupsForRun(runId: string): void {
    for (const path of this.listBackupRecordPaths(runId)) {
      try {
        const file = this.files.read(path, RECORD_BYTES);
        if (!file) continue;
        const parsed = parseWireJson(
          file.bytes.toString("utf8"),
          RECORD_BYTES,
        ) as Record<string, unknown>;
        if (!Object.hasOwn(parsed, "settledAt")) continue;
        const { settledAt: _removed, ...rest } = parsed;
        this.files.replace(path, file, canonicalJson(rest), RECORD_BYTES);
      } catch {
        /* Conservative retention: isBackupRunProtected also checks epic.json. */
      }
    }
  }

  /** A terminally settled run's backups start ageing now. */
  settleBackup(live: Live): void {
    this.settleBackupsForRun(live.run.id);
  }

  /** Unreadable retained bytes are left untouched and refused on selection; only
   * a failed write of the settled snapshot (storage) stops startup. */
  retained(path: string): FileSnapshot | null | undefined {
    try {
      return this.files.read(path, RECORD_BYTES);
    } catch {
      return null;
    }
  }

  settleInterrupted(
    id: string,
  ): { runId: string; conversationId: string } | undefined {
    const path = this.path(id, "state.json");
    const file = this.retained(path);
    if (file === null) return undefined;
    if (!file) {
      let accepted: ReturnType<typeof readAcceptedWorkflow>;
      try {
        accepted = readAcceptedWorkflow(this.files, this.root, id);
      } catch {
        return undefined; // Corrupt retained bytes stay as they are; selection refuses them.
      }
      if (!accepted) return undefined;
      const run: WorkflowRun = {
        ...(accepted.execution ? { execution: accepted.execution } : {}),
        id,
        epoch: accepted.epoch,
        goal: clipBytes(sanitizeText(accepted.goal ?? ""), 8192),
        status: "unknown",
        phase: "finished",
        steps: [],
        notice: RESTARTED,
        mergedCommit: null,
        humanReviewed: false,
      };
      this.write(path, run);
      return accepted.conversationId
        ? { runId: id, conversationId: accepted.conversationId }
        : undefined;
    }
    let run: WorkflowRun;
    try {
      run = decodeWorkflowRun(
        parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
      );
    } catch {
      return undefined;
    }
    let needsV2Reconcile = false;
    if (
      run.id === id &&
      !["queued", "running"].includes(run.status) &&
      run.phase === "finished"
    ) {
      // For v2 Epics, epic.json is the authoritative control plane: do not skip
      // reconciliation if state.json settled while epic.json was still active.
      const epicSnap = this.retained(this.path(id, "epic.json"));
      if (epicSnap) {
        try {
          const rawEpic = decodeEpicLedger(
            parseWireJson(epicSnap.bytes.toString("utf8"), RECORD_BYTES),
          );
          if (
            isEpicLedgerV2(rawEpic) &&
            (rawEpic.status === "active" || rawEpic.activeExecutionId !== null)
          ) {
            needsV2Reconcile = true;
          }
        } catch {
          /* Unreadable epic.json stays untouched. */
        }
      }
    }
    if (
      run.id !== id ||
      (!needsV2Reconcile &&
        !["queued", "running"].includes(run.status) &&
        run.phase === "finished")
    )
      return undefined;
    if (!run.execution) {
      try {
        const accepted = readAcceptedWorkflow(this.files, this.root, id);
        if (accepted?.execution) run.execution = accepted.execution;
      } catch {
        /* Preserve honest recovery even if accepted.json is unreadable. */
      }
    }
    run.status = "unknown";
    run.phase = "finished";
    if (run.delivery) {
      if (run.delivery.preparation === "pending")
        run.delivery.preparation = "unknown";
      if (run.delivery.integration.status === "applying") {
        run.delivery.integration.status = "unknown";
        run.delivery.integration.reason =
          "Owner restarted during integration; observe the target, never replay.";
      }
      // A crash during later finalization cannot resurrect an already removed
      // worktree, just as it cannot undo an independently confirmed merge.
      if (run.delivery.cleanup.status === "pending")
        run.delivery.cleanup = {
          status: "retained",
          reason:
            "Owner restarted; artifacts retained without replay or cleanup.",
        };
      if (run.delivery.workspace && run.delivery.workspace.state !== "removed")
        run.delivery.workspace.state = "retained";
      for (const child of run.delivery.artifacts ?? [])
        if (child.state !== "removed") child.state = "retained";
    }
    for (const task of run.tasks ?? [])
      if (task.state === "running") task.state = "failed";
    for (const step of run.steps) {
      delete step.live;
      if (step.status === "running") step.status = "unknown";
    }
    // Startup runs before model sources load: no secret projection here. The
    // retained notice was sanitized when written; the additions are fixed text.
    let checkpointNote = "";
    const checkpointFile = this.retained(this.path(id, "checkpoints.json"));
    if (checkpointFile) {
      try {
        const raw = parseWireJson(
          checkpointFile.bytes.toString("utf8"),
          RECORD_BYTES,
        ) as { checkpoints?: CheckpointEntry[] };
        const entries = Array.isArray(raw?.checkpoints) ? raw.checkpoints : [];
        const confirmed = entries.filter((c) => c.status === "confirmed");
        const unconfirmed = entries.filter((c) => c.status === "intent");
        if (confirmed.length || unconfirmed.length) {
          const parts = [
            confirmed.length
              ? `Confirmed checkpoints: ${confirmed.length} (latest ${confirmed.at(-1)?.oid.slice(0, 12)})`
              : "",
            unconfirmed.length
              ? `Unconfirmed private ref intent(s): ${unconfirmed.map((u) => u.ref).join(", ")} (retained without adoption, replay or deletion)`
              : "",
          ].filter(Boolean);
          checkpointNote = parts.join("; ");
        }
      } catch {
        /* Unreadable checkpoint journal stays untouched. */
      }
    }
    // Only a recorded intent means the branch may have been touched: a run
    // that was still waiting its turn or verifying had moved nothing.
    let landingNote = "";
    let parsedLanding: Record<string, unknown> | undefined;
    const landingFile = this.retained(this.path(id, "landing.json"));
    if (landingFile !== undefined) {
      let landing: Record<string, unknown> | undefined;
      try {
        if (landingFile)
          landing = parseWireJson(
            landingFile.bytes.toString("utf8"),
            RECORD_BYTES,
          ) as Record<string, unknown>;
      } catch {
        /* Said below; the journal stays as it is. */
      }
      parsedLanding = landing;
      if (
        typeof landing?.branch !== "string" ||
        typeof landing.before !== "string" ||
        typeof landing.after !== "string"
      )
        landingNote = `The record of this run's landing could not be read: ${run.delivery?.binding.target.branch ?? "its target branch"} may or may not have been moved. Read the branch before acting; nothing is replayed.`;
      else if (landing.status === "carrying") {
        const backup = (landing.backup as { ref?: unknown } | undefined)?.ref;
        landingNote = `${landing.branch} was moved to ${landing.after.slice(0, 12)}, and the uncommitted changes in ${String(landing.worktree)} to files that landing changed were being carried over when Cadence stopped: a file that was not written back yet shows the delivered version. As they were before: ${String(backup)} (git show ${String(backup)}:<file> prints one; git stash apply --index ${String(backup)} puts them back once those files have no uncommitted changes).`;
      } else if (landing.status === "intent") {
        const backup = (landing.backup as { ref?: unknown } | undefined)?.ref;
        landingNote = `A landing had started: ${landing.branch} may already be at ${landing.after.slice(0, 12)} (it was at ${landing.before.slice(0, 12)}). Read the branch before acting; nothing is replayed.${typeof backup === "string" && typeof landing.worktree === "string" ? ` Uncommitted changes in ${landing.worktree} to files that landing changes were saved first and may have been set aside: they are in ${backup} (git stash apply --index ${backup}).` : ""}`;
      }
    }
    // When an interrupted rolling-wave Epic has verified completed wave
    // checkpoints (or a proven post-branch-move landing witness without WIP
    // write-back in flight), preserve those completed waves intact and settle
    // honestly as paused/completed without re-executing landed waves.
    const epicRecovery =
      landingFile === undefined || parsedLanding?.status === "abandoned"
        ? this.recoverEpicCheckpoints(id)
        : parsedLanding?.status === "intent" ||
            parsedLanding?.status === "confirmed"
          ? this.recoverEpicCheckpoints(id, parsedLanding, run.delivery)
          : undefined;
    if (epicRecovery) {
      run.status = epicRecovery.runStatus;
      run.phase = "finished";
      run.mergedCommit = epicRecovery.lastCheckpointCommit;
      run.epic = projectStoreEpic(this, epicRecovery.ledger);
      run.notice = diagnosticText(
        [run.notice, epicRecovery.notice, checkpointNote]
          .filter(Boolean)
          .join("\n"),
        2048,
      );
    } else {
      run.notice = diagnosticText(
        [run.notice, RESTARTED, landingNote, checkpointNote]
          .filter(Boolean)
          .join("\n"),
        2048,
      );
    }
    this.fitRecordBytes(run);
    this.write(path, run, file);
    const conversationId = run.execution?.version.conversation?.id;
    return conversationId ? { runId: id, conversationId } : undefined;
  }

  /** The journal is reused on each wave. A prior completed wave is not a
   * witness for the next one. Only fill the first gap, never replace a ref. */
  private recoverLanding(
    ledger: EpicLedgerV2,
    verifiedIndices: number[],
    landing: Record<string, unknown>,
    delivery: WorkflowRun["delivery"],
  ): boolean {
    const {
      branch,
      before,
      after,
      ownCommit,
      groupTip,
      milestoneId,
      attemptNo,
    } = landing;
    const target = localBranchRef(ledger.targetBranch);
    if (
      ledger.delivery !== "local-merge" ||
      (landing.runId !== undefined && landing.runId !== ledger.runId) ||
      (landing.epicId !== undefined && landing.epicId !== ledger.epicId) ||
      typeof branch !== "string" ||
      localBranchRef(branch) !== target ||
      (delivery &&
        (localBranchRef(delivery.binding.target.branch) !== target ||
          delivery.binding.target.repositoryIdentity !==
            repositoryIdentity(this.cwd).repositoryIdentity)) ||
      typeof before !== "string" ||
      !OBJECT.test(before) ||
      typeof ownCommit !== "string" ||
      !OBJECT.test(ownCommit) ||
      typeof groupTip !== "string" ||
      !OBJECT.test(groupTip) ||
      (after !== ownCommit && after !== groupTip) ||
      (landing.wipPending !== undefined && landing.wipPending !== false) ||
      (landing.backup !== undefined &&
        (landing.status !== "confirmed" || landing.wipPending !== false))
    ) {
      return false;
    }
    const index = ledger.waves.findIndex((w) => w.milestoneId === milestoneId);
    const wave = ledger.waves[index];
    if (
      !wave ||
      (landing.waveIndex !== undefined && landing.waveIndex !== index) ||
      wave.attemptNo === 0 ||
      wave.attemptNo !== attemptNo
    ) {
      return false;
    }
    if (index < verifiedIndices.length)
      return wave.checkpointCommit === ownCommit;
    if (
      index !== verifiedIndices.length ||
      index !== ledger.currentWave ||
      ledger.status !== "active" ||
      !ledger.activeExecutionId ||
      (landing.executionId !== undefined &&
        landing.executionId !== ledger.activeExecutionId) ||
      wave.status === "done" ||
      wave.status === "pending" ||
      wave.status === "paused" ||
      wave.checkpointCommit ||
      wave.checkpointRef
    ) {
      return false;
    }
    if (landing.members !== undefined) {
      const members = landing.members;
      if (
        !Array.isArray(members) ||
        members.at(-1)?.commit !== groupTip ||
        !members.some(
          (member) =>
            member?.runId === ledger.runId &&
            member.commit === ownCommit &&
            member.parent === before,
        )
      ) {
        return false;
      }
    }
    // A group leader records the group tip as `after`, followers record their
    // own commit. Prove the whole group landed, then pin only this member.
    const head = gitRead(this.cwd, [
      "show-ref",
      "--verify",
      "--hash",
      target,
    ]).trim();
    if (
      (head !== groupTip &&
        gitAnswer(this.cwd, ["merge-base", "--is-ancestor", groupTip, head]) ===
          null) ||
      (groupTip !== ownCommit &&
        gitAnswer(this.cwd, [
          "merge-base",
          "--is-ancestor",
          ownCommit,
          groupTip,
        ]) === null) ||
      gitRead(this.cwd, ["show", "-s", "--format=%P", ownCommit]).trim() !==
        before
    ) {
      return false;
    }
    const ref = epicCheckpointRef(ledger.epicId, index);
    const expected = `${ref} commit ${ownCommit}`;
    const observed = gitRead(this.cwd, checkpointQuery(ref)).trim();
    if (observed !== expected) {
      if (observed) return false;
      gitRead(this.cwd, [
        "update-ref",
        "--no-deref",
        ref,
        ownCommit,
        "0".repeat(ownCommit.length),
      ]);
      if (gitRead(this.cwd, checkpointQuery(ref)).trim() !== expected)
        return false;
    }
    wave.checkpointCommit = ownCommit;
    wave.checkpointRef = ref;
    verifiedIndices.push(index);
    ledger.sealedCandidate = null;
    if (delivery) {
      delivery.integration = {
        ...delivery.integration,
        status: "applied",
        before,
        after: ownCommit,
        reason: "",
      };
    }
    return true;
  }

  /** Inspect `runs/<id>/epic.json` during crash recovery and preserve a STRICT
   * contiguous prefix `0..k` of verified committed wave checkpoints (plus any
   * proven post-branch-move `landing.json` witness whose checkpoint pin was
   * interrupted) so the run resumes from `k+1` or completes cleanly if all
   * waves landed. */
  private recoverEpicCheckpoints(
    id: string,
    landing?: Record<string, unknown>,
    delivery?: WorkflowRun["delivery"],
  ):
    | {
        ledger: ReturnType<typeof decodeEpicLedger>;
        runStatus: WorkflowRun["status"];
        lastCheckpointCommit: string;
        notice: string;
      }
    | undefined {
    const epicPath = this.path(id, "epic.json");
    const epicSnap = this.retained(epicPath);
    if (!epicSnap) return undefined;
    let ledger: ReturnType<typeof decodeEpicLedger>;
    try {
      ledger = decodeEpicLedger(
        parseWireJson(epicSnap.bytes.toString("utf8"), RECORD_BYTES),
      );
    } catch {
      return undefined;
    }
    if (ledger.runId !== id || ledger.waves.some((wave, i) => wave.index !== i))
      return undefined;

    const verifiedIndices: number[] = [];
    try {
      const refs = new Set(
        gitRead(
          this.cwd,
          checkpointQuery(`refs/cadence/epics/${ledger.epicId}/wave-*`),
        ).split("\n"),
      );
      for (const wave of ledger.waves) {
        if (
          (wave.status !== "merged" && wave.status !== "done") ||
          !wave.checkpointCommit ||
          wave.checkpointRef !== epicCheckpointRef(ledger.epicId, wave.index) ||
          !refs.has(`${wave.checkpointRef} commit ${wave.checkpointCommit}`)
        ) {
          break;
        }
        verifiedIndices.push(wave.index);
      }
      if (landing) {
        if (isEpicLedgerV2(ledger)) {
          if (!this.recoverLanding(ledger, verifiedIndices, landing, delivery))
            return undefined;
        } else if (landing.status !== "confirmed") {
          return undefined;
        }
      }
    } catch (error) {
      // Missing Git objects, a competing pin or unreadable target is not proof.
      if (error instanceof ContractError) return undefined;
      throw error;
    }
    const lastIndex = verifiedIndices.at(-1);
    if (lastIndex === undefined) return undefined;
    const {
      checkpointCommit: lastVerifiedCommit,
      checkpointRef: lastVerifiedRef,
    } = ledger.waves[lastIndex];
    if (!lastVerifiedCommit || !lastVerifiedRef) return undefined;
    const nextWaveIndex = lastIndex + 1;
    const now = Date.now();

    if (isEpicLedgerV2(ledger)) {
      const updatedWaves: WaveSummaryV2[] = ledger.waves.map((wave) => {
        if (wave.index <= lastIndex) {
          return {
            ...wave,
            status: "done",
            settledAt: wave.settledAt ?? now,
          };
        }
        return {
          ...wave,
          status: "pending",
          baseCommit: lastVerifiedCommit,
          checkpointCommit: null,
          checkpointRef: null,
        };
      });

      if (nextWaveIndex < updatedWaves.length) {
        const nextWave = updatedWaves[nextWaveIndex];
        const pause = createPauseState({
          id: `pause-recover-w${nextWaveIndex}-${now.toString(36)}`,
          kind: "crash-recovery",
          reason: "owner-restarted",
          waveMilestoneId: nextWave.milestoneId,
          waveIndex: nextWaveIndex,
          summary: `Owner restarted mid-wave; preserved verified completed wave(s) [${verifiedIndices.join(", ")}] up to ${lastVerifiedCommit.slice(0, 12)}. Resume from wave ${nextWaveIndex}, rollback to wave ${lastIndex}, or abort.`,
          completedWaves: verifiedIndices,
          evidence: verifiedIndices.map(
            (idx) =>
              `${updatedWaves[idx].checkpointRef}=${updatedWaves[idx].checkpointCommit}`,
          ),
        });
        const recoveredLedger = decodeEpicLedgerV2({
          ...ledger,
          status: "paused",
          controlRevision: ledger.controlRevision + 1,
          activeExecutionId: null,
          currentWave: nextWaveIndex,
          waves: updatedWaves,
          pauseRequest: null,
          activePause: pause,
          updatedAt: now,
        });
        this.write(epicPath, recoveredLedger, epicSnap);
        return {
          ledger: recoveredLedger,
          runStatus: "paused",
          lastCheckpointCommit: lastVerifiedCommit,
          notice: `Interrupted mid-wave; preserved verified checkpoint(s) for wave(s) [${verifiedIndices.join(", ")}] (${lastVerifiedRef} @ ${lastVerifiedCommit.slice(0, 12)}). Run paused for resume (${pause.id}) or per-wave rollback.`,
        };
      }

      // All waves already have verified committed checkpoints -> settle COMPLETED (not paused!).
      const completedLedger = decodeEpicLedgerV2({
        ...ledger,
        status: "completed",
        controlRevision: ledger.controlRevision + 1,
        activeExecutionId: null,
        currentWave: updatedWaves.length,
        waves: updatedWaves,
        pauseRequest: null,
        activePause: null,
        sealedCandidate: null,
        updatedAt: now,
      });
      this.write(epicPath, completedLedger, epicSnap);
      return {
        ledger: completedLedger,
        runStatus: "completed",
        lastCheckpointCommit: lastVerifiedCommit,
        notice: `Recovered finalization after all wave checkpoints [${verifiedIndices.join(", ")}] were verified on ${ledger.targetBranch} (${lastVerifiedCommit.slice(0, 12)}).`,
      };
    }

    // Legacy cadence-epic/1 recovery (strict contiguous prefix + completed finalization fix).
    const updatedWaves: WaveRecord[] = ledger.waves.map((wave) => {
      if (wave.index <= lastIndex) {
        return {
          ...wave,
          status: "done",
          settledAt: wave.settledAt ?? now,
        };
      }
      const wasActive = [
        "planning",
        "executing",
        "integrating",
        "verifying",
      ].includes(wave.status);
      return {
        ...wave,
        status: wasActive ? "blocked" : wave.status,
        baseCommit: lastVerifiedCommit,
        checkpointCommit: null,
        checkpointRef: null,
        tasks: wave.tasks.map((t) =>
          t.state === "running" ? { ...t, state: "failed" as const } : t,
        ),
        ...(wave.agents
          ? {
              agents: wave.agents.map((agent) =>
                agent.status === "running"
                  ? { ...agent, status: "unknown" as const }
                  : agent,
              ),
            }
          : {}),
      };
    });

    if (nextWaveIndex < updatedWaves.length) {
      const breaker = createCircuitBreaker({
        id: `breaker-recover-w${nextWaveIndex}`,
        reason: "retry-limit",
        waveIndex: nextWaveIndex,
        summary: `Owner restarted mid-wave; preserved verified completed wave(s) [${verifiedIndices.join(", ")}] up to ${lastVerifiedCommit.slice(0, 12)}. Resume from wave ${nextWaveIndex}, rollback to wave ${lastIndex}, or abort.`,
        completedWaves: verifiedIndices,
        evidence: verifiedIndices.map(
          (idx) =>
            `${updatedWaves[idx].checkpointRef}=${updatedWaves[idx].checkpointCommit}`,
        ),
      });
      updatedWaves[nextWaveIndex] = {
        ...updatedWaves[nextWaveIndex],
        status: "blocked",
        breaker,
      };
      const recoveredLedger = decodeEpicLedger({
        ...ledger,
        status: "blocked",
        currentWave: nextWaveIndex,
        waves: updatedWaves,
        activeBreaker: breaker,
        updatedAt: now,
      });
      this.write(epicPath, recoveredLedger, epicSnap);
      return {
        ledger: recoveredLedger,
        runStatus: "paused",
        lastCheckpointCommit: lastVerifiedCommit,
        notice: `Interrupted mid-wave; preserved verified checkpoint(s) for wave(s) [${verifiedIndices.join(", ")}] (${lastVerifiedRef} @ ${lastVerifiedCommit.slice(0, 12)}). Run paused for resume (breaker ${breaker.id}) or per-wave rollback.`,
      };
    }

    // All waves already had verified committed checkpoints when interrupted -> settle COMPLETED.
    const completedLedger = decodeEpicLedger({
      ...ledger,
      status: "completed",
      currentWave: updatedWaves.length,
      waves: updatedWaves,
      activeBreaker: null,
      updatedAt: now,
    });
    this.write(epicPath, completedLedger, epicSnap);
    return {
      ledger: completedLedger,
      runStatus: "completed",
      lastCheckpointCommit: lastVerifiedCommit,
      notice: `Recovered finalization after all wave checkpoints [${verifiedIndices.join(", ")}] were verified on ${ledger.targetBranch} (${lastVerifiedCommit.slice(0, 12)}).`,
    };
  }

  /** Compact verbose settled-wave fields (evidence & acceptance detail) on a
   * projected Epic snapshot when state.json approaches RECORD_BYTES, without
   * mutating epic.json on disk or dropping checkpoints/verdicts/agent pointers. */
  private compactSettledEpic(
    epic: NonNullable<WorkflowRun["epic"]>,
  ): NonNullable<WorkflowRun["epic"]> {
    let latestDone = -1;
    for (const wave of epic.waves) {
      if (wave.status === "done" || wave.status === "merged")
        latestDone = Math.max(latestDone, wave.index);
    }
    return {
      ...epic,
      waves: epic.waves.map((wave) => {
        if (
          (wave.status !== "done" && wave.status !== "merged") ||
          wave.index === latestDone
        )
          return wave;
        return {
          ...wave,
          tasks: wave.tasks.map((task) => ({
            ...task,
            evidence: [],
            ...(task.acceptance
              ? {
                  acceptance: {
                    greenCriteria: {
                      description: clipBytes(
                        task.acceptance.greenCriteria.description,
                        160,
                      ),
                    },
                  },
                }
              : {}),
          })),
        };
      }),
    };
  }

  /** Clip step previews (and if still oversize, drop the advisory changed-file
   * summary while keeping its total count) so settlement/recovery never fail oversize. */
  private fitRecordBytes(run: WorkflowRun, secrets?: readonly string[]): void {
    try {
      canonicalJson(run, RECORD_BYTES);
      return;
    } catch {
      run.steps = run.steps.map((s) => ({
        ...s,
        text: clipBytes(s.text, 256),
        truncated: true,
      }));
      const note =
        "Run snapshot exceeded its bound; step previews were clipped.";
      run.notice = secrets
        ? diagnosticText(
            [clipBytes(run.notice, 1024), note].filter(Boolean).join("\n"),
            2048,
            secrets,
          )
        : diagnosticText(
            [clipBytes(run.notice, 1024), note].filter(Boolean).join("\n"),
            2048,
          );
    }
    try {
      canonicalJson(run, RECORD_BYTES);
    } catch {
      if (run.changedFiles?.length) {
        run.changedFilesTotal = Math.max(
          run.changedFilesTotal ?? 0,
          run.changedFiles.length,
        );
        run.changedFiles = [];
      }
    }
    try {
      canonicalJson(run, RECORD_BYTES);
    } catch {
      if (run.epic?.waves.length) {
        run.epic = this.compactSettledEpic(run.epic);
      }
    }
    if (
      run.phase === "finished" &&
      run.status !== "completed" &&
      run.status !== "paused"
    ) {
      try {
        canonicalJson(run, RECORD_BYTES);
      } catch {
        if (run.scope?.length) {
          const count = run.scope.length;
          delete run.scope;
          const note = `Scope list (${count} paths) exceeded snapshot budget and was omitted on terminal non-completed settlement.`;
          run.notice = secrets
            ? diagnosticText(
                [clipBytes(run.notice, 1024), note].filter(Boolean).join("\n"),
                2048,
                secrets,
              )
            : diagnosticText(
                [clipBytes(run.notice, 1024), note].filter(Boolean).join("\n"),
                2048,
              );
        }
      }
    }
  }

  current(allowStopping = false): void {
    this.o.owner.lease.assert();
    const healthy = allowStopping
      ? this.o.owner.state === "idle" || this.o.owner.state === "stopping"
      : this.o.owner.state === "idle";
    if (
      !healthy ||
      resolveWorkspace(this.o.coordination.store.root).root !== this.cwd
    )
      throw new ContractError("quarantine");
  }

  /** Free space only: neither the number of live runs nor retained history
   * refuses a new one. */
  floor(): void {
    const space = statfsSync(this.o.coordination.directory);
    if (space.bavail * space.bsize < LIMITS.freeSpaceFloorBytes)
      throw new ContractError("capacity");
  }

  /** Freeze the conversation model inherited by roles without an explicit binding.
   * Neither a new preference nor an .env edit changes an admitted run. */
  model(version: ChoiceVersion) {
    const execution = this.contexts.capture(version);
    if (!execution.model) throw new ContractError("stale");
    return execution.model;
  }

  cwdRelative(live: Live): string {
    return relative(this.cwd, live.execution.cwd);
  }

  executionCwd(live: Live, tree: string, cwdRelative?: string): string {
    if (live.execution.checkoutRoot !== this.cwd)
      throw new ContractError("stale");
    let cwd: string;
    try {
      cwd =
        cwdRelative !== undefined
          ? cwdRelative
            ? resolve(tree, cwdRelative)
            : tree
          : executionDirectory(live.execution, tree);
    } catch {
      throw new ContractError("stale");
    }
    if (!withinWorkspace(tree, cwd)) throw new ContractError("stale");
    // Git does not track empty/untracked directories. Recreate only their
    // empty location in an existing isolated tree, never copy source profiles
    // or recreate a missing user checkout/worktree root.
    if (tree !== this.cwd) {
      if (!safeDirectory(tree)) throw new ContractError("stale");
      safeDirectory(cwd, true);
    }
    if (realpathSync(cwd) !== cwd) throw new ContractError("stale");
    return cwd;
  }

  save(live: Live): void {
    // Count wall time once per observed run stage, not per concurrent worker.
    const now = live.run.diagnostics?.settledAt ?? Date.now();
    const stage =
      live.run.phase === "finished"
        ? "finished"
        : (live.run.stage ?? live.run.phase);
    live.metrics ??= {
      since: live.run.diagnostics?.acquiredAt ?? now,
      stage,
      stageMs: {},
      tools: 0,
      requests: 0,
      compactions: 0,
      checkMs: { baseline: 0, acceptance: 0, shell: 0 },
      retries: 0,
      transcriptWrites: 0,
    };
    const m = live.metrics;
    if (m.stage !== stage) {
      m.stageMs[m.stage] =
        (m.stageMs[m.stage] ?? 0) + Math.max(0, now - m.since);
      m.stage = stage;
      m.since = now;
    }
    if (!live.file) throw new ContractError("corrupt-selected");
    // v2 Epics NEVER bypass-write epic.json from store.save(); subagent telemetry
    // updates only `waves/<hash(milestoneId)>.json` and the state.json projection.
    let v1EpicAgentsChanged = false;
    if (live.epic) {
      if (isEpicLedgerV2(live.epic)) {
        if (
          live.waveDetail &&
          syncWaveDetailAgents(
            live.waveDetail,
            live.epic.currentWave,
            live.run.steps,
          )
        ) {
          // Persist waves/<hash>.json only when a child step settles (avoiding
          // double fsync on every intermediate telemetry save; live.run.epic still reflects it).
          const hasSettledChange = live.run.steps.some(
            (s) => s.childRunId && s.status !== "running",
          );
          if (hasSettledChange) {
            saveWaveDetail(this, live.run.id, live.waveDetail, live);
          }
          live.run.epic = projectStoreEpic(this, live.epic, { live });
        }
      } else {
        v1EpicAgentsChanged = syncEpicWaveAgents(live.epic, live.run.steps);
        if (v1EpicAgentsChanged) {
          live.epic.updatedAt = Date.now();
          live.run.epic = sanitizeEpicProjection(live.epic, this.o.secrets());
        }
      }
    }
    // Step `live` telemetry is purely in-memory progress; strip it from durable state.json.
    let persisted = live.run.steps.some((step) => step.live !== undefined)
      ? {
          ...live.run,
          steps: live.run.steps.map(({ live: _live, ...rest }) => rest),
        }
      : live.run;
    if (
      persisted.epic?.waves.length &&
      Buffer.byteLength(JSON.stringify(persisted)) > RECORD_BYTES - 16384
    ) {
      persisted = {
        ...persisted,
        epic: this.compactSettledEpic(persisted.epic),
      };
    }
    live.file = this.write(
      this.path(live.run.id, "state.json"),
      persisted,
      live.file,
    );
    if (live.epic && !isEpicLedgerV2(live.epic) && v1EpicAgentsChanged) {
      this.persist(epicLedgerPath(this, live.epic.runId), live.epic);
    }
    this.notifyChanged(live);
  }

  /** Notify attached workbench WS watchers after workflow state persists. */
  notifyChanged(live: Live): void {
    try {
      this.o.onWorkflowChanged?.({
        conversationId: live.execution.version.conversation?.id,
        runId: live.run.id,
        immediate: true,
      });
    } catch {
      /* Notification must never fail workflow persistence. */
    }
  }

  /** Notify attached workbench WS watchers after an in-memory subagent
   * transcript step changes (coalesced at 150ms by WorkbenchStreamHub). */
  notifyTranscript(live: Live, stepId: string, immediate = false): void {
    try {
      this.o.onWorkflowChanged?.({
        conversationId: live.execution.version.conversation?.id,
        runId: live.run.id,
        stepId,
        immediate,
        transcriptOnly: true,
      });
    } catch {
      /* Notification must never fail worker capture. */
    }
  }

  /** Persist closure checkpoints and terminal outcomes without losing them to
   * oversized previews. The caller, not this writer, decides terminality. */
  saveSettlement(live: Live): void {
    const cause = live.abort.signal.reason;
    if (live.abort.signal.aborted && cause?.source)
      live.run.notice = this.notice(
        live.run.notice,
        `${cause.source}: ${cause.reason} (${live.run.id})`,
      );
    this.fitRecordBytes(live.run, this.o.secrets());
    this.save(live);
  }

  assertRunning(live: Live): void {
    this.current();
    this.floor();
    // current() already resolved the canonical checkout. Most conversations
    // use that same cwd: do not spawn a second Git lookup at every worker,
    // check and publication boundary. Distinct conversation paths still need
    // their own fresh membership/identity check, even within one checkout.
    if (
      live.abort.signal.aborted ||
      live.pauseSignal?.signal.aborted ||
      (live.execution.cwd !== this.cwd &&
        (resolveWorkspace(live.execution.cwd).root !== this.cwd ||
          realpathSync(live.execution.cwd) !== live.execution.cwd))
    )
      throw new ContractError("stale");
  }

  /** Tier-3 protected settlement guard: verifies real owner lease and
   * non-quarantined state without letting `pause-now` or terminal `Cancel`
   * abort required post-branch-move witnesses or wave checkpoints. */
  assertOwnerForSettlement(_live: Live): void {
    this.current(true);
  }

  /** The run's current write scope: the agreement's, plus what revisions added. */
  recordDelivered(live: Live, committed: readonly string[]): void {
    live.delivered.clear();
    for (const path of committed) live.delivered.add(path);
  }

  scope(live: Live, p: WorkflowProposal): string[] {
    return [
      ...new Set([
        ...workflowWrites(p.plan),
        ...(live.run.scope ?? []),
        ...(live.knowledge.managed ? KNOWLEDGE_SCOPE : []),
      ]),
    ].sort();
  }

  stepPage(id: string, offset: number): WorkflowStep[] {
    return readWorkflowStepPage(this.files, this.root, id, offset);
  }

  findStep(run: WorkflowRun, id: string): WorkflowStep | undefined {
    const found = run.steps.find((s) => s.id === id);
    if (found || !(run.stepsBefore ?? 0)) return found;
    return findWorkflowStep(this.files, this.root, run, id);
  }

  private linkJournal(runId: string): ManagedLinkJournal {
    const filePath = this.path(runId, "managed-links.json");
    return {
      read: () => {
        const snap = this.files.read(filePath, RECORD_BYTES);
        if (!snap) return [];
        try {
          const parsed = parseWireJson(
            snap.bytes.toString("utf8"),
            RECORD_BYTES,
          ) as { links?: ManagedLinkRecord[] };
          return Array.isArray(parsed?.links) ? parsed.links : [];
        } catch {
          return [];
        }
      },
      write: (records) => {
        this.persist(filePath, { links: records });
      },
    };
  }

  async provisionLinks(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    placement: "candidate" | "worktree",
  ): Promise<void> {
    if (!live.delivery || !p.plan.links?.length) return;
    const temp = live.environment?.forWorkspace(cwd);
    if (!temp) throw new ContractError("unavailable");
    return provisionPrivateLinks(
      this.cwd,
      cwd,
      p.plan.links,
      placement,
      this.linkJournal(live.run.id),
      temp.TMPDIR,
    );
  }

  retainedLinks(runId: string, cwd: string) {
    return confirmedManagedLinkPaths(cwd, this.linkJournal(runId));
  }

  confirmedLinks(live: Live, cwd: string): string[] {
    if (!live.delivery || !live.proposal?.plan.links?.length) return [];
    return this.retainedLinks(live.run.id, cwd);
  }

  unlinkLinks(live: Live, cwd: string): void {
    if (!live.delivery || !live.proposal?.plan.links?.length) return;
    unlinkManagedLinks(cwd, this.linkJournal(live.run.id));
  }

  /** Preserve the sanitized agreement in the private Markdown report. */
  privateReportMarkdown(
    live: Live,
    plan: WorkflowPlan,
    changed: string[],
    merged = false,
    changedTotal?: number,
  ): string {
    const secrets = this.secrets();
    const continuation = readableContinuation(live.proposal?.continuation);
    return `${this.notesBody(live, plan, changed, merged, changedTotal)}${continuation ? `\n## Continuation\n\n${markdownLiteral(sanitizeText(continuation, secrets))}` : ""}\n## Plan\n\n${markdownLiteral(sanitizeText(readableWorkflowPlan(plan), secrets))}`;
  }

  /** Keep the live dispatch identity separate from its sanitized history projection. */
  recordProcess(live: Live, step: WorkflowStep, process: StepProcess): void {
    live.verification.stepProcess ??= new WeakMap();
    live.verification.stepProcess.set(step, process);
    try {
      this.keep(
        this.path(live.run.id, `results/${hash(step.id)}.process.json`),
        JSON.parse(
          sanitizeData({ stepId: step.id, ...process }, this.secrets()),
        ),
      );
    } catch {
      // Advisory metadata is unknown if storage or safe projection failed.
    }
  }

  /** Write process & delivery reports strictly inside private run storage
   * (`workflows-v1/runs/<id>/report.{json,md}`), never polluting the user repository. */
  writePrivateReport(
    live: Live,
    plan: WorkflowPlan | undefined,
    changed: string[],
    merged = false,
  ): void {
    const timing = live.run.diagnostics;
    const secrets = this.secrets();
    const cleanGoal = sanitizeText(plan?.goal ?? live.run.goal, secrets);
    const reportData = {
      runId: live.run.id,
      goal: cleanGoal,
      conversationModel: live.run.execution?.model ?? null,
      roleModels: live.run.roleModels ?? {},
      modelChanges: live.run.modelChanges ?? [],
      status: live.run.status ?? "running",
      phase: live.run.phase ?? "finished",
      merged,
      mergedCommit: live.run.mergedCommit ?? null,
      delivery: live.run.delivery
        ? {
            candidate: live.run.delivery.candidate,
            acceptance: live.run.delivery.acceptance,
            integration: live.run.delivery.integration.status,
            cleanup: live.run.delivery.cleanup.status,
          }
        : null,
      changed,
      ...(live.run.retained ? { retained: live.run.retained } : {}),
      ...(live.proposal?.continuation
        ? { continuation: live.proposal.continuation }
        : {}),
      verification: live.run.verification ?? null,
      baseline: live.routing.acceptance?.digest ?? null,
      outcomes: plan ? deliveryOutcomes(plan) : [],
      ...(live.metrics
        ? {
            activity: {
              stageMs: live.metrics.stageMs,
              toolStarts: live.metrics.tools,
              modelRequests: live.metrics.requests,
              compactionStarts: live.metrics.compactions,
              checkProcessMs: live.metrics.checkMs,
              retries: live.metrics.retries,
              transcriptWrites: live.metrics.transcriptWrites,
            },
          }
        : {}),
      timing: {
        acceptedAt: timing?.acceptedAt ?? null,
        acquiredAt: timing?.acquiredAt ?? null,
        settledAt: timing?.settledAt ?? null,
        elapsedMs:
          timing?.settledAt != null
            ? timing.settledAt - timing.acceptedAt
            : null,
      },
      // Enumerate archived pages and this tail once, by step id. Verification
      // points to existing steps, including shared gate receipts; never count a
      // second launch. Missing process/native fields on old records are unknown.
      stepIndex: {
        total: (live.run.stepsBefore ?? 0) + live.run.steps.length,
        archived: live.run.stepsBefore ?? 0,
        pageSize: MAX_STEPS / 2,
        pages: "pages/<offset>.json",
        current: "state.json",
        process: "results/<sha256(stepId)>.process.json",
        nativeResult: "results/<sha256(stepId)>.json",
      },
      steps: live.run.steps.map(reportStep),
      at: Date.now(),
    };
    const reportPath = this.path(live.run.id, "report.json");
    const bounded = boundChangedFiles(changed, secrets);
    if (!this.keep(reportPath, reportData)) {
      const compact = {
        ...reportData,
        changed: bounded.changedFiles,
        changedTotal: changed.length,
        changedTruncated: true,
      };
      if (!this.keep(reportPath, compact)) {
        this.keep(reportPath, {
          ...compact,
          changed: [],
          steps: [],
        });
      }
    }
    try {
      const mdPath = this.path(live.run.id, "report.md");
      let mdBody = plan
        ? this.privateReportMarkdown(live, plan, changed, merged)
        : `# Workflow research report\n\n${markdownLiteral(cleanGoal)}\n## Role model changes\n\n${markdownLiteral(JSON.stringify(reportData.modelChanges, null, 2))}`;
      if (Buffer.byteLength(mdBody, "utf8") > RECORD_BYTES) {
        mdBody = plan
          ? this.privateReportMarkdown(
              live,
              plan,
              bounded.changedFiles,
              merged,
              changed.length,
            )
          : mdBody;
        if (Buffer.byteLength(mdBody, "utf8") > RECORD_BYTES)
          mdBody = clipBytes(mdBody, RECORD_BYTES - 64);
      }
      const existing = this.files.read(mdPath, RECORD_BYTES);
      if (existing) this.files.replace(mdPath, existing, mdBody, RECORD_BYTES);
      else this.files.create(mdPath, mdBody, RECORD_BYTES);
    } catch {
      /* Advisory private Markdown report never fails a settled delivery. */
    }
    this.notifyChanged(live);
  }

  /** Pre-delivery notes body for private run reports. */
  private notesBody(
    live: Live,
    plan: WorkflowPlan,
    changed: string[],
    merged = false,
    changedTotal?: number,
  ): string {
    const delivery = merged
      ? "after the delivery landed on its target branch"
      : plan.delivery === "local-merge"
        ? "in private service storage (never committed into the user repository)"
        : "in private service storage for working-copy delivery";
    const changedSection =
      changedTotal !== undefined && changedTotal > changed.length
        ? `Showing ${changed.length} of ${changedTotal} changed files (truncated to fit private report budget).\n\n${changed.length ? markdownLiteral(changed.join("\n")) : "None listed.\n"}`
        : changed.length
          ? markdownLiteral(changed.join("\n"))
          : "None recorded.\n";
    return `# Workflow delivery report\n\nWritten ${delivery}.\nThis file is stored privately in Cadence service state; the owner retains the final run status, check outcomes and any merge commit.\n\n${(live.run.verification ? readableCheckAcceptance(live.run.verification) : "Final acceptance not yet recorded") + "."}\n\n## Role model changes\n\n${live.run.modelChanges?.length ? markdownLiteral(JSON.stringify(live.run.modelChanges, null, 2)) : "None."}\n\n## Reading the process record\n\nIn report.json, stepIndex locates every step page and the current tail.\nJoin each step by ID to its private process metadata and native result.\nThe owner verifies declared tests and repository checks against the exact candidate.\nEach acceptance record identifies the observed outcome and source.\nThe final verification references the exact steps.\nCount distinct step IDs, not evidence references.\nA spawn time records a launch; not-run is not a pass.\nMissing historical facts are unknown.\nNative result duration is separate from acceptedAt to settledAt in the run timing.\n\n## Steps recorded\n\n${live.run.stepsBefore ? `${live.run.stepsBefore} earlier steps are in the private step pages.\n\n` : ""}${live.run.steps.map((s) => `- ${s.kind} ${s.id}: ${stepDisplayState(s)}${s.model ? ` · ${modelLabel(s.model)}` : ""}${s.exitCode === null ? "" : ` (exit ${s.exitCode})`}`).join("\n") || "None recorded."}\n\n## Changed files\n\n${changedSection}`;
  }
  /** Removes untracked or ignored files created inside a private candidate
   * worktree during an aborted speculation (batch replay, failed group check,
   * or discarded merge), without touching pre-existing residue or owner-managed
   * dependency links. */
  async cleanAddedResidue(
    live: Live,
    cwd: string,
    baseline: ReadonlySet<string>,
  ): Promise<void> {
    const links = this.confirmedLinks(live, cwd);
    const now = await worktreeResidue(cwd);
    const protectedPaths = protectedAssets(live);
    for (const rel of now) {
      if (baseline.has(rel)) continue;
      const clean = rel.replace(/\/$/u, "");
      if (!clean || workflowCovers(links, clean)) continue;
      if (
        protectedPaths.some(
          (path) => path === clean || path.startsWith(`${clean}/`),
        )
      ) {
        const note = diagnosticText(
          `Declared asset residue retained in ${cwd}: ${clean}.`,
          1024,
          this.secrets(),
        );
        if (!live.notes.includes(note)) live.notes.push(note);
        continue;
      }
      const target = resolve(cwd, clean);
      const within = relative(cwd, target);
      if (!within || within.startsWith("..") || target === cwd) continue;
      const longTarget = toWindowsLongPath(target);
      const st = lstatSync(longTarget, { throwIfNoEntry: false });
      if (st?.isDirectory() && !st.isSymbolicLink()) {
        removeDirectoryTreeSafe(target, cwd);
      } else if (st) {
        retryWindowsFileOperation(() => rmSync(longTarget, { force: true }));
      }
      for (
        let dir = dirname(target);
        dir !== cwd && !relative(cwd, dir).startsWith("..");
        dir = dirname(dir)
      ) {
        try {
          rmdirSync(toWindowsLongPath(dir));
        } catch {
          break;
        }
      }
    }
  }
}
