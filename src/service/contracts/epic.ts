/** Rolling-wave Epic, Goal Contract, Write Scope, Acceptance Spec, Verifier Verdict
 * and Circuit Breaker DTOs with strict closed decoders and deterministic helpers. */
import {
  bool,
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  integer,
  list,
  literal,
  nullable,
  oneOf,
  text,
} from "./core.ts";
import type { decodeWorkflowCheck, WorkflowCheck } from "./workflow.ts";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Browser-safe FIPS 180-4 SHA-256 hex digest (zero Node built-in imports so
 * shared contract modules bundle cleanly into the browser build). */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export const EPIC_SCHEMA = "cadence-epic/1" as const;
export const EPIC_SCHEMA_V2 = "cadence-epic/2" as const;
export const EPIC_MAX_WAVES = 64;
export const EPIC_RECENT_COMMANDS_MAX = 32;
export const EPIC_RAW_SPEC_BYTES = 192 * 1024;
export const EPIC_AMENDMENT_DIFF_BYTES = 32 * 1024;

export class SpecParseError extends ContractError {
  readonly field: string;
  readonly detail: string;
  constructor(field: string, detail: string) {
    super("invalid");
    this.name = "SpecParseError";
    this.field = field;
    this.detail = detail;
    this.message = `${field}: ${detail}`;
  }
}

export const OUTPUT_ASSERTION_LIMITS = {
  patterns: 16,
  patternBytes: 256,
} as const;

export interface WorkflowCheckOutputAssertions {
  mustMatch?: string[];
  mustNotMatch?: string[];
}

export interface GoalMilestone {
  id: string;
  title: string;
  acceptance: string;
  dependsOn?: string[];
}

export interface EpicLimits {
  maxWaves: number;
  maxParallel: number;
  maxTaskRetries: number;
  maxWaveRetries: number;
  maxScopeViolations: number;
  maxVerifierRepairs: number;
  maxBudgetUsd?: number;
}

export const EPIC_LIMIT_BOUNDS = Object.freeze({
  maxWaves: Object.freeze({ min: 1, max: EPIC_MAX_WAVES }),
  maxParallel: Object.freeze({ min: 1, max: 16 }),
  maxTaskRetries: Object.freeze({ min: 0, max: 10 }),
  maxWaveRetries: Object.freeze({ min: 0, max: 10 }),
  maxScopeViolations: Object.freeze({ min: 0, max: 10 }),
  maxVerifierRepairs: Object.freeze({ min: 0, max: 10 }),
  maxBudgetUsd: Object.freeze({ minExclusive: 0, max: 100_000 }),
});

export const DEFAULT_EPIC_LIMITS: Readonly<EpicLimits> = Object.freeze({
  maxWaves: 8,
  maxParallel: 4,
  maxTaskRetries: 2,
  maxWaveRetries: 2,
  maxScopeViolations: 2,
  maxVerifierRepairs: 2,
});

export interface SubmittedDesignSnapshot {
  id: string;
  revision: number;
  choices: Record<string, string>;
}

export interface GoalContract {
  goal: string;
  spec: string;
  milestones: GoalMilestone[];
  nonGoals: string[];
  delivery: "local-merge" | "working-copy";
  installs: boolean;
  allowAutoPush: false;
  targetBranch?: string;
  limits: EpicLimits;
  submittedDesign?: SubmittedDesignSnapshot;
  contractDigest: string;
}

export interface WriteScope {
  allow: string[];
  denyHotspots?: string[];
}

export interface AcceptanceSpec {
  redBaseline?: {
    description: string;
    /** New probes use argv. Shell strings are historical records only. */
    command?: string[] | string;
    expectedExitCode?: number;
    outputAssertions?: WorkflowCheckOutputAssertions;
    observed?: "failed" | "skipped" | "not-run";
  };
  greenCriteria: {
    description: string;
    command?: string;
    outputAssertions?: WorkflowCheckOutputAssertions;
  };
  protectedTestPaths?: string[];
}

export const SPEC_DISPUTE_KINDS = [
  "contradiction",
  "untestable",
  "out-of-scope",
  "flaky-protected-test",
] as const;
export type SpecDisputeKind = (typeof SPEC_DISPUTE_KINDS)[number];

export const SPEC_DISPUTE_VERDICTS = [
  "uphold-spec",
  "amend-spec",
  "escalate",
] as const;

export interface SpecDispute {
  id: string;
  taskId: string;
  kind: SpecDisputeKind;
  protectedPath?: string;
  expected: string;
  observed: string;
  proposal: string;
  resolution?: {
    verdict: (typeof SPEC_DISPUTE_VERDICTS)[number];
    note: string;
    resolvedAt: number;
  };
}

export const VERIFIER_SEVERITIES = ["blocker", "major", "minor"] as const;
export const VERIFIER_VERDICTS = [
  "approved",
  "changes_requested",
  "escalate",
] as const;

export interface VerifierFinding {
  severity: (typeof VERIFIER_SEVERITIES)[number];
  path?: string;
  detail: string;
  acceptanceRef?: string;
}

export interface VerifierVerdict {
  verdict: (typeof VERIFIER_VERDICTS)[number];
  summary: string;
  contractDrift?: string;
  findings: VerifierFinding[];
  reviewedAt: number;
  attempt: number;
  checkedCommands?: string[];
}

export type VerifierVerdictSubmission = Omit<
  VerifierVerdict,
  "reviewedAt" | "attempt"
>;

export const CIRCUIT_BREAKER_REASONS = [
  "retry-limit",
  "conflict-or-scope",
  "out-of-contract",
  "budget-or-wave-cap",
  "spec-dispute",
] as const;
export type CircuitBreakerReason = (typeof CIRCUIT_BREAKER_REASONS)[number];

export const CIRCUIT_BREAKER_DECISIONS = [
  "resume",
  "retry-wave",
  "rollback-wave",
  "abort",
] as const;
export type CircuitBreakerDecision = (typeof CIRCUIT_BREAKER_DECISIONS)[number];

export interface CircuitBreakerRecord {
  id: string;
  reason: CircuitBreakerReason;
  waveIndex: number;
  taskId?: string;
  summary: string;
  completedWaves: number[];
  evidence: string[];
  options: CircuitBreakerDecision[];
  createdAt: number;
  resolvedAt?: number;
  resolution?: {
    action: CircuitBreakerDecision;
    note?: string;
    commandId: string;
  };
}

export const WAVE_STATUSES = [
  "pending",
  "planning",
  "executing",
  "integrating",
  "verifying",
  "merged",
  "blocked",
  "paused",
  "done",
] as const;
export type WaveStatus = (typeof WAVE_STATUSES)[number];

export const WAVE_STATUSES_V2 = [
  "pending",
  "planning",
  "executing",
  "integrating",
  "verifying",
  "paused",
  "done",
] as const;
export type WaveStatusV2 = (typeof WAVE_STATUSES_V2)[number];

export const PAUSE_KINDS = [
  "user-pause",
  "breakpoint",
  "breaker",
  "crash-recovery",
  "rollback",
] as const;
export type PauseKind = (typeof PAUSE_KINDS)[number];

export const PAUSE_REASONS = [
  "pause-after-wave",
  "pause-now",
  "breakpoint-hit",
  ...CIRCUIT_BREAKER_REASONS,
  "owner-restarted",
  "rolled-back",
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export const ORCHESTRATION_MODES = ["rolling-epic", "single-wave"] as const;
export type OrchestrationMode = (typeof ORCHESTRATION_MODES)[number];

export const COMMAND_RECEIPT_ACTIONS = [
  "pause",
  "cancel-pause",
  "breakpoints",
  "amend-apply",
  "amend-dismiss",
  "resume",
  "rollback",
  "abort",
] as const;
export type CommandReceiptAction = (typeof COMMAND_RECEIPT_ACTIONS)[number];

export interface PauseState {
  id: string;
  kind: PauseKind;
  reason: PauseReason;
  waveMilestoneId: string;
  waveIndex: number;
  taskId?: string;
  summary: string;
  completedWaves: number[];
  evidence: string[];
  options: CircuitBreakerDecision[];
  createdAt: number;
  resolvedAt?: number;
  resolution?: {
    action: CircuitBreakerDecision;
    note?: string;
    commandId: string;
  };
}

export interface PauseRequestState {
  mode: "after-wave" | "now";
  executionId: string;
  requestedAt: number;
  commandId: string;
  settling?: boolean;
}

export interface RevisionRef {
  revision: number;
  parentRevision: number | null;
  parentAgreementDigest: string | null;
  file: string | null;
  commandId: string;
  agreementDigest: string;
  contractDigest: string;
  summary: string;
  amendedAt: number;
}

export interface PendingDraftPointer {
  draftDigest: string;
  file: string;
  baseRevision: number;
  baseAgreementDigest: string;
  summary: string;
  riskLevel: "standard" | "elevated";
  createdAt: number;
}

export interface SealedCandidatePointer {
  file: string;
  milestoneId: string;
  attemptNo: number;
  checkpointSeq: number;
  checkpointRef: string;
  oid: string;
  base: string;
  agreementRevision: number;
  agreementDigest: string;
}

export interface WaveSummaryV2 {
  index: number;
  milestoneId: string;
  title: string;
  status: WaveStatusV2;
  attemptNo: number;
  contractRevision: number;
  agreementDigest: string;
  baseCommit: string;
  checkpointCommit: string | null;
  checkpointRef: string | null;
  retries: number;
  taskCount: number;
  completedTaskCount: number;
  verdictSummary?: {
    verdict: (typeof VERIFIER_VERDICTS)[number];
    attempt: number;
  };
  startedAt?: number;
  settledAt?: number;
}

export interface WaveAttemptSummary {
  attemptNo: number;
  executionId: string;
  contractRevision: number;
  agreementDigest: string;
  outcome: "running" | "completed" | "paused" | "failed" | "canceled";
  startedAt: number;
  settledAt?: number;
  checkpointCommit?: string | null;
}

export interface WaveDetailV2 {
  milestoneId: string;
  latestAttemptNo: number;
  planDigest?: string;
  tasks: WaveTaskLedger[];
  agents: WaveAgentRecord[];
  verifierVerdict?: VerifierVerdict;
  attemptHistory: WaveAttemptSummary[];
  updatedAt: number;
}

export const PAUSE_MODES = ["after-wave", "now", "cancel-pending"] as const;
export type PauseMode = (typeof PAUSE_MODES)[number];

export const AMENDMENT_DECISIONS = [
  "apply",
  "apply-and-resume",
  "dismiss",
] as const;
export type AmendmentDecision = (typeof AMENDMENT_DECISIONS)[number];

export interface AmendmentMilestoneInput {
  id: string;
  title: string;
  acceptance: string;
  dependsOn?: string[];
}

export type AmendmentOperation =
  | {
      op: "insert";
      before?: string;
      after?: string;
      milestone: AmendmentMilestoneInput;
    }
  | {
      op: "update";
      id: string;
      changes: {
        title?: string;
        acceptance?: string;
        dependsOn?: string[];
      };
    }
  | {
      op: "remove";
      id: string;
    }
  | {
      op: "move";
      id: string;
      before?: string;
      after?: string;
    };

export interface CommandReceipt {
  commandId: string;
  requestDigest: string;
  action: CommandReceiptAction;
  appliedControlRevision: number;
  appliedContractRevision: number;
  executionId?: string;
  resumeStatus?: "not-started" | "admitted" | "unknown";
  resumeError?: string;
  committedAt: number;
}

export interface AmendmentMilestoneChange {
  id: string;
  op: "insert" | "update" | "remove" | "move";
  title?: string;
  changedFields?: string[];
  beforeIndex?: number;
  afterIndex?: number;
}

export interface AmendmentDiff {
  milestoneChanges: AmendmentMilestoneChange[];
  changedTopFields: string[];
  checksAdded: { name: string; command: string }[];
  checksRemoved: string[];
  checksModified: { name: string; command: string }[];
  installsChanged?: { from: boolean; to: boolean };
  limitsDelta: Record<string, { from: number | null; to: number | null }>;
  invalidatesCurrentSeal: boolean;
  sealInvalidationReasons: string[];
  riskLevel: "standard" | "elevated";
  riskReasons: string[];
}

export const WAVE_TASK_STATES = [
  "pending",
  "running",
  "completed",
  "failed",
  "canceled",
  "blocked",
] as const;

export const WAVE_AGENT_KINDS = [
  "research",
  "planning",
  "implementation",
  "quality",
  "diagnosis",
  "knowledge",
  "review",
] as const;

export const WAVE_AGENT_STATUSES = [
  "running",
  "completed",
  "rejected",
  "partial",
  "blocked",
  "not-run",
  "failed",
  "canceled",
  "timeout",
  "unknown",
] as const;

export interface WaveAgentRecord {
  stepId: string;
  childRunId: string;
  label: string;
  kind: (typeof WAVE_AGENT_KINDS)[number];
  status: (typeof WAVE_AGENT_STATUSES)[number];
  taskId?: string;
}

export interface WaveTaskLedger {
  id: string;
  title: string;
  stage: 0 | 1 | 2;
  after: string[];
  writeScope: WriteScope;
  acceptance?: AcceptanceSpec;
  state: (typeof WAVE_TASK_STATES)[number];
  retries: number;
  scopeViolations: number;
  evidence: string[];
  commit?: string;
  worktreePath?: string;
  stepId?: string;
  childRunId?: string;
  specDispute?: SpecDispute;
}

export interface WaveRecord {
  index: number;
  milestoneIds: string[];
  status: WaveStatus;
  baseCommit: string;
  checkpointCommit: string | null;
  checkpointRef: string | null;
  planDigest?: string;
  retries: number;
  tasks: WaveTaskLedger[];
  agents?: WaveAgentRecord[];
  verifierVerdict?: VerifierVerdict;
  breaker?: CircuitBreakerRecord;
  startedAt?: number;
  settledAt?: number;
}

export const EPIC_STATUSES = [
  "active",
  "blocked",
  "paused",
  "completed",
  "failed",
  "canceled",
] as const;

export const EPIC_STATUSES_V2 = [
  "active",
  "paused",
  "completed",
  "failed",
  "canceled",
] as const;
export type EpicStatusV2 = (typeof EPIC_STATUSES_V2)[number];

export const SEAL_SCHEMA = "cadence-seal/1" as const;

export interface SealedCandidateRecord {
  schema: typeof SEAL_SCHEMA;
  runId: string;
  milestoneId: string;
  attemptNo: number;
  checkpointSeq: number;
  checkpointRef: string;
  oid: string;
  base: string;
  agreementRevision: number;
  agreementDigest: string;
  contractDigest: string;
  scope: string[];
  route?: unknown;
  baseline?: unknown;
  createdAt: number;
}

export interface WorkflowWaveView {
  milestoneId: string;
  summary: WaveSummaryV2 | null;
  detail: WaveDetailV2 | null;
  milestone: GoalMilestone | null;
}

export interface WorkflowRevisionsView {
  currentRevision: number;
  total: number;
  page: number;
  totalPages: number;
  revisions: RevisionRef[];
}

/** Only on the review read, never in the ledger, stored diff or run summary. */
interface AmendmentDetails {
  goal?: string;
  globalSpec?: string;
  nonGoals?: string[];
  milestones: GoalMilestone[];
  checks: WorkflowCheck[];
}

export interface WorkflowAmendmentView {
  pending: PendingDraftPointer | null;
  summary?: string;
  baseRevision?: number;
  baseAgreementDigest?: string;
  baseContractDigest?: string;
  proposedContractDigest?: string;
  proposedAgreementDigest?: string;
  diff?: AmendmentDiff;
  details?: AmendmentDetails;
  createdAt?: number;
  diagnostic?: string;
}

export interface EpicLedgerV1 {
  schema: typeof EPIC_SCHEMA;
  epicId: string;
  runId: string;
  contract: GoalContract;
  contractDigest: string;
  targetBranch: string;
  status: (typeof EPIC_STATUSES)[number];
  currentWave: number;
  waves: WaveRecord[];
  activeBreaker: CircuitBreakerRecord | null;
  spentBudgetUsd?: number;
  updatedAt: number;
}

export interface EpicLedgerV2 {
  schema: typeof EPIC_SCHEMA_V2;
  epicId: string;
  runId: string;
  orchestrationMode: OrchestrationMode;
  delivery: "local-merge" | "working-copy";
  targetBranch: string;
  status: EpicStatusV2;
  controlRevision: number;
  contractRevision: number;
  agreementDigest: string;
  contractDigest: string;
  limits: EpicLimits;
  activeExecutionId: string | null;
  currentWave: number;
  revisions: RevisionRef[];
  waves: WaveSummaryV2[];
  usedMilestoneIds: string[];
  breakpoints: string[];
  pauseRequest: PauseRequestState | null;
  activePause: PauseState | null;
  pendingDraft: PendingDraftPointer | null;
  sealedCandidate: SealedCandidatePointer | null;
  spentBudgetUsd: number;
  recentCommands: CommandReceipt[];
  updatedAt: number;
}

export type EpicLedger = EpicLedgerV1 | EpicLedgerV2;

export function isEpicLedgerV2(
  ledger: EpicLedger | undefined | null,
): ledger is EpicLedgerV2 {
  return ledger?.schema === EPIC_SCHEMA_V2;
}

/** Cross-platform safe filename key for a milestoneId (avoids Windows reserved
 * names, case-insensitive filesystem collisions, and route file overlaps). */
export function hashMilestoneKey(milestoneId: string): string {
  return sha256Hex(decodeMilestoneId(milestoneId)).slice(0, 32);
}

export const MILESTONE_PROJECTION_STATUSES = [
  "pending",
  "active",
  "done",
  "blocked",
  "paused",
] as const;

export interface EpicMilestoneProjection {
  id: string;
  title: string;
  acceptance: string;
  status: (typeof MILESTONE_PROJECTION_STATUSES)[number];
}

export interface EpicProjection {
  schema?: typeof EPIC_SCHEMA | typeof EPIC_SCHEMA_V2;
  epicId: string;
  orchestrationMode?: OrchestrationMode;
  status: (typeof EPIC_STATUSES)[number];
  currentWave: number;
  totalWaves: number;
  milestones: EpicMilestoneProjection[];
  waves: WaveRecord[];
  waveSummaries?: WaveSummaryV2[];
  activeBreaker: CircuitBreakerRecord | null;
  activePause?: PauseState | null;
  pauseRequest?: PauseRequestState | null;
  breakpoints?: string[];
  pendingDraft?: PendingDraftPointer | null;
  controlRevision?: number;
  contractRevision?: number;
  agreementDigest?: string;
  activeExecutionId?: string | null;
  spentBudgetUsd?: number;
  limits: EpicLimits;
  contractDigest: string;
}

const TIMESTAMP_MAX = 8_640_000_000_000_000;
const GIT_OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const EPIC_REF_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const ENTITY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const MILESTONE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const TASK_ID_RE = /^[a-z][a-z0-9-]{0,63}$/u;

const has = (v: unknown, key: string) =>
  v !== null && typeof v === "object" && Object.hasOwn(v, key);

function decodeTimestamp(v: unknown): number {
  return integer(v, 0, TIMESTAMP_MAX);
}

function decodeGitOid(v: unknown): string {
  const oid = text(v, 64, true);
  if (!GIT_OID_RE.test(oid)) throw new ContractError("invalid");
  return oid;
}

function decodeWorktreePath(v: unknown): string {
  const p = text(v, 4096, true);
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(p) || p.includes("\0"))
    throw new ContractError("invalid");
  return p;
}

function decodeRepoPath(v: unknown): string {
  const p = text(v, 1024, true);
  if (
    p.startsWith("/") ||
    p.includes("\\") ||
    [...p].some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === ":",
    ) ||
    /[\p{Cf}\p{Zl}\p{Zp}]/u.test(p) ||
    p
      .split("/")
      .some(
        (s) =>
          !s ||
          s === "." ||
          s === ".." ||
          s.toLowerCase() === ".git" ||
          /^\.(?:ssh|aws|azure|gnupg|kube|npmrc|pypirc|netrc|pi)$/iu.test(s) ||
          /^(?:auth|models|credentials|service-account)\.json$/iu.test(s) ||
          /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/iu.test(s) ||
          /\.(?:pem|key|p12|pfx)$/iu.test(s),
      ) ||
    /(^|\/)\.env(?:\.|$)/iu.test(p)
  )
    throw new ContractError("invalid");
  return p;
}

export function decodeEpicEntityId(v: unknown): string {
  const s = text(v, 128, true);
  if (
    !ENTITY_ID_RE.test(s) ||
    s.includes("..") ||
    s.endsWith(".") ||
    s.endsWith(".lock")
  )
    throw new ContractError("invalid");
  return s;
}

export function decodeMilestoneId(v: unknown): string {
  const s = text(v, 64, true);
  if (!MILESTONE_ID_RE.test(s) || s.includes(".."))
    throw new ContractError("invalid");
  return s;
}

function decodeEpicTaskId(v: unknown): string {
  const s = text(v, 64, true);
  if (!TASK_ID_RE.test(s)) throw new ContractError("invalid");
  return s;
}

function decodeLimitBudgetUsd(v: unknown): number {
  if (
    typeof v !== "number" ||
    !Number.isFinite(v) ||
    v <= EPIC_LIMIT_BOUNDS.maxBudgetUsd.minExclusive ||
    v > EPIC_LIMIT_BOUNDS.maxBudgetUsd.max
  )
    throw new ContractError("invalid");
  return Number(v.toFixed(6));
}

export function decodeSpentBudgetUsd(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
    throw new ContractError("invalid");
  return Number(v.toFixed(6));
}

function decodeCheckpointRef(v: unknown): string {
  const ref = text(v, 256, true);
  const match = /^refs\/cadence\/epics\/([^/]+)\/wave-([0-9]+)$/u.exec(ref);
  if (
    !match ||
    !EPIC_REF_SEGMENT_RE.test(match[1]) ||
    match[1].includes("..") ||
    match[1].endsWith(".") ||
    match[1].endsWith(".lock")
  )
    throw new ContractError("invalid");
  const idx = Number(match[2]);
  if (!Number.isSafeInteger(idx) || idx < 0 || idx > 1024)
    throw new ContractError("invalid");
  return ref;
}

export function epicCheckpointRef(epicId: string, waveIndex: number): string {
  const id = text(epicId, 64, true);
  if (
    !EPIC_REF_SEGMENT_RE.test(id) ||
    id.includes("..") ||
    id.endsWith(".") ||
    id.endsWith(".lock")
  )
    throw new ContractError("invalid");
  const idx = integer(waveIndex, 0, 1024);
  return `refs/cadence/epics/${id}/wave-${idx}`;
}

function decodeRegexList(v: unknown): string[] {
  return list(v, OUTPUT_ASSERTION_LIMITS.patterns, (entry) => {
    const pattern = text(entry, OUTPUT_ASSERTION_LIMITS.patternBytes, true);
    try {
      new RegExp(pattern);
    } catch {
      throw new ContractError("invalid");
    }
    return pattern;
  });
}

export function decodeWorkflowCheckOutputAssertions(
  v: unknown,
): WorkflowCheckOutputAssertions {
  const keys = ["mustMatch", "mustNotMatch"].filter((k) => has(v, k));
  if (!keys.length) throw new ContractError("invalid");
  const o = closed(v, keys);
  const mustMatch =
    o.mustMatch === undefined ? undefined : decodeRegexList(o.mustMatch);
  const mustNotMatch =
    o.mustNotMatch === undefined ? undefined : decodeRegexList(o.mustNotMatch);
  return {
    ...(mustMatch === undefined ? {} : { mustMatch }),
    ...(mustNotMatch === undefined ? {} : { mustNotMatch }),
  };
}

export function decodeGoalMilestone(v: unknown): GoalMilestone {
  const o = closed(v, [
    "id",
    "title",
    "acceptance",
    ...(has(v, "dependsOn") ? ["dependsOn"] : []),
  ]);
  const dependsOn =
    o.dependsOn === undefined
      ? undefined
      : list(o.dependsOn, 32, decodeMilestoneId);
  if (dependsOn && new Set(dependsOn).size !== dependsOn.length)
    throw new ContractError("invalid");
  return {
    id: decodeMilestoneId(o.id),
    title: text(o.title, 256, true),
    acceptance: text(o.acceptance, 2048, true),
    ...(dependsOn ? { dependsOn } : {}),
  };
}

export function decodeEpicLimits(v: unknown): EpicLimits {
  const o = closed(v, [
    "maxWaves",
    "maxParallel",
    "maxTaskRetries",
    "maxWaveRetries",
    "maxScopeViolations",
    "maxVerifierRepairs",
    ...(has(v, "maxBudgetUsd") ? ["maxBudgetUsd"] : []),
  ]);
  return {
    maxWaves: integer(
      o.maxWaves,
      EPIC_LIMIT_BOUNDS.maxWaves.min,
      EPIC_LIMIT_BOUNDS.maxWaves.max,
    ),
    maxParallel: integer(
      o.maxParallel,
      EPIC_LIMIT_BOUNDS.maxParallel.min,
      EPIC_LIMIT_BOUNDS.maxParallel.max,
    ),
    maxTaskRetries: integer(
      o.maxTaskRetries,
      EPIC_LIMIT_BOUNDS.maxTaskRetries.min,
      EPIC_LIMIT_BOUNDS.maxTaskRetries.max,
    ),
    maxWaveRetries: integer(
      o.maxWaveRetries,
      EPIC_LIMIT_BOUNDS.maxWaveRetries.min,
      EPIC_LIMIT_BOUNDS.maxWaveRetries.max,
    ),
    maxScopeViolations: integer(
      o.maxScopeViolations,
      EPIC_LIMIT_BOUNDS.maxScopeViolations.min,
      EPIC_LIMIT_BOUNDS.maxScopeViolations.max,
    ),
    maxVerifierRepairs: integer(
      o.maxVerifierRepairs,
      EPIC_LIMIT_BOUNDS.maxVerifierRepairs.min,
      EPIC_LIMIT_BOUNDS.maxVerifierRepairs.max,
    ),
    ...(o.maxBudgetUsd === undefined
      ? {}
      : { maxBudgetUsd: decodeLimitBudgetUsd(o.maxBudgetUsd) }),
  };
}

/** Merge optional partial overrides onto `DEFAULT_EPIC_LIMITS` and validate strictly. */
export function normalizeEpicLimits(v?: unknown): EpicLimits {
  if (v === undefined || v === null) return { ...DEFAULT_EPIC_LIMITS };
  if (typeof v !== "object" || Array.isArray(v))
    throw new ContractError("invalid");
  const allowed = [
    "maxWaves",
    "maxParallel",
    "maxTaskRetries",
    "maxWaveRetries",
    "maxScopeViolations",
    "maxVerifierRepairs",
    "maxBudgetUsd",
  ];
  const present = Object.keys(v).filter((k) => allowed.includes(k));
  const o = closed(v, present);
  const merged: Record<string, unknown> = { ...DEFAULT_EPIC_LIMITS };
  for (const key of present) {
    if (o[key] !== undefined && o[key] !== null) merged[key] = o[key];
  }
  return decodeEpicLimits(merged);
}

export function decodeSubmittedDesignSnapshot(
  v: unknown,
): SubmittedDesignSnapshot {
  const o = closed(v, ["id", "revision", "choices"]);
  if (
    o.choices === null ||
    typeof o.choices !== "object" ||
    Array.isArray(o.choices)
  )
    throw new ContractError("invalid");
  const entries = Object.entries(o.choices as Record<string, unknown>);
  if (entries.length > 32) throw new ContractError("oversize");
  const choices: Record<string, string> = {};
  for (const [k, val] of entries) {
    choices[text(k, 128, true)] = text(val, 4096, true);
  }
  return {
    id: decodeId(o.id),
    revision: integer(o.revision, 1),
    choices,
  };
}

function assertMilestoneDag(milestones: readonly GoalMilestone[]): void {
  const byId = new Map<string, GoalMilestone>();
  for (const m of milestones) {
    if (byId.has(m.id)) throw new ContractError("invalid");
    byId.set(m.id, m);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new ContractError("invalid");
    if (visited.has(id)) return;
    visiting.add(id);
    const node = byId.get(id);
    if (!node) throw new ContractError("invalid");
    for (const dep of node.dependsOn ?? []) {
      if (!byId.has(dep)) throw new ContractError("invalid");
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const m of milestones) visit(m.id);
}

export function decodeGoalContract(v: unknown): GoalContract {
  const o = closed(v, [
    "goal",
    "spec",
    "milestones",
    "nonGoals",
    "delivery",
    "installs",
    "allowAutoPush",
    "limits",
    "contractDigest",
    ...["targetBranch", "submittedDesign"].filter((k) => has(v, k)),
  ]);
  const milestones = list(o.milestones, EPIC_MAX_WAVES, decodeGoalMilestone);
  if (!milestones.length) throw new ContractError("invalid");
  assertMilestoneDag(milestones);
  const nonGoals = list(o.nonGoals, 32, (item) => text(item, 1024, true));
  if (o.allowAutoPush !== false) throw new ContractError("invalid");
  return {
    goal: text(o.goal, 8192, true),
    spec: text(o.spec, 32768, false),
    milestones,
    nonGoals,
    delivery: oneOf(o.delivery, ["local-merge", "working-copy"] as const),
    installs: bool(o.installs),
    allowAutoPush: false,
    ...(o.targetBranch === undefined
      ? {}
      : { targetBranch: text(o.targetBranch, 256, true) }),
    limits: decodeEpicLimits(o.limits),
    ...(o.submittedDesign === undefined
      ? {}
      : { submittedDesign: decodeSubmittedDesignSnapshot(o.submittedDesign) }),
    contractDigest: decodeHash(o.contractDigest),
  };
}

/** Recompute and verify `contract.contractDigest` against its canonical payload. */
export function verifyGoalContractDigest(contract: GoalContract): GoalContract {
  const decoded = decodeGoalContract(contract);
  const { contractDigest, ...payload } = decoded;
  const computed = sha256Hex(canonicalJson(payload));
  if (computed !== contractDigest) throw new ContractError("corrupt-selected");
  return decoded;
}

export function decodeWriteScope(v: unknown): WriteScope {
  const o = closed(v, [
    "allow",
    ...(has(v, "denyHotspots") ? ["denyHotspots"] : []),
  ]);
  const allow = list(o.allow, 128, decodeRepoPath);
  if (!allow.length || new Set(allow).size !== allow.length)
    throw new ContractError("invalid");
  const denyHotspots =
    o.denyHotspots === undefined
      ? undefined
      : list(o.denyHotspots, 64, decodeRepoPath);
  if (denyHotspots && new Set(denyHotspots).size !== denyHotspots.length)
    throw new ContractError("invalid");
  return {
    allow,
    ...(denyHotspots ? { denyHotspots } : {}),
  };
}

export function decodeAcceptanceSpec(
  v: unknown,
  refuse?: (issue: string) => never,
): AcceptanceSpec {
  // One decoder for saved records and live plans. Never include a rejected
  // value (especially command text or output patterns) in planner feedback.
  function field<T>(issue: string, read: () => T): T {
    try {
      return read();
    } catch (error) {
      if (refuse && error instanceof ContractError) refuse(issue);
      throw error;
    }
  }
  const assertions = (key: string, value: unknown) =>
    field(
      `${key}.outputAssertions: use mustMatch or mustNotMatch arrays of up to ${OUTPUT_ASSERTION_LIMITS.patterns} valid regex strings (${OUTPUT_ASSERTION_LIMITS.patternBytes} bytes each)`,
      () => decodeWorkflowCheckOutputAssertions(value),
    );
  const o = field(
    "greenCriteria: required; only redBaseline and protectedTestPaths are optional",
    () =>
      closed(v, [
        "greenCriteria",
        ...["redBaseline", "protectedTestPaths"].filter((k) => has(v, k)),
      ]),
  );
  const g = field(
    "greenCriteria: provide {description, command?, outputAssertions?}",
    () =>
      closed(o.greenCriteria, [
        "description",
        ...["command", "outputAssertions"].filter((k) =>
          has(o.greenCriteria, k),
        ),
      ]),
  );
  const greenCriteria = {
    description: field(
      "greenCriteria.description: non-empty text up to 2048 bytes",
      () => text(g.description, 2048, true),
    ),
    ...(g.command === undefined
      ? {}
      : {
          command: field(
            "greenCriteria.command: shell text up to 4096 bytes, not argv",
            () => text(g.command, 4096, true),
          ),
        }),
    ...(g.outputAssertions === undefined
      ? {}
      : { outputAssertions: assertions("greenCriteria", g.outputAssertions) }),
  };
  let redBaseline: AcceptanceSpec["redBaseline"];
  if (o.redBaseline !== undefined) {
    const r = field(
      "redBaseline: provide {description, command?, expectedExitCode?, outputAssertions?} or omit this optional probe",
      () =>
        closed(o.redBaseline, [
          "description",
          ...[
            "command",
            "expectedExitCode",
            "outputAssertions",
            "observed",
          ].filter((k) => has(o.redBaseline, k)),
        ]),
    );
    const description = field(
      "redBaseline.description: non-empty text up to 2048 bytes",
      () => text(r.description, 2048, true),
    );
    const command = field(
      "redBaseline.command: non-empty argv of up to 64 strings, 4096 bytes total",
      () => {
        if (r.command === undefined) return;
        if (!Array.isArray(r.command)) return text(r.command, 4096, true);
        const argv = list(r.command, 64, (arg) => text(arg, 4096, true));
        text(argv.join(" "), 4096, true);
        return argv;
      },
    );
    const outputAssertions =
      r.outputAssertions === undefined
        ? undefined
        : assertions("redBaseline", r.outputAssertions);
    if (Array.isArray(command)) {
      if (!outputAssertions?.mustMatch?.some((p) => !new RegExp(p).test(""))) {
        refuse?.(
          "redBaseline.outputAssertions.mustMatch: provide a regex matching the specific failure, not empty output, or omit redBaseline",
        );
        throw new ContractError("invalid");
      }
    } else if (outputAssertions || r.expectedExitCode !== undefined) {
      refuse?.(
        "redBaseline.command: exit or output evidence requires direct argv; omit the entire redBaseline if not probing",
      );
      throw new ContractError("invalid");
    }
    redBaseline = {
      description,
      ...(command === undefined ? {} : { command }),
      ...(r.expectedExitCode === undefined
        ? {}
        : {
            expectedExitCode: field(
              "redBaseline.expectedExitCode: integer 1–125 (default 1)",
              () => integer(r.expectedExitCode, 1, 125),
            ),
          }),
      ...(outputAssertions ? { outputAssertions } : {}),
      ...(r.observed === undefined
        ? {}
        : {
            observed: field(
              "redBaseline.observed: recorded by the owner only",
              () =>
                oneOf(r.observed, ["failed", "skipped", "not-run"] as const),
            ),
          }),
    };
  }
  const protectedTestPaths =
    o.protectedTestPaths === undefined
      ? undefined
      : field(
          "protectedTestPaths: at most 64 distinct repository-relative paths, no trailing slash",
          () => {
            const paths = list(o.protectedTestPaths, 64, decodeRepoPath);
            if (new Set(paths).size !== paths.length)
              throw new ContractError("invalid");
            return paths;
          },
        );
  return {
    ...(redBaseline ? { redBaseline } : {}),
    greenCriteria,
    ...(protectedTestPaths ? { protectedTestPaths } : {}),
  };
}

export function decodeSpecDispute(v: unknown): SpecDispute {
  const o = closed(v, [
    "id",
    "taskId",
    "kind",
    "expected",
    "observed",
    "proposal",
    ...["protectedPath", "resolution"].filter((k) => has(v, k)),
  ]);
  const resolution =
    o.resolution === undefined
      ? undefined
      : (() => {
          const r = closed(o.resolution, ["verdict", "note", "resolvedAt"]);
          return {
            verdict: oneOf(r.verdict, SPEC_DISPUTE_VERDICTS),
            note: text(r.note, 2048, true),
            resolvedAt: decodeTimestamp(r.resolvedAt),
          };
        })();
  return {
    id: decodeEpicEntityId(o.id),
    taskId: decodeEpicTaskId(o.taskId),
    kind: oneOf(o.kind, SPEC_DISPUTE_KINDS),
    ...(o.protectedPath === undefined
      ? {}
      : { protectedPath: decodeRepoPath(o.protectedPath) }),
    expected: text(o.expected, 2048, true),
    observed: text(o.observed, 2048, true),
    proposal: text(o.proposal, 2048, true),
    ...(resolution ? { resolution } : {}),
  };
}

export function decodeVerifierFinding(v: unknown): VerifierFinding {
  const o = closed(v, [
    "severity",
    "detail",
    ...["path", "acceptanceRef"].filter((k) => has(v, k)),
  ]);
  return {
    severity: oneOf(o.severity, VERIFIER_SEVERITIES),
    ...(o.path === undefined ? {} : { path: text(o.path, 1024, true) }),
    detail: text(o.detail, 2048, true),
    ...(o.acceptanceRef === undefined
      ? {}
      : { acceptanceRef: text(o.acceptanceRef, 256, true) }),
  };
}

export function decodeVerifierVerdict(v: unknown): VerifierVerdict {
  const o = closed(v, [
    "verdict",
    "summary",
    "findings",
    "reviewedAt",
    "attempt",
    ...["contractDrift", "checkedCommands"].filter((k) => has(v, k)),
  ]);
  const verdict = oneOf(o.verdict, VERIFIER_VERDICTS);
  const findings = list(o.findings, 64, decodeVerifierFinding);
  if (
    verdict === "approved" &&
    findings.some((finding) => finding.severity === "blocker")
  )
    throw new ContractError("invalid");
  return {
    verdict,
    summary: text(o.summary, 4096, true),
    ...(o.contractDrift === undefined
      ? {}
      : { contractDrift: text(o.contractDrift, 2048, true) }),
    findings,
    reviewedAt: decodeTimestamp(o.reviewedAt),
    attempt: integer(o.attempt, 1, 100),
    ...(o.checkedCommands === undefined
      ? {}
      : {
          checkedCommands: list(o.checkedCommands, 32, (cmd) =>
            text(cmd, 1024, true),
          ),
        }),
  };
}

export function decodeCircuitBreakerRecord(v: unknown): CircuitBreakerRecord {
  const o = closed(v, [
    "id",
    "reason",
    "waveIndex",
    "summary",
    "completedWaves",
    "evidence",
    "options",
    "createdAt",
    ...["taskId", "resolvedAt", "resolution"].filter((k) => has(v, k)),
  ]);
  const options = list(o.options, CIRCUIT_BREAKER_DECISIONS.length, (opt) =>
    oneOf(opt, CIRCUIT_BREAKER_DECISIONS),
  );
  if (!options.length || new Set(options).size !== options.length)
    throw new ContractError("invalid");
  const completedWaves = list(o.completedWaves, EPIC_MAX_WAVES, (n) =>
    integer(n, 0, 1024),
  );
  const resolution =
    o.resolution === undefined
      ? undefined
      : (() => {
          const r = closed(o.resolution, [
            "action",
            "commandId",
            ...(has(o.resolution, "note") ? ["note"] : []),
          ]);
          return {
            action: oneOf(r.action, CIRCUIT_BREAKER_DECISIONS),
            ...(r.note === undefined ? {} : { note: text(r.note, 2048) }),
            commandId: decodeId(r.commandId),
          };
        })();
  return {
    id: decodeEpicEntityId(o.id),
    reason: oneOf(o.reason, CIRCUIT_BREAKER_REASONS),
    waveIndex: integer(o.waveIndex, 0, 1024),
    ...(o.taskId === undefined ? {} : { taskId: decodeEpicTaskId(o.taskId) }),
    summary: text(o.summary, 4096, true),
    completedWaves,
    evidence: list(o.evidence, 64, (item) => text(item, 2048, true)),
    options,
    createdAt: decodeTimestamp(o.createdAt),
    ...(o.resolvedAt === undefined
      ? {}
      : { resolvedAt: decodeTimestamp(o.resolvedAt) }),
    ...(resolution ? { resolution } : {}),
  };
}

export function decodeWaveAgentRecord(v: unknown): WaveAgentRecord {
  const o = closed(v, [
    "stepId",
    "childRunId",
    "label",
    "kind",
    "status",
    ...(has(v, "taskId") ? ["taskId"] : []),
  ]);
  return {
    stepId: text(o.stepId, 160, true),
    childRunId: decodeId(o.childRunId),
    label: text(o.label, 160, true),
    kind: oneOf(o.kind, WAVE_AGENT_KINDS),
    status: oneOf(o.status, WAVE_AGENT_STATUSES),
    ...(o.taskId === undefined ? {} : { taskId: decodeEpicTaskId(o.taskId) }),
  };
}

export function decodeWaveTaskLedger(v: unknown): WaveTaskLedger {
  const o = closed(v, [
    "id",
    "title",
    "stage",
    "after",
    "writeScope",
    "state",
    "retries",
    "scopeViolations",
    "evidence",
    ...[
      "acceptance",
      "commit",
      "worktreePath",
      "stepId",
      "childRunId",
      "specDispute",
    ].filter((k) => has(v, k)),
  ]);
  const after = list(o.after, 32, decodeEpicTaskId);
  if (new Set(after).size !== after.length) throw new ContractError("invalid");
  return {
    id: decodeEpicTaskId(o.id),
    title: text(o.title, 256, true),
    stage: integer(o.stage, 0, 2) as 0 | 1 | 2,
    after,
    writeScope: decodeWriteScope(o.writeScope),
    ...(o.acceptance === undefined
      ? {}
      : { acceptance: decodeAcceptanceSpec(o.acceptance) }),
    state: oneOf(o.state, WAVE_TASK_STATES),
    retries: integer(o.retries, 0, 100),
    scopeViolations: integer(o.scopeViolations, 0, 100),
    evidence: list(o.evidence, 64, (item) => text(item, 2048, true)),
    ...(o.commit === undefined ? {} : { commit: decodeGitOid(o.commit) }),
    ...(o.worktreePath === undefined
      ? {}
      : { worktreePath: decodeWorktreePath(o.worktreePath) }),
    ...(o.stepId === undefined ? {} : { stepId: text(o.stepId, 160, true) }),
    ...(o.childRunId === undefined
      ? {}
      : { childRunId: decodeId(o.childRunId) }),
    ...(o.specDispute === undefined
      ? {}
      : { specDispute: decodeSpecDispute(o.specDispute) }),
  };
}

export function decodeWaveRecord(v: unknown): WaveRecord {
  const o = closed(v, [
    "index",
    "milestoneIds",
    "status",
    "baseCommit",
    "checkpointCommit",
    "checkpointRef",
    "retries",
    "tasks",
    ...[
      "planDigest",
      "agents",
      "verifierVerdict",
      "breaker",
      "startedAt",
      "settledAt",
    ].filter((k) => has(v, k)),
  ]);
  const milestoneIds = list(o.milestoneIds, 32, decodeMilestoneId);
  if (new Set(milestoneIds).size !== milestoneIds.length)
    throw new ContractError("invalid");
  return {
    index: integer(o.index, 0, 1024),
    milestoneIds,
    status: oneOf(o.status, WAVE_STATUSES),
    baseCommit: decodeGitOid(o.baseCommit),
    checkpointCommit: nullable(o.checkpointCommit, decodeGitOid),
    checkpointRef: nullable(o.checkpointRef, decodeCheckpointRef),
    ...(o.planDigest === undefined
      ? {}
      : { planDigest: decodeHash(o.planDigest) }),
    retries: integer(o.retries, 0, 100),
    tasks: list(o.tasks, 32, decodeWaveTaskLedger),
    ...(o.agents === undefined
      ? {}
      : { agents: list(o.agents, 32, decodeWaveAgentRecord) }),
    ...(o.verifierVerdict === undefined
      ? {}
      : { verifierVerdict: decodeVerifierVerdict(o.verifierVerdict) }),
    ...(o.breaker === undefined
      ? {}
      : { breaker: decodeCircuitBreakerRecord(o.breaker) }),
    ...(o.startedAt === undefined
      ? {}
      : { startedAt: decodeTimestamp(o.startedAt) }),
    ...(o.settledAt === undefined
      ? {}
      : { settledAt: decodeTimestamp(o.settledAt) }),
  };
}

const SAFE_PRIVATE_REL_FILE_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}){0,2}$/u;

function decodeSafePrivateRelFile(v: unknown): string {
  const s = text(v, 256, true);
  if (!SAFE_PRIVATE_REL_FILE_RE.test(s) || s.includes(".."))
    throw new ContractError("invalid");
  return s;
}

export function decodePauseState(v: unknown): PauseState {
  const o = closed(v, [
    "id",
    "kind",
    "reason",
    "waveMilestoneId",
    "waveIndex",
    "summary",
    "completedWaves",
    "evidence",
    "options",
    "createdAt",
    ...["taskId", "resolvedAt", "resolution"].filter((k) => has(v, k)),
  ]);
  const options = list(o.options, CIRCUIT_BREAKER_DECISIONS.length, (opt) =>
    oneOf(opt, CIRCUIT_BREAKER_DECISIONS),
  );
  if (!options.length || new Set(options).size !== options.length)
    throw new ContractError("invalid");
  const resolution =
    o.resolution === undefined
      ? undefined
      : (() => {
          const r = closed(o.resolution, [
            "action",
            "commandId",
            ...(has(o.resolution, "note") ? ["note"] : []),
          ]);
          return {
            action: oneOf(r.action, CIRCUIT_BREAKER_DECISIONS),
            ...(r.note === undefined ? {} : { note: text(r.note, 2048) }),
            commandId: decodeId(r.commandId),
          };
        })();
  return {
    id: decodeEpicEntityId(o.id),
    kind: oneOf(o.kind, PAUSE_KINDS),
    reason: oneOf(o.reason, PAUSE_REASONS),
    waveMilestoneId: decodeMilestoneId(o.waveMilestoneId),
    waveIndex: integer(o.waveIndex, 0, 1024),
    ...(o.taskId === undefined ? {} : { taskId: decodeEpicTaskId(o.taskId) }),
    summary: text(o.summary, 4096, true),
    completedWaves: list(o.completedWaves, EPIC_MAX_WAVES, (n) =>
      integer(n, 0, 1024),
    ),
    evidence: list(o.evidence, 64, (item) => text(item, 2048, true)),
    options,
    createdAt: decodeTimestamp(o.createdAt),
    ...(o.resolvedAt === undefined
      ? {}
      : { resolvedAt: decodeTimestamp(o.resolvedAt) }),
    ...(resolution ? { resolution } : {}),
  };
}

export function decodePauseRequestState(v: unknown): PauseRequestState {
  const o = closed(v, [
    "mode",
    "executionId",
    "requestedAt",
    "commandId",
    ...(has(v, "settling") ? ["settling"] : []),
  ]);
  return {
    mode: oneOf(o.mode, ["after-wave", "now"] as const),
    executionId: decodeId(o.executionId),
    requestedAt: decodeTimestamp(o.requestedAt),
    commandId: decodeId(o.commandId),
    ...(o.settling === undefined ? {} : { settling: bool(o.settling) }),
  };
}

export function decodeRevisionRef(v: unknown): RevisionRef {
  const o = closed(v, [
    "revision",
    "parentRevision",
    "parentAgreementDigest",
    "file",
    "commandId",
    "agreementDigest",
    "contractDigest",
    "summary",
    "amendedAt",
  ]);
  return {
    revision: integer(o.revision, 1, 10_000),
    parentRevision: nullable(o.parentRevision, (n) => integer(n, 1, 10_000)),
    parentAgreementDigest: nullable(o.parentAgreementDigest, decodeHash),
    file: nullable(o.file, decodeSafePrivateRelFile),
    commandId: decodeId(o.commandId),
    agreementDigest: decodeHash(o.agreementDigest),
    contractDigest: decodeHash(o.contractDigest),
    summary: text(o.summary, 2048, false),
    amendedAt: decodeTimestamp(o.amendedAt),
  };
}

export function decodePendingDraftPointer(v: unknown): PendingDraftPointer {
  const o = closed(v, [
    "draftDigest",
    "file",
    "baseRevision",
    "baseAgreementDigest",
    "summary",
    "riskLevel",
    "createdAt",
  ]);
  return {
    draftDigest: decodeHash(o.draftDigest),
    file: decodeSafePrivateRelFile(o.file),
    baseRevision: integer(o.baseRevision, 1, 10_000),
    baseAgreementDigest: decodeHash(o.baseAgreementDigest),
    summary: text(o.summary, 2048, true),
    riskLevel: oneOf(o.riskLevel, ["standard", "elevated"] as const),
    createdAt: decodeTimestamp(o.createdAt),
  };
}

export function decodeSealedCandidatePointer(
  v: unknown,
): SealedCandidatePointer {
  const o = closed(v, [
    "file",
    "milestoneId",
    "attemptNo",
    "checkpointSeq",
    "checkpointRef",
    "oid",
    "base",
    "agreementRevision",
    "agreementDigest",
  ]);
  const checkpointRef = text(o.checkpointRef, 256, true);
  if (
    !/^refs\/cadence\/runs\/[0-9a-f-]{36}\/checkpoints\/[1-9][0-9]*$/u.test(
      checkpointRef,
    )
  )
    throw new ContractError("invalid");
  return {
    file: decodeSafePrivateRelFile(o.file),
    milestoneId: decodeMilestoneId(o.milestoneId),
    attemptNo: integer(o.attemptNo, 1, 100_000),
    checkpointSeq: integer(o.checkpointSeq, 1, 100_000),
    checkpointRef,
    oid: decodeGitOid(o.oid),
    base: decodeGitOid(o.base),
    agreementRevision: integer(o.agreementRevision, 1, 10_000),
    agreementDigest: decodeHash(o.agreementDigest),
  };
}

export function decodeWaveSummaryV2(v: unknown): WaveSummaryV2 {
  const o = closed(v, [
    "index",
    "milestoneId",
    "title",
    "status",
    "attemptNo",
    "contractRevision",
    "agreementDigest",
    "baseCommit",
    "checkpointCommit",
    "checkpointRef",
    "retries",
    "taskCount",
    "completedTaskCount",
    ...["verdictSummary", "startedAt", "settledAt"].filter((k) => has(v, k)),
  ]);
  const verdictSummary =
    o.verdictSummary === undefined
      ? undefined
      : (() => {
          const vs = closed(o.verdictSummary, ["verdict", "attempt"]);
          return {
            verdict: oneOf(vs.verdict, VERIFIER_VERDICTS),
            attempt: integer(vs.attempt, 1, 100),
          };
        })();
  return {
    index: integer(o.index, 0, 1024),
    milestoneId: decodeMilestoneId(o.milestoneId),
    title: text(o.title, 256, true),
    status: oneOf(o.status, WAVE_STATUSES_V2),
    attemptNo: integer(o.attemptNo, 0, 100_000),
    contractRevision: integer(o.contractRevision, 1, 10_000),
    agreementDigest: decodeHash(o.agreementDigest),
    baseCommit: decodeGitOid(o.baseCommit),
    checkpointCommit: nullable(o.checkpointCommit, decodeGitOid),
    checkpointRef: nullable(o.checkpointRef, decodeCheckpointRef),
    retries: integer(o.retries, 0, 100),
    taskCount: integer(o.taskCount, 0, 128),
    completedTaskCount: integer(o.completedTaskCount, 0, 128),
    ...(verdictSummary ? { verdictSummary } : {}),
    ...(o.startedAt === undefined
      ? {}
      : { startedAt: decodeTimestamp(o.startedAt) }),
    ...(o.settledAt === undefined
      ? {}
      : { settledAt: decodeTimestamp(o.settledAt) }),
  };
}

export function decodeWaveAttemptSummary(v: unknown): WaveAttemptSummary {
  const o = closed(v, [
    "attemptNo",
    "executionId",
    "contractRevision",
    "agreementDigest",
    "outcome",
    "startedAt",
    ...["settledAt", "checkpointCommit"].filter((k) => has(v, k)),
  ]);
  return {
    attemptNo: integer(o.attemptNo, 1, 100_000),
    executionId: decodeId(o.executionId),
    contractRevision: integer(o.contractRevision, 1, 10_000),
    agreementDigest: decodeHash(o.agreementDigest),
    outcome: oneOf(o.outcome, [
      "running",
      "completed",
      "paused",
      "failed",
      "canceled",
    ] as const),
    startedAt: decodeTimestamp(o.startedAt),
    ...(o.settledAt === undefined
      ? {}
      : { settledAt: decodeTimestamp(o.settledAt) }),
    ...(o.checkpointCommit === undefined
      ? {}
      : { checkpointCommit: nullable(o.checkpointCommit, decodeGitOid) }),
  };
}

export function decodeWaveDetailV2(v: unknown): WaveDetailV2 {
  const o = closed(v, [
    "milestoneId",
    "latestAttemptNo",
    "tasks",
    "agents",
    "attemptHistory",
    "updatedAt",
    ...["planDigest", "verifierVerdict"].filter((k) => has(v, k)),
  ]);
  return {
    milestoneId: decodeMilestoneId(o.milestoneId),
    latestAttemptNo: integer(o.latestAttemptNo, 0, 100_000),
    ...(o.planDigest === undefined
      ? {}
      : { planDigest: decodeHash(o.planDigest) }),
    tasks: list(o.tasks, 32, decodeWaveTaskLedger),
    agents: list(o.agents, 64, decodeWaveAgentRecord),
    ...(o.verifierVerdict === undefined
      ? {}
      : { verifierVerdict: decodeVerifierVerdict(o.verifierVerdict) }),
    attemptHistory: list(o.attemptHistory, 64, decodeWaveAttemptSummary),
    updatedAt: decodeTimestamp(o.updatedAt),
  };
}

export function decodeAmendmentOperation(v: unknown): AmendmentOperation {
  const op = Object.getOwnPropertyDescriptor(v ?? {}, "op")?.value;
  if (op === "insert") {
    const o = closed(v, [
      "op",
      "milestone",
      ...["before", "after"].filter((k) => has(v, k)),
    ]);
    if (o.before !== undefined && o.after !== undefined) {
      throw new ContractError("invalid");
    }
    const m = closed(o.milestone, [
      "id",
      "title",
      "acceptance",
      ...(has(o.milestone, "dependsOn") ? ["dependsOn"] : []),
    ]);
    return {
      op: "insert",
      ...(o.before === undefined
        ? {}
        : { before: decodeMilestoneId(o.before) }),
      ...(o.after === undefined ? {} : { after: decodeMilestoneId(o.after) }),
      milestone: {
        id: decodeMilestoneId(m.id),
        title: text(m.title, 256, true),
        acceptance: text(m.acceptance, 2048, true),
        ...(m.dependsOn === undefined
          ? {}
          : {
              dependsOn: list(m.dependsOn, 32, decodeMilestoneId),
            }),
      },
    };
  }
  if (op === "update") {
    const o = closed(v, ["op", "id", "changes"]);
    const c = closed(
      o.changes,
      ["title", "acceptance", "dependsOn"].filter((k) => has(o.changes, k)),
    );
    const changes: {
      title?: string;
      acceptance?: string;
      dependsOn?: string[];
    } = {};
    if (c.title !== undefined) changes.title = text(c.title, 256, true);
    if (c.acceptance !== undefined)
      changes.acceptance = text(c.acceptance, 2048, true);
    if (c.dependsOn !== undefined)
      changes.dependsOn = list(c.dependsOn, 32, decodeMilestoneId);
    if (Object.keys(changes).length === 0) throw new ContractError("invalid");
    return {
      op: "update",
      id: decodeMilestoneId(o.id),
      changes,
    };
  }
  if (op === "remove") {
    const o = closed(v, ["op", "id"]);
    return {
      op: "remove",
      id: decodeMilestoneId(o.id),
    };
  }
  if (op === "move") {
    const o = closed(v, [
      "op",
      "id",
      ...["before", "after"].filter((k) => has(v, k)),
    ]);
    const hasBefore = o.before !== undefined;
    const hasAfter = o.after !== undefined;
    if (hasBefore === hasAfter) throw new ContractError("invalid");
    return {
      op: "move",
      id: decodeMilestoneId(o.id),
      ...(hasBefore ? { before: decodeMilestoneId(o.before) } : {}),
      ...(hasAfter ? { after: decodeMilestoneId(o.after) } : {}),
    };
  }
  throw new ContractError("invalid");
}

export function decodeCommandReceipt(v: unknown): CommandReceipt {
  const o = closed(v, [
    "commandId",
    "requestDigest",
    "action",
    "appliedControlRevision",
    "appliedContractRevision",
    "committedAt",
    ...["executionId", "resumeStatus", "resumeError"].filter((k) => has(v, k)),
  ]);
  return {
    commandId: decodeId(o.commandId),
    requestDigest: decodeHash(o.requestDigest),
    action: oneOf(o.action, COMMAND_RECEIPT_ACTIONS),
    appliedControlRevision: integer(o.appliedControlRevision, 0, 100_000_000),
    appliedContractRevision: integer(o.appliedContractRevision, 1, 10_000),
    ...(o.executionId === undefined
      ? {}
      : { executionId: decodeId(o.executionId) }),
    ...(o.resumeStatus === undefined
      ? {}
      : {
          resumeStatus: oneOf(o.resumeStatus, [
            "not-started",
            "admitted",
            "unknown",
          ] as const),
        }),
    ...(o.resumeError === undefined
      ? {}
      : { resumeError: text(o.resumeError, 512) }),
    committedAt: decodeTimestamp(o.committedAt),
  };
}

export function decodeAmendmentDiff(v: unknown): AmendmentDiff {
  const o = closed(v, [
    "milestoneChanges",
    "changedTopFields",
    "checksAdded",
    "checksRemoved",
    "checksModified",
    "limitsDelta",
    "invalidatesCurrentSeal",
    "sealInvalidationReasons",
    "riskLevel",
    "riskReasons",
    ...(has(v, "installsChanged") ? ["installsChanged"] : []),
  ]);
  const milestoneChanges = list(o.milestoneChanges, EPIC_MAX_WAVES * 2, (c) => {
    const m = closed(c, [
      "id",
      "op",
      ...["title", "changedFields", "beforeIndex", "afterIndex"].filter((k) =>
        has(c, k),
      ),
    ]);
    return {
      id: decodeMilestoneId(m.id),
      op: oneOf(m.op, ["insert", "update", "remove", "move"] as const),
      ...(m.title === undefined ? {} : { title: text(m.title, 256, true) }),
      ...(m.changedFields === undefined
        ? {}
        : {
            changedFields: list(m.changedFields, 16, (f) => text(f, 64, true)),
          }),
      ...(m.beforeIndex === undefined
        ? {}
        : { beforeIndex: integer(m.beforeIndex, 0, 1024) }),
      ...(m.afterIndex === undefined
        ? {}
        : { afterIndex: integer(m.afterIndex, 0, 1024) }),
    };
  });
  const checkEntry = (entry: unknown) => {
    const e = closed(entry, ["name", "command"]);
    return {
      name: text(e.name, 128, true),
      command: text(e.command, 4096, true),
    };
  };
  if (
    o.limitsDelta === null ||
    typeof o.limitsDelta !== "object" ||
    Array.isArray(o.limitsDelta)
  )
    throw new ContractError("invalid");
  const limitsDelta: AmendmentDiff["limitsDelta"] = {};
  for (const [k, rawDelta] of Object.entries(
    o.limitsDelta as Record<string, unknown>,
  )) {
    const key = text(k, 64, true);
    const d = closed(rawDelta, ["from", "to"]);
    limitsDelta[key] = {
      from:
        d.from === null
          ? null
          : typeof d.from === "number" && Number.isFinite(d.from)
            ? d.from
            : (() => {
                throw new ContractError("invalid");
              })(),
      to:
        d.to === null
          ? null
          : typeof d.to === "number" && Number.isFinite(d.to)
            ? d.to
            : (() => {
                throw new ContractError("invalid");
              })(),
    };
  }
  const installsChanged =
    o.installsChanged === undefined
      ? undefined
      : (() => {
          const ic = closed(o.installsChanged, ["from", "to"]);
          return { from: bool(ic.from), to: bool(ic.to) };
        })();
  const decoded: AmendmentDiff = {
    milestoneChanges,
    changedTopFields: list(o.changedTopFields, 32, (f) => text(f, 64, true)),
    checksAdded: list(o.checksAdded, 32, checkEntry),
    checksRemoved: list(o.checksRemoved, 32, (n) => text(n, 128, true)),
    checksModified: list(o.checksModified, 32, checkEntry),
    ...(installsChanged ? { installsChanged } : {}),
    limitsDelta,
    invalidatesCurrentSeal: bool(o.invalidatesCurrentSeal),
    sealInvalidationReasons: list(o.sealInvalidationReasons, 32, (r) =>
      text(r, 512, true),
    ),
    riskLevel: oneOf(o.riskLevel, ["standard", "elevated"] as const),
    riskReasons: list(o.riskReasons, 32, (r) => text(r, 512, true)),
  };
  canonicalJson(decoded, EPIC_AMENDMENT_DIFF_BYTES);
  return decoded;
}

export function decodeEpicLedgerV1(v: unknown): EpicLedgerV1 {
  const o = closed(v, [
    "schema",
    "epicId",
    "runId",
    "contract",
    "contractDigest",
    "targetBranch",
    "status",
    "currentWave",
    "waves",
    "activeBreaker",
    "updatedAt",
    ...(has(v, "spentBudgetUsd") ? ["spentBudgetUsd"] : []),
  ]);
  const contract = decodeGoalContract(o.contract);
  const contractDigest = decodeHash(o.contractDigest);
  if (contract.contractDigest !== contractDigest)
    throw new ContractError("invalid");
  return {
    schema: literal(o.schema, EPIC_SCHEMA),
    epicId: decodeEpicEntityId(o.epicId),
    runId: decodeId(o.runId),
    contract,
    contractDigest,
    targetBranch: text(o.targetBranch, 256, true),
    status: oneOf(o.status, EPIC_STATUSES),
    currentWave: integer(o.currentWave, 0, 1024),
    waves: list(o.waves, EPIC_MAX_WAVES, decodeWaveRecord),
    activeBreaker: nullable(o.activeBreaker, decodeCircuitBreakerRecord),
    ...(o.spentBudgetUsd === undefined
      ? {}
      : { spentBudgetUsd: decodeSpentBudgetUsd(o.spentBudgetUsd) }),
    updatedAt: decodeTimestamp(o.updatedAt),
  };
}

export function decodeEpicLedgerV2(v: unknown): EpicLedgerV2 {
  const o = closed(v, [
    "schema",
    "epicId",
    "runId",
    "orchestrationMode",
    "delivery",
    "targetBranch",
    "status",
    "controlRevision",
    "contractRevision",
    "agreementDigest",
    "contractDigest",
    "limits",
    "activeExecutionId",
    "currentWave",
    "revisions",
    "waves",
    "usedMilestoneIds",
    "breakpoints",
    "pauseRequest",
    "activePause",
    "pendingDraft",
    "sealedCandidate",
    "spentBudgetUsd",
    "recentCommands",
    "updatedAt",
  ]);
  const revisions = list(o.revisions, 256, decodeRevisionRef);
  if (!revisions.length) throw new ContractError("invalid");
  const contractRevision = integer(o.contractRevision, 1, 10_000);
  const latest = revisions.at(-1);
  if (!latest || latest.revision !== contractRevision)
    throw new ContractError("invalid");
  for (let i = 0; i < revisions.length; i++) {
    const rev = revisions[i];
    if (rev.revision !== i + 1) throw new ContractError("invalid");
    if (i === 0) {
      if (rev.parentRevision !== null || rev.parentAgreementDigest !== null)
        throw new ContractError("invalid");
    } else {
      const prev = revisions[i - 1];
      if (
        rev.parentRevision !== prev.revision ||
        rev.parentAgreementDigest !== prev.agreementDigest
      )
        throw new ContractError("invalid");
    }
  }
  const agreementDigest = decodeHash(o.agreementDigest);
  const contractDigest = decodeHash(o.contractDigest);
  if (
    latest.agreementDigest !== agreementDigest ||
    latest.contractDigest !== contractDigest
  )
    throw new ContractError("invalid");
  const waves = list(o.waves, EPIC_MAX_WAVES, decodeWaveSummaryV2);
  if (
    !waves.length ||
    (o.orchestrationMode === "single-wave" && waves.length !== 1) ||
    (o.status === "completed" && waves.some((wave) => wave.status !== "done"))
  )
    throw new ContractError("invalid");
  const usedMilestoneIds = list(o.usedMilestoneIds, 512, decodeMilestoneId);
  const breakpoints = list(o.breakpoints, EPIC_MAX_WAVES, decodeMilestoneId);
  if (new Set(breakpoints).size !== breakpoints.length)
    throw new ContractError("invalid");
  return {
    schema: literal(o.schema, EPIC_SCHEMA_V2),
    epicId: decodeEpicEntityId(o.epicId),
    runId: decodeId(o.runId),
    orchestrationMode: oneOf(o.orchestrationMode, ORCHESTRATION_MODES),
    delivery: oneOf(o.delivery, ["local-merge", "working-copy"] as const),
    targetBranch: text(o.targetBranch, 256, true),
    status: oneOf(o.status, EPIC_STATUSES_V2),
    controlRevision: integer(o.controlRevision, 0, 100_000_000),
    contractRevision,
    agreementDigest,
    contractDigest,
    limits: decodeEpicLimits(o.limits),
    activeExecutionId: nullable(o.activeExecutionId, decodeId),
    currentWave: integer(o.currentWave, 0, 1024),
    revisions,
    waves,
    usedMilestoneIds: [...new Set(usedMilestoneIds)],
    breakpoints,
    pauseRequest: nullable(o.pauseRequest, decodePauseRequestState),
    activePause: nullable(o.activePause, decodePauseState),
    pendingDraft: nullable(o.pendingDraft, decodePendingDraftPointer),
    sealedCandidate: nullable(o.sealedCandidate, decodeSealedCandidatePointer),
    spentBudgetUsd: decodeSpentBudgetUsd(o.spentBudgetUsd),
    recentCommands: list(
      o.recentCommands,
      EPIC_RECENT_COMMANDS_MAX,
      decodeCommandReceipt,
    ),
    updatedAt: decodeTimestamp(o.updatedAt),
  };
}

export function decodeSealedCandidateRecord(v: unknown): SealedCandidateRecord {
  const o = closed(v, [
    "schema",
    "runId",
    "milestoneId",
    "attemptNo",
    "checkpointSeq",
    "checkpointRef",
    "oid",
    "base",
    "agreementRevision",
    "agreementDigest",
    "contractDigest",
    "scope",
    "createdAt",
    ...(has(v, "route") ? ["route"] : []),
    ...(has(v, "baseline") ? ["baseline"] : []),
  ]);
  const checkpointRef = text(o.checkpointRef, 256, true);
  if (!checkpointRef.startsWith("refs/cadence/runs/"))
    throw new ContractError("invalid");
  return {
    schema: literal(o.schema, SEAL_SCHEMA),
    runId: decodeId(o.runId),
    milestoneId: decodeMilestoneId(o.milestoneId),
    attemptNo: integer(o.attemptNo, 1, 10_000),
    checkpointSeq: integer(o.checkpointSeq, 1, 1_000_000),
    checkpointRef,
    oid: decodeGitOid(o.oid),
    base: decodeGitOid(o.base),
    agreementRevision: integer(o.agreementRevision, 1, 10_000),
    agreementDigest: decodeHash(o.agreementDigest),
    contractDigest: decodeHash(o.contractDigest),
    scope: list(o.scope, 2048, (p) => text(p, 512, true)),
    ...(o.route !== undefined ? { route: o.route } : {}),
    ...(o.baseline !== undefined ? { baseline: o.baseline } : {}),
    createdAt: decodeTimestamp(o.createdAt),
  };
}

export function decodeWorkflowWaveView(v: unknown): WorkflowWaveView {
  const o = closed(v, ["milestoneId", "summary", "detail", "milestone"]);
  return {
    milestoneId: decodeMilestoneId(o.milestoneId),
    summary: nullable(o.summary, decodeWaveSummaryV2),
    detail: nullable(o.detail, decodeWaveDetailV2),
    milestone: nullable(o.milestone, decodeGoalMilestone),
  };
}

export function decodeWorkflowRevisionsView(v: unknown): WorkflowRevisionsView {
  const o = closed(v, [
    "currentRevision",
    "total",
    "page",
    "totalPages",
    "revisions",
  ]);
  const page = integer(o.page, 1, 10_000);
  const totalPages = integer(o.totalPages, 1, 10_000);
  if (page > totalPages) throw new ContractError("invalid");
  return {
    currentRevision: integer(o.currentRevision, 1, 10_000),
    total: integer(o.total, 0, 10_000),
    page,
    totalPages,
    revisions: list(o.revisions, 64, decodeRevisionRef),
  };
}

function completeAmendment(
  view: WorkflowAmendmentView,
): view is WorkflowAmendmentView & {
  pending: PendingDraftPointer;
  diff: AmendmentDiff;
  details: AmendmentDetails;
} {
  const { pending, diff, details } = view;
  if (
    !pending ||
    !diff ||
    !details ||
    view.diagnostic !== undefined ||
    !view.proposedContractDigest ||
    !view.proposedAgreementDigest ||
    view.baseRevision !== pending.baseRevision ||
    view.baseAgreementDigest !== pending.baseAgreementDigest ||
    view.summary !== pending.summary ||
    view.createdAt !== pending.createdAt ||
    diff.riskLevel !== pending.riskLevel
  )
    return false;
  const fields = diff.changedTopFields;
  let index = 0;
  for (const change of diff.milestoneChanges) {
    if (
      !change.title ||
      (change.op !== "insert" && change.beforeIndex === undefined) ||
      (change.op !== "remove" && change.afterIndex === undefined)
    )
      return false;
    if (change.op === "insert" || change.op === "update") {
      const m = details.milestones?.[index++];
      if (m?.id !== change.id || m.title !== change.title || !m.acceptance)
        return false;
    }
  }
  if (index !== details.milestones?.length) return false;
  index = 0;
  for (const changes of [diff.checksAdded, diff.checksModified]) {
    for (const change of changes) {
      const check = details.checks?.[index++];
      if (check?.name !== change.name || check.command !== change.command)
        return false;
    }
  }
  if (index !== details.checks?.length) return false;
  const present = {
    goal: details.goal !== undefined,
    globalSpec: details.globalSpec !== undefined,
    nonGoals: details.nonGoals !== undefined,
    checks: index + diff.checksRemoved.length > 0,
    installs: diff.installsChanged !== undefined,
    limits: Object.keys(diff.limitsDelta).length > 0,
  };
  return (
    (fields.length > 0 || diff.milestoneChanges.length > 0) &&
    fields.every((key) => Object.hasOwn(present, key)) &&
    Object.entries(present).every(([key, set]) => fields.includes(key) === set)
  );
}

/** A detail response is authority only for the exact run projection being reviewed. */
export function currentAmendment(
  epic: EpicProjection | undefined,
  view: WorkflowAmendmentView | undefined,
) {
  const pointer = epic?.pendingDraft;
  if (
    epic?.schema !== EPIC_SCHEMA_V2 ||
    epic.controlRevision === undefined ||
    !pointer ||
    !view ||
    !completeAmendment(view) ||
    view.pending.draftDigest !== pointer.draftDigest ||
    view.pending.file !== pointer.file ||
    view.pending.baseRevision !== pointer.baseRevision ||
    view.pending.baseAgreementDigest !== pointer.baseAgreementDigest ||
    view.pending.summary !== pointer.summary ||
    view.pending.riskLevel !== pointer.riskLevel ||
    view.pending.createdAt !== pointer.createdAt ||
    view.baseRevision !== epic.contractRevision ||
    view.baseAgreementDigest !== epic.agreementDigest ||
    view.baseContractDigest !== epic.contractDigest
  )
    return undefined;
  return view;
}

/** Show removals of optional check settings as well as additions. */
export function amendmentCheckSettings(check: WorkflowCheck): string {
  return JSON.stringify(
    {
      timeoutMs: check.timeoutMs ?? null,
      tier: check.tier ?? null,
      scope: check.scope ?? null,
      exclusive: check.exclusive ?? null,
      resourceLock: check.resourceLock ?? null,
      outputAssertions: check.outputAssertions ?? null,
    },
    null,
    2,
  );
}

/** Inject the plan check decoder to avoid a runtime cycle with workflow.ts. */
export function decodeWorkflowAmendmentView(
  v: unknown,
  decodeCheck: typeof decodeWorkflowCheck,
): WorkflowAmendmentView {
  if (has(v, "diagnostic")) {
    const o = closed(v, ["pending", "diagnostic"]);
    return {
      pending: decodePendingDraftPointer(o.pending),
      diagnostic: text(o.diagnostic, 1024, true),
    };
  }
  if (!has(v, "diff")) {
    const o = closed(v, ["pending"]);
    if (o.pending !== null) throw new ContractError("invalid");
    return { pending: null };
  }
  const o = closed(v, [
    "pending",
    "summary",
    "baseRevision",
    "baseAgreementDigest",
    "baseContractDigest",
    "proposedContractDigest",
    "proposedAgreementDigest",
    "diff",
    "details",
    "createdAt",
  ]);
  const diff = decodeAmendmentDiff(o.diff);
  const d = closed(o.details, [
    "milestones",
    "checks",
    ...["goal", "globalSpec", "nonGoals"].filter((key) =>
      diff.changedTopFields.includes(key),
    ),
  ]);
  const view: WorkflowAmendmentView = {
    pending: decodePendingDraftPointer(o.pending),
    summary: text(o.summary, 2048, true),
    baseRevision: integer(o.baseRevision, 1, 10_000),
    baseAgreementDigest: decodeHash(o.baseAgreementDigest),
    baseContractDigest: decodeHash(o.baseContractDigest),
    proposedContractDigest: decodeHash(o.proposedContractDigest),
    proposedAgreementDigest: decodeHash(o.proposedAgreementDigest),
    diff,
    details: {
      ...(d.goal === undefined ? {} : { goal: text(d.goal, 8192, true) }),
      ...(d.globalSpec === undefined
        ? {}
        : { globalSpec: text(d.globalSpec, 32768) }),
      ...(d.nonGoals === undefined
        ? {}
        : { nonGoals: list(d.nonGoals, 32, (item) => text(item, 1024, true)) }),
      milestones: list(d.milestones, EPIC_MAX_WAVES, decodeGoalMilestone),
      checks: list(d.checks, 16, (c) => decodeCheck(c, "checks", true)),
    },
    createdAt: decodeTimestamp(o.createdAt),
  };
  if (!completeAmendment(view)) throw new ContractError("invalid");
  return view;
}

export function createPauseState(input: {
  id: string;
  kind: PauseKind;
  reason: PauseReason;
  waveMilestoneId: string;
  waveIndex: number;
  taskId?: string;
  summary: string;
  completedWaves: readonly number[];
  evidence?: readonly string[];
  options?: readonly CircuitBreakerDecision[];
  createdAt?: number;
}): PauseState {
  const completedWaves = [...new Set(input.completedWaves)].sort(
    (a, b) => a - b,
  );
  const defaultOptions: CircuitBreakerDecision[] =
    input.kind === "user-pause" || input.kind === "breakpoint"
      ? completedWaves.length > 0
        ? ["resume", "rollback-wave", "abort"]
        : ["resume", "abort"]
      : completedWaves.length > 0
        ? ["resume", "retry-wave", "rollback-wave", "abort"]
        : ["resume", "retry-wave", "abort"];
  const evidence = (input.evidence ?? [])
    .map((e) => e.trim())
    .filter(Boolean)
    .slice(0, 64)
    .map((e) => clipUtf8Bytes(e, 2048));
  return decodePauseState({
    id: input.id,
    kind: input.kind,
    reason: input.reason,
    waveMilestoneId: input.waveMilestoneId,
    waveIndex: input.waveIndex,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    summary:
      clipUtf8Bytes(input.summary.trim(), 4096) ||
      `Wave ${input.waveIndex} paused (${input.reason}).`,
    completedWaves,
    evidence,
    options: input.options?.length ? [...input.options] : defaultOptions,
    createdAt: input.createdAt ?? Date.now(),
  });
}

export function decodeEpicLedger(v: unknown): EpicLedger {
  if (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    (v as { schema?: unknown }).schema === EPIC_SCHEMA_V2
  ) {
    return decodeEpicLedgerV2(v);
  }
  return decodeEpicLedgerV1(v);
}

/** Convert a breaker/crash/rollback PauseState into a legacy CircuitBreakerRecord
 * projection; user-pause and breakpoint return null so they are never shown as errors. */
export function pauseStateToBreaker(
  pause: PauseState | null | undefined,
): CircuitBreakerRecord | null {
  if (!pause) return null;
  if (pause.kind === "user-pause" || pause.kind === "breakpoint") return null;
  const reason: CircuitBreakerReason = (
    CIRCUIT_BREAKER_REASONS as readonly string[]
  ).includes(pause.reason)
    ? (pause.reason as CircuitBreakerReason)
    : "retry-limit";
  return {
    id: pause.id,
    reason,
    waveIndex: pause.waveIndex,
    ...(pause.taskId ? { taskId: pause.taskId } : {}),
    summary: pause.summary,
    completedWaves: [...pause.completedWaves],
    evidence: [...pause.evidence],
    options: [...pause.options],
    createdAt: pause.createdAt,
    ...(pause.resolvedAt !== undefined ? { resolvedAt: pause.resolvedAt } : {}),
    ...(pause.resolution ? { resolution: { ...pause.resolution } } : {}),
  };
}

export function breakerToPauseState(
  breaker: CircuitBreakerRecord,
  waveMilestoneId: string,
  kind: PauseKind = "breaker",
): PauseState {
  return {
    id: breaker.id,
    kind,
    reason: breaker.reason,
    waveMilestoneId,
    waveIndex: breaker.waveIndex,
    ...(breaker.taskId ? { taskId: breaker.taskId } : {}),
    summary: breaker.summary,
    completedWaves: [...breaker.completedWaves],
    evidence: [...breaker.evidence],
    options: [...breaker.options],
    createdAt: breaker.createdAt,
    ...(breaker.resolvedAt !== undefined
      ? { resolvedAt: breaker.resolvedAt }
      : {}),
    ...(breaker.resolution ? { resolution: { ...breaker.resolution } } : {}),
  };
}

export function decodeEpicProjection(v: unknown): EpicProjection {
  const optionalKeys = [
    "schema",
    "orchestrationMode",
    "waveSummaries",
    "activePause",
    "pauseRequest",
    "breakpoints",
    "pendingDraft",
    "controlRevision",
    "contractRevision",
    "agreementDigest",
    "activeExecutionId",
    "spentBudgetUsd",
  ].filter((k) => has(v, k));
  const o = closed(v, [
    "epicId",
    "status",
    "currentWave",
    "totalWaves",
    "milestones",
    "waves",
    "activeBreaker",
    "limits",
    "contractDigest",
    ...optionalKeys,
  ]);
  const milestones = list(o.milestones, EPIC_MAX_WAVES, (item) => {
    const m = closed(item, ["id", "title", "acceptance", "status"]);
    return {
      id: decodeMilestoneId(m.id),
      title: text(m.title, 256, true),
      acceptance: text(m.acceptance, 2048, false),
      status: oneOf(m.status, MILESTONE_PROJECTION_STATUSES),
    };
  });
  return {
    ...(o.schema === undefined
      ? {}
      : { schema: oneOf(o.schema, [EPIC_SCHEMA, EPIC_SCHEMA_V2] as const) }),
    epicId: decodeEpicEntityId(o.epicId),
    ...(o.orchestrationMode === undefined
      ? {}
      : {
          orchestrationMode: oneOf(o.orchestrationMode, ORCHESTRATION_MODES),
        }),
    status: oneOf(o.status, EPIC_STATUSES),
    currentWave: integer(o.currentWave, 0, 1024),
    totalWaves: integer(o.totalWaves, 0, EPIC_MAX_WAVES),
    milestones,
    waves: list(o.waves, EPIC_MAX_WAVES, decodeWaveRecord),
    ...(o.waveSummaries === undefined
      ? {}
      : {
          waveSummaries: list(
            o.waveSummaries,
            EPIC_MAX_WAVES,
            decodeWaveSummaryV2,
          ),
        }),
    activeBreaker: nullable(o.activeBreaker, decodeCircuitBreakerRecord),
    ...(o.activePause === undefined
      ? {}
      : { activePause: nullable(o.activePause, decodePauseState) }),
    ...(o.pauseRequest === undefined
      ? {}
      : { pauseRequest: nullable(o.pauseRequest, decodePauseRequestState) }),
    ...(o.breakpoints === undefined
      ? {}
      : {
          breakpoints: list(o.breakpoints, EPIC_MAX_WAVES, decodeMilestoneId),
        }),
    ...(o.pendingDraft === undefined
      ? {}
      : { pendingDraft: nullable(o.pendingDraft, decodePendingDraftPointer) }),
    ...(o.controlRevision === undefined
      ? {}
      : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    ...(o.contractRevision === undefined
      ? {}
      : { contractRevision: integer(o.contractRevision, 1, 10_000) }),
    ...(o.agreementDigest === undefined
      ? {}
      : { agreementDigest: decodeHash(o.agreementDigest) }),
    ...(o.activeExecutionId === undefined
      ? {}
      : { activeExecutionId: nullable(o.activeExecutionId, decodeId) }),
    ...(o.spentBudgetUsd === undefined
      ? {}
      : { spentBudgetUsd: decodeSpentBudgetUsd(o.spentBudgetUsd) }),
    limits: decodeEpicLimits(o.limits),
    contractDigest: decodeHash(o.contractDigest),
  };
}

const ACTIVE_WAVE_STATUSES = new Set<WaveStatus>([
  "planning",
  "executing",
  "integrating",
  "verifying",
]);
const DONE_WAVE_STATUSES = new Set<WaveStatus>(["merged", "done"]);

/** Project a durable EpicLedger (v1 or v2) into the bounded summary carried on
 * WorkflowRun and displayed by WebUI/CLI surfaces. Pure and side-effect free. */
export function projectEpicLedger(
  ledger: EpicLedger,
  options: {
    waveDetails?: ReadonlyMap<string, WaveDetailV2>;
    contract?: GoalContract;
  } = {},
): EpicProjection {
  if (isEpicLedgerV2(ledger)) {
    const milestoneById = new Map(
      (options.contract?.milestones ?? []).map((m) => [m.id, m]),
    );
    const clipAcceptance = ledger.waves.length > 8 ? 256 : 2048;
    let latestDoneIdx = -1;
    for (const w of ledger.waves) {
      if (w.status === "done") latestDoneIdx = Math.max(latestDoneIdx, w.index);
    }
    const expandedIndices = new Set<number>([ledger.currentWave]);
    if (latestDoneIdx >= 0) expandedIndices.add(latestDoneIdx);

    const milestones: EpicMilestoneProjection[] = ledger.waves.map((wave) => {
      const m = milestoneById.get(wave.milestoneId);
      let status: EpicMilestoneProjection["status"] = "pending";
      if (wave.status === "done") status = "done";
      else if (wave.status === "paused") status = "paused";
      else if (ACTIVE_WAVE_STATUSES.has(wave.status)) status = "active";
      else if (
        ledger.status === "paused" &&
        ledger.activePause?.waveIndex === wave.index
      ) {
        status = ledger.activePause.kind === "breaker" ? "blocked" : "paused";
      }
      const rawAcceptance = m?.acceptance ?? wave.title;
      return {
        id: wave.milestoneId,
        title: m?.title ?? wave.title,
        acceptance: clipUtf8Bytes(rawAcceptance, clipAcceptance),
        status,
      };
    });

    const activeBreaker = pauseStateToBreaker(ledger.activePause);
    const waves: WaveRecord[] = ledger.waves.map((summary) => {
      const detail = expandedIndices.has(summary.index)
        ? options.waveDetails?.get(summary.milestoneId)
        : undefined;
      return {
        index: summary.index,
        milestoneIds: [summary.milestoneId],
        status: summary.status,
        baseCommit: summary.baseCommit,
        checkpointCommit: summary.checkpointCommit,
        checkpointRef: summary.checkpointRef,
        ...(detail?.planDigest ? { planDigest: detail.planDigest } : {}),
        retries: summary.retries,
        tasks: detail ? structuredClone(detail.tasks) : [],
        ...(detail?.agents?.length
          ? { agents: structuredClone(detail.agents) }
          : {}),
        ...(detail?.verifierVerdict
          ? { verifierVerdict: structuredClone(detail.verifierVerdict) }
          : {}),
        ...(activeBreaker && activeBreaker.waveIndex === summary.index
          ? { breaker: structuredClone(activeBreaker) }
          : {}),
        ...(summary.startedAt !== undefined
          ? { startedAt: summary.startedAt }
          : {}),
        ...(summary.settledAt !== undefined
          ? { settledAt: summary.settledAt }
          : {}),
      };
    });

    return {
      schema: EPIC_SCHEMA_V2,
      epicId: ledger.epicId,
      orchestrationMode: ledger.orchestrationMode,
      status: ledger.status,
      currentWave: ledger.currentWave,
      totalWaves: ledger.waves.length,
      milestones,
      waves,
      waveSummaries: structuredClone(ledger.waves),
      activeBreaker,
      activePause: ledger.activePause
        ? structuredClone(ledger.activePause)
        : null,
      pauseRequest: ledger.pauseRequest
        ? structuredClone(ledger.pauseRequest)
        : null,
      breakpoints: [...ledger.breakpoints],
      pendingDraft: ledger.pendingDraft
        ? structuredClone(ledger.pendingDraft)
        : null,
      controlRevision: ledger.controlRevision,
      contractRevision: ledger.contractRevision,
      agreementDigest: ledger.agreementDigest,
      activeExecutionId: ledger.activeExecutionId,
      spentBudgetUsd: ledger.spentBudgetUsd,
      limits: { ...ledger.limits },
      contractDigest: ledger.contractDigest,
    };
  }

  const milestones: EpicMilestoneProjection[] = ledger.contract.milestones.map(
    (milestone) => {
      const waves = ledger.waves.filter((w) =>
        w.milestoneIds.includes(milestone.id),
      );
      let status: EpicMilestoneProjection["status"] = "pending";
      if (waves.length > 0) {
        if (waves.some((w) => w.status === "blocked")) status = "blocked";
        else if (waves.some((w) => w.status === "paused")) status = "paused";
        else if (waves.some((w) => ACTIVE_WAVE_STATUSES.has(w.status)))
          status = "active";
        else if (waves.every((w) => DONE_WAVE_STATUSES.has(w.status)))
          status = "done";
      } else if (ledger.status === "completed") {
        status = "done";
      } else if (ledger.status === "blocked" && ledger.activeBreaker) {
        status = "blocked";
      }
      return {
        id: milestone.id,
        title: milestone.title,
        acceptance: milestone.acceptance,
        status,
      };
    },
  );
  return {
    epicId: ledger.epicId,
    status: ledger.status,
    currentWave: ledger.currentWave,
    totalWaves: ledger.waves.length,
    milestones,
    waves: structuredClone(ledger.waves),
    activeBreaker: ledger.activeBreaker
      ? structuredClone(ledger.activeBreaker)
      : null,
    limits: { ...ledger.contract.limits },
    contractDigest: ledger.contractDigest,
  };
}

export interface ParsedSpecMarkdown {
  milestones: GoalMilestone[];
  nonGoals: string[];
  acceptance: string;
  design: string;
  /** Original Markdown with the `## Milestones` section stripped cleanly so
   * `milestones[]` is the sole authoritative wave list without duplication. */
  globalSpec: string;
}

const HEADING_PREFIX_RE =
  /^(?:[（(](?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)[）)]\s*[:：.、\-–—]?\s*|(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)\s*[.、)）:：\-–—]\s*|第\s*(?:\d+|[一二三四五六七八九十]+)\s*[部分章节步阶段]?\s*[:：.、\s\-–—]\s*|(?:step|part|section)\s+\d+\s*[:：.\-–—]\s*)/iu;
const MILESTONE_HEADING =
  /(?:^|[\s/&|（(【[:：–—])(?:milestones?|roadmap)(?=$|[\s/&|）)】\]:：–—,，])|^(?:(?:delivery|implementation|execution|project|development|rolling)\s+)?(?:waves?|phases?)(?=$|\s*[&/|（(【[:：–—]|\s+-|\s+(?:and|plan|breakdown|schedule|criteria|pass|acceptance|milestones?|overview)\b)|(?:里程碑|波次|路线图)|(?:^|[\s/·])(?:(?:研发|开发|实施|交付|执行|主要|各|分)?阶段(?:划分|计划|规划|目标|拆分|安排|清单|列表|任务|里程碑)?)(?=$|[\s/&|与及和（(【[:：–—,，])/iu;
const NON_GOALS_HEADING =
  /(?:^|[\s/&|（(【[:：–—])(?:non[- ]?goals?|out[- ]?of[- ]?scope|exclusions?)(?=$|[\s/&|）)】\]:：–—,，])|(?:非目标|不做|不在范围|范围外|排除项)/iu;
const ACCEPTANCE_HEADING =
  /(?:^|[\s/&|（(【[:：–—])(?:acceptance(?:\s+criteria)?|verification(?:\s+criteria)?|definition\s+of\s+done|done(?:\s+criteria)?|(?:pass|success)\s+criteria)(?=$|[\s/&|）)】\]:：–—,，])|(?:验收(?:标准|条件|要求)?|完成标准|通过标准|验证标准)/iu;

function stripHeadingPrefix(label: string): string {
  return label.trim().replace(HEADING_PREFIX_RE, "").trim();
}

const UTF8_ENCODER = new TextEncoder();

function utf8Length(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

/** Browser-safe UTF-8 byte clipping on code-point boundaries (never splits
 * multi-byte UTF-8 characters or UTF-16 surrogate pairs). */
function clipUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || !value) return "";
  if (utf8Length(value) <= maxBytes) return value;
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = utf8Length(ch);
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out.trimEnd();
}

function clipTitle(value: string, maxBytes = 200): string {
  const line = value.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  return clipUtf8Bytes(line, maxBytes);
}

/** Deterministically extract coarse milestones, non-goals, acceptance summary,
 * remaining design text, and stripped globalSpec from a Markdown specification.
 * In `strict: true` mode (used for v2 admission/amendment), excess milestones,
 * duplicate explicit IDs, or over-budget entries throw `SpecParseError` instead
 * of silently truncating or dropping requirements. */
export function parseSpecMarkdown(
  spec: string,
  options: { strict?: boolean; maxMilestones?: number } = {},
): ParsedSpecMarkdown {
  const strict = Boolean(options.strict);
  const maxMilestones = options.maxMilestones ?? EPIC_MAX_WAVES;
  const lines = spec.replace(/\r\n/gu, "\n").split("\n");
  const sections = {
    design: [] as string[],
    milestones: [] as (string | { fence: string })[],
    nonGoals: [] as string[],
    acceptance: [] as string[],
  };
  let current: keyof typeof sections = "design";
  let milestoneDepth = 0;
  const globalLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const left = line.trimStart();
    const marker = /^(?:`{3,}|~{3,})/u.exec(left)?.[0];
    if (marker && (marker[0] === "~" || !left.includes("`", marker.length))) {
      // Consume the whole example before recognizing headings or milestone items.
      // A closer must use the same marker, be at least as long, and stand alone.
      const start = i;
      while (i + 1 < lines.length) {
        const candidate = lines[++i].trim();
        if (candidate.startsWith(marker) && /^(?:`+|~+)$/u.test(candidate))
          break;
      }
      if (current === "milestones") {
        const fence = lines.slice(start, i + 1).join("\n");
        sections.milestones.push({ fence });
      } else {
        for (let j = start; j <= i; j++) {
          sections[current].push(lines[j]);
          globalLines.push(lines[j]);
        }
      }
      continue;
    }

    const heading = /^(#{1,3})\s+(.+?)\s*#*$/u.exec(line);
    if (heading) {
      const level = heading[1].length;
      // Level-3 subheadings strictly deeper than the active Milestones heading
      // (e.g. `### M1: Core Verification Pipeline`) stay as milestone items
      // even when their titles mention acceptance/verification/exclusion words.
      if (current === "milestones" && level === 3 && level > milestoneDepth) {
        sections.milestones.push(line);
        continue;
      }
      const label = stripHeadingPrefix(heading[2]);
      if (NON_GOALS_HEADING.test(label)) {
        current = "nonGoals";
        globalLines.push(line);
        continue;
      }
      if (MILESTONE_HEADING.test(label)) {
        current = "milestones";
        milestoneDepth = level;
        continue;
      }
      if (ACCEPTANCE_HEADING.test(label)) {
        current = "acceptance";
        globalLines.push(line);
        continue;
      }
      current = "design";
      globalLines.push(line);
      sections.design.push(line);
      continue;
    }
    sections[current].push(line);
    if (current !== "milestones") globalLines.push(line);
  }

  const milestones: GoalMilestone[] = [];
  const usedIds = new Set<string>();
  const allocId = (preferred?: string): string => {
    if (preferred !== undefined) {
      if (!MILESTONE_ID_RE.test(preferred) || preferred.includes("..")) {
        if (strict)
          throw new SpecParseError(
            "spec",
            `invalid milestone ID "${preferred}"`,
          );
      } else if (usedIds.has(preferred)) {
        if (strict)
          throw new SpecParseError(
            "spec",
            `duplicate milestone ID "${preferred}"`,
          );
      } else {
        usedIds.add(preferred);
        return preferred;
      }
    }
    let n = milestones.length + 1;
    while (usedIds.has(`m${n}`)) n++;
    const id = `m${n}`;
    usedIds.add(id);
    return id;
  };

  let afterFence = false;
  for (const entry of sections.milestones) {
    const fenced = typeof entry !== "string";
    const content = fenced ? entry.fence : entry.trim();
    if (!content) continue;
    const separator = fenced || afterFence ? "\n" : " ";
    afterFence = fenced;
    const itemMatch = fenced
      ? null
      : /^(?:###\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/u.exec(content);
    if (!itemMatch) {
      // Continuation line augments the previous milestone's acceptance text.
      const prev = milestones.at(-1);
      if (!prev) {
        if (strict) {
          throw new SpecParseError(
            "spec",
            "unattributed prose inside Milestones section before first milestone item",
          );
        }
        continue;
      }
      const nextLen = utf8Length(prev.acceptance) + utf8Length(content) + 1;
      if (nextLen <= 2048) {
        prev.acceptance += separator + content;
      } else if (strict) {
        throw new SpecParseError(
          "spec",
          `milestone "${prev.id}" acceptance exceeds 2048 UTF-8 bytes with continuation lines`,
        );
      }
      continue;
    }
    if (milestones.length >= maxMilestones) {
      if (strict) {
        throw new SpecParseError(
          "spec",
          `milestones count exceeds maximum of ${maxMilestones}`,
        );
      }
      break;
    }
    const body = itemMatch[1].trim();
    if (!body) continue;
    const bracketed =
      /^\[([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\]\s*(.+)$/u.exec(body) ??
      /^([mMwW][0-9]+|[a-z][a-z0-9-]{0,31})\s*[:：]\s*(.+)$/u.exec(body);
    const preferredId = bracketed?.[1];
    const rest = (bracketed?.[2] ?? body).trim();
    const split =
      /^(.+?)\s*(?:—|--|->|=>|\|)\s*(.+)$/u.exec(rest) ??
      /^\*\*(.+?)\*\*\s*(?:[：:。.;；\-–—]\s*)?(.+)$/u.exec(rest) ??
      /^(.{2,160}?)[。；]\s*(.+)$/u.exec(rest) ??
      /^(.{2,160}?)\.\s+(.+)$/u.exec(rest);
    const rawTitle = (split ? split[1] : rest).trim();
    const rawAcceptance = (split ? split[2] : rest).trim();
    if (strict && utf8Length(rawTitle) > 256) {
      throw new SpecParseError(
        "spec",
        `milestone title exceeds 256 UTF-8 bytes: "${clipUtf8Bytes(rawTitle, 80)}..."`,
      );
    }
    if (strict && utf8Length(rawAcceptance) > 2048) {
      throw new SpecParseError(
        "spec",
        `milestone "${preferredId ?? `m${milestones.length + 1}`}" acceptance exceeds 2048 UTF-8 bytes`,
      );
    }
    const title = clipTitle(rawTitle, 256);
    const acceptance = clipUtf8Bytes(rawAcceptance, 2048);
    if (!title) continue;
    milestones.push({
      id: allocId(preferredId),
      title,
      acceptance: acceptance || title,
    });
  }

  const nonGoals: string[] = [];
  for (const rawLine of sections.nonGoals) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const item = /^(?:[-*+]\s+|\d+[.)]\s+)?(.+)$/u.exec(trimmed)?.[1]?.trim();
    if (!item) continue;
    if (nonGoals.length >= 32) {
      if (strict) {
        throw new SpecParseError(
          "spec",
          "Non-Goals section exceeds maximum of 32 items",
        );
      }
      break;
    }
    if (strict && utf8Length(item) > 1024) {
      throw new SpecParseError(
        "spec",
        "Non-Goal entry exceeds 1024 UTF-8 bytes",
      );
    }
    nonGoals.push(clipUtf8Bytes(item, 1024));
  }

  const acceptance = sections.acceptance.join("\n").trim();
  const design = sections.design.join("\n").trim();
  const globalSpec = globalLines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (strict && utf8Length(globalSpec) > 32768) {
    throw new SpecParseError(
      "spec",
      `global specification outside Milestones exceeds 32768 UTF-8 bytes (${utf8Length(globalSpec)} bytes)`,
    );
  }
  return { milestones, nonGoals, acceptance, design, globalSpec };
}

export interface BuildGoalContractInput {
  goal: string;
  spec: string;
  delivery: "local-merge" | "working-copy";
  installs?: boolean;
  targetBranch?: string;
  limits?: Partial<EpicLimits>;
  milestones?: GoalMilestone[];
  nonGoals?: string[];
  submittedDesign?: SubmittedDesignSnapshot;
  /** When true, parse strictly without silent truncation and strip `## Milestones`
   * from `contract.spec` so `milestones[]` is the sole authoritative wave list. */
  strict?: boolean;
  stripMilestones?: boolean;
}

/** Construct an immutable GoalContract with a deterministic SHA-256 contractDigest.
 * Small goals without explicit milestones degenerate cleanly to 1 milestone / 1 Wave.
 * When `limits.maxWaves` is omitted, defaults to `max(DEFAULT_EPIC_LIMITS.maxWaves, milestones.length)`. */
export function buildGoalContract(input: BuildGoalContractInput): GoalContract {
  const goal = text(input.goal, 8192, true);
  const rawMax =
    input.strict || input.stripMilestones ? EPIC_RAW_SPEC_BYTES : 32768;
  const rawSpec = text(input.spec, rawMax, false);
  const parsed = parseSpecMarkdown(rawSpec, {
    strict: Boolean(input.strict),
    maxMilestones: EPIC_MAX_WAVES,
  });
  const milestones: GoalMilestone[] = input.milestones?.length
    ? input.milestones
    : parsed.milestones.length
      ? parsed.milestones
      : [
          {
            id: "m1",
            title: clipTitle(goal, 256) || "Deliver goal",
            acceptance: clipUtf8Bytes(parsed.acceptance || goal, 2048),
          },
        ];
  const nonGoals = input.nonGoals ?? parsed.nonGoals;
  const explicitMaxWaves = input.limits?.maxWaves;
  const defaultMaxWaves = Math.min(
    EPIC_MAX_WAVES,
    Math.max(DEFAULT_EPIC_LIMITS.maxWaves, milestones.length),
  );
  const limits = normalizeEpicLimits({
    ...(input.limits ?? {}),
    maxWaves: explicitMaxWaves ?? defaultMaxWaves,
  });
  const spec =
    input.stripMilestones || input.strict
      ? parsed.globalSpec
      : utf8Length(rawSpec) <= 32768
        ? rawSpec
        : parsed.globalSpec;
  const payload = {
    goal,
    spec,
    milestones,
    nonGoals,
    delivery: input.delivery,
    installs: input.installs ?? false,
    allowAutoPush: false as const,
    ...(input.targetBranch === undefined
      ? {}
      : { targetBranch: input.targetBranch }),
    limits,
    ...(input.submittedDesign === undefined
      ? {}
      : { submittedDesign: input.submittedDesign }),
  };
  const contractDigest = sha256Hex(canonicalJson(payload));
  return decodeGoalContract({ ...payload, contractDigest });
}
