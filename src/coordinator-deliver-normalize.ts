/** Tolerant inbound normalization for coordinator `cadence_deliver` arguments.
 * Silently absorbs benign model placeholders (`""`, `null`, `false`, `[]`),
 * light double-escaped JSON strings, and stringified arrays/objects on optional
 * fields while strictly preserving semantic and security-boundary refusals. */
import {
  type DesignDraft,
  submittedChoices,
} from "./service/contracts/design.ts";
import {
  EPIC_LIMIT_BOUNDS,
  type SubmittedDesignSnapshot,
} from "./service/contracts/epic.ts";

const MAX_JSON_PARSE_CHARS = 256 * 1024;
const INTEGER_LIMIT_KEYS = [
  "maxWaves",
  "maxParallel",
  "maxTaskRetries",
  "maxWaveRetries",
  "maxScopeViolations",
  "maxVerifierRepairs",
] as const;
type IntegerLimitKey = (typeof INTEGER_LIMIT_KEYS)[number];
const INTEGER_LIMIT_KEY_SET = new Set<string>(INTEGER_LIMIT_KEYS);
const ALLOWED_LIMIT_KEYS = new Set<string>([
  ...INTEGER_LIMIT_KEYS,
  "maxBudgetUsd",
]);
const ALLOWED_CHECK_KEYS = new Set([
  "name",
  "command",
  "timeoutMs",
  "tier",
  "scope",
  "exclusive",
  "resourceLock",
  "outputAssertions",
]);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  // Slim core schema fields
  "goal",
  "spec",
  "checks",
  "delivery",
  "installs",
  "limits",
  "continueFrom",
  // Legacy compatibility fields (accepted on inbound calls, never advertised in slim schema)
  "design",
  "acceptance",
  "decisions",
  "assumptions",
  "acceptanceKind",
  "outcomes",
  "parallel",
  "areas",
  "documents",
  "investigations",
  "policy",
  "build",
  "links",
  "setup",
  "baselineChecks",
]);
const FORBIDDEN_TOP_LEVEL_ERRORS: Record<string, string> = {
  testFile:
    "omit this field; the owner binds the project command before approval",
  testFiles: "omit this field; only the owner binds the batch command",
  runnerInputs:
    "omit this field; the owner binds the project inputs before approval",
  tasks:
    "Current delivery agreements do not declare tasks; the service plans the execution route automatically",
  version: "omit version; archived agreements are readonly",
  verificationMode: "omit verificationMode",
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(v))
  );
}

function isEmptyPlaceholder(v: unknown): boolean {
  return v === undefined || v === null || v === "" || v === false;
}

function fail(field: string, reason: string): never {
  throw new Error(`${field}: ${reason}`);
}

/** Parse a JSON-encoded or lightly double-escaped JSON object/array string.
 * Returns `undefined` when the string is not a JSON container. */
function parseJsonContainer(value: string): unknown {
  if (value.length > MAX_JSON_PARSE_CHARS) return undefined;
  let current: unknown = value.trim();
  for (let depth = 0; depth < 3 && typeof current === "string"; depth++) {
    const s = current.trim();
    if (!s) return undefined;
    if (s.startsWith("{") || s.startsWith("[") || s.startsWith('"')) {
      try {
        current = JSON.parse(s);
        continue;
      } catch {
        if (
          depth === 0 &&
          (s.startsWith('{\\"') ||
            s.startsWith('[\\"') ||
            s.startsWith('[{\\"'))
        ) {
          try {
            current = JSON.parse(
              s.replace(/\\\\/gu, "\\").replace(/\\"/gu, '"'),
            );
            continue;
          } catch {
            return undefined;
          }
        }
        return undefined;
      }
    }
    break;
  }
  return typeof current === "string" ? undefined : current;
}

/** Unwrap a single layer of JSON string quoting (e.g. `'"local-merge"'`). */
function unwrapQuotedString(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.length <= MAX_JSON_PARSE_CHARS &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* Preserve raw text when it merely starts and ends with quotes. */
    }
  }
  return value;
}

function parseArrayOrFail(v: unknown, path: string): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    const parsed = parseJsonContainer(v);
    if (Array.isArray(parsed)) return parsed;
  }
  fail(path, "must be a list or null");
}

function normalizeStringList(
  v: unknown,
  path: string,
  dropEmpty = true,
): string[] | undefined {
  if (isEmptyPlaceholder(v)) return undefined;
  const rows = parseArrayOrFail(v, path);
  if (rows.some((s) => typeof s !== "string"))
    fail(path, "must be a list of strings");
  const list = rows.map((s) => unwrapQuotedString(s as string));
  if (dropEmpty && !list.length) return undefined;
  return list;
}

function choice(
  v: unknown,
  path: string,
  allowed: readonly string[],
): string | undefined {
  if (isEmptyPlaceholder(v)) return undefined;
  if (typeof v !== "string") fail(path, `use ${allowed.join(" or ")}`);
  const unwrapped = unwrapQuotedString(v);
  if (unwrapped === "") return undefined;
  if (!allowed.includes(unwrapped)) fail(path, `use ${allowed.join(" or ")}`);
  return unwrapped;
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

function normalizeOutputAssertions(
  v: unknown,
  path: string,
): { mustMatch?: string[]; mustNotMatch?: string[] } | undefined {
  if (isEmptyPlaceholder(v) || (Array.isArray(v) && !v.length))
    return undefined;
  let obj: unknown = v;
  if (typeof obj === "string") {
    obj = parseJsonContainer(obj);
    if (Array.isArray(obj) && !obj.length) return undefined;
  }
  if (!isPlainObject(obj)) fail(path, "must be an object");
  for (const key of Object.keys(obj)) {
    if (key !== "mustMatch" && key !== "mustNotMatch")
      fail(`${path}.${key.slice(0, 64)}`, "unknown field; omit it");
  }
  const mustMatch = normalizeStringList(obj.mustMatch, `${path}.mustMatch`);
  const mustNotMatch = normalizeStringList(
    obj.mustNotMatch,
    `${path}.mustNotMatch`,
  );
  if (!mustMatch?.length && !mustNotMatch?.length) return undefined;
  return {
    ...(mustMatch?.length ? { mustMatch } : {}),
    ...(mustNotMatch?.length ? { mustNotMatch } : {}),
  };
}

function normalizeCheckRow(
  raw: unknown,
  path: string,
  allowExtended: boolean,
): string | Record<string, unknown> {
  if (typeof raw === "string") {
    const unwrapped = unwrapQuotedString(raw);
    const trimmed = unwrapped.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith('{\\"')) {
      const parsed = parseJsonContainer(trimmed);
      if (isPlainObject(parsed) && typeof parsed.command === "string") {
        return normalizeCheckRow(parsed, path, allowExtended);
      }
    }
    if (!trimmed) fail(path, "must not be empty");
    return unwrapped;
  }
  if (!isPlainObject(raw))
    fail(
      path,
      allowExtended
        ? "must be a command string or check object"
        : "must be an object",
    );
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CHECK_KEYS.has(key))
      fail(`${path}.${key.slice(0, 64)}`, "unknown field; omit it");
  }
  if (typeof raw.command !== "string") fail(`${path}.command`, "must be text");
  const out: Record<string, unknown> = {
    command: unwrapQuotedString(raw.command),
  };
  if (!isEmptyPlaceholder(raw.name)) {
    if (typeof raw.name !== "string") fail(`${path}.name`, "must be text");
    const name = unwrapQuotedString(raw.name);
    if (name !== "") out.name = name;
  }
  if (!isEmptyPlaceholder(raw.timeoutMs) && raw.timeoutMs !== 0) {
    if (
      typeof raw.timeoutMs !== "number" ||
      !Number.isSafeInteger(raw.timeoutMs)
    )
      fail(
        `${path}.timeoutMs`,
        "use whole milliseconds, or omit or use null for no timeout",
      );
    out.timeoutMs = raw.timeoutMs;
  }
  if (allowExtended) {
    const tier = choice(raw.tier, `${path}.tier`, [
      "fast",
      "integration",
      "heavy",
    ]);
    if (tier !== undefined) out.tier = tier;
    const scope = choice(raw.scope, `${path}.scope`, [
      "worktree",
      "integration-only",
    ]);
    if (scope !== undefined) out.scope = scope;
    if (!isEmptyPlaceholder(raw.exclusive)) {
      if (typeof raw.exclusive !== "boolean")
        fail(`${path}.exclusive`, "must be true or false");
      out.exclusive = raw.exclusive;
    }
    if (!isEmptyPlaceholder(raw.resourceLock)) {
      if (typeof raw.resourceLock !== "string")
        fail(`${path}.resourceLock`, "must be text");
      const lock = unwrapQuotedString(raw.resourceLock);
      if (lock !== "") out.resourceLock = lock;
    }
    const assertions = normalizeOutputAssertions(
      raw.outputAssertions,
      `${path}.outputAssertions`,
    );
    if (assertions !== undefined) out.outputAssertions = assertions;
  }
  return out;
}

function normalizeChecksList(
  v: unknown,
  path: string,
  allowStrings: boolean,
): (string | Record<string, unknown>)[] | undefined {
  if (isEmptyPlaceholder(v)) return undefined;
  const rows = parseArrayOrFail(v, path);
  if (!rows.length) return undefined;
  const normalized = rows.map((row, i) => {
    if (!allowStrings && typeof row === "string")
      fail(`${path}[${i}]`, "must be an object");
    return normalizeCheckRow(row, `${path}[${i}]`, true);
  });
  const used = new Set<string>();
  for (const entry of normalized) {
    if (
      typeof entry === "object" &&
      typeof entry.name === "string" &&
      entry.name.trim()
    ) {
      used.add(entry.name.trim());
    }
  }
  // Reserve names that string checks will derive in workflowPlanInput so
  // check objects with omitted names never collide with them.
  for (const [i, entry] of normalized.entries()) {
    if (typeof entry === "string") deriveCheckName(entry, i, used);
  }
  for (const [i, entry] of normalized.entries()) {
    if (typeof entry === "object" && entry.name === undefined) {
      entry.name = deriveCheckName(entry.command as string, i, used);
    }
  }
  return normalized;
}

function normalizeLimits(v: unknown): Record<string, number> | undefined {
  if (isEmptyPlaceholder(v) || (Array.isArray(v) && !v.length))
    return undefined;
  let obj: unknown = v;
  if (typeof obj === "string") {
    obj = parseJsonContainer(obj);
    if (Array.isArray(obj) && !obj.length) return undefined;
  }
  if (!isPlainObject(obj)) fail("limits", "must be an object");
  const out: Record<string, number> = {};
  for (const [key, rawVal] of Object.entries(obj)) {
    if (!ALLOWED_LIMIT_KEYS.has(key))
      fail(`limits.${key.slice(0, 64)}`, "unknown field; omit it");
    if (isEmptyPlaceholder(rawVal)) continue;
    if (INTEGER_LIMIT_KEY_SET.has(key)) {
      const { min, max } = EPIC_LIMIT_BOUNDS[key as IntegerLimitKey];
      // Strictly positive optional bounds (`min >= 1`) treat `0` as an unset
      // zero-value sentinel emitted by full-field models; 0-valid caps keep 0.
      if (min > 0 && rawVal === 0) continue;
      if (
        typeof rawVal !== "number" ||
        !Number.isSafeInteger(rawVal) ||
        rawVal < min ||
        rawVal > max
      )
        fail(`limits.${key}`, `must be an integer between ${min} and ${max}`);
      out[key] = rawVal;
    } else {
      // Optional positive budget cap: `0` means no budget cap (unset sentinel).
      if (rawVal === 0) continue;
      const { minExclusive, max } = EPIC_LIMIT_BOUNDS.maxBudgetUsd;
      if (
        typeof rawVal !== "number" ||
        !Number.isFinite(rawVal) ||
        rawVal <= minExclusive ||
        rawVal > max
      )
        fail(
          `limits.${key}`,
          `must be a positive number up to ${max} USD, or omit (or use 0/null) for no budget cap`,
        );
      out[key] = rawVal;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function clipUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  return Buffer.from(value, "utf8")
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD+$/u, "");
}

export interface NormalizeDeliverOptions {
  /** When called at the Pi tool boundary before schema validation, synthesize
   * `spec` for legacy `{ goal, design, acceptance }` callers so they pass the
   * slim schema's `required: ["goal", "spec"]` cleanly. */
  synthesizeSpecFromLegacy?: boolean;
}

/** Normalize raw model arguments for `cadence_deliver`. */
export function normalizeDeliverArguments(
  input: unknown,
  options: NormalizeDeliverOptions = {},
): Record<string, unknown> {
  let raw: unknown = input;
  if (typeof raw === "string") {
    const parsed = parseJsonContainer(raw);
    if (parsed !== undefined) raw = parsed;
  }
  if (!isPlainObject(raw)) fail("plan", "must be an object");

  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(FORBIDDEN_TOP_LEVEL_ERRORS, key))
      fail(key, FORBIDDEN_TOP_LEVEL_ERRORS[key]);
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key))
      fail(key.slice(0, 80), "unknown field; omit it");
  }

  const out: Record<string, unknown> = {};

  // continueFrom
  if (Object.hasOwn(raw, "continueFrom")) {
    const v = raw.continueFrom;
    if (!isEmptyPlaceholder(v)) {
      if (typeof v !== "string")
        fail("continueFrom", "must be a retained run UUID or null");
      const unwrapped = unwrapQuotedString(v).trim();
      if (unwrapped) out.continueFrom = unwrapped;
    }
  }

  // goal
  if (Object.hasOwn(raw, "goal")) {
    const v = raw.goal;
    if (v === undefined || v === null || (v === false && out.continueFrom)) {
      // omitted
    } else if (typeof v === "string") {
      const unwrapped = unwrapQuotedString(v);
      if (unwrapped !== "" || !out.continueFrom) out.goal = unwrapped;
    } else {
      fail("goal", "must be text");
    }
  }

  // spec
  if (Object.hasOwn(raw, "spec")) {
    const v = raw.spec;
    if (v === undefined || v === null || v === false) {
      // omitted placeholder
    } else if (typeof v === "string") {
      const unwrapped = unwrapQuotedString(v);
      if (
        unwrapped !== "" ||
        (!out.continueFrom && typeof raw.design !== "string")
      )
        out.spec = unwrapped;
    } else {
      fail("spec", "must be text");
    }
  }

  // delivery
  const delivery = choice(raw.delivery, "delivery", [
    "local-merge",
    "working-copy",
  ]);
  if (delivery !== undefined) out.delivery = delivery;

  // flat installs boolean (never coerce string/number — security boundary)
  if (Object.hasOwn(raw, "installs")) {
    const v = raw.installs;
    if (v !== undefined && v !== null && v !== "") {
      if (typeof v !== "boolean") fail("installs", "must be true or false");
      out.installs = v;
    }
  }

  // policy (legacy compatibility — never coerce policy.installs)
  if (Object.hasOwn(raw, "policy") && !isEmptyPlaceholder(raw.policy)) {
    let policyObj: unknown = raw.policy;
    if (typeof policyObj === "string") {
      policyObj = parseJsonContainer(policyObj);
    }
    if (!isPlainObject(policyObj)) fail("policy", "must be an object");
    for (const key of Object.keys(policyObj)) {
      if (key !== "installs")
        fail(`policy.${key.slice(0, 64)}`, "unknown field");
    }
    if (
      policyObj.installs !== undefined &&
      policyObj.installs !== null &&
      policyObj.installs !== ""
    ) {
      if (typeof policyObj.installs !== "boolean")
        fail("policy.installs", "must be true or false");
      out.policy = { installs: policyObj.installs };
    }
  }

  // limits
  if (Object.hasOwn(raw, "limits")) {
    const limits = normalizeLimits(raw.limits);
    if (limits !== undefined) out.limits = limits;
  }

  // checks
  if (Object.hasOwn(raw, "checks")) {
    const checks = normalizeChecksList(raw.checks, "checks", true);
    if (checks !== undefined) out.checks = checks;
  }

  // Legacy text fields
  for (const key of [
    "design",
    "acceptance",
    "decisions",
    "assumptions",
  ] as const) {
    if (!Object.hasOwn(raw, key)) continue;
    const v = raw[key];
    if (v === undefined || v === null) continue;
    if (v === false && (key === "decisions" || key === "assumptions")) continue;
    if (typeof v !== "string") fail(key, "must be text");
    out[key] = unwrapQuotedString(v);
  }

  // Legacy acceptanceKind
  if (Object.hasOwn(raw, "acceptanceKind")) {
    const kind = choice(raw.acceptanceKind, "acceptanceKind", [
      "behavior",
      "preserve",
      "command",
    ]);
    if (kind !== undefined) out.acceptanceKind = kind;
  }

  // Legacy parallel
  if (Object.hasOwn(raw, "parallel")) {
    const v = raw.parallel;
    if (v !== undefined && v !== null && v !== "") {
      if (typeof v !== "boolean") fail("parallel", "must be true or false");
      out.parallel = v;
    }
  }

  // Legacy string arrays
  for (const key of ["areas", "documents", "investigations"] as const) {
    if (!Object.hasOwn(raw, key)) continue;
    if (
      key === "investigations" &&
      Array.isArray(raw[key]) &&
      !(raw[key] as unknown[]).length
    ) {
      // Preserve explicit empty [] on investigations (disables inheritance).
      out.investigations = [];
      continue;
    }
    const list = normalizeStringList(raw[key], key);
    if (list !== undefined) out[key] = list;
  }

  // Legacy baselineChecks
  if (Object.hasOwn(raw, "baselineChecks")) {
    const baseline = normalizeChecksList(
      raw.baselineChecks,
      "baselineChecks",
      false,
    );
    if (baseline !== undefined) out.baselineChecks = baseline;
  }

  // Legacy setup
  if (Object.hasOwn(raw, "setup") && !isEmptyPlaceholder(raw.setup)) {
    const rows = parseArrayOrFail(raw.setup, "setup");
    if (rows.length) {
      out.setup = rows.map((row, i) => {
        const path = `setup[${i}]`;
        if (!isPlainObject(row)) fail(path, "must be an object");
        if (typeof row.command !== "string")
          fail(`${path}.command`, "must be text");
        const placement = choice(row.placement, `${path}.placement`, [
          "target",
          "candidate",
          "worktree",
        ]);
        if (placement === undefined)
          fail(`${path}.placement`, "use target, candidate or worktree");
        const step: Record<string, unknown> = {
          name: typeof row.name === "string" ? row.name : "",
          command: row.command,
          placement,
        };
        if (!isEmptyPlaceholder(row.timeoutMs) && row.timeoutMs !== 0) {
          if (
            typeof row.timeoutMs !== "number" ||
            !Number.isSafeInteger(row.timeoutMs)
          )
            fail(
              `${path}.timeoutMs`,
              "use whole milliseconds, or omit or use null for no timeout",
            );
          step.timeoutMs = row.timeoutMs;
        }
        return step;
      });
    }
  }

  // Legacy build (preserve explicit [] because [] explicitly overrides project builds)
  if (Object.hasOwn(raw, "build") && !isEmptyPlaceholder(raw.build)) {
    const rows = parseArrayOrFail(raw.build, "build");
    out.build = rows.map((row, i) => {
      const path = `build[${i}]`;
      if (!isPlainObject(row)) fail(path, "must be an object");
      if (typeof row.command !== "string")
        fail(`${path}.command`, "must be text");
      const entry: Record<string, unknown> = {
        name: typeof row.name === "string" ? row.name : "",
        command: row.command,
      };
      if (!isEmptyPlaceholder(row.timeoutMs) && row.timeoutMs !== 0) {
        if (
          typeof row.timeoutMs !== "number" ||
          !Number.isSafeInteger(row.timeoutMs)
        )
          fail(
            `${path}.timeoutMs`,
            "use whole milliseconds, or omit or use null for no timeout",
          );
        entry.timeoutMs = row.timeoutMs;
      }
      if (row.outputs != null && row.outputs !== "" && row.outputs !== false) {
        const outputs = normalizeStringList(
          row.outputs,
          `${path}.outputs`,
          false,
        );
        if (outputs !== undefined) entry.outputs = outputs;
      }
      if (
        row.refreshes != null &&
        row.refreshes !== "" &&
        row.refreshes !== false
      ) {
        const refreshes = normalizeStringList(
          row.refreshes,
          `${path}.refreshes`,
          false,
        );
        if (refreshes !== undefined) entry.refreshes = refreshes;
      }
      return entry;
    });
  }

  // Legacy links (preserve explicit [] because [] disables auto-discovery)
  if (Object.hasOwn(raw, "links") && !isEmptyPlaceholder(raw.links)) {
    const rows = parseArrayOrFail(raw.links, "links");
    out.links = rows.map((row, i) => {
      const path = `links[${i}]`;
      if (!isPlainObject(row)) fail(path, "must be an object");
      if (typeof row.path !== "string") fail(`${path}.path`, "must be text");
      const entry: Record<string, unknown> = { path: row.path };
      if (row.source != null) {
        if (typeof row.source !== "string" || row.source === "")
          fail(
            `${path}.source`,
            "use a path, or omit or use null for the default",
          );
        entry.source = row.source;
      }
      const placement = choice(row.placement, `${path}.placement`, [
        "candidate",
        "worktree",
      ]);
      if (placement !== undefined) entry.placement = placement;
      return entry;
    });
  }

  // Legacy outcomes
  if (Object.hasOwn(raw, "outcomes") && !isEmptyPlaceholder(raw.outcomes)) {
    const rows = parseArrayOrFail(raw.outcomes, "outcomes");
    if (rows.length) {
      out.outcomes = rows.map((row, i) => {
        const path = `outcomes[${i}]`;
        if (!isPlainObject(row)) fail(path, "must be an object");
        const entry: Record<string, unknown> = {
          result: row.result,
          conditions:
            row.conditions == null ||
            row.conditions === false ||
            row.conditions === ""
              ? []
              : (normalizeStringList(
                  row.conditions,
                  `${path}.conditions`,
                  false,
                ) ?? []),
        };
        const kind = choice(row.kind, `${path}.kind`, [
          "behavior",
          "preserve",
          "command",
        ]);
        if (kind !== undefined) entry.kind = kind;
        if (!isEmptyPlaceholder(row.forQuestions)) {
          const fq = normalizeStringList(
            row.forQuestions,
            `${path}.forQuestions`,
            false,
          );
          if (fq !== undefined) entry.forQuestions = fq;
        }
        return entry;
      });
    }
  }

  // Synthesize spec for legacy { goal, design, acceptance } callers only at
  // the Pi tool boundary before slim schema validation.
  if (
    options.synthesizeSpecFromLegacy &&
    out.spec === undefined &&
    out.continueFrom === undefined &&
    typeof out.design === "string" &&
    out.design.trim()
  ) {
    const parts = [`## Design\n${out.design.trim()}`];
    if (typeof out.acceptance === "string" && out.acceptance.trim())
      parts.push(`## Acceptance\n${out.acceptance.trim()}`);
    if (typeof out.decisions === "string" && out.decisions.trim())
      parts.push(`## Non-Goals\n${out.decisions.trim()}`);
    out.spec = clipUtf8(parts.join("\n\n"), 32768);
  }

  // Compact continuations (`{ continueFrom, checks? }`) enter
  // `decodeContinuationInput`, which requires structured check objects and
  // rejects extra fields like default `installs: false` placeholders.
  const isCompactContinuation =
    typeof out.continueFrom === "string" &&
    out.goal === undefined &&
    out.spec === undefined &&
    out.design === undefined;
  if (isCompactContinuation) {
    if (out.installs === false) delete out.installs;
    if (
      Array.isArray(out.checks) &&
      out.checks.some((entry) => typeof entry === "string")
    ) {
      const used = new Set<string>();
      for (const entry of out.checks) {
        if (
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).name === "string" &&
          ((entry as Record<string, unknown>).name as string).trim()
        ) {
          used.add(((entry as Record<string, unknown>).name as string).trim());
        }
      }
      out.checks = out.checks.map((entry, i) => {
        if (typeof entry !== "string") return entry;
        const command = entry.trim();
        return {
          name: deriveCheckName(command, i, used),
          command,
          tier: "fast",
        };
      });
    }
  }

  return out;
}

/** Build the immutable submitted-design snapshot for GoalContract auto-binding. */
export function toSubmittedDesignSnapshot(
  design: DesignDraft,
): SubmittedDesignSnapshot {
  const choices: Record<string, string> = {};
  for (const [questionId, choiceText] of submittedChoices(design)) {
    choices[questionId] = choiceText;
  }
  return {
    id: design.id,
    revision: design.revision,
    choices,
  };
}

/** Auto-bind an active branch's submitted `cadence_design` choices so delivery
 * never fails solely because the model omitted or miswrote `outcomes[].forQuestions`. */
export function bindSubmittedDesignForDelivery(
  normalized: Record<string, unknown>,
  design: DesignDraft,
): {
  args: Record<string, unknown>;
  submittedDesign: SubmittedDesignSnapshot;
  answers: Map<string, string>;
} {
  const answers = submittedChoices(design);
  const submittedDesign = toSubmittedDesignSnapshot(design);
  // Compact continuations cannot replace a submitted design; let workflowProposalInput refuse.
  if (
    typeof normalized.continueFrom === "string" &&
    normalized.goal === undefined &&
    normalized.spec === undefined &&
    normalized.design === undefined
  ) {
    return { args: normalized, submittedDesign, answers };
  }
  const validIds = [...answers.keys()];
  const validSet = new Set(validIds);
  const args: Record<string, unknown> = { ...normalized };
  if (Array.isArray(args.outcomes) && args.outcomes.length > 0) {
    const covered = new Set<string>();
    const sanitized = args.outcomes.map((row) => {
      if (!isPlainObject(row)) return row;
      const seenRow = new Set<string>();
      const validForRow = Array.isArray(row.forQuestions)
        ? row.forQuestions.filter((id): id is string => {
            if (typeof id !== "string" || !validSet.has(id) || seenRow.has(id))
              return false;
            seenRow.add(id);
            covered.add(id);
            return true;
          })
        : [];
      const next = { ...row };
      if (validForRow.length) next.forQuestions = validForRow;
      else delete next.forQuestions;
      return next;
    });
    const missing = validIds.filter((id) => !covered.has(id));
    if (missing.length && args.spec === undefined) {
      const first = sanitized[0];
      if (isPlainObject(first)) {
        const existing = Array.isArray(first.forQuestions)
          ? (first.forQuestions as string[])
          : [];
        const room = Math.max(0, 12 - existing.length);
        const added = missing.slice(0, room);
        if (added.length) first.forQuestions = [...existing, ...added];
        let rest = missing.slice(room);
        while (rest.length) {
          const chunk = rest.slice(0, 12);
          rest = rest.slice(12);
          sanitized.push({
            result: "Apply submitted design choices",
            conditions: [],
            forQuestions: chunk,
          });
        }
      }
    }
    args.outcomes = sanitized;
  } else if (args.spec === undefined && validIds.length > 0) {
    const label =
      typeof args.goal === "string" && args.goal.trim()
        ? args.goal
            .trim()
            .replace(/[\r\n\t\u2028\u2029]+/gu, " ")
            .slice(0, 200)
        : "Apply submitted design choices";
    const outcomes: Record<string, unknown>[] = [];
    for (let i = 0; i < validIds.length; i += 12) {
      outcomes.push({
        result: label,
        conditions: [],
        forQuestions: validIds.slice(i, i + 12),
      });
    }
    args.outcomes = outcomes;
  }
  return { args, submittedDesign, answers };
}
