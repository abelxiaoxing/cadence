import { diagnosticText } from "../verification-diagnostics.ts";
import type { CaptureFrame } from "../worker-public.ts";
import { sanitizeData, sanitizeText } from "../worker-redaction.ts";
import {
  canonicalJson,
  closed,
  list,
  parseWireJson,
  text,
} from "./contracts/core.ts";
import type { ChatTurn } from "./contracts/workbench.ts";
import {
  decodeFrozenTestDefect,
  type FrozenTestDefect,
} from "./contracts/workflow.ts";
import { TurnCapture } from "./turn-capture.ts";

export const TRANSCRIPT_PAGE_BYTES = 192 * 1024;
export const TRANSCRIPT_ARCHIVES = 8;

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
  defect?: FrozenTestDefect;
} | null {
  try {
    return decodeAssignmentReport(parseWireJson(reply, 16384), secrets);
  } catch {
    return null;
  }
}

/** Use the same projection for Pi tool results, owner checkpoints and retained
 * submissions. In red-green mode the owner ignores completion tests and keeps
 * frozen baseline authority; in verify-green mode completion tests name the
 * changed executable test files for owner verification. */
export function decodeAssignmentReport(
  raw: unknown,
  secrets: readonly string[] = [],
) {
  let fields: Record<string, unknown>;
  try {
    fields = closed(raw, [
      "status",
      "summary",
      ...(Object.hasOwn(raw ?? {}, "defect") ? ["defect"] : []),
      ...(Object.hasOwn(raw ?? {}, "tests") ? ["tests"] : []),
    ]);
  } catch {
    throw new Error(
      "Invalid assignment report: provide status, summary and optional tests or defect",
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
  if (fields.defect !== undefined) {
    if (status !== "blocked" || fields.tests !== undefined)
      throw new Error("defect: only for blocked, without tests");
    const defect = decodeFrozenTestDefect(fields.defect);
    if (sanitizeData(defect, secrets) !== canonicalJson(defect))
      throw new Error("defect: cannot include protected text");
    return { status, summary, defect } as const;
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
  if (status === "blocked") return { status, summary } as const;
  if (status === "completed") {
    if (!tests.length) return { status, summary } as const;
    if (new Set(tests).size !== tests.length)
      throw new Error("tests: list each changed test file once");
    if (tests.some((path) => sanitizeText(path, secrets) !== path))
      throw new Error("tests: cannot include protected text");
    return { status, summary, tests } as const;
  }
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
const INSPECTION_TOOLS = ["read", "grep", "find", "ls"];
/** Workflow worker transcript. Display pages have no bearing on submission.
 * The latest assistant message is tracked separately so the final result is
 * selected from sanitized complete text, never a raw clipped preview. */
export class WorkflowTranscript {
  private pending = false;
  private streaming?: string;
  private readonly declarations = new Set<string>();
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
      if (INSPECTION_TOOLS.includes(e.name)) return;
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
    private readonly archive?: (page: ChatTurn) => void,
  ) {
    this.capture = new TurnCapture(
      turn,
      () => {
        this.pending = true;
      },
      secrets,
      "preview",
    );
    this.latest = { ...structuredClone(turn), items: [] };
    this.paginate();
  }
  /** Never split a call. Only a settled prefix can leave the live view. */
  private paginate() {
    const t = this.turn;
    if (
      t.items.length < 240 &&
      this.capture.bytes < TRANSCRIPT_PAGE_BYTES - 16384
    )
      return;
    // The estimate is only a trigger. Count escaped JSON bytes, including
    // the item metadata, at the boundary and leave room for settlement.
    const bound = TRANSCRIPT_PAGE_BYTES - 8192;
    if (t.items.length < 240 && Buffer.byteLength(JSON.stringify(t)) <= bound)
      return;
    const pending = t.items.findIndex(
      (i) =>
        i.id === this.streaming ||
        i.state === "running" ||
        this.declarations.has(i.id) ||
        (i.role === "tool" && !i.state),
    );
    const count = pending < 0 ? t.items.length - 1 : pending;
    if (count > 0) {
      const pages = (t.transcript?.pages ?? 0) + 1;
      const items = t.items.splice(0, count);
      const omitted = Math.max(
        t.transcript?.omitted ?? 0,
        pages - TRANSCRIPT_ARCHIVES,
      );
      t.transcript = { pages, ...(omitted ? { omitted } : {}) };
      const page: ChatTurn = {
        id: t.id,
        epoch: t.epoch,
        items,
        status: t.status,
        notice: "",
        omitted: { ...t.omitted },
        transcript: { ...t.transcript, page: pages },
      };
      if (!this.archive) {
        t.transcript.omitted = pages;
        t.omitted.other = true;
      } else this.archive(page);
      this.pending = true;
    }
    // If the first call is still open, keep the identity and outcome,
    // preferentially shrinking older successful bodies before diagnostics.
    let excess = Buffer.byteLength(JSON.stringify(t)) - bound;
    if (excess > 0) {
      for (const item of [...t.items].sort(
        (a, b) => Number(a.error) - Number(b.error),
      )) {
        const before = Buffer.byteLength(JSON.stringify(item));
        item.text = diagnosticText(item.text, item.error ? 256 : 96);
        item.args = diagnosticText(item.args, 64);
        excess -= before - Buffer.byteLength(JSON.stringify(item));
        t.omitted.other = true;
        if (excess <= 0) break;
      }
    }
    this.capture.recomputeEstimate();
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
    const e = frame.event;
    if (e.kind === "message-start" && e.role === "assistant") {
      this.streaming = e.messageId;
      this.declarations.clear();
    } else if (e.kind === "message-end" && e.messageId === this.streaming)
      this.streaming = undefined;
    else if (e.kind === "call-declaration") this.declarations.add(e.callId);
    else if (e.kind === "tool-start" || e.kind === "tool-end")
      this.declarations.delete(e.callId);
    try {
      this.capture.accept(frame);
    } catch {
      this.turn.omitted.other = true;
      this.turn.notice =
        "An activity preview exceeded its bound. Later activity continues.";
      this.pending = true;
    }
    this.paginate();
    const save = this.pending;
    this.pending = false;
    return save;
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
    return this.final ? find(this.latest) : undefined;
  }
  get complete(): boolean {
    return !!this.final;
  }
}
