/** Idempotency for explicitly named Engineer extension tools, including Pi's
 * dynamic and nested calls. Never infer an operation from its prompt or output. */
import { createHash } from "node:crypto";
import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolExecutionEndEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import type { RouteCheck } from "./route-session.ts";
import { own } from "./worker-redaction.ts";
import type { WorkerToolkit } from "./worker-toolkit.ts";

export interface GenerationOwner {
  check: RouteCheck;
  closed(): boolean;
}

const prefix = "generate_once_";
const block = (reason: string) => ({ block: true as const, reason });
const unavailable = "Generation unavailable; do not retry or change the key.";

export class GenerationClaims {
  private readonly calls = new Map<
    string,
    { name: string; parent?: string; input: object; ticket?: string }
  >();
  private reporting = false;
  private tail = Promise.resolve();

  private readonly pi: Pick<ExtensionAPI, "getAllTools">;
  private readonly toolkit: Pick<WorkerToolkit, "settled">;
  private readonly owner?: GenerationOwner;

  constructor(
    pi: Pick<ExtensionAPI, "getAllTools">,
    toolkit: Pick<WorkerToolkit, "settled">,
    owner?: GenerationOwner,
  ) {
    this.pi = pi;
    this.toolkit = toolkit;
    this.owner = owner;
  }

  // Only one outstanding request on the existing route-check channel. Join
  // each original response even for concurrent nested calls and batch results.
  private exchange(text: string, signal?: AbortSignal) {
    const request = this.tail.then(async () => {
      const stopped = () =>
        signal?.aborted || this.toolkit.settled() || this.owner?.closed();
      if (!this.owner || stopped()) return;
      const reply = await this.owner.check(text, signal).catch(() => undefined);
      if (!stopped() && reply?.generation) return reply;
    });
    this.tail = request.then(() => undefined);
    return request;
  }

  before(event: ToolCallEvent, signal?: AbortSignal) {
    if (this.owner && event.toolName === "cadence_report") {
      if (this.calls.size || this.reporting)
        return block("Wait for the current tool and report alone.");
      this.reporting = true;
    }
    if (event.toolName.startsWith(prefix)) return this.reserve(event, signal);
  }

  /** A marked name is not proof of an admitted invocation. */
  reservation(id: string, name: string) {
    const call = this.calls.get(id);
    if (call?.name === name && !this.owner?.closed()) return call.ticket;
  }

  private async reserve(event: ToolCallEvent, signal?: AbortSignal) {
    const {
      toolName: name,
      toolCallId: id,
      parentToolCallId: parent,
      input,
    } = event;
    if (
      !this.owner ||
      typeof id !== "string" ||
      !id ||
      this.reporting ||
      this.calls.has(id)
    )
      return block(unavailable);
    // Pi validates before tool_call. Require explicit schema opt-in as well as
    // the actual argument; arbitrary extra input on a similarly named tool
    // must not serve as its original-operation identity.
    const schema = this.pi.getAllTools().find((t) => t.name === name)
      ?.parameters as
      | { required?: unknown; properties?: { cadenceKey?: { type?: unknown } } }
      | undefined;
    const key = own(input, "cadenceKey");
    if (
      name === prefix ||
      !Array.isArray(schema?.required) ||
      !schema.required.includes("cadenceKey") ||
      schema.properties?.cadenceKey?.type !== "string" ||
      typeof key !== "string" ||
      !key ||
      Buffer.byteLength(key) > 256 ||
      key !== key.trim() ||
      /[\p{Cc}\p{Cs}]/u.test(key)
    )
      return block(
        "Require a stable nonempty cadenceKey string (max 256 bytes) in the tool schema and input.",
      );
    const digest = createHash("sha256").update(key).digest("hex");
    this.calls.set(id, { name, parent, input });
    const ack = await this.exchange(`generation:reserve:${digest}`, signal);
    if (
      ack?.generation === "reserved" &&
      typeof ack.ticket === "string" &&
      /^[a-f0-9]{32}$/u.test(ack.ticket)
    ) {
      this.calls.get(id)!.ticket = ack.ticket;
      return;
    }
    this.calls.delete(id);
    return block(
      ack?.generation === "duplicate"
        ? "Generation already claimed in this run; outcome may be unknown. Inspect existing evidence or report blocked. Do not retry under a new key."
        : unavailable,
    );
  }

  after(event: ToolResultEvent | ToolExecutionEndEvent, signal?: AbortSignal) {
    if (event.type === "tool_result" && event.toolName === "cadence_report")
      this.reporting = false;
    if (!this.calls.size) return;
    const call = this.calls.get(event.toolCallId);
    if (
      !call?.ticket ||
      call.name !== event.toolName ||
      call.parent !== event.parentToolCallId ||
      typeof event.isError !== "boolean"
    )
      return;
    // A nested caller can abort its own signal during reservation. Pi skips
    // execute and tool_result, emitting only an error end without duration.
    // Retire that ticket, never infer an execution outcome from the ID.
    if (event.type === "tool_execution_end") {
      if (!call.parent || !event.isError || event.durationMs !== undefined)
        return;
    } else if (call.input !== event.input) return;
    const ticket = call.ticket;
    call.ticket = undefined;
    const status =
      event.type === "tool_execution_end"
        ? "unknown"
        : event.isError
          ? "failed"
          : "succeeded";
    return this.exchange(`generation:${status}:${ticket}`, signal).then(() => {
      this.calls.delete(event.toolCallId);
    });
  }
}
