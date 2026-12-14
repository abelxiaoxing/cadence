import { diagnosticText } from "../verification-diagnostics.ts";
import type { CaptureFrame } from "../worker-public.ts";
import { sanitizeText } from "../worker-redaction.ts";
import {
  canonicalJson,
  closed,
  list,
  parseWireJson,
  text,
} from "./contracts/core.ts";
import type { ChatTurn } from "./contracts/workbench.ts";
import { TurnCapture } from "./turn-capture.ts";

const RECORD_BYTES = 384 * 1024;
const TRANSCRIPT_LIMIT =
  "Transcript bound reached: later worker activity was not retained here. The worker continued; its outcome and final result are recorded separately.";

/** A task report is separate from native worker closure and from verification.
 * Accept one complete JSON object, never infer completion
 * from prose, a partial reply, or a zero process exit. */
export function implementationReport(
  reply: string,
  secrets: readonly string[] = [],
): {
  status: "completed" | "blocked" | "baseline";
  summary: string;
  tests?: string[];
} | null {
  try {
    return decodeAssignmentReport(parseWireJson(reply, 16384), secrets);
  } catch {
    return null;
  }
}

/** Use the same projection for Pi tool results, owner checkpoints and retained
 * submissions. A completion cannot select or replace the owner's frozen tests. */
export function decodeAssignmentReport(
  raw: unknown,
  secrets: readonly string[] = [],
) {
  let fields: Record<string, unknown>;
  try {
    fields = closed(raw, [
      "status",
      "summary",
      ...(Object.hasOwn(raw ?? {}, "tests") ? ["tests"] : []),
    ]);
  } catch {
    throw new Error(
      "Invalid assignment report: provide status, summary and optional tests only",
    );
  }
  const { status } = fields;
  if (status !== "baseline" && status !== "completed" && status !== "blocked")
    throw new Error("status: use baseline, completed or blocked");
  let summary: string;
  try {
    summary = text(
      sanitizeText(text(fields.summary, 8192, true), secrets),
      8192,
      true,
    );
  } catch {
    throw new Error("summary: provide non-empty text of at most 8192 bytes");
  }
  let tests: string[] = [];
  if (fields.tests !== undefined) {
    try {
      tests = list(fields.tests, 32, (entry) => text(entry, 1024, true));
    } catch {
      throw new Error(
        "tests: list at most 32 non-empty test paths of at most 1024 bytes each",
      );
    }
  }
  if (status !== "baseline") return { status, summary } as const;
  if (!tests.length || new Set(tests).size !== tests.length)
    throw new Error("tests: list each changed test file once for baseline");
  if (tests.some((path) => sanitizeText(path, secrets) !== path))
    throw new Error("tests: cannot include protected text");
  return { status, summary, tests } as const;
}

/** The tools through which a worker submits a structured result; its final
 * prose then carries none. One is active per worker; the latest call wins. */
export const SUBMISSION_TOOLS = ["cadence_report", "cadence_route"] as const;
/** The retained result wraps the tool's serialized submission in a JSON
 * envelope: escaping quotes and backslashes can double its bytes, and the
 * largest submission is the route plan's 64KiB. The consumers re-bound the
 * extracted submission itself; this bound only covers the envelope. */
const SUBMISSION_ENVELOPE_BYTES = 2 * 65536 + 256;
/** Workflow worker transcript. Its bound limits what is retained, never the
 * worker: past the bound a labelled prefix is kept and the worker continues.
 * The latest assistant message is tracked separately so the final result is
 * selected from sanitized complete text, never a raw clipped preview. */
export class WorkflowTranscript {
  overflowed = false;
  /** True if any non-readonly tool (other than read/grep/find/ls/changes and the submission tools) started. */
  hasWriteToolCall = false;
  private pending = false;
  private overflowTools = 0;
  private readonly capture: TurnCapture;
  /** Null while the current assistant message exceeds the tracker's bound. */
  private final: TurnCapture | null = null;
  private latest: ChatTurn;
  private readonly messageDetails = new Set<string>();
  private reportCapture: TurnCapture | undefined;
  private reportTurn: ChatTurn | undefined;
  private reportId: string | undefined;
  private readonly reportDetails = new Set<string>();
  private reportText: string | undefined;
  private reportTool: string | undefined;
  /** A submission tool's result is retained independently of transcript preview
   * limits; undefined unless the latest submission came from `tool`. Current
   * tools carry the structured payload in `details` so capture sanitizes each
   * string field before JSON encoding (never corrupting JSON delimiters); older
   * retained envelopes carrying JSON inside `content[0].text` still decode. */
  submission(tool: string): string | undefined {
    if (this.reportTool !== tool || this.reportText === undefined) return;
    try {
      const raw = parseWireJson(this.reportText, SUBMISSION_ENVELOPE_BYTES);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      if (Object.hasOwn(raw, "details")) {
        const value = closed(raw, ["content", "details"]);
        if (
          !value.details ||
          typeof value.details !== "object" ||
          Array.isArray(value.details)
        )
          return;
        return canonicalJson(value.details, SUBMISSION_ENVELOPE_BYTES);
      }
      const value = closed(raw, ["content"]);
      if (!Array.isArray(value.content) || value.content.length !== 1) return;
      const item = closed(value.content[0], ["type", "text"]);
      return item.type === "text" && typeof item.text === "string"
        ? item.text
        : undefined;
    } catch {
      return;
    }
  }
  private trackReport(frame: CaptureFrame): void {
    const e = frame.event;
    if (e.kind === "tool-start") {
      // Inspection cannot change the submitted candidate. Unknown tools, shell,
      // writes and a replacement submission still invalidate it before admission.
      if (["read", "grep", "find", "ls", "changes"].includes(e.name)) return;
      if (!(SUBMISSION_TOOLS as readonly string[]).includes(e.name))
        this.hasWriteToolCall = true;
      this.reportText = undefined;
      this.reportTool = undefined;
      this.reportDetails.clear();
      this.reportCapture = undefined;
      this.reportTurn = undefined;
      this.reportId = undefined;
      if ((SUBMISSION_TOOLS as readonly string[]).includes(e.name)) {
        this.reportTool = e.name;
        this.reportId = e.callId;
        this.reportTurn = { ...structuredClone(this.turn), items: [] };
        this.reportCapture = new TurnCapture(
          this.reportTurn,
          () => {},
          this.secrets,
        );
        this.reportCapture.accept(frame);
      }
      return;
    }
    if (!this.reportCapture || !this.reportId) return;
    if (
      e.kind === "detail-begin" &&
      e.descriptor.owner.kind === "tool" &&
      e.descriptor.owner.callId === this.reportId
    ) {
      this.reportDetails.add(e.detailId);
      this.reportCapture.accept(frame);
    } else if (
      (e.kind === "detail-chunk" || e.kind === "detail-end") &&
      this.reportDetails.has(e.detailId)
    ) {
      this.reportCapture.accept(frame);
      if (e.kind === "detail-end") this.reportDetails.delete(e.detailId);
    } else if (e.kind === "tool-end" && e.callId === this.reportId) {
      this.reportCapture.accept(frame);
      if (!e.isError && !this.reportDetails.size)
        this.reportText = this.reportTurn?.items.find(
          (i) => i.id === this.reportId,
        )?.text;
      this.reportCapture = undefined;
    }
  }
  constructor(
    readonly turn: ChatTurn,
    private readonly secrets: () => readonly string[],
  ) {
    this.capture = new TurnCapture(
      turn,
      () => {
        this.pending = true;
      },
      secrets,
    );
    this.latest = { ...structuredClone(turn), items: [] };
  }
  /** True when the retained transcript should be persisted now. */
  accept(frame: CaptureFrame): boolean {
    try {
      this.trackReport(frame);
    } catch {
      this.reportText = undefined;
      this.reportTool = undefined;
      this.reportCapture = undefined;
    }
    this.track(frame);
    if (this.overflowed) {
      // Progress is bounded metadata, independent of retained transcript text.
      if (frame.event.kind === "model-retry") {
        if (frame.event.progress)
          this.turn.retry = {
            ...frame.event.progress,
            ...(frame.event.progress.reason !== undefined
              ? {
                  reason: sanitizeText(
                    frame.event.progress.reason,
                    this.secrets(),
                  ),
                }
              : {}),
          };
        else delete this.turn.retry;
        return true;
      }
      if (frame.event.kind === "worker-failure") {
        delete this.turn.retry;
        return true;
      }
      if (frame.event.kind === "tool-start") {
        this.overflowTools++;
        const toolName = diagnosticText(
          sanitizeText(frame.event.name, this.secrets()),
          64,
        );
        this.turn.notice = `Transcript bound reached (latest activity: #${this.overflowTools} ${toolName}); later worker activity was not retained here. The worker continued; its outcome and final result are recorded separately.`;
        return true;
      }
      return false;
    }
    try {
      this.capture.accept(frame);
      // Compact large completed readonly inspection tool outputs (read/grep/find/ls/changes)
      // in the display transcript so multi-file inspection workers do not exhaust the 384 KiB
      // budget in a few reads and blind observers for the rest of the run.
      if (
        frame.event.kind === "tool-end" &&
        ["read", "grep", "find", "ls", "changes"].includes(frame.event.name)
      ) {
        const callId = frame.event.callId;
        const item = this.turn.items.find(
          (entry) => entry.id === callId && entry.role === "tool",
        );
        if (item) {
          const bytes = Buffer.byteLength(item.text);
          if (bytes > 4096) {
            item.text = `${diagnosticText(item.text, 4096)}\n[transcript preview clipped: ${bytes} bytes total]`;
            this.turn.omitted.other = true;
            this.capture.recomputeEstimate();
          }
        }
      }
    } catch {
      this.overflowed = true;
      this.turn.notice = TRANSCRIPT_LIMIT;
      this.turn.omitted.other = true;
      this.trimToBound();
      return true;
    }
    const save = this.pending;
    this.pending = false;
    return save;
  }
  private trimToBound(): void {
    for (;;) {
      try {
        canonicalJson(this.turn, RECORD_BYTES - 4096);
        return;
      } catch {
        if (!this.turn.items.length) return;
        this.turn.items.pop();
      }
    }
  }
  private track(frame: CaptureFrame): void {
    const e = frame.event;
    let relevant = false;
    if (e.kind === "message-start") {
      if (e.role === "assistant") {
        // Each assistant message starts a fresh bounded tracker.
        this.latest = { ...structuredClone(this.latest), items: [] };
        this.final = new TurnCapture(this.latest, () => {}, this.secrets);
      }
      relevant = true;
    } else if (e.kind === "message-end") relevant = true;
    else if (e.kind === "detail-begin") {
      const owner = e.descriptor.owner.kind;
      if (owner === "message" || owner === "message-final") {
        this.messageDetails.add(e.detailId);
        relevant = true;
      }
    } else if (e.kind === "detail-chunk" || e.kind === "detail-end") {
      relevant = this.messageDetails.has(e.detailId);
      if (e.kind === "detail-end") this.messageDetails.delete(e.detailId);
    }
    if (!relevant || !this.final) return;
    try {
      this.final.accept(frame);
    } catch {
      this.final = null;
    }
  }
  /** Sanitized complete text of the selected final message, if retained. A
   * partially retained message is never returned as the final result. */
  selected(messageId: string | undefined): string | undefined {
    const find = (turn: ChatTurn) =>
      turn.items.find((i) => i.id === messageId && i.role === "assistant")
        ?.text;
    return (
      (this.final ? find(this.latest) : undefined) ??
      (this.overflowed ? undefined : find(this.turn))
    );
  }
  get complete(): boolean {
    return !this.overflowed && !!this.final;
  }
}
