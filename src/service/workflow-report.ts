/** Complete structured worker reports and bounded capture projection, independent of orchestration. */

import {
  decodeEvidenceClaims,
  type EvidenceClaimInput,
} from "../evidence-handoff.ts";
import {
  CASE_EVIDENCE_BYTES,
  type VerifiedCase,
  verifiedCases,
} from "../review-cases.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import type { CaptureFrame } from "../worker-public.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { canonicalJson, closed, parseWireJson } from "./contracts/core.ts";
import type { ChatTurn } from "./contracts/workbench.ts";
import { TurnCapture } from "./turn-capture.ts";

const RECORD_BYTES = 384 * 1024;
const TRANSCRIPT_LIMIT =
  "Transcript bound reached: later worker activity was not retained here. The worker continued; its outcome and final result are recorded separately.";

export interface ReviewIssue {
  id: string;
  /** V4 structured review: acceptance item or invariant (e.g. "AC-3"). */
  source?: string;
  /** V4 structured review: owner-assigned family ID (e.g. "F01") or "new". */
  family?: string;
  /** V4 structured review: concise description of a newly reported family. */
  familySummary?: string;
  evidence: string;
  verify: string;
  writes: string[];
}
type Blocker = string | ReviewIssue;
export const issueText = (issue: Blocker): string =>
  typeof issue === "string"
    ? issue
    : `${issue.id}${issue.family || issue.source ? ` [${[issue.source, issue.family].filter(Boolean).join(" / ")}]` : ""}: ${issue.evidence}\nVerify: ${issue.verify}`;

const ISSUE_KEYS = new Set([
  "id",
  "source",
  "family",
  "familySummary",
  "evidence",
  "verify",
  "writes",
]);
const FAMILY_REF = /^(?:new|F[0-9]{2,4})$/u;
const EXISTING_FAMILY_REF = /^F[0-9]{2,4}$/u;

function normalizeBlocker(value: unknown): Blocker | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.some((k) => !ISSUE_KEYS.has(k))) return null;
  const issue: Partial<ReviewIssue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      (k === "source" || k === "family" || k === "familySummary") &&
      (v === null || v === undefined || (typeof v === "string" && !v.trim()))
    )
      continue;
    if (k === "writes" && (v === null || v === undefined)) {
      issue.writes = [];
      continue;
    }
    (issue as Record<string, unknown>)[k] = v;
  }
  if (issue.writes === undefined) issue.writes = [];
  const valid =
    typeof issue.id === "string" &&
    /^[a-z][a-z0-9-]{0,47}$/.test(issue.id) &&
    typeof issue.evidence === "string" &&
    !!issue.evidence.trim() &&
    typeof issue.verify === "string" &&
    !!issue.verify.trim() &&
    Array.isArray(issue.writes) &&
    issue.writes.every((p) => typeof p === "string") &&
    (issue.source === undefined ||
      (typeof issue.source === "string" &&
        !!issue.source.trim() &&
        Buffer.byteLength(issue.source) <= 128)) &&
    (issue.family === undefined ||
      (typeof issue.family === "string" && FAMILY_REF.test(issue.family))) &&
    (issue.familySummary === undefined ||
      (typeof issue.familySummary === "string" &&
        !!issue.familySummary.trim() &&
        Buffer.byteLength(issue.familySummary) <= 256));
  return valid ? (issue as ReviewIssue) : null;
}

interface ReviewVerdict {
  approved: boolean;
  summary: string;
  blockingIssues: Blocker[];
  closedFamilies?: string[];
  verifiedCases?: VerifiedCase[];
  pendingBrowser?: string[];
  evidence?: EvidenceClaimInput[];
}
/** Accepts the requested JSON verdict alone, fenced, or embedded in prose. */
export function reviewVerdict(reply: string): ReviewVerdict | null {
  let malformed = false;
  const decode = (
    raw: string,
  ): {
    json: boolean;
    verdict: ReviewVerdict | null;
  } => {
    let v: unknown;
    try {
      v = parseWireJson(raw, RECORD_BYTES);
    } catch {
      // JSON.parse's last-key-wins projection may identify an invalid verdict,
      // but must never supply one: duplicate approved/issues keys are ambiguous.
      try {
        const value = JSON.parse(raw);
        if (
          value &&
          typeof value === "object" &&
          Object.hasOwn(value, "approved")
        )
          malformed = true;
      } catch {
        /* Prose surrounding a verdict is not itself JSON. */
      }
      return { json: false, verdict: null };
    }
    if (!v || typeof v !== "object" || Array.isArray(v))
      return { json: true, verdict: null };
    const o = v as Record<string, unknown>;
    if (typeof o.approved !== "boolean") return { json: true, verdict: null };
    const rawIssues =
      o.blockingIssues === undefined || o.blockingIssues === null
        ? []
        : o.blockingIssues;
    if (!Array.isArray(rawIssues)) {
      malformed = true;
      return { json: true, verdict: null };
    }
    const issues: Blocker[] = [];
    for (const item of rawIssues) {
      const normalized = normalizeBlocker(item);
      if (normalized === null) {
        malformed = true;
        return { json: true, verdict: null };
      }
      issues.push(normalized);
    }
    let verified: VerifiedCase[] | undefined;
    try {
      verified = verifiedCases(o.verifiedCases);
    } catch {
      malformed = true;
      return { json: true, verdict: null };
    }
    let closedFamilies: string[] | undefined;
    if (o.closedFamilies !== undefined && o.closedFamilies !== null) {
      if (
        !Array.isArray(o.closedFamilies) ||
        o.closedFamilies.length > 64 ||
        !o.closedFamilies.every(
          (id) => typeof id === "string" && EXISTING_FAMILY_REF.test(id),
        )
      ) {
        malformed = true;
        return { json: true, verdict: null };
      }
      closedFamilies = [...new Set(o.closedFamilies)];
    }
    let pendingBrowser: string[] | undefined;
    if (o.pendingBrowser !== undefined && o.pendingBrowser !== null) {
      if (
        !Array.isArray(o.pendingBrowser) ||
        o.pendingBrowser.length > 32 ||
        !o.pendingBrowser.every(
          (item) =>
            typeof item === "string" &&
            !!item.trim() &&
            Buffer.byteLength(item) <= 256,
        )
      ) {
        malformed = true;
        return { json: true, verdict: null };
      }
      pendingBrowser = [...o.pendingBrowser];
    }
    let evidence: EvidenceClaimInput[] | undefined;
    if (o.evidence !== undefined && o.evidence !== null) {
      try {
        evidence = decodeEvidenceClaims(o.evidence, {
          label: "review.evidence",
        });
      } catch {
        malformed = true;
        return { json: true, verdict: null };
      }
    }
    return {
      json: true,
      verdict: {
        approved: o.approved && issues.length === 0,
        summary: typeof o.summary === "string" ? o.summary : "",
        blockingIssues: issues,
        ...(verified?.length ? { verifiedCases: verified } : {}),
        ...(closedFamilies ? { closedFamilies } : {}),
        ...(pendingBrowser ? { pendingBrowser } : {}),
        ...(evidence?.length ? { evidence } : {}),
      },
    };
  };
  const body = reply.trim();
  const unwrapped = body
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1")
    .trim();
  const direct = decode(unwrapped);
  if (direct.verdict) return direct.verdict;
  if (malformed) return null;
  // Every parseable verdict object in the reply must agree; an example and a
  // contrary answer side by side is ambiguous, never an approval.
  const found: NonNullable<ReturnType<typeof decode>["verdict"]>[] = [];
  let starts = 0,
    start = body.indexOf("{");
  while (start >= 0 && starts < 64) {
    starts++;
    let depth = 0,
      quoted = false,
      escaped = false,
      advanceTo = start + 1;
    for (let i = start; i < body.length; i++) {
      const c = body[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const decoded = decode(body.slice(start, i + 1));
        if (decoded.verdict) found.push(decoded.verdict);
        // Skip interior braces of a complete valid JSON object so nested
        // blockingIssues objects never exhaust the 64 top-level start cap.
        if (decoded.json) advanceTo = i + 1;
        break;
      }
    }
    start = body.indexOf("{", advanceTo);
  }
  if (
    malformed ||
    start >= 0 ||
    !found.length ||
    found.some((v) => v.approved !== found[0].approved)
  )
    return null;
  return found[0];
}
/** Parse the complete selected review before making any display projection.
 * Bounded field excerpts keep JSON valid and preserve the verdict derived from
 * ALL issues; the raw selected message remains in the retained transcript. */
export function reviewReport(
  reply: string,
  secrets: readonly string[],
): { text: string; truncated: boolean } {
  const verdict = reviewVerdict(reply);
  if (!verdict)
    return {
      text: "Agent review did not return one unambiguous complete verdict.",
      truncated: false,
    };
  const cleanSummary = sanitizeText(verdict.summary, secrets);
  const cleanIssues = verdict.blockingIssues.map((issue) => {
    const clean = (s: string) => sanitizeText(s, secrets);
    if (typeof issue === "string") return clean(issue);
    // Never turn a redacted selector into an editing destination or family ID.
    if (
      clean(issue.id) !== issue.id ||
      (issue.family !== undefined && clean(issue.family) !== issue.family) ||
      issue.writes.some((p) => clean(p) !== p)
    )
      return clean(issueText(issue));
    const cleanSource =
      issue.source !== undefined ? clean(issue.source) : undefined;
    const cleanFamilySummary =
      issue.familySummary !== undefined
        ? clean(issue.familySummary)
        : undefined;
    return {
      ...issue,
      ...(cleanSource !== undefined
        ? { source: diagnosticText(cleanSource, 128) }
        : {}),
      ...(cleanFamilySummary !== undefined
        ? { familySummary: diagnosticText(cleanFamilySummary, 256) }
        : {}),
      evidence: clean(issue.evidence),
      verify: clean(issue.verify),
    };
  });
  const verified = verdict.verifiedCases?.flatMap(({ ref, evidence }) => {
    const clean = diagnosticText(
      sanitizeText(evidence, secrets),
      CASE_EVIDENCE_BYTES,
    );
    return ref === sanitizeText(ref, secrets) && clean.trim()
      ? [{ ref, evidence: clean }]
      : [];
  });
  const cleanClosed = verdict.closedFamilies?.filter(
    (id) => sanitizeText(id, secrets) === id,
  );
  const cleanPending = verdict.pendingBrowser?.map((item) =>
    diagnosticText(sanitizeText(item, secrets), 256),
  );
  let cleanEvidence: EvidenceClaimInput[] | undefined;
  if (verdict.evidence?.length) {
    try {
      cleanEvidence = decodeEvidenceClaims(verdict.evidence, {
        label: "review.evidence",
        secrets,
      });
    } catch {
      cleanEvidence = undefined;
    }
  }
  const complete = {
    approved: verdict.approved,
    summary: cleanSummary,
    blockingIssues: cleanIssues,
    ...(verified?.length ? { verifiedCases: verified } : {}),
    ...(cleanClosed?.length ? { closedFamilies: cleanClosed } : {}),
    ...(cleanPending?.length ? { pendingBrowser: cleanPending } : {}),
    ...(cleanEvidence?.length ? { evidence: cleanEvidence } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(complete)) <= 16384)
    return { text: canonicalJson(complete, 16384), truncated: false };
  // Oversize results retain their verdict and structured ReviewIssue objects
  // (so ReviewLedger family tracking survives) within the 16 KiB wire bound.
  const compactIssue = (
    issue: Blocker,
    evMax: number,
    verMax: number,
    maxWrites: number,
  ): Blocker => {
    if (typeof issue === "string") return diagnosticText(issue, evMax);
    const ev = diagnosticText(issue.evidence, evMax) || "truncated";
    const ver = diagnosticText(issue.verify, verMax) || "verify";
    return {
      id: issue.id,
      ...(issue.source !== undefined
        ? { source: diagnosticText(issue.source, 96) }
        : {}),
      ...(issue.family !== undefined ? { family: issue.family } : {}),
      ...(issue.familySummary !== undefined
        ? { familySummary: diagnosticText(issue.familySummary, 160) }
        : {}),
      evidence: ev,
      verify: ver,
      writes: issue.writes.slice(0, maxWrites),
    };
  };
  for (const [summaryMax, count, evMax, verMax, maxWrites] of [
    [2048, 16, 256, 160, 8],
    [1024, 16, 128, 96, 4],
    [512, 8, 96, 64, 2],
  ] as const) {
    const projected = {
      approved: verdict.approved,
      summary: diagnosticText(cleanSummary, summaryMax),
      blockingIssues: cleanIssues
        .slice(0, count)
        .map((issue) => compactIssue(issue, evMax, verMax, maxWrites)),
      ...(verified?.length && cleanIssues.length <= count
        ? {
            verifiedCases: verified.map((v) => ({
              ...v,
              evidence: diagnosticText(v.evidence, verMax),
            })),
          }
        : {}),
      ...(cleanClosed?.length ? { closedFamilies: cleanClosed } : {}),
      ...(cleanPending?.length
        ? {
            pendingBrowser: cleanPending
              .slice(0, 16)
              .map((item) => diagnosticText(item, 128)),
          }
        : {}),
    };
    try {
      return { text: canonicalJson(projected, 16384), truncated: true };
    } catch {
      /* Retry with tighter field caps until within 16 KiB. */
    }
  }
  return {
    text: canonicalJson(
      {
        approved: verdict.approved,
        summary: diagnosticText(cleanSummary, 256),
        blockingIssues: cleanIssues
          .slice(0, 8)
          .map((issue) => diagnosticText(issueText(issue), 128)),
        ...(cleanClosed?.length ? { closedFamilies: cleanClosed } : {}),
      },
      16384,
    ),
    truncated: true,
  };
}

/** A task report is separate from native worker closure and from verification.
 * Accept one complete JSON object (optionally fenced), never infer completion
 * from prose, a partial reply, or a zero process exit. */
export function implementationReport(
  reply: string,
  secrets: readonly string[] = [],
): {
  status: "completed" | "partial" | "blocked";
  summary: string;
  /** What the worker proposes as worth knowing next time; unverified. */
  lessons?: string[];
  /** Factual code/test observations handed off to downstream workers (never approval verdicts). */
  observations?: EvidenceClaimInput[];
} | null {
  try {
    const body = reply
      .trim()
      .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1");
    const raw = parseWireJson(body, 16384);
    const o = closed(raw, [
      "status",
      "summary",
      ...(Object.hasOwn((raw ?? {}) as object, "lessons") ? ["lessons"] : []),
      ...(Object.hasOwn((raw ?? {}) as object, "observations")
        ? ["observations"]
        : []),
    ]);
    if (
      o.status !== "completed" &&
      o.status !== "partial" &&
      o.status !== "blocked"
    )
      return null;
    if (typeof o.summary !== "string" || !o.summary.trim()) return null;
    if (
      o.lessons !== undefined &&
      (!Array.isArray(o.lessons) ||
        o.lessons.length > 5 ||
        o.lessons.some(
          (lesson) =>
            typeof lesson !== "string" || !lesson.trim() || lesson.length > 400,
        ))
    )
      return null;
    const observations =
      o.observations !== undefined
        ? decodeEvidenceClaims(o.observations, {
            label: "report.observations",
            implementerOnly: true,
            secrets,
          })
        : undefined;
    // Decode structure before sanitizing field values: display regexes must
    // never eat JSON delimiters, and escaped literals need decoding first.
    const summary = sanitizeText(o.summary, secrets);
    const lessons = ((o.lessons as string[] | undefined) ?? [])
      .map((lesson) => sanitizeText(lesson, secrets).trim())
      .filter(Boolean);
    return summary.trim()
      ? {
          status: o.status,
          summary,
          ...(lessons.length ? { lessons } : {}),
          ...(observations?.length ? { observations } : {}),
        }
      : null;
  } catch {
    return null;
  }
}
/** The tools through which a worker submits a structured result; its final
 * prose then carries none. One is active per worker; the latest call wins. */
export const SUBMISSION_TOOLS = [
  "cadence_report",
  "cadence_route",
  "cadence_recovery",
  "cadence_review",
] as const;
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
