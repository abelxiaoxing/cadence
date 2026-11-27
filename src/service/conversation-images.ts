import {
  decodeImageBase64,
  IMAGE_LIMITS,
  type InputImage,
  validateImageBytes,
} from "../image-content.ts";
import { ContractError, canonicalJson } from "./contracts/core.ts";
import type {
  ImageSend,
  WorkbenchCommand,
  WorkbenchResult,
} from "./contracts/workbench.ts";
import type { Caller } from "./ports.ts";

type Upload = Extract<WorkbenchCommand, { kind: "image-upload" }>;
interface Staged {
  binding: string;
  caller: string;
  attachmentId: string | null;
  mimeType: string;
  size: number;
  data: string;
  at: number;
  ready: boolean;
}
const binding = (send: ImageSend) => {
  const { images: _, ...command } = send;
  return canonicalJson(command);
};
const identity = (caller?: Caller) => {
  if (!caller) throw new ContractError("forbidden");
  return canonicalJson(caller);
};
/** Ephemeral uploads only. Pi owns the sole durable image copy.
 * Uploading cannot admit a turn, select a model or enable Cadence. */
export class ConversationImages {
  private readonly staged = new Map<string, Staged>();
  private stagedChars = 0;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly now = Date.now) {}
  private deleteEntry(id: string): void {
    const existing = this.staged.get(id);
    if (!existing) return;
    this.stagedChars = Math.max(0, this.stagedChars - existing.data.length);
    this.staged.delete(id);
    if (!this.staged.size && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
  private ensureTimer(): void {
    if (this.idleTimer || !this.staged.size) return;
    this.idleTimer = setInterval(
      () => this.sweep(),
      Math.min(60_000, IMAGE_LIMITS.idleMs),
    );
    this.idleTimer.unref?.();
  }
  sweep(now = this.now()): void {
    for (const [id, value] of this.staged)
      if (now - value.at > IMAGE_LIMITS.idleMs) this.deleteEntry(id);
  }
  detach(attachmentId: string): void {
    for (const [id, value] of this.staged)
      if (value.attachmentId === attachmentId) this.deleteEntry(id);
  }
  clear(): void {
    this.staged.clear();
    this.stagedChars = 0;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
  upload(c: Upload, caller?: Caller): WorkbenchResult {
    const who = identity(caller),
      key = binding(c.send),
      now = this.now();
    this.sweep(now);
    if (c.size > IMAGE_LIMITS.maxStagedBytes)
      throw new ContractError("capacity");
    let row = this.staged.get(c.imageId);
    const isNew = !row;
    if (!row) {
      if (c.offset !== 0) throw new ContractError("stale");
      if (this.staged.size >= IMAGE_LIMITS.maxStagedEntries)
        throw new ContractError("capacity");
      row = {
        binding: key,
        caller: who,
        attachmentId: caller?.attachmentId ?? null,
        mimeType: c.mimeType,
        size: c.size,
        data: "",
        at: now,
        ready: false,
      };
    }
    if (
      row.caller !== who ||
      row.binding !== key ||
      row.mimeType !== c.mimeType ||
      row.size !== c.size ||
      row.data.length !== c.offset ||
      row.ready
    )
      throw new ContractError("conflict");
    const total = 4 * Math.ceil(row.size / 3);
    if (
      c.data.length % 4 ||
      c.offset + c.data.length > total ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(c.data) ||
      (c.offset + c.data.length < total && c.data.includes("="))
    )
      throw new ContractError("invalid");
    if (this.stagedChars + c.data.length > IMAGE_LIMITS.maxStagedChars)
      throw new ContractError("capacity");
    const data = row.data + c.data;
    if (data.length === total) {
      try {
        const bytes = decodeImageBase64(data);
        if (bytes.length !== row.size) throw new Error("size");
        validateImageBytes(bytes, row.mimeType);
      } catch {
        this.deleteEntry(c.imageId);
        throw new ContractError("invalid");
      }
    }
    if (!isNew) this.stagedChars -= row.data.length;
    Object.assign(row, { data, at: now, ready: data.length === total });
    this.staged.set(c.imageId, row);
    this.stagedChars += data.length;
    this.ensureTimer();
    return {
      kind: "image-upload",
      commandId: c.commandId,
      imageId: c.imageId,
      offset: data.length,
    };
  }
  /** Called once at admission, after receipt/freshness checks. A live turn owns
   * its immutable bytes thereafter, independently of viewer departure/rotation. */
  claim(send: ImageSend, caller?: Caller): InputImage[] {
    const now = this.now();
    this.sweep(now);
    if (!send.images?.length) return [];
    const who = identity(caller),
      key = binding(send);
    if (new Set(send.images).size !== send.images.length)
      throw new ContractError("invalid");
    const images = send.images.map((id): InputImage => {
      const row = this.staged.get(id);
      if (
        !row?.ready ||
        row.caller !== who ||
        row.binding !== key ||
        now - row.at > IMAGE_LIMITS.idleMs
      )
        throw new ContractError("stale");
      return { type: "image", data: row.data, mimeType: row.mimeType };
    });
    for (const id of send.images) this.deleteEntry(id);
    return images;
  }
}
