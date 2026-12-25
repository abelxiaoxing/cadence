/** A workflow subagent's turn retained from its worker's capture frames, with
 * the same split-secret sanitizer as task capture. The whole turn is one
 * bounded record; exceeding it throws so the caller can mark the transcript. */
import { diagnosticText } from "../verification-diagnostics.ts";
import type { CaptureFrame, DetailDescriptor } from "../worker-public.ts";
import { DetailSanitizer, sanitizeText } from "../worker-redaction.ts";
import { ContractError, canonicalJson } from "./contracts/core.ts";
import type { ChatItem, ChatTurn } from "./contracts/workbench.ts";

const TURN_BYTES = 384 * 1024;
/** Decode only a complete sanitized SDK result, never fragments of its wire JSON. */
export function toolText(value: string) {
  try {
    const result = JSON.parse(value);
    if (Array.isArray(result?.content))
      return result.content
        .filter(
          (b: { type?: string; text?: unknown }) =>
            b?.type === "text" && typeof b.text === "string",
        )
        .map((b: { text: string }) => b.text)
        .join("\n\n");
  } catch {
    /* A bounded projection may not be a full envelope. */
  }
  return value;
}
const OMITTED_FLAG = {
  "hidden-thinking": "thinking",
  binary: "media",
  unsupported: "other",
} as const satisfies Record<string, keyof ChatTurn["omitted"]>;

const sanitizeRetry = (
  progress: NonNullable<ChatTurn["retry"]>,
  secrets: readonly string[],
): NonNullable<ChatTurn["retry"]> => ({
  ...progress,
  ...(progress.reason !== undefined
    ? { reason: sanitizeText(progress.reason, secrets) }
    : {}),
});

export class TurnCapture {
  // Encoded sizes are kept beside each growing text: rescanning a long stream
  // on every chunk made capture quadratic and stalled the owner's reads.
  private readonly details = new Map<
    string,
    {
      descriptor: DetailDescriptor;
      sanitizer: DetailSanitizer;
      text: string;
      bytes: number;
    }
  >();
  private readonly messageText = new Map<
    string,
    { messageId: string; text: string; bytes: number }
  >();
  private readonly itemEncoded = new Map<
    string,
    { text: number; name: number; args: number }
  >();
  private estimatedBytes = 1024;
  constructor(
    private readonly turn: ChatTurn,
    private readonly save: () => void,
    private readonly secrets: () => readonly string[],
    private readonly mode: "preview" | "verbatim" = "verbatim",
  ) {
    this.recomputeEstimate();
  }
  get bytes() {
    return this.estimatedBytes;
  }
  /** Recompute conservative JSON byte estimate after external compaction of turn.items. */
  recomputeEstimate(): void {
    this.itemEncoded.clear();
    let total = 1024;
    for (const item of this.turn.items) {
      const entry = {
        text: Buffer.byteLength(JSON.stringify(item.text)),
        name: Buffer.byteLength(JSON.stringify(item.name)),
        args: Buffer.byteLength(JSON.stringify(item.args)),
      };
      this.itemEncoded.set(item.id, entry);
      total += 160 + entry.text + entry.name + entry.args;
    }
    this.estimatedBytes = total;
  }
  private verifyBound(limit: number): void {
    canonicalJson(this.turn, limit);
  }
  private item(id: string, role: ChatItem["role"]): ChatItem {
    let item = this.turn.items.find((i) => i.id === id);
    if (!item) {
      if (this.turn.items.length >= 256) throw new ContractError("capacity");
      item = { id, role, text: "", name: "", args: "", error: false };
      this.turn.items.push(item);
      this.itemEncoded.set(id, { text: 2, name: 2, args: 2 });
      this.estimatedBytes += 166;
      try {
        if (this.estimatedBytes > TURN_BYTES - 8192)
          this.verifyBound(TURN_BYTES - 2048);
      } catch (error) {
        this.turn.items.pop();
        this.itemEncoded.delete(id);
        this.estimatedBytes -= 166;
        this.turn.notice = "Conversation capture limit exceeded.";
        throw error;
      }
    }
    return item;
  }
  private update(
    item: ChatItem,
    field: "text" | "name" | "args",
    value: string,
    maximum: number,
    bytes = Buffer.byteLength(value),
  ): void {
    if (this.mode === "preview" && field !== "name") {
      const limit =
        field === "args"
          ? 1024
          : item.role === "tool" && item.state !== "completed"
            ? 4096
            : 2048;
      if (bytes > limit) {
        value = diagnosticText(value, limit);
        bytes = Buffer.byteLength(value);
        this.turn.omitted.other = true;
      }
    }
    const before = item[field];
    const tracked = this.itemEncoded.get(item.id);
    const prevEncoded = tracked
      ? tracked[field]
      : Buffer.byteLength(JSON.stringify(before));
    const nextEncoded = Buffer.byteLength(JSON.stringify(value));
    // Reject before mutating so the rollback below only undoes an applied
    // increment; a field-capacity refusal must never drift estimatedBytes.
    if (bytes > maximum) {
      this.turn.notice = "Conversation capture limit exceeded.";
      throw new ContractError("capacity");
    }
    try {
      item[field] = value;
      if (tracked) tracked[field] = nextEncoded;
      this.estimatedBytes += nextEncoded - prevEncoded;
      if (this.estimatedBytes > TURN_BYTES - 8192)
        this.verifyBound(TURN_BYTES - 2048);
    } catch (error) {
      item[field] = before;
      if (tracked) tracked[field] = prevEncoded;
      this.estimatedBytes -= nextEncoded - prevEncoded;
      this.turn.notice = "Conversation capture limit exceeded.";
      throw error;
    }
  }
  accept(frame: CaptureFrame): void {
    const e = frame.event;
    let needsBoundCheck = false;
    if (e.kind === "detail-begin") {
      if (
        e.descriptor.owner.kind === "context" ||
        e.descriptor.owner.kind === "handoff"
      )
        return;
      if (this.details.size >= 64) throw new ContractError("capacity");
      this.details.set(e.detailId, {
        descriptor: e.descriptor,
        sanitizer: new DetailSanitizer(e.descriptor.encoding, this.secrets()),
        text: "",
        bytes: 0,
      });
    } else if (e.kind === "detail-chunk" || e.kind === "detail-end") {
      const d = this.details.get(e.detailId);
      if (!d) return;
      const added =
        e.kind === "detail-chunk"
          ? d.sanitizer.write(e.text)
          : d.sanitizer.end();
      if (d.bytes <= 256 * 1024) {
        d.text += added;
        d.bytes += Buffer.byteLength(added);
      }
      if (d.bytes > 256 * 1024) {
        if (this.mode === "verbatim") throw new ContractError("capacity");
        d.text = diagnosticText(d.text, 4096);
        d.bytes = Buffer.byteLength(d.text);
        this.turn.omitted.other = true;
      }
      const o = d.descriptor.owner;
      if (o.kind === "message") {
        const role = this.turn.items.find((i) => i.id === o.messageId)?.role;
        if (role === "assistant" && o.stage === "stream") {
          this.messageText.set(o.blockId, {
            messageId: o.messageId,
            text: d.text,
            bytes: d.bytes,
          });
          const blocks = [...this.messageText.values()].filter(
            (block) => block.messageId === o.messageId,
          );
          this.update(
            this.item(o.messageId, "assistant"),
            "text",
            blocks.map((block) => block.text).join(""),
            256 * 1024,
            blocks.reduce((size, block) => size + block.bytes, 0),
          );
        }
      } else if (o.kind === "message-final") {
        const item = this.turn.items.find((i) => i.id === o.messageId);
        if (item?.role === "assistant")
          this.update(item, "text", d.text, 256 * 1024, d.bytes);
      } else if (
        o.kind === "tool" &&
        (this.mode === "verbatim" || e.kind === "detail-end")
      ) {
        const item = this.item(o.callId, "tool");
        if (o.stage === "execution-arguments" || o.stage === "arguments-final")
          this.update(item, "args", d.text, 64 * 1024, d.bytes);
        if (o.stage === "result" || o.stage === "update-snapshot") {
          const text =
            this.mode === "preview" &&
            d.descriptor.encoding === "canonical-json"
              ? toolText(d.text)
              : d.text;
          this.update(
            item,
            "text",
            this.mode === "preview" && o.stage === "update-snapshot"
              ? diagnosticText(text, 2048)
              : text,
            256 * 1024,
          );
        }
      }
      if (e.kind === "detail-end") this.details.delete(e.detailId);
    } else if (e.kind === "message-start" && e.role === "assistant") {
      this.item(e.messageId, "assistant");
    } else if (
      e.kind === "call-declaration" ||
      e.kind === "tool-start" ||
      e.kind === "tool-end"
    ) {
      const item = this.item(e.callId, "tool");
      this.update(item, "name", sanitizeText(e.name, this.secrets()), 128);
      // A draft can end without executing anything. Only the matching SDK
      // execution events can replace this neutral state with a real outcome.
      if (e.kind === "call-declaration") item.state = "unavailable";
      else if (e.kind === "tool-start") item.state = "running";
      else {
        if (e.durationMs !== undefined) item.durationMs = e.durationMs;
        item.state = e.isError ? "failed" : "completed";
        item.error = e.isError;
        if (this.mode === "preview")
          this.update(item, "text", item.text, 256 * 1024);
      }
    } else if (e.kind === "message-end") {
      const item = this.turn.items.find(
        (i) => i.id === e.messageId && i.role === "assistant",
      );
      if (item)
        item.error = ["error", "aborted", "length"].includes(e.stopReason);
    } else if (e.kind === "model-activity") {
      this.turn.request = e.request;
    } else if (e.kind === "model-retry") {
      if (e.progress)
        this.turn.retry = sanitizeRetry(e.progress, this.secrets());
      else delete this.turn.retry;
      needsBoundCheck = true;
    } else if (e.kind === "worker-failure") {
      delete this.turn.retry;
      this.turn.notice = `worker-failure: ${e.code}`;
      needsBoundCheck = true;
    } else if (
      e.kind === "omitted-block" &&
      e.block.owner.kind !== "context" &&
      e.block.owner.kind !== "handoff"
    ) {
      // A flag, not a notice line: it must never displace a failure reason.
      this.turn.omitted[OMITTED_FLAG[e.block.reason]] = true;
    }
    if (
      [...this.details.values()].reduce(
        (size, detail) => size + detail.bytes + detail.sanitizer.retainedBytes,
        0,
      ) > TURN_BYTES
    )
      throw new ContractError("capacity");
    const shouldSave = [
      "message-end",
      "tool-start",
      "tool-update",
      "tool-end",
      "model-activity",
      "model-retry",
      "worker-failure",
    ].includes(e.kind);
    if (
      needsBoundCheck ||
      shouldSave ||
      this.estimatedBytes > TURN_BYTES - 8192
    )
      this.verifyBound(TURN_BYTES);
    if (e.kind === "message-end")
      for (const [id, block] of this.messageText)
        if (block.messageId === e.messageId) this.messageText.delete(id);
    // tool-update follows its complete, validated update-snapshot detail.
    // Publish once per snapshot, not once per raw chunk or only at tool-end.
    if (shouldSave) this.save();
  }
}
