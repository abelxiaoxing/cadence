/** Model-only conveniences. No defaults from this file apply to executable plans. */
import { createHash } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { canonicalJson, closed, decodeId, LIMITS } from "./worker-public.ts";
import { sanitizeText } from "./worker-redaction.ts";

const example =
  'Use {} for progress, {"proposal":true} for the plan, or {"runId":"<uuid>","stepId":"<id>"} for a result.';
const browserKeys = [
  "continuation",
  "proposal",
  "runId",
  "stepId",
  "offset",
  "digest",
];
const nativeKeys = [
  "continuation",
  "proposal",
  "design",
  "runId",
  "stepId",
  "before",
  "transcript",
  "page",
];
function fields(input: unknown, allowed: readonly string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error("cadence_status: expected an object");
  const raw = closed(input, Object.keys(input));
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key))
      throw Error(`cadence_status.${key.slice(0, 64)}: unknown field; omit it`);
    const value = raw[key];
    if (value == null) {
      delete raw[key];
      continue;
    }
    if (["proposal", "design", "transcript", "continuation"].includes(key)) {
      if (typeof value !== "boolean")
        throw Error(`${key}: use true or omit it`);
      if (!value) delete raw[key];
    } else if (["before", "offset", "page"].includes(key)) {
      if (
        !Number.isSafeInteger(value) ||
        (key !== "offset" && (value as number) < 0)
      )
        throw Error(`${key}: expected a nonnegative integer`);
    } else {
      if (typeof value !== "string") throw Error(`${key}: expected a string`);
      if (value === "") delete raw[key];
    }
  }
  if (raw.offset === 0 && raw.digest === undefined) delete raw.offset;
  if (raw.before === 0) delete raw.before;
  if (raw.page === 0) delete raw.page;
  if (raw.continuation && (!raw.runId || Object.keys(raw).length !== 2))
    throw Error("continuation: use only with a recorded runId");
  return raw;
}

export function browserStatusToolInput(input: unknown) {
  const args = fields(input, browserKeys);
  if (args.proposal && (args.runId || args.stepId))
    throw Error(`proposal: cannot combine with result IDs. ${example}`);
  if (
    !args.proposal &&
    !args.continuation &&
    Object.keys(args).length &&
    (!args.runId || !args.stepId)
  )
    throw Error(
      `${args.runId ? "stepId" : "runId/stepId"}: missing result identity. ${example}`,
    );
  if (args.runId) {
    try {
      decodeId(args.runId);
    } catch {
      throw Error(`runId: use a recorded UUID. ${example}`);
    }
    if (args.stepId && (args.stepId as string).length > 160)
      throw Error(`stepId: use the recorded step. ${example}`);
  }
  // Cursor binding and a repeated invalid cursor's fresh first page belong to the owner.
  return args;
}

export function nativeStatusToolInput(input: unknown) {
  const args = fields(input, nativeKeys);
  if ((args.design || args.proposal) && Object.keys(args).length !== 1)
    throw Error('proposal/design: choose one view, e.g. {"design":true}');
  if (args.transcript && !args.stepId)
    throw Error("stepId: required for transcript");
  if (args.page && !args.transcript)
    throw Error("page: use only with transcript: true");
  if (args.before && args.stepId)
    throw Error("before: use only to page the run");
  if (args.runId)
    try {
      decodeId(args.runId);
    } catch {
      throw Error("runId: use a recorded UUID or omit for current run");
    }
  return args as {
    continuation?: boolean;
    proposal?: boolean;
    design?: boolean;
    runId?: string;
    stepId?: string;
    before?: number;
    transcript?: boolean;
    page?: number;
  };
}

export const LOOP_NOTICE =
  "Cadence stopped repeated invalid coordinator calls. No workflow was replayed.";

const invalidInput = "Invalid coordinator input:";
const validation = "Validation failed for tool ";
const malformed = "Invalid arguments for tool ";
const diagnosticFields = new Set(
  [
    "plan goal design decisions acceptance assumptions areas documents investigations parallel continueFrom amendment defect changes oldText newText evidence preservation delivery acceptanceKind policy installs",
    "outcomes conditions result kind forQuestions setup build links path source placement outputs refreshes checks baselineChecks command tier name timeoutMs",
    "questions options recommended reason question option label id cost when agreement outcome",
    "roots checkout investigation match section proposal continuation runId stepId offset digest before page transcript",
  ].flatMap((group) => group.split(" ")),
);

function correction(field: string) {
  if (field.endsWith(".timeoutMs"))
    return "use 100–2147483647 ms or omit for no timeout";
  if (field.endsWith(".command")) return "provide a valid command string";
  if (field === "policy.installs" || field === "parallel")
    return "expected a boolean";
  if (field === "agreement" || field.endsWith(".outcome"))
    return "omit this field; use cadence_plan after choices are submitted";
  if (field.includes(".forQuestions"))
    return "reference the submitted questions";
  if (field === "runId/stepId") return "provide both IDs for a result";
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
    /^cadence_(?:design|plan|research|knowledge|status|start|cancel|model)$/u.test(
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

/** Count rejected tool results at Pi's completed batch boundary. This also sees
 * pre-execution/schema errors, which never reach the tool_call extension. */
export class CoordinatorGuard {
  private stalls = 0;
  private invalid = 0;
  stopped = false;
  private readonly rejected = new Map<string, string>();
  lastError?: string;
  reset() {
    this.rejected.clear();
    this.lastError = undefined;
    this.invalid = this.stalls = 0;
    this.stopped = false;
  }
  /** Only fingerprints survive. Every attempt runs validation again. */
  prepare<T>(name: string, input: unknown, validate: (raw: unknown) => T): T {
    // Successful queries are never cached or hashed.
    try {
      return validate(input);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "invalid arguments";
      let normalized = input;
      try {
        if (validate === browserStatusToolInput)
          normalized = fields(input, browserKeys);
        if (validate === nativeStatusToolInput)
          normalized = fields(input, nativeKeys);
      } catch {
        /* A malformed field is part of the exact rejected input. */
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
        this.finish(turn.toolResults)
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
      isError: boolean;
      content: readonly { type: string; text?: string }[];
    }[],
  ) {
    if (!results.length) return false;
    let errors = 0;
    for (const result of results) {
      if (!result.isError) {
        this.rejected.delete(result.toolName);
        continue;
      }
      const text = result.content.find((b) => b.type === "text")?.text ?? "";
      const reason = summarizeCoordinatorFailure(result.toolName, text);
      if (reason) {
        this.lastError = reason;
        errors++;
      }
    }
    this.stalls = errors === results.length ? this.stalls + 1 : 0;
    this.invalid += errors;
    this.stopped = this.stalls >= 3 || this.invalid >= 8;
    return this.stopped;
  }
}
