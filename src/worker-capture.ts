import { createHash, type Hash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  advanceCapture,
  type CallDeclarationLink,
  type CaptureCoverage,
  type CaptureEvent,
  type CaptureFrame,
  type CapturePosition,
  type CaptureUsage,
  type ContentOwner,
  ContractError,
  canonicalJson,
  type DetailDescriptor,
  decodeId,
  decodeSourceIdentity,
  type FinalSelection,
  LIMITS,
  type ModelRetry,
  parseWireJson,
  type SourceIdentity,
  utf8Bytes,
  type WorkerPublicRequest,
} from "./worker-public.ts";
import {
  DetailSanitizer,
  own,
  ownArray,
  sanitizedJsonChunks,
  sanitizeText,
  TextSanitizer,
} from "./worker-redaction.ts";

export interface QueueLease {
  readonly bytes: number;
  grow(size: number): void;
  shrink(size: number): void;
  release(): void;
}

export const completeCoverage = (): CaptureCoverage => ({
  observed: "complete",
  source: "complete",
  redacted: false,
  omissions: [],
});

export const controlEvent = (kind: CaptureEvent["kind"] | string): boolean =>
  [
    "ready",
    "capture-status",
    "worker-failure",
    "final",
    "submission-end",
  ].includes(kind);

export function* chunks(text: string): Generator<string> {
  // At most 8KiB decoded, including four-byte Unicode; never split surrogates.
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + 2048, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield text.slice(at, end);
    at = end;
  }
}

function requireFact(condition: unknown): asserts condition {
  if (!condition) throw new ContractError();
}

function ownerMessageId(owner: ContentOwner): string | undefined {
  return owner.kind === "message" || owner.kind === "message-final"
    ? owner.messageId
    : undefined;
}

function ownerCallId(owner: ContentOwner): string | undefined {
  return owner.kind === "tool" ? owner.callId : undefined;
}

function ownerBlockId(owner: ContentOwner): string | undefined {
  return owner.kind === "message" || owner.kind === "tool"
    ? owner.blockId
    : undefined;
}

interface TrackedDetail {
  descriptor: DetailDescriptor;
  hash: Hash | null;
  bytes: number;
  ended: boolean;
  preview: string;
}

interface TrackedMessage {
  role: "user" | "assistant" | "tool-result";
  ended: boolean;
  final: string | null;
  stopReason:
    | "stop"
    | "length"
    | "toolUse"
    | "error"
    | "aborted"
    | "unknown"
    | null;
  finalIndices: Set<number>;
  finalHash: Hash | null;
  finalBytes: number;
  finalIndex: number;
  thinking: Map<number, "active" | "complete" | "unavailable">;
}

interface TrackedCall {
  callId: string;
  declaration: CallDeclarationLink | null;
  source: SourceIdentity;
  name: string;
  stage?: "partial" | "final";
  started: boolean;
  ended: boolean;
}

/** Stateful original-wire validator. The emitter and native owner use this same
 * implementation. Hashes are checked before any owner transformation. */
export class CaptureState {
  position: CapturePosition;
  details: Map<string, TrackedDetail>;
  messages: Map<string, TrackedMessage>;
  calls: Map<string, TrackedCall>;
  blocks: Map<string, string>;
  thinkingEntries: number;
  dataFrames: number;
  controlFrames: number;
  bytes: number;
  coverage: CaptureCoverage;
  selected: FinalSelection | null;
  retry: ModelRetry | null;
  /** First validated failure, never inferred from model text or stderr. */
  failure?: Extract<CaptureEvent, { kind: "worker-failure" }>["code"];
  request: WorkerPublicRequest | undefined;
  lastSubmission?: string;
  contexts: Set<string>;
  handoffs: Set<number>;

  constructor(childRunId: string, request?: WorkerPublicRequest) {
    this.position = {
      childRunId: decodeId(childRunId),
      workerSeq: 0,
      observedMs: 0,
      final: false,
    };
    this.details = new Map();
    this.messages = new Map();
    this.calls = new Map();
    this.blocks = new Map();
    this.thinkingEntries = 0;
    this.dataFrames = 0;
    this.controlFrames = 0;
    this.bytes = 0;
    this.coverage = completeCoverage();
    this.selected = null;
    this.retry = null;
    this.request = request;
    this.contexts = new Set();
    this.handoffs = new Set();
  }

  accept(input: unknown, encodedBytes?: number): CaptureFrame {
    const { frame, position } = advanceCapture(this.position, input);
    const e = frame.event;
    if (
      e.kind === "tool-start" ||
      (e.kind === "message-start" && e.role !== "tool-result")
    )
      this.lastSubmission = undefined;
    const control = controlEvent(e.kind);
    this.bytes += encodedBytes ?? utf8Bytes(canonicalJson(frame)) + 1;
    // Counters are diagnostics, not a lifetime quota. Only unresolved state
    // consumes the live protocol window; settled details are reclaimed below.
    if (control) this.controlFrames++;
    else this.dataFrames++;
    if (
      this.details.size +
        this.messages.size +
        this.calls.size +
        this.blocks.size +
        this.thinkingEntries >
      LIMITS.captureEntries
    )
      throw new ContractError("capacity");
    const message = (id: string): TrackedMessage => {
      const m = this.messages.get(id);
      requireFact(m);
      return m;
    };
    const detail = (
      id: string,
      field: DetailDescriptor["field"],
      ownerId?: string,
    ): TrackedDetail => {
      const d = this.details.get(id);
      requireFact(d?.ended && d.descriptor.field === field);
      if (ownerId) {
        const refId =
          ownerMessageId(d.descriptor.owner) ?? ownerCallId(d.descriptor.owner);
        requireFact(refId === ownerId);
      }
      return d;
    };
    const owner = (o: ContentOwner): void => {
      if (o.kind === "message" || o.kind === "message-final")
        requireFact(!message(o.messageId).ended);
      // Execution args may precede their tool-start; validate at the reference.
      const blockId = ownerBlockId(o);
      if (blockId) {
        const previous = this.blocks.get(blockId);
        const key = canonicalJson(o);
        requireFact(previous === undefined || previous === key);
        this.blocks.set(blockId, key);
      }
    };
    switch (e.kind) {
      case "ready":
      case "compaction-start":
      case "model-activity": // observation only; never changes protocol authority
        break;
      case "message-start":
        requireFact(!this.messages.has(e.messageId));
        if (e.resultCallId !== null) {
          requireFact(this.calls.get(e.resultCallId)?.ended);
          this.calls.delete(e.resultCallId);
        }
        // The previous response is no longer a final-result candidate. Keep
        // unresolved calls, not all past messages or partial failed declarations.
        if (e.role === "assistant") {
          for (const [id, m] of this.messages)
            if (m.ended) {
              if (m.final) this.details.delete(m.final);
              this.messages.delete(id);
            }
          for (const [id, c] of this.calls)
            if (!c.started || c.ended) {
              this.releaseCallDetails(id);
              this.calls.delete(id);
            }
        }
        this.messages.set(e.messageId, {
          role: e.role,
          ended: false,
          final: null,
          stopReason: null,
          finalIndices: new Set(),
          finalHash: createHash("sha256"),
          finalBytes: 0,
          finalIndex: -1,
          thinking: new Map(),
        });
        break;
      case "detail-begin":
        requireFact(!this.details.has(e.detailId));
        owner(e.descriptor.owner);
        if (e.descriptor.owner.kind === "context") {
          requireFact(!this.contexts.has(e.descriptor.owner.component));
          this.contexts.add(e.descriptor.owner.component);
        }
        if (e.descriptor.owner.kind === "handoff") {
          const o = e.descriptor.owner;
          requireFact(!this.handoffs.has(o.dependencyIndex));
          if (this.request)
            requireFact(
              this.request.handoff.inputs.some(
                (entry) =>
                  entry.dependencyIndex === o.dependencyIndex &&
                  canonicalJson(entry.result) === canonicalJson(o.source),
              ),
            );
          this.handoffs.add(o.dependencyIndex);
        }
        if (
          e.descriptor.owner.kind === "message" &&
          e.descriptor.owner.stage === "final"
        ) {
          const m = message(e.descriptor.owner.messageId);
          requireFact(
            e.descriptor.owner.index > m.finalIndex &&
              !m.finalIndices.has(e.descriptor.owner.index),
          );
          m.finalIndex = e.descriptor.owner.index;
          m.finalIndices.add(e.descriptor.owner.index);
        }
        this.details.set(e.detailId, {
          descriptor: e.descriptor,
          hash: createHash("sha256"),
          bytes: 0,
          ended: false,
          preview: "",
        });
        break;
      case "detail-chunk": {
        const d = this.details.get(e.detailId);
        requireFact(d && !d.ended && d.hash && e.offset === d.bytes);
        d.bytes += utf8Bytes(e.text);
        d.hash.update(e.text);
        if (
          d.descriptor.owner.kind === "message" &&
          d.descriptor.owner.stage === "final"
        ) {
          const m = message(d.descriptor.owner.messageId);
          requireFact(m.finalHash);
          m.finalHash.update(e.text);
          m.finalBytes += utf8Bytes(e.text);
        }
        if (
          d.descriptor.field === "final-text" &&
          utf8Bytes(d.preview) < 16384
        ) {
          const remaining = 16384 - utf8Bytes(d.preview);
          d.preview += Buffer.from(e.text)
            .subarray(0, remaining)
            .toString("utf8")
            .replace(/\uFFFD+$/u, "");
        }
        break;
      }
      case "detail-end": {
        const d = this.details.get(e.detailId);
        requireFact(
          d &&
            !d.ended &&
            d.hash &&
            d.bytes === e.bytes &&
            d.hash.digest("hex") === e.sha256,
        );
        if (d.descriptor.owner.kind === "message-final") {
          const m = message(d.descriptor.owner.messageId);
          requireFact(
            m.finalHash &&
              m.finalBytes === e.bytes &&
              m.finalHash.copy().digest("hex") === e.sha256,
          );
        }
        d.hash = null;
        d.ended = true;
        this.mergeCoverage(e.coverage);
        if (
          d.descriptor.owner.kind === "context" ||
          d.descriptor.owner.kind === "handoff"
        )
          this.details.delete(e.detailId);
        break;
      }
      case "thinking-activity": {
        const m = message(e.messageId);
        requireFact(!m.ended && m.role === "assistant");
        const previous = m.thinking.get(e.index);
        requireFact(previous === undefined || previous === "active");
        requireFact(
          m.thinking.size < LIMITS.captureEntries || previous !== undefined,
        );
        if (previous === undefined) this.thinkingEntries++;
        m.thinking.set(e.index, e.phase);
        break;
      }
      case "message-text": {
        const d = this.details.get(e.detailId);
        const o = d?.descriptor.owner;
        requireFact(
          !message(e.messageId).ended &&
            d &&
            o?.kind === "message" &&
            o.messageId === e.messageId &&
            o.blockId === e.blockId,
        );
        break;
      }
      case "call-declaration": {
        const m = message(e.declaration.messageId);
        requireFact(!m.ended && m.role === "assistant");
        const old = this.calls.get(e.callId);
        requireFact(
          !old ||
            (!old.started &&
              !old.ended &&
              old.stage === "partial" &&
              canonicalJson(old.declaration) === canonicalJson(e.declaration)),
        );
        if (e.argsDetailId) {
          const argOwner = detail(e.argsDetailId, "tool-args", e.callId)
            .descriptor.owner;
          requireFact(
            argOwner.kind === "tool" &&
              argOwner.stage ===
                (e.stage === "partial"
                  ? "arguments-partial"
                  : "arguments-final"),
          );
        }
        if (e.stage === "final") {
          requireFact(!m.finalIndices.has(e.index));
          m.finalIndices.add(e.index);
        }
        if (e.argsDetailId) this.releaseDetail(e.argsDetailId);
        this.calls.set(e.callId, {
          callId: e.callId,
          declaration: e.declaration,
          source: e.source,
          name: e.name,
          stage: e.stage,
          started: false,
          ended: false,
        });
        break;
      }
      case "tool-start": {
        const old = this.calls.get(e.callId);
        requireFact(
          !old ||
            (!old.started &&
              !old.ended &&
              canonicalJson(old.declaration) === canonicalJson(e.declaration) &&
              canonicalJson(old.source) === canonicalJson(e.source) &&
              old.name === e.name),
        );
        requireFact(old || e.declaration === null);
        if (e.argsDetailId) {
          const argOwner = detail(e.argsDetailId, "tool-args", e.callId)
            .descriptor.owner;
          requireFact(
            argOwner.kind === "tool" &&
              argOwner.stage === "execution-arguments",
          );
        }
        if (e.argsDetailId) this.releaseDetail(e.argsDetailId);
        this.releaseCallDetails(e.callId);
        this.calls.set(e.callId, {
          callId: e.callId,
          declaration: e.declaration,
          source: e.source,
          name: e.name,
          stage: old?.stage,
          started: true,
          ended: false,
        });
        break;
      }
      case "tool-update": {
        const active = this.calls.get(e.callId);
        requireFact(active?.started && !active.ended);
        const updateOwner = detail(e.detailId, "tool-update", e.callId)
          .descriptor.owner;
        requireFact(
          updateOwner.kind === "tool" &&
            updateOwner.stage === "update-snapshot",
        );
        this.releaseDetail(e.detailId);
        break;
      }
      case "tool-end": {
        const c = this.calls.get(e.callId);
        requireFact(!c?.ended && e.startObserved === !!c?.started);
        if (e.declaration)
          requireFact(
            c && canonicalJson(c.declaration) === canonicalJson(e.declaration),
          );
        if (c)
          requireFact(
            c.name === e.name &&
              canonicalJson(c.source) === canonicalJson(e.source),
          );
        const resultOwner = detail(e.resultDetailId, "tool-result", e.callId)
          .descriptor.owner;
        requireFact(
          resultOwner.kind === "tool" && resultOwner.stage === "result",
        );
        const purpose = this.request?.purpose;
        this.lastSubmission =
          e.startObserved &&
          !e.isError &&
          ((purpose === "edit" && e.name === "cadence_report") ||
            (purpose === "plan" && e.name === "cadence_route"))
            ? e.callId
            : undefined;
        this.releaseDetail(e.resultDetailId);
        this.releaseCallDetails(e.callId);
        this.calls.set(e.callId, {
          callId: e.callId,
          declaration: e.declaration,
          source: e.source,
          name: e.name,
          stage: c?.stage,
          started: e.startObserved,
          ended: true,
        });
        break;
      }
      case "message-end": {
        const m = message(e.messageId);
        requireFact(!m.ended);
        if (e.finalDetailId) {
          const d = detail(e.finalDetailId, "final-text", e.messageId);
          requireFact(
            m.role === "assistant" &&
              d.descriptor.owner.kind === "message-final",
          );
        }
        for (const d of this.details.values())
          if (ownerMessageId(d.descriptor.owner) === e.messageId) {
            requireFact(d.ended);
            if (
              d.descriptor.owner.kind === "message" &&
              d.descriptor.owner.stage === "final"
            )
              requireFact(d.descriptor.owner.index < e.finalBlockCount);
          }
        requireFact(
          m.finalIndices.size === e.finalBlockCount &&
            [...m.finalIndices].every((i) => i < e.finalBlockCount),
        );
        requireFact(
          [...m.thinking.values()].every((phase) => phase !== "active"),
        );
        this.thinkingEntries -= m.thinking.size;
        m.thinking.clear();
        m.ended = true;
        m.final = e.finalDetailId;
        m.stopReason = e.stopReason;
        for (const [id, d] of this.details)
          if (
            ownerMessageId(d.descriptor.owner) === e.messageId &&
            id !== e.finalDetailId
          )
            this.releaseDetail(id);
        // Omitted blocks have no detail record.
        for (const [id, key] of this.blocks)
          if (
            (JSON.parse(key) as { messageId?: unknown }).messageId ===
            e.messageId
          )
            this.blocks.delete(id);
        m.finalIndices.clear();
        m.finalHash = null;
        if (m.role !== "assistant") this.messages.delete(e.messageId);
        break;
      }
      case "omitted-block":
        owner(e.block.owner);
        if (
          e.block.owner.kind === "message" &&
          e.block.owner.stage === "final"
        ) {
          const m = message(e.block.owner.messageId);
          requireFact(!m.finalIndices.has(e.block.owner.index));
          m.finalIndices.add(e.block.owner.index);
        }
        this.mergeCoverage({
          observed: "complete",
          source: "limited",
          redacted: false,
          omissions: [e.block.reason],
        });
        break;
      case "model-retry":
        this.retry = e.progress;
        break;
      case "capture-status":
        this.mergeCoverage(e.coverage);
        break;
      case "worker-failure":
        this.failure ??= e.code;
        break;
      case "submission-end":
      case "final": {
        if (this.request)
          requireFact(
            [
              "request-context",
              "request-prompt",
              "request-instructions",
              "role",
              "effective-system",
            ].every((name) => this.contexts.has(name)) &&
              this.handoffs.size === this.request.handoff.inputs.length,
          );
        requireFact(
          !this.failure &&
            this.retry === null &&
            this.coverage.observed === "complete",
        );
        requireFact(
          [...this.details.values()].every((d) => d.ended) &&
            [...this.messages.values()].every((v) => v.ended) &&
            [...this.calls.values()].every((c) => !c.started || c.ended),
        );
        if (e.kind === "submission-end") {
          requireFact(this.lastSubmission === e.callId);
          break;
        }
        const m = message(e.messageId);
        requireFact(
          m.ended &&
            m.role === "assistant" &&
            m.stopReason === "stop" &&
            m.final === e.detailId,
        );
        detail(e.detailId, "final-text", e.messageId);
        this.selected = { messageId: e.messageId, detailId: e.detailId };
        break;
      }
    }
    this.position = position;
    return frame;
  }

  releaseCallDetails(callId: string): void {
    for (const [id, d] of this.details)
      if (ownerCallId(d.descriptor.owner) === callId && d.ended)
        this.releaseDetail(id);
    for (const [id, key] of this.blocks)
      if ((JSON.parse(key) as { callId?: unknown }).callId === callId)
        this.blocks.delete(id);
  }

  releaseDetail(id: string): void {
    const d = this.details.get(id);
    const blockId = d ? ownerBlockId(d.descriptor.owner) : undefined;
    if (blockId) this.blocks.delete(blockId);
    this.details.delete(id);
  }

  mergeCoverage(c: CaptureCoverage): void {
    this.coverage.observed =
      c.observed === "incomplete" ? "incomplete" : this.coverage.observed;
    if (c.source !== "complete") this.coverage.source = c.source;
    this.coverage.redacted ||= c.redacted;
    this.coverage.omissions = [
      ...new Set([...this.coverage.omissions, ...c.omissions]),
    ];
  }

  get preview(): string {
    return this.selected
      ? (this.details.get(this.selected.detailId)?.preview ?? "")
      : "";
  }
}

/** One worker-owned accounting domain for output, source update copies and
 * sanitizer retention. A reporting timeout never releases a live write lease. */
export class CaptureQueue {
  bytes: number;
  frames: number;
  dataBytes: number;
  dataFrames: number;

  constructor() {
    this.bytes = 0;
    this.frames = 0;
    this.dataBytes = 0;
    this.dataFrames = 0;
  }

  reserveSource(): { bytes: number; lease: QueueLease } {
    const bytes = Math.min(
      LIMITS.workerQueueBytes - this.bytes,
      LIMITS.workerQueueBytes - LIMITS.ownerControlBytes - this.dataBytes,
    );
    if (bytes <= 0) throw new ContractError("capacity");
    return { bytes, lease: this.reserve(bytes) };
  }

  reserve(bytes: number, lane: "data" | "control" = "data"): QueueLease {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      this.bytes + bytes > LIMITS.workerQueueBytes ||
      this.frames + 1 > LIMITS.workerQueueFrames ||
      (lane === "data" &&
        (this.dataBytes + bytes >
          LIMITS.workerQueueBytes - LIMITS.ownerControlBytes ||
          this.dataFrames + 1 >
            LIMITS.workerQueueFrames - LIMITS.controlFrames))
    )
      throw new ContractError("capacity");
    this.bytes += bytes;
    this.frames++;
    if (lane === "data") {
      this.dataBytes += bytes;
      this.dataFrames++;
    }
    let held = bytes;
    let live = true;
    return {
      get bytes() {
        return held;
      },
      grow: (size: number) => {
        if (
          !live ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          this.bytes + size > LIMITS.workerQueueBytes ||
          (lane === "data" &&
            this.dataBytes + size >
              LIMITS.workerQueueBytes - LIMITS.ownerControlBytes)
        )
          throw new ContractError("capacity");
        held += size;
        this.bytes += size;
        if (lane === "data") this.dataBytes += size;
      },
      shrink: (size: number) => {
        if (!live || size < 0 || size > held) throw new ContractError();
        this.bytes -= held - size;
        if (lane === "data") this.dataBytes -= held - size;
        held = size;
      },
      release: () => {
        if (!live) throw new ContractError();
        live = false;
        this.bytes -= held;
        this.frames--;
        if (lane === "data") {
          this.dataBytes -= held;
          this.dataFrames--;
        }
      },
    };
  }
}

export interface CaptureOutput {
  write(chunk: string, callback: (error?: Error | null) => void): unknown;
}

/** Callback-backed writes retain their original charge until settlement. */
export class CaptureEmitter {
  state: CaptureState;
  output: CaptureOutput;
  onFailure: () => void;
  started: number;
  pending: Set<Promise<void>>;
  queuedBytes: number;
  broken: boolean;
  queue: CaptureQueue;

  constructor(
    childRunId: string,
    output: CaptureOutput,
    onFailure: () => void,
    request?: WorkerPublicRequest,
  ) {
    this.state = new CaptureState(childRunId, request);
    this.output = output;
    this.onFailure = onFailure;
    this.started = performance.now();
    this.pending = new Set();
    this.queuedBytes = 0;
    this.broken = false;
    this.queue = new CaptureQueue();
  }

  emit(event: CaptureEvent): Promise<void> {
    const lease = this.queue.reserve(
      LIMITS.frameBytes * 3,
      controlEvent(event.kind) ? "control" : "data",
    );
    let line: string;
    let bytes: number;
    try {
      const frame: CaptureFrame = {
        protocol: 2,
        childRunId: this.state.position.childRunId,
        workerSeq: this.state.position.workerSeq + 1,
        observedMs: Math.floor(performance.now() - this.started),
        event,
      };
      line = `${canonicalJson(frame, LIMITS.frameBytes - 1)}\n`;
      bytes = utf8Bytes(line);
      this.state.accept(frame, bytes);
      lease.shrink(bytes);
      this.queuedBytes += bytes;
    } catch (error) {
      lease.release();
      throw error;
    }
    const original = new Promise<void>((resolve, reject) => {
      this.output.write(line, (error) =>
        error ? reject(new ContractError("unavailable")) : resolve(),
      );
    });
    this.pending.add(original);
    const settled = original.then(
      () => {
        this.queuedBytes -= bytes;
        lease.release();
        this.pending.delete(original);
      },
      () => {
        this.queuedBytes -= bytes;
        lease.release();
        this.pending.delete(original);
        this.broken = true;
        this.onFailure();
      },
    );
    // Slow output is backpressure, not failure. The original callback alone
    // releases its charge; a real stream error still fails capture.
    original.catch(() => {});
    settled.catch(() => {});
    return original;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }
}

function source(value: unknown, secrets: readonly string[]): SourceIdentity {
  if (value === undefined || value === null)
    return { disposition: "unavailable", value: null };
  if (typeof value !== "string") throw new ContractError();
  try {
    if (sanitizeText(value, secrets) !== value) throw new ContractError();
    return decodeSourceIdentity({ disposition: "observed", value });
  } catch {
    return { disposition: "redacted", value: null };
  }
}

interface CaptureCall {
  id: string;
  raw: unknown;
  rawName: string;
  name: string;
  source: SourceIdentity;
  declaration: CallDeclarationLink | null;
  finalized: boolean;
  started: boolean;
  ended: boolean;
  resultLinked: boolean;
}

interface CaptureStream {
  lease: QueueLease | null;
  id: string;
  descriptor: DetailDescriptor;
  sanitizer: TextSanitizer | DetailSanitizer;
  bytes: number;
  hash: Hash;
}

interface ActiveMessage {
  id: string;
  role: "system" | "user" | "assistant" | "tool-result";
  resultCallId: string | null;
  streams: Map<number | string, CaptureStream>;
  declarations: Map<number, CaptureCall>;
  thinking: Map<number, "active" | "complete">;
}

type ToolStage = Extract<ContentOwner, { kind: "tool" }>["stage"];

const STOP_REASONS = new Set([
  "stop",
  "length",
  "toolUse",
  "error",
  "aborted",
] as const);

function parseStopReason(
  reason: unknown,
): "stop" | "length" | "toolUse" | "error" | "aborted" | "unknown" {
  return typeof reason === "string" &&
    STOP_REASONS.has(
      reason as "stop" | "length" | "toolUse" | "error" | "aborted",
    )
    ? (reason as "stop" | "length" | "toolUse" | "error" | "aborted")
    : "unknown";
}

/** Actual awaited core-agent event adapter. Core emits one message occurrence
 * at a time; concurrent open occurrences refuse, never join by a nearest ID.
 * Declarations require a unique unresolved raw ID, then an exact private name;
 * execution/result joins require a unique raw ID AND name among genuine starts. */
export class SdkCapture {
  emitter: CaptureEmitter;
  secrets: readonly string[];
  current: ActiveMessage | null;
  calls: CaptureCall[];
  // Retired declaration IDs still make a later declaration in this user turn
  // ambiguous in Pi. Keep identity only, within the same unresolved window.
  retiredDeclarations: Map<string, string | null>;
  selected: FinalSelection | null;
  events: number;
  updates: WeakMap<object, unknown>;

  constructor(emitter: CaptureEmitter, secrets: readonly string[] = []) {
    this.emitter = emitter;
    this.secrets = secrets;
    this.current = null;
    this.calls = [];
    this.retiredDeclarations = new Map();
    this.selected = null;
    this.events = 0;
    this.updates = new WeakMap();
  }

  get messageId(): string | null {
    return this.current?.role === "system" ? null : (this.current?.id ?? null);
  }

  /** Only an actually linked execution without a declaration needs its own
   * durable identity. Available at the existing pre-message_end marker write. */
  get resultCallId(): string | null {
    return this.current?.resultCallId ?? null;
  }

  emit(e: CaptureEvent): Promise<void> {
    return this.emitter.emit(e);
  }

  prefix(): QueueLease {
    const literals = this.secrets.reduce((n, value) => n + utf8Bytes(value), 0);
    // Text/known-literal prefix and bounded UTF-8/escaping expansion. Canonical
    // traversal keys and slices acquire their own incremental leases below;
    // a tiny overlapping update must not prepay a hypothetical 1MiB key stack.
    return this.emitter.queue.reserve(literals * 4 + 65536);
  }

  dispose(): void {
    for (const stream of this.current?.streams.values() ?? [])
      if (stream.lease) {
        stream.lease.release();
        stream.lease = null;
      }
  }

  async detail(
    descriptor: DetailDescriptor,
    input: string | Iterable<string>,
    coverage: CaptureCoverage = completeCoverage(),
  ): Promise<string> {
    if (
      (typeof input === "string"
        ? Buffer.byteLength(input)
        : Array.isArray(input)
          ? input.reduce(
              (n, s) => n + (typeof s === "string" ? Buffer.byteLength(s) : 0),
              0,
            )
          : 0) > LIMITS.detailBytes
    )
      throw new ContractError("oversize");
    const lease = this.prefix();
    try {
      const id = randomUUID();
      await this.emit({ kind: "detail-begin", detailId: id, descriptor });
      let sanitizer = new TextSanitizer(this.secrets);
      let redacted = false;
      let bytes = 0;
      const hash = createHash("sha256");
      const append = async (value: string): Promise<void> => {
        for (const part of chunks(value)) {
          if (bytes + utf8Bytes(part) > LIMITS.detailBytes)
            throw new ContractError("oversize");
          await this.emit({
            kind: "detail-chunk",
            detailId: id,
            offset: bytes,
            text: part,
          });
          bytes += utf8Bytes(part);
          hash.update(part);
        }
      };
      // Canonical JSON was structurally sanitized before serialization. Re-sanitizing
      // serialized escapes as text would corrupt JSON and miss decoded literals.
      for (const value of typeof input === "string" ? [input] : input) {
        if (typeof value !== "string") throw new ContractError();
        for (const part of chunks(value))
          await append(
            descriptor.encoding === "canonical-json"
              ? part
              : sanitizer.write(part),
          );
        // Final selection concatenates the finalized FIELD projections, not a
        // second cross-field sanitization that can change their hashes/bytes.
        if (descriptor.owner.kind === "message-final") {
          await append(sanitizer.end());
          redacted ||= sanitizer.redacted;
          sanitizer = new TextSanitizer(this.secrets);
        }
      }
      if (descriptor.encoding === "utf8") await append(sanitizer.end());
      coverage = {
        ...coverage,
        redacted: coverage.redacted || sanitizer.redacted || redacted,
      };
      await this.emit({
        kind: "detail-end",
        detailId: id,
        bytes,
        sha256: hash.digest("hex"),
        coverage,
      });
      return id;
    } finally {
      lease.release();
    }
  }

  async openStream(descriptor: DetailDescriptor): Promise<CaptureStream> {
    // Partial JSON carries bounded incremental lexical state, not a prepaid
    // megabyte for every (often tiny) simultaneously open declaration.
    const lease = this.prefix();
    try {
      const stream: CaptureStream = {
        lease,
        id: randomUUID(),
        descriptor,
        sanitizer:
          descriptor.owner.kind === "tool" &&
          descriptor.owner.stage === "arguments-partial"
            ? new DetailSanitizer("canonical-json", this.secrets, true)
            : new TextSanitizer(this.secrets),
        bytes: 0,
        hash: createHash("sha256"),
      };
      await this.emit({
        kind: "detail-begin",
        detailId: stream.id,
        descriptor,
      });
      return stream;
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  async streamWrite(
    stream: CaptureStream,
    value: unknown,
    final = false,
  ): Promise<void> {
    if (
      typeof value !== "string" ||
      Buffer.byteLength(value) + stream.bytes > LIMITS.detailBytes
    )
      throw new ContractError("oversize");
    for (const input of final ? [value] : chunks(value)) {
      // Source/expansion charge precedes projection. Transfer any growing
      // lexical retention before releasing this source reservation.
      const sourceLease = this.emitter.queue.reserve(utf8Bytes(input) * 12);
      try {
        const clean = stream.sanitizer.write(input, final);
        const held = stream.lease?.bytes ?? 0;
        const extra = stream.sanitizer.retainedBytes - held;
        if (extra > 0) stream.lease?.grow(extra);
        for (const part of chunks(clean)) {
          await this.emit({
            kind: "detail-chunk",
            detailId: stream.id,
            offset: stream.bytes,
            text: part,
          });
          stream.bytes += utf8Bytes(part);
          stream.hash.update(part);
        }
      } finally {
        sourceLease.release();
      }
    }
    if (final) {
      try {
        const limited =
          "limited" in stream.sanitizer && Boolean(stream.sanitizer.limited);
        await this.emit({
          kind: "detail-end",
          detailId: stream.id,
          bytes: stream.bytes,
          sha256: stream.hash.digest("hex"),
          coverage: {
            ...completeCoverage(),
            redacted: stream.sanitizer.redacted,
            source: limited ? "limited" : "complete",
            omissions: limited ? ["unsupported"] : [],
          },
        });
      } finally {
        stream.lease?.release();
        stream.lease = null;
      }
    }
  }

  async context(request: WorkerPublicRequest, system: string): Promise<void> {
    const entries: readonly [
      Extract<ContentOwner, { kind: "context" }>["component"],
      string,
    ][] = [
      ["request-context", request.context],
      ["request-prompt", request.prompt],
      ["request-instructions", request.instructions],
      ["role", canonicalJson(request.role)],
      ["effective-system", system],
    ];
    for (const [component, value] of entries)
      await this.detail(
        {
          owner: { kind: "context", component },
          field: "context",
          encoding: "utf8",
        },
        value,
      );
    for (const input of request.handoff.inputs)
      await this.detail(
        {
          owner: {
            kind: "handoff",
            dependencyIndex: input.dependencyIndex,
            source: input.result,
          },
          field: "context",
          encoding: "utf8",
        },
        input.text,
        input.coverage,
      );
  }

  toolOwner(
    call: CaptureCall,
    stage: ToolStage,
    index = 0,
  ): Extract<ContentOwner, { kind: "tool" }> {
    return {
      kind: "tool",
      callId: call.id,
      blockId: randomUUID(),
      index,
      stage,
    };
  }

  async args(
    call: CaptureCall,
    value: unknown,
    stage: ToolStage,
  ): Promise<string> {
    return this.detail(
      {
        owner: this.toolOwner(call, stage),
        field: "tool-args",
        encoding: "canonical-json",
      },
      sanitizedJsonChunks(value, this.secrets, (bytes) =>
        this.emitter.queue.reserve(bytes),
      ),
      { ...completeCoverage(), redacted: true },
    );
  }

  matches(
    raw: unknown,
    name: unknown,
    predicate: (call: CaptureCall) => boolean,
  ): CaptureCall[] {
    return this.calls.filter(
      (c) =>
        typeof raw === "string" &&
        raw.length > 0 &&
        c.raw === raw &&
        c.rawName === name &&
        predicate(c),
    );
  }

  newCall(
    raw: unknown,
    name: unknown,
    declaration: CallDeclarationLink | null = null,
  ): CaptureCall {
    if (typeof name !== "string" || !name.trim() || utf8Bytes(name) > 128)
      throw new ContractError();
    const call: CaptureCall = {
      id: randomUUID(),
      raw,
      rawName: name,
      name: sanitizeText(name, this.secrets) || "redacted",
      source: source(raw, this.secrets),
      declaration,
      finalized: false,
      started: false,
      ended: false,
      resultLinked: false,
    };
    if (
      this.calls.length + this.retiredDeclarations.size >=
      LIMITS.captureEntries
    )
      throw new ContractError("capacity");
    this.calls.push(call);
    return call;
  }

  async blocks(
    message: ActiveMessage,
    content: unknown,
    stage: "stream" | "final",
  ): Promise<{ texts: string[]; count: number }> {
    const blocks =
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : ownArray(content);
    const texts: string[] = [];
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      const type = own(block, "type");
      const blockId = randomUUID();
      const owner: ContentOwner = {
        kind: "message",
        messageId: message.id,
        blockId,
        index,
        stage,
      };
      if (type === "text") {
        const value = own(block, "text");
        if (typeof value !== "string") throw new ContractError();
        const detailId = await this.detail(
          { owner, field: "message", encoding: "utf8" },
          value,
        );
        await this.emit({
          kind: "message-text",
          messageId: message.id,
          blockId,
          detailId,
        });
        texts.push(value);
      } else if (type === "toolCall" && message.role === "assistant") {
        const raw = own(block, "id");
        const name = own(block, "name");
        const partial = message.declarations.get(index);
        const call =
          partial ??
          this.newCall(raw, name, { messageId: message.id, blockId });
        if (partial) {
          if (typeof name !== "string" || !name.trim() || utf8Bytes(name) > 128)
            throw new ContractError();
          call.raw = raw;
          call.rawName = name;
          call.name = sanitizeText(name, this.secrets) || "redacted";
          call.source = source(raw, this.secrets);
        }
        call.finalized = true;
        const argsDetailId = await this.args(
          call,
          own(block, "arguments"),
          "arguments-final",
        );
        requireFact(call.declaration);
        await this.emit({
          kind: "call-declaration",
          callId: call.id,
          declaration: call.declaration,
          index,
          source: call.source,
          name: call.name,
          argsDetailId,
          stage: "final",
        });
      } else {
        if (
          type === "thinking" &&
          message.role === "assistant" &&
          !message.thinking.has(index)
        ) {
          message.thinking.set(index, "complete");
          await this.emit({
            kind: "thinking-activity",
            messageId: message.id,
            index,
            phase: "complete",
          });
        }
        const binaryType =
          type === "image" || type === "audio" || type === "binary"
            ? type
            : null;
        const reason =
          type === "thinking"
            ? "hidden-thinking"
            : binaryType !== null
              ? "binary"
              : "unsupported";
        const rawMime =
          reason === "hidden-thinking" ? null : own(block, "mimeType");
        const mimeType =
          typeof rawMime === "string" &&
          /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(rawMime) &&
          sanitizeText(rawMime, this.secrets) === rawMime
            ? rawMime
            : null;
        await this.emit({
          kind: "omitted-block",
          block: {
            owner,
            sourceType:
              reason === "hidden-thinking"
                ? "hidden-thinking"
                : binaryType !== null
                  ? binaryType
                  : "unsupported",
            mimeType: reason === "hidden-thinking" ? null : mimeType,
            reason,
          },
        });
      }
    }
    return { texts, count: blocks.length };
  }

  async toolResult(
    call: CaptureCall,
    result: unknown,
    stage: "update-snapshot" | "result",
  ): Promise<string> {
    // Explicit public content projection; never copy arbitrary details/envelopes.
    const content = ownArray(own(result, "content"));
    const values: { type: "text"; text: unknown }[] = [];
    for (let index = 0; index < content.length; index++) {
      const block = content[index];
      const type = own(block, "type");
      if (type === "text")
        values.push({ type: "text", text: own(block, "text") });
      else
        await this.emit({
          kind: "omitted-block",
          block: {
            owner: this.toolOwner(call, stage, index),
            sourceType: type === "thinking" ? "hidden-thinking" : "binary",
            mimeType: null,
            reason: type === "thinking" ? "hidden-thinking" : "binary",
          },
        });
    }
    const details = own(result, "details");
    const limited = Boolean(
      details &&
        (own(details, "truncation") !== undefined ||
          own(details, "fullOutputPath") !== undefined),
    );
    const coverage: CaptureCoverage = {
      ...completeCoverage(),
      redacted: true,
      source: limited ? "limited" : "complete",
      omissions: limited ? ["source-limit"] : [],
    };
    const detailId = await this.detail(
      {
        owner: this.toolOwner(call, stage),
        field: stage === "result" ? "tool-result" : "tool-update",
        encoding: "canonical-json",
      },
      sanitizedJsonChunks(
        details === undefined
          ? { content: values }
          : { content: values, details },
        this.secrets,
        (bytes) => this.emitter.queue.reserve(bytes),
      ),
      coverage,
    );
    return detailId;
  }

  async event(event: unknown): Promise<void> {
    this.events++;
    const type = own(event, "type");
    if (typeof type !== "string") throw new ContractError();
    switch (type) {
      case "message_start": {
        requireFact(this.current === null);
        const message = own(event, "message");
        if (own(message, "role") === "assistant") {
          this.calls = this.calls.filter((c) => {
            if (c.started && !c.ended) return true;
            if (
              c.declaration &&
              c.finalized &&
              typeof c.raw === "string" &&
              c.raw
            )
              this.retiredDeclarations.set(
                c.raw,
                this.retiredDeclarations.has(c.raw) ? null : c.rawName,
              );
            return false;
          });
        }
        const rawRole = own(message, "role");
        if (rawRole === "user") {
          this.retiredDeclarations.clear();
          this.calls = this.calls.filter((c) => c.started && !c.ended);
        }
        const role = rawRole === "toolResult" ? "tool-result" : rawRole;
        requireFact(
          role === "system" ||
            role === "user" ||
            role === "assistant" ||
            role === "tool-result",
        );
        const matches =
          role === "tool-result"
            ? this.matches(
                own(message, "toolCallId"),
                own(message, "toolName"),
                (c) => c.ended && !c.resultLinked,
              )
            : [];
        const call = matches.length === 1 ? matches[0] : null;
        const toolCallId = own(message, "toolCallId");
        if (
          role === "tool-result" &&
          typeof toolCallId === "string" &&
          (!call || call.declaration)
        ) {
          // A result with no observed execution can still settle Pi's unique
          // declaration. Release that source ID for later legal reuse, without
          // fabricating an execution/resultCallId. An explicit independent
          // execution, however, never settles a declaration in Pi.
          const name = own(message, "toolName");
          const declared = this.calls.filter(
            (c) => c.declaration && c.finalized && c.raw === toolCallId,
          );
          if (this.retiredDeclarations.has(toolCallId)) {
            if (
              !declared.length &&
              this.retiredDeclarations.get(toolCallId) === name
            )
              this.retiredDeclarations.delete(toolCallId);
          } else if (declared.length === 1 && declared[0].rawName === name) {
            this.calls = this.calls.filter((c) => c !== declared[0]);
          }
        }
        if (call) {
          call.resultLinked = true;
          this.calls = this.calls.filter((c) => c !== call);
        }
        this.current = {
          id: randomUUID(),
          role,
          resultCallId: call && !call.declaration ? call.id : null,
          streams: new Map(),
          declarations: new Map(),
          thinking: new Map(),
        };
        if (role === "system") {
          // Pi emits prompt/section/tool-loadout changes as paired system
          // messages. The initial effective prompt is already captured as
          // context; these additional SDK control bodies are not chat output.
          // Keep their lifecycle strict and their omitted source explicit,
          // without copying tool definitions or claiming complete capture.
          await this.emit({
            kind: "omitted-block",
            block: {
              owner: { kind: "context", component: "effective-system" },
              sourceType: "unsupported",
              mimeType: null,
              reason: "unsupported",
            },
          });
          break;
        }
        await this.emit({
          kind: "message-start",
          messageId: this.current.id,
          role,
          source: source(own(message, "responseId"), this.secrets),
          resultCallId: call?.id ?? null,
        });
        break;
      }
      case "message_update": {
        const m = this.current;
        requireFact(m?.role === "assistant");
        const update = own(event, "assistantMessageEvent");
        const updateType = own(update, "type");
        const index = own(update, "contentIndex");
        if (
          typeof updateType === "string" &&
          [
            "text_delta",
            "toolcall_start",
            "toolcall_delta",
            "thinking_start",
            "thinking_delta",
            "thinking_end",
          ].includes(updateType)
        )
          requireFact(
            typeof index === "number" &&
              Number.isSafeInteger(index) &&
              index >= 0 &&
              index <= LIMITS.dataFrames,
          );
        if (
          updateType === "thinking_start" ||
          updateType === "thinking_delta" ||
          updateType === "thinking_end"
        ) {
          const contentIndex = index as number;
          // Do not even access partial/content/delta: providers may carry opaque
          // thinking or getters here. Only the real lifecycle/index is public.
          const previous = m.thinking.get(contentIndex);
          requireFact(previous === undefined || previous === "active");
          if (previous === undefined || updateType !== "thinking_start") {
            const phase = updateType === "thinking_end" ? "complete" : "active";
            m.thinking.set(contentIndex, phase);
            await this.emit({
              kind: "thinking-activity",
              messageId: m.id,
              index: contentIndex,
              phase,
            });
          }
        } else if (updateType === "text_delta") {
          const contentIndex = index as number;
          let stream = m.streams.get(contentIndex);
          if (!stream) {
            const blockId = randomUUID();
            stream = await this.openStream({
              owner: {
                kind: "message",
                messageId: m.id,
                blockId,
                index: contentIndex,
                stage: "stream",
              },
              field: "message",
              encoding: "utf8",
            });
            m.streams.set(contentIndex, stream);
            await this.emit({
              kind: "message-text",
              messageId: m.id,
              blockId,
              detailId: stream.id,
            });
          }
          await this.streamWrite(stream, own(update, "delta"));
        } else if (
          updateType === "toolcall_start" ||
          updateType === "toolcall_delta"
        ) {
          const contentIndex = index as number;
          const partial = own(update, "partial");
          const block = ownArray(own(partial, "content"))[contentIndex];
          const delta =
            updateType === "toolcall_delta" ? own(update, "delta") : "";
          if (!m.declarations.has(contentIndex)) {
            const rawName = own(block, "name");
            const deferred =
              (rawName === "" || rawName === undefined) &&
              (updateType === "toolcall_start" || delta === "");
            if (!deferred) {
              const declaration: CallDeclarationLink = {
                messageId: m.id,
                blockId: randomUUID(),
              };
              const call = this.newCall(own(block, "id"), rawName, declaration);
              m.declarations.set(contentIndex, call);
              await this.emit({
                kind: "call-declaration",
                callId: call.id,
                declaration,
                index: contentIndex,
                source: call.source,
                name: call.name,
                argsDetailId: null,
                stage: "partial",
              });
            }
          }
          if (updateType === "toolcall_delta") {
            const call = m.declarations.get(contentIndex);
            if (!call && delta === "") {
              // Name not yet streamed; wait for a named delta or message_end.
            } else {
              requireFact(call);
              let stream = m.streams.get(`args-${contentIndex}`);
              if (!stream) {
                stream = await this.openStream({
                  owner: this.toolOwner(
                    call,
                    "arguments-partial",
                    contentIndex,
                  ),
                  field: "tool-args",
                  encoding: "utf8",
                });
                m.streams.set(`args-${contentIndex}`, stream);
              }
              await this.streamWrite(stream, delta);
            }
          }
        }
        break;
      }
      case "message_end": {
        const m = this.current;
        requireFact(m);
        const message = own(event, "message");
        requireFact(
          (own(message, "role") === "toolResult"
            ? "tool-result"
            : own(message, "role")) === m.role,
        );
        if (m.role === "system") {
          this.current = null;
          break;
        }
        for (const stream of m.streams.values())
          await this.streamWrite(stream, "", true);
        const { texts, count } = await this.blocks(
          m,
          own(message, "content"),
          "final",
        );
        const rawStop = own(message, "stopReason");
        for (const [index, phase] of m.thinking) {
          if (phase !== "active") continue;
          const ended =
            rawStop === "error" || rawStop === "aborted"
              ? "unavailable"
              : "complete";
          await this.emit({
            kind: "thinking-activity",
            messageId: m.id,
            index,
            phase: ended,
          });
        }
        const finalDetailId =
          m.role === "assistant"
            ? await this.detail(
                {
                  owner: { kind: "message-final", messageId: m.id },
                  field: "final-text",
                  encoding: "utf8",
                },
                texts,
              )
            : null;
        const stopReason = parseStopReason(rawStop);
        const usage =
          m.role === "assistant" ? reportedUsage(message) : undefined;
        await this.emit({
          kind: "message-end",
          messageId: m.id,
          finalDetailId,
          finalBlockCount: count,
          stopReason,
          ...(usage === undefined ? {} : { usage }),
        });
        if (m.role === "assistant")
          this.selected =
            stopReason === "stop" && finalDetailId !== null
              ? { messageId: m.id, detailId: finalDetailId }
              : null;
        this.current = null;
        break;
      }
      case "tool_execution_start": {
        const raw = own(event, "toolCallId");
        const name = own(event, "toolName");
        // Like Pi's projection, duplicate unresolved declaration IDs remain
        // ambiguous even when their full private names differ. Display names
        // (redacted/clipped on the wire) never participate in this decision.
        const declarations = this.calls.filter(
          (c) =>
            typeof raw === "string" &&
            raw.length > 0 &&
            c.raw === raw &&
            c.declaration &&
            c.finalized &&
            !c.resultLinked,
        );
        const call =
          !(typeof raw === "string" && this.retiredDeclarations.has(raw)) &&
          declarations.length === 1 &&
          declarations[0].rawName === name &&
          !declarations[0].started &&
          !declarations[0].ended
            ? declarations[0]
            : this.newCall(raw, name);
        const argsDetailId = await this.args(
          call,
          own(event, "args"),
          "execution-arguments",
        );
        call.started = true;
        await this.emit({
          kind: "tool-start",
          callId: call.id,
          declaration: call.declaration,
          source: call.source,
          name: call.name,
          argsDetailId,
        });
        break;
      }
      case "tool_execution_update": {
        const matches = this.matches(
          own(event, "toolCallId"),
          own(event, "toolName"),
          (c) => c.started && !c.ended,
        );
        requireFact(matches.length === 1);
        const call = matches[0];
        const detailId = await this.toolResult(
          call,
          own(event, "partialResult"),
          "update-snapshot",
        );
        await this.emit({
          kind: "tool-update",
          callId: call.id,
          detailId,
          semantics: "snapshot",
        });
        break;
      }
      case "tool_execution_end": {
        const raw = own(event, "toolCallId");
        const name = own(event, "toolName");
        const matches = this.matches(raw, name, (c) => c.started && !c.ended);
        const call =
          matches.length === 1 ? matches[0] : this.newCall(raw, name);
        const resultDetailId = await this.toolResult(
          call,
          own(event, "result"),
          "result",
        );
        const isError = own(event, "isError");
        requireFact(typeof isError === "boolean");
        const duration = own(event, "durationMs");
        call.ended = true;
        await this.emit({
          kind: "tool-end",
          callId: call.id,
          declaration: call.declaration,
          source: call.source,
          name: call.name,
          resultDetailId,
          isError,
          association:
            matches.length === 0
              ? "orphan"
              : matches.length > 1
                ? "ambiguous"
                : call.declaration
                  ? "declared"
                  : "execution-only",
          startObserved: call.started,
          ...(typeof duration === "number" &&
          Number.isFinite(duration) &&
          duration >= 0
            ? { durationMs: Math.min(Math.round(duration), 2147483647) }
            : {}),
        });
        break;
      }
      case "agent_start":
      case "agent_end":
      case "turn_start":
      case "turn_end":
        break;
      default:
        throw new ContractError();
    }
  }

  async final(submitted = false): Promise<void> {
    requireFact(!this.current);
    if (submitted) {
      const callId = this.emitter.state.lastSubmission;
      requireFact(callId);
      await this.emit({ kind: "submission-end", callId });
      return;
    }
    requireFact(this.selected);
    await this.emit({
      kind: "capture-status",
      coverage: this.emitter.state.coverage,
    });
    await this.emit({ kind: "final", ...this.selected, stopReason: "stop" });
  }
}

function reportedUsage(message: unknown): CaptureUsage | undefined {
  if (!message || typeof message !== "object") return undefined;
  const usage = own(message, "usage");
  if (!usage || typeof usage !== "object" || Array.isArray(usage))
    return undefined;
  const nonnegative = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.min(Math.ceil(value), Number.MAX_SAFE_INTEGER)
      : 0;
  const input = nonnegative(own(usage, "input"));
  const output = nonnegative(own(usage, "output"));
  const cacheRead = nonnegative(own(usage, "cacheRead"));
  const cacheWrite = nonnegative(own(usage, "cacheWrite"));
  const rawTotal = nonnegative(own(usage, "totalTokens"));
  const totalTokens = rawTotal || input + output + cacheRead + cacheWrite;
  const rawCost = own(usage, "cost");
  const costTotal =
    rawCost && typeof rawCost === "object" && !Array.isArray(rawCost)
      ? own(rawCost, "total")
      : undefined;
  const cost =
    typeof costTotal === "number" && Number.isFinite(costTotal) && costTotal > 0
      ? Math.min(costTotal, 1_000_000_000)
      : 0;
  if (totalTokens <= 0 && cost <= 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    costUsd: Number(cost.toFixed(6)),
  };
}

export function parseCaptureLine(line: string): unknown {
  return parseWireJson(line, LIMITS.frameBytes);
}
