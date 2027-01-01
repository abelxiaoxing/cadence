/** Shared types, phased live sub-states, constants, and pure helpers for workflow orchestration. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunResult } from "../../task-types.ts";
import {
  describeWorkerRuntime,
  type WorkerRuntime,
} from "../../worker-model.ts";
import { sanitizeData } from "../../worker-redaction.ts";
import type { CheckoutGate, CheckoutPermit } from "../checkout-gate.ts";
import { ContractError, parseWireJson } from "../contracts/core.ts";
import type {
  CircuitBreakerDecision,
  EpicLedger,
  GoalContract,
  SealedCandidateRecord,
  WaveDetailV2,
} from "../contracts/epic.ts";
import type { ExecutionContext } from "../contracts/models.ts";
import {
  type AcceptanceRecord,
  type WorkflowBuild,
  type WorkflowCheck,
  type WorkflowCheckTier,
  type WorkflowProposal,
  type WorkflowRun,
  type WorkflowStep,
  workflowBuildPaths,
  workflowCovers,
} from "../contracts/workflow.ts";
import type { ConversationContexts } from "../conversation-contexts.ts";
import type { ServiceCoordination } from "../coordination.ts";
import type { HostCapacity } from "../host-capacity.ts";
import type { QueueTurn } from "../merge-queue.ts";
import type { OwnerModelChoice } from "../model-choice.ts";
import type { OwnerModelContext } from "../model-context.ts";
import type { AcceptedWorkResult, ServiceOwner } from "../owner.ts";
import type { FileSnapshot } from "../private-files.ts";
import {
  RUN_ENVIRONMENT_POLICY,
  type RunEnvironment,
} from "../run-environment.ts";
import { UnacceptedWorkflowCommand } from "../workbench-send-refusal.ts";
import type { RecordedBaseline } from "../workflow-acceptance.ts";
import { ROUTE_PLAN_BYTES, type RoutePlan } from "../workflow-controller.ts";
import type { WorkflowDelivery } from "../workflow-delivery.ts";
import { gitText, WorkflowRefusal } from "../workflow-git.ts";
import type { WorkflowTranscript } from "../workflow-report.ts";
import type { ObservedSeed } from "../workflow-seed.ts";

export const runtimeSummary = (runtime: WorkerRuntime) =>
  `${describeWorkerRuntime(runtime)}\n${RUN_ENVIRONMENT_POLICY}`;

declare const __CADENCE_SERVICE_VERSION__: string;
declare const __CADENCE_SERVICE_SOURCE__: string;
export const OWNER_RUNTIME = Object.freeze({
  version:
    typeof __CADENCE_SERVICE_VERSION__ === "undefined"
      ? "source"
      : __CADENCE_SERVICE_VERSION__,
  build:
    typeof __CADENCE_SERVICE_SOURCE__ === "undefined"
      ? "unbundled"
      : __CADENCE_SERVICE_SOURCE__,
  entry: fileURLToPath(import.meta.url),
  pid: process.pid,
  node: process.versions.node,
  platform: process.platform,
  startedAt: Math.round(Date.now() - process.uptime() * 1000),
});

export const RECORD_BYTES = 384 * 1024;
/** Fallback evidence budget when a caller does not compute remaining prompt bytes. */
export const EVIDENCE_BYTES = 8192;
/** Total worker prompt wire ceiling (`prompt: text(prompt, 32768, true)`). */
export const PROMPT_BYTES = 32768;
export const MAX_STEPS = 256;
export const STEP_UNITS = 80;
/** How long a landing looks away from a branch that cannot take it just now
 * before looking again: doubling from the first to the most. There is no
 * deadline; only the branch becoming free or a cancellation ends the wait. */
export const LANDING_WAIT = { first: 2000, most: 30_000 } as const;
/** Brief settle wait before discarding a freshly verified group when the user
 * happened to save an overlapping file during the landing snapshot. */
export const SETTLE_DEBOUNCE_MS = 500;
/** How long after its run settled a backup of uncommitted changes is kept. */
export const WIP_BACKUP_MS = 30 * 24 * 60 * 60 * 1000;
/** A file larger than this is not read for the lines Git marked in it. */
export const CONFLICT_BYTES = 8 * 1024 * 1024;
export const IMPLEMENTATION_REPORT =
  "Call cadence_report alone with status completed or blocked and a concise summary.";
export const RESTARTED = "Run interrupted before finishing.";
export const FINAL_UNAVAILABLE =
  "The final message exceeded the retained transcript bound and was not retained.";

/** A path given to Git as exactly that path, never as a pattern. */
export const literal = (path: string) => `:(literal)${path}`;
export const pathList = (paths: readonly string[]) =>
  `${paths.slice(0, 32).join(", ")}${paths.length > 32 ? ` and ${paths.length - 32} more` : ""}`;

export const OBJECT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** The object a plumbing command printed, after whatever it warned about. */
export function objectId(result: RunResult): string {
  const oid = result.output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => OBJECT.test(line))
    .at(-1);
  if (!oid) throw new ContractError("unavailable");
  return oid;
}

export interface TreeEntry {
  mode: string;
  oid: string;
}

/** What a tree has at `path`; null when it has nothing there. */
export async function treeEntry(
  cwd: string,
  tree: string,
  path: string,
): Promise<TreeEntry | null> {
  const [entry] = (
    await gitText(cwd, ["ls-tree", "-z", tree, "--", path])
  ).split("\0");
  if (!entry) return null;
  const [mode, , oid] = entry.slice(0, entry.indexOf("\t")).split(" ");
  return { mode, oid };
}

/** The paths of a change that are source: not what a build writes. */
export const sources = (
  paths: readonly string[],
  builds: readonly WorkflowBuild[],
) => paths.filter((path) => !workflowCovers(workflowBuildPaths(builds), path));

export const gone = (branch: string) => `${branch} no longer exists`;

/** Sentinel text returned when a structured tool submission exceeded its byte bound. */
export const SUBMISSION_OVERSIZE =
  "Structured submission exceeded the allowed byte limit after sanitization.";

/** The sanitized text of a readonly structured role's tool submission, or an
 * empty text when none arrived; the caller's objection names the missing call. */
export function structuredSubmission(
  recorder: WorkflowTranscript,
  secrets: readonly string[],
): string {
  const submitted = recorder.submission("cadence_route");
  if (submitted === undefined) return "";
  const limit = ROUTE_PLAN_BYTES;
  try {
    // Decode before sanitizing values: escaped provider/owner literals must
    // not reappear when the submission is decoded again by its consumer.
    // sanitizeData returns the canonical sanitized JSON text itself.
    const sanitized = sanitizeData(parseWireJson(submitted, limit), secrets);
    if (Buffer.byteLength(sanitized) > limit) return SUBMISSION_OVERSIZE;
    return sanitized;
  } catch (error) {
    if (error instanceof ContractError && error.code === "oversize")
      return SUBMISSION_OVERSIZE;
    return "";
  }
}

/** Preserve arbitrary agreement/path text without interpreting it as Markdown. */
export function markdownLiteral(body: string): string {
  let width = 3;
  for (const match of body.matchAll(/`+/gu))
    width = Math.max(width, match[0].length + 1);
  const fence = "`".repeat(width);
  return `${fence}text\n${body}${body.endsWith("\n") ? "" : "\n"}${fence}\n`;
}

/** UTF-8 byte clip that never leaves a partial code point. */
export function clipBytes(value: string, maximum: number): string {
  if (Buffer.byteLength(value) <= maximum) return value;
  return Buffer.from(value)
    .subarray(0, maximum)
    .toString("utf8")
    .replace(/\uFFFD+$/u, "");
}

/** Materialize the verbatim authoritative GoalContract spec into the run's
 * owner-managed temporary directory (outside Git, auto-cleaned on settlement)
 * so workers can read the complete file via `read` whenever combined prompt
 * budgets cannot hold the full specification inline. */
export function materializeContractSpecFile(
  live: Live,
  cwd: string,
  contract: GoalContract | undefined,
): string | undefined {
  const spec = contract?.spec;
  if (!contract || !spec?.trim() || !live.environment) return undefined;
  try {
    const tmpDir = live.environment.forWorkspace(cwd).TMPDIR;
    const filePath = join(
      tmpDir,
      `cadence-contract-spec-${contract.contractDigest.slice(0, 12)}.md`,
    );
    writeFileSync(filePath, spec, { encoding: "utf8", mode: 0o600 });
    return filePath;
  } catch {
    return undefined;
  }
}

/** True when a host command ran to a real process exit code (0 or nonzero),
 * rather than timing out, being canceled, failing to spawn, or closing unknown. */
export const settledExit = (result: RunResult): boolean =>
  result.closed &&
  result.exitCode !== null &&
  (result.outcome === "completed" || result.outcome === "failed");

export function describeError(error: unknown): string {
  return error instanceof WorkflowRefusal
    ? `${error.code}: ${error.detail}`
    : error instanceof ContractError
      ? error.code
      : error instanceof Error
        ? error.message
        : "Workflow failed";
}

/** Options passed to `HostCapacity.run` for exclusive barriers and named FIFO resource locks. */
export interface HostCapacityRunOptions {
  exclusive?: boolean;
  resourceLock?: string;
}

/** Pending circuit-breaker resolution signal for an in-place paused rolling-wave run. */
export interface EpicBreakerResolution {
  breakerId: string;
  decision: CircuitBreakerDecision;
  note?: string;
  commandId: string;
}

export interface WorkflowOptions {
  roleConfig?: string;
  agentDir?: string;
  contexts?: ConversationContexts;
  coordination: ServiceCoordination;
  owner: ServiceOwner;
  models: OwnerModelContext;
  choice: OwnerModelChoice;
  gate: CheckoutGate;
  cwd: string;
  checkEnvironment?: Readonly<NodeJS.ProcessEnv>;
  /** Admission of shell steps by what the host can take; defaults to its own. */
  hostCapacity?: HostCapacity;
  /** Optional parallel assignment cap (overrides default when configured via .cadence/config.json). */
  maxParallel?: number;
  /** Optional dirty notification fired after workflow state, report, or live
   * transcript updates. */
  onWorkflowChanged?(change?: {
    conversationId?: string;
    runId?: string;
    stepId?: string;
    immediate?: boolean;
    transcriptOnly?: boolean;
  }): void;
  secrets(): readonly string[];
}

/** Settled work summary carried forward to dependent Engineers so
 * the implementation owner's context continues cleanly without reviving exited
 * processes or replaying commands. */
export interface OwnerWorkEntry {
  taskId: string;
  title: string;
  summary: string;
  files: string[];
  stepId: string;
}

/** Route planning and parallel assignment ownership state. */

export interface RoutingState {
  acceptance?: RecordedBaseline;
  planned?: RoutePlan;
  /** Compact settled work summaries from implementation/repair steps (persisted
   * to owner-context.json) for continuable owner context across direct repairs. */
  ownerContext?: OwnerWorkEntry[];
}

/** Private step joins. Check evidence and later findings are not launch reasons. */
export interface StepProcess {
  /** Identifies the original member and exact frozen obligation, including on a group tip. */
  required?: string;
  /** Dispatch records intent. Only a validated adapter result earns obligations. */
  batchFiles?: readonly string[];
  obligations?: readonly string[];
  witness?: ReturnType<typeof import("./batch.ts").validateWitness>;
  purpose: "shell" | "baseline" | "acceptance";
  revision: number | null;
  candidate: string | null;
  tier?: WorkflowCheckTier;
  /** Owner execution and fixed-input identity, independent of step labels. */
  binding?: string;
  skipped?: {
    reason: "fast-failure" | "check-failure";
    steps: string[];
  };
}

/** Verification, adaptive recovery, and acceptance state. */
export interface VerificationState {
  integrationRepair?: boolean;
  conflictRepair?: boolean;
  /** Keyed by the same object used during dispatch and verdict; paging releases it. */
  stepProcess?: WeakMap<WorkflowStep, StepProcess>;
  /** The last candidate that passed its fixed checks, with the base it
   * was sealed on and that evidence: what the task branch gets when nothing
   * can be landed. */
  accepted?: { candidate: string; base: string; record: AcceptanceRecord };
}

/** Project knowledge eligibility. */
export interface KnowledgeState {
  /** This delivery maintains the project's knowledge store. */
  managed?: boolean;
}

/** An unfinished replay onto the target branch's head that Git could not finish. */
interface MergeState {
  sealed: string;
  base: string;
  frontier: string;
  paths: string[];
  markers: Map<string, string[]>;
}

/** Branch replay, merge queue, conflict reconciliation and group landing. */
export interface LandingState {
  modelLocked?: boolean;
  /** How many deliveries had landed on this run's target branch when it took
   * its baseline. */
  landed?: number;
  /** Rule changes invalidate handoff evidence and constrain grouped landings. */
  rules?: { from: string; to: string; paths: string[] };
  merging?: MergeState;
  /** Replay invalidated fixed inputs. Verify the restored seal only, never land it. */
  branchOnly?: string;
  /** Files Git could not merge that a worker reconciled. */
  reconciled?: Set<string>;
  /** This run's place in its target branch's landing order. */
  ticket?: number;
  /** Held while this run is the one landing on its target branch. */
  turn?: QueueTurn<Offer, Taken>;
  /** The deliveries this run is landing in one go, its own first, with the
   * evidence each is accepted on once the last of them is verified. */
  together?: { members: Member[]; records: Map<string, AcceptanceRecord> };
}

/** Explicit effective execution agreement bound to the currently running wave,
 * decoupling the in-flight wave (e.g. R1 resumed seal) from the Epic's latest
 * committed revision (e.g. R2 for subsequent waves). */
export interface ActiveWaveAgreement {
  revision: number;
  agreementDigest: string;
  contractDigest: string;
  proposal: WorkflowProposal;
  contract: GoalContract;
}

/** In-memory live run state partitioned by lifecycle stage. */
export interface Live {
  finishing?: boolean;
  /** Monotonic identity of this active execution slice (distinguishes resume
   * slices on the same runId/epoch for stale-tab cancel/pause protection). */
  executionId?: string;
  /** Original command (including rollback via Resume), never the synthetic execution request. */
  rollback?: {
    commandId: string;
    requestDigest: string;
    expectedControlRevision?: number;
    priorStatus: WorkflowRun["status"];
  };
  /** Effective agreement bound to the active wave (v2 R1/R2 coexistence). */
  activeAgreement?: ActiveWaveAgreement;
  /** Wave-level immediate pause signal (Phase 4 pause-now; distinct from terminal live.abort). */
  pauseSignal?: AbortController;
  /** Combined Tier-1 dispatch signal (`AbortSignal.any([abort, pauseSignal])`). */
  dispatchSignal?: AbortSignal;
  /** In-memory cache of the active wave's v2 detail file (`waves/<hash>.json`). */
  waveDetail?: WaveDetailV2;
  /** In-memory cache of the most recently completed wave's v2 detail (avoids disk re-reads in projectStoreEpic). */
  latestDoneWaveDetail?: WaveDetailV2;
  /** Unflushed USD cost delta accumulated during the active wave, merged monotonically into `epic.json` at wave boundaries. */
  pendingCostUsd?: number;
  /** Optional user resume note attached to the current resumed wave (context only). */
  resumeNote?: { action: CircuitBreakerDecision; note: string };
  /** Wave index explicitly authorized for a one-wave budget/wave-cap override
   * (set ONLY when resuming a `breaker` pause with reason `budget-or-wave-cap`). */
  capOverrideWaveIndex?: number;
  transcripts?: Map<string, import("../contracts/workbench.ts").ChatTurn>;
  metrics?: {
    since: number;
    stage: string;
    stageMs: Record<string, number>;
    tools: number;
    requests: number;
    compactions: number;
    checkMs: Record<StepProcess["purpose"], number>;
    retries: number;
    transcriptWrites: number;
  };
  readonly runtime: WorkerRuntime;
  readonly execution: ExecutionContext;
  readonly run: WorkflowRun;
  readonly abort: AbortController;
  readonly original: Promise<AcceptedWorkResult>;
  readonly proposal?: WorkflowProposal;
  /** Bound continuation seed from a retained failed/canceled local-merge run. */
  readonly seed?: ObservedSeed;
  /** An explicitly resumed private seal, never the old worktree or its receipts. */
  resumeCandidate?: {
    oid: string;
    base: string;
    scope: string[];
    route?: RoutePlan;
    /** Immutable v2 seal payload loaded from `waves/seal-*.json`. */
    seal?: SealedCandidateRecord;
  };
  workingCopyDelta?: () => Promise<string[]>;
  /** Identity of the declared targets at admission (working copy only). */
  readonly declared?: string;
  readonly delivered: Set<string>;
  readonly notes: string[];
  file?: FileSnapshot;
  delivery?: WorkflowDelivery;
  /** Held only while this run writes the user's checkout. */
  barrier?: CheckoutPermit;
  /** Created only for admitted delivery, never mode entry/planning/research. */
  environment?: RunEnvironment;
  /** Live rolling-wave Epic ledger when the run executes under the Epic orchestrator. */
  epic?: EpicLedger;
  /** In-memory waiter resolved by `workflow-resume` when the run is paused at a circuit breaker. */
  epicPause?: {
    breakerId: string;
    resolve(decision: EpicBreakerResolution): void;
    reject(error: Error): void;
  };
  readonly routing: RoutingState;
  readonly verification: VerificationState;
  readonly knowledge: KnowledgeState;
  readonly landing: LandingState;
}

/** `git` fails the step on a nonzero exit; `attempt` returns the result for a
 * command whose exit code is itself the answer (a pick that may conflict). */
export type GitStepBody<T> = (
  git: GitCommand,
  attempt: (args: string[]) => Promise<RunResult>,
) => Promise<T>;

/** `index`: a private index file to work on instead of the worktree's own. */
export type GitCommand = (
  args: string[],
  options?: { index?: string },
) => Promise<RunResult>;

/** A delivery waiting to land, as it offers itself to whoever lands first. */
export interface Offer {
  live: Live;
  proposal: WorkflowProposal;
}

/** One delivery of a group that lands together: its own commit, on the one
 * before it in the group. */
export interface Member extends Offer {
  commit: string;
  parent: string;
  scope: string[];
}

/** What was done for a run that another run took along and landed. */
export interface Taken {
  commit: string;
  parent: string;
  acceptance: AcceptanceRecord;
  /** How many deliveries landed together, this one included. */
  size: number;
}

/** One attempt to put the accepted candidate on its target branch. */
export type LandingOutcome =
  | { kind: "landed" | "moved" }
  | { kind: "wait"; reason: string }
  /** Text the landing and the user's uncommitted changes both changed: a
   * worker reconciles it before the landing is tried again. */
  | { kind: "reconcile"; request: Reconciliation };

export type MoveResult = "landed" | "moved" | { refused: string };

/** Uncommitted changes of the worktree that has the target branch checked
 * out, to be reconciled with the commit about to land there. `key` names the
 * exact inputs, so a result is used only for the state it was made for. */
export interface Reconciliation {
  key: string;
  worktree: string;
  /** The uncommitted state of the files concerned, as a commit on the
   * branch's head. */
  wip: string;
  candidate: string;
  paths: string[];
}

/** What a worker made of those files: the blob of each, and whether every
 * line Git marked in it is gone. */
export interface Reconciled {
  key: string;
  files: Map<string, { oid: string; settled: boolean }>;
}

/** Check paired with the checkout-relative directory its command runs in. */
export type ExecutableCheck = WorkflowCheck & {
  cwdRelative?: string;
};

export type LandingSync = NonNullable<
  NonNullable<WorkflowRun["delivery"]>["integration"]["sync"]
>;

/** What a sibling delivery landed on a branch, and how its own agreement
 * checks that. */
export interface Landed {
  commit: string;
  paths: string[];
  /** Retain every fixed obligation until the last overlapping run settles. */
  member: Offer;
}

export { UnacceptedWorkflowCommand };

/** A worker whose model request failed for good. Its step and native result
 * are already recorded; neither delivery nor research renews its budget. */
export class ModelRequestFailure extends Error {
  constructor(
    readonly result: RunResult,
    readonly step: WorkflowStep,
    message: string,
  ) {
    super(message);
  }
}

/** The verified candidate cannot be put on its target branch, for a reason no
 * repair of the candidate changes. */
export class Unlandable extends Error {}

export class WorkflowFailure extends Error {
  constructor(
    readonly outcome: RunResult["outcome"],
    message: string,
    /** The recorded step this failure settled, when one did. */
    readonly step?: string,
  ) {
    super(message);
  }
}

/** Tier-1 dispatch abort signal: fires on EITHER terminal `live.abort` OR
 * wave-level `live.pauseSignal`. Never used for uninterruptible Git updates or
 * protected post-move settlement. */
export function dispatchSignal(live: Live): AbortSignal {
  return live.dispatchSignal ?? live.abort.signal;
}

/** True when wave-level immediate pause (`pause-now`) has been signaled. */
export function isPauseNowAborted(live: Live): boolean {
  return Boolean(live.pauseSignal?.signal.aborted);
}

/** True when EITHER terminal cancel/stop OR wave-level `pause-now` has been signaled. */
export function isDispatchAborted(live: Live): boolean {
  return live.abort.signal.aborted || Boolean(live.pauseSignal?.signal.aborted);
}
