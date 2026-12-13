/** Messages a browser sends into a running conversation turn, handed over by
 * the owner on the worker's private IPC channel. A steer goes to Pi at once,
 * which delivers it at its next opportunity; every other message waits here
 * and becomes the next prompt once the reply has ended normally. Nothing here
 * outlives the worker, and a message is identified by the order Pi was given
 * it in, never by its text. */
import { createHash } from "node:crypto";
import {
  closed,
  decodeId,
  decodeMessageRef,
  LIMITS,
  MAX_USER_INPUT_TEXT_CHARS,
  messageText,
  text,
} from "./worker-public.ts";
import { own } from "./worker-redaction.ts";

export function verifiedMessage(body: unknown, descriptor: unknown) {
  const ref = decodeMessageRef(descriptor);
  const value = messageText(body);
  if (
    Buffer.byteLength(value) !== ref.bytes ||
    createHash("sha256").update(value).digest("hex") !== ref.sha256
  )
    throw new Error("Invalid message payload");
  return value;
}

export interface ConversationInputEntry {
  id: string;
  text: string;
}

export interface ConversationInputChannel {
  on(event: "message", listener: (message: unknown) => void): unknown;
  removeListener(
    event: "message",
    listener: (message: unknown) => void,
  ): unknown;
  send(
    message: { kind: "input-cancel"; id: string; removed: boolean },
    callback: () => void,
  ): unknown;
}

export interface ConversationInputSession {
  readonly isStreaming: boolean;
  clearQueue(): void;
  prompt(
    text: string,
    options: {
      streamingBehavior: "steer";
      expandPromptTemplates: false;
      preflightResult: (value: unknown) => void;
    },
  ): Promise<unknown>;
}

/** Whether the reply an `agent_end` closes failed or was aborted; an event
 * that cannot be read counts as failed. */
function unsuccessful(event: unknown): boolean {
  try {
    const messages = own(event, "messages");
    if (!Array.isArray(messages)) return true;
    for (let i = messages.length - 1; i >= 0; i--)
      if (own(messages[i], "role") === "assistant") {
        const stopReason = own(messages[i], "stopReason");
        return stopReason === "error" || stopReason === "aborted";
      }
    return false;
  } catch {
    return true;
  }
}

/** `fail(category)` reports a broken channel or sequence; the caller aborts. */
export function conversationInputs(
  channel: ConversationInputChannel,
  session: ConversationInputSession,
  fail: (category: string) => void,
) {
  /** Handed to Pi as steers, in the order it delivers them. */
  const steering: ConversationInputEntry[] = [];
  /** Not handed to Pi: each becomes a prompt of its own, oldest first. */
  const waiting: ConversationInputEntry[] = [];
  const known = new Set<string>();
  let open = true;
  /** A reply's request failed for good: no steer until another one starts. */
  let held = false;
  const recall = () => {
    if (!steering.length) return;
    session.clearQueue();
    waiting.unshift(...steering.splice(0));
  };
  const steer = (input: ConversationInputEntry) => {
    // Listed before Pi has it, so its delivery always finds it here.
    steering.push(input);
    let disposition: unknown;
    session
      .prompt(input.text, {
        streamingBehavior: "steer",
        expandPromptTemplates: false,
        preflightResult: (value) => {
          disposition = value;
          // Pi takes a steer only into a running reply; anything else is
          // work this worker did not sequence.
          if (value !== "queued") fail("input-not-queued");
        },
      })
      .then(
        () => {
          if (disposition === undefined) fail("input-not-queued");
        },
        () => {
          // Pi took nothing (it is compacting, for one): the message waits.
          const at = steering.indexOf(input);
          if (at < 0) return;
          steering.splice(at, 1);
          if (open) waiting.push(input);
        },
      );
  };
  let partial: { id: string; text: string } | undefined;
  const receive = (message: unknown) => {
    // Credential and coordinator replies share this channel.
    const kind =
      message && typeof message === "object"
        ? (message as { kind?: unknown }).kind
        : undefined;
    if (kind !== "input" && kind !== "input-cancel" && kind !== "input-part")
      return;
    try {
      if (kind === "input-part") {
        const row = closed(message, ["kind", "id", "offset", "data"]);
        const id = decodeId(row.id);
        const data = text(row.data, LIMITS.workerRequestBytes);
        partial ??= { id, text: "" };
        if (
          !data.length ||
          known.has(id) ||
          partial.id !== id ||
          partial.text.length !== row.offset ||
          partial.text.length + data.length > 2 * MAX_USER_INPUT_TEXT_CHARS
        )
          throw new Error("Invalid input part");
        partial.text += data;
        return;
      }
      if (kind === "input-cancel") {
        const id = decodeId(closed(message, ["kind", "id"]).id);
        const at = waiting.findIndex((input) => input.id === id);
        if (at >= 0) waiting.splice(at, 1);
        channel.send({ kind, id, removed: at >= 0 }, () => {});
        return;
      }
      const row = closed(message, [
        "kind",
        "id",
        "mode",
        "text",
        ...(partial ? ["ref"] : []),
      ]);
      const id = decodeId(row.id);
      if ((row.mode !== "steer" && row.mode !== "queue") || known.has(id))
        throw new Error("Invalid input");
      let body = text(row.text, LIMITS.workerRequestBytes);
      if (partial) {
        body = verifiedMessage(partial.text, row.ref);
        if (row.text !== "" || partial.id !== id)
          throw new Error("Invalid input identity");
        partial = undefined;
      }
      const input: ConversationInputEntry = {
        id,
        text: messageText(body, true),
      };
      known.add(input.id);
      // The reply is ending or has failed: the owner records it undelivered.
      if (!open) return;
      if (row.mode === "steer" && !held && session.isStreaming) steer(input);
      else waiting.push(input);
    } catch {
      fail("invalid-input");
    }
  };
  channel.on("message", receive);
  return {
    /** Pi's own events, as `session.subscribe` reports them. A reply that
     * failed for good must not continue into the steers Pi still holds: they
     * come back to wait, and whether anything further is delivered is decided
     * when the prompt returns (Pi may yet recover by compacting). */
    event(event: { type?: unknown; willRetry?: unknown }) {
      if (event.type === "agent_start") held = false;
      else if (
        event.type === "agent_end" &&
        event.willRetry !== true &&
        unsuccessful(event)
      ) {
        held = true;
        recall();
      }
    },
    /** The input whose message Pi has just delivered into the running reply. */
    delivered(): ConversationInputEntry | undefined {
      return steering.shift();
    },
    /** After a reply ended normally: the message to prompt with next. A steer
     * Pi never looked at again waits first. Without one the turn is over and
     * nothing further is taken. */
    next(): ConversationInputEntry | undefined {
      if (!open) return undefined;
      recall();
      const input = waiting.shift();
      if (!input) open = false;
      return input;
    },
    /** The turn failed or is being stopped: nothing further is handed to Pi
     * or prompted. A steer Pi had already taken from its queue may still be
     * written before the reply aborts, so the steers keep their order here
     * and that message is still marked as its own. */
    stop() {
      open = false;
      waiting.length = 0;
      if (steering.length) session.clearQueue();
    },
    close() {
      open = false;
      channel.removeListener("message", receive);
    },
  };
}
