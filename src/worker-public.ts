/** Portable service boundary. No SDK objects, credentials, filesystem paths as IDs, or execution owner. */
export const SERVICE_PROTOCOL = 1 as const;
export const WORKER_PROTOCOL = 2 as const;
export const GRAPH_SCHEMA = "cadence-graph/2" as const;
export const HISTORY_SCHEMA = "cadence-history/2" as const;
export const EXPORT_SCHEMA = "cadence-public-export/2" as const;

export const LIMITS = Object.freeze({
  controlBytes: 1024 * 1024,
  // Admission-owned encoded-data ceilings, including unresolved original waits.
  admissionCount: 16 as const,
  admissionBytes: 32 * 1024 * 1024,
  cancelBytes: 64 * 1024,
  headerBytes: 8 * 1024,
  wsClientFrameBytes: 16 * 1024,
  startWaitMs: 10_000 as const,
  stopWaitMs: 60_000 as const,
  authValidityMarginMs: 120_000 as const,
  browserLifetimeMs: 12 * 60 * 60 * 1000,
  cookieLifetimeMs: 365 * 24 * 60 * 60 * 1000,
  terminateGraceMs: 1000 as const,
  unconfirmedStopMs: 3000 as const,
  graphBytes: 512 * 1024,
  assignments: 16 as const,
  instructionsBytes: 16 * 1024,
  expectedOutputBytes: 2048 as const,
  workerRequestBytes: 128 * 1024,
  publicRequestBytes: 96 * 1024,
  predecessorBytes: 16 * 1024,
  handoffBytes: 32 * 1024,
  frameBytes: 64 * 1024,
  // One coordinator tool call or its answer over the private bridge: a plan at
  // its 256KiB bound, or every answer of a full research run, with its envelope.
  coordinatorBytes: 384 * 1024,
  chunkBytes: 8 * 1024,
  detailBytes: 32 * 1024 * 1024,
  dataFrames: 100_000 as const,
  controlFrames: 256 as const,
  // Live unresolved protocol state only; settled history does not consume it.
  captureEntries: 4096 as const,
  workerQueueBytes: 4 * 1024 * 1024,
  workerQueueFrames: 1024 as const,
  ownerQueueBytes: 8 * 1024 * 1024,
  ownerQueueFrames: 2048 as const,
  // Transform queue headroom, not the separate per-episode disk reservation.
  ownerControlBytes: 1024 * 1024,
  ownerControlFrames: 256 as const,
  episodes: 8 as const,
  childReservations: 2 as const,
  artifactPartBytes: 256 * 1024,
  progressBatchMs: 100 as const,
  progressBatchBytes: 256 * 1024,
  segmentBytes: 8 * 1024 * 1024,
  segmentRecords: 4096 as const,
  checkoutQuotaBytes: 10 * 1024 * 1024 * 1024,
  episodeReservationBytes: 512 * 1024 * 1024,
  freeSpaceFloorBytes: 256 * 1024 * 1024,
  episodeControlBytes: 1024 * 1024,
  searchReaders: 2 as const,
  exportReaders: 2 as const,
  downloadIdleMs: 120_000 as const,
  pageEntries: 50 as const,
  maxPageEntries: 200 as const,
  pageBytes: 512 * 1024,
  maxCatalogEntries: 4096 as const,
  catalogBytes: 2 * 1024 * 1024,
  detailPageBytes: 256 * 1024,
  previewBytes: 4096 as const,
  searchBytes: 8 * 1024 * 1024,
  searchMs: 100 as const,
  queryBytes: 1024 as const,
  navigationBytes: 8192 as const,
  ringEvents: 1024 as const,
  ringBytes: 2 * 1024 * 1024,
  viewers: 16 as const,
  viewerMessages: 256 as const,
  viewerBytes: 1024 * 1024,
  heartbeatMs: 5000 as const,
  staleMs: 15_000 as const,
  reconcileMs: 30_000 as const,
});

export const ERROR_CODES = [
  "invalid",
  "oversize",
  "unauthenticated",
  "forbidden",
  "stale",
  "conflict",
  "corrupt-selected",
  "expired-grant",
  "consumed-grant",
  "unsupported-context",
  "retired-conversation",
  "quarantine",
  "capacity",
  "unavailable",
  "registry-locked",
  "auth-unavailable",
  "recording-exhausted",
  "receipt-inconclusive",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface PublicError {
  code: ErrorCode;
  effect: "none" | "accepted" | "uncertain";
  recovery: "observe" | "fresh-confirmation" | "operator";
  detail?: string;
}

export class ContractError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode = "invalid") {
    super(code);
    this.code = code;
  }
}

function hasOwnKey(v: unknown, key: string): boolean {
  return typeof v === "object" && v !== null && Object.hasOwn(v, key);
}

export function publicError(
  code: ErrorCode,
  effect: PublicError["effect"] = "none",
  detail?: string,
): PublicError {
  return {
    code,
    effect,
    recovery:
      effect !== "none" || code === "receipt-inconclusive"
        ? "observe"
        : ["stale", "expired-grant", "consumed-grant"].includes(code)
          ? "fresh-confirmation"
          : "operator",
    ...(detail ? { detail } : {}),
  };
}

export function errorStatus(code: ErrorCode): number {
  switch (code) {
    case "invalid":
      return 400;
    case "oversize":
      return 413;
    case "unauthenticated":
      return 401;
    case "forbidden":
      return 403;
    case "stale":
    case "conflict":
    case "corrupt-selected":
    case "consumed-grant":
      return 409;
    case "expired-grant":
      return 410;
    case "unsupported-context":
    case "retired-conversation":
      return 422;
    case "quarantine":
      return 423;
    case "capacity":
      return 429;
    case "recording-exhausted":
      return 507;
    default:
      return 503;
  }
}

export function invalid(): never {
  throw new ContractError();
}

export function text(v: unknown, max: number, nonempty = false): string {
  if (
    typeof v !== "string" ||
    v.includes("\0") ||
    /[\uD800-\uDFFF]/u.test(v) ||
    (nonempty && !v.trim())
  )
    invalid();
  if (utf8Bytes(v) > max) throw new ContractError("oversize");
  return v;
}

export function utf8Bytes(v: string): number {
  return new TextEncoder().encode(v).length;
}

/** One logical user input, not a control frame or an agent assignment. Count
 * Unicode scalars, including whitespace; UTF-8 storage needs at most four each. */
export const MAX_USER_INPUT_TEXT_CHARS = 1 << 20;
export const MESSAGE_BYTES = 4 * MAX_USER_INPUT_TEXT_CHARS;
export function messageCharacters(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
}
export function messageText(value: unknown, nonempty = false): string {
  const s = text(value, MESSAGE_BYTES, nonempty);
  if (
    s.length > MAX_USER_INPUT_TEXT_CHARS &&
    messageCharacters(s) > MAX_USER_INPUT_TEXT_CHARS
  )
    throw new ContractError("oversize");
  return s;
}
export interface MessageRef {
  bytes: number;
  sha256: string;
}
export function decodeMessageRef(value: unknown): MessageRef {
  const o = closed(value, ["bytes", "sha256"]);
  return {
    bytes: integer(o.bytes, 1, MESSAGE_BYTES),
    sha256: decodeHash(o.sha256),
  };
}
/** The inline threshold bounds JSON escaping in metadata and worker envelopes.
 * This is a routing decision, never a refusal. */
export function separateMessage(value: string): boolean {
  return value.length > 16384 || utf8Bytes(JSON.stringify(value)) > 16384;
}
/** UTF-16 offsets allow slicing without re-encoding every preceding part.
 * Even six-byte JSON escapes fit one page. Never split a surrogate pair. */
export const MESSAGE_PART_UNITS = 64 * 1024;
export function messagePart(
  value: string,
  offset: number,
  units = MESSAGE_PART_UNITS,
): string {
  let end = Math.min(offset + units, value.length);
  if (end < value.length && /[\uD800-\uDBFF]/.test(value.charAt(end - 1)))
    end--;
  return value.slice(offset, end);
}

export function integer(
  v: unknown,
  min = 0,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max)
    invalid();
  return v;
}

export function bool(v: unknown): boolean {
  if (typeof v !== "boolean") invalid();
  return v;
}

export function oneOf<const T extends readonly string[]>(
  v: unknown,
  values: T,
): T[number] {
  if (typeof v !== "string" || !values.includes(v)) invalid();
  return v as T[number];
}

export function literal<T extends string | number>(v: unknown, expected: T): T {
  if (v !== expected) invalid();
  return expected;
}

export function nullable<T>(v: unknown, read: (v: unknown) => T): T | null {
  return v === null ? null : read(v);
}

// Descriptor reads prevent accessors/toJSON from becoming implicit public-boundary effects.
export function closed(
  v: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    v === null ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(v))
  )
    invalid();
  const names = Reflect.ownKeys(v);
  if (
    names.length !== keys.length ||
    names.some((k) => typeof k !== "string" || !keys.includes(k))
  )
    invalid();
  const out: Record<string, unknown> = Object.create(null);
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (!d || !("value" in d) || !d.enumerable) invalid();
    out[k] = d.value;
  }
  return out;
}

export function list<T>(v: unknown, max: number, read: (v: unknown) => T): T[] {
  if (
    !Array.isArray(v) ||
    v.length > max ||
    Reflect.ownKeys(v).length !== v.length + 1
  )
    invalid();
  const out: T[] = [];
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, String(i));
    if (!d || !("value" in d)) invalid();
    out.push(read(d.value));
  }
  return out;
}

export function decodeId(v: unknown): string {
  const s = text(v, 36);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      s,
    )
  )
    invalid();
  return s;
}

/** One tool-input shape on both surfaces. Question references are resolved by
 * the owner; the agreement stores the actual choices, never these references. */
export const PLAN_OUTCOME_INPUT = {
  type: "object",
  required: ["result", "conditions"],
  properties: {
    result: { type: "string" },
    kind: {
      anyOf: [
        { type: "string", enum: ["behavior", "preserve", "command"] },
        { type: "null" },
      ],
      description:
        "Null inherits acceptanceKind. command only for docs/builds.",
    },
    conditions: { type: "array", items: { type: "string" } },
    forQuestions: {
      type: "array",
      items: { type: "string" },
      description:
        "Submitted question IDs. Otherwise omit or use []. Cover every answer; owner inserts exact selected or custom text.",
    },
  },
};

/** Scalar bounds shared by model input and the (independently closed) owner read. */
export const knowledgeFields = Object.freeze({
  checkout: (v: unknown): string[] =>
    list(v, 8, (entry) => text(entry, 1024, true)),
  path: (v: unknown): string => text(v, 1024, true),
  section: (v: unknown): string => text(v, 512, true),
  match: (v: unknown): string => text(v, 256, true),
  investigation: decodeId,
});

export function decodeHash(v: unknown): string {
  const s = text(v, 64);
  if (!/^[0-9a-f]{64}$/.test(s)) invalid();
  return s;
}

export function decodeSequence(v: unknown): string {
  const s = text(v, LIMITS.controlBytes);
  if (!/^(0|[1-9][0-9]*)$/.test(s)) invalid();
  return s;
}

export function compareSequence(a: string, b: string): number {
  decodeSequence(a);
  decodeSequence(b);
  return a.length === b.length
    ? a === b
      ? 0
      : a < b
        ? -1
        : 1
    : a.length < b.length
      ? -1
      : 1;
}

export function assignmentId(v: unknown): string {
  const s = text(v, 48);
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(s)) invalid();
  return s;
}

/** Deterministic identity of decoded credential-free DTOs; never use this on authentication data. */
export function canonicalJson(
  value: unknown,
  maximum: number = LIMITS.controlBytes,
): string {
  let remaining = maximum;
  const charge = (s: string): string => {
    remaining -= utf8Bytes(s);
    if (remaining < 0) throw new ContractError("oversize");
    return s;
  };
  function visit(v: unknown, depth: number): string {
    if (depth > 64) invalid();
    if (v === null || typeof v === "boolean") return charge(String(v));
    if (typeof v === "string") {
      text(v, maximum);
      return charge(JSON.stringify(v));
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v)) invalid();
      return charge(JSON.stringify(v));
    }
    if (Array.isArray(v)) {
      const items = list(v, maximum, (x) => x);
      charge(`[]${",".repeat(Math.max(0, items.length - 1))}`);
      return `[${items.map((x) => visit(x, depth + 1)).join(",")}]`;
    }
    if (v && typeof v === "object") {
      const keys = Reflect.ownKeys(v);
      if (keys.some((k) => typeof k !== "string")) invalid();
      const names = (keys as string[]).sort();
      const o = closed(v, names);
      charge(`{}${",".repeat(Math.max(0, names.length - 1))}`);
      return `{${names.map((k) => `${charge(`${JSON.stringify(k)}:`)}${visit(o[k], depth + 1)}`).join(",")}}`;
    }
    return invalid();
  }
  return visit(value, 0);
}

const WIRE_TOKEN =
  /(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;

/** JSON.parse alone loses duplicate keys. All HTTP/worker text adapters must use this before a DTO decoder. */
export function parseWireJson(
  source: string,
  maximum: number = LIMITS.controlBytes,
): unknown {
  text(source, maximum);
  let at = 0;
  const ws = (): void => {
    while (at < source.length) {
      const c = source.charCodeAt(at);
      if (c === 32 || c === 9 || c === 13 || c === 10) at++;
      else break;
    }
  };
  function string(): string {
    const start = at++;
    let escaped = false;
    while (at < source.length) {
      const c = source[at++];
      if (!escaped && c === '"') {
        try {
          const s: unknown = JSON.parse(source.slice(start, at));
          return text(s, maximum);
        } catch {
          return invalid();
        }
      }
      if (!escaped && c === "\\") escaped = true;
      else escaped = false;
    }
    return invalid();
  }
  function value(depth: number): unknown {
    if (depth > 64) invalid();
    ws();
    if (source[at] === '"') return string();
    if (source[at] === "{" || source[at] === "[") {
      const object = source[at++] === "{";
      const end = object ? "}" : "]";
      const out: Record<string, unknown> = Object.create(null);
      const arr: unknown[] = [];
      const keys = new Set<string>();
      ws();
      if (source[at] === end) {
        at++;
        return object ? out : arr;
      }
      for (;;) {
        ws();
        let key = "";
        if (object) {
          if (source[at] !== '"') invalid();
          key = string();
          if (keys.has(key)) invalid();
          keys.add(key);
          ws();
          if (source[at++] !== ":") invalid();
        }
        const item = value(depth + 1);
        if (object) out[key] = item;
        else arr.push(item);
        ws();
        const c = source[at++];
        if (c === end) break;
        if (c !== ",") invalid();
      }
      return object ? out : arr;
    }
    WIRE_TOKEN.lastIndex = at;
    const token = WIRE_TOKEN.exec(source)?.[0];
    if (!token) invalid();
    at += token.length;
    const result: unknown = JSON.parse(token);
    if (typeof result === "number" && !Number.isFinite(result)) invalid();
    return result;
  }
  const result = value(0);
  ws();
  if (at !== source.length) invalid();
  return result;
}

export function decodePublicError(v: unknown): PublicError {
  const o = closed(v, [
    "code",
    "effect",
    "recovery",
    ...(hasOwnKey(v, "detail") ? ["detail"] : []),
  ]);
  return {
    code: oneOf(o.code, ERROR_CODES),
    effect: oneOf(o.effect, ["none", "accepted", "uncertain"]),
    recovery: oneOf(o.recovery, ["observe", "fresh-confirmation", "operator"]),
    ...(o.detail !== undefined ? { detail: text(o.detail, 512, true) } : {}),
  };
}

export type TaskKind = "code" | "research" | "diagnosis";
const workerPurposes = ["research", "plan", "edit", "verify"] as const;
export type Purpose = (typeof workerPurposes)[number];
export type ExecutionOutcome =
  | "completed"
  | "failed"
  | "canceled"
  | "timeout"
  | "unknown"
  | "blocked";
export type Closure = "not-launched" | "direct-child-closed" | "unconfirmed";
export type Publication = "pending" | "published" | "conflict" | "uncertain";
export type Field =
  | "plan"
  | "context"
  | "message"
  | "final-text"
  | "tool-args"
  | "tool-update"
  | "tool-result"
  | "check"
  | "changes"
  | "review";

export const fields = [
  "plan",
  "context",
  "message",
  "final-text",
  "tool-args",
  "tool-update",
  "tool-result",
  "check",
  "changes",
  "review",
] as const;

export const outcomes = [
  "completed",
  "failed",
  "canceled",
  "timeout",
  "unknown",
  "blocked",
] as const;

export const closures = [
  "not-launched",
  "direct-child-closed",
  "unconfirmed",
] as const;

export interface ModelSelection {
  sourceSelectionId: string;
  provider: string;
  model: string;
  api: string;
  thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

export type ModelSelector = Omit<ModelSelection, "sourceSelectionId">;

/** An exact image route, never provider configuration or a chat selector. */
export interface ImageModelSelector {
  provider: string;
  model: string;
  api: string;
}

const IMAGE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const IMAGE_MODEL_ID =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u;

export function decodeImageModelSelector(v: unknown): ImageModelSelector {
  const o = closed(v, ["provider", "model", "api"]);
  const provider = text(o.provider, 128, true);
  const model = text(o.model, 128, true);
  const api = text(o.api, 128, true);
  if (
    !IMAGE_SLUG.test(provider) ||
    !IMAGE_MODEL_ID.test(model) ||
    !IMAGE_SLUG.test(api)
  )
    invalid();
  return { provider, model, api };
}

export const modelApis = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-interactions",
  "google-vertex",
  "mistral-conversations",
  "azure-openai-responses",
  "bedrock-converse-stream",
  "pi-messages",
] as const;

const MODEL_API_SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function decodeModelApi(v: unknown): string {
  const s = text(v, 64, true);
  if (!MODEL_API_SLUG.test(s)) invalid();
  return s;
}

// The pinned SDK's ThinkingLevel, including "max" (models whose
// thinkingLevelMap maps only max, such as some DeepSeek configurations).
export const thinkingLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function decodeModelSelector(v: unknown): ModelSelector {
  const o = closed(v, ["provider", "model", "api", "thinking"]);
  return {
    provider: text(o.provider, 128, true),
    model: text(o.model, 256, true),
    api: decodeModelApi(o.api),
    thinking: oneOf(o.thinking, thinkingLevels),
  };
}

export function decodeModelSelection(v: unknown): ModelSelection {
  const o = closed(v, [
    "sourceSelectionId",
    "provider",
    "model",
    "api",
    "thinking",
  ]);
  const { sourceSelectionId, ...selector } = o;
  return {
    sourceSelectionId: decodeId(sourceSelectionId),
    ...decodeModelSelector(selector),
  };
}

export interface RoleSelection {
  role:
    | "design-explorer"
    | "route-planner"
    | "implementation-worker"
    | "independent-verifier"
    | "diagnosis-worker";
  sha256: string;
}

export function role(v: unknown): RoleSelection {
  const o = closed(v, ["role", "sha256"]);
  return {
    role: oneOf(o.role, [
      "design-explorer",
      "route-planner",
      "implementation-worker",
      "independent-verifier",
      "diagnosis-worker",
    ]),
    sha256: decodeHash(o.sha256),
  };
}

export function roleForPurpose(purpose: Purpose): RoleSelection["role"] {
  return purpose === "edit"
    ? "implementation-worker"
    : purpose === "plan"
      ? "route-planner"
      : purpose === "verify"
        ? "independent-verifier"
        : "design-explorer";
}

export interface ContentRef {
  recordId: string;
  version: number;
  field: Field;
  bytes: number;
  sha256: string;
}

export function decodeContentRef(v: unknown): ContentRef {
  const o = closed(v, ["recordId", "version", "field", "bytes", "sha256"]);
  return {
    recordId: decodeId(o.recordId),
    version: integer(o.version, 1),
    field: oneOf(o.field, fields),
    bytes: integer(o.bytes, 0, LIMITS.detailBytes),
    sha256: decodeHash(o.sha256),
  };
}

export interface ByteRange {
  start: number;
  end: number;
}

export function range(v: unknown): ByteRange {
  const o = closed(v, ["start", "end"]);
  const start = integer(o.start);
  return { start, end: integer(o.end, start + 1, LIMITS.detailBytes) };
}

export type DependencySource =
  | {
      kind: "current";
      assignmentId: string;
    }
  | {
      kind: "historical";
      runId: string;
      childRunId: string;
      result: ContentRef;
    };

export interface Dependency {
  source: DependencySource;
  range: ByteRange | null;
  requireCompleteObservation: boolean;
}

export function dependency(v: unknown): Dependency {
  const o = closed(v, ["source", "range", "requireCompleteObservation"]);
  const kind = tag(o.source);
  let source: DependencySource;
  if (kind === "current") {
    const s = closed(o.source, ["kind", "assignmentId"]);
    source = { kind, assignmentId: assignmentId(s.assignmentId) };
  } else {
    const s = closed(o.source, ["kind", "runId", "childRunId", "result"]);
    literal(kind, "historical");
    const result = decodeContentRef(s.result);
    literal(result.field, "final-text");
    source = {
      kind: "historical",
      runId: decodeId(s.runId),
      childRunId: decodeId(s.childRunId),
      result,
    };
  }
  const selected = nullable(o.range, range);
  if (
    source.kind === "historical" &&
    selected &&
    selected.end > source.result.bytes
  )
    invalid();
  return {
    source,
    range: selected,
    requireCompleteObservation: bool(o.requireCompleteObservation),
  };
}

export function tag(v: unknown, key = "kind"): string {
  if (v === null || typeof v !== "object") invalid();
  const d = Object.getOwnPropertyDescriptor(v, key);
  if (!d || !("value" in d)) invalid();
  return text(d.value, 64, true);
}

export interface Assignment {
  id: string;
  /** A historical graph can name a review; a worker request cannot. */
  purpose: Purpose | "diagnosis" | "review";
  instructions: string;
  expectedOutput: string;
  role: RoleSelection;
  model: ModelSelection;
  dependencies: Dependency[];
}

export interface Graph {
  schema: typeof GRAPH_SCHEMA;
  taskId: string;
  taskKind: TaskKind;
  taskRevision: number;
  revision: number;
  planRevision: number;
  plan: ContentRef;
  assignments: Assignment[];
}

export function decodeGraph(v: unknown): Graph {
  canonicalJson(v, LIMITS.graphBytes);
  const o = closed(v, [
    "schema",
    "taskId",
    "taskKind",
    "taskRevision",
    "revision",
    "planRevision",
    "plan",
    "assignments",
  ]);
  const plan = decodeContentRef(o.plan);
  literal(plan.field, "plan");
  const planRevision = integer(o.planRevision, 1);
  if (plan.version !== planRevision) invalid();
  const graph: Graph = {
    schema: literal(o.schema, GRAPH_SCHEMA),
    taskId: decodeId(o.taskId),
    taskKind: oneOf(o.taskKind, ["code", "research", "diagnosis"]),
    taskRevision: integer(o.taskRevision, 1),
    revision: integer(o.revision, 1),
    planRevision,
    plan,
    assignments: list(
      o.assignments,
      LIMITS.assignments,
      (entry): Assignment => {
        const a = closed(entry, [
          "id",
          "purpose",
          "instructions",
          "expectedOutput",
          "role",
          "model",
          "dependencies",
        ]);
        return {
          id: assignmentId(a.id),
          purpose: oneOf(a.purpose, [
            ...workerPurposes,
            "diagnosis",
            "review",
          ] as const),
          instructions: text(a.instructions, LIMITS.instructionsBytes, true),
          expectedOutput: text(
            a.expectedOutput,
            LIMITS.expectedOutputBytes,
            true,
          ),
          role: role(a.role),
          model: decodeModelSelection(a.model),
          dependencies: list(a.dependencies, LIMITS.assignments, dependency),
        };
      },
    ),
  };
  if (!graph.assignments.length) invalid();
  const ids = new Map<string, Assignment>(
    graph.assignments.map((a) => [a.id, a]),
  );
  if (ids.size !== graph.assignments.length) invalid();
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(a: Assignment): void {
    if (visiting.has(a.id)) invalid();
    if (visited.has(a.id)) return;
    visiting.add(a.id);
    const seen = new Set<string>();
    for (const d of a.dependencies) {
      const key = canonicalJson(d.source);
      if (seen.has(key)) invalid();
      seen.add(key);
      if (d.source.kind === "current") {
        const prior = ids.get(d.source.assignmentId);
        if (!prior) invalid();
        visit(prior);
      }
    }
    visiting.delete(a.id);
    visited.add(a.id);
  }
  for (const a of graph.assignments) {
    if (graph.taskKind !== "code" && a.purpose === "edit")
      throw new ContractError("forbidden");
    if (
      a.role.role !==
      (a.purpose === "review"
        ? "design-explorer"
        : a.purpose === "diagnosis"
          ? "diagnosis-worker"
          : roleForPurpose(a.purpose))
    )
      throw new ContractError("forbidden");
    visit(a);
  }
  return graph;
}

export interface TaskVersion {
  id: string;
  kind: TaskKind;
  revision: number;
  identity: string;
  graphRevision: number | null;
  graphIdentity: string | null;
}

export function taskVersion(v: unknown): TaskVersion {
  const o = closed(v, [
    "id",
    "kind",
    "revision",
    "identity",
    "graphRevision",
    "graphIdentity",
  ]);
  const graphRevision = nullable(o.graphRevision, (entry) => integer(entry, 1));
  const graphIdentity = nullable(o.graphIdentity, decodeHash);
  if ((graphRevision === null) !== (graphIdentity === null)) invalid();
  return {
    id: decodeId(o.id),
    kind: oneOf(o.kind, ["code", "research", "diagnosis"]),
    revision: integer(o.revision, 1),
    identity: decodeHash(o.identity),
    graphRevision,
    graphIdentity,
  };
}

export interface ContextVersion {
  epoch: string;
  accessGeneration: number;
  configRev: number;
  controlRev: number;
  workspaceId: string;
  cwdId: string;
  model: ModelSelection;
  checkEnvGeneration: number;
  checkoutGeneration: number;
  observation: {
    identity: string;
    complete: boolean;
  };
  task: TaskVersion | null;
}

export function decodeContext(v: unknown): ContextVersion {
  const o = closed(v, [
    "epoch",
    "accessGeneration",
    "configRev",
    "controlRev",
    "workspaceId",
    "cwdId",
    "model",
    "checkEnvGeneration",
    "checkoutGeneration",
    "observation",
    "task",
  ]);
  const obs = closed(o.observation, ["identity", "complete"]);
  return {
    epoch: decodeId(o.epoch),
    accessGeneration: integer(o.accessGeneration, 1),
    configRev: integer(o.configRev, 1),
    controlRev: integer(o.controlRev, 1),
    workspaceId: decodeId(o.workspaceId),
    cwdId: decodeId(o.cwdId),
    model: decodeModelSelection(o.model),
    checkEnvGeneration: integer(o.checkEnvGeneration, 1),
    checkoutGeneration: integer(o.checkoutGeneration),
    observation: {
      identity: decodeHash(obs.identity),
      complete: bool(obs.complete),
    },
    task: nullable(o.task, taskVersion),
  };
}

export interface CheckSelection {
  kind: "configured" | "manual";
  name: string;
  command: string;
  timeoutMs: number;
}

export function checkSelection(v: unknown): CheckSelection {
  const o = closed(v, ["kind", "name", "command", "timeoutMs"]);
  const result: CheckSelection = {
    kind: oneOf(o.kind, ["configured", "manual"]),
    name: text(o.name, 128, true),
    command: text(o.command, 4096, true),
    timeoutMs: integer(o.timeoutMs, 100, 1_200_000),
  };
  // Same visible-command policy as task-types; that legacy decoder uses Node Buffer and permits extra keys.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: executable confirmations must be visibly representable
  const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
  if (
    controls.test(result.name) ||
    controls.test(result.command) ||
    /[\n\t]/.test(result.name) ||
    result.name === "Manual command"
  )
    invalid();
  if (
    result.kind === "manual" &&
    (result.name !== "Manual" || result.timeoutMs !== 120_000)
  )
    invalid();
  return result;
}

export type Action =
  | {
      kind: "create";
      taskKind: TaskKind;
      goal: string;
    }
  | {
      kind: "save-plan";
      taskId: string;
      plan: string;
      graph: Graph;
    }
  | {
      kind: "generate-plan";
      taskId: string;
    }
  | {
      kind: "start";
      taskId: string;
    }
  | {
      kind: "check";
      taskId: string;
      check: CheckSelection;
    }
  | {
      kind: "review";
      taskId: string;
      runId: string;
      changesIdentity: string;
      checksRevision: number;
      acceptIssues: boolean;
    };

export function decodeAction(v: unknown): Action {
  canonicalJson(v);
  const kind = tag(v);
  switch (kind) {
    case "create": {
      const o = closed(v, ["kind", "taskKind", "goal"]);
      return {
        kind: "create",
        taskKind: oneOf(o.taskKind, ["code", "research", "diagnosis"]),
        goal: text(o.goal, 8192, true),
      };
    }
    case "save-plan": {
      const o = closed(v, ["kind", "taskId", "plan", "graph"]);
      const graph = decodeGraph(o.graph);
      const taskId = decodeId(o.taskId);
      if (graph.taskId !== taskId) invalid();
      return { kind: "save-plan", taskId, plan: text(o.plan, 32768), graph };
    }
    case "generate-plan":
    case "start": {
      const o = closed(v, ["kind", "taskId"]);
      return { kind, taskId: decodeId(o.taskId) };
    }
    case "check": {
      const o = closed(v, ["kind", "taskId", "check"]);
      return {
        kind: "check",
        taskId: decodeId(o.taskId),
        check: checkSelection(o.check),
      };
    }
    case "review": {
      const o = closed(v, [
        "kind",
        "taskId",
        "runId",
        "changesIdentity",
        "checksRevision",
        "acceptIssues",
      ]);
      return {
        kind: "review",
        taskId: decodeId(o.taskId),
        runId: decodeId(o.runId),
        changesIdentity: decodeHash(o.changesIdentity),
        checksRevision: integer(o.checksRevision),
        acceptIssues: bool(o.acceptIssues),
      };
    }
    default:
      return invalid();
  }
}

export interface PreflightRequest {
  expected: ContextVersion;
  action: Action;
}

export function decodePreflightRequest(v: unknown): PreflightRequest {
  canonicalJson(v);
  const o = closed(v, ["expected", "action"]);
  return {
    expected: decodeContext(o.expected),
    action: decodeAction(o.action),
  };
}

export interface Command extends PreflightRequest {
  commandId: string;
  grant: string;
}

export function decodeCommand(v: unknown): Command {
  canonicalJson(v);
  const o = closed(v, ["commandId", "grant", "expected", "action"]);
  return {
    commandId: decodeId(o.commandId),
    grant: decodeId(o.grant),
    expected: decodeContext(o.expected),
    action: decodeAction(o.action),
  };
}

/** Durable idempotency identity deliberately excludes the disposable grant and
 * attachment. Old-epoch receipts are observations, not renewed execution consent. */
export type CommandIdentity =
  | {
      kind: "action";
      expected: ContextVersion;
      action: Action;
    }
  | {
      kind: "cancel";
      epoch: string;
      runId: string;
    };

export function decodeCommandIdentity(v: unknown): CommandIdentity {
  canonicalJson(v);
  if (tag(v) === "action") {
    const o = closed(v, ["kind", "expected", "action"]);
    return {
      kind: "action",
      expected: decodeContext(o.expected),
      action: decodeAction(o.action),
    };
  }
  const o = closed(v, ["kind", "epoch", "runId"]);
  literal(o.kind, "cancel");
  return { kind: "cancel", epoch: decodeId(o.epoch), runId: decodeId(o.runId) };
}

export interface CancelCommand {
  commandId: string;
  epoch: string;
  runId: string;
}

export function decodeCancel(v: unknown): CancelCommand {
  const o = closed(v, ["commandId", "epoch", "runId"]);
  return {
    commandId: decodeId(o.commandId),
    epoch: decodeId(o.epoch),
    runId: decodeId(o.runId),
  };
}

export type Issue =
  | "incomplete-observation"
  | "unrun-checks"
  | "stale-checks"
  | "failed-checks"
  | "partial-results"
  | "recording-incomplete"
  | "legacy-context";

export interface ActionPreview {
  version: ContextVersion;
  action: Action;
  rootLabel: string;
  cwdLabel: string;
  readablePlan: string;
  graph: Graph | null;
  activeRunId: string | null;
  issues: Issue[];
  checkEnvironmentPolicy?: "service-launch-ordinary/1";
  configuredChecks: CheckSelection[];
  checksRevision: number;
  reviewRunId: string | null;
}

export function decodePreview(v: unknown): ActionPreview {
  canonicalJson(v);
  const hasCheckPolicy = hasOwnKey(v, "checkEnvironmentPolicy");
  const o = closed(v, [
    "version",
    "action",
    "rootLabel",
    "cwdLabel",
    "readablePlan",
    "graph",
    "activeRunId",
    "issues",
    "configuredChecks",
    "checksRevision",
    "reviewRunId",
    ...(hasCheckPolicy ? ["checkEnvironmentPolicy"] : []),
  ]);
  const configuredChecks = list(o.configuredChecks, 32, checkSelection);
  if (
    configuredChecks.some((check) => check.kind !== "configured") ||
    new Set(configuredChecks.map((check) => check.name)).size !==
      configuredChecks.length
  )
    invalid();
  return {
    ...(hasCheckPolicy
      ? {
          checkEnvironmentPolicy: literal(
            o.checkEnvironmentPolicy,
            "service-launch-ordinary/1",
          ),
        }
      : {}),
    configuredChecks,
    checksRevision: integer(o.checksRevision),
    reviewRunId: nullable(o.reviewRunId, decodeId),
    version: decodeContext(o.version),
    action: decodeAction(o.action),
    rootLabel: text(o.rootLabel, 4096, true),
    cwdLabel: text(o.cwdLabel, 4096, true),
    readablePlan: text(o.readablePlan, 32768),
    graph: nullable(o.graph, decodeGraph),
    activeRunId: nullable(o.activeRunId, decodeId),
    issues: list(o.issues, 7, (entry) =>
      oneOf(entry, [
        "incomplete-observation",
        "unrun-checks",
        "stale-checks",
        "failed-checks",
        "partial-results",
        "recording-incomplete",
        "legacy-context",
      ]),
    ),
  };
}

export interface Preflight {
  grant: string;
  expiresAt: string;
  preview: ActionPreview;
}

export function decodePreflight(v: unknown): Preflight {
  canonicalJson(v);
  const o = closed(v, ["grant", "expiresAt", "preview"]);
  const expiresAt = text(o.expiresAt, 24);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expiresAt) ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    new Date(expiresAt).toISOString() !== expiresAt
  )
    invalid();
  return {
    grant: decodeId(o.grant),
    expiresAt,
    preview: decodePreview(o.preview),
  };
}

export interface CaptureCoverage {
  observed: "complete" | "incomplete";
  source: "complete" | "limited" | "unavailable";
  redacted: boolean;
  omissions: (
    | "binary"
    | "hidden-thinking"
    | "source-limit"
    | "capture-limit"
    | "gap"
    | "unsupported"
  )[];
}

export function decodeCoverage(v: unknown): CaptureCoverage {
  const o = closed(v, ["observed", "source", "redacted", "omissions"]);
  const result: CaptureCoverage = {
    observed: oneOf(o.observed, ["complete", "incomplete"]),
    source: oneOf(o.source, ["complete", "limited", "unavailable"]),
    redacted: bool(o.redacted),
    omissions: list(o.omissions, 6, (entry) =>
      oneOf(entry, [
        "binary",
        "hidden-thinking",
        "source-limit",
        "capture-limit",
        "gap",
        "unsupported",
      ]),
    ),
  };
  if (
    new Set(result.omissions).size !== result.omissions.length ||
    (result.observed === "complete" &&
      result.omissions.some((x) => x === "capture-limit" || x === "gap"))
  )
    invalid();
  return result;
}

export interface HandoffInput {
  assignmentId: string;
  dependencyIndex: number;
  runId: string;
  childRunId: string;
  result: ContentRef;
  range: ByteRange | null;
  text: string;
  coverage: CaptureCoverage;
}

export interface DependencyHandoff {
  graphRevision: number;
  inputs: HandoffInput[];
}

export function decodeHandoff(v: unknown): DependencyHandoff {
  const o = closed(v, ["graphRevision", "inputs"]);
  let total = 0;
  const seen = new Set<number>();
  return {
    graphRevision: integer(o.graphRevision, 1),
    inputs: list(o.inputs, LIMITS.assignments, (entry): HandoffInput => {
      const i = closed(entry, [
        "assignmentId",
        "dependencyIndex",
        "runId",
        "childRunId",
        "result",
        "range",
        "text",
        "coverage",
      ]);
      const result = decodeContentRef(i.result);
      literal(result.field, "final-text");
      const selected = nullable(i.range, range);
      if (selected && selected.end > result.bytes) invalid();
      const supplied = text(i.text, LIMITS.predecessorBytes);
      total += utf8Bytes(supplied);
      if (total > LIMITS.handoffBytes) throw new ContractError("oversize");
      const dependencyIndex = integer(
        i.dependencyIndex,
        0,
        LIMITS.assignments - 1,
      );
      if (seen.has(dependencyIndex)) invalid();
      seen.add(dependencyIndex);
      // Range is in the committed sanitized source, not raw wire data. No clipping/synthesis allowed.
      if (
        utf8Bytes(supplied) !==
        (selected ? selected.end - selected.start : result.bytes)
      )
        invalid();
      return {
        assignmentId: assignmentId(i.assignmentId),
        dependencyIndex,
        runId: decodeId(i.runId),
        childRunId: decodeId(i.childRunId),
        result,
        range: selected,
        text: supplied,
        coverage: decodeCoverage(i.coverage),
      };
    }),
  };
}

export interface WorkerPublicRequest {
  protocol: 2;
  taskId: string;
  taskKind: TaskKind;
  runId: string;
  childRunId: string;
  assignmentId: string;
  purpose: Purpose;
  model: ModelSelection;
  role: RoleSelection;
  context: string;
  instructions: string;
  prompt: string;
  /** Large prompts and image bytes travel only on the private conversation pipe. */
  promptRef?: MessageRef;
  imageCount?: number;
  handoff: DependencyHandoff;
}

export function decodeWorkerPublicRequest(v: unknown): WorkerPublicRequest {
  canonicalJson(v, LIMITS.publicRequestBytes);
  const o = closed(v, [
    "protocol",
    "taskId",
    "taskKind",
    "runId",
    "childRunId",
    "assignmentId",
    "purpose",
    "model",
    "role",
    "context",
    "instructions",
    "prompt",
    "handoff",
    ...(hasOwnKey(v, "imageCount") ? ["imageCount"] : []),
    ...(hasOwnKey(v, "promptRef") ? ["promptRef"] : []),
  ]);
  const result: WorkerPublicRequest = {
    protocol: literal(o.protocol, WORKER_PROTOCOL),
    taskId: decodeId(o.taskId),
    taskKind: oneOf(o.taskKind, ["code", "research", "diagnosis"]),
    runId: decodeId(o.runId),
    childRunId: decodeId(o.childRunId),
    assignmentId: assignmentId(o.assignmentId),
    purpose: oneOf(o.purpose, workerPurposes),
    model: decodeModelSelection(o.model),
    role: role(o.role),
    context: text(o.context, 32768),
    instructions: text(o.instructions, LIMITS.instructionsBytes, true),
    prompt: text(
      o.prompt,
      o.promptRef === undefined ? 32768 : 0,
      o.imageCount === undefined && o.promptRef === undefined,
    ),
    ...(o.promptRef === undefined
      ? {}
      : { promptRef: decodeMessageRef(o.promptRef) }),
    ...(o.imageCount === undefined
      ? {}
      : { imageCount: integer(o.imageCount, 1) }),
    handoff: decodeHandoff(o.handoff),
  };
  if (result.promptRef && result.assignmentId !== "conversation") invalid();
  if (result.handoff.inputs.some((i) => i.assignmentId !== result.assignmentId))
    invalid();
  if (
    (result.taskKind !== "code" && result.purpose === "edit") ||
    result.role.role !== roleForPurpose(result.purpose)
  )
    throw new ContractError("forbidden");
  return result;
}

/** Enforce on the actual serialized anonymous-stdin envelope AFTER owner-only auth insertion. Never log/return it. */
export function assertWorkerEnvelopeSize(serialized: string): void {
  if (utf8Bytes(serialized) > LIMITS.workerRequestBytes)
    throw new ContractError("oversize");
}

export interface StopCause {
  source:
    | "user"
    | "service"
    | "owner"
    | "command"
    | "worker"
    | "coordinator"
    | "unknown";
  reason: string;
  target: string;
}

export function decodeStopCause(v: unknown): StopCause {
  const o = closed(v, ["source", "reason", "target"]);
  return {
    source: oneOf(o.source, [
      "user",
      "service",
      "owner",
      "command",
      "worker",
      "coordinator",
      "unknown",
    ]),
    reason: text(o.reason, 128, true),
    target: text(o.target, 128, true),
  };
}

export interface NativeSettlement {
  stop?: StopCause;
  outcome: Exclude<ExecutionOutcome, "blocked">;
  closure: Closure;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  stdin: "delivered" | "failed" | "not-required";
  final: "valid" | "missing" | "invalid";
  cleanup: "settled" | "failed" | "unconfirmed";
  capture: CaptureCoverage;
}

export function decodeNativeSettlement(v: unknown): NativeSettlement {
  const o = closed(v, [
    ...(hasOwnKey(v, "stop") ? ["stop"] : []),
    "outcome",
    "closure",
    "exitCode",
    "signal",
    "durationMs",
    "stdin",
    "final",
    "cleanup",
    "capture",
  ]);
  const r: NativeSettlement = {
    ...(o.stop === undefined ? {} : { stop: decodeStopCause(o.stop) }),
    outcome: oneOf(o.outcome, [
      "completed",
      "failed",
      "canceled",
      "timeout",
      "unknown",
    ]),
    closure: oneOf(o.closure, closures),
    // Windows reports DWORD exit statuses (including native exception codes).
    // Retain the observed number rather than truncating/sign-coercing it.
    exitCode: nullable(o.exitCode, (entry) =>
      integer(entry, -2147483648, 4294967295),
    ),
    signal: nullable(o.signal, (entry) => text(entry, 32, true)),
    durationMs: integer(o.durationMs),
    stdin: oneOf(o.stdin, ["delivered", "failed", "not-required"]),
    final: oneOf(o.final, ["valid", "missing", "invalid"]),
    cleanup: oneOf(o.cleanup, ["settled", "failed", "unconfirmed"]),
    capture: decodeCoverage(o.capture),
  };
  if (
    r.closure === "not-launched" &&
    (r.exitCode !== null || r.signal !== null)
  )
    invalid();
  if (
    r.outcome === "completed" &&
    (r.closure !== "direct-child-closed" ||
      r.exitCode !== 0 ||
      r.signal !== null ||
      r.stdin !== "delivered" ||
      r.final !== "valid" ||
      r.cleanup !== "settled" ||
      r.capture.observed !== "complete")
  )
    invalid();
  return r;
}

export interface Scope {
  kind: "task" | "run" | "child";
  id: string;
}

export function decodeScope(v: unknown): Scope {
  const o = closed(v, ["kind", "id"]);
  return { kind: oneOf(o.kind, ["task", "run", "child"]), id: decodeId(o.id) };
}

/** Navigation only, never auth. No epoch: historical cursors survive owner restart. */
export interface ReadCursor {
  navigation?: string;
  storeId: string;
  scope: Scope;
  query: string | null;
  snapshotSeq: string;
  recordId: string | null;
  recordVersion: number | null;
  field: Field | null;
  offset: number;
}

/** Opaque structural bound only. History authenticates progress after access checks. */
export function decodeNavigation(v: unknown): string {
  const value = text(v, LIMITS.navigationBytes, true);
  if (!/^[\x21-\x7e]+$/.test(value)) invalid();
  return value;
}

export function decodeCursor(v: unknown): ReadCursor {
  canonicalJson(v);
  const o = closed(v, [
    "storeId",
    "scope",
    "query",
    "snapshotSeq",
    "recordId",
    "recordVersion",
    "field",
    "offset",
    ...(hasOwnKey(v, "navigation") ? ["navigation"] : []),
  ]);
  const r: ReadCursor = {
    storeId: decodeId(o.storeId),
    scope: decodeScope(o.scope),
    query: nullable(o.query, (entry) => {
      const q = text(entry, LIMITS.queryBytes);
      if (!q.length) invalid();
      return q;
    }),
    snapshotSeq: decodeSequence(o.snapshotSeq),
    recordId: nullable(o.recordId, decodeId),
    recordVersion: nullable(o.recordVersion, (entry) => integer(entry, 1)),
    field: nullable(o.field, (entry) => oneOf(entry, fields)),
    offset: integer(o.offset),
    ...(Object.hasOwn(o, "navigation")
      ? { navigation: decodeNavigation(o.navigation) }
      : {}),
  };
  if (
    (r.recordId === null) !== (r.recordVersion === null) ||
    (r.recordId === null) !== (r.field === null)
  )
    invalid();
  return r;
}

/** IDs are local occurrences, never joins on nullable/reused source IDs. */
export interface SourceIdentity {
  disposition: "observed" | "unavailable" | "redacted";
  value: string | null;
}

export interface CallDeclarationLink {
  messageId: string;
  blockId: string;
}

/** message-final is the ordered concatenation (no inserted separators) of the
 * actual finalized message's text blocks. It is a labelled derived text field,
 * not a synthetic source block or the streaming preview. Nontext blocks remain
 * separately described/omitted with coverage. Partial argument UTF-8 is observed
 * partial JSON text; final/execution args use canonical ordinary JSON data.
 */
export type ContentOwner =
  | {
      kind: "message-final";
      messageId: string;
    }
  | {
      kind: "context";
      component:
        | "request-context"
        | "request-prompt"
        | "request-instructions"
        | "role"
        | "effective-system";
    }
  | {
      kind: "handoff";
      dependencyIndex: number;
      source: ContentRef;
    }
  | {
      kind: "message";
      messageId: string;
      blockId: string;
      index: number;
      stage: "stream" | "final";
    }
  | {
      kind: "tool";
      callId: string;
      blockId: string;
      index: number;
      stage:
        | "arguments-partial"
        | "arguments-final"
        | "execution-arguments"
        | "update-snapshot"
        | "result";
    };

export type DetailDescriptor = {
  owner: ContentOwner;
  field:
    | "context"
    | "message"
    | "final-text"
    | "tool-args"
    | "tool-update"
    | "tool-result";
  encoding: "utf8" | "canonical-json";
};

export interface OmittedBlock {
  owner: ContentOwner;
  sourceType: "image" | "audio" | "binary" | "hidden-thinking" | "unsupported";
  mimeType: string | null;
  reason: "binary" | "hidden-thinking" | "unsupported";
}

function sourceId(v: unknown): string | null {
  if (v === null) return null;
  const s = text(v, 128, true);
  if (!/^[a-zA-Z0-9_-]+$/.test(s)) invalid();
  return s;
}

export function decodeSourceIdentity(v: unknown): SourceIdentity {
  const o = closed(v, ["disposition", "value"]);
  const disposition = oneOf(o.disposition, [
    "observed",
    "unavailable",
    "redacted",
  ]);
  const value = sourceId(o.value);
  if ((disposition === "observed") !== (value !== null)) invalid();
  return { disposition, value };
}

export function callLink(v: unknown): CallDeclarationLink {
  const o = closed(v, ["messageId", "blockId"]);
  return { messageId: decodeId(o.messageId), blockId: decodeId(o.blockId) };
}

export function decodeContentOwner(v: unknown): ContentOwner {
  const kind = tag(v);
  if (kind === "message-final") {
    const o = closed(v, ["kind", "messageId"]);
    return { kind, messageId: decodeId(o.messageId) };
  }
  if (kind === "context") {
    const o = closed(v, ["kind", "component"]);
    return {
      kind,
      component: oneOf(o.component, [
        "request-context",
        "request-prompt",
        "request-instructions",
        "role",
        "effective-system",
      ]),
    };
  }
  if (kind === "handoff") {
    const o = closed(v, ["kind", "dependencyIndex", "source"]);
    const source = decodeContentRef(o.source);
    literal(source.field, "final-text");
    return {
      kind,
      dependencyIndex: integer(o.dependencyIndex, 0, LIMITS.assignments - 1),
      source,
    };
  }
  if (kind === "message") {
    const o = closed(v, ["kind", "messageId", "blockId", "index", "stage"]);
    return {
      kind,
      messageId: decodeId(o.messageId),
      blockId: decodeId(o.blockId),
      index: integer(o.index, 0, LIMITS.dataFrames),
      stage: oneOf(o.stage, ["stream", "final"]),
    };
  }
  const o = closed(v, ["kind", "callId", "blockId", "index", "stage"]);
  literal(kind, "tool");
  return {
    kind: "tool",
    callId: decodeId(o.callId),
    blockId: decodeId(o.blockId),
    index: integer(o.index, 0, LIMITS.dataFrames),
    stage: oneOf(o.stage, [
      "arguments-partial",
      "arguments-final",
      "execution-arguments",
      "update-snapshot",
      "result",
    ]),
  };
}

export function decodeDetailDescriptor(v: unknown): DetailDescriptor {
  const o = closed(v, ["owner", "field", "encoding"]);
  const owner = decodeContentOwner(o.owner);
  const field = oneOf(o.field, [
    "context",
    "message",
    "final-text",
    "tool-args",
    "tool-update",
    "tool-result",
  ]);
  const encoding = oneOf(o.encoding, ["utf8", "canonical-json"]);
  const expected =
    owner.kind === "context" || owner.kind === "handoff"
      ? "context"
      : owner.kind === "message-final"
        ? "final-text"
        : owner.kind === "message"
          ? "message"
          : owner.stage === "result"
            ? "tool-result"
            : owner.stage === "update-snapshot"
              ? "tool-update"
              : "tool-args";
  if (
    field !== expected ||
    (owner.kind !== "tool" && encoding !== "utf8") ||
    (field === "tool-args" &&
      encoding !== "canonical-json" &&
      !(owner.kind === "tool" && owner.stage === "arguments-partial"))
  )
    invalid();
  // JSON bodies are sanitized canonical ordinary tool data, rendered as data;
  // they are NOT an additional object/protocol interpreted by readers.
  return { owner, field, encoding };
}

export function decodeOmittedBlock(v: unknown): OmittedBlock {
  const o = closed(v, ["owner", "sourceType", "mimeType", "reason"]);
  const sourceType = oneOf(o.sourceType, [
    "image",
    "audio",
    "binary",
    "hidden-thinking",
    "unsupported",
  ]);
  const reason = oneOf(o.reason, ["binary", "hidden-thinking", "unsupported"]);
  const mimeType = nullable(o.mimeType, (entry) => text(entry, 128, true));
  if (
    reason !==
      (sourceType === "hidden-thinking"
        ? "hidden-thinking"
        : sourceType === "unsupported"
          ? "unsupported"
          : "binary") ||
    (mimeType !== null &&
      (sourceType === "hidden-thinking" ||
        !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType)))
  )
    invalid();
  return { owner: decodeContentOwner(o.owner), sourceType, mimeType, reason };
}

/** Bytes of a provider's own words about a failed request that are kept. */
export const MODEL_FAILURE_BYTES = 256 as const;

const MODEL_PHASES = [
  "waiting",
  "thinking",
  "text",
  "tool-input",
  "ended",
] as const;

// A flat, bounded allowlist. Missing means unobserved, never zero. In
// particular, Pi's catalog estimate is not a provider bill.
const REQUEST_COUNTS = [
  "contextWindow",
  "estimatedTokens",
  "inputBudget",
  "beforeProjectionTokens",
  "foldedResults",
  "restoredEntries",
  "retryAfterMs",
  "messages",
  "toolCalls",
  "toolTextBytes",
  "toolMs",
  "toolImages",
  "imageLimit",
  "imageBytes",
  "historyImages",
  "omittedImages",
  "prepareMs",
  "contextMs",
  "imageMs",
  "payloadMs",
  "firstEventMs",
  "firstTextMs",
  "responseMs",
  "retry",
  "compactions",
  "beforeTokens",
  "afterTokens",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
] as const;
const REQUEST_FAILURES = [
  "aborted",
  "length",
  "auth",
  "rate-limit",
  "quota",
  "network",
  "server",
  "request",
  "timeout",
  "context",
  "error",
] as const;
export type ModelMetrics = Partial<
  Record<(typeof REQUEST_COUNTS)[number], number>
> & {
  httpStatus?: number;
  billedUsd?: number;
  failure?: (typeof REQUEST_FAILURES)[number];
};

function decodeModelMetrics(value: unknown): ModelMetrics {
  const keys = REQUEST_COUNTS.filter((key) => hasOwnKey(value, key));
  const raw = closed(value, [
    ...keys,
    ...["httpStatus", "billedUsd", "failure"].filter((key) =>
      hasOwnKey(value, key),
    ),
  ]);
  const result: ModelMetrics = {};
  for (const key of keys) result[key] = integer(raw[key]);
  if ("httpStatus" in raw)
    result.httpStatus = integer(raw.httpStatus, 100, 599);
  if ("failure" in raw) result.failure = oneOf(raw.failure, REQUEST_FAILURES);
  if ("billedUsd" in raw) {
    const cost = raw.billedUsd;
    if (
      typeof cost !== "number" ||
      !Number.isFinite(cost) ||
      cost < 0 ||
      cost > 1_000_000_000
    )
      invalid();
    result.billedUsd = cost;
  }
  return result;
}

/** Latest normal Agent request only. No payloads, model text or thinking. */
export interface ModelActivity {
  metrics?: ModelMetrics;
  sequence: number;
  phase: (typeof MODEL_PHASES)[number];
  startedAt: number;
  lastEventAt: number | null;
  lastDeltaAt: number | null;
  providerEvents: number;
  textBytes: number;
  toolInputBytes: number;
  repetition: {
    block: "text" | "tool-input";
    periodBytes: number;
    spanBytes: number;
    /** Older snapshots recorded only a first hit, never live continuation. */
    detectedAt?: number;
    continuing?: boolean;
  } | null;
}

export function modelActivityLabel(
  request?: ModelActivity,
  translate: (label: string) => string = (label) => label,
): string {
  if (!request || request.phase === "ended") return "";
  const phase = {
    waiting: "Waiting for model output",
    thinking: "Model is thinking",
    text: "Generating reply",
    "tool-input": "Generating tool arguments",
  }[request.phase];
  return request.repetition?.continuing &&
    request.repetition.block === request.phase
    ? `${translate(phase)} · ${translate("Repeating output")}`
    : translate(phase);
}

export function decodeModelActivity(value: unknown): ModelActivity {
  const o = closed(value, [
    "sequence",
    "phase",
    "startedAt",
    "lastEventAt",
    "lastDeltaAt",
    "providerEvents",
    "textBytes",
    "toolInputBytes",
    "repetition",
    ...(hasOwnKey(value, "metrics") ? ["metrics"] : []),
  ]);
  return {
    ...("metrics" in o ? { metrics: decodeModelMetrics(o.metrics) } : {}),
    sequence: integer(o.sequence, 1),
    phase: oneOf(o.phase, MODEL_PHASES),
    startedAt: integer(o.startedAt),
    lastEventAt: nullable(o.lastEventAt, (v) => integer(v)),
    lastDeltaAt: nullable(o.lastDeltaAt, (v) => integer(v)),
    providerEvents: integer(o.providerEvents),
    textBytes: integer(o.textBytes),
    toolInputBytes: integer(o.toolInputBytes),
    repetition: nullable(o.repetition, (value) => {
      const tracked = hasOwnKey(value, "continuing");
      const r = closed(value, [
        "block",
        "periodBytes",
        "spanBytes",
        ...(tracked ? ["continuing", "detectedAt"] : []),
      ]);
      const spanBytes = integer(r.spanBytes, 1);
      return {
        block: oneOf(r.block, ["text", "tool-input"]),
        periodBytes: integer(r.periodBytes, 1, spanBytes),
        spanBytes,
        ...(tracked
          ? {
              continuing: bool(r.continuing),
              detectedAt: integer(r.detectedAt),
            }
          : {}),
      };
    }),
  };
}

export interface ModelRetry {
  phase: "waiting" | "requesting";
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  /** The provider's words for the failed request, redacted and bounded. */
  reason?: string;
}

/** Credential-free progress, not a successful response or permission to replay.
 * `reason` is the provider's words for the failed request, redacted with the
 * worker's credentials and bounded before it leaves the worker. */
export function decodeModelRetry(v: unknown): ModelRetry {
  const o = closed(v, [
    "phase",
    "attempt",
    "maxAttempts",
    "delayMs",
    ...(hasOwnKey(v, "reason") ? ["reason"] : []),
  ]);
  const maxAttempts = integer(o.maxAttempts, 1);
  const progress: ModelRetry = {
    phase: oneOf(o.phase, ["waiting", "requesting"]),
    attempt: integer(o.attempt, 1, maxAttempts),
    maxAttempts,
    delayMs: integer(o.delayMs, 0, 2147483647),
    ...(o.reason === undefined
      ? {}
      : { reason: text(o.reason, MODEL_FAILURE_BYTES, true) }),
  };
  if (progress.phase === "requesting" && progress.delayMs !== 0)
    throw new ContractError("invalid");
  return progress;
}

/** Reported assistant usage for live telemetry; never a credential or budget grant. */
export interface CaptureUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costUsd: number;
}
/** tool-start observes public SDK tool_execution_start, which can precede
 * validation or actual execution. startObserved never proves a native launch.
 * W2's stateful producer correlates actual block/call occurrences; a nullable or
 * reused source value never supplies an inferred nearest-message association.
 */
export type CaptureEvent =
  | {
      kind: "ready";
      requestProtocol: 2;
      runtime?: { sdkVersion: string; workerHash: string };
    }
  | {
      kind: "message-start";
      messageId: string;
      role: "user" | "assistant" | "tool-result";
      source: SourceIdentity;
      resultCallId: string | null;
    }
  | {
      /** Activity only: never a thinking body, delta or signature. */
      kind: "thinking-activity";
      messageId: string;
      index: number;
      phase: "active" | "complete" | "unavailable";
    }
  | {
      kind: "message-text";
      messageId: string;
      blockId: string;
      detailId: string;
    }
  | {
      kind: "message-end";
      messageId: string;
      finalDetailId: string | null;
      finalBlockCount: number;
      stopReason:
        | "stop"
        | "length"
        | "toolUse"
        | "error"
        | "aborted"
        | "unknown";
      usage?: CaptureUsage;
    }
  | {
      kind: "call-declaration";
      callId: string;
      declaration: CallDeclarationLink;
      index: number;
      source: SourceIdentity;
      name: string;
      argsDetailId: string | null;
      stage: "partial" | "final";
    }
  | {
      kind: "tool-start";
      callId: string;
      declaration: CallDeclarationLink | null;
      source: SourceIdentity;
      name: string;
      argsDetailId: string | null;
    }
  | {
      kind: "tool-update";
      callId: string;
      detailId: string;
      semantics: "snapshot";
    }
  | {
      kind: "tool-end";
      callId: string;
      declaration: CallDeclarationLink | null;
      source: SourceIdentity;
      name: string;
      resultDetailId: string;
      isError: boolean;
      association: "declared" | "execution-only" | "orphan" | "ambiguous";
      startObserved: boolean;
      durationMs?: number;
    }
  | {
      kind: "omitted-block";
      block: OmittedBlock;
    }
  | {
      kind: "detail-begin";
      detailId: string;
      descriptor: DetailDescriptor;
    }
  | {
      kind: "detail-chunk";
      detailId: string;
      offset: number;
      text: string;
    }
  | {
      kind: "detail-end";
      detailId: string;
      bytes: number;
      sha256: string;
      coverage: CaptureCoverage;
    }
  | { kind: "model-activity"; request: ModelActivity }
  | { kind: "compaction-start" }
  | {
      kind: "model-retry";
      progress: ModelRetry | null;
    }
  | {
      kind: "capture-status";
      coverage: CaptureCoverage;
    }
  | {
      kind: "worker-failure";
      code:
        | "protocol"
        | "capture"
        | "model"
        | "auth"
        | "network"
        | "cleanup"
        | "coordinator-tool-loop"
        | "prompt";
    }
  | { kind: "submission-end"; callId: string }
  | {
      kind: "final";
      messageId: string;
      detailId: string;
      stopReason: "stop";
    };

export interface CaptureFrame {
  protocol: 2;
  childRunId: string;
  workerSeq: number;
  observedMs: number;
  event: CaptureEvent;
}

export function decodeCaptureEvent(v: unknown): CaptureEvent {
  const kind = tag(v);
  switch (kind) {
    case "ready": {
      const o = closed(v, [
        "kind",
        "requestProtocol",
        ...(hasOwnKey(v, "runtime") ? ["runtime"] : []),
      ]);
      return {
        kind,
        requestProtocol: literal(o.requestProtocol, WORKER_PROTOCOL),
        ...(o.runtime === undefined
          ? {}
          : {
              runtime: (() => {
                const r = closed(o.runtime, ["sdkVersion", "workerHash"]);
                return {
                  sdkVersion: text(r.sdkVersion, 128, true),
                  workerHash: decodeHash(r.workerHash),
                };
              })(),
            }),
      };
    }
    case "message-start": {
      const o = closed(v, [
        "kind",
        "messageId",
        "role",
        "source",
        "resultCallId",
      ]);
      const role = oneOf(o.role, ["user", "assistant", "tool-result"]);
      const resultCallId = nullable(o.resultCallId, decodeId);
      if (role !== "tool-result" && resultCallId !== null) invalid();
      return {
        kind,
        messageId: decodeId(o.messageId),
        role,
        source: decodeSourceIdentity(o.source),
        resultCallId,
      };
    }
    case "thinking-activity": {
      const o = closed(v, ["kind", "messageId", "index", "phase"]);
      return {
        kind,
        messageId: decodeId(o.messageId),
        index: integer(o.index, 0, LIMITS.dataFrames),
        phase: oneOf(o.phase, ["active", "complete", "unavailable"]),
      };
    }
    case "message-text": {
      const o = closed(v, ["kind", "messageId", "blockId", "detailId"]);
      return {
        kind,
        ...callLink({ messageId: o.messageId, blockId: o.blockId }),
        detailId: decodeId(o.detailId),
      };
    }
    case "message-end": {
      const o = closed(v, [
        "kind",
        "messageId",
        "finalDetailId",
        "finalBlockCount",
        "stopReason",
        ...(hasOwnKey(v, "usage") ? ["usage"] : []),
      ]);
      return {
        kind,
        messageId: decodeId(o.messageId),
        finalDetailId: nullable(o.finalDetailId, decodeId),
        finalBlockCount: integer(o.finalBlockCount, 0, LIMITS.dataFrames),
        stopReason: oneOf(o.stopReason, [
          "stop",
          "length",
          "toolUse",
          "error",
          "aborted",
          "unknown",
        ]),
        ...(o.usage === undefined
          ? {}
          : {
              usage: (() => {
                const u = closed(o.usage, [
                  "input",
                  "output",
                  "cacheRead",
                  "cacheWrite",
                  "totalTokens",
                  "costUsd",
                ]);
                const cost = u.costUsd;
                if (
                  typeof cost !== "number" ||
                  !Number.isFinite(cost) ||
                  cost < 0 ||
                  cost > 1_000_000_000
                )
                  throw new ContractError("invalid");
                return {
                  input: integer(u.input, 0, Number.MAX_SAFE_INTEGER),
                  output: integer(u.output, 0, Number.MAX_SAFE_INTEGER),
                  cacheRead: integer(u.cacheRead, 0, Number.MAX_SAFE_INTEGER),
                  cacheWrite: integer(u.cacheWrite, 0, Number.MAX_SAFE_INTEGER),
                  totalTokens: integer(
                    u.totalTokens,
                    0,
                    Number.MAX_SAFE_INTEGER,
                  ),
                  costUsd: Number(cost.toFixed(6)),
                };
              })(),
            }),
      };
    }
    case "call-declaration": {
      const o = closed(v, [
        "kind",
        "callId",
        "declaration",
        "index",
        "source",
        "name",
        "argsDetailId",
        "stage",
      ]);
      return {
        kind,
        callId: decodeId(o.callId),
        declaration: callLink(o.declaration),
        index: integer(o.index, 0, LIMITS.dataFrames),
        source: decodeSourceIdentity(o.source),
        name: text(o.name, 128, true),
        argsDetailId: nullable(o.argsDetailId, decodeId),
        stage: oneOf(o.stage, ["partial", "final"]),
      };
    }
    case "tool-start": {
      const o = closed(v, [
        "kind",
        "callId",
        "declaration",
        "source",
        "name",
        "argsDetailId",
      ]);
      return {
        kind,
        callId: decodeId(o.callId),
        declaration: nullable(o.declaration, callLink),
        source: decodeSourceIdentity(o.source),
        name: text(o.name, 128, true),
        argsDetailId: nullable(o.argsDetailId, decodeId),
      };
    }
    case "tool-update": {
      const o = closed(v, ["kind", "callId", "detailId", "semantics"]);
      return {
        kind,
        callId: decodeId(o.callId),
        detailId: decodeId(o.detailId),
        semantics: literal(o.semantics, "snapshot"),
      };
    }
    case "tool-end": {
      const o = closed(v, [
        "kind",
        "callId",
        "declaration",
        "source",
        "name",
        "resultDetailId",
        "isError",
        "association",
        "startObserved",
        ...(hasOwnKey(v, "durationMs") ? ["durationMs"] : []),
      ]);
      const association = oneOf(o.association, [
        "declared",
        "execution-only",
        "orphan",
        "ambiguous",
      ]);
      const declaration = nullable(o.declaration, callLink);
      const startObserved = bool(o.startObserved);
      if (
        (association === "declared") !== (declaration !== null) ||
        (association === "execution-only" && !startObserved) ||
        ((association === "orphan" || association === "ambiguous") &&
          startObserved)
      )
        invalid();
      return {
        kind,
        callId: decodeId(o.callId),
        declaration,
        source: decodeSourceIdentity(o.source),
        name: text(o.name, 128, true),
        resultDetailId: decodeId(o.resultDetailId),
        isError: bool(o.isError),
        association,
        startObserved,
        ...(o.durationMs === undefined
          ? {}
          : { durationMs: integer(o.durationMs, 0, 2147483647) }),
      };
    }
    case "omitted-block": {
      const o = closed(v, ["kind", "block"]);
      return { kind, block: decodeOmittedBlock(o.block) };
    }
    case "detail-begin": {
      const o = closed(v, ["kind", "detailId", "descriptor"]);
      return {
        kind,
        detailId: decodeId(o.detailId),
        descriptor: decodeDetailDescriptor(o.descriptor),
      };
    }
    case "detail-chunk": {
      const o = closed(v, ["kind", "detailId", "offset", "text"]);
      const chunk = text(o.text, LIMITS.chunkBytes);
      const offset = integer(o.offset, 0, LIMITS.detailBytes);
      if (offset + utf8Bytes(chunk) > LIMITS.detailBytes) invalid();
      return { kind, detailId: decodeId(o.detailId), offset, text: chunk };
    }
    case "detail-end": {
      const o = closed(v, ["kind", "detailId", "bytes", "sha256", "coverage"]);
      return {
        kind,
        detailId: decodeId(o.detailId),
        bytes: integer(o.bytes, 0, LIMITS.detailBytes),
        sha256: decodeHash(o.sha256),
        coverage: decodeCoverage(o.coverage),
      };
    }
    case "compaction-start":
      closed(v, ["kind"]);
      return { kind };
    case "model-activity": {
      const o = closed(v, ["kind", "request"]);
      return { kind, request: decodeModelActivity(o.request) };
    }
    case "model-retry": {
      const o = closed(v, ["kind", "progress"]);
      return { kind, progress: nullable(o.progress, decodeModelRetry) };
    }
    case "capture-status": {
      const o = closed(v, ["kind", "coverage"]);
      return { kind, coverage: decodeCoverage(o.coverage) };
    }
    case "worker-failure": {
      const o = closed(v, ["kind", "code"]);
      return {
        kind,
        code: oneOf(o.code, [
          "protocol",
          "capture",
          "model",
          "auth",
          "network",
          "cleanup",
          "coordinator-tool-loop",
          "prompt",
        ]),
      };
    }
    case "submission-end": {
      const o = closed(v, ["kind", "callId"]);
      return { kind, callId: decodeId(o.callId) };
    }
    case "final": {
      const o = closed(v, ["kind", "messageId", "detailId", "stopReason"]);
      return {
        kind,
        messageId: decodeId(o.messageId),
        detailId: decodeId(o.detailId),
        stopReason: literal(o.stopReason, "stop"),
      };
    }
    default:
      return invalid();
  }
}

export function decodeCaptureFrame(v: unknown): CaptureFrame {
  canonicalJson(v, LIMITS.frameBytes);
  const o = closed(v, [
    "protocol",
    "childRunId",
    "workerSeq",
    "observedMs",
    "event",
  ]);
  return {
    protocol: literal(o.protocol, WORKER_PROTOCOL),
    childRunId: decodeId(o.childRunId),
    workerSeq: integer(o.workerSeq, 1, Number.MAX_SAFE_INTEGER),
    observedMs: integer(o.observedMs),
    event: decodeCaptureEvent(o.event),
  };
}

export interface CapturePosition {
  childRunId: string;
  workerSeq: number;
  observedMs: number;
  final: boolean;
}

/** Header ordering only; W2 must additionally verify detail associations, hashes,
 * control/data totals and native settlement. A final frame is never native success. */
export function advanceCapture(
  position: CapturePosition,
  input: unknown,
): {
  position: CapturePosition;
  frame: CaptureFrame;
} {
  const frame = decodeCaptureFrame(input);
  if (
    position.final ||
    frame.childRunId !== position.childRunId ||
    frame.workerSeq !== position.workerSeq + 1 ||
    frame.observedMs < position.observedMs ||
    (frame.event.kind === "ready") !== (position.workerSeq === 0)
  )
    invalid();
  return {
    frame,
    position: {
      childRunId: frame.childRunId,
      workerSeq: frame.workerSeq,
      observedMs: frame.observedMs,
      final:
        frame.event.kind === "final" || frame.event.kind === "submission-end",
    },
  };
}

/** Native shell checks have no SDK assistant-final, and absent stdin is real EOF. */
export interface CheckNativeSettlement {
  stop?: StopCause;
  outcome: Exclude<ExecutionOutcome, "blocked">;
  closure: Closure;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  stdin: "not-required";
}

export function decodeCheckNativeSettlement(v: unknown): CheckNativeSettlement {
  const o = closed(v, [
    ...(hasOwnKey(v, "stop") ? ["stop"] : []),
    "outcome",
    "closure",
    "exitCode",
    "signal",
    "durationMs",
    "stdin",
  ]);
  const r: CheckNativeSettlement = {
    ...(o.stop === undefined ? {} : { stop: decodeStopCause(o.stop) }),
    outcome: oneOf(o.outcome, [
      "completed",
      "failed",
      "canceled",
      "timeout",
      "unknown",
    ]),
    closure: oneOf(o.closure, closures),
    exitCode: nullable(o.exitCode, (entry) =>
      integer(entry, -2147483648, 4294967295),
    ),
    signal: nullable(o.signal, (entry) => text(entry, 32, true)),
    durationMs: integer(o.durationMs),
    stdin: literal(o.stdin, "not-required"),
  };
  if (
    (r.closure === "not-launched" &&
      (r.exitCode !== null || r.signal !== null)) ||
    (r.outcome === "completed" &&
      (r.closure !== "direct-child-closed" ||
        r.exitCode !== 0 ||
        r.signal !== null))
  )
    invalid();
  return r;
}

export interface FinalSelection {
  messageId: string;
  detailId: string;
}

export function decodeFinalSelection(v: unknown): FinalSelection {
  const o = closed(v, ["messageId", "detailId"]);
  return { messageId: decodeId(o.messageId), detailId: decodeId(o.detailId) };
}

export interface DetailCommit {
  childRunId: string;
  detailId: string;
  content: ContentRef;
  committedSeq: string;
}

export function decodeDetailCommit(v: unknown): DetailCommit {
  const o = closed(v, ["childRunId", "detailId", "content", "committedSeq"]);
  const committedSeq = decodeSequence(o.committedSeq);
  if (committedSeq === "0") invalid();
  return {
    childRunId: decodeId(o.childRunId),
    detailId: decodeId(o.detailId),
    content: decodeContentRef(o.content),
    committedSeq,
  };
}

export type FinalRecording =
  | {
      status: "committed";
      selected: FinalSelection;
      detail: DetailCommit;
    }
  | {
      status: "pending" | "uncertain";
      selected: FinalSelection | null;
    }
  | {
      status: "refused";
      selected: FinalSelection | null;
      error: PublicError;
    };

export function decodeFinalRecording(v: unknown): FinalRecording {
  const status = tag(v, "status");
  if (status === "committed") {
    const o = closed(v, ["status", "selected", "detail"]);
    const selected = decodeFinalSelection(o.selected);
    const detail = decodeDetailCommit(o.detail);
    if (
      selected.detailId !== detail.detailId ||
      detail.content.field !== "final-text"
    )
      invalid();
    return { status, selected, detail };
  }
  if (status === "refused") {
    const o = closed(v, ["status", "selected", "error"]);
    return {
      status,
      selected: nullable(o.selected, decodeFinalSelection),
      error: decodePublicError(o.error),
    };
  }
  const o = closed(v, ["status", "selected"]);
  return {
    status: oneOf(status, ["pending", "uncertain"]),
    selected: nullable(o.selected, decodeFinalSelection),
  };
}

function decodeSettlementSeq(
  v: unknown,
  recording: FinalRecording,
): string | null {
  const seq = nullable(v, decodeSequence);
  if (
    seq === "0" ||
    (seq !== null &&
      recording.status === "committed" &&
      compareSequence(seq, recording.detail.committedSeq) < 0)
  )
    invalid();
  return seq;
}

export interface RequiredChildSettlement {
  assignmentId: string;
  childRunId: string;
  native: NativeSettlement | null;
  recording: FinalRecording;
  settlementSeq: string | null;
}

export type RunSettlement =
  | {
      kind: "sdk";
      native: NativeSettlement;
      recording: FinalRecording;
      settlementSeq: string | null;
    }
  | {
      kind: "parent";
      outcome: ExecutionOutcome;
      required: RequiredChildSettlement[];
    }
  | {
      kind: "check";
      native: CheckNativeSettlement;
      capture: CaptureCoverage;
      settlementSeq: string | null;
    };

export function childSatisfied(
  child: Pick<
    RequiredChildSettlement,
    "native" | "recording" | "settlementSeq"
  >,
): boolean {
  return (
    child.native?.outcome === "completed" &&
    child.recording.status === "committed" &&
    child.settlementSeq !== null
  );
}

export function settlementOutcome(s: RunSettlement): ExecutionOutcome {
  if (s.kind === "parent") return s.outcome;
  if (s.native.outcome !== "completed") return s.native.outcome;
  return s.kind === "sdk"
    ? childSatisfied(s)
      ? "completed"
      : "failed"
    : s.capture.observed === "complete" && s.settlementSeq !== null
      ? "completed"
      : "failed";
}

export function decodeRunSettlement(v: unknown): RunSettlement {
  const kind = tag(v);
  if (kind === "sdk") {
    const o = closed(v, ["kind", "native", "recording", "settlementSeq"]);
    const recording = decodeFinalRecording(o.recording);
    const settlementSeq = decodeSettlementSeq(o.settlementSeq, recording);
    return {
      kind,
      native: decodeNativeSettlement(o.native),
      recording,
      settlementSeq,
    };
  }
  if (kind === "check") {
    const o = closed(v, ["kind", "native", "capture", "settlementSeq"]);
    const settlementSeq = nullable(o.settlementSeq, decodeSequence);
    if (settlementSeq === "0") invalid();
    return {
      kind,
      native: decodeCheckNativeSettlement(o.native),
      capture: decodeCoverage(o.capture),
      settlementSeq,
    };
  }
  const o = closed(v, ["kind", "outcome", "required"]);
  literal(kind, "parent");
  const required = list(
    o.required,
    LIMITS.assignments,
    (entry): RequiredChildSettlement => {
      const c = closed(entry, [
        "assignmentId",
        "childRunId",
        "native",
        "recording",
        "settlementSeq",
      ]);
      const childRunId = decodeId(c.childRunId);
      const recording = decodeFinalRecording(c.recording);
      if (
        recording.status === "committed" &&
        recording.detail.childRunId !== childRunId
      )
        invalid();
      return {
        assignmentId: assignmentId(c.assignmentId),
        childRunId,
        native: nullable(c.native, decodeNativeSettlement),
        recording,
        settlementSeq: decodeSettlementSeq(c.settlementSeq, recording),
      };
    },
  );
  const outcome = oneOf(o.outcome, outcomes);
  if (
    !required.length ||
    new Set(required.map((c) => c.assignmentId)).size !== required.length ||
    new Set(required.map((c) => c.childRunId)).size !== required.length ||
    (outcome === "completed" && !required.every(childSatisfied))
  )
    invalid();
  // W4 resolves this exact required set against frozen graph, not merely the
  // completed subset. No process, exit code or descendant claim belongs to parent.
  return { kind: "parent", outcome, required };
}

export interface WorkerCompletion {
  childRunId: string;
  native: NativeSettlement;
  selected: FinalSelection | null;
  recording: FinalRecording;
}

export function decodeWorkerCompletion(v: unknown): WorkerCompletion {
  const o = closed(v, ["childRunId", "native", "selected", "recording"]);
  const r: WorkerCompletion = {
    childRunId: decodeId(o.childRunId),
    native: decodeNativeSettlement(o.native),
    selected: nullable(o.selected, decodeFinalSelection),
    recording: decodeFinalRecording(o.recording),
  };
  if (
    (r.native.final === "valid") !== (r.selected !== null) ||
    canonicalJson(r.selected) !== canonicalJson(r.recording.selected) ||
    (r.recording.status === "committed" &&
      r.recording.detail.childRunId !== r.childRunId)
  )
    invalid();
  return r;
}

/** Original wire hashes/offsets never enter transformed chunks. W3 assigns stored
 * offsets/hashes. Rechunking is NOT another worker sequence or observed event. */
export interface SourceRange {
  first: number;
  last: number;
  firstObservedMs: number;
  lastObservedMs: number;
}

export function decodeSourceRange(v: unknown): SourceRange {
  const o = closed(v, ["first", "last", "firstObservedMs", "lastObservedMs"]);
  const first = integer(o.first, 1, Number.MAX_SAFE_INTEGER);
  const last = integer(o.last, first, Number.MAX_SAFE_INTEGER);
  const firstObservedMs = integer(o.firstObservedMs);
  const lastObservedMs = integer(o.lastObservedMs, firstObservedMs);
  if (first === last && firstObservedMs !== lastObservedMs) invalid();
  return { first, last, firstObservedMs, lastObservedMs };
}

export type SanitizedCaptureEvent =
  | Exclude<
      CaptureEvent,
      {
        kind: "detail-chunk" | "detail-end";
      }
    >
  | {
      kind: "stored-chunk";
      detailId: string;
      text: string;
    }
  | {
      kind: "stored-end";
      detailId: string;
      coverage: CaptureCoverage;
    };

export interface RecordingEvent {
  source: SourceRange;
  event: SanitizedCaptureEvent;
}

export function decodeRecordingEvent(v: unknown): RecordingEvent {
  const o = closed(v, ["source", "event"]);
  const source = decodeSourceRange(o.source);
  const kind = tag(o.event);
  if (kind === "stored-chunk") {
    const e = closed(o.event, ["kind", "detailId", "text"]);
    return {
      source,
      event: {
        kind,
        detailId: decodeId(e.detailId),
        text: text(e.text, LIMITS.chunkBytes),
      },
    };
  }
  if (kind === "stored-end") {
    const e = closed(o.event, ["kind", "detailId", "coverage"]);
    return {
      source,
      event: {
        kind,
        detailId: decodeId(e.detailId),
        coverage: decodeCoverage(e.coverage),
      },
    };
  }
  const event = decodeCaptureEvent(o.event);
  if (event.kind === "detail-chunk" || event.kind === "detail-end") invalid();
  return { source, event };
}

export interface RecordingLink {
  epoch: string;
  taskId: string;
  runId: string;
  childRunId: string;
}

export function decodeRecordingLink(v: unknown): RecordingLink {
  const o = closed(v, ["epoch", "taskId", "runId", "childRunId"]);
  return {
    epoch: decodeId(o.epoch),
    taskId: decodeId(o.taskId),
    runId: decodeId(o.runId),
    childRunId: decodeId(o.childRunId),
  };
}

export interface PublicRecordingInput {
  link: RecordingLink;
  source: SourceRange;
  events: RecordingEvent[];
}

export function decodeRecordingInput(v: unknown): PublicRecordingInput {
  canonicalJson(v, LIMITS.ownerQueueBytes);
  const o = closed(v, ["link", "source", "events"]);
  const source = decodeSourceRange(o.source);
  const events = list(o.events, LIMITS.ownerQueueFrames, decodeRecordingEvent);
  if (
    events.some(
      (e) =>
        e.source.first < source.first ||
        e.source.last > source.last ||
        e.source.firstObservedMs < source.firstObservedMs ||
        e.source.lastObservedMs > source.lastObservedMs,
    )
  )
    invalid();
  return { link: decodeRecordingLink(o.link), source, events };
}

export interface CaptureBudget {
  sourceFrames: number;
  retainedBytes: number;
  outputBytes: number;
  outputChunks: number;
  lane: "data" | "control";
}

export function decodeCaptureBudget(v: unknown): CaptureBudget {
  const o = closed(v, [
    "sourceFrames",
    "retainedBytes",
    "outputBytes",
    "outputChunks",
    "lane",
  ]);
  const r: CaptureBudget = {
    sourceFrames: integer(o.sourceFrames, 0, LIMITS.ownerQueueFrames),
    retainedBytes: integer(o.retainedBytes, 0, LIMITS.ownerQueueBytes),
    outputBytes: integer(o.outputBytes, 0, LIMITS.ownerQueueBytes),
    outputChunks: integer(o.outputChunks, 0, LIMITS.ownerQueueFrames),
    lane: oneOf(o.lane, ["data", "control"]),
  };
  if (
    r.retainedBytes + r.outputBytes > LIMITS.ownerQueueBytes ||
    (!r.sourceFrames && !r.retainedBytes && !r.outputBytes && !r.outputChunks)
  )
    invalid();
  return r;
}

export interface OwnerDetailCommit {
  operationId: string;
  detailId: string;
  content: ContentRef;
  committedSeq: string;
}

export interface CommittedBatch {
  committedSeq: string;
  details: DetailCommit[];
  ownerDetails: OwnerDetailCommit[];
  coverage: CaptureCoverage;
}

export function decodeCommittedBatch(v: unknown): CommittedBatch {
  const o = closed(v, ["committedSeq", "details", "ownerDetails", "coverage"]);
  const committedSeq = decodeSequence(o.committedSeq);
  const details = list(o.details, LIMITS.ownerQueueFrames, decodeDetailCommit);
  if (
    committedSeq === "0" ||
    details.some((d) => compareSequence(d.committedSeq, committedSeq) > 0) ||
    new Set(details.map((d) => `${d.childRunId}/${d.detailId}`)).size !==
      details.length
  )
    invalid();
  const ownerDetails = list(
    o.ownerDetails,
    LIMITS.ownerQueueFrames,
    (entry): OwnerDetailCommit => {
      const d = closed(entry, [
        "operationId",
        "detailId",
        "content",
        "committedSeq",
      ]);
      const seq = decodeSequence(d.committedSeq);
      if (seq === "0" || compareSequence(seq, committedSeq) > 0) invalid();
      return {
        operationId: decodeId(d.operationId),
        detailId: decodeId(d.detailId),
        content: decodeContentRef(d.content),
        committedSeq: seq,
      };
    },
  );
  if (
    new Set(ownerDetails.map((d) => `${d.operationId}/${d.detailId}`)).size !==
    ownerDetails.length
  )
    invalid();
  return {
    committedSeq,
    details,
    ownerDetails,
    coverage: decodeCoverage(o.coverage),
  };
}
