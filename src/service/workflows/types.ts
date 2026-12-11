/** Shared types, phased live sub-states, constants, and pure helpers for workflow orchestration. */
import { fileURLToPath } from "node:url";
import type { RunResult } from "../../task-types.ts";
import {
  describeWorkerRuntime,
  type WorkerRuntime,
} from "../../worker-model.ts";
import { sanitizeData } from "../../worker-redaction.ts";
import type { CheckoutGate, CheckoutPermit } from "../checkout-gate.ts";
import { ContractError, parseWireJson } from "../contracts/core.ts";
import type { ExecutionContext } from "../contracts/models.ts";
import {
  type AcceptanceRecord,
  type WorkflowBuild,
  type WorkflowCheck,
  type WorkflowProposal,
  type WorkflowReading,
  type WorkflowRun,
  type WorkflowStep,
  type WorkflowTask,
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
import type { RequiredProbe, runnerInputs } from "../workflow-acceptance.ts";
import {
  RECOVERY_BYTES,
  type RecoveryRoute,
  ROUTE_PLAN_BYTES,
  type VerificationGate,
} from "../workflow-controller.ts";
import type { WorkflowDelivery } from "../workflow-delivery.ts";
import type { EvidenceLedger } from "../workflow-evidence.ts";
import { gitText, WorkflowRefusal } from "../workflow-git.ts";
import type { WorkflowTranscript } from "../workflow-report.ts";
import type {
  ReviewLedger,
  ReviewRoundOutcome,
} from "../workflow-review-ledger.ts";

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
/** Proposed lessons one delivery keeps for its curator. */
export const LESSONS = 32;
export const IMPLEMENTATION_REPORT = `After the assigned work, call cadence_report with status completed, partial (useful outputs with remaining work), or blocked (a concrete unmet prerequisite) and a concrete summary of actual work and remaining gaps. Optionally include observations (factual pointers mapping each acceptance item to exact code/test refs and callers/inputs that would invalidate them; never approval conclusions). Its optional lessons are for what this work taught that the code does not show and a later worker here would have to rediscover; usually there is none. Then give a short final answer. The report is not passing check evidence; the owner verifies the candidate with real checks. Never claim completion just because a tool exited zero.`;

export const RESTARTED =
  "Interrupted: Cadence stopped before this run finished (machine restart, crash or automatic recovery). Nothing was replayed; its worktrees and any partial edits are kept for inspection. Start it again to continue.";
export const FINAL_UNAVAILABLE =
  "The final message exceeded the retained transcript bound and was not retained.";

/** A path given to Git as exactly that path, never as a pattern. */
export const literal = (path: string) => `:(literal)${path}`;
export const pathList = (paths: readonly string[]) =>
  `${paths.slice(0, 32).join(", ")}${paths.length > 32 ? ` and ${paths.length - 32} more` : ""}`;

export function outsideScopeGuidance(detachedChild: boolean): string {
  return detachedChild
    ? "Bring a needed path owned by no running or completed sibling into the write scope (level replan); to restore an unneeded or sibling-owned path back to HEAD (or delete it if untracked), list that exact path in scope (level replan) AND include a work item that restores it to HEAD without keeping edits."
    : "Bring each needed path into the write scope (level replan): keep valid edits when the goal needs them (and if those edits already cover a queued downstream assignment, drop or update that queued assignment via route instead of discarding verified work); otherwise give a work item that restores unneeded edits.";
}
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

/** What each recovery level means while a replay is unfinished; said with the
 * failure, so that whoever decides knows what its choice does. */
export const mergeLevels = (branch: string, sealed: string) =>
  `Level "repair" reconciles those paths in place, in the worktree as it is. Level "replan" or "deviate" gives this merge up: the worktree is put back on ${branch}'s head without this delivery's change, and the work items do that change again there, with the earlier result readable as commit ${sealed}.`;

export const gone = (branch: string) => `${branch} no longer exists`;

/** Sentinel text returned when a structured tool submission exceeded its byte bound. */
export const SUBMISSION_OVERSIZE =
  "Structured submission exceeded the allowed byte limit after sanitization.";

/** The sanitized text of a readonly structured role's tool submission, or an
 * empty text when none arrived; the caller's objection names the missing call. */
export function structuredSubmission(
  recorder: WorkflowTranscript,
  kind: "planning" | "diagnosis",
  secrets: readonly string[],
): string {
  const submitted = recorder.submission(
    kind === "planning" ? "cadence_route" : "cadence_recovery",
  );
  if (submitted === undefined) return "";
  const limit = kind === "planning" ? ROUTE_PLAN_BYTES : RECOVERY_BYTES;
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

export interface WorkflowOptions {
  roleConfig?: string;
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
  secrets(): readonly string[];
}

/** Settled work summary carried forward to direct repairs and diagnosis so
 * the implementation owner's context continues cleanly without reviving exited
 * processes or replaying commands. */
export interface OwnerWorkEntry {
  taskId: string;
  title: string;
  summary: string;
  files: string[];
  stepId: string;
}

/** Stage 2-3 route planning and parallel assignment ownership state. */

export interface RoutingState {
  acceptance?: {
    probes: RequiredProbe[];
    runner: ReturnType<typeof runnerInputs>;
    inputs: Record<string, string>;
    digest: string;
  };
  /** Stage 2 planned route for V5 agreements (persisted to route.json). */
  planned?: {
    tasks: WorkflowTask[];
    required?: RequiredProbe[];
    supportingReads: WorkflowReading[];
    documents: string[];
  };
  /** The current route while assignments are scheduled: the agreement's, as
   * plan revisions left them. `revise` applies a recorded revision. */
  route?: {
    tasks: WorkflowTask[];
    revise(route: RecoveryRoute, revision: number): string;
  };
  /** Write paths each running assignment owns, by its working tree. */
  owned?: Map<string, string[]>;
  /** Route targets this delivery's workers were given, for the usage record. */
  routed?: Set<string>;
  /** Compact settled work summaries from implementation/repair steps (persisted
   * to owner-context.json) for continuable owner context across direct repairs. */
  ownerContext?: OwnerWorkEntry[];
}

/** Stage 5 passing check evidence on exact C0, reusable in Stage 6 only on strict zero-edit learn(). */
export interface C0CheckEvidence {
  /** Missing provenance is never reusable. */
  base?: string;
  candidate: string;
  tree: string;
  source: string;
  revision: number;
  scope: string[];
  steps: WorkflowStep[];
  /** How many checks that round was to run: the agreement's and those of
   * siblings that landed on the same files. */
  expected: number;
  waived: Set<string>;
}

/** Private step joins. Check evidence and later findings are not launch reasons. */
export interface StepProcess {
  /** Identifies the original member and exact frozen obligation, including on a group tip. */
  required?: string;
  purpose:
    | "shell"
    | "baseline"
    | "acceptance"
    | "repair"
    | "diagnosis"
    | "final-review"
    | "pre-review"
    | "recurrence-review"
    | "combined-pre-review";
  revision: number | null;
  candidate: string | null;
  tier?: "fast" | "heavy";
  /** Recovery steps cite the failure; post-repair gates cite the rejected review. */
  triggerSteps?: string[];
  sources?: string[];
  /** All evidence supplied with the failure, not necessarily failing or causal. */
  failureEvidence?: string[];
  offeredAudits?: ReturnType<ReviewLedger["pendingAudits"]>;
  floor?: string;
  evidence?: { checks: string[]; reusedC0: boolean };
  skipped?: {
    reason: "fast-failure" | "check-failure" | "feedback-gate";
    steps: string[];
  };
  /** Explicit sources actually named in the verdict (not dispatch reasons). */
  findingSources?: string[];
  observation?: ReviewRoundOutcome["observation"];
}

/** Stage 4-5 verification, review ledger, adaptive recovery, and acceptance state. */
export interface VerificationState {
  gates?: Map<string, VerificationGate>;
  /** Keyed by the same object used during dispatch and verdict; paging releases it. */
  stepProcess?: WeakMap<WorkflowStep, StepProcess>;
  c0Checks?: C0CheckEvidence;
  /** In-process only; a later recovery revision may change obligations even on the same tree. */
  verifiedRevision?: number;
  /** Behavior-family review ledger, persisted privately in review-ledger.json. */
  reviewLedger?: ReviewLedger;
  /** Structured evidence handoff ledger, persisted privately in evidence.json. */
  evidenceLedger?: EvidenceLedger;
  /** Retained automatic counterexamples labelled by issue ID, not an explicit source. */
  unclassifiedEvidence?: Set<string>;
  /** Observed check durations in this run, keyed by checkTimingKey(command). */
  checkDurations?: Map<string, number>;
  /** Candidate OID reviewed in the previous round, bound as deltaBase on R2+. */
  lastReviewedCandidate?: string;
  /** Behavior families targeted by the active verification repair/replan. */
  pendingReviewFamilies?: string[];
  /** One-shot input to verification on re-entry from a completed review repair.
   * `candidate` is the REJECTED candidate, never evidence on the next candidate. */
  completedReviewRepair?: ReturnType<ReviewLedger["markRepaired"]> & {
    cwd: string;
    revision: number;
  };
  /** Owed independent feedback, not evidence. May outlive a failed fast check
   * and its check-only recovery revision until a sealed candidate reaches review. */
  pendingRecheck?: VerificationState["completedReviewRepair"];
  /** Items marked by Stage 4 code pre-review as awaiting real browser verification. */
  pendingBrowser?: string[];
  /** Non-build source file edit counts across repairs (advisory churn warning only). */
  touchedFiles?: Map<string, number>;
  /** POSIX process-group settlement confirmation for timed-out check steps. */
  groupSettled?: Map<string, boolean>;
  /** The last candidate that passed its checks and review, with the base it
   * was sealed on and that evidence: what the task branch gets when nothing
   * can be landed. */
  accepted?: { candidate: string; base: string; record: AcceptanceRecord };
}

/** Stage 6 knowledge maintenance state and collected worker lessons. */
export interface KnowledgeState {
  /** This delivery maintains the project's knowledge store. */
  managed?: boolean;
  done?: boolean;
  /** True if the shell-free knowledge worker started any non-readonly tool. */
  wrote?: boolean;
  /** What workers proposed as worth knowing next time; unverified. */
  lessons?: { from: string; text: string }[];
}

/** An unfinished replay onto the target branch's head that Git could not finish. */
interface MergeState {
  sealed: string;
  base: string;
  frontier: string;
  paths: string[];
  markers: Map<string, string[]>;
  /** Paths a decision, not a marker, settles: staged as they are found once
   * its work is done. */
  handed: string[];
  discard?: boolean;
}

/** Stage 7 branch replay, merge queue, conflict reconciliation, and group landing state. */
export interface LandingState {
  modelLocked?: boolean;
  /** How many deliveries had landed on this run's target branch when it took
   * its baseline. */
  landed?: number;
  /** Project rule files the target branch changed while this run worked, and
   * the range that changed them: every later review judges the candidate
   * against their current text. */
  rules?: { from: string; to: string; paths: string[] };
  merging?: MergeState;
  /** Files Git could not merge that a worker reconciled; every later review
   * is pointed at them. */
  reconciled?: Set<string>;
  /** This run's place in its target branch's landing order. */
  ticket?: number;
  /** Held while this run is the one landing on its target branch. */
  turn?: QueueTurn<Offer, Taken>;
  /** The deliveries this run is landing in one go, its own first, with the
   * evidence each is accepted on once the last of them is verified. */
  together?: { members: Member[]; records: Map<string, AcceptanceRecord> };
}

/** In-memory live run state partitioned by lifecycle stage. */
export interface Live {
  finishing?: boolean;
  readonly runtime: WorkerRuntime;
  readonly execution: ExecutionContext;
  readonly run: WorkflowRun;
  readonly abort: AbortController;
  readonly original: Promise<AcceptedWorkResult>;
  readonly proposal?: WorkflowProposal;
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
  readonly routing: RoutingState;
  readonly verification: VerificationState;
  readonly knowledge: KnowledgeState;
  readonly landing: LandingState;
}

export type Verdict = "approved" | "rejected" | "unparseable";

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
  checks: WorkflowCheck[];
  /** Directory relative to the checkout root where `checks` were approved to run. */
  cwdRelative: string;
}

export interface VerificationOptions {
  tiers?: readonly ("fast" | "heavy")[];
  preReview?: boolean;
  reuseC0?: C0CheckEvidence;
}

export { UnacceptedWorkflowCommand };

/** A worker whose model request failed for good. Its step and native result
 * are already recorded; a delivery ends on it, a research run asks again. */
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
