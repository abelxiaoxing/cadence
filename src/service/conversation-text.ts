import {
  MESSAGE_PART_UNITS,
  messageText,
  separateMessage,
} from "../worker-public.ts";
import { ContractError, canonicalJson } from "./contracts/core.ts";
import type {
  MessageCommand,
  WorkbenchCommand,
  WorkbenchResult,
} from "./contracts/workbench.ts";
import type { Caller } from "./ports.ts";
import { hash } from "./private-files.ts";

export function textReference(text: string) {
  return { bytes: Buffer.byteLength(text), sha256: hash(text) };
}

/** Store the redacted body once. Index, receipt and branch reads need only its identity. */
export function recordedCommand<C extends MessageCommand>(command: C): C {
  return separateMessage(command.text)
    ? { ...command, text: "", textRef: textReference(command.text) }
    : command;
}

const MAX_UPLOADS = 128;
const MAX_STAGED_BYTES = 64 * 1024 * 1024;
const IDLE_MS = 10 * 60_000;
interface Upload {
  binding: string;
  attachment: string;
  bytes: number;
  text: string;
  at: number;
}
function binding(command: MessageCommand, caller: Caller) {
  // Image chunks arrive after the text, bound to this same descriptor.
  const send = { ...command };
  if (send.kind !== "conversation-input") delete send.images;
  return canonicalJson({ caller, send });
}

/** Staging grants no authority to send. A different caller, command, branch,
 * model or input mode cannot redeem even a fully uploaded message. */
export class ConversationText {
  private readonly uploads = new Map<string, Upload>();
  private bytes = 0;
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly now = Date.now) {}
  private drop(id: string) {
    const row = this.uploads.get(id);
    if (!row) return;
    this.bytes -= row.bytes;
    this.uploads.delete(id);
    if (!this.uploads.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  private sweep() {
    const now = this.now();
    for (const [id, row] of this.uploads)
      if (now - row.at > IDLE_MS) this.drop(id);
  }
  clear() {
    for (const id of this.uploads.keys()) this.drop(id);
  }
  detach(attachment: string) {
    for (const [id, row] of this.uploads)
      if (row.attachment === attachment) this.drop(id);
  }
  upload(
    c: Extract<WorkbenchCommand, { kind: "text-upload" }>,
    caller?: Caller,
  ): WorkbenchResult {
    if (!caller || !c.send.textRef) throw new ContractError("forbidden");
    this.sweep();
    const { commandId: id, textRef: ref } = c.send;
    const key = binding(c.send, caller);
    const row = this.uploads.get(id) ?? {
      binding: key,
      attachment: caller.attachmentId,
      text: "",
      bytes: 0,
      at: 0,
    };
    if (row.binding !== key || c.offset !== row.text.length)
      throw new ContractError("conflict");
    const added = Buffer.byteLength(c.data);
    const total = row.bytes + added;
    if (
      total > ref.bytes ||
      (total < ref.bytes && c.data.length < MESSAGE_PART_UNITS - 1)
    )
      throw new ContractError("invalid");
    if (
      (!row.bytes && this.uploads.size >= MAX_UPLOADS) ||
      this.bytes + added > MAX_STAGED_BYTES
    )
      throw new ContractError("capacity");
    const text = row.text + c.data;
    if (total === ref.bytes) {
      try {
        if (hash(text) !== ref.sha256) throw new ContractError("invalid");
        messageText(text, c.send.kind === "conversation-input");
      } catch (error) {
        this.drop(id);
        throw error;
      }
    }
    this.bytes += added;
    this.uploads.set(id, { ...row, text, bytes: total, at: this.now() });
    if (!this.timer) {
      this.timer = setInterval(() => this.sweep(), 60_000);
      this.timer.unref();
    }
    return { kind: c.kind, commandId: c.commandId, offset: text.length };
  }
  claim<C extends MessageCommand>(command: C, caller?: Caller): C {
    if (!command.textRef) return command;
    this.sweep();
    const row = this.uploads.get(command.commandId);
    if (
      !caller ||
      !row ||
      row.binding !== binding(command, caller) ||
      row.bytes !== command.textRef.bytes
    )
      throw new ContractError("stale");
    this.drop(command.commandId);
    const result = { ...command, text: row.text };
    delete result.textRef;
    return result;
  }
}
