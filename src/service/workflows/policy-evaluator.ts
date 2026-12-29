/** Pure, side-effect-free PolicyEvaluator and 4-red-line Circuit Breaker for
 * rolling-wave Epics. Never performs filesystem, Git, or network I/O. */
import {
  CIRCUIT_BREAKER_REASONS,
  type CircuitBreakerDecision,
  type CircuitBreakerReason,
  type CircuitBreakerRecord,
  decodeCircuitBreakerRecord,
  type EpicLedger,
  type GoalContract,
  isEpicLedgerV2,
  type WaveDetailV2,
  type WaveRecord,
  type WaveSummaryV2,
} from "../contracts/epic.ts";
import {
  type WorkflowPlan,
  type WorkflowTask,
  workflowBoundary,
  workflowCovers,
  workflowPath,
} from "../contracts/workflow.ts";
import type { RoutePlan } from "../workflow-controller.ts";

export type PolicyRule =
  | "target-branch"
  | "write-path"
  | "forbidden-command"
  | "parallel-scope-overlap"
  | "hotspot-violation"
  | "missing-acceptance"
  | "unauthorized-install"
  | "max-parallel"
  | "retry-limit"
  | "scope-violations"
  | "wave-cap"
  | "budget-cap"
  | "out-of-contract"
  | "spec-dispute";

export interface PolicyViolation {
  rule: PolicyRule;
  reason: CircuitBreakerReason;
  detail: string;
  taskId?: string;
  evidence?: string[];
}

export type PolicyEvaluationResult =
  | { approved: true; violations: [] }
  | {
      approved: false;
      violations: PolicyViolation[];
      breaker: CircuitBreakerRecord;
    };

export interface WavePlanEvaluationInput {
  contract: GoalContract;
  plan: Pick<
    WorkflowPlan,
    "checks" | "setup" | "baselineChecks" | "build" | "policy" | "delivery"
  >;
  route: RoutePlan;
  waveIndex: number;
  completedWaves: readonly number[];
  targetBranch?: string;
  spentBudgetUsd?: number;
  /** Explicit requested concurrency (e.g. from caller/config); must not exceed limits.maxParallel. */
  requestedParallel?: number;
  /** Additional shell commands proposed for this wave to scan against forbidden/install rules. */
  commands?: readonly string[];
  /** True when the user explicitly approved resuming past a wave/budget cap on this wave. */
  capOverride?: boolean;
  breakerId?: string;
  now?: number;
}

export interface WaveTransitionEvaluationInput {
  ledger: EpicLedger;
  waveIndex: number;
  /** Effective contract for the active wave (required for v2 R1/R2 coexistence; falls back to ledger.limits / v1 ledger.contract). */
  contract?: GoalContract;
  /** Detailed tasks & verifier verdict for the active wave (loaded from `waves/<hash>.json` on v2). */
  waveDetail?: WaveDetailV2;
  /** True when the user explicitly approved resuming past a wave/budget cap on this wave. */
  capOverride?: boolean;
  /** When false, skip `wave-cap` and `budget-cap` checks while still enforcing
   * all integrity/safety rules (retry-limit, scope-violations, conflict,
   * out-of-contract, spec-dispute, verifierVerdict). Defaults to true. */
  enforceCaps?: boolean;
  /** Optional conflict description observed during merge/landing. */
  conflictDetail?: string;
  /** Optional out-of-contract blocker detail (e.g. destructive migration or requirement ambiguity). */
  outOfContractDetail?: string;
  evidence?: readonly string[];
  taskId?: string;
  breakerId?: string;
  now?: number;
}

export interface CreateCircuitBreakerInput {
  id: string;
  reason: CircuitBreakerReason;
  waveIndex: number;
  taskId?: string;
  summary: string;
  completedWaves: readonly number[];
  evidence?: readonly string[];
  createdAt?: number;
}

/** Deterministic shell-command guardrails: Cadence forbids implicit push,
 * package publication, repository destruction, and destructive history rewrites. */
const FORBIDDEN_COMMAND_PATTERNS: readonly {
  label: string;
  pattern: RegExp;
}[] = [
  {
    label: "git push",
    pattern:
      /(?:^|[;&|()]\s*|\s)git(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)))*\s+push(?:\s|$)/iu,
  },
  {
    label: "rm .git",
    pattern:
      /(?:^|[;&|()]\s*|\s)rm\s+(?:-[a-zA-Z]+\s+)*(?:["']?\.git(?:\/|\b)["']?|\S*\/\.git(?:\/|\b))/iu,
  },
  {
    label: "rm root/home",
    pattern:
      /(?:^|[;&|()]\s*|\s)rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*\s+)+(?:-[a-zA-Z]+\s+)*(?:\/\*?|~\/?|\$HOME\/?)(?:\s|[;&|]|$)/iu,
  },
  {
    label: "git history rewrite",
    pattern:
      /(?:^|[;&|()]\s*|\s)git(?:\s+(?:-C\s+\S+|-c\s+\S+))*\s+(?:filter-branch|filter-repo|reset\s+--hard|checkout\s+--orphan|branch\s+-D\b|update-ref\s+-d\s+refs\/heads\/|rebase\s+(?:-f|--force|--onto)\b)/iu,
  },
  {
    label: "package publish",
    pattern: /(?:^|[;&|()]\s*|\s)(?:npm|bun|pnpm|yarn)\s+publish(?:\s|$)/iu,
  },
];

const INSTALL_COMMAND_PATTERNS: readonly { label: string; pattern: RegExp }[] =
  [
    {
      label: "js package install",
      pattern:
        /(?:^|[;&|()]\s*|\s)(?:npm|pnpm|yarn|bun)\s+(?:install|add|ci|i)(?:\s|$)/iu,
    },
    {
      label: "python package install",
      pattern: /(?:^|[;&|()]\s*|\s)(?:pip3?|uv\s+pip)\s+install(?:\s|$)/iu,
    },
    {
      label: "system package install",
      pattern:
        /(?:^|[;&|()]\s*|\s)(?:apt-get|apt|brew|apk|dnf|yum)\s+install(?:\s|$)/iu,
    },
    {
      label: "cargo/go dependency add",
      pattern: /(?:^|[;&|()]\s*|\s)(?:cargo\s+add|go\s+get)(?:\s|$)/iu,
    },
  ];

const REASON_PRIORITY: readonly CircuitBreakerReason[] = [
  "out-of-contract",
  "spec-dispute",
  "conflict-or-scope",
  "budget-or-wave-cap",
  "retry-limit",
];

/** Verify that a target branch ref names a local Git branch (never a remote
 * tracking ref, URL, HEAD, or invalid ref syntax). */
export function isLocalTargetBranch(branch: string | undefined): boolean {
  if (!branch || typeof branch !== "string") return false;
  const trimmed = branch.trim();
  if (!trimmed || trimmed !== branch || trimmed.length > 256) return false;
  if (
    /^(?:refs\/remotes\/|remotes\/|origin\/|upstream\/|https?:\/\/|ssh:\/\/|git@|file:\/\/)/iu.test(
      trimmed,
    )
  )
    return false;
  if (trimmed === "HEAD" || trimmed === "FETCH_HEAD" || trimmed === "ORIG_HEAD")
    return false;
  if (trimmed.startsWith("refs/") && !trimmed.startsWith("refs/heads/"))
    return false;
  const name = trimmed.startsWith("refs/heads/")
    ? trimmed.slice("refs/heads/".length)
    : trimmed;
  if (
    !name ||
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    /[\s~^:?*[\]\\]/u.test(name) ||
    [...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return false;
  return true;
}

/** Validate a repository-relative write path stays strictly within the repo
 * root and never targets `.git`, traversal segments, or protected credentials. */
export function isSafeRepoWritePath(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  if (
    raw.startsWith("/") ||
    raw.includes("\\") ||
    /^[A-Za-z]:/u.test(raw) ||
    raw.includes("\0")
  )
    return false;
  const segments = raw.split("/");
  if (
    segments.some(
      (s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git",
    )
  )
    return false;
  try {
    const normalized = workflowPath(raw, true);
    return workflowBoundary(normalized);
  } catch {
    return false;
  }
}

export function findForbiddenCommand(command: string): string | null {
  for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
    if (rule.pattern.test(command)) return rule.label;
  }
  return null;
}

export function findUnauthorizedInstall(command: string): string | null {
  for (const rule of INSTALL_COMMAND_PATTERNS) {
    if (rule.pattern.test(command)) return rule.label;
  }
  return null;
}

function isGlobPattern(pattern: string): boolean {
  return /[*?]/u.test(pattern);
}

/** Compile a normalized repo-relative glob (`*`, `**`, `?`) into an anchored RegExp. */
function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out, "u");
}

function staticPrefix(pattern: string): string {
  const segments = pattern.split("/");
  const prefix: string[] = [];
  for (const segment of segments) {
    if (isGlobPattern(segment)) break;
    prefix.push(segment);
  }
  return prefix.join("/");
}

function literalExtension(pattern: string): string | null {
  const last = pattern.split("/").at(-1) ?? "";
  const dot = last.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = last.slice(dot + 1);
  return ext && !isGlobPattern(ext) ? ext : null;
}

/** True when `pattern` (exact file, directory prefix, or glob) matches concrete `path`. */
export function patternMatchesPath(pattern: string, path: string): boolean {
  if (!isGlobPattern(pattern)) return workflowCovers([pattern], path);
  return globToRegExp(pattern).test(path);
}

/** True when `glob` can match at least one path strictly inside concrete directory `dir`. */
function globCanMatchInsideDirectory(glob: string, dir: string): boolean {
  const extGlob = literalExtension(glob);
  const extDir = literalExtension(dir);
  // Concrete file path with a different literal extension (e.g. `src/a/foo.md`
  // vs `src/**/*.ts`) is treated as a file rather than a parent directory.
  if (extGlob && extDir && extGlob !== extDir) return false;
  const globSegs = glob.split("/");
  const dirSegs = dir.split("/");
  const memo = new Map<string, boolean>();
  const match = (gi: number, di: number): boolean => {
    if (di === dirSegs.length) return gi < globSegs.length;
    if (gi === globSegs.length) return false;
    const key = `${gi}:${di}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    if (globSegs[gi] === "**") {
      ok = match(gi + 1, di) || match(gi, di + 1);
    } else if (globToRegExp(globSegs[gi]).test(dirSegs[di])) {
      ok = match(gi + 1, di + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return match(0, 0);
}

/** Conservative overlap check supporting exact paths, directory prefixes, and
 * `*`/`**`/`?` globs so parallel stage-1 tasks cannot collide on shared files. */
export function patternsCanOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const globA = isGlobPattern(a);
  const globB = isGlobPattern(b);
  if (!globA && !globB) {
    return workflowCovers([a], b) || workflowCovers([b], a);
  }
  if (globA && !globB) {
    if (patternMatchesPath(a, b)) return true;
    const prefixA = staticPrefix(a);
    // A concrete directory `b` overlaps `a` if `a`'s static prefix lives under
    // `b`, or if `a` (e.g. `src/**/*.ts`) can match files inside `b` (`src/a`).
    if (prefixA && workflowCovers([b], prefixA)) return true;
    return globCanMatchInsideDirectory(a, b);
  }
  if (!globA && globB) {
    return patternsCanOverlap(b, a);
  }
  // Both are globs: compare static prefixes and literal extensions conservatively.
  const prefixA = staticPrefix(a);
  const prefixB = staticPrefix(b);
  if (
    prefixA &&
    prefixB &&
    !workflowCovers([prefixA], prefixB) &&
    !workflowCovers([prefixB], prefixA)
  ) {
    return false;
  }
  const extA = literalExtension(a);
  const extB = literalExtension(b);
  if (extA && extB && extA !== extB) return false;
  return true;
}

function allowViolatesDeniedHotspot(
  allowPath: string,
  denied: string,
): boolean {
  if (allowPath === denied) return true;
  if (patternMatchesPath(denied, allowPath)) return true;
  if (isGlobPattern(allowPath)) {
    const allowPrefix = staticPrefix(allowPath);
    if (!isGlobPattern(denied)) {
      // Every match of `allowPath` lives inside the denied directory.
      return Boolean(allowPrefix && workflowCovers([denied], allowPrefix));
    }
    const deniedPrefix = staticPrefix(denied);
    if (
      allowPrefix &&
      deniedPrefix &&
      workflowCovers([deniedPrefix], allowPrefix) &&
      (denied.endsWith("/**") || denied.endsWith("/*"))
    ) {
      return true;
    }
  }
  return false;
}

function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((pathA) => b.some((pathB) => patternsCanOverlap(pathA, pathB)));
}

/** Build transitive dependency lookup for tasks in a wave DAG. */
function dependencyClosure(
  tasks: readonly WorkflowTask[],
): Map<string, Set<string>> {
  const direct = new Map<string, readonly string[]>();
  for (const t of tasks) direct.set(t.id, t.after ?? []);
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, stack = new Set<string>()): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const out = new Set<string>();
    if (stack.has(id)) return out;
    stack.add(id);
    for (const dep of direct.get(id) ?? []) {
      out.add(dep);
      for (const ancestor of visit(dep, stack)) out.add(ancestor);
    }
    stack.delete(id);
    memo.set(id, out);
    return out;
  };
  for (const t of tasks) visit(t.id);
  return memo;
}

function completedWaveIndices(
  waves: readonly (WaveRecord | WaveSummaryV2)[],
): number[] {
  return waves
    .filter((w) => w.status === "merged" || w.status === "done")
    .map((w) => w.index)
    .sort((a, b) => a - b);
}

/** Pure constructor for a strictly decoded CircuitBreakerRecord. */
export function createCircuitBreaker(
  input: CreateCircuitBreakerInput,
): CircuitBreakerRecord {
  const completedWaves = [...new Set(input.completedWaves)].sort(
    (a, b) => a - b,
  );
  const options: CircuitBreakerDecision[] =
    completedWaves.length > 0
      ? ["resume", "retry-wave", "rollback-wave", "abort"]
      : ["resume", "retry-wave", "abort"];
  const evidence = (input.evidence ?? [])
    .map((e) => e.trim())
    .filter(Boolean)
    .slice(0, 64)
    .map((e) => e.slice(0, 2048));
  return decodeCircuitBreakerRecord({
    id: input.id,
    reason: input.reason,
    waveIndex: input.waveIndex,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    summary:
      input.summary.trim().slice(0, 4096) ||
      `Wave ${input.waveIndex} paused (${input.reason}).`,
    completedWaves,
    evidence,
    options,
    createdAt: input.createdAt ?? Date.now(),
  });
}

function selectPrimaryReason(
  violations: readonly PolicyViolation[],
): CircuitBreakerReason {
  for (const candidate of REASON_PRIORITY) {
    if (violations.some((v) => v.reason === candidate)) return candidate;
  }
  return violations[0]?.reason ?? "out-of-contract";
}

function buildBreakerFromViolations(
  violations: readonly PolicyViolation[],
  waveIndex: number,
  completedWaves: readonly number[],
  breakerId?: string,
  now?: number,
): CircuitBreakerRecord {
  const reason = selectPrimaryReason(violations);
  const primary = violations.find((v) => v.reason === reason) ?? violations[0];
  const evidence = [
    ...new Set(
      violations.flatMap((v) => [
        ...(v.evidence ?? []),
        `[${v.rule}] ${v.detail}`,
      ]),
    ),
  ];
  const completedLabel = completedWaves.length
    ? `Completed waves: ${completedWaves.join(", ")}. `
    : "No waves completed yet. ";
  const summary = `${completedLabel}Wave ${waveIndex} paused (${reason}): ${primary.detail}`;
  return createCircuitBreaker({
    id: breakerId ?? `breaker-w${waveIndex}-${reason}`,
    reason,
    waveIndex,
    taskId: primary.taskId,
    summary,
    completedWaves,
    evidence,
    createdAt: now,
  });
}

/** Extract any structured Phase B circuit-breaker escalation fields carried on
 * an error thrown by write-scope-guard, protected-tests, or independent-verifier. */
export function extractStructuredEscalation(error: unknown): {
  reason: CircuitBreakerReason;
  taskId?: string;
  evidence: string[];
  summary: string;
} | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as {
    breakerReason?: unknown;
    taskId?: unknown;
    evidence?: unknown;
    message?: unknown;
  };
  if (
    typeof candidate.breakerReason !== "string" ||
    !(CIRCUIT_BREAKER_REASONS as readonly string[]).includes(
      candidate.breakerReason,
    )
  )
    return null;
  const reason = candidate.breakerReason as CircuitBreakerReason;
  const taskId =
    typeof candidate.taskId === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/u.test(candidate.taskId)
      ? candidate.taskId
      : undefined;
  const evidence = Array.isArray(candidate.evidence)
    ? candidate.evidence.filter((e): e is string => typeof e === "string")
    : [];
  const summary =
    typeof candidate.message === "string" && candidate.message.trim()
      ? candidate.message.trim()
      : `Escalated (${reason})`;
  return { reason, ...(taskId ? { taskId } : {}), evidence, summary };
}

export class PolicyEvaluator {
  /** Validate a planned wave (and its agreement commands) against all hard
   * policy rules. Auto-approves when clean; returns a structured circuit
   * breaker when any rule fails. */
  evaluateWavePlan(input: WavePlanEvaluationInput): PolicyEvaluationResult {
    const violations: PolicyViolation[] = [];
    const { contract, plan, route, waveIndex } = input;
    const limits = contract.limits;

    // 1. Wave count & budget caps.
    if (!input.capOverride && waveIndex >= limits.maxWaves) {
      violations.push({
        rule: "wave-cap",
        reason: "budget-or-wave-cap",
        detail: `Wave index ${waveIndex} reached contract maxWaves cap (${limits.maxWaves}).`,
        evidence: [`waveIndex=${waveIndex}`, `maxWaves=${limits.maxWaves}`],
      });
    }
    if (
      !input.capOverride &&
      limits.maxBudgetUsd !== undefined &&
      input.spentBudgetUsd !== undefined &&
      input.spentBudgetUsd >= limits.maxBudgetUsd
    ) {
      violations.push({
        rule: "budget-cap",
        reason: "budget-or-wave-cap",
        detail: `Spent budget ($${input.spentBudgetUsd.toFixed(2)}) reached contract maxBudgetUsd cap ($${limits.maxBudgetUsd.toFixed(2)}).`,
        evidence: [
          `spentBudgetUsd=${input.spentBudgetUsd}`,
          `maxBudgetUsd=${limits.maxBudgetUsd}`,
        ],
      });
    }

    // 2. Target branch must be local (for local-merge) and auto-push forbidden.
    const branch = input.targetBranch ?? contract.targetBranch;
    if (contract.delivery === "local-merge" && !isLocalTargetBranch(branch)) {
      violations.push({
        rule: "target-branch",
        reason: "out-of-contract",
        detail: `Target branch ${JSON.stringify(branch ?? "")} is not a valid local Git branch.`,
        evidence: [`targetBranch=${branch ?? "(missing)"}`],
      });
    }

    // 3. Blocked route indicates requirement ambiguity / external blocker.
    if (route.action === "blocked") {
      violations.push({
        rule: "out-of-contract",
        reason: "out-of-contract",
        detail: `Wave ${waveIndex} route planner reported blocker: ${route.reason || "unspecified"}.`,
        evidence: [route.reason || "route blocked"],
      });
    }

    // 4. Requested parallelism must respect maxParallel limit.
    if (
      input.requestedParallel !== undefined &&
      input.requestedParallel > limits.maxParallel
    ) {
      violations.push({
        rule: "max-parallel",
        reason: "out-of-contract",
        detail: `Requested parallelism (${input.requestedParallel}) exceeds contract maxParallel (${limits.maxParallel}).`,
        evidence: [
          `requestedParallel=${input.requestedParallel}`,
          `maxParallel=${limits.maxParallel}`,
        ],
      });
    }

    // 5. Unauthorized install policy mismatch or forbidden/install shell commands.
    if (!contract.installs && plan.policy?.installs) {
      violations.push({
        rule: "unauthorized-install",
        reason: "out-of-contract",
        detail:
          "Wave plan enables policy.installs while the immutable Goal Contract forbids installs.",
        evidence: ["contract.installs=false", "plan.policy.installs=true"],
      });
    }

    const commandEntries: {
      source: string;
      command: string;
      taskId?: string;
    }[] = [
      ...(plan.setup ?? []).map((c, i) => ({
        source: `setup[${i}](${c.name})`,
        command: c.command,
      })),
      ...(plan.baselineChecks ?? []).map((c, i) => ({
        source: `baselineChecks[${i}](${c.name})`,
        command: c.command,
      })),
      ...(plan.checks ?? []).map((c, i) => ({
        source: `checks[${i}](${c.name})`,
        command: c.command,
      })),
      ...(plan.build ?? []).map((b, i) => ({
        source: `build[${i}](${b.name})`,
        command: b.command,
      })),
      ...(input.commands ?? []).map((command, i) => ({
        source: `commands[${i}]`,
        command,
      })),
    ];
    for (const task of route.tasks) {
      const red = task.acceptance?.redBaseline?.command;
      if (red)
        commandEntries.push({
          source: `task:${task.id}:redBaseline`,
          // Scan the executable and its arguments, not a JSON display string.
          command: Array.isArray(red)
            ? red
                .map((arg, index) =>
                  index === 0
                    ? arg
                        .replace(/^.*[\\/]/u, "")
                        .replace(/\.(?:exe|cmd|bat)$/iu, "")
                    : arg,
                )
                .join(" ")
            : red,
          taskId: task.id,
        });
      if (task.acceptance?.greenCriteria?.command)
        commandEntries.push({
          source: `task:${task.id}:greenCriteria`,
          command: task.acceptance.greenCriteria.command,
          taskId: task.id,
        });
    }

    for (const entry of commandEntries) {
      const forbidden = findForbiddenCommand(entry.command);
      if (forbidden) {
        violations.push({
          rule: "forbidden-command",
          reason: "out-of-contract",
          detail: `Forbidden command (${forbidden}) detected in ${entry.source}.`,
          taskId: entry.taskId,
          evidence: [`${entry.source}: ${entry.command.slice(0, 256)}`],
        });
      }
      if (!contract.installs) {
        const install = findUnauthorizedInstall(entry.command);
        if (install) {
          violations.push({
            rule: "unauthorized-install",
            reason: "out-of-contract",
            detail: `Unauthorized dependency installation (${install}) detected in ${entry.source} while installs=false.`,
            taskId: entry.taskId,
            evidence: [`${entry.source}: ${entry.command.slice(0, 256)}`],
          });
        }
      }
    }

    // 6. Task write paths, denyHotspots, acceptance criteria & pairwise disjointness.
    const routeHotspots = route.hotspots ?? [];
    for (const hotspot of routeHotspots) {
      if (!isSafeRepoWritePath(hotspot)) {
        violations.push({
          rule: "write-path",
          reason: "conflict-or-scope",
          detail: `Hotspot path "${hotspot}" escapes repository root or targets protected paths.`,
          evidence: [`hotspot=${hotspot}`],
        });
      }
    }

    const hasWaveChecks = (plan.checks ?? []).length > 0;
    const taskAllows = new Map<string, string[]>();

    for (const task of route.tasks) {
      const allow = task.writeScope?.allow ?? task.writes ?? [];
      taskAllows.set(task.id, allow);

      const allTaskPaths = [
        ...(task.writes ?? []),
        ...(task.writeScope?.allow ?? []),
        ...(task.writeScope?.denyHotspots ?? []),
        ...(task.denyHotspots ?? []),
      ];
      if (!allow.length) {
        violations.push({
          rule: "write-path",
          reason: "conflict-or-scope",
          detail: `Task "${task.id}" has an empty write scope.`,
          taskId: task.id,
          evidence: [`task=${task.id}`],
        });
      }
      for (const path of allTaskPaths) {
        if (!isSafeRepoWritePath(path)) {
          violations.push({
            rule: "write-path",
            reason: "conflict-or-scope",
            detail: `Task "${task.id}" write path "${path}" escapes repository root or targets .git/protected paths.`,
            taskId: task.id,
            evidence: [`task=${task.id}`, `path=${path}`],
          });
        }
      }

      // Check denyHotspots: stage 2 (serial integration) may wire route-level
      // hotspots unless explicitly listed on the task's own denyHotspots.
      const taskStage = task.stage ?? 1;
      const effectiveDeny = [
        ...(taskStage === 2 ? [] : routeHotspots),
        ...(task.denyHotspots ?? []),
        ...(task.writeScope?.denyHotspots ?? []),
      ];
      for (const allowPath of allow) {
        const hit = effectiveDeny.find(
          (denied) =>
            isSafeRepoWritePath(allowPath) &&
            isSafeRepoWritePath(denied) &&
            allowViolatesDeniedHotspot(allowPath, denied),
        );
        if (hit) {
          violations.push({
            rule: "hotspot-violation",
            reason: "conflict-or-scope",
            detail: `Task "${task.id}" writeScope.allow path "${allowPath}" directly targets denied hotspot "${hit}".`,
            taskId: task.id,
            evidence: [
              `task=${task.id}`,
              `allow=${allowPath}`,
              `hotspot=${hit}`,
            ],
          });
        }
      }

      // Every task must have explicit acceptance criteria or wave/project checks.
      const hasTaskAcceptance = Boolean(
        task.acceptance?.greenCriteria?.description?.trim(),
      );
      if (!hasTaskAcceptance && !hasWaveChecks) {
        violations.push({
          rule: "missing-acceptance",
          reason: "out-of-contract",
          detail: `Task "${task.id}" lacks both task acceptance criteria and wave/project checks.`,
          taskId: task.id,
          evidence: [`task=${task.id}`],
        });
      }
    }

    // Pairwise-disjoint check for tasks that can execute concurrently (stage 1,
    // no transitive `after` dependency between them).
    const deps = dependencyClosure(route.tasks);
    for (let i = 0; i < route.tasks.length; i++) {
      const a = route.tasks[i];
      const stageA = a.stage ?? 1;
      if (stageA !== 1) continue;
      const allowA = (taskAllows.get(a.id) ?? []).filter(isSafeRepoWritePath);
      if (!allowA.length) continue;
      for (let j = i + 1; j < route.tasks.length; j++) {
        const b = route.tasks[j];
        const stageB = b.stage ?? 1;
        if (stageB !== 1) continue;
        if (deps.get(a.id)?.has(b.id) || deps.get(b.id)?.has(a.id)) continue;
        const allowB = (taskAllows.get(b.id) ?? []).filter(isSafeRepoWritePath);
        if (!allowB.length) continue;
        if (scopesOverlap(allowA, allowB)) {
          violations.push({
            rule: "parallel-scope-overlap",
            reason: "conflict-or-scope",
            detail: `Parallel tasks "${a.id}" and "${b.id}" have overlapping writeScope.allow paths.`,
            taskId: b.id,
            evidence: [
              `${a.id}: ${allowA.join(", ")}`,
              `${b.id}: ${allowB.join(", ")}`,
            ],
          });
        }
      }
    }

    if (!violations.length) return { approved: true, violations: [] };
    return {
      approved: false,
      violations,
      breaker: buildBreakerFromViolations(
        violations,
        waveIndex,
        input.completedWaves,
        input.breakerId,
        input.now,
      ),
    };
  }

  /** Evaluate an in-flight wave execution transition against retry limits,
   * scope violation limits, wave/budget caps, conflicts, spec disputes, and
   * verifier escalations. Pure and side-effect free. */
  evaluateWaveTransition(
    input: WaveTransitionEvaluationInput,
  ): PolicyEvaluationResult {
    const violations: PolicyViolation[] = [];
    const { ledger, waveIndex } = input;
    const limits =
      input.contract?.limits ??
      (isEpicLedgerV2(ledger) ? ledger.limits : ledger.contract.limits);
    const completed = completedWaveIndices(ledger.waves);
    const wave = ledger.waves[waveIndex];
    const tasks = isEpicLedgerV2(ledger)
      ? (input.waveDetail?.tasks ?? [])
      : ((wave as WaveRecord | undefined)?.tasks ?? []);
    const verifierVerdict = isEpicLedgerV2(ledger)
      ? input.waveDetail?.verifierVerdict
      : (wave as WaveRecord | undefined)?.verifierVerdict;
    const enforceCaps = input.enforceCaps !== false;

    if (enforceCaps && !input.capOverride && waveIndex >= limits.maxWaves) {
      violations.push({
        rule: "wave-cap",
        reason: "budget-or-wave-cap",
        detail: `Wave ${waveIndex} reached contract maxWaves cap (${limits.maxWaves}).`,
        evidence: [`waveIndex=${waveIndex}`, `maxWaves=${limits.maxWaves}`],
      });
    }
    if (
      enforceCaps &&
      !input.capOverride &&
      limits.maxBudgetUsd !== undefined &&
      ledger.spentBudgetUsd !== undefined &&
      ledger.spentBudgetUsd >= limits.maxBudgetUsd
    ) {
      violations.push({
        rule: "budget-cap",
        reason: "budget-or-wave-cap",
        detail: `Spent budget ($${ledger.spentBudgetUsd.toFixed(2)}) reached contract maxBudgetUsd cap ($${limits.maxBudgetUsd.toFixed(2)}).`,
        evidence: [
          `spentBudgetUsd=${ledger.spentBudgetUsd}`,
          `maxBudgetUsd=${limits.maxBudgetUsd}`,
        ],
      });
    }

    if (wave) {
      if (wave.retries > limits.maxWaveRetries) {
        violations.push({
          rule: "retry-limit",
          reason: "retry-limit",
          detail: `Wave ${waveIndex} exceeded maxWaveRetries (${wave.retries} > ${limits.maxWaveRetries}).`,
          taskId: input.taskId,
          evidence: [
            `wave.retries=${wave.retries}`,
            `maxWaveRetries=${limits.maxWaveRetries}`,
            ...(input.evidence ?? []),
          ],
        });
      }

      let totalScopeViolations = 0;
      for (const task of tasks) {
        totalScopeViolations += task.scopeViolations;
        if (task.retries > limits.maxTaskRetries) {
          violations.push({
            rule: "retry-limit",
            reason: "retry-limit",
            detail: `Task "${task.id}" exceeded maxTaskRetries (${task.retries} > ${limits.maxTaskRetries}).`,
            taskId: task.id,
            evidence: [
              `task=${task.id}`,
              `retries=${task.retries}`,
              `maxTaskRetries=${limits.maxTaskRetries}`,
              ...task.evidence,
            ],
          });
        }
        if (task.scopeViolations > limits.maxScopeViolations) {
          violations.push({
            rule: "scope-violations",
            reason: "conflict-or-scope",
            detail: `Task "${task.id}" exceeded maxScopeViolations (${task.scopeViolations} > ${limits.maxScopeViolations}).`,
            taskId: task.id,
            evidence: [
              `task=${task.id}`,
              `scopeViolations=${task.scopeViolations}`,
              `maxScopeViolations=${limits.maxScopeViolations}`,
              ...task.evidence,
            ],
          });
        }
        if (
          task.specDispute &&
          (!task.specDispute.resolution ||
            task.specDispute.resolution.verdict === "escalate")
        ) {
          violations.push({
            rule: "spec-dispute",
            reason: "spec-dispute",
            detail: `Unresolved spec dispute (${task.specDispute.kind}) on task "${task.id}": ${task.specDispute.proposal}`,
            taskId: task.id,
            evidence: [
              `dispute=${task.specDispute.id}`,
              ...(task.specDispute.protectedPath
                ? [`path=${task.specDispute.protectedPath}`]
                : []),
            ],
          });
        }
      }
      if (
        totalScopeViolations > limits.maxScopeViolations &&
        !violations.some((v) => v.rule === "scope-violations")
      ) {
        violations.push({
          rule: "scope-violations",
          reason: "conflict-or-scope",
          detail: `Wave ${waveIndex} cumulative write-scope violations (${totalScopeViolations}) exceeded maxScopeViolations (${limits.maxScopeViolations}).`,
          evidence: [
            `totalScopeViolations=${totalScopeViolations}`,
            `maxScopeViolations=${limits.maxScopeViolations}`,
          ],
        });
      }

      if (verifierVerdict) {
        if (verifierVerdict.verdict === "escalate") {
          violations.push({
            rule: "out-of-contract",
            reason: "out-of-contract",
            detail: `Independent verifier escalated wave ${waveIndex}: ${verifierVerdict.summary}`,
            evidence: [
              verifierVerdict.summary,
              ...(verifierVerdict.contractDrift
                ? [`contractDrift=${verifierVerdict.contractDrift}`]
                : []),
            ],
          });
        } else if (
          verifierVerdict.verdict === "changes_requested" &&
          verifierVerdict.attempt > limits.maxVerifierRepairs
        ) {
          violations.push({
            rule: "retry-limit",
            reason: "retry-limit",
            detail: `Independent verifier changes_requested exceeded maxVerifierRepairs (${verifierVerdict.attempt} > ${limits.maxVerifierRepairs}): ${verifierVerdict.summary}`,
            evidence: [verifierVerdict.summary],
          });
        }
      }
    }

    if (input.conflictDetail) {
      violations.push({
        rule: "scope-violations",
        reason: "conflict-or-scope",
        detail: input.conflictDetail,
        taskId: input.taskId,
        evidence: [...(input.evidence ?? []), input.conflictDetail],
      });
    }

    if (input.outOfContractDetail) {
      violations.push({
        rule: "out-of-contract",
        reason: "out-of-contract",
        detail: input.outOfContractDetail,
        taskId: input.taskId,
        evidence: [...(input.evidence ?? []), input.outOfContractDetail],
      });
    }

    if (!violations.length) return { approved: true, violations: [] };
    return {
      approved: false,
      violations,
      breaker: buildBreakerFromViolations(
        violations,
        waveIndex,
        completed,
        input.breakerId,
        input.now,
      ),
    };
  }
}
