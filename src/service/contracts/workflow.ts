/** Conversation workflow DTOs. Plans are data; only fresh user confirmation admits execution. */
import {
  decodeImageModelSelector,
  type ImageModelSelector,
  PLAN_OUTCOME_INPUT,
} from "../../worker-public.ts";
import {
  bool,
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  integer,
  list,
  nullable,
  oneOf,
  text,
  utf8Bytes,
} from "./core.ts";
import { decodeModelSelector, type ModelSelector } from "./domain.ts";
import {
  type AcceptanceSpec,
  AMENDMENT_DECISIONS,
  type AmendmentDecision,
  type AmendmentOperation,
  buildGoalContract,
  CIRCUIT_BREAKER_DECISIONS,
  type CircuitBreakerDecision,
  DEFAULT_EPIC_LIMITS,
  decodeAmendmentOperation,
  decodeEpicEntityId,
  decodeEpicLimits,
  decodeEpicProjection,
  decodeGoalContract,
  decodeMilestoneId,
  decodeWorkflowCheckOutputAssertions,
  EPIC_LIMIT_BOUNDS,
  EPIC_MAX_WAVES,
  EPIC_RAW_SPEC_BYTES,
  type EpicLimits,
  type EpicProjection,
  type GoalContract,
  normalizeEpicLimits,
  PAUSE_MODES,
  type PauseMode,
  parseSpecMarkdown,
  SpecParseError,
  type SubmittedDesignSnapshot,
  sha256Hex,
  type WorkflowCheckOutputAssertions,
  type WriteScope,
} from "./epic.ts";
import {
  type ChoiceVersion,
  decodeChoiceVersion,
  decodeExecutionContext,
  decodeRoleBinding,
  decodeRoleMap,
  type ExecutionContext,
  type RoleBinding,
  type RoleMap,
  recordedRoles,
} from "./models.ts";

export type AcceptanceKind = "behavior" | "preserve" | "command";
const acceptanceKind = (v: unknown) =>
  oneOf(v, ["behavior", "preserve", "command"] as const);
export const WORKFLOW_LIMITS = {
  tasks: 16,
  /** Assignments one run may list in all, counting those its revisions added
   * and those they superseded. */
  route: 48,
  /** Questions one research run may carry; all of them are asked at once.
   * The tool schema states no count, so only this bound refuses one. */
  questions: 32,
  checks: 16,
  builds: 8,
  links: 8,
  bytes: 320 * 1024,
  rawSpecBytes: EPIC_RAW_SPEC_BYTES,
  /** All agreement terms, including outcome-specific limits: every
   * worker of the delivery is given them, inside its 32KiB context. */
  context: 32768,
  /** Why a worker should read something first. */
  reason: 1024,
  // Read budgets, never a lifetime cap on retained runs.
  historyScanEntries: 200,
  historyPage: 20,
  historyScans: 16,
  historyIdleMs: 120000,
  /** Live runs one roster reply lists. A wire bound on that one reply, never
   * a limit on how many runs are admitted. */
  roster: 4096,
  /** Maximum distinct write-scope paths and UTF-8 JSON bytes retained on one workflow run record. */
  scope: 1024,
  scopeBytes: 128 * 1024,
  /** Bounded changed-file summary retained on state.json; report.json falls back to the same bound if oversize. */
  changedFiles: 128,
  changedFilesBytes: 16 * 1024,
} as const;
export function scopeEncodedBytes(paths: readonly string[]): number {
  return Buffer.byteLength(JSON.stringify(paths), "utf8");
}
export {
  type AcceptanceSpec,
  type CircuitBreakerDecision,
  decodeWorkflowCheckOutputAssertions,
  type EpicLimits,
  type EpicProjection,
  type GoalContract,
  type SubmittedDesignSnapshot,
  type WorkflowCheckOutputAssertions,
  type WriteScope,
};
export type WorkflowCheckTier = "fast" | "integration" | "heavy";
export type WorkflowCheckScope = "worktree" | "integration-only";
export interface WorkflowCheck {
  name: string;
  command: string;
  timeoutMs?: number;
  /** Execution order and host capacity weight. */
  tier?: WorkflowCheckTier;
  scope?: WorkflowCheckScope;
  exclusive?: boolean;
  resourceLock?: string;
  outputAssertions?: WorkflowCheckOutputAssertions;
}
/** An owner-run build step. It may change only what it declares: `outputs`
 * are derived as a whole and rebuilt from the sources, so a merge never
 * reconciles their bytes; `refreshes` are files whose entries are source and
 * whose values the command recomputes in place (a table of content hashes),
 * so a merge reconciles the entries and the command supplies the values. */
export interface WorkflowBuild {
  name: string;
  command: string;
  outputs: string[];
  refreshes?: string[];
  timeoutMs?: number;
}
/** Every path the builds write: wholly derived outputs and refreshed files. */
export function workflowBuildPaths(builds: readonly WorkflowBuild[]): string[] {
  return [
    ...new Set(builds.flatMap((b) => [...b.outputs, ...(b.refreshes ?? [])])),
  ];
}
/** A narrow owner-managed dependency symlink provisioned from the original checkout. */
export interface WorkflowSetupLink {
  path: string;
  source?: string;
  placement?: "candidate" | "worktree";
}
/** Setup placement is explicit in every approved command. */
export interface WorkflowSetup {
  name: string;
  command: string;
  timeoutMs?: number;
  placement: "target" | "candidate" | "worktree";
}
/** Something a worker should read before it starts: a project document (and
 * optionally one section of it) or a recorded investigation, with the reason. */
export type WorkflowReading =
  | { path: string; section?: string; reason: string }
  | { research: string; reason: string };
export interface WorkflowTask {
  id: string;
  title: string;
  instructions: string;
  writes: string[];
  after: string[];
  /** Optional 3-stage wave phase: 0=contract/skeleton, 1=parallel dev, 2=serial integration. */
  stage?: 0 | 1 | 2;
  writeScope?: WriteScope;
  denyHotspots?: string[];
  acceptance?: AcceptanceSpec;
  protectedTestPaths?: string[];
  /** What this assignment reads first. */
}
export interface WorkflowPolicy {
  installs: boolean;
}
/** Agreement only. The owner records assignments separately after admission. */
export interface WorkflowPlan {
  acceptanceKind?: AcceptanceKind;
  assumptions?: string;
  investigations?: string[];
  areas?: string[];
  documents?: string[];
  policy?: WorkflowPolicy;
  /** Sealed by the owner from this delivery's user Send, never from a plan input. */
  imageModel?: ImageModelSelector;
  /** Scheduling hint, never a route or a write grant. */
  parallel?: boolean;
  /** Optional retained failed/canceled local-merge run to seed this delivery from. */
  continueFrom?: string;
  /** Owner-bound argv, not supplied by a model. */
  testFile?: string[];
  /** Approved project batch adapter. Always takes precedence over testFile. */
  testFiles?: string[];
  /** Extra checkout-relative files pinned by the project, never by the model. */
  runnerInputs?: string[];
  /** Omission binds the repository declaration; an explicit list replaces it. */
  build?: WorkflowBuild[];
  /** Omission permits discovery; an empty list disables managed links. */
  links?: WorkflowSetupLink[];
  /** Slim specification Markdown for rolling-wave Epics. */
  spec?: string;
  /** Immutable Goal Contract bound at admission. */
  contract?: GoalContract;
  /** Rolling-wave execution limits. */
  limits?: EpicLimits;
  goal: string;
  /** Agreed results, each with its own execution limits. Not a second plan or
   * an excerpt inferred from design/acceptance prose. Required on design Send. */
  outcomes?: {
    result: string;
    conditions: string[];
    choices?: string[];
    kind?: AcceptanceKind;
  }[];
  design: string;
  decisions: string;
  acceptance: string;
  checks: WorkflowCheck[];
  setup: WorkflowSetup[];
  baselineChecks: WorkflowCheck[];
  delivery: "local-merge" | "working-copy";
}
/** Only the owner seals a version. Older agreements predate this marker. */
interface StoredWorkflowPlan extends WorkflowPlan {
  agreementVersion?: 1;
  /** Number of immutable repository gates at the start of checks, sealed at admission. */
  repositoryCheckCount?: number;
  verificationMode?: "verify-green" | "red-green";
}
/** Owner-selected Git placement, not a model's permission to pick refs. */
export interface DeliveryTarget {
  checkoutRoot: string;
  repository: string;
  repositoryIdentity: string;
  branch: string;
  head: string;
}
export interface DeliveryBinding {
  /** Present only on retained placement records. */
  policy?: string;
  target: DeliveryTarget;
}
/** What an agreement binds before a run exists: where it will land, not the
 * commit it starts from. A run takes the branch's head when it is admitted.
 * Retained proposals also carry the head they were shown at. */
export interface DeliveryPlacement {
  policy?: string;
  target: Omit<DeliveryTarget, "head"> & { head?: string };
}
/** How many check steps one acceptance may cite. */
const ACCEPTANCE_CHECKS = 256;
export interface AcceptanceRecord {
  candidate: string;
  tree: string;
  planDigest: string;
  contextDigest: string;
  checks: string[];
  review?: string;
  baseline?: string;
  testFileCount?: number;
  /** Historical named-case receipts only. */
  caseCount?: number;
  /** Among `checks`, those a recorded deviation set aside; they failed. */
  waived?: string[];
  /** This candidate was accepted as one of several deliveries landed
   * together: the checks are steps of `run`, and ran once, on
   * `tip`, the last commit of that group. */
  group?: { run: string; tip: string };
}
/** The worktree of one assignment that ran beside others: created from the
 * candidate's commit, committed by the owner and picked onto the candidate. */
export interface DeliveryArtifact {
  /** The assignment it belongs to. */
  id: string;
  path: string;
  /** The candidate commit it was created from. */
  base: string;
  /** Its last commit recorded by the owner. */
  head: string;
  /** The candidate commit its work became, once integrated. */
  applied: string | null;
  state: "preparing" | "ready" | "removed" | "retained";
}
export interface DeliveryObservation {
  binding: DeliveryBinding;
  taskBranch: string;
  worktreeRoot: string;
  /** Child worktrees of assignments that ran side by side, in creation order. */
  artifacts?: DeliveryArtifact[];
  preparation: "pending" | "ready" | "unknown";
  workspace: {
    head: string;
    /** The actual parent after replay. Older runs recorded only the initial target. */
    candidateBase?: string;
    state: "preparing" | "ready" | "removed" | "retained";
    /** Uses detached development checkpoints until final sign-off. */
    mode?: "branch" | "detached";
  } | null;
  /** Latest confirmed private checkpoint OID pinned under refs/cadence/runs/<id>/checkpoints/*. */
  lastCheckpoint?: string | null;
  /** Count of confirmed private development/delivery checkpoints. */
  checkpointCount?: number;
  candidate: string | null;
  acceptance: AcceptanceRecord | null;
  integration: {
    /** `branch`: the verified commit is on the task branch only; the target
     * branch was not moved, and `reason` says why. */
    status:
      | "pending"
      | "blocked"
      | "applying"
      | "applied"
      | "branch"
      | "unknown";
    before: string;
    after: string | null;
    reason: string;
    /** How the target branch was moved, once it was: by reference alone when
     * no worktree had it checked out, otherwise by fast-forward there. `wip`
     * is a fast-forward in a worktree that had uncommitted changes to files
     * the landing changes: `fused` are those files, carried over onto the new
     * commit, and `backup` the private reference that holds them as they were. */
    sync?: {
      mode: "ref" | "fast-forward" | "wip";
      worktree: string | null;
      backup?: { ref: string; oid: string };
      fused?: string[];
    };
  };
  /** Retained runs only: checks once rerun in the target checkout. */
  postChecks?: "not-run" | "passed" | "failed" | "unknown";
  cleanup: { status: "pending" | "removed" | "retained"; reason: string };
}
const MAX_REPLACEMENTS = 16;
/** Historical continuation records only. */
interface FrozenTestDefect {
  kind: "frozen-test-defect";
  reason: string;
  evidence: string;
  preservation: string;
  changes: { path: string; oldText: string; newText: string }[];
}
/** A proposal request only. The owner expands this into one complete agreement. */
export interface ContinuationInput {
  continueFrom: string;
  checks?: WorkflowCheck[];
}
export type ProposalInput = WorkflowPlan | ContinuationInput;

/** Bound into consent; the private manifest and old worktree are not worker inputs. */
export interface WorkflowContinuation {
  runId: string;
  base: string;
  digest: string;
  agreement: string;
  baseline: string;
  files: string[];
  deleted: string[];
  /** Historical test-first records only. */
  frozen?: string[];
  amendment?: FrozenTestDefect;
}
export interface WorkflowProposal {
  roleModels?: RoleMap<RoleBinding>;
  /** Immutable prior binding of the same plan; never inherited execution consent. */
  revalidatedFrom?: string;
  delivery?: DeliveryPlacement;
  continuation?: WorkflowContinuation;
  id: string;
  epoch: string;
  digest: string;
  observation: string;
  model: ChoiceVersion;
  plan: StoredWorkflowPlan;
  cwd: string;
  checkoutRoot?: string;
  display?: {
    model: string;
    branch: string;
    /** Only retained proposals displayed a commit before admission. */
    baseCommit?: string;
    runtime?: string;
  };
}
export interface WorkflowTiming {
  createdAt: number;
  preparedAt: number | null;
  startedAt: number | null;
  stopRequestedAt: number | null;
  closedAt: number | null;
  settledAt: number | null;
  timeoutMs?: number;
  stopReason: string | null;
}
export interface WorkflowDiagnostics {
  acceptedAt: number;
  acquiredAt: number | null;
  settledAt: number | null;
  owner: {
    version: string;
    build: string;
    entry: string;
    pid: number;
    node: string;
    platform: string;
    startedAt: number;
  };
}
/** In-memory progress telemetry of a running worker step. Never a durable
 * record requirement and never an acceptance input. */
export interface WorkflowStepLive {
  toolCount: number;
  currentTool?: string;
  currentTarget?: string;
  contextTokens?: number;
  contextWindow?: number;
  firstTokenMs?: number;
  costUsd?: number;
}
/** Display evidence only. Never copy provider prose or diagnostic JSON to this field. */
export interface WorkerFailure {
  stage: string;
  class: string;
  sdkEvents: number;
  preflight: string;
  requestPrepared: boolean;
  actualResponseStatus: number | "UNKNOWN";
  retryAttempts: number;
  modelOutputBytes: number;
}
export function decodeWorkerFailure(value: unknown): WorkerFailure {
  const o = closed(value, [
    "stage",
    "class",
    "sdkEvents",
    "preflight",
    "requestPrepared",
    "actualResponseStatus",
    "retryAttempts",
    "modelOutputBytes",
  ]);
  return {
    stage: oneOf(o.stage, [
      "setup",
      "auth-model",
      "extensions",
      "session",
      "preflight",
      "prompt",
      "assistant-final",
      "network",
      "settings",
      "ready",
      "events",
      "cleanup",
    ] as const),
    class: oneOf(o.class, [
      "provider-registration-conflict",
      "model-auth-unavailable",
      "model-not-registered",
      "auxiliary-model-unavailable",
      "auxiliary-model-not-authorized",
      "extension-initialization-failed",
      "prompt-preflight-failed",
      "transport-failure",
      "provider-timeout",
      "sdk-failure",
      "model-request-failed",
      "model-generation-stopped",
      "model-substitution",
      "tool-substitution",
      "preflight-rejected",
      "unsupported-model",
      "unsupported-network",
      "owner-auth-lost",
      "terminal-incomplete",
      "event-projection-failed",
      "cleanup-failure",
    ] as const),
    sdkEvents: integer(o.sdkEvents, 0),
    preflight: oneOf(o.preflight, ["UNKNOWN", "accepted", "rejected"] as const),
    requestPrepared: bool(o.requestPrepared),
    actualResponseStatus:
      o.actualResponseStatus === "UNKNOWN"
        ? ("UNKNOWN" as const)
        : integer(o.actualResponseStatus, 100, 599),
    retryAttempts: integer(o.retryAttempts, 0),
    modelOutputBytes: integer(o.modelOutputBytes, 0),
  };
}
export interface WorkflowStep {
  live?: WorkflowStepLive;
  workerFailure?: WorkerFailure;
  /** Zero-based Epic wave index recorded by the owner when running under an Epic. */
  waveIndex?: number;
  /** Stable milestoneId recorded by the owner for v2 Epic steps. */
  milestoneId?: string;
  /** Monotonic per-milestone attempt counter recorded by the owner for v2 Epic steps. */
  attemptNo?: number;
  /** The owner observed a failing test command; native status remains failed. */
  expectedRed?: true;
  model?: ModelSelector;
  timing?: WorkflowTiming;
  runtime?: { sdkVersion: string; workerHash: string };
  id: string;
  childRunId?: string;
  /** Owner-recorded answer (the original observation on a cache hit), not a worker identity. */
  investigation?: string;
  kind:
    | "research"
    | "planning"
    | "implementation"
    | "quality"
    | "diagnosis"
    | "knowledge"
    | "review"
    | "check"
    | "checkpoint"
    | "git";
  status:
    | "running"
    | "completed"
    | "rejected"
    | "partial"
    | "blocked"
    | "not-run"
    | "failed"
    | "canceled"
    | "timeout"
    | "unknown";
  text: string;
  exitCode: number | null;
  truncated: boolean;
}
/** Read-only record of a historical exception. Never accepted on a new run. */
export interface WorkflowDeviation {
  revision: number;
  item: string;
  reason: string;
  delivered: string;
  /** Declared acceptance checks set aside because of it. */
  waives: string[];
}
const WORKFLOW_DEVIATIONS = 16;
export const WORKFLOW_TASK_STATES = [
  "queued",
  "running",
  "completed",
  "failed",
  "superseded",
] as const;
/** Where one assignment of the current route stands. `completed` means its
 * work is in the candidate; `superseded` means a plan revision dropped it
 * before it started. */
export interface WorkflowTaskState {
  id: string;
  title: string;
  after: string[];
  state: (typeof WORKFLOW_TASK_STATES)[number];
  /** The plan revision that last changed this assignment (added, rewrote or
   * superseded it); absent for one that stands as the agreement wrote it. */
  revision?: number;
}
export const MAX_ROLE_CHANGES = 48;
export interface RoleChange {
  commandId: string;
  at: number;
  attachmentId: string;
  accessGeneration: number;
  role: (typeof recordedRoles)[number];
  from: ModelSelector;
  to: ModelSelector;
  inherited: boolean;
}
function decodeRoleChange(v: unknown): RoleChange {
  const o = closed(v, [
    "at",
    "attachmentId",
    "accessGeneration",
    "commandId",
    "role",
    "from",
    "to",
    "inherited",
  ]);
  return {
    at: integer(o.at, 0),
    attachmentId: decodeId(o.attachmentId),
    commandId: decodeId(o.commandId),
    accessGeneration: integer(o.accessGeneration, 1),
    role: oneOf(o.role, recordedRoles),
    from: decodeModelSelector(o.from),
    to: decodeModelSelector(o.to),
    inherited: bool(o.inherited),
  };
}
/** User-facing milestones, independent of transient worker phases during repairs. */
const executionStages = ["Prepare", "Implement", "Finish", "Deliver"] as const;
export const deliveryStages = [
  "Understand",
  "Agree",
  ...executionStages,
] as const;
export interface WorkflowRun {
  stage?: (typeof executionStages)[number];
  quality?: { changed: number; reverted: boolean };
  roleModels?: RoleMap<RoleBinding>;
  modelChanges?: RoleChange[];
  /** New runs retain older step pages separately; this is a view offset, not eviction. */
  stepsBefore?: number;
  revision?: number;
  /** Paths allocated by planning and any subsequent revisions. */
  scope?: string[];
  /** Actual changed/delivered repository paths observed by the owner at settlement (bounded summary). */
  changedFiles?: string[];
  /** Total count of observed changed files when `changedFiles` was truncated to fit run state. */
  changedFilesTotal?: number;
  /** Exceptions in retained records only. */
  deviations?: WorkflowDeviation[];
  /** Current assignment schedule, including recorded route revisions. */
  tasks?: WorkflowTaskState[];
  verification?: {
    id: string;
    source: string;
    steps: string[];
    testFileCount?: number;
    /** Historical named-case receipts only. */
    caseCount?: number;
  };
  delivery?: DeliveryObservation;
  retained?: {
    digest: string;
    files: number;
    frozen?: number;
    changes?: { added: number; changed: number; deleted: number };
    suggestion?: { reason: string; replacements: number };
  };
  execution?: ExecutionContext;
  diagnostics?: WorkflowDiagnostics;
  /** Bounded rolling-wave Epic summary projected from runs/<runId>/epic.json. */
  epic?: EpicProjection;
  id: string;
  epoch: string;
  goal: string;
  status:
    | "queued"
    | "running"
    | "paused"
    | "completed"
    | "failed"
    | "canceled"
    | "timeout"
    | "unknown";
  phase:
    | "research"
    | "planning"
    | "implementing"
    | "verifying"
    | "reviewing"
    | "recovering"
    | "learning"
    | "integrating"
    | "finished";
  steps: WorkflowStep[];
  notice: string;
  mergedCommit: string | null;
  humanReviewed: false;
}
function decodeRetainedSummary(
  value: unknown,
): NonNullable<WorkflowRun["retained"]> {
  const r = closed(value, [
    "digest",
    "files",
    ...["changes", "frozen", "suggestion"].filter((key) =>
      Object.hasOwn(value ?? {}, key),
    ),
  ]);
  const files = integer(r.files, 1, WORKFLOW_LIMITS.scope);
  const summary: NonNullable<WorkflowRun["retained"]> = {
    digest: decodeHash(r.digest),
    files,
  };
  if (r.frozen !== undefined)
    summary.frozen = integer(r.frozen, 0, WORKFLOW_LIMITS.scope);
  if (r.changes !== undefined) {
    const changes = closed(r.changes, ["added", "changed", "deleted"]);
    const added = integer(changes.added, 0, files),
      changed = integer(changes.changed, 0, files),
      deleted = integer(changes.deleted, 0, files);
    if (added + changed + deleted !== files) throw new ContractError("invalid");
    summary.changes = { added, changed, deleted };
  }
  if (r.suggestion !== undefined) {
    const suggestion = closed(r.suggestion, ["reason", "replacements"]);
    summary.suggestion = {
      reason: text(suggestion.reason, 512),
      replacements: integer(suggestion.replacements, 1, MAX_REPLACEMENTS),
    };
  }
  return summary;
}
/** A display hint only. Publication and admission must verify the private
 * agreement, settlement, ownership, runner and all retained bytes again. */
export function continuationCandidate(run: WorkflowRun): boolean {
  const d = run.delivery;
  return (
    (run.status === "failed" || run.status === "canceled") &&
    run.phase === "finished" &&
    !run.tasks?.length &&
    !run.roleModels?.planning &&
    !run.steps.some((s) => s.status === "unknown" || s.status === "running") &&
    !run.deviations?.length &&
    !run.retained?.frozen &&
    !run.retained?.suggestion &&
    run.mergedCommit === null &&
    !!d &&
    d.workspace?.state === "retained" &&
    d.workspace.mode === "detached" &&
    d.preparation === "ready" &&
    d.cleanup.status === "retained" &&
    !d.acceptance &&
    !d.artifacts?.length &&
    ["pending", "blocked"].includes(d.integration.status) &&
    d.integration.after === null &&
    (d.workspace.candidateBase
      ? !!run.retained
      : d.workspace.head === d.binding.target.head)
  );
}
/** Deterministic digest binding an authentic user Send's image authorization
 * to one exact DesignDraft identity and image model selector. */
export function designImageGrantDigest(
  designId: string,
  sendId: string,
  imageModel: ImageModelSelector,
): string {
  return sha256Hex(
    canonicalJson({
      designId: decodeId(designId),
      sendId: decodeId(sendId),
      imageModel: decodeImageModelSelector(imageModel),
    }),
  );
}

/** Separate from coordinator arguments; the owner checks the Send/run binding
 * (and, when carried through a `deliver` design, the exact design revision). */
export interface ImageGrant {
  sendId: string;
  imageModel: ImageModelSelector;
  design?: {
    id: string;
    revision: number;
    originSendId: string;
    digest: string;
  };
}
export function decodeImageGrant(value: unknown): ImageGrant {
  const hasDesign =
    value !== null &&
    typeof value === "object" &&
    Object.hasOwn(value, "design");
  const o = closed(value, [
    "sendId",
    "imageModel",
    ...(hasDesign ? ["design"] : []),
  ]);
  const sendId = decodeId(o.sendId);
  const imageModel = decodeImageModelSelector(o.imageModel);
  if (!hasDesign) return { sendId, imageModel };
  const d = closed(o.design, ["id", "revision", "originSendId", "digest"]);
  const id = decodeId(d.id);
  const revision = integer(d.revision, 1);
  const originSendId = decodeId(d.originSendId);
  const digest = decodeHash(d.digest);
  if (digest !== designImageGrantDigest(id, originSendId, imageModel))
    throw new ContractError("invalid");
  return {
    sendId,
    imageModel,
    design: { id, revision, originSendId, digest },
  };
}

export const INVALID_IMAGE_DIRECTIVE =
  "Invalid image authorization. Use [cadence-image provider/model api] alone on the first line of your Send. Nothing was started.";

const LEADING_SEND_WHITESPACE_RE = /^\uFEFF?(?:[ \t]*\r?\n)*[ \t]*/u;

/** Only the effective first line of a real user Send may opt in (ignoring
 * leading BOM, blank lines, and horizontal whitespace). null means a malformed
 * directive: never start a delivery by dropping or repairing it. */
export function imageModelForSend(
  message: string,
): ImageModelSelector | null | undefined {
  const trimmedHead = message.replace(LEADING_SEND_WHITESPACE_RE, "");
  const prefix = /^\/cadence(?:[ \t]+|\r?\n)/u.exec(trimmedHead);
  const goal = (
    prefix ? trimmedHead.slice(prefix[0].length) : trimmedHead
  ).replace(LEADING_SEND_WHITESPACE_RE, "");
  if (!goal.startsWith("[cadence-image")) return undefined;
  const match =
    /^\[cadence-image ([^/\s]{1,128})\/(\S{1,128}) (\S{1,128})\][ \t]*(?=\r?\n|$)/u.exec(
      goal,
    );
  if (!match) return null;
  try {
    return decodeImageModelSelector({
      provider: match[1],
      model: match[2],
      api: match[3],
    });
  } catch (error) {
    if (error instanceof ContractError) return null;
    throw error;
  }
}

export type WorkflowRequest =
  | {
      action: "research";
      goal: string;
      questions: string[];
      roots?: string[];
      model: ChoiceVersion;
    }
  | {
      action: "deliver";
      plan: ProposalInput;
      model: ChoiceVersion;
      imageGrant?: ImageGrant;
    }
  | { action: "cancel"; runId: string; executionId?: string }
  | {
      action: "resume";
      runId: string;
      breakerId: string;
      decision: CircuitBreakerDecision;
      note?: string;
      controlRevision?: number;
    }
  | {
      action: "rollback-wave";
      runId: string;
      waveIndex: number;
      controlRevision?: number;
    }
  | {
      action: "pause";
      runId: string;
      mode: PauseMode;
      executionId?: string;
      controlRevision?: number;
    }
  | {
      action: "breakpoints";
      runId: string;
      breakpoints: string[];
      controlRevision?: number;
    }
  | {
      action: "amend-draft";
      runId: string;
      baseRevision: number;
      baseContractDigest: string;
      summary: string;
      operations?: AmendmentOperation[];
      goal?: string;
      globalSpec?: string;
      nonGoals?: string[];
      checks?: WorkflowCheck[];
      installs?: boolean;
      limits?: Partial<EpicLimits>;
      conversationId?: string;
    }
  | {
      action: "amend-decision";
      runId: string;
      draftDigest: string;
      decision: AmendmentDecision;
      controlRevision?: number;
      note?: string;
    };
/** Historical pre-redesign accepted requests stay strictly readonly for
 * decoding existing `accepted.json` files and are never admitted live. */
export type HistoricalWorkflowRequest =
  | WorkflowRequest
  | { action: "execute"; proposalId: string; digest: string; grant: string };
export type WorkflowResponse = { type: "run"; run: WorkflowRun };

/** A plan or an investigation request that its author can correct: the message
 * names the field, what it holds and what is accepted there. */
export class WorkflowInputError extends Error {}
export function issue(path: string, problem: string): never {
  throw new WorkflowInputError(`${path}: ${problem}`);
}
const quoted = (value: string) => JSON.stringify(clipUnits(value, 80));
/** Reads one field; whatever refuses it is reported under the field's name. */
export function at<T>(path: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof WorkflowInputError) throw error;
    return issue(
      path,
      error instanceof ContractError
        ? error.code === "oversize"
          ? "is too long"
          : "is not valid"
        : error instanceof Error
          ? error.message
          : "is not valid",
    );
  }
}
export function words(
  path: string,
  v: unknown,
  maximum: number,
  nonempty = false,
): string {
  if (v === undefined) return issue(path, "is missing");
  if (typeof v !== "string") return issue(path, "must be text");
  if (nonempty && !v.trim()) return issue(path, "must not be empty");
  const bytes = utf8Bytes(v);
  if (bytes > maximum)
    return issue(path, `is ${bytes} bytes; at most ${maximum}`);
  return at(path, () => text(v, maximum, nonempty));
}
export function entries<T>(
  path: string,
  v: unknown,
  maximum: number,
  read: (entry: unknown, path: string) => T,
): T[] {
  if (v === undefined) return issue(path, "is missing");
  if (!Array.isArray(v)) return issue(path, "must be a list");
  if (v.length > maximum)
    return issue(path, `has ${v.length} entries; at most ${maximum}`);
  return at(path, () => list(v, maximum, (entry) => entry)).map((entry, i) =>
    read(entry, `${path}[${i}]`),
  );
}
/** A closed object: every required field present, nothing unknown. */
export function fields(
  path: string,
  v: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (v === undefined) return issue(path, "is missing");
  if (v === null || typeof v !== "object" || Array.isArray(v))
    return issue(path, "must be an object");
  const names = Object.keys(v);
  const known = [...required, ...optional];
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length)
    return issue(
      path,
      `has no field ${unknown.map(quoted).join(", ")}; its fields are ${known.join(", ")}`,
    );
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length) return issue(path, `is missing ${missing.join(", ")}`);
  return at(path, () =>
    closed(
      v,
      known.filter((name) => names.includes(name)),
    ),
  );
}
const INVESTIGATION =
  /^(?:research-[0-9]{1,4}-)?([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
/** The record a reading names: a research step's `investigation` value, or the
 * step's own id (`research-<n>-<uuid>`), under whose uuid the same record is
 * kept. Null when the text is neither. */
export function investigationId(reference: string): string | null {
  return INVESTIGATION.exec(reference)?.[1] ?? null;
}
/** The caller supplies only its own research batches, in request order. Put
 * retries back in question order; never infer an answer from a legacy step. */
export function recordedInvestigations(runs: readonly WorkflowRun[]): string[] {
  const ids = new Set<string>();
  for (const run of runs) {
    const answers = run.steps.flatMap((s) => {
      if (s.kind !== "research" || !s.investigation) return [];
      const question = /^research-([0-9]+)-/u.exec(s.id);
      return [{ question: Number(question?.[1] ?? 0), id: s.investigation }];
    });
    for (const answer of answers.sort((a, b) => a.question - b.question))
      ids.add(answer.id);
  }
  return [...ids];
}
/** Clip by UTF-16 units without leaving a lone surrogate (unencodable on the wire). */
export function clipUnits(value: string, units: number): string {
  if (value.length <= units) return value;
  const last = value.charCodeAt(units - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? units - 1 : units);
}
/** A declared write path owns itself and, as a directory, everything below it. */
export function workflowCovers(
  scope: readonly string[],
  name: string,
): boolean {
  return scope.some((p) => name === p || name.startsWith(`${p}/`));
}
/** Read decoding accepts every path 2.0.21 accepted; `strict` (new plans only)
 * additionally refuses invisible format characters. */
export function workflowPath(v: unknown, strict = false): string {
  const p = text(v, 1024, true);
  if (
    p.startsWith("/") ||
    p.includes("\\") ||
    [...p].some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === ":",
    ) ||
    // Bidi overrides/isolates/marks, zero-width and other format characters
    // make a displayed scope differ from the enforced one.
    (strict && /[\p{Cf}\p{Zl}\p{Zp}]/u.test(p)) ||
    p
      .split("/")
      .some(
        (s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git",
      ) ||
    /(^|\/)\.env(?:\.|$)/iu.test(p)
  )
    throw new Error(
      "is not a plain path inside the repository (relative, forward slashes, no . or .. segment, no colon, not .git or .env)",
    );
  return p;
}
// Task IDs are worker assignment IDs and worktree names. New plans use the
// assignmentId bound (48); reads still accept retained 2.0.21 IDs (64).
const taskId = (v: unknown, strict = false) => {
  const s = text(v, 64, true);
  if (!/^[a-z][a-z0-9-]*$/u.test(s) || (strict && s.length > 48))
    throw new Error(
      "is not an assignment id (lowercase letters, digits and hyphens, starting with a letter, at most 48 characters)",
    );
  return s;
};
/** The identity a new assignment may take. */
export const workflowTaskId = (v: unknown) => taskId(v, true);
const RESOURCE_LOCK_RE = /^[a-zA-Z0-9._:-]{1,64}$/u;
export function decodeWorkflowCheck(
  v: unknown,
  path: string,
  tier = false,
): WorkflowCheck {
  const o = fields(
    path,
    v,
    ["name", "command"],
    tier
      ? [
          "timeoutMs",
          "tier",
          "scope",
          "exclusive",
          "resourceLock",
          "outputAssertions",
        ]
      : ["timeoutMs"],
  );
  return {
    name: words(`${path}.name`, o.name, 128, true),
    command: words(`${path}.command`, o.command, 4096, true),
    ...(o.timeoutMs === undefined
      ? {}
      : {
          timeoutMs: at(`${path}.timeoutMs`, () => {
            try {
              return integer(o.timeoutMs, 100, 2_147_483_647);
            } catch {
              throw new Error(
                "is a whole number of milliseconds from 100 to 2147483647; omit for no timeout (plan tools may send null)",
              );
            }
          }),
        }),
    ...(o.tier === undefined
      ? {}
      : {
          tier: at(`${path}.tier`, () => {
            try {
              return oneOf(o.tier, ["fast", "integration", "heavy"] as const);
            } catch {
              throw new Error("is fast, integration or heavy");
            }
          }),
        }),
    ...(o.scope === undefined
      ? {}
      : {
          scope: at(`${path}.scope`, () => {
            try {
              return oneOf(o.scope, ["worktree", "integration-only"] as const);
            } catch {
              throw new Error("is worktree or integration-only");
            }
          }),
        }),
    ...(o.exclusive === undefined
      ? {}
      : {
          exclusive: at(`${path}.exclusive`, () => {
            try {
              return bool(o.exclusive);
            } catch {
              throw new Error("must be true or false");
            }
          }),
        }),
    ...(o.resourceLock === undefined
      ? {}
      : {
          resourceLock: at(`${path}.resourceLock`, () => {
            const lock = text(o.resourceLock, 64, true);
            if (!RESOURCE_LOCK_RE.test(lock))
              throw new Error(
                "must match ^[a-zA-Z0-9._:-]{1,64}$ (letters, digits, ., _, :, -)",
              );
            return lock;
          }),
        }),
    ...(o.outputAssertions === undefined
      ? {}
      : {
          outputAssertions: at(`${path}.outputAssertions`, () =>
            decodeWorkflowCheckOutputAssertions(o.outputAssertions),
          ),
        }),
  };
}
function decodeWorkflowBuild(v: unknown, path: string): WorkflowBuild {
  const o = fields(
    path,
    v,
    ["name", "command"],
    ["outputs", "refreshes", "timeoutMs"],
  );
  const { outputs: rawOutputs, refreshes: rawRefreshes, ...command } = o;
  const paths = (name: "outputs" | "refreshes", raw: unknown) => {
    if (raw === undefined) return [];
    const declared = entries(`${path}.${name}`, raw, 64, (entry, item) =>
      at(item, () => {
        const p = workflowPath(entry, true);
        if (!workflowBoundary(p))
          throw new Error(
            "cannot target credentials, keys, .env, .git or paths outside the repository",
          );
        return p;
      }),
    );
    if (new Set(declared).size !== declared.length)
      issue(`${path}.${name}`, "lists a path twice");
    return declared;
  };
  const outputs = paths("outputs", rawOutputs),
    refreshes = paths("refreshes", rawRefreshes);
  if (!outputs.length && !refreshes.length)
    issue(
      `${path}.outputs`,
      "needs at least one declared repository-relative path here or in refreshes",
    );
  const both = refreshes.find(
    (r) =>
      workflowCovers(outputs, r) || outputs.some((o) => o.startsWith(`${r}/`)),
  );
  if (both)
    issue(
      `${path}.refreshes`,
      `${quoted(both)} is also under outputs; a path is derived as a whole or refreshed in place, not both`,
    );
  const base = decodeWorkflowCheck(command, path);
  return { ...base, outputs, ...(refreshes.length ? { refreshes } : {}) };
}
/** A repository's own build declaration, held to the rules of an agreement's. */
export function decodeWorkflowBuilds(
  v: unknown,
  path: string,
): WorkflowBuild[] {
  return entries(path, v, WORKFLOW_LIMITS.builds, (entry, item) =>
    decodeWorkflowBuild(entry, item),
  );
}
function decodeWorkflowSetupLink(v: unknown, path: string): WorkflowSetupLink {
  const o = fields(path, v, ["path"], ["source", "placement"]);
  const linkPath = (raw: unknown, fieldPath: string) =>
    at(fieldPath, () => {
      const p = workflowPath(raw, true);
      if (
        !workflowBoundary(p) ||
        p.split("/").some((segment) => segment.startsWith("."))
      )
        throw new Error(
          "must be a plain checkout-relative dependency path without dot-prefixed segments",
        );
      return p;
    });
  return {
    path: linkPath(o.path, `${path}.path`),
    ...(o.source === undefined
      ? {}
      : { source: linkPath(o.source, `${path}.source`) }),
    ...(o.placement === undefined
      ? {}
      : {
          placement: at(`${path}.placement`, () => {
            try {
              return oneOf(o.placement, ["candidate", "worktree"] as const);
            } catch {
              throw new Error("is candidate or worktree");
            }
          }),
        }),
  };
}
export function workflowOrder(tasks: WorkflowTask[]): WorkflowTask[] {
  const done = new Set<string>(),
    ordered: WorkflowTask[] = [];
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length)
    throw new Error("an assignment id is used twice");
  while (ordered.length < tasks.length) {
    const next = tasks.find(
      (t) => !done.has(t.id) && t.after.every((id) => done.has(id)),
    );
    if (!next)
      throw new Error(
        "the after lists name a missing assignment or form a cycle",
      );
    ordered.push(next);
    done.add(next.id);
  }
  return ordered;
}
/** The only executable contract. Publication, revalidation and admission all
 * apply the same closed decoder; history never relaxes these checks. */
export function decodeTestFile(
  value: unknown,
  field: "testFile" | "testFiles" = "testFile",
): string[] {
  const batch = field === "testFiles";
  const argv = entries(field, value, 64, (entry, path) => {
    const arg = words(path, entry, 4096, true);
    if (batch) {
      if (arg !== "{report}" && arg !== "{files}" && /[{}\0\r\n]/u.test(arg))
        issue(path, "use separate {files} and {report} arguments");
      return arg;
    }
    if (/[{}\0\r\n]/u.test(arg.replace(/\{(?:file|dir|stem)\}/gu, "")))
      issue(path, "only {file}, {dir} and {stem} substitutions are allowed");
    return arg;
  });
  if (
    !argv.length ||
    argv[0].includes("{") ||
    (!batch && !argv.slice(1).some((a) => /\{(?:file|dir|stem)\}/u.test(a)))
  )
    issue(field, "use a fixed executable and at least one file argument");
  if (
    batch &&
    ["{files}", "{report}"].some(
      (arg) => argv.filter((a) => a === arg).length !== 1,
    )
  )
    issue(field, "use exactly one {files} and one {report} argument");
  if (
    /(?:^|[\\/])(?:sh|bash|zsh|fish|dash|cmd|powershell|pwsh)(?:\.exe)?$/iu.test(
      argv[0],
    ) ||
    argv.some((a) => /^(-[ce]|--eval|--command|\/c)$/iu.test(a))
  )
    issue(field, "invoke the test executable directly, without shell or eval");
  return argv;
}

export function decodeRunnerInputs(value: unknown): string[] {
  const paths = entries("runnerInputs", value, 64, (entry, path) =>
    at(path, () => {
      const file = workflowPath(entry, true);
      if (!workflowBoundary(file))
        throw new Error("is outside the delivery boundary");
      return file;
    }),
  );
  if (new Set(paths).size !== paths.length)
    issue("runnerInputs", "each path must be unique");
  return paths;
}

/** Approval surfaces must display the same logical lines and direction as the wire. */
export function displayText(path: string, value: string): string {
  if (
    [...value].some(
      (c) => c !== "\n" && c !== "\t" && /[\p{Cc}\p{Bidi_Control}]/u.test(c),
    )
  )
    issue(
      path,
      "contains an invisible control character (only newline and tab are accepted)",
    );
  return value;
}
/** Preserve exact historical replacement text without issuing new instructions. */
function decodeFrozenTestDefect(value: unknown): FrozenTestDefect {
  const d = fields("defect", value, [
    "kind",
    "reason",
    "evidence",
    "preservation",
    "changes",
  ]);
  at("defect", () => canonicalJson(value, 12288));
  if (d.kind !== "frozen-test-defect")
    issue("defect.kind", "use frozen-test-defect");
  const literal = (key: string, raw: unknown, limit: number) =>
    displayText(key, words(key, raw, limit, true));
  const changes = entries(
    "defect.changes",
    d.changes,
    MAX_REPLACEMENTS,
    (item, key) => {
      const row = fields(key, item, ["path", "oldText", "newText"]);
      const path = at(`${key}.path`, () => workflowPath(row.path, true));
      displayText(`${key}.path`, path);
      if (!workflowBoundary(path))
        issue(`${key}.path`, "outside the delivery boundary");
      const oldText = literal(`${key}.oldText`, row.oldText, 4096);
      const newText = literal(`${key}.newText`, row.newText, 4096);
      if (oldText === newText) issue(key, "must change the matched text");
      return { path, oldText, newText };
    },
  );
  if (!changes.length)
    issue("defect.changes", "provide at least one exact replacement");
  return {
    kind: "frozen-test-defect",
    reason: literal("defect.reason", d.reason, 2048),
    evidence: literal("defect.evidence", d.evidence, 2048),
    preservation: literal("defect.preservation", d.preservation, 2048),
    changes,
  };
}
export function decodeContinuationInput(value: unknown): ContinuationInput {
  const o = fields("continueFrom", value, ["continueFrom"], ["checks"]);
  return {
    continueFrom: at("continueFrom", () => decodeId(o.continueFrom)),
    ...(o.checks === undefined
      ? {}
      : {
          checks: entries(
            "checks",
            o.checks,
            WORKFLOW_LIMITS.checks,
            (c, key) => decodeWorkflowCheck(c, key, true),
          ),
        }),
  };
}
/** Only model inputs treat a null placeholder as omission. */
function completed(
  source: object,
  defaults: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...defaults,
    ...Object.fromEntries(
      Object.entries(source).filter(([, value]) => value != null),
    ),
  };
}
function completeRows(input: Record<string, unknown>, fields: string[]) {
  for (const field of fields) {
    const rows = input[field];
    if (Array.isArray(rows))
      input[field] = rows.map((row) =>
        row && typeof row === "object" && !Array.isArray(row)
          ? completed(row)
          : row,
      );
  }
}
/** Compact requests inherit every choice from the source. They cannot stand
 * in for a new design submission, which must bind its own answers. */
export function workflowProposalInput(
  value: unknown,
  handoff: Parameters<typeof workflowPlanInput>[1] = {},
): ProposalInput {
  if (
    value &&
    typeof value === "object" &&
    "continueFrom" in value &&
    value.continueFrom &&
    (!("goal" in value) || value.goal == null)
  ) {
    if (handoff.answers)
      issue("continueFrom", "cannot replace submitted design choices");
    const { delivery, ...input } = completed(value);
    if (delivery !== undefined && delivery !== "local-merge")
      issue("continueFrom", "requires local-merge delivery");
    completeRows(input, ["checks"]);
    return decodeContinuationInput(input);
  }
  return workflowPlanInput(value, handoff);
}

export function decodeWorkflowPlan(v: unknown): WorkflowPlan {
  return decodePlan(v, false);
}
export function decodeStoredWorkflowPlan(v: unknown): WorkflowPlan {
  const plan = decodePlan(v, true);
  if (isArchivedPlan(plan)) throw new ContractError("corrupt-selected");
  return plan;
}
function decodePlan(v: unknown, stored: boolean): StoredWorkflowPlan {
  try {
    canonicalJson(v, WORKFLOW_LIMITS.bytes);
  } catch (error) {
    issue(
      "plan",
      error instanceof ContractError && error.code === "oversize"
        ? `is larger than ${WORKFLOW_LIMITS.bytes} bytes as a whole`
        : "is not plain JSON data",
    );
  }
  const o = fields(
    "plan",
    v,
    [
      "goal",
      "design",
      "decisions",
      "acceptance",
      "assumptions",
      "investigations",
      "areas",
      "documents",
      "policy",
      "checks",
      "setup",
      "baselineChecks",
      "delivery",
    ],
    [
      "outcomes",
      "acceptanceKind",
      ...(stored
        ? [
            "agreementVersion",
            "verificationMode",
            "repositoryCheckCount",
            "imageModel",
          ]
        : []),
      "build",
      "links",
      "testFile",
      "testFiles",
      "runnerInputs",
      "parallel",
      "continueFrom",
      "spec",
      "contract",
      "limits",
    ],
  );
  const documents = entries("documents", o.documents, 16, (value, path) =>
    at(path, () => {
      const document = workflowPath(value, true);
      if (!document.endsWith(".md"))
        throw new Error("must be a Markdown file (.md)");
      if (document.startsWith(".cadence/"))
        throw new Error(
          "is managed automatically under .cadence/ and must not be listed in documents",
        );
      if (!workflowBoundary(document))
        throw new Error("is outside the delivery boundary");
      return document;
    }),
  );
  const policy = fields("policy", o.policy, ["installs"]);
  if (typeof policy.installs !== "boolean")
    return issue("policy.installs", "must be true or false");
  const checks = entries(
    "checks",
    o.checks,
    WORKFLOW_LIMITS.checks,
    (entry, path) => decodeWorkflowCheck(entry, path, true),
  );
  if (!checks.length)
    issue("checks", "needs at least one real verification command");
  const names = new Set<string>();
  for (const [i, c] of checks.entries()) {
    if (names.has(c.name))
      issue(`checks[${i}].name`, "each check needs a distinct name");
    names.add(c.name);
  }
  const build =
    o.build === undefined ? undefined : decodeWorkflowBuilds(o.build, "build");
  const links =
    o.links === undefined
      ? undefined
      : entries(
          "links",
          o.links,
          WORKFLOW_LIMITS.links,
          decodeWorkflowSetupLink,
        );
  if (links) {
    const linkPaths = links.map((l) => l.path);
    for (const [i, l] of links.entries()) {
      if (linkPaths.indexOf(l.path) !== i)
        issue(
          `links[${i}].path`,
          `${quoted(l.path)} is already declared by links[${linkPaths.indexOf(l.path)}]`,
        );
    }
  }
  const investigations = entries(
    "investigations",
    o.investigations,
    WORKFLOW_LIMITS.questions,
    (entry, path) => {
      const id = typeof entry === "string" ? investigationId(entry) : null;
      if (!id)
        return issue(
          path,
          `${typeof entry === "string" ? `${quoted(entry)} ` : ""}is not an investigation; give the "investigation" value of a completed research step`,
        );
      return id;
    },
  );
  if (new Set(investigations).size !== investigations.length)
    issue("investigations", "lists an investigation twice");
  const areas = (() => {
    if (o.areas === undefined) return issue("areas", "is missing");
    if (!Array.isArray(o.areas)) return issue("areas", "must be a list");
    const rawAreas = o.areas;
    const errors: string[] = [];
    if (rawAreas.length > 32)
      errors.push(`areas: has ${rawAreas.length} entries; at most 32`);
    const valid: string[] = [];
    for (let i = 0; i < rawAreas.length; i++) {
      const item = rawAreas[i];
      try {
        const p = at(`areas[${i}]`, () => {
          const normalized = workflowPath(item, true);
          if (!workflowBoundary(normalized))
            throw new Error(
              "cannot name credentials, keys, .env, .git or paths outside the repository",
            );
          return normalized;
        });
        valid.push(p);
      } catch (error) {
        errors.push(
          error instanceof Error ? error.message : `areas[${i}]: is not valid`,
        );
        if (errors.length >= 8) break;
      }
    }
    if (errors.length)
      throw new WorkflowInputError(
        errors.length === 1
          ? errors[0]
          : `multiple area errors — ${errors.join("; ")}`,
      );
    return valid;
  })();
  if (new Set(areas).size !== areas.length)
    issue("areas", "lists an area twice");
  const outcomeLine = (path: string, value: unknown) => {
    const line = words(path, value, 2048, true);
    if (/[\r\n\t\u2028\u2029]/u.test(line))
      issue(path, "must be a single line of plain text");
    return line;
  };
  const outcomes =
    o.outcomes === undefined
      ? undefined
      : entries("outcomes", o.outcomes, 32, (item, path) => {
          const row = fields(
            path,
            item,
            ["result", "conditions"],
            ["choices", "kind"],
          );
          return {
            ...(row.kind === undefined
              ? {}
              : { kind: at(`${path}.kind`, () => acceptanceKind(row.kind)) }),
            ...(row.choices === undefined
              ? {}
              : {
                  choices: entries(
                    `${path}.choices`,
                    row.choices,
                    12,
                    (line, field) => words(field, line, 4096, true),
                  ),
                }),
            result: outcomeLine(`${path}.result`, row.result),
            conditions: entries(
              `${path}.conditions`,
              row.conditions,
              32,
              (line, field) => outcomeLine(field, line),
            ),
          };
        });
  if (outcomes && !outcomes.length)
    issue("outcomes", "needs at least one selected result");
  const result: StoredWorkflowPlan = {
    ...(o.acceptanceKind === undefined
      ? {}
      : {
          acceptanceKind: at("acceptanceKind", () =>
            acceptanceKind(o.acceptanceKind),
          ),
        }),
    ...(outcomes ? { outcomes } : {}),
    goal: words("goal", o.goal, 8192, true),
    design: words("design", o.design, 32768, true),
    decisions: words("decisions", o.decisions, 16384),
    acceptance: words("acceptance", o.acceptance, 16384, true),
    assumptions: words("assumptions", o.assumptions, 16384),
    investigations,
    areas,
    documents,
    policy: { installs: policy.installs },
    ...(o.parallel === undefined
      ? {}
      : { parallel: at("parallel", () => bool(o.parallel)) }),
    ...(o.continueFrom === undefined
      ? {}
      : {
          continueFrom: at("continueFrom", () => {
            try {
              return decodeId(o.continueFrom);
            } catch {
              throw new Error(
                "must be the UUID of a retained failed or canceled run",
              );
            }
          }),
        }),
    ...(o.testFile === undefined
      ? {}
      : { testFile: decodeTestFile(o.testFile) }),
    ...(o.testFiles === undefined
      ? {}
      : { testFiles: decodeTestFile(o.testFiles, "testFiles") }),
    ...(o.runnerInputs === undefined
      ? {}
      : { runnerInputs: decodeRunnerInputs(o.runnerInputs) }),
    ...(build === undefined ? {} : { build }),
    ...(links === undefined ? {} : { links }),
    ...(o.spec === undefined
      ? {}
      : {
          spec: o.spec === "" ? "" : words("spec", o.spec, 32768, true),
        }),
    ...(o.contract === undefined
      ? {}
      : { contract: at("contract", () => decodeGoalContract(o.contract)) }),
    ...(o.limits === undefined
      ? {}
      : { limits: at("limits", () => decodeEpicLimits(o.limits)) }),
    checks,
    setup: entries("setup", o.setup, 4, (value, path): WorkflowSetup => {
      const { placement, ...command } = fields(
        path,
        value,
        ["name", "command", "placement"],
        ["timeoutMs"],
      );
      if (o.delivery === "local-merge" && placement === "target")
        issue(
          `${path}.placement`,
          "target setup cannot run in an isolated delivery",
        );
      return {
        ...decodeWorkflowCheck(command, path),
        placement: at(`${path}.placement`, () =>
          oneOf(placement, ["target", "candidate", "worktree"] as const),
        ),
      };
    }),
    baselineChecks: entries(
      "baselineChecks",
      o.baselineChecks,
      WORKFLOW_LIMITS.checks,
      (entry, path) => decodeWorkflowCheck(entry, path, true),
    ),
    delivery: at("delivery", () => {
      try {
        return oneOf(o.delivery, ["local-merge", "working-copy"]);
      } catch {
        throw new Error("is local-merge or working-copy");
      }
    }),
  };
  if (o.repositoryCheckCount !== undefined)
    result.repositoryCheckCount = integer(
      o.repositoryCheckCount,
      0,
      checks.length,
    );
  if (o.agreementVersion !== undefined) {
    if (o.agreementVersion !== 1 || o.verificationMode !== undefined)
      throw new ContractError("invalid");
    result.agreementVersion = 1;
  } else if (o.verificationMode !== undefined) {
    result.verificationMode = oneOf(o.verificationMode, [
      "verify-green",
      "red-green",
    ]);
  }
  if (o.imageModel !== undefined) {
    if (result.agreementVersion !== 1) throw new ContractError("invalid");
    result.imageModel = decodeImageModelSelector(o.imageModel);
  }
  if (result.continueFrom !== undefined) {
    if (result.delivery !== "local-merge")
      issue("continueFrom", "requires local-merge delivery");
    if (result.parallel)
      issue("continueFrom", "cannot combine with parallel worktrees");
  }
  // Every worker receives all the agreed text, including per-result limits.
  const agreement = utf8Bytes(agreementText(result));
  if (agreement > WORKFLOW_LIMITS.context)
    issue(
      "plan",
      `goal, design, decisions, assumptions and acceptance${outcomes ? ", including selected outcomes," : ""} are ${agreement} bytes together (${(
        ["goal", "design", "decisions", "assumptions", "acceptance"] as const
      )
        .map((name) => `${name} ${utf8Bytes(result[name] ?? "")}`)
        .join(", ")}); together at most ${WORKFLOW_LIMITS.context}`,
    );
  const scope = utf8Bytes(workflowWrites(result).join(", "));
  if (scope > 16384)
    issue(
      "plan",
      `the write paths of build outputs and documents are ${scope} bytes together; at most 16384`,
    );
  for (const [path, value] of [
    ["goal", result.goal],
    ["design", result.design],
    ["decisions", result.decisions],
    ["acceptance", result.acceptance],
    ["assumptions", result.assumptions ?? ""],
    ...(result.spec === undefined
      ? []
      : ([["spec", result.spec]] as [string, string][])),
    ...(outcomes ?? []).flatMap((row, i): [string, string][] => [
      [`outcomes[${i}].result`, row.result],
      ...(row.choices ?? []).map((line, j): [string, string] => [
        `outcomes[${i}].choices[${j}]`,
        line,
      ]),
      ...row.conditions.map((line, j): [string, string] => [
        `outcomes[${i}].conditions[${j}]`,
        line,
      ]),
    ]),
    ...(["checks", "setup", "baselineChecks"] as const).flatMap((name) =>
      result[name].flatMap((c, i): [string, string][] => [
        [`${name}[${i}].name`, c.name],
        [`${name}[${i}].command`, c.command],
      ]),
    ),
    ...(result.build ?? []).flatMap((b, i): [string, string][] => [
      [`build[${i}].name`, b.name],
      [`build[${i}].command`, b.command],
    ]),
  ] as [string, string][])
    displayText(path, value);
  return result;
}
/** Historical snapshots are display data, not a second plan input. Preserve
 * the original keys and values, including a fixed route if one was stored.
 * In particular never turn a saved plan into a fresh proposal by stripping keys. */
export function isArchivedPlan(value: unknown): boolean {
  return (
    Object.hasOwn(value ?? {}, "version") ||
    Object.hasOwn(value ?? {}, "tasks") ||
    Object.hasOwn(value ?? {}, "testTools")
  );
}
export function readStoredPlan(value: unknown): StoredWorkflowPlan {
  if (!isArchivedPlan(value)) return decodePlan(value, true);
  canonicalJson(value, WORKFLOW_LIMITS.bytes);
  if (Object.hasOwn(value ?? {}, "testTools")) {
    const { testTools, ...terms } = value as Record<string, unknown>;
    list(testTools, 2, (t) => oneOf(t, ["biome", "typescript"]));
    decodePlan(terms, true);
    return value as WorkflowPlan;
  }
  const o = fields(
    "record",
    value,
    [
      "goal",
      "design",
      "decisions",
      "acceptance",
      "checks",
      "setup",
      "baselineChecks",
      "delivery",
    ],
    [
      "version",
      "tasks",
      "projectContext",
      "repairAttempts",
      "knowledge",
      "assumptions",
      "investigations",
      "areas",
      "documents",
      "reviewReads",
      "policy",
      "links",
      "build",
      "outcomes",
      "acceptanceKind",
    ],
  );
  // Validate what readers display. No defaults, upgrades or execution policy.
  if (o.version !== undefined) integer(o.version, 2, 7);
  else {
    text(o.projectContext, 16384);
    integer(o.repairAttempts, 0, 2);
    if (!Array.isArray(o.tasks) || !o.tasks.length)
      throw new ContractError("invalid");
  }
  text(o.goal, 8192, true);
  text(o.design, 32768, true);
  text(o.decisions, 16384);
  text(o.acceptance, 16384, true);
  oneOf(o.delivery, ["local-merge", "working-copy"]);
  if (o.assumptions !== undefined) text(o.assumptions, 16384);
  for (const field of ["checks", "baselineChecks", "setup"]) {
    const commands = list(o[field], WORKFLOW_LIMITS.checks, (item) => {
      const c = fields(
        field,
        item,
        ["name", "command"],
        ["timeoutMs", "tier", "target", "placement"],
      );
      text(c.name, 128, true);
      text(c.command, 4096, true);
      if (c.timeoutMs !== undefined) integer(c.timeoutMs, 100, 2147483647);
      if (c.placement !== undefined)
        oneOf(c.placement, ["target", "candidate", "worktree"]);
    });
    if (field === "checks" && !commands.length)
      throw new ContractError("invalid");
  }
  if (o.tasks !== undefined) {
    const tasks = list(o.tasks, WORKFLOW_LIMITS.tasks, (item) => {
      const t = fields(
        "task",
        item,
        ["id", "title", "instructions", "writes", "after"],
        ["reads"],
      );
      const writes = list(t.writes, 128, (p) => workflowPath(p));
      if (!writes.length || new Set(writes).size !== writes.length)
        throw new ContractError("invalid");
      return {
        id: taskId(t.id),
        title: text(t.title, 256, true),
        instructions: text(t.instructions, 8192, true),
        writes,
        after: list(t.after, WORKFLOW_LIMITS.tasks, (id) => taskId(id)),
      };
    });
    workflowOrder(tasks);
  }
  return value as WorkflowPlan;
}
/** Explicit marker appended when a summary field is clipped to fit context bounds. */
export const PLAN_SUMMARY_TRUNCATION_NOTICE =
  "\n\n[Truncated summary — authoritative full specification is retained in Goal Contract spec]";
/** Reserved headroom in `WORKFLOW_LIMITS.context` so sealing an authorized
 * `imageModel` onto `plan` after input validation never overflows 32 KiB. */
export const IMAGE_PERMISSION_HEADROOM = 640;

/** Browser-safe UTF-8 byte clip on valid code-point boundaries. */
function clipUtf8Bytes(value: string, maximum: number): string {
  if (maximum <= 0 || !value) return "";
  if (utf8Bytes(value) <= maximum) return value;
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = utf8Bytes(ch);
    if (used + size > maximum) break;
    out += ch;
    used += size;
  }
  return out;
}

/** UTF-8 byte clip on code-point boundaries (preferring a clean line break)
 * that always appends an explicit truncation notice when clipping occurs. */
export function clipUtf8WithNotice(
  value: string,
  maximum: number,
  notice: string,
): string {
  if (maximum <= 0 || !value) return "";
  if (utf8Bytes(value) <= maximum) return value;
  const noticeBytes = utf8Bytes(notice);
  if (maximum <= noticeBytes + 8)
    return clipUtf8Bytes(value, maximum).trimEnd();
  let prefix = clipUtf8Bytes(value, maximum - noticeBytes);
  const lastNewline = prefix.lastIndexOf("\n");
  if (lastNewline >= Math.floor(prefix.length * 0.75)) {
    prefix = prefix.slice(0, lastNewline);
  }
  const trimmed = prefix.trimEnd();
  const candidate = `${trimmed}${notice}`;
  return utf8Bytes(candidate) <= maximum
    ? candidate
    : `${clipUtf8Bytes(trimmed, maximum - noticeBytes).trimEnd()}${notice}`;
}

/** Clip a string so its `JSON.stringify(candidate)` encoding fits within
 * `maxJsonBytes` UTF-8 bytes without splitting code points or lines silently. */
export function fitJsonStringWithNotice(
  value: string,
  maxJsonBytes: number,
  notice: string,
): string {
  if (maxJsonBytes <= 2 || !value) return "";
  const encodedBytes = (s: string) => utf8Bytes(JSON.stringify(s));
  if (encodedBytes(value) <= maxJsonBytes) return value;
  const noticeOnly = notice.trimStart();
  if (encodedBytes(noticeOnly) >= maxJsonBytes) {
    // Even the notice alone exceeds budget; return the largest valid prefix of noticeOnly.
    const noticeChars = Array.from(noticeOnly);
    let lo = 0;
    let hi = noticeChars.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (encodedBytes(noticeChars.slice(0, mid).join("")) <= maxJsonBytes)
        lo = mid;
      else hi = mid - 1;
    }
    return noticeChars.slice(0, lo).join("");
  }
  const chars = Array.from(value);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const prefix = chars.slice(0, mid).join("");
    if (encodedBytes(`${prefix}${notice}`) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  let prefix = chars.slice(0, lo).join("");
  const lastNewline = prefix.lastIndexOf("\n");
  if (lastNewline >= Math.floor(prefix.length * 0.75)) {
    prefix = prefix.slice(0, lastNewline);
  }
  return `${prefix.trimEnd()}${notice}`;
}
function deriveCheckName(
  command: string,
  index: number,
  used: Set<string>,
): string {
  const base =
    command
      .trim()
      .replace(/\s+/gu, " ")
      .slice(0, 48)
      .replace(/[^a-zA-Z0-9._-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || `check-${index + 1}`;
  let name = base;
  let suffix = 2;
  while (used.has(name)) name = `${base}-${suffix++}`;
  used.add(name);
  return name;
}
function normalizeChecksInput(checks: unknown): unknown {
  if (!Array.isArray(checks)) return checks;
  const used = new Set<string>();
  for (const row of checks) {
    if (
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      typeof (row as { name?: unknown }).name === "string" &&
      (row as { name: string }).name.trim()
    )
      used.add((row as { name: string }).name.trim());
  }
  return checks.map((entry, i) => {
    if (typeof entry !== "string") return entry;
    const command = words(`checks[${i}]`, entry, 4096, true).trim();
    return {
      name: deriveCheckName(command, i, used),
      command,
      tier: "fast" as const,
    };
  });
}
const EPIC_INT_LIMIT_KEYS = [
  "maxWaves",
  "maxParallel",
  "maxTaskRetries",
  "maxWaveRetries",
  "maxScopeViolations",
  "maxVerifierRepairs",
] as const;

/** Validate optional coordinator `limits` overrides with exact subfield names
 * and bounds, absorbing zero-value placeholders (`0`/`null`) on strictly
 * positive optional caps (`maxBudgetUsd`, `maxWaves`, `maxParallel`).
 * Returns ONLY explicitly supplied fields so omitted `maxWaves` can default
 * from `milestones.length` after Markdown parsing. */
function decodeEpicLimitsInput(v: unknown): Partial<EpicLimits> {
  const o = fields("limits", v, [], [...EPIC_INT_LIMIT_KEYS, "maxBudgetUsd"]);
  const partial: Partial<EpicLimits> = {};
  for (const key of EPIC_INT_LIMIT_KEYS) {
    const raw = o[key];
    if (raw === undefined || raw === null) continue;
    const { min, max } = EPIC_LIMIT_BOUNDS[key];
    if (min > 0 && raw === 0) continue;
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      raw < min ||
      raw > max
    )
      issue(`limits.${key}`, `must be an integer between ${min} and ${max}`);
    partial[key] = raw;
  }
  const budget = o.maxBudgetUsd;
  if (budget !== undefined && budget !== null && budget !== 0) {
    const { minExclusive, max } = EPIC_LIMIT_BOUNDS.maxBudgetUsd;
    if (
      typeof budget !== "number" ||
      !Number.isFinite(budget) ||
      budget <= minExclusive ||
      budget > max
    )
      issue(
        "limits.maxBudgetUsd",
        `must be a positive number up to ${max} USD, or omit (or use 0/null) for no budget cap`,
      );
    partial.maxBudgetUsd = Number(budget.toFixed(6));
  }
  at("limits", () => normalizeEpicLimits(partial));
  return partial;
}

/** Complete omitted coordinator fields, then validate the same agreement that
 * will be displayed and bound to the user's approval. */
export function workflowPlanInput(
  v: unknown,
  handoff: {
    design?: readonly string[];
    current?: readonly string[];
    answers?: ReadonlyMap<string, string>;
    submittedDesign?: SubmittedDesignSnapshot;
    targetBranch?: string;
    projectChecks?: (extra: WorkflowCheck[]) => WorkflowCheck[];
  } = {},
): WorkflowPlan {
  if (v === null || typeof v !== "object" || Array.isArray(v))
    return issue("plan", "must be an object");
  if (Object.hasOwn(v, "runnerInputs"))
    issue(
      "runnerInputs",
      "omit this field; the owner binds the project inputs before approval",
    );
  if (Object.hasOwn(v, "testFiles"))
    issue(
      "testFiles",
      "omit this field; only the owner binds the batch command",
    );
  if (Object.hasOwn(v, "testFile"))
    issue(
      "testFile",
      "omit this field; the owner binds the project command before approval",
    );
  const plan = completed(v, {
    decisions: "",
    assumptions: "",
    investigations: [...(handoff.design ?? []), ...(handoff.current ?? [])],
    areas: [],
    documents: [],
    policy: {},
    setup: [],
    baselineChecks: [],
  });
  if (plan.continueFrom === "") delete plan.continueFrom;
  // Support slim `installs` boolean shorthand alongside `policy.installs`.
  if (Object.hasOwn(plan, "installs")) {
    if (typeof plan.installs !== "boolean")
      issue("installs", "must be true or false");
    if (
      plan.policy &&
      typeof plan.policy === "object" &&
      !Array.isArray(plan.policy)
    ) {
      const existing = (plan.policy as Record<string, unknown>).installs;
      if (
        existing !== undefined &&
        existing !== null &&
        existing !== plan.installs
      )
        issue("installs", "conflicts with policy.installs");
      plan.policy = {
        ...(plan.policy as Record<string, unknown>),
        installs: plan.installs,
      };
    } else if (plan.policy === undefined) {
      plan.policy = { installs: plan.installs };
    }
    delete plan.installs;
  }
  const rawLimits =
    plan.limits &&
    typeof plan.limits === "object" &&
    !Array.isArray(plan.limits)
      ? (plan.limits as Record<string, unknown>)
      : undefined;
  const explicitMaxParallel =
    rawLimits &&
    Object.hasOwn(rawLimits, "maxParallel") &&
    rawLimits.maxParallel != null
      ? rawLimits.maxParallel
      : undefined;
  const hasSpec = Object.hasOwn(plan, "spec");
  let explicitLimits: Partial<EpicLimits> | undefined;
  if (plan.limits !== undefined) {
    explicitLimits = decodeEpicLimitsInput(plan.limits);
    delete plan.limits;
  }
  let rawSpecForContract: string | undefined;
  let parsedSpec: ReturnType<typeof parseSpecMarkdown> | undefined;
  let specGoalText = "";
  let autoDecisions = false;
  let autoAcceptance = false;
  let autoDesign = false;
  if (hasSpec) {
    const specText = words("spec", plan.spec, EPIC_RAW_SPEC_BYTES, true);
    const goalText = words("goal", plan.goal, 8192, true);
    specGoalText = goalText;
    rawSpecForContract = specText;
    try {
      parsedSpec = parseSpecMarkdown(specText, {
        strict: true,
        maxMilestones: EPIC_MAX_WAVES,
      });
    } catch (error) {
      if (error instanceof SpecParseError) issue(error.field, error.detail);
      throw error;
    }
    if (plan.delivery === undefined) plan.delivery = "local-merge";
    autoDecisions =
      !Object.hasOwn(v, "decisions") && parsedSpec.nonGoals.length > 0;
    autoAcceptance = plan.acceptance === undefined;
    autoDesign = plan.design === undefined;
    // Single authoritative spec lives inside `plan.contract.spec` (stripped of
    // `## Milestones`); drop redundant `plan.spec` so 64-wave plans never copy
    // the full Markdown twice.
    delete plan.spec;
  } else if (explicitLimits !== undefined) {
    plan.limits = normalizeEpicLimits(explicitLimits);
  }
  if (
    plan.continueFrom === undefined &&
    plan.parallel === undefined &&
    plan.delivery === "local-merge" &&
    typeof explicitMaxParallel === "number" &&
    explicitMaxParallel > 1
  ) {
    plan.parallel = true;
  }
  // Resolve tool references only at publication. Stored plan rows carry the
  // actual choices beside their result; revalidation never looks them up anew.
  const answers = handoff.answers;
  const submittedDesign = handoff.submittedDesign;
  const autoBindDesign = hasSpec || submittedDesign !== undefined;
  if (
    answers &&
    !autoBindDesign &&
    (!Array.isArray(plan.outcomes) || !plan.outcomes.length)
  )
    issue(
      "outcomes",
      "provide the selected results and their conditions for this design submission",
    );
  if (
    (!answers || autoBindDesign) &&
    Array.isArray(plan.outcomes) &&
    !plan.outcomes.length
  )
    delete plan.outcomes;
  if (Array.isArray(plan.outcomes)) {
    const covered = new Set<string>();
    const { required, properties } = PLAN_OUTCOME_INPUT;
    const optional = Object.keys(properties).filter(
      (k) => !required.includes(k),
    );
    plan.outcomes = plan.outcomes.map((row, i) => {
      const path = `outcomes[${i}]`;
      const { result, conditions, kind, forQuestions } = fields(
        path,
        row,
        required,
        optional,
      );
      const referenced = new Set<string>();
      const choices = entries(
        `${path}.forQuestions`,
        forQuestions ?? [],
        12,
        (id, field) => {
          const key = words(field, id, 48, true);
          if (!answers)
            return issue(
              field,
              `${quoted(key)}: no submitted questions; omit the reference or use an empty list`,
            );
          const answer = answers.get(key);
          if (answer === undefined)
            return issue(
              field,
              `${quoted(key)} is not a question answered in this submission`,
            );
          if (referenced.has(key))
            return issue(
              field,
              `${quoted(key)} is already associated with this result`,
            );
          referenced.add(key);
          covered.add(key);
          return answer;
        },
      );
      const outcome = { result, conditions, ...(kind == null ? {} : { kind }) };
      if (!answers) return outcome;
      if (!choices.length) {
        if (!autoBindDesign && (plan.outcomes as unknown[]).length === 1)
          issue(
            `${path}.forQuestions`,
            "name the submitted questions for this result",
          );
        return outcome;
      }
      return { ...outcome, choices };
    });
    if (!autoBindDesign) {
      const missing = [...(answers?.keys() ?? [])].filter(
        (id) => !covered.has(id),
      );
      if (missing.length)
        issue(
          "outcomes",
          `associate each submitted answer with its result; missing: ${missing.join(", ")}`,
        );
    }
  }
  if (parsedSpec && (autoDecisions || autoAcceptance || autoDesign)) {
    const rawDecisions = autoDecisions
      ? parsedSpec.nonGoals.join("\n")
      : typeof plan.decisions === "string"
        ? plan.decisions
        : "";
    const rawAcceptance = autoAcceptance
      ? parsedSpec.acceptance || specGoalText
      : typeof plan.acceptance === "string"
        ? plan.acceptance
        : "";
    const rawDesign = autoDesign
      ? parsedSpec.design || parsedSpec.globalSpec || specGoalText
      : typeof plan.design === "string"
        ? plan.design
        : "";
    const skeletonOverhead =
      utf8Bytes(
        agreementText({
          goal: specGoalText,
          design: autoDesign ? "" : rawDesign,
          decisions: autoDecisions ? "" : rawDecisions,
          acceptance: autoAcceptance ? "" : rawAcceptance,
          assumptions:
            typeof plan.assumptions === "string" ? plan.assumptions : "",
          ...(Array.isArray(plan.outcomes)
            ? { outcomes: plan.outcomes as WorkflowPlan["outcomes"] }
            : {}),
          ...(plan.acceptanceKind === "behavior" ||
          plan.acceptanceKind === "preserve" ||
          plan.acceptanceKind === "command"
            ? { acceptanceKind: plan.acceptanceKind }
            : {}),
          checks: [],
          setup: [],
          baselineChecks: [],
          delivery: "local-merge",
        }),
      ) + IMAGE_PERMISSION_HEADROOM;
    const avail = Math.max(0, WORKFLOW_LIMITS.context - skeletonOverhead);
    const dBytes = autoDecisions ? utf8Bytes(rawDecisions) : 0;
    const aBytes = autoAcceptance ? utf8Bytes(rawAcceptance) : 0;
    const gBytes = autoDesign ? utf8Bytes(rawDesign) : 0;
    if (
      Math.min(dBytes, 16384) +
        Math.min(aBytes, 16384) +
        Math.min(gBytes, 32768) <=
      avail
    ) {
      if (autoDecisions)
        plan.decisions = clipUtf8WithNotice(
          rawDecisions,
          16384,
          PLAN_SUMMARY_TRUNCATION_NOTICE,
        );
      if (autoAcceptance)
        plan.acceptance = clipUtf8WithNotice(
          rawAcceptance,
          16384,
          PLAN_SUMMARY_TRUNCATION_NOTICE,
        );
      if (autoDesign)
        plan.design = clipUtf8WithNotice(
          rawDesign,
          32768,
          PLAN_SUMMARY_TRUNCATION_NOTICE,
        );
    } else {
      const dCap = autoDecisions ? Math.min(16384, dBytes, 4096, avail) : 0;
      const aCap = autoAcceptance
        ? Math.min(16384, aBytes, 8192, Math.max(0, avail - dCap))
        : 0;
      const gCap = autoDesign
        ? Math.min(32768, Math.max(0, avail - dCap - aCap))
        : 0;
      if (autoDecisions)
        plan.decisions = clipUtf8WithNotice(
          rawDecisions,
          dCap,
          PLAN_SUMMARY_TRUNCATION_NOTICE,
        );
      if (autoAcceptance)
        plan.acceptance = clipUtf8WithNotice(
          rawAcceptance,
          aCap,
          PLAN_SUMMARY_TRUNCATION_NOTICE,
        );
      if (autoDesign)
        plan.design = clipUtf8WithNotice(
          rawDesign,
          gCap,
          PLAN_SUMMARY_TRUNCATION_NOTICE,
        );
    }
  }
  // Omitted `links` and `build` stay undefined so admission can bind
  // what the repository itself declares; an explicit `[]` declares none.
  if (Object.hasOwn(v, "tasks"))
    issue(
      "tasks",
      "Current delivery agreements do not declare tasks; the service plans the execution route automatically",
    );
  if (Object.hasOwn(v, "version"))
    issue("version", "omit version; archived agreements are readonly");
  if (
    plan.policy &&
    typeof plan.policy === "object" &&
    !Array.isArray(plan.policy)
  )
    plan.policy = completed(plan.policy, { installs: false });
  if (Array.isArray(plan.investigations)) {
    const seen = new Set<string>();
    const deduped: unknown[] = [];
    for (const entry of plan.investigations) {
      const key =
        typeof entry === "string" ? (investigationId(entry) ?? entry) : null;
      if (key !== null) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      deduped.push(entry);
    }
    plan.investigations = deduped;
  }
  if (Array.isArray(plan.areas)) {
    const seen = new Set<string>();
    const deduped: unknown[] = [];
    for (const entry of plan.areas) {
      if (typeof entry === "string") {
        // Normalize benign trailing slashes on directory routes (e.g. "src/service/" -> "src/service")
        // matching .cadence/project.md notation, while leaving "/" or unsafe paths rejected downstream.
        const trimmed =
          entry.length > 1 && entry.endsWith("/")
            ? entry.replace(/\/+$/u, "")
            : entry;
        const normalized = trimmed || entry;
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        deduped.push(normalized);
        continue;
      }
      deduped.push(entry);
    }
    plan.areas = deduped;
  }
  if (plan.checks !== undefined)
    plan.checks = normalizeChecksInput(plan.checks);
  completeRows(plan, ["checks", "setup", "baselineChecks", "build", "links"]);
  if (
    handoff.projectChecks &&
    (plan.checks === undefined || Array.isArray(plan.checks))
  ) {
    const extra = (plan.checks ?? []).map((check, i) =>
      decodeWorkflowCheck(check, `checks[${i}]`, true),
    );
    plan.checks = handoff.projectChecks(extra);
  }
  if (
    hasSpec &&
    plan.contract === undefined &&
    rawSpecForContract !== undefined
  ) {
    const delivery = at("delivery", () => {
      try {
        return oneOf(plan.delivery, ["local-merge", "working-copy"] as const);
      } catch {
        throw new Error("is local-merge or working-copy");
      }
    });
    const installs =
      plan.policy &&
      typeof plan.policy === "object" &&
      !Array.isArray(plan.policy) &&
      typeof (plan.policy as { installs?: unknown }).installs === "boolean"
        ? (plan.policy as { installs: boolean }).installs
        : false;
    const builtContract = at("contract", () => {
      try {
        return buildGoalContract({
          goal: plan.goal as string,
          spec: rawSpecForContract!,
          delivery,
          installs,
          ...(handoff.targetBranch === undefined
            ? {}
            : { targetBranch: handoff.targetBranch }),
          ...(explicitLimits === undefined ? {} : { limits: explicitLimits }),
          ...(submittedDesign === undefined ? {} : { submittedDesign }),
          strict: true,
          stripMilestones: true,
        });
      } catch (error) {
        if (error instanceof SpecParseError) issue(error.field, error.detail);
        throw error;
      }
    });
    plan.contract = builtContract;
    if (explicitLimits !== undefined || builtContract.milestones.length > 1) {
      plan.limits = builtContract.limits;
    }
  }
  return decodeWorkflowPlan(plan);
}
/** An investigation request as the coordinator gave it: questions trimmed,
 * empty and repeated ones dropped, fields this contract does not know ignored.
 * What is left is refused by name when it cannot be asked. */
export function researchInput(v: unknown): {
  goal: string;
  questions: string[];
  roots?: string[];
} {
  if (v === null || typeof v !== "object" || Array.isArray(v))
    return issue("request", "must be an object with a goal and questions");
  const given = (key: string): unknown =>
    Object.getOwnPropertyDescriptor(v, key)?.value ?? undefined;
  const distinct = (name: string, value: unknown, maximum: number) => [
    ...new Set(
      entries(
        name,
        typeof value === "string" ? [value] : value,
        Number.MAX_SAFE_INTEGER,
        (entry, path) => words(path, entry, maximum).trim(),
      ).filter(Boolean),
    ),
  ];
  const questions = distinct("questions", given("questions"), 8192);
  if (!questions.length)
    issue("questions", "needs at least one question that is not empty");
  if (questions.length > WORKFLOW_LIMITS.questions)
    issue(
      "questions",
      `has ${questions.length} questions; one investigation takes at most ${WORKFLOW_LIMITS.questions}, so ask the others in a further call`,
    );
  const rawRoots = given("roots");
  const roots =
    rawRoots === undefined || rawRoots === null || rawRoots === false
      ? []
      : distinct("roots", rawRoots, 4096);
  if (roots.length > 8)
    issue("roots", `has ${roots.length} directories; at most 8`);
  return {
    goal: words("goal", given("goal"), 8192, true),
    questions,
    ...(roots.length ? { roots } : {}),
  };
}
/** The approved scope before the planner allocates assignments. */
export function workflowWrites(p: WorkflowPlan): string[] {
  return [
    ...new Set([...workflowBuildPaths(p.build ?? []), ...(p.documents ?? [])]),
  ];
}
/** Whether the owner may include this path in the observed write scope: a plain
 * repository path that names no credential, key or private-state file. */
export function workflowBoundary(path: string): boolean {
  try {
    if (workflowPath(path, true) !== path) return false;
  } catch {
    return false;
  }
  return !path
    .split("/")
    .some(
      (name) =>
        /^\.(?:ssh|aws|azure|gnupg|kube|npmrc|pypirc|netrc|pi)$/iu.test(name) ||
        /^(?:auth|models|credentials|service-account)\.json$/iu.test(name) ||
        /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/iu.test(name) ||
        /\.(?:pem|key|p12|pfx)$/iu.test(name),
    );
}
export function deliveryOutcomes(plan: WorkflowPlan) {
  return (plan.outcomes ?? [{ result: plan.acceptance, conditions: [] }]).map(
    (row, index) => ({
      ...row,
      id: `O${index + 1}`,
      kind: row.kind ?? plan.acceptanceKind ?? "behavior",
    }),
  );
}
/** Only for sealed agreements: before versioning, behavior implied test-first. */
export function isHistoricalTestFirst(plan: StoredWorkflowPlan): boolean {
  if (plan.verificationMode) return plan.verificationMode === "red-green";
  return (
    !plan.agreementVersion &&
    deliveryOutcomes(plan).some((row) => row.kind === "behavior")
  );
}
/** Compare a compatible continuation against the same terms under today's seal.
 * The original remains intact for digest checks. */
export function currentAgreementTerms(plan: StoredWorkflowPlan) {
  if (isArchivedPlan(plan) || isHistoricalTestFirst(plan))
    issue("continueFrom", "historical agreement is read-only");
  // A continuation is a new delivery, not a resumption of the original Send.
  const { verificationMode: _mode, imageModel: _image, ...terms } = plan;
  return { ...terms, agreementVersion: 1 as const };
}
export function readableOutcomes(p: WorkflowPlan): string {
  if (!p.outcomes || isArchivedPlan(p)) return "";
  const rows = p.outcomes.map(({ result, conditions, choices, kind }, i) =>
    [
      `O${i + 1} [${kind ?? p.acceptanceKind ?? "behavior"}] ${result}`,
      ...(choices ?? []).map((line) => `  Selected: ${line}`),
      ...conditions.map((line) => `  - ${line}`),
    ].join("\n"),
  );
  return `\n\n## Selected results and their binding execution limits\n${rows.join("\n\n")}`;
}
function imagePermission({ provider, model, api }: ImageModelSelector) {
  return `[cadence-image ${provider}/${model} ${api}]\nThe user authorized the Engineer to use only this image model and API for the agreed work in this run. No other paid services or purchases are authorized by this directive.`;
}
export const agreementText = (p: WorkflowPlan) =>
  `# ${p.goal}${readableOutcomes(p)}\n\nTechnical design: ${p.design}\n\nExplicit decisions and non-goals: ${p.decisions}${p.assumptions ? `\n\nAssumptions confirmed with the agreement: ${p.assumptions}` : ""}\n\nAcceptance: ${p.acceptance}${p.imageModel ? `\n\n${imagePermission(p.imageModel)}` : ""}`;
export function workflowContext(p: WorkflowPlan): string {
  return text(agreementText(p), WORKFLOW_LIMITS.context, true);
}
export function gitOid(value: unknown): string {
  const oid = text(value, 64, true);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid))
    throw new Error("Invalid Git object");
  return oid;
}
function localRef(value: unknown): string {
  const ref = text(value, 1024, true);
  if (
    !ref.startsWith("refs/heads/") ||
    /[\s~^:?*[\\]/u.test(ref) ||
    [...ref].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    ref.includes("..") ||
    ref.includes("@{") ||
    ref
      .split("/")
      .some(
        (p) =>
          !p || p.startsWith(".") || p.endsWith(".") || p.endsWith(".lock"),
      )
  )
    throw new Error("Invalid local ref");
  return ref;
}
function deliveryPath(value: unknown): string {
  const path = text(value, 4096, true);
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(path) || path.includes("\0"))
    throw new Error("Invalid delivery path");
  return path;
}
const DELIVERY_POLICIES = [
  "task-branch-v1",
  "task-branch-v2",
  "task-branch-v3",
] as const;
export function decodeDeliveryPlacement(value: unknown): DeliveryPlacement {
  const b = closed(
    value,
    Object.hasOwn(value ?? {}, "policy") ? ["policy", "target"] : ["target"],
  );
  const headed = Object.hasOwn((b.target ?? {}) as object, "head");
  const t = closed(b.target, [
    "checkoutRoot",
    "repository",
    "repositoryIdentity",
    "branch",
    ...(headed ? ["head"] : []),
  ]);
  return {
    ...(b.policy === undefined
      ? {}
      : { policy: oneOf(b.policy, DELIVERY_POLICIES) }),
    target: {
      checkoutRoot: deliveryPath(t.checkoutRoot),
      repository: deliveryPath(t.repository),
      repositoryIdentity: decodeHash(t.repositoryIdentity),
      branch: localRef(t.branch),
      ...(headed ? { head: gitOid(t.head) } : {}),
    },
  };
}
export function decodeDeliveryBinding(value: unknown): DeliveryBinding {
  const { policy, target } = decodeDeliveryPlacement(value);
  if (target.head === undefined) throw new Error("Unbound delivery target");
  return {
    ...(policy ? { policy } : {}),
    target: { ...target, head: target.head },
  };
}
export function decodeDeliveryObservation(value: unknown): DeliveryObservation {
  const d = closed(value, [
    "binding",
    "taskBranch",
    "worktreeRoot",
    ...(Object.hasOwn((value ?? {}) as object, "artifacts")
      ? ["artifacts"]
      : []),
    "preparation",
    "workspace",
    ...(Object.hasOwn((value ?? {}) as object, "lastCheckpoint")
      ? ["lastCheckpoint"]
      : []),
    ...(Object.hasOwn((value ?? {}) as object, "checkpointCount")
      ? ["checkpointCount"]
      : []),
    "candidate",
    "acceptance",
    "integration",
    ...(Object.hasOwn((value ?? {}) as object, "postChecks")
      ? ["postChecks"]
      : []),
    "cleanup",
  ]);
  const synced = Object.hasOwn((d.integration ?? {}) as object, "sync");
  const i = closed(d.integration, [
    "status",
    "before",
    "after",
    "reason",
    ...(synced ? ["sync"] : []),
  ]);
  const c = closed(d.cleanup, ["status", "reason"]);
  const step = (x: unknown) => text(x, 160, true);
  const acceptance = nullable(d.acceptance, (v) => {
    const tested = Object.hasOwn(v ?? {}, "baseline");
    const a = closed(v, [
      "candidate",
      "tree",
      "planDigest",
      "contextDigest",
      "checks",
      ...(tested
        ? [
            "baseline",
            Object.hasOwn(v ?? {}, "testFileCount")
              ? "testFileCount"
              : "caseCount",
            ...(Object.hasOwn(v ?? {}, "version") ? ["version"] : []),
          ]
        : ["review"]),
      ...(Object.hasOwn((v ?? {}) as object, "waived") ? ["waived"] : []),
      ...(Object.hasOwn((v ?? {}) as object, "group") ? ["group"] : []),
    ]);
    // An agreement's own checks, those of deliveries that landed beside it
    // and, for a group, those of every member.
    const checks = list(a.checks, ACCEPTANCE_CHECKS, step);
    if (!checks.length || new Set(checks).size !== checks.length)
      throw new Error("Invalid acceptance checks");
    if (tested && a.waived !== undefined)
      throw new Error("Invalid test acceptance");
    return {
      candidate: gitOid(a.candidate),
      tree: gitOid(a.tree),
      planDigest: decodeHash(a.planDigest),
      contextDigest: decodeHash(a.contextDigest),
      checks,
      ...(tested
        ? {
            ...(a.version === undefined
              ? {}
              : { version: integer(a.version, 6, 7) }),
            baseline: decodeHash(a.baseline),
            ...(a.testFileCount === undefined
              ? { caseCount: integer(a.caseCount, 0, 32) }
              : {
                  testFileCount: integer(a.testFileCount, 0, ACCEPTANCE_CHECKS),
                }),
          }
        : { review: step(a.review) }),
      ...(a.waived === undefined
        ? {}
        : {
            waived: list(a.waived, ACCEPTANCE_CHECKS, step).filter((id) =>
              checks.includes(id),
            ),
          }),
      ...(a.group === undefined
        ? {}
        : {
            group: (() => {
              const g = closed(a.group, ["run", "tip"]);
              return { run: decodeId(g.run), tip: gitOid(g.tip) };
            })(),
          }),
    };
  });
  const candidate = nullable(d.candidate, gitOid);
  if (acceptance && acceptance.candidate !== candidate)
    throw new Error("Stale candidate acceptance");
  const workspace = nullable(d.workspace, (v) => {
    const w = closed(v, [
      "head",
      ...(Object.hasOwn(v ?? {}, "candidateBase") ? ["candidateBase"] : []),
      "state",
      ...(Object.hasOwn((v ?? {}) as object, "mode") ? ["mode"] : []),
    ]);
    return {
      head: gitOid(w.head),
      ...(w.candidateBase === undefined
        ? {}
        : { candidateBase: gitOid(w.candidateBase) }),
      state: oneOf(w.state, [
        "preparing",
        "ready",
        "removed",
        "retained",
      ] as const),
      ...(w.mode === undefined
        ? {}
        : { mode: oneOf(w.mode, ["branch", "detached"] as const) }),
    };
  });
  const binding = decodeDeliveryBinding(d.binding),
    taskBranch = localRef(d.taskBranch);
  if (
    !taskBranch.startsWith("refs/heads/cadence/") ||
    (i.status === "applied" && i.after === null)
  )
    throw new Error("Inconsistent delivery evidence");
  return {
    binding,
    taskBranch,
    worktreeRoot: deliveryPath(d.worktreeRoot),
    ...(d.artifacts === undefined
      ? {}
      : {
          artifacts: list(d.artifacts, 256, (entry) => {
            const a = closed(entry, [
              "id",
              "path",
              "base",
              "head",
              "applied",
              "state",
            ]);
            return {
              id: taskId(a.id),
              path: deliveryPath(a.path),
              base: gitOid(a.base),
              head: gitOid(a.head),
              applied: nullable(a.applied, gitOid),
              state: oneOf(a.state, [
                "preparing",
                "ready",
                "removed",
                "retained",
              ] as const),
            };
          }),
        }),
    preparation: oneOf(d.preparation, ["pending", "ready", "unknown"]),
    workspace,
    ...(d.lastCheckpoint === undefined
      ? {}
      : { lastCheckpoint: nullable(d.lastCheckpoint, gitOid) }),
    ...(d.checkpointCount === undefined
      ? {}
      : { checkpointCount: integer(d.checkpointCount, 0, 1_000_000) }),
    candidate,
    acceptance,
    integration: {
      status: oneOf(i.status, [
        "pending",
        "blocked",
        "applying",
        "applied",
        "branch",
        "unknown",
      ]),
      before: gitOid(i.before),
      after: nullable(i.after, gitOid),
      reason: text(i.reason, 2048),
      ...(synced
        ? {
            sync: (() => {
              const carried = Object.hasOwn((i.sync ?? {}) as object, "backup");
              const s = closed(i.sync, [
                "mode",
                "worktree",
                ...(carried ? ["backup", "fused"] : []),
              ]);
              const mode = oneOf(s.mode, [
                "ref",
                "fast-forward",
                "wip",
              ] as const);
              if ((mode === "wip") !== carried)
                throw new Error("Inconsistent delivery evidence");
              const b = carried ? closed(s.backup, ["ref", "oid"]) : undefined;
              const ref = b ? text(b.ref, 128, true) : "";
              if (
                b &&
                !/^refs\/cadence\/wip-backup\/[0-9a-f-]{36}(?:--[0-9a-f-]{36})?$/u.test(
                  ref,
                )
              )
                throw new Error("Inconsistent delivery evidence");
              return {
                mode,
                worktree: nullable(s.worktree, deliveryPath),
                ...(b
                  ? {
                      backup: { ref, oid: gitOid(b.oid) },
                      fused: list(s.fused, 4096, (path) => workflowPath(path)),
                    }
                  : {}),
              };
            })(),
          }
        : {}),
    },
    ...(d.postChecks === undefined
      ? {}
      : {
          postChecks: oneOf(d.postChecks, [
            "not-run",
            "passed",
            "failed",
            "unknown",
          ] as const),
        }),
    cleanup: {
      status: oneOf(c.status, ["pending", "removed", "retained"]),
      reason: text(c.reason, 2048),
    },
  };
}
/** Historical placement records do not describe what a new approval permits. */
export function readableDelivery(
  binding?: DeliveryPlacement,
  base?: string,
): string {
  if (!binding) return "";
  const t = binding.target;
  if (binding.policy)
    return `Recorded target: ${t.branch}${t.head ? ` @ ${t.head}` : ""} in ${t.checkoutRoot}. Recorded policy: ${binding.policy}.`;
  return `Target: ${t.branch}${base ? " (continuation base " + base + ")" : t.head ? " @ " + t.head : " (its head when the run is admitted is the baseline)"} in ${t.checkoutRoot}. When the branch advances, the delivery is replayed onto its current head. Keep the task branch. The owner prepares isolated worktrees on admission, fixes the acceptance baseline, verifies the actual commit and advances the target in queue order. Each grouped member must pass its own checks at the group tip. Overlapping uncommitted edits are backed up and carried forward. If a verified delivery cannot safely land, the named task branch retains it.`;
}
/** Display projection only. A missing seal is not proof of missing edits.
 * In an interrupted run pending facts may simply not have been recorded. */
export function deliveryLabels(
  d: DeliveryObservation,
  status: WorkflowRun["status"],
) {
  const finished =
    status !== "running" && status !== "queued" && status !== "paused";
  const settled = finished && status !== "unknown";
  const beforeWorkspace =
    settled && d.workspace === null && d.preparation === "pending";
  const pending = (value: string) =>
    value !== "pending" || !finished
      ? value
      : settled
        ? "Not executed"
        : "Not recorded";
  return {
    preparation:
      d.preparation === "pending" && finished && !beforeWorkspace
        ? "Not recorded"
        : pending(d.preparation),
    missingCandidate: beforeWorkspace ? "Not executed" : "Not recorded",
    integration:
      d.integration.status === "branch"
        ? "Not merged; delivered on the task branch"
        : pending(d.integration.status),
    cleanup: pending(d.cleanup.status),
  } as const;
}
/** Presentation only. Never use a translated/derived status to decide acceptance. */
export function stepDisplayState(step: WorkflowStep) {
  return step.expectedRed ? "Expected baseline failure observed" : step.status;
}
export function readableCheckAcceptance({
  caseCount = 0,
  testFileCount = 0,
}: {
  caseCount?: number;
  testFileCount?: number;
}) {
  if (testFileCount)
    return (
      testFileCount + " verified test file(s) and repository checks passed"
    );
  return caseCount > 0
    ? caseCount + " named case(s) and repository checks passed"
    : "Required commands and repository checks passed";
}
export function hasReviewHistory(run: WorkflowRun) {
  return (
    !!run.delivery?.acceptance?.review ||
    run.phase === "reviewing" ||
    run.steps.some((step) => step.kind === "review")
  );
}
export function readableDeliveryRun(run: WorkflowRun): string {
  const d = run.delivery;
  if (!d)
    return run.verification &&
      (run.verification.caseCount !== undefined ||
        run.verification.testFileCount !== undefined)
      ? readableCheckAcceptance(run.verification)
      : "";
  const labels = deliveryLabels(d, run.status);
  const checkpointLine =
    d.lastCheckpoint !== undefined || d.checkpointCount !== undefined
      ? `\nLast confirmed checkpoint: ${d.lastCheckpoint ?? labels.missingCandidate}${d.checkpointCount ? ` (${d.checkpointCount} total)` : ""}`
      : "";
  return `Task branch: ${d.taskBranch}\nWorktree: ${d.worktreeRoot}\nTarget: ${d.binding.target.branch} @ ${d.binding.target.head}\nPreparation: ${labels.preparation}${checkpointLine}\nCandidate: ${d.candidate ?? labels.missingCandidate}\nAcceptance: ${d.acceptance ? `${d.acceptance.baseline !== undefined ? readableCheckAcceptance(d.acceptance) + " on" : "checks + automatic Agent review of"} ${d.acceptance.candidate}${d.acceptance.group ? ` (verified once, together with other deliveries, as ${d.acceptance.group.tip} in run ${d.acceptance.group.run})` : ""}` : labels.missingCandidate}\nIntegration: ${labels.integration}${d.integration.after ? ` @ ${d.integration.after}` : ""}${d.integration.sync ? ` (${d.integration.sync.worktree ? `fast-forward in ${d.integration.sync.worktree}${d.integration.sync.backup ? `, carrying over uncommitted changes to ${d.integration.sync.fused?.length ?? 0} file(s); as they were: ${d.integration.sync.backup.ref}` : ""}` : "branch reference only; no worktree had it checked out"})` : ""}${d.integration.reason ? ` — ${d.integration.reason}` : ""}${d.postChecks === undefined ? "" : `\nPost-merge checks: ${d.postChecks}`}\nWorktree cleanup: ${labels.cleanup}${d.cleanup.reason ? ` — ${d.cleanup.reason}` : ""}\nPolicy: keep the task branch; no push or deployment.`;
}
export function readableContinuation(
  continuation?: WorkflowContinuation,
): string {
  if (!continuation) return "";
  const { runId, base, files, frozen, amendment } = continuation;
  return [
    `Continuation from ${runId} at ${base}. Original terms and checks retained. Read-only source; fresh approval and verification.`,
    `Preserved files (${files.length}): ${JSON.stringify(files)}`,
    continuation.deleted.length &&
      `Deletions: ${JSON.stringify(continuation.deleted)}`,
    frozen?.length && `Historical frozen inputs: ${JSON.stringify(frozen)}`,
    amendment &&
      `Historical amendment (read-only):\n${JSON.stringify(amendment, null, 2)}`,
    `Source: ${continuation.digest}; agreement: ${continuation.agreement}; baseline: ${continuation.baseline}`,
  ]
    .filter(Boolean)
    .join("\n");
}
function decodeContinuation(value: unknown): WorkflowContinuation {
  const c = closed(value, [
    "runId",
    "base",
    "digest",
    "agreement",
    "baseline",
    "files",
    ...(Object.hasOwn(value ?? {}, "frozen") ? ["frozen"] : []),
    "deleted",
    ...(Object.hasOwn(value ?? {}, "amendment") ? ["amendment"] : []),
  ]);
  const paths = (v: unknown) =>
    list(v, WORKFLOW_LIMITS.scope, (path) => workflowPath(path, true));
  const files = paths(c.files),
    frozen = c.frozen === undefined ? undefined : paths(c.frozen),
    deleted = paths(c.deleted);
  const amendment =
    c.amendment === undefined ? undefined : decodeFrozenTestDefect(c.amendment);
  if (
    !files.length ||
    new Set(files).size !== files.length ||
    frozen?.some((path) => !files.includes(path) || deleted.includes(path)) ||
    deleted.some((path) => !files.includes(path)) ||
    amendment?.changes.some((edit) => !frozen?.includes(edit.path))
  )
    throw new ContractError("invalid");
  return {
    runId: decodeId(c.runId),
    base: gitOid(c.base),
    digest: decodeHash(c.digest),
    agreement: decodeHash(c.agreement),
    baseline: decodeHash(c.baseline),
    files,
    ...(frozen ? { frozen } : {}),
    deleted,
    ...(amendment ? { amendment } : {}),
  };
}
export function decodeWorkflowProposal(v: unknown): WorkflowProposal {
  const hasDisplay = Object.hasOwn(v ?? {}, "display");
  const o = closed(v, [
    "id",
    "epoch",
    "digest",
    "observation",
    "model",
    "plan",
    "cwd",
    ...(Object.hasOwn(v ?? {}, "checkoutRoot") ? ["checkoutRoot"] : []),
    ...(Object.hasOwn(v ?? {}, "delivery") ? ["delivery"] : []),
    ...(Object.hasOwn(v ?? {}, "continuation") ? ["continuation"] : []),
    ...(Object.hasOwn(v ?? {}, "revalidatedFrom") ? ["revalidatedFrom"] : []),
    ...(Object.hasOwn(v ?? {}, "roleModels") ? ["roleModels"] : []),
    ...(hasDisplay ? ["display"] : []),
  ]);
  const plan = readStoredPlan(o.plan);
  const continuation =
    o.continuation === undefined
      ? undefined
      : decodeContinuation(o.continuation);
  if (plan.agreementVersion && continuation?.frozen !== undefined)
    throw new ContractError("invalid");
  if (continuation?.runId !== plan.continueFrom)
    throw new ContractError("invalid");
  return {
    ...(o.roleModels === undefined
      ? {}
      : { roleModels: decodeRoleMap(o.roleModels, decodeRoleBinding) }),
    ...(o.revalidatedFrom === undefined
      ? {}
      : { revalidatedFrom: decodeId(o.revalidatedFrom) }),
    ...(o.delivery === undefined
      ? {}
      : { delivery: decodeDeliveryPlacement(o.delivery) }),
    ...(continuation ? { continuation } : {}),
    id: decodeId(o.id),
    epoch: decodeId(o.epoch),
    digest: decodeHash(o.digest),
    observation: decodeHash(o.observation),
    model: decodeChoiceVersion(o.model),
    plan,
    cwd: text(o.cwd, 4096, true),
    ...(o.checkoutRoot === undefined
      ? {}
      : { checkoutRoot: text(o.checkoutRoot, 4096, true) }),
    ...(hasDisplay
      ? {
          display: (() => {
            const d = closed(o.display, [
              "model",
              "branch",
              ...["runtime", "baseCommit"].filter((key) =>
                Object.hasOwn(o.display ?? {}, key),
              ),
            ]);
            return {
              ...(d.runtime === undefined
                ? {}
                : { runtime: text(d.runtime, 4096, true) }),
              model: text(d.model, 1024, true),
              branch: text(d.branch, 1024),
              ...(d.baseCommit === undefined
                ? {}
                : { baseCommit: text(d.baseCommit, 64) }),
            };
          })(),
        }
      : {}),
  };
}
export function decodeWorkflowRequest(v: unknown): WorkflowRequest {
  const action = Object.getOwnPropertyDescriptor(v ?? {}, "action")?.value;
  if (action === "research") {
    const o = closed(v, [
      "action",
      "goal",
      "questions",
      "model",
      ...(Object.hasOwn(v ?? {}, "roots") ? ["roots"] : []),
    ]);
    const questions = list(o.questions, WORKFLOW_LIMITS.questions, (q) =>
      text(q, 8192, true),
    );
    if (!questions.length) throw new Error("Research needs a question");
    const roots =
      o.roots === undefined
        ? undefined
        : list(o.roots, 8, (p) => text(p, 4096, true));
    if (roots && !roots.length)
      throw new Error("Research needs a specific root");
    return {
      action,
      goal: text(o.goal, 8192, true),
      questions,
      ...(roots ? { roots } : {}),
      model: decodeChoiceVersion(o.model),
    };
  }
  if (action === "deliver") {
    const o = closed(v, [
      "action",
      "plan",
      "model",
      ...(Object.hasOwn(v ?? {}, "imageGrant") ? ["imageGrant"] : []),
    ]);
    return {
      action,
      ...(o.imageGrant === undefined
        ? {}
        : { imageGrant: decodeImageGrant(o.imageGrant) }),
      plan:
        Object.hasOwn(o.plan ?? {}, "continueFrom") &&
        !Object.hasOwn(o.plan ?? {}, "goal")
          ? decodeContinuationInput(o.plan)
          : decodeWorkflowPlan(o.plan),
      model: decodeChoiceVersion(o.model),
    };
  }
  if (action === "resume") {
    const o = closed(v, [
      "action",
      "runId",
      "breakerId",
      "decision",
      ...["note", "controlRevision"].filter((k) => Object.hasOwn(v ?? {}, k)),
    ]);
    return {
      action,
      runId: decodeId(o.runId),
      breakerId: decodeEpicEntityId(o.breakerId),
      decision: oneOf(o.decision, CIRCUIT_BREAKER_DECISIONS),
      ...(o.note === undefined ? {} : { note: text(o.note, 2048) }),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    };
  }
  if (action === "rollback-wave") {
    const o = closed(v, [
      "action",
      "runId",
      "waveIndex",
      ...(Object.hasOwn(v ?? {}, "controlRevision") ? ["controlRevision"] : []),
    ]);
    return {
      action,
      runId: decodeId(o.runId),
      waveIndex: integer(o.waveIndex, 0, 1024),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    };
  }
  if (action === "pause") {
    const o = closed(v, [
      "action",
      "runId",
      "mode",
      ...["executionId", "controlRevision"].filter((k) =>
        Object.hasOwn(v ?? {}, k),
      ),
    ]);
    return {
      action,
      runId: decodeId(o.runId),
      mode: oneOf(o.mode, PAUSE_MODES),
      ...(o.executionId === undefined
        ? {}
        : { executionId: decodeId(o.executionId) }),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    };
  }
  if (action === "breakpoints") {
    const o = closed(v, [
      "action",
      "runId",
      "breakpoints",
      ...(Object.hasOwn(v ?? {}, "controlRevision") ? ["controlRevision"] : []),
    ]);
    return {
      action,
      runId: decodeId(o.runId),
      breakpoints: list(o.breakpoints, EPIC_MAX_WAVES, decodeMilestoneId),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    };
  }
  if (action === "amend-draft") {
    const o = closed(v, [
      "action",
      "runId",
      "baseRevision",
      "baseContractDigest",
      "summary",
      ...[
        "operations",
        "goal",
        "globalSpec",
        "nonGoals",
        "checks",
        "installs",
        "limits",
        "conversationId",
      ].filter((k) => Object.hasOwn(v ?? {}, k)),
    ]);
    return {
      action,
      runId: decodeId(o.runId),
      baseRevision: integer(o.baseRevision, 1, 10_000),
      baseContractDigest: decodeHash(o.baseContractDigest),
      summary: text(o.summary, 2048, true),
      ...(o.operations === undefined
        ? {}
        : {
            operations: list(
              o.operations,
              EPIC_MAX_WAVES * 2,
              decodeAmendmentOperation,
            ),
          }),
      ...(o.goal === undefined ? {} : { goal: text(o.goal, 8192, true) }),
      ...(o.globalSpec === undefined
        ? {}
        : { globalSpec: text(o.globalSpec, 32768) }),
      ...(o.nonGoals === undefined
        ? {}
        : { nonGoals: list(o.nonGoals, 32, (n) => text(n, 1024, true)) }),
      ...(o.checks === undefined
        ? {}
        : {
            checks: list(o.checks, WORKFLOW_LIMITS.checks, (c) =>
              decodeWorkflowCheck(c, "checks", true),
            ),
          }),
      ...(o.installs === undefined ? {} : { installs: bool(o.installs) }),
      ...(o.limits === undefined
        ? {}
        : { limits: decodeEpicLimitsInput(o.limits) }),
      ...(o.conversationId === undefined
        ? {}
        : { conversationId: text(o.conversationId, 128, true) }),
    };
  }
  if (action === "amend-decision") {
    const o = closed(v, [
      "action",
      "runId",
      "draftDigest",
      "decision",
      ...["controlRevision", "note"].filter((k) => Object.hasOwn(v ?? {}, k)),
    ]);
    return {
      action,
      runId: decodeId(o.runId),
      draftDigest: decodeHash(o.draftDigest),
      decision: oneOf(o.decision, AMENDMENT_DECISIONS),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
      ...(o.note === undefined ? {} : { note: text(o.note, 2048) }),
    };
  }
  const o = closed(v, [
    "action",
    "runId",
    ...(Object.hasOwn(v ?? {}, "executionId") ? ["executionId"] : []),
  ]);
  return {
    action: oneOf(o.action, ["cancel"]),
    runId: decodeId(o.runId),
    ...(o.executionId === undefined
      ? {}
      : { executionId: decodeId(o.executionId) }),
  };
}
/** Readonly decoder for retained `accepted.json` files, accepting both current
 * `deliver`/`research` records and historical `execute` records. */
export function decodeHistoricalWorkflowRequest(
  v: unknown,
): HistoricalWorkflowRequest {
  const action = Object.getOwnPropertyDescriptor(v ?? {}, "action")?.value;
  if (action === "execute") {
    const o = closed(v, ["action", "proposalId", "digest", "grant"]);
    return {
      action,
      proposalId: decodeId(o.proposalId),
      digest: decodeHash(o.digest),
      grant: decodeId(o.grant),
    };
  }
  if (action === "deliver") {
    const o = closed(v, ["action", "plan", "model"]);
    if (Object.hasOwn(o.plan ?? {}, "verificationMode"))
      return {
        action,
        plan: decodePlan(o.plan, true),
        model: decodeChoiceVersion(o.model),
      };
    if (Object.hasOwn(o.plan ?? {}, "amendment")) {
      const { amendment, ...terms } = o.plan as Record<string, unknown>;
      const plan = {
        ...decodeContinuationInput(terms),
        amendment:
          amendment === "unchanged"
            ? amendment
            : decodeFrozenTestDefect(amendment),
      };
      return { action, plan, model: decodeChoiceVersion(o.model) };
    }
  }
  return decodeWorkflowRequest(v);
}
export function decodeWorkflowRun(v: unknown): WorkflowRun {
  const o = closed(v, [
    "id",
    "epoch",
    "goal",
    "status",
    "phase",
    "steps",
    "notice",
    "mergedCommit",
    "humanReviewed",
    ...["agreementVersion", "quality", "stage"].filter((k) =>
      Object.hasOwn(v ?? {}, k),
    ),
    ...(Object.hasOwn(v ?? {}, "stepsBefore") ? ["stepsBefore"] : []),
    ...(Object.hasOwn(v ?? {}, "roleModels") ? ["roleModels"] : []),
    ...(Object.hasOwn(v ?? {}, "modelChanges") ? ["modelChanges"] : []),
    ...(Object.hasOwn(v ?? {}, "revision") ? ["revision"] : []),
    ...(Object.hasOwn(v ?? {}, "scope") ? ["scope"] : []),
    ...(Object.hasOwn(v ?? {}, "changedFiles") ? ["changedFiles"] : []),
    ...(Object.hasOwn(v ?? {}, "changedFilesTotal")
      ? ["changedFilesTotal"]
      : []),
    ...(Object.hasOwn(v ?? {}, "retained") ? ["retained"] : []),
    ...(Object.hasOwn(v ?? {}, "deviations") ? ["deviations"] : []),
    ...(Object.hasOwn(v ?? {}, "tasks") ? ["tasks"] : []),
    ...(Object.hasOwn(v ?? {}, "verification") ? ["verification"] : []),
    ...(Object.hasOwn(v ?? {}, "diagnostics") ? ["diagnostics"] : []),
    ...(Object.hasOwn(v ?? {}, "execution") ? ["execution"] : []),
    ...(Object.hasOwn(v ?? {}, "delivery") ? ["delivery"] : []),
    ...(Object.hasOwn(v ?? {}, "epic") ? ["epic"] : []),
  ]);
  const status = (x: unknown) =>
    oneOf(x, [
      "running",
      "completed",
      "failed",
      "canceled",
      "timeout",
      "unknown",
    ] as const);
  if (o.humanReviewed !== false)
    throw new Error("Automatic execution is not human review");
  return {
    ...(o.agreementVersion === undefined
      ? {}
      : { agreementVersion: integer(o.agreementVersion, 6, 7) }),
    ...(o.stage === undefined
      ? {}
      : { stage: oneOf(o.stage, executionStages) }),
    ...(o.quality === undefined
      ? {}
      : {
          quality: (() => {
            const q = closed(o.quality, ["changed", "reverted"]);
            return {
              changed: integer(q.changed, 0),
              reverted: bool(q.reverted),
            };
          })(),
        }),
    ...(o.verification === undefined
      ? {}
      : {
          verification: (() => {
            const tested =
              o.stage !== undefined ||
              o.agreementVersion !== undefined ||
              Object.hasOwn(o.verification ?? {}, "caseCount") ||
              Object.hasOwn(o.verification ?? {}, "testFileCount");
            const count = Object.hasOwn(o.verification ?? {}, "testFileCount")
              ? "testFileCount"
              : "caseCount";
            const evidence = closed(o.verification, [
              "id",
              "source",
              "steps",
              ...(tested ? [count] : []),
            ]);
            return {
              id: decodeId(evidence.id),
              ...(tested
                ? {
                    [count]: integer(evidence[count], 0, ACCEPTANCE_CHECKS),
                  }
                : {}),
              source: decodeHash(evidence.source),
              steps: list(evidence.steps, ACCEPTANCE_CHECKS + 1, (v) =>
                text(v, 160, true),
              ),
            };
          })(),
        }),
    ...(o.roleModels === undefined
      ? {}
      : { roleModels: decodeRoleMap(o.roleModels, decodeRoleBinding) }),
    ...(o.modelChanges === undefined
      ? {}
      : {
          modelChanges: list(
            o.modelChanges,
            MAX_ROLE_CHANGES,
            decodeRoleChange,
          ),
        }),
    ...(o.stepsBefore === undefined
      ? {}
      : { stepsBefore: integer(o.stepsBefore, 0) }),
    ...(o.revision === undefined ? {} : { revision: integer(o.revision, 0) }),
    ...(o.retained === undefined
      ? {}
      : { retained: decodeRetainedSummary(o.retained) }),
    ...(o.scope === undefined
      ? {}
      : {
          scope: list(o.scope, WORKFLOW_LIMITS.scope, (path) =>
            workflowPath(path),
          ),
        }),
    ...(o.changedFiles === undefined
      ? {}
      : {
          changedFiles: list(o.changedFiles, WORKFLOW_LIMITS.scope, (path) =>
            text(path, 1024, true),
          ),
        }),
    ...(o.changedFilesTotal === undefined
      ? {}
      : { changedFilesTotal: integer(o.changedFilesTotal, 0) }),
    ...(o.deviations === undefined
      ? {}
      : {
          deviations: list(o.deviations, WORKFLOW_DEVIATIONS, (value) => {
            const d = closed(value, [
              "revision",
              "item",
              "reason",
              "delivered",
              "waives",
            ]);
            return {
              revision: integer(d.revision, 0),
              item: text(d.item, 2048, true),
              reason: text(d.reason, 4096, true),
              delivered: text(d.delivered, 4096, true),
              waives: list(d.waives, 16, (name) => text(name, 128, true)),
            };
          }),
        }),
    ...(o.tasks === undefined
      ? {}
      : {
          tasks: list(o.tasks, WORKFLOW_LIMITS.route, (value) => {
            const t = closed(value, [
              "id",
              "title",
              "after",
              "state",
              ...(Object.hasOwn((value ?? {}) as object, "revision")
                ? ["revision"]
                : []),
            ]);
            return {
              id: taskId(t.id),
              title: text(t.title, 256, true),
              after: list(t.after, WORKFLOW_LIMITS.tasks, (id) => taskId(id)),
              state: oneOf(t.state, WORKFLOW_TASK_STATES),
              ...(t.revision === undefined
                ? {}
                : { revision: integer(t.revision, 1, 1_000_000) }),
            };
          }),
        }),
    ...(o.delivery === undefined
      ? {}
      : { delivery: decodeDeliveryObservation(o.delivery) }),
    ...(o.execution === undefined
      ? {}
      : { execution: decodeExecutionContext(o.execution) }),
    ...(o.diagnostics === undefined
      ? {}
      : { diagnostics: decodeWorkflowDiagnostics(o.diagnostics) }),
    ...(o.epic === undefined ? {} : { epic: decodeEpicProjection(o.epic) }),
    id: decodeId(o.id),
    epoch: decodeId(o.epoch),
    goal: text(o.goal, 8192),
    status:
      o.status === "queued"
        ? "queued"
        : o.status === "paused"
          ? "paused"
          : status(o.status),
    phase: oneOf(o.phase, [
      "research",
      "planning",
      "implementing",
      "verifying",
      "reviewing",
      "recovering",
      "learning",
      "integrating",
      "finished",
    ]),
    notice: text(o.notice, 2048),
    mergedCommit: nullable(o.mergedCommit, (s) => text(s, 64, true)),
    humanReviewed: false,
    steps: list(o.steps, 256, (v) => {
      const linked =
        v !== null && typeof v === "object" && Object.hasOwn(v, "childRunId");
      const s = closed(v, [
        "id",
        "kind",
        "status",
        "text",
        "exitCode",
        "truncated",
        ...(Object.hasOwn(v ?? {}, "waveIndex") ? ["waveIndex"] : []),
        ...(Object.hasOwn(v ?? {}, "milestoneId") ? ["milestoneId"] : []),
        ...(Object.hasOwn(v ?? {}, "attemptNo") ? ["attemptNo"] : []),
        ...(Object.hasOwn(v ?? {}, "workerFailure") ? ["workerFailure"] : []),
        ...(Object.hasOwn(v ?? {}, "timing") ? ["timing"] : []),
        ...(Object.hasOwn(v ?? {}, "runtime") ? ["runtime"] : []),
        ...(linked ? ["childRunId"] : []),
        ...(Object.hasOwn(v ?? {}, "investigation") ? ["investigation"] : []),
        ...(Object.hasOwn(v ?? {}, "expectedRed") ? ["expectedRed"] : []),
        ...(Object.hasOwn(v ?? {}, "model") ? ["model"] : []),
        ...(Object.hasOwn(v ?? {}, "live") ? ["live"] : []),
      ]);
      if (
        Object.hasOwn(s, "expectedRed") &&
        (s.expectedRed !== true ||
          s.kind !== "check" ||
          s.status !== "failed" ||
          typeof s.exitCode !== "number" ||
          s.exitCode === 0 ||
          [126, 127, 9009].includes(s.exitCode))
      )
        throw new ContractError("invalid");
      if (
        s.investigation !== undefined &&
        (s.kind !== "research" || s.status !== "completed")
      )
        throw new ContractError("invalid");
      return {
        ...(s.expectedRed ? { expectedRed: true as const } : {}),
        ...(s.workerFailure === undefined
          ? {}
          : { workerFailure: decodeWorkerFailure(s.workerFailure) }),
        ...(s.live === undefined
          ? {}
          : {
              live: (() => {
                const live = s.live as Record<string, unknown>;
                const l = closed(live, [
                  "toolCount",
                  ...[
                    "currentTool",
                    "currentTarget",
                    "contextTokens",
                    "contextWindow",
                    "firstTokenMs",
                    "costUsd",
                  ].filter((key) => Object.hasOwn(live, key)),
                ]);
                return {
                  toolCount: integer(l.toolCount, 0, 1_000_000),
                  ...(l.currentTool === undefined
                    ? {}
                    : { currentTool: text(l.currentTool, 128) }),
                  ...(l.currentTarget === undefined
                    ? {}
                    : { currentTarget: text(l.currentTarget, 1024) }),
                  ...(l.contextTokens === undefined
                    ? {}
                    : {
                        contextTokens: integer(
                          l.contextTokens,
                          0,
                          Number.MAX_SAFE_INTEGER,
                        ),
                      }),
                  ...(l.contextWindow === undefined
                    ? {}
                    : {
                        contextWindow: integer(
                          l.contextWindow,
                          1,
                          Number.MAX_SAFE_INTEGER,
                        ),
                      }),
                  ...(l.firstTokenMs === undefined
                    ? {}
                    : { firstTokenMs: integer(l.firstTokenMs, 0, 2147483647) }),
                  ...(l.costUsd === undefined
                    ? {}
                    : {
                        costUsd: (() => {
                          const cost = l.costUsd;
                          if (
                            typeof cost !== "number" ||
                            !Number.isFinite(cost) ||
                            cost < 0 ||
                            cost > 1_000_000_000
                          )
                            throw new ContractError("invalid");
                          return Number(cost.toFixed(6));
                        })(),
                      }),
                };
              })(),
            }),
        ...(s.model === undefined
          ? {}
          : { model: decodeModelSelector(s.model) }),
        ...(s.timing === undefined
          ? {}
          : { timing: decodeWorkflowTiming(s.timing) }),
        ...(s.runtime === undefined
          ? {}
          : {
              runtime: (() => {
                const r = closed(s.runtime, ["sdkVersion", "workerHash"]);
                return {
                  sdkVersion: text(r.sdkVersion, 128, true),
                  workerHash: decodeHash(r.workerHash),
                };
              })(),
            }),
        id: text(s.id, 160, true),
        ...(s.waveIndex === undefined
          ? {}
          : { waveIndex: integer(s.waveIndex, 0, 1024) }),
        ...(s.milestoneId === undefined
          ? {}
          : { milestoneId: decodeMilestoneId(s.milestoneId) }),
        ...(s.attemptNo === undefined
          ? {}
          : { attemptNo: integer(s.attemptNo, 1, 100_000) }),
        ...(linked ? { childRunId: decodeId(s.childRunId) } : {}),
        ...(s.investigation === undefined
          ? {}
          : { investigation: decodeId(s.investigation) }),
        kind: oneOf(s.kind, [
          "research",
          "planning",
          "implementation",
          "quality",
          "diagnosis",
          "knowledge",
          "review",
          "check",
          "checkpoint",
          "git",
        ]),
        status:
          s.kind === "review" && s.status === "rejected"
            ? "rejected"
            : s.kind === "check" && s.status === "not-run"
              ? "not-run"
              : s.kind === "planning" && s.status === "blocked"
                ? "blocked"
                : ["implementation", "quality", "knowledge"].includes(
                      s.kind as string,
                    ) && ["partial", "blocked"].includes(s.status as string)
                  ? oneOf(s.status, ["partial", "blocked"])
                  : status(s.status),
        text: text(s.text, 65536),
        exitCode: nullable(s.exitCode, (n) =>
          integer(n, -2147483648, 2147483647),
        ),
        truncated: bool(s.truncated),
      };
    }),
  };
}
export function decodeWorkflowResponse(v: unknown): WorkflowResponse {
  const o = closed(v, ["type", "run"]);
  return { type: oneOf(o.type, ["run"]), run: decodeWorkflowRun(o.run) };
}
const readableCheck = (c: WorkflowCheck, tier = false) => {
  const tags: string[] = [];
  if (tier) tags.push(c.tier ?? "fast");
  if (c.scope) tags.push(c.scope);
  if (c.exclusive) tags.push("exclusive");
  if (c.resourceLock) tags.push(`lock:${c.resourceLock}`);
  return `${c.name}${tags.length ? ` [${tags.join(", ")}]` : ""}: ${c.command} (${c.timeoutMs === undefined ? "no timeout" : `${c.timeoutMs}ms`})`;
};
const readableBuild = (b: WorkflowBuild) =>
  `${b.name}: ${b.command} (${b.timeoutMs === undefined ? "no timeout" : `${b.timeoutMs}ms`})${b.outputs.length ? ` -> outputs: ${b.outputs.join(", ")}` : ""}${b.refreshes?.length ? ` -> refreshes: ${b.refreshes.join(", ")}` : ""}`;
const readableLink = (l: WorkflowSetupLink) =>
  `[${l.placement ?? "worktree"}] ${l.path} -> ${l.source ?? l.path}`;
export function readableWorkflowPlan(p: StoredWorkflowPlan): string {
  if (isArchivedPlan(p))
    return `# ${p.goal}\n\nHistorical agreement (read-only).\n\n${JSON.stringify(p, null, 2)}`;
  const local = p.delivery === "local-merge";
  const sections = [
    `# ${p.goal}${readableOutcomes(p)}`,
    `## Technical design\n${p.design}`,
    `## Decisions\n${p.decisions}`,
    `## Acceptance\n${p.acceptance}`,
    p.imageModel && imagePermission(p.imageModel),
    p.contract?.milestones?.length &&
      p.contract.milestones.length > 1 &&
      `## Milestones (${p.contract.milestones.length})\n${p.contract.milestones
        .map(
          (m) =>
            `- [${m.id}] ${m.title}${m.dependsOn?.length ? ` (after: ${m.dependsOn.join(", ")})` : ""} — ${m.acceptance}`,
        )
        .join("\n")}`,
    p.contract?.spec &&
      (p.contract.milestones.length > 1 ||
        p.design.includes(PLAN_SUMMARY_TRUNCATION_NOTICE) ||
        p.acceptance.includes(PLAN_SUMMARY_TRUNCATION_NOTICE) ||
        p.decisions.includes(PLAN_SUMMARY_TRUNCATION_NOTICE)) &&
      `## Specification\n${p.contract.spec}`,
    p.contract?.limits &&
      p.contract.milestones.length > 1 &&
      `## Limits\nmaxWaves=${p.contract.limits.maxWaves}, maxParallel=${p.contract.limits.maxParallel}, maxTaskRetries=${p.contract.limits.maxTaskRetries}, maxWaveRetries=${p.contract.limits.maxWaveRetries}, maxScopeViolations=${p.contract.limits.maxScopeViolations}, maxVerifierRepairs=${p.contract.limits.maxVerifierRepairs}${p.contract.limits.maxBudgetUsd !== undefined ? `, maxBudgetUsd=$${p.contract.limits.maxBudgetUsd}` : ""}`,
    !p.outcomes &&
      `Acceptance baseline: ${p.acceptanceKind === "command" ? "declared executable checks for documents or builds" : p.acceptanceKind === "preserve" ? "existing observable behavior, passing baseline required" : "new or corrected behavior"}`,
    isHistoricalTestFirst(p)
      ? "Historical test-first agreement (read-only)."
      : "Code and tests may change together. The owner verifies the final candidate.",
    `## Assumptions (confirmed by approval)\n${p.assumptions || "None beyond the decisions above."}`,
    p.areas?.length && `## Focus areas (advisory)\n${p.areas.join("\n")}`,
    p.investigations?.length &&
      `## Prior investigations\n${p.investigations.join("\n")}`,
    p.continueFrom && `## Continued from retained run\n${p.continueFrom}`,
    `## Execution route\n${p.continueFrom ? "One Engineer in the isolated candidate after owner restoration." : local ? "Work in the isolated candidate. A parallel request or an explicit planning model enables a readonly dependency plan on admission." : "One Engineer works directly in the authorized working copy."}`,
    `## Setup (explicitly authorized commands)\nExecution order: ${local ? "candidate once, then worktree in the candidate and every detached child" : "target, candidate, then worktree in the authorized working copy"}; listed order within each stage. Each command is a separate process; exports do not persist.\n${p.setup.map((c) => `[${c.placement}] ${readableCheck(c)}`).join("\n") || "No setup commands."}`,
    p.links?.length &&
      `## Managed dependency links (private dependency copies in each selected worktree, owner-created, identity-verified unlink on cleanup)\n${p.links.map(readableLink).join("\n")}`,
    p.build?.length &&
      `## Build (owner-synced derived outputs)\n${p.build.map(readableBuild).join("\n")}`,
    `## Baseline verification\n${p.baselineChecks.map((c) => readableCheck(c, !!c.tier)).join("\n") || "No separate baseline checks declared."}`,
    p.testFiles
      ? `Test command (argv, batch): ${JSON.stringify(p.testFiles)}`
      : p.testFile &&
        `Test command (argv, per test file): ${JSON.stringify(p.testFile)}`,
    p.runnerInputs?.length
      ? `Fixed runner inputs (checkout-relative): ${JSON.stringify(p.runnerInputs)}`
      : "",
    `## Verification\n${p.checks.map((c) => readableCheck(c, true)).join("\n")}`,
    `## Automation boundary\nOnce admitted the service works to completion without further confirmation. The owner runs tests and checks. ${p.parallel && local ? "Independent work may use parallel worktrees." : "One Engineer by default."} The Engineer reviews the change and updates relevant documents before completion. No acceptance item can be relaxed and no declared check may be waived. Acceptance is based on the fixed tests and executed repository gates. ${p.policy?.installs ? "Only agreed installation commands are authorized." : "No additional installation."} ${local ? "Authorize a named task branch, stable integration worktree and temporary assignment worktrees. All checks run in these worktrees. The owner verifies the final candidate, follows the displayed target branch through its landing queue and preserves overlapping user changes. If safe landing is unavailable, retain the verified task branch." : "Direct working-copy edits; failures leave actual edits for inspection. No Git commit or merge."} No push, publication, deployment or recursive delegation. Related project knowledge is included; workflow process reports stay in private service records. Worktrees/tools are not a sandbox.`,
    `## Project documents\n${p.documents?.join("\n") || "No existing document is named for update; project knowledge is still read."}`,
  ];
  return sections.filter(Boolean).join("\n\n") + "\n";
}

const timestamp = (v: unknown) => integer(v, 0, 8640000000000000);
function decodeWorkflowTiming(v: unknown): WorkflowTiming {
  const o = closed(v, [
    "createdAt",
    "preparedAt",
    "startedAt",
    "stopRequestedAt",
    "closedAt",
    "settledAt",
    ...(Object.hasOwn(v ?? {}, "timeoutMs") ? ["timeoutMs"] : []),
    "stopReason",
  ]);
  return {
    createdAt: timestamp(o.createdAt),
    preparedAt: nullable(o.preparedAt, timestamp),
    startedAt: nullable(o.startedAt, timestamp),
    stopRequestedAt: nullable(o.stopRequestedAt, timestamp),
    closedAt: nullable(o.closedAt, timestamp),
    settledAt: nullable(o.settledAt, timestamp),
    ...(o.timeoutMs === undefined
      ? {}
      : { timeoutMs: integer(o.timeoutMs, 100, 2_147_483_647) }),
    // Current summaries include source and target; old short outcome labels
    // remain readable without inventing provenance for them.
    stopReason: nullable(o.stopReason, (v) => text(v, 320, true)),
  };
}
function decodeWorkflowDiagnostics(v: unknown): WorkflowDiagnostics {
  const o = closed(v, ["acceptedAt", "acquiredAt", "settledAt", "owner"]);
  const r = closed(o.owner, [
    "version",
    "build",
    "entry",
    "pid",
    "node",
    "platform",
    "startedAt",
  ]);
  return {
    acceptedAt: timestamp(o.acceptedAt),
    acquiredAt: nullable(o.acquiredAt, timestamp),
    settledAt: nullable(o.settledAt, timestamp),
    owner: {
      version: text(r.version, 128, true),
      build: text(r.build, 64, true),
      entry: text(r.entry, 4096, true),
      pid: integer(r.pid, 1),
      node: text(r.node, 128, true),
      platform: text(r.platform, 32, true),
      startedAt: timestamp(r.startedAt),
    },
  };
}
/** Owner observations, never inferred from a parent's batched tool-result timestamp. */
export function workflowDiagnostics(run: WorkflowRun): string {
  const d = run.diagnostics;
  if (!d) return "Owner timing/runtime observations not recorded.";
  const at = (v: number | null) =>
    v === null ? "not observed" : new Date(v).toISOString();
  return [
    `Owner: Cadence ${d.owner.version} · ${d.owner.platform} · Node ${d.owner.node} · PID ${d.owner.pid} · epoch ${run.epoch}`,
    `Build: ${d.owner.build} · entry: ${d.owner.entry} · owner started: ${at(d.owner.startedAt)}`,
    `Accepted: ${at(d.acceptedAt)} · checkout acquired: ${at(d.acquiredAt)} · settled: ${at(d.settledAt)}`,
    `Checkout wait: ${d.acquiredAt === null ? "still waiting or not acquired" : `${Math.max(0, d.acquiredAt - d.acceptedAt)}ms`}. Readonly research shares access; isolated implementation holds no target checkout permit. Direct edits and final delivery are exclusive.`,
    ...run.steps.flatMap((s) =>
      s.timing
        ? [
            `${s.id}: preparing ${at(s.timing.createdAt)} · prepared ${at(s.timing.preparedAt)} · spawned ${at(s.timing.startedAt)} · stop ${at(s.timing.stopRequestedAt)} (${s.timing.stopReason ?? "none"}) · direct child closed ${at(s.timing.closedAt)} · settled ${at(s.timing.settledAt)} · ${s.timing.timeoutMs === undefined ? "no total runtime deadline" : `historical process budget ${s.timing.timeoutMs}ms`}${s.runtime ? ` · worker SDK ${s.runtime.sdkVersion} · worker hash ${s.runtime.workerHash}` : ""}`,
          ]
        : [],
    ),
  ].join("\n");
}
