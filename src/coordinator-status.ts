/** Model-only conveniences. No defaults from this file apply to executable plans. */
import { createHash } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { EPIC_LIMIT_BOUNDS } from "./service/contracts/epic.ts";
import { canonicalJson, closed, decodeId, LIMITS } from "./worker-public.ts";
import { sanitizeText } from "./worker-redaction.ts";

const statusExample =
  'Use {} for current progress or {"runId":"<uuid>"} for one recorded run.';
const stepExample =
  'Use {"runId":"<uuid>","stepId":"<id>"} (optional 1-based page or transcript: true).';

const STATUS_REDIRECT_TO_STEP = new Set([
  "stepId",
  "transcript",
  "page",
  "offset",
  "digest",
]);
const MUTATING_COORDINATOR_TOOLS = new Set([
  "cadence_deliver",
  "cadence_design",
  "cadence_cancel",
  "cadence_model",
]);
const MAX_SEEN_QUERIES = 64;

function isEmptyPlaceholder(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    value === false ||
    value === 0
  );
}

/** Unified status validator for both WebUI and Pi CLI: accepts `{}` or `{ runId }`,
 * absorbing benign empty placeholders (`""`, `false`, `0`, `null`) on `runId`. */
export function statusToolInput(input: unknown): { runId?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error(`cadence_status: expected an object. ${statusExample}`);
  const raw = closed(input, Object.keys(input));
  for (const key of Object.keys(raw)) {
    if (key === "runId") continue;
    if (STATUS_REDIRECT_TO_STEP.has(key))
      throw Error(
        `${key}: moved to cadence_step({ runId, stepId, page?, transcript? }). ${statusExample}`,
      );
    if (key === "continuation")
      throw Error(
        `continuation: continuation details are already inlined in cadence_status. ${statusExample}`,
      );
    if (key === "design")
      throw Error(
        `design: active design is already included in cadence_status. ${statusExample}`,
      );
    throw Error(`cadence_status.${key.slice(0, 64)}: unknown field; omit it`);
  }
  const value = raw.runId;
  if (isEmptyPlaceholder(value)) return {};
  if (typeof value !== "string")
    throw Error(`runId: expected a recorded UUID string. ${statusExample}`);
  try {
    return { runId: decodeId(value) };
  } catch {
    throw Error(
      `runId: use a recorded UUID or omit for current run. ${statusExample}`,
    );
  }
}

/** Unified aliases preserved for compatibility with existing imports. */
export const browserStatusToolInput = statusToolInput;
export const nativeStatusToolInput = statusToolInput;

/** Single-purpose step reader validator for both WebUI and Pi CLI:
 * `{ runId, stepId, page?, transcript? }` with 1-based page pagination and no
 * manual `offset`/`digest` cursors. */
export function stepToolInput(input: unknown): {
  runId: string;
  stepId: string;
  page?: number;
  transcript?: true;
} {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error(`cadence_step: expected an object. ${stepExample}`);
  const raw = closed(input, Object.keys(input));
  const allowed = ["runId", "stepId", "page", "transcript"];
  for (const key of Object.keys(raw)) {
    if (key === "offset" || key === "digest")
      throw Error(
        `${key}: manual offset/digest cursors are removed; use 1-based page (defaults to 1). ${stepExample}`,
      );
    if (!allowed.includes(key))
      throw Error(`cadence_step.${key.slice(0, 64)}: unknown field; omit it`);
  }
  if (isEmptyPlaceholder(raw.runId) && isEmptyPlaceholder(raw.stepId))
    throw Error(`runId/stepId: missing step identity. ${stepExample}`);
  if (isEmptyPlaceholder(raw.runId))
    throw Error(`runId: missing recorded workflow run UUID. ${stepExample}`);
  if (typeof raw.runId !== "string")
    throw Error(`runId: expected a recorded UUID string. ${stepExample}`);
  let runId: string;
  try {
    runId = decodeId(raw.runId);
  } catch {
    throw Error(`runId: use a recorded UUID. ${stepExample}`);
  }
  if (isEmptyPlaceholder(raw.stepId))
    throw Error(`stepId: missing recorded step ID. ${stepExample}`);
  if (typeof raw.stepId !== "string" || raw.stepId.length > 160)
    throw Error(`stepId: use the recorded step ID. ${stepExample}`);
  const out: {
    runId: string;
    stepId: string;
    page?: number;
    transcript?: true;
  } = { runId, stepId: raw.stepId };
  if (!isEmptyPlaceholder(raw.page)) {
    if (
      typeof raw.page !== "number" ||
      !Number.isSafeInteger(raw.page) ||
      raw.page < 1
    )
      throw Error(`page: expected a 1-based positive integer. ${stepExample}`);
    out.page = raw.page;
  }
  if (!isEmptyPlaceholder(raw.transcript)) {
    if (raw.transcript !== true)
      throw Error(`transcript: use true or omit it. ${stepExample}`);
    out.transcript = true;
  }
  return out;
}

export const LOOP_NOTICE =
  "Cadence stopped repeated invalid coordinator calls. No workflow was replayed.";

const invalidInput = "Invalid coordinator input:";
const validation = "Validation failed for tool ";
const malformed = "Invalid arguments for tool ";
const diagnosticFields = new Set(
  [
    "plan goal spec design decisions acceptance assumptions areas documents investigations parallel continueFrom delivery acceptanceKind policy installs",
    "limits maxWaves maxParallel maxTaskRetries maxWaveRetries maxScopeViolations maxVerifierRepairs maxBudgetUsd",
    "outcomes conditions result kind forQuestions setup build links path source placement outputs refreshes checks baselineChecks command tier name timeoutMs scope exclusive resourceLock outputAssertions mustMatch mustNotMatch",
    "questions options recommended reason question option label id cost when agreement outcome",
    "roots checkout investigation match section proposal continuation runId stepId offset digest before page transcript",
  ].flatMap((group) => group.split(" ")),
);

function correction(field: string) {
  if (field.endsWith(".timeoutMs"))
    return "use 100–2147483647 ms or omit for no timeout";
  if (field.endsWith(".command")) return "provide a valid command string";
  if (
    field === "installs" ||
    field === "policy.installs" ||
    field === "parallel"
  )
    return "expected a boolean";
  if (field === "agreement" || field.endsWith(".outcome"))
    return "omit this field; use cadence_deliver after choices are submitted";
  if (field.includes(".forQuestions"))
    return "reference the submitted questions";
  if (field === "runId/stepId") return "provide both IDs for a step";
  if (field === "stepId")
    return "use cadence_step({ runId, stepId }) for step details or transcripts";
  if (field === "offset" || field === "digest")
    return "omit offset/digest; use cadence_step with 1-based page";
  if (field === "page") return "use a 1-based positive integer";
  if (field === "limits.maxBudgetUsd")
    return `use a positive number up to ${EPIC_LIMIT_BOUNDS.maxBudgetUsd.max} USD, or omit/0 for no cap`;
  if (field === "limits.maxWaves")
    return `use an integer between ${EPIC_LIMIT_BOUNDS.maxWaves.min} and ${EPIC_LIMIT_BOUNDS.maxWaves.max}`;
  if (field === "limits.maxParallel")
    return `use an integer between ${EPIC_LIMIT_BOUNDS.maxParallel.min} and ${EPIC_LIMIT_BOUNDS.maxParallel.max}`;
  if (
    field === "limits.maxTaskRetries" ||
    field === "limits.maxWaveRetries" ||
    field === "limits.maxScopeViolations" ||
    field === "limits.maxVerifierRepairs"
  )
    return "use an integer between 0 and 10";
  return "invalid input";
}

/** Project known field names only. Even a redacted error can quote private
 * values, unknown keys or the SDK's entire original argument document. */
export function summarizeCoordinatorFailure(
  tool: string,
  text: string,
  secrets: readonly string[] = [],
): string | undefined {
  if (!tool.startsWith("cadence_")) return;
  const name =
    /^cadence_(?:design|deliver|research|knowledge|status|step|cancel|model)$/u.test(
      tool,
    )
      ? tool
      : "Cadence tool";
  const summary = (reason: string) =>
    sanitizeText(`${name}: ${reason}`, secrets);
  if (text.startsWith(malformed)) return summary("malformed JSON arguments");
  let message: string;
  if (text.startsWith(validation))
    message = text.split("\n", 2)[1]?.replace(/^\s*-\s*/u, "") ?? "";
  else if (text.startsWith(invalidInput))
    message = text
      .slice(invalidInput.length)
      .trimStart()
      .replace(
        /^unchanged (?:invalid )?(?:cadence_\w+ arguments|design)\. /iu,
        "",
      );
  else return;
  const field = message
    .slice(0, 120)
    .split(":", 1)[0]
    .replace(/\.(\d+)\b/gu, "[$1]");
  if (
    !field ||
    !field
      .split(/[./]/u)
      .every((part) => diagnosticFields.has(part.replace(/\[\d{1,3}\]$/u, "")))
  )
    return summary("invalid arguments");
  return summary(`${field}: ${correction(field)}`);
}
export const loopNotice = (reason?: string) =>
  reason ? `${LOOP_NOTICE} ${reason}` : LOOP_NOTICE;

/** Failure hints must never replace or suppress the actual refusal. */
export function coordinatorArgumentKey(input: unknown) {
  try {
    return createHash("sha256")
      .update(canonicalJson(input, LIMITS.coordinatorBytes))
      .digest("hex");
  } catch {
    return undefined;
  }
}

function textDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isNonProgressRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as { refused?: unknown };
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.refused === "string" &&
      parsed.refused.length > 0
    );
  } catch {
    return false;
  }
}

function extractMessageToolCallArgs(
  assistantMessage?: unknown,
): Map<string, string> {
  const map = new Map<string, string>();
  if (
    !assistantMessage ||
    typeof assistantMessage !== "object" ||
    !("content" in assistantMessage)
  )
    return map;
  const content = (assistantMessage as { content?: unknown }).content;
  if (!Array.isArray(content)) return map;
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "toolCall" &&
      typeof (block as { id?: unknown }).id === "string"
    ) {
      const key = coordinatorArgumentKey(
        (block as { arguments?: unknown }).arguments,
      );
      if (key) map.set((block as { id: string }).id, key);
    }
  }
  return map;
}

/** Count rejected tool results at Pi's completed batch boundary. This also sees
 * pre-execution/schema errors, which never reach the tool_call extension.
 * Non-progress refusals (e.g. `refused: "unavailable"`) and duplicate
 * identical-argument zero-gain queries are transparent to stall counting: they
 * never clear `rejected` fingerprints or reset `stalls`. */
export class CoordinatorGuard {
  private stalls = 0;
  private invalid = 0;
  stopped = false;
  readonly continuable: boolean;
  private readonly rejected = new Map<string, string>();
  private readonly seenQueries = new Map<string, string>();
  private readonly callArgsById = new Map<string, string>();
  private readonly pendingArgs = new Map<string, string[]>();
  lastError?: string;

  constructor(options?: { continuable?: boolean }) {
    this.continuable = options?.continuable === true;
  }

  reset() {
    this.rejected.clear();
    this.seenQueries.clear();
    this.callArgsById.clear();
    this.pendingArgs.clear();
    this.lastError = undefined;
    this.invalid = this.stalls = 0;
    this.stopped = false;
  }

  /** Record arguments for an outbound tool call so `finish()` can detect
   * repeated identical-argument zero-gain queries reliably. */
  observeCall(name: string, args: unknown, callId?: string) {
    const key = coordinatorArgumentKey(args);
    if (!key) return;
    if (callId) {
      this.callArgsById.set(callId, key);
    } else {
      const queue = this.pendingArgs.get(name) ?? [];
      queue.push(key);
      this.pendingArgs.set(name, queue);
    }
  }

  /** Only fingerprints survive. Every attempt runs validation again. */
  prepare<T>(name: string, input: unknown, validate: (raw: unknown) => T): T {
    // Successful queries are never cached; only their argument fingerprint is
    // remembered for zero-gain repeat detection within the current user turn.
    try {
      const validated = validate(input);
      this.observeCall(name, validated);
      return validated;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "invalid arguments";
      let normalized = input;
      if (input && typeof input === "object" && !Array.isArray(input)) {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
          if (!isEmptyPlaceholder(v)) cleaned[k] = v;
        }
        if (Object.keys(cleaned).length) normalized = cleaned;
      }
      return this.reject(name, normalized, message);
    }
  }

  reject(name: string, input: unknown, message: string): never {
    const key = coordinatorArgumentKey(input);
    const repeated = key && this.rejected.get(name) === key;
    if (key) this.rejected.set(name, key);
    throw Error(
      `${invalidInput} ${repeated ? `unchanged ${name} arguments. ` : ""}${message}`,
    );
  }

  bind(agent: AgentSession["agent"], stop: () => void) {
    const previous = agent.finishTurn;
    agent.finishTurn = async (turn, signal) => {
      const decision = await previous?.(turn, signal);
      if (
        !signal?.aborted &&
        turn.message.stopReason === "toolUse" &&
        this.finish(turn.toolResults, turn.message)
      ) {
        stop();
        return { action: "end" };
      }
      return decision ?? undefined;
    };
  }

  finish(
    results: readonly {
      toolName: string;
      toolCallId?: string;
      args?: unknown;
      isError: boolean;
      content: readonly { type: string; text?: string }[];
    }[],
    assistantMessage?: unknown,
  ) {
    if (!results.length) return false;
    const messageArgs = extractMessageToolCallArgs(assistantMessage);
    let invalidErrors = 0;
    let progress = 0;

    try {
      for (const result of results) {
        const text = result.content.find((b) => b.type === "text")?.text ?? "";
        if (result.isError) {
          const reason = summarizeCoordinatorFailure(result.toolName, text);
          if (reason) {
            this.lastError = reason;
            invalidErrors++;
          }
          // Non-validation errors (e.g. unavailable/stale/conflict) are
          // transparent: they neither reset stalls nor clear rejected keys.
          continue;
        }
        // Structured non-progress refusals (e.g. { refused: "unavailable" })
        // are transparent to stall counting and must never reset stalls or
        // wipe rejected argument fingerprints.
        if (isNonProgressRefusal(text)) continue;

        const argKey =
          (result.toolCallId
            ? (this.callArgsById.get(result.toolCallId) ??
              messageArgs.get(result.toolCallId))
            : undefined) ??
          (result.args !== undefined
            ? coordinatorArgumentKey(result.args)
            : undefined) ??
          this.pendingArgs.get(result.toolName)?.shift();

        const resultHash = textDigest(text);
        const queryKey =
          argKey !== undefined ? `${result.toolName}:${argKey}` : undefined;
        if (
          queryKey !== undefined &&
          !MUTATING_COORDINATOR_TOOLS.has(result.toolName) &&
          this.seenQueries.get(queryKey) === resultHash
        ) {
          // Identical-argument zero-gain repeat query: transparent!
          continue;
        }

        progress++;
        this.rejected.delete(result.toolName);
        if (MUTATING_COORDINATOR_TOOLS.has(result.toolName)) {
          this.seenQueries.clear();
        } else if (queryKey !== undefined) {
          if (this.seenQueries.size >= MAX_SEEN_QUERIES) {
            const oldest = this.seenQueries.keys().next().value;
            if (oldest !== undefined) this.seenQueries.delete(oldest);
          }
          this.seenQueries.set(queryKey, resultHash);
        }
      }
    } finally {
      this.callArgsById.clear();
      this.pendingArgs.clear();
    }

    if (progress > 0) this.stalls = 0;
    else if (invalidErrors > 0) this.stalls += 1;
    // Turns containing only transparent results leave `stalls` and `rejected` untouched.
    this.invalid += invalidErrors;
    this.stopped = this.stalls >= 3 || this.invalid >= 8;
    return this.stopped;
  }
}
