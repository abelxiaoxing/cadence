import type { RunResult } from "../task-types.ts";
import { sanitizeData, sanitizeText } from "../worker-redaction.ts";
import {
  ContractError,
  canonicalJson,
  parseWireJson,
} from "./contracts/core.ts";
import type { WorkflowStep } from "./contracts/workflow.ts";
import { blockingDiagnostics } from "./workflow-diagnostics.ts";

/** Encoded result, not raw stdout bytes. Leaves 16 KiB for the step/native
 * wrappers below the 256 KiB file-text DTO and 384 KiB journal record. Even
 * escaping that entire file text again fits a 512 KiB reply. */
export const WORKFLOW_RESULT_BYTES = 240 * 1024;
// A native zero exit is not, on its own, an investigation to cite. The runner
// already selected, sanitized and normalized the message before any clipping.
export const usableResearchAnswer = (result: RunResult): boolean =>
  result.outcome === "completed" &&
  result.closed &&
  result.exitCode === 0 &&
  !!result.text.trim();
const omitted = "\n[truncated: middle omitted]\n";
const stringBytes = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2;

/** Retain scalar-aligned head and tail within an encoded JSON-string budget.
 * Caller sanitizes the complete field first, never its separated fragments. */
function excerpt(value: string, budget: number): string {
  if (stringBytes(value) <= budget) return value;
  if (stringBytes(omitted) > budget) return "";
  const take = (units: number) => {
    const head = value
      .slice(0, Math.ceil(units / 2))
      .replace(/[\ud800-\udbff]$/u, "");
    const tail = value
      .slice(value.length - Math.floor(units / 2))
      .replace(/^[\udc00-\udfff]/u, "");
    return head + omitted + tail;
  };
  let low = 0,
    high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (stringBytes(take(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return take(low);
}

/** Bound already-sanitized fields. Read projection also sanitizes JSON keys,
 * so short configured literals can change their names; never parse a redacted
 * object as the original native DTO or sanitize it a second time. */
function boundedResult(
  value: unknown,
  [textKey, outputKey, truncatedKey]: string[],
  maximum = WORKFLOW_RESULT_BYTES,
) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractError("corrupt-selected");
  const original = value as Record<string, unknown>;
  const text = original[textKey],
    output = original[outputKey];
  if (
    typeof text !== "string" ||
    typeof output !== "string" ||
    typeof original[truncatedKey] !== "boolean"
  )
    throw new ContractError("corrupt-selected");
  const result = {
    ...original,
    [textKey]: "",
    [outputKey]: "",
    [truncatedKey]: false,
  };
  const budget = maximum - Buffer.byteLength(JSON.stringify(result));
  if (budget < 0) throw new ContractError("oversize");
  const keptText = excerpt(text, budget);
  const keptOutput = excerpt(output, budget - stringBytes(keptText));
  result[textKey] = keptText;
  result[outputKey] = keptOutput;
  result[truncatedKey] =
    original[truncatedKey] || keptText !== text || keptOutput !== output;
  return result;
}

/** Sanitize a wire JSON object structurally so heuristic redaction inside
 * string values never eats a JSON backslash before an escaped quote. */
function sanitizeStructuredObject(
  value: string,
  secrets: readonly string[],
): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = parseWireJson(trimmed, WORKFLOW_RESULT_BYTES);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    const sanitized = sanitizeData(parsed, secrets);
    // Keep the original serialization (and key order) when structural
    // redaction changed nothing; use the canonical sanitized JSON when
    // redaction actually fired so escaped quotes are never broken.
    if (canonicalJson(parsed, WORKFLOW_RESULT_BYTES) === sanitized)
      return value;
    return sanitized;
  } catch {
    return undefined;
  }
}

function ownPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    return undefined;
  return value as Record<string, unknown>;
}

function ownDataProperty(
  obj: Record<string, unknown>,
  key: string,
): { value: unknown } | undefined {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !("value" in desc)) return undefined;
  return { value: desc.value };
}

function cloneWithOwnDescriptors(
  obj: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const copy = Object.create(Object.getPrototypeOf(obj)) as Record<
    string,
    unknown
  >;
  const descriptors = Object.getOwnPropertyDescriptors(obj);
  for (const [k, v] of Object.entries(override)) {
    descriptors[k] = {
      value: v,
      writable: true,
      enumerable: true,
      configurable: true,
    };
  }
  Object.defineProperties(copy, descriptors);
  return copy;
}

/** Native outcome/exit/closure stay unchanged; omitted diagnostic bytes are an
 * independent observation. Used before recording original process results. */
export function workflowResult(
  original: RunResult,
  secrets: readonly string[],
): RunResult {
  return boundedResult(
    {
      ...original,
      text:
        sanitizeStructuredObject(original.text, secrets) ??
        sanitizeText(original.text, secrets),
      output: sanitizeText(original.output, secrets),
    },
    ["text", "output", "truncated"],
  ) as unknown as RunResult;
}

/** Existing bytes stay untouched. Apply current structural sanitation exactly
 * once, then bound its projection so record/reply escaping cannot overflow. */
export function workflowResultDetail(
  value: unknown,
  secrets: readonly string[],
) {
  let structuredText: string | undefined;
  let source: unknown = value;
  const root = ownPlainObject(value);
  const resProp = root ? ownDataProperty(root, "result") : undefined;
  const resObj = resProp ? ownPlainObject(resProp.value) : undefined;
  const textProp = resObj ? ownDataProperty(resObj, "text") : undefined;
  if (root && resObj && textProp && typeof textProp.value === "string") {
    structuredText = sanitizeStructuredObject(textProp.value, secrets);
    if (structuredText !== undefined) {
      source = cloneWithOwnDescriptors(root, {
        result: cloneWithOwnDescriptors(resObj, { text: "" }),
      });
    }
  }
  const record = JSON.parse(sanitizeData(source, secrets));
  const resultKey = sanitizeText("result", secrets);
  const keys = ["text", "output", "truncated"].map((key) =>
    sanitizeText(key, secrets),
  );
  if (
    structuredText !== undefined &&
    keys[0] !== keys[1] &&
    keys[0] !== keys[2] &&
    record[resultKey] &&
    typeof record[resultKey] === "object" &&
    !Array.isArray(record[resultKey]) &&
    Object.hasOwn(record[resultKey], keys[0])
  ) {
    record[resultKey][keys[0]] = structuredText;
  }
  // New check records also carry execution context. Budget the actual wrapper,
  // rather than assuming every record contains only stepId and result.
  const wrapper =
    Buffer.byteLength(JSON.stringify({ ...record, [resultKey]: null })) - 4;
  const result = boundedResult(
    record[resultKey],
    keys,
    Math.min(WORKFLOW_RESULT_BYTES, 256 * 1024 - wrapper),
  );
  record[resultKey] = result;
  return {
    text: canonicalJson(record, 256 * 1024),
    limited: result[keys[2]] === true,
  };
}

export interface StepEvidenceRow {
  stepId: string;
  kind: WorkflowStep["kind"];
  command?: string;
  status: string;
  outcome: string;
  exitCode: number | null;
  closed: boolean;
  truncated: boolean;
  /** Compact serialized execution context prefix (command/cwd/env), already sanitized. */
  context?: string;
  /** Complete retained sanitized text/output for this step. */
  output: string;
}

const FAILURE_ANCHOR =
  /(?:^|\s)(?:FAIL\b|AssertionError|[Ee]rror[:[]|fatal:|SyntaxError|TypeError|ReferenceError|RangeError|Expected[:\s]|Received[:\s]|❯|×|✖|✗|Found \d+ error|verify FAILED|error TS\d+|Traceback\b|panic:|npm ERR!|ELIFECYCLE|Command failed)/u;

function clipUtf8(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  if (Buffer.byteLength(value) <= maximum) return value;
  return Buffer.from(value)
    .subarray(0, maximum)
    .toString("utf8")
    .replace(/\uFFFD+$/u, "");
}

function tailUtf8(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  if (Buffer.byteLength(value) <= maximum) return value;
  return Buffer.from(value)
    .subarray(-maximum)
    .toString("utf8")
    .replace(/^\uFFFD+/u, "");
}

/** Extract failure-centered windows (first & last failure anchor + tail summary)
 * within `budget` UTF-8 bytes so mid-output assertion traces are not discarded. */
export function failureFocusedExcerpt(
  output: string,
  budget: number,
  reference: string,
): string {
  if (budget <= 0) return "";
  if (Buffer.byteLength(output) <= budget) return output;
  const note = `\n[excerpt: middle omitted] (full redacted result retained under ${reference})\n`;
  const noteBytes = Buffer.byteLength(note);
  if (budget <= noteBytes + 32) return clipUtf8(output, budget);
  const lines = output.split("\n");
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++)
    if (FAILURE_ANCHOR.test(lines[i])) hits.push(i);
  if (!hits.length) {
    // No explicit anchor: bias toward tail where build/test summaries land.
    const usable = budget - noteBytes;
    const head = Math.floor(usable * 0.3);
    const tail = usable - head;
    return `${clipUtf8(output, head)}${note}${tailUtf8(output, tail)}`;
  }
  const first = hits[0],
    last = hits[hits.length - 1];
  const windowAround = (center: number, blockBudget: number) => {
    const beforeBudget = Math.min(256, Math.floor(blockBudget * 0.2));
    const beforeLines = lines.slice(Math.max(0, center - 3), center).join("\n");
    const prefix = beforeLines
      ? `${tailUtf8(beforeLines, beforeBudget)}\n`
      : "";
    const rest = lines
      .slice(center, Math.min(lines.length, center + 18))
      .join("\n");
    const bodyBudget = Math.max(64, blockBudget - Buffer.byteLength(prefix));
    return `${prefix}${clipUtf8(rest, bodyBudget)}`;
  };
  const usable = budget - noteBytes * 2;
  const tailBudget = Math.min(Math.floor(budget * 0.25), 768);
  const tailText = tailUtf8(output, tailBudget);
  const anchorBudget = Math.max(128, usable - Buffer.byteLength(tailText));
  if (last - first <= 20) {
    const kept = windowAround(first, anchorBudget + noteBytes);
    if (output.endsWith(kept)) return kept;
    return `${kept}${note}${tailText}`;
  }
  const firstBudget = Math.floor(anchorBudget * 0.55);
  const lastBudget = anchorBudget - firstBudget;
  const firstBlock = windowAround(first, firstBudget);
  const lastBlock = windowAround(last, lastBudget);
  return `${firstBlock}${note}${lastBlock}${note}${tailText}`;
}

/** Allocate evidence from the remaining prompt budget: passing and not-run steps
 * take compact summaries so failing/rejected/partial steps keep rich failure traces. */
export function formatStepEvidence(
  runId: string,
  rows: readonly StepEvidenceRow[],
  maxBytes: number,
): string {
  if (!rows.length || maxBytes <= 0) return "";
  const isNotRun = (r: StepEvidenceRow) => r.status === "not-run";
  const isPassing = (r: StepEvidenceRow) =>
    r.status === "completed" &&
    r.outcome === "completed" &&
    r.exitCode === 0 &&
    r.closed;
  const headerOf = (r: StepEvidenceRow) =>
    canonicalJson({
      stepId: r.stepId,
      status: r.status,
      outcome: r.outcome,
      exitCode: r.exitCode,
      closed: r.closed,
      truncated: r.truncated,
    });
  const failures = rows.filter((r) => !isPassing(r) && !isNotRun(r));
  const summaries: string[] = [];
  // A passing check's identity and native status suffice; its log is not a
  // diagnosis. Bound *all* summary bytes including headers and separators.
  const limit = failures.length ? Math.floor(maxBytes * 0.2) : maxBytes;
  let used = 0;
  for (const r of rows) {
    if (!isPassing(r) && !isNotRun(r)) continue;
    let block = headerOf(r);
    if (isNotRun(r))
      block += `\nNot run: ${clipUtf8(r.output || "stopped early after a gating failure", 200)}`;
    else if (r.kind !== "check" && r.output)
      block += `\nSummary: ${tailUtf8(r.output, Math.min(256, Math.floor(limit / rows.length)))}`;
    const cost = Buffer.byteLength(block) + 2;
    if (used + cost <= limit) {
      summaries.push(block);
      used += cost;
    }
  }
  if (!failures.length) return summaries.join("\n\n");
  let remaining = maxBytes - used - 2 * (failures.length - 1);
  if (remaining < failures.length)
    return clipUtf8(headerOf(failures[0]), maxBytes);
  const contextLimit = Math.min(
    1024,
    Math.floor((0.35 * remaining) / failures.length),
  );
  const blocks = failures.map((r, index) => {
    const context = r.context ? `${clipUtf8(r.context, contextLimit)}\n` : "";
    const prefix = `${headerOf(r)}\n${context}Retained failure excerpt:\n`;
    const output =
      r.kind === "check" &&
      r.closed &&
      r.outcome === "failed" &&
      r.exitCode !== null &&
      r.exitCode !== 0
        ? blockingDiagnostics(r.output, r.command)
        : r.output;
    return {
      index,
      prefix,
      output,
      size: Buffer.byteLength(prefix) + Buffer.byteLength(output),
    };
  });
  // Allocate short diagnostics first so their unused shares go to longer
  // traces. Render in the original failure order, ahead of summaries.
  const entries: string[] = [];
  let pending = failures.length;
  for (const { index, prefix, output } of blocks.sort(
    (a, b) => a.size - b.size,
  )) {
    const budget = Math.floor(remaining / pending--);
    const excerpted = failureFocusedExcerpt(
      output,
      budget - Buffer.byteLength(prefix),
      `run ${runId} step ${failures[index].stepId}`,
    );
    entries[index] = clipUtf8(prefix + excerpted, budget);
    remaining -= Buffer.byteLength(entries[index]);
  }
  return [...entries, ...summaries].join("\n\n");
}
