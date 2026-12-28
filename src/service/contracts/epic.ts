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
function sha256Hex(input: string): string {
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
  maxWaves: Object.freeze({ min: 1, max: 32 }),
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
  "done",
] as const;
export type WaveStatus = (typeof WAVE_STATUSES)[number];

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
  "completed",
  "failed",
  "canceled",
] as const;

export interface EpicLedger {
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

export const MILESTONE_PROJECTION_STATUSES = [
  "pending",
  "active",
  "done",
  "blocked",
] as const;

export interface EpicMilestoneProjection {
  id: string;
  title: string;
  acceptance: string;
  status: (typeof MILESTONE_PROJECTION_STATUSES)[number];
}

export interface EpicProjection {
  epicId: string;
  status: EpicLedger["status"];
  currentWave: number;
  totalWaves: number;
  milestones: EpicMilestoneProjection[];
  waves: WaveRecord[];
  activeBreaker: CircuitBreakerRecord | null;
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

function decodeBudgetUsd(v: unknown, positiveOnly: boolean): number {
  if (
    typeof v !== "number" ||
    !Number.isFinite(v) ||
    (positiveOnly ? v <= EPIC_LIMIT_BOUNDS.maxBudgetUsd.minExclusive : v < 0) ||
    v > EPIC_LIMIT_BOUNDS.maxBudgetUsd.max
  )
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
      : { maxBudgetUsd: decodeBudgetUsd(o.maxBudgetUsd, true) }),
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
  const milestones = list(o.milestones, 32, decodeGoalMilestone);
  if (!milestones.length) throw new ContractError("invalid");
  assertMilestoneDag(milestones);
  const nonGoals = list(o.nonGoals, 32, (item) => text(item, 1024, true));
  if (o.allowAutoPush !== false) throw new ContractError("invalid");
  return {
    goal: text(o.goal, 8192, true),
    spec: text(o.spec, 32768, true),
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
  const completedWaves = list(o.completedWaves, 32, (n) => integer(n, 0, 1024));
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

export function decodeEpicLedger(v: unknown): EpicLedger {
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
    waves: list(o.waves, 32, decodeWaveRecord),
    activeBreaker: nullable(o.activeBreaker, decodeCircuitBreakerRecord),
    ...(o.spentBudgetUsd === undefined
      ? {}
      : { spentBudgetUsd: decodeBudgetUsd(o.spentBudgetUsd, false) }),
    updatedAt: decodeTimestamp(o.updatedAt),
  };
}

export function decodeEpicProjection(v: unknown): EpicProjection {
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
  ]);
  const milestones = list(o.milestones, 32, (item) => {
    const m = closed(item, ["id", "title", "acceptance", "status"]);
    return {
      id: decodeMilestoneId(m.id),
      title: text(m.title, 256, true),
      acceptance: text(m.acceptance, 2048, true),
      status: oneOf(m.status, MILESTONE_PROJECTION_STATUSES),
    };
  });
  return {
    epicId: decodeEpicEntityId(o.epicId),
    status: oneOf(o.status, EPIC_STATUSES),
    currentWave: integer(o.currentWave, 0, 1024),
    totalWaves: integer(o.totalWaves, 0, 32),
    milestones,
    waves: list(o.waves, 32, decodeWaveRecord),
    activeBreaker: nullable(o.activeBreaker, decodeCircuitBreakerRecord),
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

/** Project a durable EpicLedger into the bounded summary carried on WorkflowRun
 * and displayed by WebUI/CLI surfaces. Pure and side-effect free. */
export function projectEpicLedger(ledger: EpicLedger): EpicProjection {
  const milestones: EpicMilestoneProjection[] = ledger.contract.milestones.map(
    (milestone) => {
      const waves = ledger.waves.filter((w) =>
        w.milestoneIds.includes(milestone.id),
      );
      let status: EpicMilestoneProjection["status"] = "pending";
      if (waves.length > 0) {
        if (waves.some((w) => w.status === "blocked")) status = "blocked";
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

/** Deterministically extract coarse milestones, non-goals, acceptance summary
 * and remaining design text from a Markdown specification. */
export function parseSpecMarkdown(spec: string): ParsedSpecMarkdown {
  const lines = spec.replace(/\r\n/gu, "\n").split("\n");
  type Section = "design" | "milestones" | "nonGoals" | "acceptance";
  let current: Section = "design";
  let milestoneDepth = 0;
  const sections: Record<Section, string[]> = {
    design: [],
    milestones: [],
    nonGoals: [],
    acceptance: [],
  };

  for (const line of lines) {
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
        continue;
      }
      if (MILESTONE_HEADING.test(label)) {
        current = "milestones";
        milestoneDepth = level;
        continue;
      }
      if (ACCEPTANCE_HEADING.test(label)) {
        current = "acceptance";
        continue;
      }
      current = "design";
    }
    sections[current].push(line);
  }

  const milestones: GoalMilestone[] = [];
  const usedIds = new Set<string>();
  const allocId = (preferred?: string): string => {
    if (
      preferred &&
      MILESTONE_ID_RE.test(preferred) &&
      !usedIds.has(preferred)
    ) {
      usedIds.add(preferred);
      return preferred;
    }
    let n = milestones.length + 1;
    while (usedIds.has(`m${n}`)) n++;
    const id = `m${n}`;
    usedIds.add(id);
    return id;
  };

  for (const rawLine of sections.milestones) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const itemMatch =
      /^(?:###\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/u.exec(trimmed);
    if (!itemMatch) {
      // Continuation line augments the previous milestone's acceptance text.
      const prev = milestones.at(-1);
      if (
        prev &&
        utf8Length(prev.acceptance) + utf8Length(trimmed) + 1 <= 2048
      ) {
        prev.acceptance = `${prev.acceptance} ${trimmed}`.trim();
      }
      continue;
    }
    if (milestones.length >= 32) break;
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
    const title = clipTitle(split ? split[1] : rest, 256);
    const acceptance = clipUtf8Bytes((split ? split[2] : rest).trim(), 2048);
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
    if (item && nonGoals.length < 32) nonGoals.push(clipUtf8Bytes(item, 1024));
  }

  const acceptance = sections.acceptance.join("\n").trim();
  const design = sections.design.join("\n").trim();
  return { milestones, nonGoals, acceptance, design };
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
}

/** Construct an immutable GoalContract with a deterministic SHA-256 contractDigest.
 * Small goals without explicit milestones degenerate cleanly to 1 milestone / 1 Wave. */
export function buildGoalContract(input: BuildGoalContractInput): GoalContract {
  const goal = text(input.goal, 8192, true);
  const spec = text(input.spec, 32768, true);
  const parsed = parseSpecMarkdown(spec);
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
  const limits = normalizeEpicLimits(input.limits);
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
