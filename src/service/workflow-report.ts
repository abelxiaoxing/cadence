import { diagnosticText } from "../verification-diagnostics.ts";
import type { CaptureFrame } from "../worker-public.ts";
import { sanitizeText } from "../worker-redaction.ts";
import {
  canonicalJson,
  closed,
  integer,
  list,
  oneOf,
  parseWireJson,
  text,
} from "./contracts/core.ts";
import {
  SPEC_DISPUTE_KINDS,
  type SpecDisputeKind,
  VERIFIER_SEVERITIES,
  VERIFIER_VERDICTS,
  type VerifierFinding,
  type VerifierVerdictSubmission,
} from "./contracts/epic.ts";
import type { ChatTurn } from "./contracts/workbench.ts";
import { TurnCapture } from "./turn-capture.ts";

export const TRANSCRIPT_PAGE_BYTES = 192 * 1024;
export const TRANSCRIPT_ARCHIVES = 8;

export interface AssignmentReportDispute {
  kind: SpecDisputeKind;
  protectedPath?: string;
  expected: string;
  observed: string;
  proposal: string;
}

export interface AssignmentReport {
  status: "completed" | "blocked" | "spec_dispute";
  summary: string;
  tests?: string[];
  dispute?: AssignmentReportDispute;
}

/** A task report is separate from native worker closure and from verification.
 * Accept one complete JSON object, never infer completion
 * from prose, a partial reply, or a zero process exit. */
export function implementationReport(
  reply: string,
  secrets: readonly string[] = [],
): AssignmentReport | null {
  try {
    return decodeAssignmentReport(parseWireJson(reply, 16384), secrets);
  } catch {
    return null;
  }
}

/** Use the same projection for Pi tool results, owner checkpoints and retained
 * submissions. Completion tests name changed executable files for owner verification. */
export function decodeAssignmentReport(
  raw: unknown,
  secrets: readonly string[] = [],
): AssignmentReport {
  let fields: Record<string, unknown>;
  try {
    fields = closed(raw, [
      "status",
      "summary",
      ...(Object.hasOwn(raw ?? {}, "tests") ? ["tests"] : []),
      ...(Object.hasOwn(raw ?? {}, "dispute") ? ["dispute"] : []),
    ]);
  } catch {
    throw new Error(
      "Invalid assignment report: provide status, summary and optional tests or dispute",
    );
  }
  const { status } = fields;
  if (
    status !== "completed" &&
    status !== "blocked" &&
    status !== "spec_dispute"
  )
    throw new Error("status: use completed, blocked or spec_dispute");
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
  if (fields.dispute !== undefined && status !== "spec_dispute")
    throw new Error("dispute: only allowed when status is spec_dispute");
  let dispute: AssignmentReportDispute | undefined;
  if (status === "spec_dispute") {
    if (fields.dispute === undefined)
      throw new Error(
        "dispute: provide kind, expected, observed and proposal when status is spec_dispute",
      );
    let d: Record<string, unknown>;
    try {
      d = closed(fields.dispute, [
        "kind",
        "expected",
        "observed",
        "proposal",
        ...(Object.hasOwn(fields.dispute ?? {}, "protectedPath")
          ? ["protectedPath"]
          : []),
      ]);
    } catch {
      throw new Error(
        "dispute: provide kind, expected, observed, proposal and optional protectedPath",
      );
    }
    let kind: SpecDisputeKind;
    try {
      kind = oneOf(d.kind, SPEC_DISPUTE_KINDS);
    } catch {
      throw new Error(`dispute.kind: use ${SPEC_DISPUTE_KINDS.join(", ")}`);
    }
    const cleanField = (label: string, value: unknown): string => {
      try {
        return text(sanitizeText(text(value, 2048, true), secrets), 2048, true);
      } catch {
        throw new Error(
          `${label}: provide non-empty text of at most 2048 bytes`,
        );
      }
    };
    let protectedPath: string | undefined;
    if (d.protectedPath !== undefined) {
      try {
        protectedPath = text(d.protectedPath, 1024, true);
      } catch {
        throw new Error(
          "dispute.protectedPath: provide a non-empty path of at most 1024 bytes",
        );
      }
      if (sanitizeText(protectedPath, secrets) !== protectedPath)
        throw new Error("dispute.protectedPath: cannot include protected text");
    }
    dispute = {
      kind,
      ...(protectedPath === undefined ? {} : { protectedPath }),
      expected: cleanField("dispute.expected", d.expected),
      observed: cleanField("dispute.observed", d.observed),
      proposal: cleanField("dispute.proposal", d.proposal),
    };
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
  if (status === "spec_dispute") return { status, summary, dispute };
  if (status === "blocked" || !tests.length) return { status, summary };
  if (new Set(tests).size !== tests.length)
    throw new Error("tests: list each changed test file once");
  if (tests.some((path) => sanitizeText(path, secrets) !== path))
    throw new Error("tests: cannot include protected text");
  return { status, summary, tests };
}

export type DecodedVerifierVerdict = VerifierVerdictSubmission & {
  reviewedAt?: number;
  attempt?: number;
};

/** Decode and sanitize a structured `cadence_verdict` submission from the
 * readonly independent verifier worker. */
export function decodeVerifierVerdict(
  raw: unknown,
  secrets: readonly string[] = [],
): DecodedVerifierVerdict {
  let o: Record<string, unknown>;
  try {
    o = closed(raw, [
      "verdict",
      "summary",
      "findings",
      ...["contractDrift", "checkedCommands", "reviewedAt", "attempt"].filter(
        (key) => Object.hasOwn(raw ?? {}, key),
      ),
    ]);
  } catch {
    throw new Error(
      "Invalid verifier verdict: provide verdict, summary, findings and optional contractDrift or checkedCommands",
    );
  }
  let verdict: (typeof VERIFIER_VERDICTS)[number];
  try {
    verdict = oneOf(o.verdict, VERIFIER_VERDICTS);
  } catch {
    throw new Error(`verdict: use ${VERIFIER_VERDICTS.join(", ")}`);
  }
  let summary: string;
  try {
    summary = text(
      sanitizeText(text(o.summary, 4096, true), secrets),
      4096,
      true,
    );
  } catch {
    throw new Error("summary: provide non-empty text of at most 4096 bytes");
  }
  let contractDrift: string | undefined;
  if (o.contractDrift !== undefined) {
    try {
      contractDrift = text(
        sanitizeText(text(o.contractDrift, 2048, true), secrets),
        2048,
        true,
      );
    } catch {
      throw new Error(
        "contractDrift: provide non-empty text of at most 2048 bytes",
      );
    }
  }
  let findings: VerifierFinding[];
  try {
    findings = list(o.findings, 64, (entry) => entry).map((entry, idx) => {
      const f = closed(entry, [
        "severity",
        "detail",
        ...["path", "acceptanceRef"].filter((k) =>
          Object.hasOwn(entry ?? {}, k),
        ),
      ]);
      const severity = oneOf(f.severity, VERIFIER_SEVERITIES);
      const detail = text(
        sanitizeText(text(f.detail, 2048, true), secrets),
        2048,
        true,
      );
      let path: string | undefined;
      if (f.path !== undefined) {
        path = text(f.path, 1024, true);
        if (sanitizeText(path, secrets) !== path)
          throw new Error(
            `findings[${idx}].path: cannot include protected text`,
          );
      }
      const acceptanceRef =
        f.acceptanceRef === undefined
          ? undefined
          : text(
              sanitizeText(text(f.acceptanceRef, 256, true), secrets),
              256,
              true,
            );
      return {
        severity,
        ...(path === undefined ? {} : { path }),
        detail,
        ...(acceptanceRef === undefined ? {} : { acceptanceRef }),
      };
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("findings["))
      throw error;
    throw new Error(
      "findings: list at most 64 findings with severity, detail and optional path/acceptanceRef",
    );
  }
  if (
    verdict === "approved" &&
    findings.some((finding) => finding.severity === "blocker")
  )
    throw new Error(
      "verdict: cannot approve when blocker findings are present",
    );
  let checkedCommands: string[] | undefined;
  if (o.checkedCommands !== undefined) {
    try {
      checkedCommands = list(o.checkedCommands, 32, (cmd) =>
        text(sanitizeText(text(cmd, 1024, true), secrets), 1024, true),
      );
    } catch {
      throw new Error(
        "checkedCommands: list at most 32 non-empty commands of at most 1024 bytes each",
      );
    }
  }
  const reviewedAt =
    o.reviewedAt === undefined
      ? undefined
      : integer(o.reviewedAt, 0, 8_640_000_000_000_000);
  const attempt =
    o.attempt === undefined ? undefined : integer(o.attempt, 1, 100);
  return {
    verdict,
    summary,
    ...(contractDrift === undefined ? {} : { contractDrift }),
    findings,
    ...(checkedCommands === undefined ? {} : { checkedCommands }),
    ...(reviewedAt === undefined ? {} : { reviewedAt }),
    ...(attempt === undefined ? {} : { attempt }),
  };
}

/** Parse a retained JSON `cadence_verdict` submission safely. */
export function verifierVerdictReport(
  reply: string,
  secrets: readonly string[] = [],
): DecodedVerifierVerdict | null {
  try {
    return decodeVerifierVerdict(parseWireJson(reply, 32768), secrets);
  } catch {
    return null;
  }
}

/** The tools through which a worker submits a structured result; its final
 * prose then carries none. One is active per worker; the latest call wins. */
export const SUBMISSION_TOOLS = [
  "cadence_report",
  "cadence_route",
  "cadence_verdict",
] as const;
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
