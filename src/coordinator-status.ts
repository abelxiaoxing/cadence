/** Model-only conveniences. No defaults from this file apply to executable plans. */
import { createHash } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { canonicalJson, closed, decodeId, LIMITS } from "./worker-public.ts";

const example =
  'Use {} for progress, {"proposal":true} for the plan, or {"runId":"<uuid>","stepId":"<id>"} for a result.';
const browserKeys = ["proposal", "runId", "stepId", "offset", "digest"];
const nativeKeys = [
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
    if (["proposal", "design", "transcript"].includes(key)) {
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
  return raw;
}

export function browserStatusToolInput(input: unknown) {
  const args = fields(input, browserKeys);
  if (args.proposal && (args.runId || args.stepId))
    throw Error(`proposal: cannot combine with result IDs. ${example}`);
  if (
    !args.proposal &&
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
    if ((args.stepId as string).length > 160)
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

/** Count rejected tool results at Pi's completed batch boundary. This also sees
 * pre-execution/schema errors, which never reach the tool_call extension. */
export class CoordinatorGuard {
  private stalls = 0;
  private invalid = 0;
  stopped = false;
  private readonly rejected = new Map<string, string>();
  reset() {
    this.rejected.clear();
    this.invalid = this.stalls = 0;
    this.stopped = false;
  }
  /** Only stateless local validators qualify for memoization. No result or
   * authorization (including Owner cursor recovery) ever comes from here. */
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
      let key: string;
      try {
        key = createHash("sha256")
          .update(canonicalJson([name, normalized], LIMITS.coordinatorBytes))
          .digest("hex");
      } catch {
        throw Error(`Invalid coordinator input: ${message}`);
      }
      const prior = this.rejected.get(key);
      if (prior)
        throw Error(
          `Invalid coordinator input: unchanged ${name} arguments. ${prior}`,
        );
      if (this.rejected.size >= 8) {
        const oldest = this.rejected.keys().next();
        if (!oldest.done) this.rejected.delete(oldest.value);
      }
      this.rejected.set(key, message);
      throw Error(`Invalid coordinator input: ${message}`);
    }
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
      if (!result.isError || !result.toolName.startsWith("cadence_")) continue;
      const text = result.content.find((b) => b.type === "text")?.text ?? "";
      if (
        text.startsWith("Invalid coordinator input:") ||
        text.startsWith("Validation failed for tool ")
      )
        errors++;
    }
    this.stalls = errors === results.length ? this.stalls + 1 : 0;
    this.invalid += errors;
    this.stopped = this.stalls >= 3 || this.invalid >= 8;
    return this.stopped;
  }
}
