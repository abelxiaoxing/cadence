/** Complete structured worker reports and bounded capture projection, independent of orchestration. */

import { stripTypeScriptTypes } from "node:module";
import { isDeepStrictEqual } from "node:util";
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

/** Neither projection marker is an independent observation or a selector. */
export const completeObservation = (value: string) =>
  !!value.trim() && !/\[(?:redacted|truncated)\]/u.test(value);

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

export interface ReviewVerdict {
  approved: boolean;
  summary: string;
  blockingIssues: Blocker[];
  closedFamilies?: string[];
  verifiedCases?: VerifiedCase[];
  pendingBrowser?: string[];
  evidence?: EvidenceClaimInput[];
}

function decodeVerdict(o: Record<string, unknown>): ReviewVerdict | null {
  if (typeof o.approved !== "boolean") return null;
  const rawIssues =
    o.blockingIssues === undefined || o.blockingIssues === null
      ? []
      : o.blockingIssues;
  if (!Array.isArray(rawIssues)) return null;
  const issues: Blocker[] = [];
  const ids = new Set<string>();
  for (const item of rawIssues) {
    const normalized = normalizeBlocker(item);
    if (
      normalized === null ||
      (typeof normalized !== "string" && ids.has(normalized.id))
    )
      return null;
    if (typeof normalized !== "string") ids.add(normalized.id);
    issues.push(normalized);
  }
  const verified = verifiedCases(o.verifiedCases);
  let closedFamilies: string[] | undefined;
  if (o.closedFamilies !== undefined && o.closedFamilies !== null) {
    if (
      !Array.isArray(o.closedFamilies) ||
      o.closedFamilies.length > 64 ||
      !o.closedFamilies.every(
        (id) => typeof id === "string" && EXISTING_FAMILY_REF.test(id),
      )
    )
      return null;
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
    )
      return null;
    pendingBrowser = [...o.pendingBrowser];
  }
  const evidence = decodeEvidenceClaims(o.evidence, {
    label: "review.evidence",
  });
  return {
    approved: o.approved && issues.length === 0,
    summary: typeof o.summary === "string" ? o.summary : "",
    blockingIssues: issues,
    ...(verified?.length ? { verifiedCases: verified } : {}),
    ...(closedFamilies?.length ? { closedFamilies } : {}),
    ...(pendingBrowser?.length ? { pendingBrowser } : {}),
    ...(evidence?.length ? { evidence } : {}),
  };
}

// A top-level decision, obligation or receipt is review material even if its
// required approval flag is missing. A prose summary alone decides nothing.
const VERDICT_KEYS = new Set([
  "approved",
  "blockingIssues",
  "closedFamilies",
  "verifiedCases",
  "pendingBrowser",
  "evidence",
]);

function hasVerdictMember(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => VERDICT_KEYS.has(key))
  );
}

// Decode a whole outer value, in either an exhibit or submission position.
// Undefined is supporting data. Null is a possible, but invalid decision:
// never let its presence or later attribution authenticate a neighboring draft.
function readFrame(
  text: string,
): ReviewVerdict | "evidence-only" | null | undefined {
  try {
    const value = parseWireJson(text, RECORD_BYTES);
    if (!hasVerdictMember(value)) return undefined;
    // In display position evidence alone is auxiliary data. Neither its
    // value type nor the success of decoding a complete log confers authority.
    if (
      !Object.keys(value).some(
        (key) => key !== "evidence" && VERDICT_KEYS.has(key),
      )
    )
      return "evidence-only";
    return decodeVerdict(value);
  } catch {
    return null;
  }
}

// An opaque passage may show a review, but a field in a test log (or a
// string, nested record or array) isn't a second frame. Only spend the
// pending attribution on a displayed outer record, just as for submissions.
function containsDecision(text: string) {
  if (!text.includes("{")) return false;
  // Quote margins are block markup, not bytes of the displayed JSON.
  if (/^[ \t]*>/u.test(text)) text = text.replace(/^[ \t]*(?:> ?)+/gmu, "");
  const open = /[[{]/gu;
  const tokens = /"(?:[^"\\]|\\.)*"|[[{}\](),]/gu;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    tokens.lastIndex = open.lastIndex;
    // Exhibit prose has the same intervals as outer prose. Consume each
    // whole group; never restart the search inside a log object or array.
    const groups: ReviewGroup[] = [reviewGroup(m[0], m.index)];
    for (let t = tokens.exec(text); t; t = tokens.exec(text)) {
      const token = t[0];
      const group = groups[groups.length - 1];
      if (token === "[" || token === "{" || token === "(")
        groups.push(reviewGroup(token, t.index));
      else if (token === ",")
        group.comma = group.comma === undefined ? t.index : null;
      else if (token === "]" || token === "}" || token === ")") {
        if (!closesGroup(text, t.index, token, group)) return false;
        groups.pop();
        if (!groups.length) break;
      }
    }
    if (groups.length) break;
    open.lastIndex = tokens.lastIndex;
    if (m[0] !== "{") continue;
    const frame = readFrame(text.slice(m.index, open.lastIndex));
    if (frame && frame !== "evidence-only") return true;
  }
  return false;
}

function openingFence(line: string) {
  const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line);
  // A backtick in the info string disqualifies the whole opener. In
  // particular, ```label``` is inline code, including inside a quote.
  return match && !(match[1][0] === "`" && match[2].includes("`"))
    ? match
    : null;
}
const headingUnderline = /^(?:=+|-+)[ \t]*$/u;
// Resolve an ambiguous setext underline against the *line's* binding, not
// just the identifier beside '='. Punctuation in a prose title can introduce
// a parameter without turning the title into a statement. Keep expression
// heads (including members, labels and destructuring) and explicit code.
function possibleBinding(line: string) {
  // Include compound assignments when checking the target before '='.
  const text = line
    .trim()
    .replace(/\s*(?:\*\*|&&|\|\||\?\?|>>>?|<<|[-+*/%&|^!<>])$/u, "");
  if (
    /\/[/*]|\\u|;|\b(?:const|let|var|return|yield|throw|else|do)\s+/u.test(text)
  )
    return true;
  // `Final verdict: n` ends like a target but cannot start an expression;
  // `Verdict:` starts like one but has no target at its end.
  return (
    /^(?:[$_\p{ID_Start}][$\p{ID_Continue}]*\s*(?:$|[^$\p{ID_Continue}\s]|\b(?:in|instanceof)\b)|[([{!~+-]|(?:await|delete|new|typeof|void)\s+)/u.test(
      text,
    ) &&
    /(?:^|[^$\p{ID_Continue}\s]\s*)[$_\p{ID_Start}][$\p{ID_Continue}]*$|[)\]}]$/u.test(
      text,
    )
  );
}

function closesFence(line: string, fence: string) {
  return /^ {0,3}(`{3,}|~{3,})[\t ]*$/u.exec(line)?.[1].startsWith(fence);
}

// A quoted paragraph can continue without another `>`. A blank line or a
// new block (notably an independent decision fence) ends lazy continuation.
function paragraphBreak(line: string) {
  return (
    !!openingFence(line) ||
    /^ {0,3}(?:#{1,6}(?:\s|$)|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:-[ \t]*){3,}$|<!--|<\/?(?:pre|blockquote|script|style|textarea|div|p|table|thead|tbody|tfoot|tr|th|td|caption)(?=[\s/>]))/iu.test(
      line,
    )
  );
}
// Measure physical columns before stripping a container prefix: a tab may
// supply both the last column of a list margin and indentation within it.
function indentation(line: string, i = 0, column = 0) {
  while (line[i] === " " || line[i] === "\t")
    column += line[i++] === "\t" ? 4 - (column % 4) : 1;
  return { i, column };
}

// Keep the content margin of each enclosing item, not just markers on this
// line. Outdenting leaves inner items; blank lines alone leave none of them.
function listContent(
  line: string,
  parents: readonly number[] = [],
  paragraph = false,
) {
  let { i, column } = indentation(line);
  let depth = 0;
  while (depth < parents.length && parents[depth] <= column) depth++;
  const margins = parents.slice(0, depth);
  let margin = margins.at(-1) ?? 0;
  const marker = /(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/y;
  const thematicBreak = /(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$/y;
  let lastMarker = "";
  while (column - margin < 4) {
    marker.lastIndex = i;
    const match = marker.exec(line);
    if (!match) break;
    // A rule like `* * *` doesn't open any list margins. Only the first
    // marker in each run needs to test the suffix.
    thematicBreak.lastIndex = i;
    if (lastMarker !== match[0] && thematicBreak.test(line)) break;
    lastMarker = match[0];
    const end = column + marker.lastIndex - i;
    const indent = indentation(line, marker.lastIndex, end);
    // An ordered list starting at e.g. 10 cannot interrupt a paragraph.
    // Another item of an existing list need not start at one.
    if (
      paragraph &&
      margins.length === parents.length &&
      depth === parents.length &&
      (indent.i === line.length || !/^(?:[-+*]|0*1[.)])$/u.test(match[0]))
    )
      break;
    ({ i, column } = indent);
    // Beyond four separating columns only the first belongs to the marker;
    // the rest indents its content as code. Empty markers also own one space.
    margin = i === line.length || column - end > 4 ? end + 1 : column;
    margins.push(margin);
  }
  const text = line.slice(i);
  const marked = margins.length > depth;
  // Four extra columns can start code, but cannot interrupt a paragraph.
  // On a soft continuation they also cannot introduce new block markup.
  const indented = i < line.length && column - margin >= 4;
  const interrupts = !indented && paragraphBreak(text);
  // A paragraph can continue without repeating its list indentation. Such a
  // line supplies no new margin but doesn't end the item for its next block.
  const lazy =
    paragraph &&
    depth < parents.length &&
    !marked &&
    text &&
    (indented || !text.startsWith(">")) &&
    !interrupts;
  return {
    indented,
    interrupts,
    code: indented && (!paragraph || marked),
    lazy: !!lazy,
    text,
    // Only this prefix of the old list path still owns the line. A sibling
    // can introduce the same depth with a different marker width.
    retained: lazy ? parents.length : depth,
    margins: lazy ? parents : margins,
    margin: lazy ? parents[parents.length - 1] : margin,
    marker: marked,
  };
}

function afterQuote(
  body: string,
  start: number,
  parents: readonly number[],
): number {
  let at = start;
  // Each quote level can itself contain lists. A leaf block (paragraph or
  // fence) belongs to that whole path, not just to the outermost quote.
  const levels: (readonly number[])[] = [parents];
  let paragraph = false;
  let fence = "";
  while (at < body.length) {
    const nl = body.indexOf("\n", at);
    // Resolve physical tab stops before peeling off any container prefix.
    // Only block classification uses this line, never the submitted bytes.
    let extra = 0;
    let line = body
      .slice(at, nl < 0 ? body.length : nl)
      .replace(/\t/gu, (_, i: number) => {
        const width = 4 - ((i + extra) % 4);
        extra += width - 1;
        return " ".repeat(width);
      });
    for (let depth = 0; ; depth++) {
      const margins = levels[depth];
      const insideQuote = depth + 1 < levels.length;
      if (!insideQuote && fence) {
        const content = relativeLine(line, margins.at(-1) ?? 0);
        if (content !== null) {
          // Further markers inside a fence are literal, not new containers.
          if (closesFence(content, fence)) fence = "";
          break;
        }
        fence = ""; // The enclosing list item ended.
      }
      const item = listContent(line, margins, paragraph);
      const newItem = item.marker || item.margins.length !== margins.length;
      if (!depth && at !== start && newItem) return at;
      const quoted = !item.indented && item.text.startsWith(">");
      // Only paragraph text may continue lazily across missing markers.
      if (
        insideQuote &&
        !quoted &&
        paragraph &&
        !newItem &&
        item.text.trim() &&
        !item.interrupts
      )
        break;
      if (!depth && !quoted) return at;
      if (newItem || quoted !== insideQuote) {
        levels.length = depth + 1;
        paragraph = false;
        fence = "";
      }
      if (item.text || item.marker) levels[depth] = item.margins;
      if (quoted) {
        if (levels.length === depth + 1) levels.push([]);
        line = item.text.slice(item.text[1] === " " ? 2 : 1);
        continue;
      }
      fence = (!item.indented && openingFence(item.text)?.[1]) || "";
      paragraph =
        !!item.text.trim() &&
        !item.code &&
        !item.interrupts &&
        !(
          paragraph &&
          !item.indented &&
          !item.lazy &&
          headingUnderline.test(item.text)
        );
      break;
    }
    at = nl < 0 ? body.length : nl + 1;
  }
  return at;
}

// A table is a display block, not an expression spanning paragraphs. Match
// header and delimiter cell counts before treating any pipes as structural:
// a real assignment ending in bitwise OR must still await its operand.
function tableCells(line: string): string[] {
  const cells = line.trim().split(/(?<!\\)(?:\\\\)*\|/u);
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells;
}
// Fences and tables keep the margin they opened in. Don't consume a later
// item or top-level decision as the contents of a display inside a list.
function relativeLine(line: string, margin: number) {
  const { i, column } = indentation(line);
  if (i === line.length) return "";
  if (column < margin) return null;
  return " ".repeat(column - margin) + line.slice(i);
}

// An indented code block is one output, even if it contains blank lines,
// multiple decisions or no JSON at all. The margin belongs to its list item.
function afterIndentedCode(body: string, next: number, margin: number) {
  let end = next;
  for (let at = next; at < body.length; ) {
    const nl = body.indexOf("\n", at);
    const line = body.slice(at, nl < 0 ? body.length : nl);
    at = nl < 0 ? body.length : nl + 1;
    const { i, column } = indentation(line);
    if (i === line.length) continue;
    if (column < margin + 4) break;
    end = at;
  }
  return end;
}

function afterFence(body: string, nl: number, margin: number, fence: string) {
  for (let at = nl; at >= 0; ) {
    const start = at + 1;
    at = body.indexOf("\n", start);
    const line = relativeLine(
      body.slice(start, at < 0 ? body.length : at),
      margin,
    );
    // The fence cannot extend beyond its list item. Leave the outdented
    // line for block classification; it can open a sibling or a new verdict.
    if (line === null || closesFence(line, fence))
      return {
        content: body.slice(nl + 1, start).trim(),
        end: line === null ? start : at < 0 ? body.length : at + 1,
      };
  }
  throw new Error("Unclosed review fence");
}

function afterTable(
  body: string,
  { text: header, margin, interrupts }: ReturnType<typeof listContent>,
  nl: number,
): number {
  if (nl < 0 || !header || interrupts) return -1;
  const content = (start: number, end: number) =>
    relativeLine(body.slice(start, end < 0 ? body.length : end), margin);
  let end = body.indexOf("\n", nl + 1);
  const divider = content(nl + 1, end);
  if (!divider?.includes("|") || !/^ {0,3}[:|-][\t :|-]*$/u.test(divider))
    return -1;
  const cells = tableCells(divider);
  if (
    !cells.length ||
    cells.some((cell) => !/^:?-+:?$/u.test(cell.trim())) ||
    cells.length !== tableCells(header).length
  )
    return -1;
  while (end >= 0) {
    const start = end + 1;
    end = body.indexOf("\n", start);
    const row = content(start, end);
    if (!row?.trim() || /^ {0,3}>/u.test(row)) return start;
    const item = listContent(row, [], true);
    if (item.marker || item.interrupts) return start;
  }
  return body.length;
}

// Consume a tag (including quoted attributes), or the whole quotation/code
// element. Its contents aren't review syntax, even across blank lines.
const htmlTag =
  /<(\/?)([a-z][\w:-]*)(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;
const displayTag =
  /^(?:blockquote|q|code|pre|samp|kbd|template|del|s|strike|table|thead|tbody|tfoot|tr|th|td|caption)$/iu;
const rawTag = /^(?:script|style|textarea)$/iu;
function afterRawTag(body: string, at: number, name: string) {
  const close = new RegExp(`</${name}\\s*>`, "ig");
  close.lastIndex = at;
  if (close.exec(body)) return close.lastIndex;
  throw new Error("Unclosed raw review element");
}
function afterHtml(body: string, at: number): number {
  htmlTag.lastIndex = at;
  const opening = htmlTag.exec(body);
  if (!opening) return at;
  let i = htmlTag.lastIndex;
  const name = opening[2].toLowerCase();
  if (opening[1]) {
    if (rawTag.test(name) || displayTag.test(name))
      throw new Error("Unmatched review display tag");
    return i;
  }
  if (rawTag.test(name)) return afterRawTag(body, i, name);
  if (!displayTag.test(name)) return i;
  let depth = 1;
  while (i < body.length) {
    i = body.indexOf("<", i);
    if (i < 0) break;
    if (body.startsWith("<!--", i)) {
      i = body.indexOf("-->", i + 4);
      if (i < 0) break;
      i += 3;
      continue;
    }
    htmlTag.lastIndex = i;
    const tag = htmlTag.exec(body);
    if (!tag) {
      i++;
      continue;
    }
    i = htmlTag.lastIndex;
    if (!tag[1] && rawTag.test(tag[2])) i = afterRawTag(body, i, tag[2]);
    if (tag[2].toLowerCase() !== name) continue;
    depth += tag[1] ? -1 : 1;
    if (!depth) return i;
  }
  throw new Error("Unclosed review display element");
}

function delimiterFlanks(body: string, at: number, width: number) {
  const before = body[at - 1] ?? " ",
    after = body[at + width] ?? " ";
  const punct = /[\p{P}\p{S}]/u,
    space = /\s/u;
  return {
    opens:
      !space.test(after) &&
      (!punct.test(after) || space.test(before) || punct.test(before)),
    closes:
      !space.test(before) &&
      (!punct.test(before) || space.test(after) || punct.test(after)),
  };
}

function afterTicks(text: string, at: number, run: string) {
  const ticks = /`+/g;
  ticks.lastIndex = at;
  for (let close = ticks.exec(text); close; close = ticks.exec(text))
    if (close[0] === run) return ticks.lastIndex;
  return at;
}

function paragraphContinuation(
  body: string,
  nl: number,
  parents: readonly number[],
) {
  const next = body.indexOf("\n", nl + 1);
  const line = body.slice(nl + 1, next < 0 ? body.length : next);
  const item = listContent(line, parents, true);
  if (
    !item.text.trim() ||
    item.marker ||
    item.interrupts ||
    (!item.indented &&
      (item.text.startsWith(">") ||
        (!item.lazy && headingUnderline.test(item.text)) ||
        afterTable(body, item, next) >= 0))
  )
    return null;
  return { next, margins: item.margins };
}
// Inline delimiters can pair across soft continuations of this paragraph,
// never through another block (including the paragraph after a heading).
function paragraphEnd(
  body: string,
  start: number,
  parents: readonly number[],
  singleLine: boolean,
) {
  let nl = body.indexOf("\n", start);
  while (!singleLine && nl >= 0) {
    const continuation = paragraphContinuation(body, nl, parents);
    if (!continuation) break;
    parents = continuation.margins;
    nl = continuation.next;
  }
  return nl < 0 ? body.length : nl;
}

// Index paired strikethrough delimiters within this paragraph. A deleted
// record is opaque (as in <del>), not input to the decision/assignment lexer.
function deletions(
  body: string,
  start: number,
  end: number,
  atom: (text: string, at: number, offset: number) => string,
) {
  while (start && body[start - 1] === "\\") start--;
  const text = body.slice(start, end);
  const skip = new Map<number, number>();
  const opens: number[][] = [[], []];
  for (let i = 0; i < text.length; ) {
    const token = atom(text, i, start);
    const at = start + i;
    i += token.length;
    if (token === "\\" && /[\\`~]/u.test(text[i] ?? "")) i++;
    if (token[0] === "`") i = afterTicks(text, i, token);
    if (token === "<") {
      if (body.startsWith("<!--", at)) {
        const close = text.indexOf("-->", i + 3);
        if (close < 0) break;
        i = close + 3;
      } else i = Math.max(i, afterHtml(body, at) - start);
    }
    if (token !== "~") continue;
    while (text[i] === "~") i++;
    const width = start + i - at;
    if (width > 2) continue;
    const flank = delimiterFlanks(body, at, width);
    const stack = opens[width - 1];
    const open = flank.closes ? stack.pop() : undefined;
    if (open !== undefined) skip.set(open, start + i);
    else if (flank.opens) stack.push(at);
  }
  return skip;
}

// A link protects its destination, not an arbitrary suffix beginning with
// `](`. Stop at its own balanced close, respecting escapes and optional title.
function linkPath(body: string, open: number) {
  let i = open + 1;
  while (body[i] === " " || body[i] === "\t") i++;
  const angled = body[i] === "<";
  if (angled) i++;
  const start = i;
  let depth = 0;
  for (; i < body.length; i++) {
    const c = body[i];
    if (c === "\\" && /[\p{P}\p{S}]/u.test(body[i + 1] ?? "")) i++;
    else if (angled ? c === ">" : c === ")" && !depth) break;
    else if (c === "\n" || (!angled && /\s/u.test(c))) break;
    else if (!angled && c === "(") depth++;
    else if (!angled && c === ")") depth--;
  }
  if (depth || (angled && body[i] !== ">")) return null;
  const slash = body.slice(start, i).search(/\/[/*]/u);
  if (slash < 0) return null;
  const close =
    /(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\((?:\\.|[^)\\\n])*\)))?[ \t]*\)/uy;
  close.lastIndex = angled ? i + 1 : i;
  return close.test(body)
    ? { end: close.lastIndex, slash: start + slash }
    : null;
}

type ReviewGroup = { close: string; start: number; comma?: number | null };
function reviewGroup(open: string, start: number): ReviewGroup {
  return { close: open === "{" ? "}" : open === "[" ? "]" : ")", start };
}

// A mathematical interval can close with the other kind of bracket. The
// separator belongs to this group (not a nested call), and neither endpoint
// can contain a quoted or structured record. Never relax object framing.
function closesGroup(body: string, at: number, close: string, g: ReviewGroup) {
  if (close === g.close) return true;
  if (close === "}" || g.close === "}" || g.comma == null) return false;
  const endpoint = /^[\p{L}\p{M}\p{N}\p{Sm}\s_.,*/%^()[\]-]+$/u;
  return (
    endpoint.test(body.slice(g.start + 1, g.comma).trim()) &&
    endpoint.test(body.slice(g.comma + 1, at).trim())
  );
}

const pastOwner =
  "previous|prior|earlier|last|old|historical|archived|original";
const presentOwner = "current|present|new";
const artifact =
  "receipt|verdict|decision|submission|review|record|report|response|result|quotation|example|excerpt|sample|candidate|reviewer";
const historical = new RegExp(`\\b(?:${pastOwner})\\b`, "iu");
const current = new RegExp(`\\b(?:${presentOwner})\\b`, "iu");
const namesArtifact = new RegExp(`\\b(?:${artifact})\\b`, "iu");
// A record can be named as the subject of a complete sentence, not only
// as a title. Its predicate need not use a particular presentation verb.
const nominalCaption = new RegExp(
  `^(?:the|an?|my|our|${pastOwner}|${presentOwner}|${artifact})\\b.*\\b(?:${artifact})$`,
  "iu",
);
const historicalSubject = new RegExp(
  `^(?:(?:the|an?|my|our) )?(?:${pastOwner}) (?:${artifact})\\b`,
  "iu",
);
const chinesePast = /(?:上[次轮一]|先前|之前|以[前往]|旧|历史|原先)/u;
const chineseRecord = /(?:回执|裁决|决定|结论|记录|报告|审查|评审)/u;
const chineseCurrent = /(?:当前|本次|本轮|这[次轮])/u;
// A Chinese caption names the frame. 审查 in a verbal account of checking
// (or not checking) a repair isn't a caption just because it names a time.
const chineseNominal = new RegExp(
  `${chineseRecord.source}(?:如下|如下所示)?$`,
  "u",
);
const chineseAuthor = /(?:实施者|实现者|开发者|他们|他|她)/u;
const chineseAttributed = new RegExp(
  `${chineseAuthor.source}(?:的|(?:已)?(?:提交|提供|给出))`,
  "u",
);
const chinesePresenter = new RegExp(
  `^(?:(?:以下|以上|上述|下面|下文|上文)(?:是|为|仅?展示)?|(?:这|那|它)是|我(?:们)?(?:的|对)|${chineseAttributed.source})`,
  "u",
);
const chineseTimedTitle = new RegExp(
  `^(?:${chinesePast.source}|${chineseCurrent.source})(?:[^。！？：]*的)?${chineseRecord.source}`,
  "u",
);
// 对 <topic> 的 <decision>: bind the final 的 to the decision noun. Earlier
// 的 particles still belong to the topic's own noun phrase.
const choiceWord = "或者?|还是|抑或|而非|而不是";
const chineseChoice = new RegExp(`[，,、]?\\s*(?:${choiceWord})\\s*`, "u");
const chineseTopic = new RegExp(
  `(?:针对|关于|对)((?:[^，,。；：！？]|[，,](?=\\s*(?:${choiceWord})))+)的(?=(?:${chineseCurrent.source}|${chinesePast.source})?${chineseRecord.source}$)`,
  "u",
);
const chineseReportVerb = /(?:提交|提供|给出|作出|出具)/u;
const endsInReport = new RegExp(`${chineseReportVerb.source}$`, "u");
const agentReport = new RegExp(
  `^([^，,。；;]+?)${chineseReportVerb.source}`,
  "u",
);
// Look for a second subject or an agent introduced by 由, rather than
// guessing authorship from the modifiers of a coordinated action.
const chineseSource = `(?:${chineseAuthor.source}|我(?:们)?|你(?:们)?)`;
const alternativeSource = new RegExp(
  `^(?:${chineseSource}$|(?:${chineseSource}|[\\p{L}]+(?:者|员|团队|小组)|[a-z][\\w -]*).*${chineseReportVerb.source}$)`,
  "iu",
);
// Locate the agent of the reporting action independently of its adjuncts.
// 由 in 自由提交 and 他 in 其他 are not agents, nor is a named recipient.
const externalSubject = new RegExp(
  `^(${chineseAuthor.source})[^，,。；;的]*?${chineseReportVerb.source}`,
  "u",
);
// An unmarked subject can name the submitter too (我同事提交的本轮裁决).
// Match the relative clause naming the record, not an action in its topic.
const chinesePointerObject = "了?(?:如下|以下|上述|以上)(?:内容)?";
const pointedReport = new RegExp(
  `${chineseReportVerb.source}${chinesePointerObject}$`,
  "u",
);
const directReporter = new RegExp(
  `^([^，,。；;]+?)${chineseReportVerb.source}(?:(?:的|了?(?:这|那|该)[份个段]?)(?:${chineseCurrent.source}|${chinesePast.source})?${chineseRecord.source}|${chinesePointerObject})$`,
  "u",
);
const presentationLead =
  /^(?:(?:以下|以上|上述|下面|下文|上文)(?:是|为|仅?展示)?|(?:这|那|它)是)/u;
// The possessor slot is independent of the record's time. In particular
// it need not be a pronoun or a known job title (实施团队的本轮裁决).
const recordPossessor = new RegExp(
  `^([^，,。；;]+?)(?:的(?:${chineseCurrent.source}|${chinesePast.source})?|${chineseCurrent.source}|${chinesePast.source})${chineseRecord.source}(?:如下(?:所示)?)?$`,
  "u",
);
// The object of a temporal adjunct can have its own owners and times. Strip
// adjuncts only at the predicate, never from the name of a record's owner.
const attributedInput = new RegExp(
  `^${chineseSource}(?:${chinesePast.source}|${chineseCurrent.source})?(?:已|曾)?${chineseReportVerb.source}的`,
  "u",
);
const reportAdverbs = /(?:亲自|独立|直接|重新|立即|稍后|已经|已)+$/u;
const selfReporter = /^我(?:们)?(?:本人|自己)?$/u;
let chineseWords: Intl.Segmenter | undefined;
function reportingSubject(reporter: string) {
  // Only detach a temporal adjunct at the reporting predicate. Walk back to
  // its own 在/于, not across a second subject to a previous place or time.
  // 请 inside 在请…后 belongs to the preparation, not to the submission.
  const phrase = reporter.replace(reportAdverbs, "");
  if (!/[前后时]$/u.test(phrase)) return phrase;
  chineseWords ??= new Intl.Segmenter("zh", { granularity: "word" });
  let subject = phrase;
  let delegation = phrase.length;
  for (const { segment, index } of [
    ...chineseWords.segment(phrase),
  ].reverse()) {
    if (
      index + segment.length === subject.length &&
      !/^(?:之|以)?[前后时]$/u.test(segment)
    )
      break; // A manner adverb such as 按时 isn't the close of 在…时.
    if (segment === "由") {
      // A relative clause can name the producer of the data being checked,
      // rather than the producer of the decision: 由…提交的改动.
      if (!attributedInput.test(phrase.slice(index + 1))) delegation = index;
    } else if (/^(?:请|让|叫|派|托|委托|要求|安排|指派|交由)$/u.test(segment))
      delegation = index;
    // A subject pronoun can be one dictionary word with 在 (e.g. 我在).
    // A lexical 在 in the object (e.g. 存在) is not an adjunct opener.
    if (!/^(?:[我他她你]们?)?[在于]$/u.test(segment)) continue;
    const open = index + segment.length - 1;
    // 在会上请实施者… has a locative followed by a new actor; it is
    // not evidence that everything after 在 is the reviewer's adjunct.
    if (delegation < subject.length && delegation !== index + segment.length)
      break;
    subject = phrase.slice(0, open).replace(reportAdverbs, "");
    if (!/[前后时]$/u.test(subject)) break;
  }
  return subject;
}
function reportingAgent(phrase: string) {
  if (!chineseReportVerb.test(phrase)) return undefined;
  chineseWords ??= new Intl.Segmenter("zh", { granularity: "word" });
  const direct = directReporter.exec(phrase.replace(presentationLead, ""))?.[1];
  if (direct) {
    // Resolve the predicate of the record first. An earlier reporting
    // verb can be a relative clause inside the subject (我提交的报告的作者).
    for (const { index, segment } of chineseWords.segment(direct))
      if (segment === "由") return direct.slice(index + 1);
    return direct;
  }
  for (const { index, segment } of chineseWords.segment(phrase)) {
    if (segment === "由") {
      const marked = agentReport.exec(phrase.slice(index + 1));
      if (marked) return marked[1];
    } else {
      const subject = externalSubject.exec(phrase.slice(index));
      if (subject && !/[替向给为对]/u.test(phrase[index - 1] ?? ""))
        return subject[1];
    }
  }
  return undefined;
}
function chineseCaptionHead(clause: string) {
  const phrase = clause.replace(presentationLead, "");
  const reporter = directReporter.exec(phrase)?.[1];
  if (reporter) {
    const subject = reportingSubject(reporter);
    if (subject && subject !== reporter)
      clause =
        clause.slice(0, clause.length - phrase.length) +
        subject +
        phrase.slice(reporter.length);
  }
  const match = chineseTopic.exec(clause);
  let head = clause;
  if (match) {
    const prefix = clause.slice(0, match.index);
    // In <owner> 对 <topic> 的 <record>, the topic expands the owner's
    // modifier. Project the owner back to its possessive slot, not away.
    const link =
      prefix.replace(presentationLead, "") && !prefix.endsWith("的")
        ? "的"
        : "";
    head = prefix + link + clause.slice(match.index + match[0].length);
  }
  if (chineseChoice.test(head)) ambiguousAttribution();
  // A topic can itself compare reports. But if an arm separately
  // attributes the final decision, the final 的 is not unambiguously
  // the end of a topic. Don't erase that possible second submitter.
  const topic = match?.[1];
  if (topic && chineseChoice.test(topic)) {
    const alternatives = topic.split(chineseChoice).slice(1);
    if (
      alternatives.some(
        (arm) =>
          alternativeSource.test(arm.trim()) ||
          (endsInReport.test(arm.trim()) && reportingAgent(arm)),
      )
    )
      ambiguousAttribution();
    const right = alternatives.at(-1)!;
    // A complete first attribution followed by an unnamed alternative
    // isn't made current just by assuming the last 的 binds to 对.
    if (
      !chineseRecord.test(right) &&
      clause
        .split(chineseChoice)
        .slice(0, -1)
        .some((arm) => chineseTopic.test(arm))
    )
      ambiguousAttribution();
  }
  return head;
}
const chineseDenial = /(?:并?不是|并非|不属于)/u;
const chineseFrame =
  "(?:这|那|它|(?:这|那|该|上[述文]|以上)(?:份|个|段)?(?:回执|报告|裁决|对象|记录|JSON))";
const chineseIdentity = new RegExp(
  `^${chineseFrame}(?:是|${chineseDenial.source})`,
  "u",
);
// In a corrective identity, only the asserted complement names the frame.
// Anchor at the subject so a contrast *inside the topic* is not a correction.
const chineseCorrection = new RegExp(
  `^(${chineseFrame})?${chineseDenial.source}([^，,；;]+?)[，,]?\\s*而是\\s*(.+)$`,
  "u",
);
const chineseTrailingDenial = new RegExp(
  `^(${chineseFrame})?是(.+?)(?:[，,]\\s*(?:而(?:非|${chineseDenial.source})|${chineseDenial.source})|而(?:不是|非))(.+)$`,
  "u",
);
const chineseDisplay =
  /(?:输出|日志|示例|样例|范例|例子|摘录|引文|(?:示例|样例)(?:裁决|回执))(?:如下(?:所示)?)?$/u;
const countedChineseDisplay = new RegExp(
  `(\\d+|[零〇一二两三四五六七八九十百千万亿几多余来]+|若干|这些|以下各)(?:个|条|份|则|种|段)?${chineseDisplay.source}`,
  "u",
);
const chineseUnits = [
  ["亿", 100000000],
  ["万", 10000],
  ["千", 1000],
  ["百", 100],
  ["十", 10],
] as const;
function chineseDisplayCount(quantity: string): number {
  if (/^\d+$/u.test(quantity)) return Number(quantity) || Infinity;
  const digit = (s: string) =>
    s.length === 1
      ? "一二三四五六七八九".indexOf(s.replace("两", "二")) + 1 || Infinity
      : Infinity;
  for (const [unit, place] of chineseUnits) {
    const at = quantity.indexOf(unit);
    if (at < 0) continue;
    const high = quantity.slice(0, at),
      rest = quantity.slice(at + 1);
    if (rest.includes(unit)) return Infinity;
    const multiple =
      !high && place === 10
        ? 1
        : place >= 10000
          ? chineseDisplayCount(high)
          : digit(high);
    const low = rest ? chineseDisplayCount(rest.replace(/^[零〇]/u, "")) : 0;
    // Don't guess a colloquial or inexact quantity (一百二, 十几个).
    if (low >= place || (rest && !/^[零〇]/u.test(rest) && low < place / 10))
      return Infinity;
    return multiple * place + low;
  }
  return digit(quantity);
}
const topicLead = new RegExp(
  `^(?:(?:the|an?|my|our) )?(?:(?:${pastOwner}|${presentOwner}) )?`,
  "iu",
);
// An artifact can be named through a possessive. Only modifiers of that
// noun give it a time; don't match across an intervening predicate.
const namedArtifact = `(?:(?:the|an?|my|our|final|recorded|independent|code|${pastOwner}|${presentOwner}) )*(?:${artifact})`;
const startsArtifact = new RegExp(`^${namedArtifact}\\b`, "iu");
const captionNoun = new RegExp(
  `^${namedArtifact}(?:['’]s ${namedArtifact})*$`,
  "iu",
);

// Possessives name the author of a displayed artifact even without a time
// modifier. Test the head, never the topic of the reviewer's verdict.
const authorWord = "[\\p{L}\\p{N}_-]+";
const authorNoun = `(?!(?:I|we|you|he|she|they|it)\\b)${authorWord}(?: (?!the\\b|an?\\b|my\\b|our\\b|this\\b|that\\b)${authorWord})*`;
// In a noun-phrase position (object of presentation, or after a
// possessive), the head noun determines the artifact, not a vocabulary of
// allowed adjectives. Don't extend it through a second subject or option.
const compoundNoun = (head: string) =>
  `(?:(?:the|an?|my|our|this|that) )?(?:(?!(?:or|and|versus|the|an?|my|our|this|that|is|was)\\b)${authorWord} )*(?:${head})`;
const compoundArtifact = compoundNoun(artifact);
const artifactObject = new RegExp(`^${compoundArtifact}$`, "iu");
const frameMedium =
  /^(?:(?:the|this|that|an?) )?(?:json(?: (?:object|block))?|object|block)$/iu;
const possessedArtifact = new RegExp(
  `^(?:(${authorNoun})(?:['’]s|(?<=s)['’])|(his|her|their|your)) ${compoundArtifact}\\b`,
  "iu",
);
function externalPossession(head: string) {
  const possession = possessedArtifact.exec(head);
  return possession && !thisReviewer.test(possession[1] ?? possession[2])
    ? possession
    : null;
}
// Attribution can be active as well as possessive or passive. The subject
// supplies the author only for a presentation of the frame, not an account
// of reading or checking somebody else's work.
const reportingVerb =
  "submit(?:s|ted)?|provid(?:e[sd]?|ing)|issu(?:es?|ed)|writ(?:es?|ten)|wrote|produc(?:es?|ed)|return(?:s|ed)?|report(?:s|ed)?|present(?:s|ed)?|author(?:s|ed)?";
const framePointer =
  /^(?:it|(?:this|that|(?:the )?(?:following|preceding|above|below))(?: (?:content|text|material|value))?)$/iu;
const reportPredicate = new RegExp(
  `(?<!\\S)(?:${reportingVerb})(?=,|\\s|$)`,
  "giu",
);
const participle =
  /^(?:submitted|provided|issued|written|produced|returned|reported|presented|authored)$/iu;
// Grammatical position identifies action modifiers, not assertion force.
// Scope operators still qualify a complete indicative, on either side of it.
const modifierWord =
  /^(?:[a-z-]+ly|hereby|here|now|earlier|yesterday|once|perhaps|maybe|never|not)$/iu;
const pastAdjunct =
  /\b(?:previously|formerly|originally|historically|earlier|yesterday|once|had)\b/iu;
const nonAssertion =
  /\b(?:not|never|neither|no|if|unless|whether|hypothetical|conditional)\b/iu;
const restrictedScope =
  /\b(?:only|when|assuming|provided|pending|subject to|on condition|in theory|according to|suppose|supposing|may|might|could|would|should|will|shall|can|must|perhaps|maybe|conditionally|hypothetically|counterfactually|theoretically|allegedly|reportedly|purportedly|supposedly|ostensibly|apparently|seemingly|possibly|potentially|probably|presumably|conceivably|tentatively|provisionally|typically|usually|normally|rarely|hardly|scarcely|merely|hopefully|wishfully|doubtfully|putatively|speculatively|prospectively|notionally|fictionally|eventually|occasionally|experimentally|propositionally|arguably)\b/iu;
function qualifiedScope(text: string) {
  return nonAssertion.test(text) || restrictedScope.test(text);
}
const uncertainActor =
  /\b(?:and|or|versus|but|by|from|for|to|of|if|unless|whether|when|that|who|whose|not|never|only|no|may|might|could|would|will|shall|should|can|must|do|does|did|has|had|have|is|are|was|were)\b/iu;
function authorKind(name: string) {
  if (thisReviewer.test(name)) return "self";
  if (
    !nominalAuthor.test(name) ||
    reviewerOwner.test(name) ||
    uncertainActor.test(name) ||
    /\b(?:I|we|me|us)\b/iu.test(name)
  )
    return "ambiguous";
  return "external";
}

type FrameDirection = "next" | "previous" | "context";
function frameDirection(pointer: string): FrameDirection {
  if (backward.test(pointer)) return "previous";
  return forward.test(pointer) ? "next" : "context";
}

// Interpret qualities within a delimited modifier slot. Removing a
// qualification asserts the act (unconditional vs conditional). Derive
// manner from action qualities, not an inventory of affirmative captions;
// unfamiliar modifiers remain undecided. Scope operators take precedence.
const restriction = /^(?:conditional|qualified|reserved|equivocal|ambiguous)$/u;
const speechQuality =
  /^(?:direct|explicit|deliberate|express|solemn|clear|plain|open|public|firm|confident|prompt|free|willing|honest|candid|sincere|straightforward)$/u;
function mannerQuality(quality: string) {
  if (quality.startsWith("un") && restriction.test(quality.slice(2)))
    return true;
  // Simple qualities have no derivational marker. Relational adjectives,
  // participles and compounds can describe the manner of the same action.
  return (
    !restriction.test(quality) &&
    (speechQuality.test(quality) ||
      /[a-z](?:al|ful|less|ent|ant|ive|ous|handed|hearted|spoken|minded)$/u.test(
        quality,
      ))
  );
}
function actionForce(modifiers: string): ReportingClause["force"] {
  if (qualifiedScope(modifiers)) return "qualified";
  let past = false;
  for (const word of modifiers.toLowerCase().split(/\s+/u).filter(Boolean)) {
    if (pastAdjunct.test(word)) past = true;
    else if (
      !/^(?:has|have|been|is|was|were|are|do|does|did|hereby|here|now|and)$/u.test(
        word,
      )
    ) {
      const quality = word.endsWith("ly") ? word.slice(0, -2) : "";
      if (!mannerQuality(quality)) return "qualified";
    }
  }
  return past ? "historical" : "asserted";
}
const auxiliary =
  /^(?:has|have|had|do|does|did|may|might|could|would|will|can|should|must)$/iu;
function verbSlot(slot: string) {
  const words = slot ? slot.split(" ") : [];
  return words.every(
    (w, i) =>
      modifierWord.test(w) ||
      auxiliary.test(w) ||
      (/^and$/iu.test(w) &&
        modifierWord.test(words[i - 1] ?? "") &&
        modifierWord.test(words[i + 1] ?? "")),
  );
}
// Read a nominative (or a direct by-agent) from the start. Any remaining
// tokens have to constitute a verb slot; they cannot extend the byline.
function reportingSubjectEn(left: string) {
  const pronoun =
    /^(?:I(?: myself)?|we(?: ourselves)?|you|he|she|they)\b/iu.exec(left);
  if (pronoun)
    return { actor: pronoun[0], slot: left.slice(pronoun[0].length).trim() };
  const words = left.split(" ");
  let end = /^(?:the|an?|my|our|this)$/iu.test(words[0]) ? 1 : 0;
  if (!words[end] || !/^[\p{L}_-]+$/u.test(words[end])) return undefined;
  end++;
  while (
    end < words.length &&
    !modifierWord.test(words[end]) &&
    !auxiliary.test(words[end])
  )
    end++;
  return {
    actor: words.slice(0, end).join(" "),
    slot: words.slice(end).join(" "),
  };
}

interface ReportingClause {
  action: string;
  actor: string | undefined;
  author: ReturnType<typeof authorKind>;
  force: "asserted" | "historical" | "qualified";
  noun: ReturnType<typeof nounRoles>;
  pointer: string;
  direction: FrameDirection;
  disputed: boolean;
}

// Only a main reporting action can take the introduced block itself as its
// object. Inspection complements must point independently to an actual frame.
function parseReportingClause(
  clause: string,
  introduces: boolean,
  complementAt: number,
): ReportingClause | undefined {
  if (captionNoun.test(clause)) return undefined;
  let examined = 0;
  for (const verb of clause.matchAll(reportPredicate)) {
    if (++examined > 4) ambiguousAttribution();
    let scope = "",
      qualified = false;
    const action = verb[0];
    const left = clause.slice(0, verb.index).trim();
    let right = clause
      .slice(verb.index + action.length)
      .trim()
      .replace(/^,\s+(?=for )/iu, "");
    // In a copular identity the complement is a noun phrase, even when it
    // contains a word such as 'report'. Only a passive VP can replace it.
    const inComplement = verb.index >= complementAt;
    if (inComplement && !participle.test(action)) continue;
    const nominal = /^(?:report|present)$/iu.test(action);
    const subject = reportingSubjectEn(left);
    // Don't read a noun in the subject, title or topic as an elided verb.
    if (
      nominal &&
      (!subject ||
        /^(?:is|was|has|by|from|of|on|about|to)\b/iu.test(right) ||
        ((!right || /^for /iu.test(right)) &&
          !/\b(?:I|we|you|they)\b/iu.test(left) &&
          !subject.slot &&
          !/s$/iu.test(subject.actor)))
    )
      continue;
    function takeModifiers(text: string, fromEnd: boolean) {
      const words = text ? text.split(" ") : [];
      if (fromEnd) words.reverse();
      let i = 0;
      while (i < words.length && modifierWord.test(words[i])) {
        // A by-agent or purpose participant needs a head of its own: in
        // 'by Emily' the name is not a modifier of the action.
        if (
          fromEnd &&
          /^(?:by|for|of|from|the|an?)$/iu.test(words[i + 1] ?? "")
        )
          break;
        scope += ` ${words[i++]}`;
        if (
          /^and$/iu.test(words[i] ?? "") &&
          modifierWord.test(words[i + 1] ?? "")
        )
          i++;
      }
      const rest = words.slice(i);
      const result = (fromEnd ? rest.reverse() : rest).join(" ");
      return i && fromEnd ? result.replace(/,$/u, "") : result;
    }
    right = takeModifiers(right, true);
    right = takeModifiers(right, false);
    const aux =
      participle.test(action) &&
      / (?:is|was|were|are|(?:has|had|have)\b.*? been)\b/iu.exec(left);
    if (
      inComplement &&
      (!aux || !verbSlot(left.slice(aux.index + aux[0].length).trim()))
    )
      continue;
    const by = /^by (.+)$/iu.exec(right);
    const passive = participle.test(action) && (!left || !!aux || !!by);
    let actor: string | undefined, object: string;
    if (passive) {
      const agent = by && nounRoles(by[1]);
      if (agent && !agent.disputed && !agent.source) {
        const agentSlot = reportingSubjectEn(agent.head);
        actor = agentSlot?.actor;
        scope += ` ${agentSlot?.slot ?? ""}`;
        qualified ||= !verbSlot(agentSlot?.slot ?? "");
      }
      qualified ||= !!agent && qualifiedScope(right);
      object = aux ? left.slice(0, aux.index) : "";
      const slot = aux ? left.slice(aux.index + aux[0].length).trim() : left;
      scope += ` ${aux ? aux[0] : ""} ${slot}`;
      qualified ||= !verbSlot(slot);
    } else {
      actor = subject?.actor;
      const slot = subject?.slot ?? "";
      qualified ||= !verbSlot(slot);
      scope += ` ${slot}`;
      object = right;
    }
    const elidedPurpose = /^for /iu.test(object) && introduces;
    const noun = nounRoles(elidedPurpose ? `it ${object}` : object);
    const pointer = elidedPurpose ? "" : takeModifiers(noun.head, true);
    const implicit = !pointer && (passive || introduces);
    if (!pointer && !implicit) return undefined;
    noun.head = implicit
      ? "it"
      : framePointer.test(pointer)
        ? pointer
        : pointer
            .replace(
              /^(?:this|that|(?:the )?(?:following|preceding|above|below)) /iu,
              "",
            )
            .replace(/ (?:above|below)$/iu, "");
    if (
      !(
        framePointer.test(noun.head) ||
        artifactObject.test(noun.head) ||
        frameMedium.test(noun.head) ||
        displayObject.test(noun.head) ||
        captionNoun.test(noun.head) ||
        externalPossession(noun.head)
      )
    ) {
      if (
        !startsArtifact.test(noun.head) &&
        !explicitPointer(pointer) &&
        !namesArtifact.test(pointer)
      ) {
        // A clear non-frame object can be ordinary narrative. An
        // unbound qualifier on the introduced act is not such an object.
        if (
          !introduces ||
          (!qualified &&
            !qualifiedScope(object) &&
            !qualifiedScope(scope) &&
            !nominalRelation.test(`it ${object}`))
        ) {
          if (nominal) continue;
          return undefined;
        }
      }
      noun.disputed = true;
    }
    const author = actor ? authorKind(actor) : "ambiguous";
    return {
      action,
      actor,
      author,
      pointer,
      noun,
      direction: implicit && introduces ? "next" : frameDirection(pointer),
      disputed: noun.disputed || author === "ambiguous",
      force:
        qualified || qualifiedScope(object) ? "qualified" : actionForce(scope),
    };
  }
  return undefined;
}
const inspection = "checked|inspected|compared|examined|reviewed|verified|read";
const inspectionNarrative = new RegExp(
  `^(?:(?:I|we|the ${authorWord}) )?(?:(?:have|has|had|${authorWord}ly) )*(?:${inspection})\\b`,
  "iu",
);
const identityPredicate =
  "is|was|constitutes?|constituted|represents?|represented|(?:does|did) (?:not )?(?:constitute|represent)";
const identityStatement = new RegExp(
  `^(.+?) (${identityPredicate}) (.+)$`,
  "iu",
);
// Inspection can take a whole clause as its object. A verb inside that
// object doesn't present the following frame. A new coordinated main
// clause, unlike the complement of 'verified', can present it.
const coordinatedAssertion = /,\s*(?:and |but |then )?| (?:and|but|so|then) /iu;
// A determiner can introduce a document even if its name (e.g. proposal)
// isn't a kind of verdict. Without one, require a recognizable nominal
// head. In neither case read across a predicate to its object as that head.
const determinedNoun = new RegExp(
  `^(?:an?|the|my|our|this|that) ${authorWord}(?: ${authorWord})*$`,
  "iu",
);
const nominalRelation =
  / (about|as|at|by|for|from|in|of|on|to|with|without|under) /iu;
const predicateWord =
  /\b(?:not|yet|already|still|ever|never|been|being|is|are|was|were|that|which|who|and|or|but|[\p{L}]+(?:ing|ed|ly))\b/iu;
// A reference to the reviewing role can be ambiguous. Don't discard its
// denial as third-party, or treat it as an affirmative first-person claim.
const reviewerOwner =
  /^(?:myself|ourselves|(?:(?:my|our|this|the) )?(?:current )?(?:independent )?review(?:er)?)$/iu;
// A reporting purpose names an activity (possibly someone's review) with
// nominal complements. 'For all I know' is a stance, not such a purpose.
const purposeHead =
  /\b(?:review|inspection|approval|reference|record|feedback|comparison|[a-z]+(?:ation|sion|ment|ance|ing))$/iu;
// A direct source qualifies the record. Once a purpose starts, its own
// complements qualify that purpose ('for review of X by Y'), not the record.
function nounRoles(phrase: string) {
  const [subject, ...terms] = phrase.split(nominalRelation);
  const head = /^for$/iu.test(terms[0] ?? "")
    ? subject.replace(/,$/u, "")
    : subject;
  let source: string | undefined,
    sourceRelation: string | undefined,
    topic = false,
    purpose = false,
    disputed = false;
  for (let i = 0; i < terms.length; i += 2) {
    const rel = terms[i].toLowerCase(),
      value = terms[i + 1];
    if (
      /^(?:by|from|of)$/u.test(rel) &&
      !purpose &&
      !(rel === "of" && (topic || /\breview$/iu.test(head)))
    ) {
      if (source || topic) disputed = true;
      source = value;
      sourceRelation = rel;
    } else {
      topic = true;
      if (rel === "for") {
        purpose = true;
        if (!purposeHead.test(value)) disputed = true;
      }
      if (
        !/^(?:on|about|of|for|to)$/u.test(rel) &&
        !(purpose && /^(?:from|by)$/u.test(rel))
      )
        disputed = true;
      for (const part of value.split(/, (?:and |or )?| (?:and|or) /iu)) {
        const name = part.replace(topicLead, "");
        if (
          !/^[\p{L}\p{N}'’-]+(?: [\p{L}\p{N}'’-]+)*$/u.test(name) ||
          historical.test(name) ||
          current.test(name) ||
          /\b(?:the|my|our|if|unless|not|but)\b/iu.test(name) ||
          (purpose &&
            (qualifiedScope(name) ||
              /\b(?:yet|while|until|before|after|that|which|who|is|was|are|were|has|have|had)\b/iu.test(
                name,
              )))
        )
          disputed = true;
      }
    }
  }
  return { head, source, sourceRelation, disputed, purpose };
}
// Resolve the owner of a submission noun once, whether the caption asserts
// or denies that identity. 'For review by Pat' alone supplies no owner.
function submissionOwner(noun: ReturnType<typeof nounRoles>) {
  const { head, source, sourceRelation } = noun;
  const possession = possessedArtifact.exec(head);
  if (
    (!captionNoun.test(head) && possession?.[0] !== head) ||
    nonAssertion.test(head)
  )
    return "ambiguous";
  const possessive =
    possession?.[0] === head
      ? (possession[1] ?? possession[2])
      : /^(?:my|our) /iu.test(head)
        ? "me"
        : undefined;
  if (
    noun.disputed ||
    (source && (!/^(?:by|from)$/iu.test(sourceRelation ?? "") || possessive))
  )
    return "ambiguous";
  const owner = possessive ?? source;
  if (!owner) return undefined;
  return authorKind(owner);
}
function deniedIdentity(label: string) {
  const noun = nounRoles(label);
  const { head } = noun;
  if (noun.disputed) return false;
  if (/\bsubmission\b/iu.test(head))
    return /\bsubmission$/iu.test(head) && submissionOwner(noun) === "external";
  if (
    noun.source &&
    (!nominalAuthor.test(noun.source) || predicateWord.test(noun.source))
  )
    return false;
  if (
    captionNoun.test(head) ||
    draftLabel.test(head) ||
    exhibitHead.test(head) ||
    frameMedium.test(head)
  )
    return true;
  return (
    !predicateWord.test(head.replace(/^(?:this|that) /iu, "")) &&
    (determinedNoun.test(head) ||
      artifactObject.test(head) ||
      displayObject.test(head))
  );
}
function correctedIdentity(clause: string) {
  const correction = chineseCorrection.exec(clause);
  if (correction)
    return chineseNominal.test(correction[2]) ||
      chineseDisplay.test(correction[2])
      ? `${correction[1] ?? "这"}是${correction[3]}`
      : null;
  // Normalize either order to the same positive identity. A contrast
  // within 对 … 的裁决 is about the topic, not the identity of the frame.
  const trailing = chineseTrailingDenial.exec(clause);
  if (trailing) {
    const cut = (trailing[1]?.length ?? 0) + 1 + trailing[2].length;
    const topic = chineseTopic.exec(clause);
    if (!topic || cut < topic.index || cut >= topic.index + topic[0].length)
      return chineseNominal.test(trailing[3]) ||
        chineseDisplay.test(trailing[3])
        ? `${trailing[1] ?? "这"}是${trailing[2]}`
        : null;
  }
  const identity = frameIdentity(clause);
  if (!identity) return undefined;
  const first = /^not (.+?),?\s+but (?:rather )?(.+)$/iu.exec(identity.label);
  const pair =
    first ?? /^(.+?)(?:,\s*(?:but )?| but )not (.+)$/iu.exec(identity.label);
  if (!pair) return undefined;
  const denied = pair[first ? 1 : 2],
    asserted = pair[first ? 2 : 1];
  // Only a denied *identity* can be discarded. A negative predicate such
  // as 'not yet submitted' qualifies the verdict, in either clause order.
  return deniedIdentity(denied) ? `${identity.subject} is ${asserted}` : null;
}
function introductoryAdjunct(clause: string) {
  const comma = clause.indexOf(",");
  let qualification: ReportingClause["force"] = "asserted";
  if (comma > 0) {
    const prefix = clause.slice(0, comma);
    const purpose = /^for /iu.test(prefix) && nounRoles(`it ${prefix}`);
    const proviso =
      /^(?:if|unless|whether|assuming|supposing|provided|when|on condition|according to|in theory)\b/iu.test(
        prefix,
      );
    if (purpose || proviso || verbSlot(prefix)) {
      clause = clause.slice(comma + 1).trimStart();
      if (
        qualifiedScope(prefix) ||
        (purpose && (purpose.disputed || exhibitHead.test(prefix)))
      )
        qualification = "qualified";
      else if (!purpose) qualification = actionForce(prefix);
    }
  } else {
    const initial = /^(\S+) ((?:I|we|they|the|this) .+)$/iu.exec(clause);
    if (initial && modifierWord.test(initial[1])) {
      qualification = actionForce(initial[1]);
      clause = initial[2];
    }
  }
  return { clause, qualification };
}
function readReportingContext(
  clause: string,
  introduces: boolean,
  qualification: ReportingClause["force"],
) {
  const correction = correctedIdentity(clause);
  clause = correction ?? clause;
  const identity = frameIdentity(clause);
  const introduction =
    /^(?:(.*) )?(?:this|that|it|here|below) (?:is|was) (.+)$/iu.exec(clause);
  const complementAt = introduction
    ? clause.length - introduction[2].length
    : identity
      ? identity.subject.length
      : Infinity;
  const report = parseReportingClause(clause, introduces, complementAt);
  if (report && qualification !== "asserted" && report.force !== "qualified")
    report.force = qualification;
  return { clause, correction, identity, introduction, report };
}

// Select the governing clause before resolving the act. A coordinated
// assertion is independent; a checked complement can identify an exhibit
// by a pointer of its own, but cannot perform a submission.
function captionReading(
  text: string,
  position: "before" | "after" | "between" = "before",
) {
  const { clause: mainClause, qualification } = introductoryAdjunct(
    plainCaption(text),
  );
  let sentence = mainClause,
    inspected = false;
  const introduces = captionColon.test(text) || /^\s*#/u.test(text);
  const inspectionHead = inspectionNarrative.exec(sentence);
  let parsed: ReturnType<typeof readReportingContext> | undefined;
  if (inspectionHead) {
    sentence = sentence.slice(inspectionHead[0].length).trimStart();
    const next = coordinatedAssertion.exec(sentence);
    if (
      next &&
      !/\b(?:that|whether|if)\b/iu.test(sentence.slice(0, next.index))
    ) {
      const main = readReportingContext(
        sentence.slice(next.index + next[0].length),
        introduces,
        qualification,
      );
      if (main.identity || main.report) parsed = main;
    }
    if (!parsed) {
      inspected = true;
      if (!frameIdentity(sentence)) sentence = sentence.replace(/^that /iu, "");
    }
  }
  const context =
    parsed ??
    readReportingContext(sentence, introduces && !inspected, qualification);
  const { clause, correction, report, identity } = context;
  const pointer = report?.pointer ?? identity?.subject;
  if (
    inspected &&
    (!pointer ||
      !explicitPointer(pointer) ||
      (position === "between" && !backward.test(pointer)))
  )
    return undefined;
  const direction = report?.direction ?? frameDirection(pointer ?? clause);
  if (
    position !== "before" &&
    direction !== "previous" &&
    (introduces || direction === "next")
  )
    return undefined;
  if (
    position !== "before" &&
    !(
      direction === "previous" ||
      correction !== undefined ||
      chineseIdentity.test(clause) ||
      pointedReport.test(clause) ||
      identity ||
      draftRole(clause) ||
      report
    )
  )
    return undefined;
  const label =
    correction === null
      ? "exhibit"
      : (classifyCaption(context, text) ??
        (correction ? "exhibit" : undefined));
  if (label !== undefined) {
    if (qualification === "qualified") ambiguousAttribution();
    return {
      label:
        (inspected || qualification === "historical") && label === "submission"
          ? "exhibit"
          : label,
      direction,
    } as const;
  }
  return undefined;
}
const nominalAuthor = /^[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+)*$/iu;
const thisReviewer =
  /^(?:I(?: myself)?|we(?: ourselves)?|me|us|myself|ourselves|this review|(?:my|our|the current) (?:independent )?review)$/iu;
// Classify the noun naming the presented value, not the payload or the
// topic of a verdict ("my verdict on unit output" is still a verdict).
const displayNoun = `cop(?:y|ies)|reproductions?|quotations?|examples?|excerpts?|samples?|logs?|outputs?|diagnostics?|(?:example|sample) (?:${artifact}|JSON)`;
const exhibitHead = new RegExp(
  `^(?:(?:for|the|an?|my|our|${pastOwner}|${presentOwner}) )*(?:${displayNoun})$`,
  "iu",
);
const displayObject = new RegExp(`^${compoundNoun(displayNoun)}$`, "iu");
const pluralExhibit =
  /\b(?:copies|reproductions|quotations|examples|excerpts|samples|logs|outputs|diagnostics)$/iu;
const cardinalWords =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const decades = "twenty thirty forty fifty sixty seventy eighty ninety".split(
  " ",
);
function englishDisplayCount(quantity: string) {
  if (/^\d+$/u.test(quantity)) return Number(quantity) || undefined;
  const words = quantity.toLowerCase().split(/[ -]/u);
  const small = (word: string) => cardinalWords.indexOf(word) + 1;
  let value = 0;
  if (words[1] === "hundred") {
    const units = small(words[0]);
    if (!units || units > 9) return undefined;
    value = units * 100;
    words.splice(0, words[2] === "and" ? 3 : 2);
  }
  if (!words.length) return value;
  if (words.length === 1 && small(words[0])) return value + small(words[0]);
  const tens = decades.indexOf(words[0]);
  const units = words.length === 1 ? 0 : small(words[1]);
  if (tens < 0 || units > 9 || words.length !== (units ? 2 : 1))
    return undefined;
  return value + (tens + 2) * 10 + units;
}
// The quantity belongs to the presented noun, not a test count in its topic.
// An open-ended series needs another attribution to identify a submission.
function countedDisplays(head: string) {
  if (!pluralExhibit.test(head)) return undefined;
  const quantity =
    /^(?:(?:here|these|below) are )?(?:(?:the|following|next) )*([\w -]+) \w+$/iu.exec(
      head,
    )?.[1];
  return quantity ? englishDisplayCount(quantity) : undefined;
}

// A caption attributes *this frame*, not all subsequent decisions. An
// unresolved attribution is neither an exhibit to skip nor evidence to use:
// invalidate the message, just as for two incompatible outer decisions.
const backward = /\b(?:above|preceding)\b|(?:以上|上述|上文|上面)/iu;
const forward = /\b(?:below|following)\b|(?:以下|下文|下面|如下)/iu;
function explicitPointer(subject: string) {
  return (
    /^(?:this|that|it|here)\b/iu.test(subject) ||
    forward.test(subject) ||
    backward.test(subject)
  );
}
function pointsToFrame(subject: string) {
  const noun = subject.replace(
    /^(?:the )?(?:following|preceding|above) | (?:above|below)$/iu,
    "",
  );
  return (
    framePointer.test(subject) ||
    /^here$/iu.test(subject) ||
    frameMedium.test(noun) ||
    ((captionNoun.test(noun) || artifactObject.test(noun)) &&
      (explicitPointer(subject) ||
        (!historical.test(noun) && !current.test(noun))))
  );
}

function frameIdentity(clause: string) {
  const identity = identityStatement.exec(clause);
  if (!identity || !pointsToFrame(identity[1])) return null;
  // “does not constitute my submission” denies the very same identity as
  // “is not my submission”, including when it follows the displayed JSON.
  return {
    subject: identity[1],
    label: /\bnot\b/iu.test(identity[2]) ? `not ${identity[3]}` : identity[3],
  };
}

type FrameRole = "exhibit" | "display" | "draft" | "submission";
// A plain plural caption can name a single collection (e.g. a table).
// An explicitly quantified series, even an inexact one, counts peer values.
type DisplayCount = number | "collection";
type Caption = FrameRole | { role: "display"; count: DisplayCount };
// Plain drafts remain possible decisions for comparison, but can't submit
// by themselves. A label that explicitly withholds submission is an exhibit.
const draftLabel =
  /^(?:(?:only|just|merely) )?(?:(?:an?|the|my|our) )?(?:unsubmitted )?draft(?: (?:verdict|decision|receipt|report|review))?(?: only)?$/iu;
function draftRole(label: string): FrameRole | undefined {
  // A negative title and the complement of “this is …” have the same
  // force. Neither the copula nor a first-person possessive is required.
  const denied = /^not (.+)$/iu.exec(label)?.[1].split(nominalRelation)[0];
  if (
    denied &&
    (startsArtifact.test(denied) ||
      artifactObject.test(denied) ||
      possessedArtifact.test(denied))
  )
    return "exhibit";
  if (draftLabel.test(label))
    return /\b(?:unsubmitted|only|just|merely)\b/iu.test(label)
      ? "exhibit"
      : "draft";
  if (
    /(?:^|,\s*(?:but )?)(?:unsubmitted|not (?:yet )?submitted)(?:$| (?:for|to|as|by|in|on|with)\b)/iu.test(
      label,
    )
  )
    return "exhibit";
  return undefined;
}

// Return undefined for narrative that doesn't present a decision. In
// particular, a second sentence of commentary doesn't erase the first
// sentence's attribution. An explicit new caption takes precedence.
function ambiguousAttribution(): never {
  throw new Error("Ambiguous review attribution");
}
const captionColon = /[:：][*_#\s]*$/u;
function plainCaption(text: string) {
  return (
    text
      .trim()
      .replace(/\s+/gu, " ")
      // Attribute the visible caption, including emphasis on just one word.
      .replace(
        /(?<![\\*_])(\*{1,3}|_{1,3})(?![\s*_])([^*_]+?)(?<!\s)\1(?![*_])/gu,
        "$2",
      )
      .replace(/^[-+*#_ ]+|[\s*_#:：]+$/gu, "")
      // Normalize the visible caption only, never the submitted JSON.
      .replace(/\b(is|was|does|did)n['’]t\b/giu, "$1 not")
      .replace(/\b(it|that|here)['’]s\b/giu, "$1 is")
  );
}
function classifyCaption(
  context: ReturnType<typeof readReportingContext>,
  text: string,
): Caption | undefined {
  const { clause, identity, report: reported } = context;
  if (
    chineseDisplay.test(clause) &&
    (captionColon.test(text) ||
      /^\s*#/u.test(text) ||
      chineseIdentity.test(clause) ||
      chinesePresenter.test(clause) ||
      countedChineseDisplay.exec(clause)?.index === 0)
  ) {
    const quantity = countedChineseDisplay.exec(clause)?.[1];
    if (!quantity) return "display";
    return { role: "display", count: chineseDisplayCount(quantity) };
  }
  // A displayed record whose owner we cannot establish is not an implicit
  // submission. For a mixed attribution, keep the entire message undecided.
  if (
    (chineseRecord.test(clause) &&
      (chineseIdentity.test(clause) ||
        (chineseNominal.test(clause) &&
          (chinesePresenter.test(clause) ||
            chineseTimedTitle.test(clause) ||
            reportingAgent(clause) ||
            recordPossessor.test(clause) ||
            /[:：][*_\s]*$/u.test(text))))) ||
    (pointedReport.test(clause) && reportingAgent(clause))
  ) {
    const head = chineseCaptionHead(clause);
    if (chineseDenial.test(head)) {
      // Negating somebody else's authorship is not a submission either.
      if (
        chineseAttributed.test(head) ||
        reportingAgent(head) ||
        chinesePast.test(head)
      )
        ambiguousAttribution();
      return "exhibit";
    }
    if (chinesePast.test(head)) {
      if (chineseCurrent.test(head)) ambiguousAttribution();
      return "exhibit";
    }
    const possessor = recordPossessor.exec(
      head.replace(presentationLead, ""),
    )?.[1];
    const agent = reportingAgent(head) ?? possessor;
    // 本轮的裁决 names a time, not a person. Only a whole temporal
    // modifier gets this reading; 本轮 never authenticates some other owner.
    const timeOnly =
      !!possessor && chineseCurrent.exec(possessor)?.[0] === possessor;
    if (
      chineseAttributed.test(head) ||
      (agent && !timeOnly && !selfReporter.test(agent))
    )
      return "exhibit";
    if (agent || chineseCurrent.test(head) || /我(?:们)?的/u.test(head))
      return "submission";
  }
  // In a presenting clause the complement, not the preceding narrative,
  // names the record ("… failed and here is my verdict").
  const introduction = reported ? null : context.introduction;
  const presentation = introduction?.[2] ?? identity?.label;
  const draft = draftRole(presentation ?? clause);
  if (draft) return draft;
  const lead = introduction?.[1] ?? "";
  const frontedSource = /^(from|by) (.+),$/iu.exec(lead);
  const phrase = presentation ?? clause;
  const roles = reported?.noun ?? nounRoles(phrase);
  const { head } = roles;
  const sources = [frontedSource?.[2], roles.source].filter(
    (s): s is string => s !== undefined,
  );
  const count = countedDisplays(head);
  const display =
    count !== undefined ||
    exhibitHead.test(head) ||
    ((captionColon.test(text) ||
      presentation ||
      reported ||
      /^\s*#/u.test(text)) &&
      displayObject.test(head));
  if (!display && !namesArtifact.test(clause) && !presentation && !reported)
    return undefined;
  if (reported && (reported.disputed || reported.force === "qualified"))
    ambiguousAttribution();
  // A third party's *current* report is still that party's report. Do not
  // let a time adjective, or the absence of one, confer reviewer authorship.
  const externalHead = !!externalPossession(head);
  if (
    /^(?:if|unless|whether)\b/iu.test(lead) ||
    /\bor[, ]*$/iu.test(lead) ||
    (externalHead && /\b(?:or|versus)\b/iu.test(head))
  )
    ambiguousAttribution();
  const submission = /\bsubmission$/iu.test(head);
  const owner = submission ? submissionOwner(roles) : undefined;
  if (owner === "ambiguous") ambiguousAttribution();
  const noun =
    owner ||
    captionNoun.test(head) ||
    (reported && framePointer.test(head)) ||
    ((reported ||
      presentation ||
      /^(?:from|by)$/iu.test(roles.sourceRelation ?? "")) &&
      (artifactObject.test(head) || frameMedium.test(head)));
  if (!display && !externalHead && !noun) {
    if (historicalSubject.test(head)) {
      if (current.test(phrase)) ambiguousAttribution();
      return "exhibit";
    }
    // An unresolved attribution isn't uncited. A narrative fragment, e.g.
    // the trailing adjunct of a quotation, isn't itself an attribution.
    if (
      (presentation && namesArtifact.test(phrase)) ||
      (roles.source !== undefined &&
        namesArtifact.test(head) &&
        (startsArtifact.test(head) || explicitPointer(head))) ||
      (historical.test(phrase) &&
        (/[:：][*_\s]*$/u.test(text) ||
          nominalCaption.test(head) ||
          backward.test(clause) ||
          forward.test(clause) ||
          roles.source !== undefined))
    )
      ambiguousAttribution();
    return undefined;
  }
  if (roles.disputed) ambiguousAttribution();
  if (submission && !owner && !reported && !sources.length && roles.purpose)
    return "exhibit";
  let past =
      reported?.force === "historical" ||
      historical.test(head) ||
      historical.test(reported?.actor ?? ""),
    now = current.test(head) || current.test(reported?.actor ?? ""),
    external =
      externalHead || owner === "external" || reported?.author === "external";
  for (const source of sources) {
    const kind = authorKind(source);
    if (kind === "ambiguous" && !(display && externalPossession(source)))
      ambiguousAttribution();
    external ||= kind !== "self";
    past ||= historical.test(source);
    now ||= current.test(source);
  }
  if (past && now) ambiguousAttribution();
  if (external && !past && /^(?:my|our)\b/iu.test(head)) ambiguousAttribution();
  if (display)
    return pluralExhibit.test(head)
      ? {
          role: "display",
          count: count ?? (exhibitHead.test(head) ? "collection" : Infinity),
        }
      : "display";
  if (past || external) return "exhibit";
  // A medium or an unowned report title names a document, not the act of
  // submitting one. Neither ends an existing exhibit series by itself.
  if (
    !reported &&
    !now &&
    !sources.length &&
    /\breport$/iu.test(head) &&
    !/^(?:my|our) /iu.test(head)
  )
    return undefined;
  // Presenting a serialization is not a claim to have submitted it. Keep
  // the frame's existing attribution (if any) across neutral format cues.
  if (frameMedium.test(head) && !reported && sources.length === 0)
    return lead ? captionReading(lead)?.label : undefined;
  return "submission";
}

function* captionParts(prose: string) {
  let start = 0;
  for (const cut of prose.matchAll(
    /[.!?。！？;；]|\n[ \t]*\n|(?<=[:：][*_ \t]*)\n/gu,
  )) {
    if (cut.index > start) yield { text: prose.slice(start, cut.index), start };
    start = cut.index + cut[0].length;
  }
  if (start < prose.length) yield { text: prose.slice(start), start };
}

function displayCaption(
  before: string,
): { role: FrameRole; start: number; count?: DisplayCount } | undefined {
  // Neither paragraph breaks nor format descriptions introduce a new
  // author. Remember which caption to spend when its value is only data.
  for (const { text, start } of [...captionParts(before)].reverse()) {
    const label = captionReading(text)?.label;
    if (label !== undefined)
      return {
        ...(typeof label === "string" ? { role: label } : label),
        start,
      };
  }
  return undefined;
}

// Partition the prose between records. Only a backward attribution belongs
// to the preceding frame; a heading or a caption introducing the next one
// cannot invalidate an earlier decision. Both use the same ownership rules.
function attributedEnd(prose: string, betweenFrames: boolean) {
  for (const { text, start } of captionParts(prose)) {
    const reading = captionReading(text, betweenFrames ? "between" : "after");
    if (reading) {
      const { label, direction } = reading;
      const role = typeof label === "object" ? label.role : label;
      // An explicit backward signature is spent too; it cannot authorize
      // the next peer or turn a displayed peer into an independent one.
      if (role === "submission" && direction !== "previous") continue;
      const end = start + text.length;
      // 'This is the old receipt.' between two uncited frames could point
      // either way. Don't silently select one of them as current.
      if (
        betweenFrames &&
        direction !== "previous" &&
        displayCaption(prose.slice(end)) === undefined
      )
        ambiguousAttribution();
      return { end, role };
    }
  }
  return undefined;
}

/** Consume the whole message in order. A frame is either display material or
 * one possible outer decision. Never start a new frame inside either one. */
function reviewFrames(body: string) {
  const malformed = () => {
    throw new Error("Incomplete review frame");
  };
  if (Buffer.byteLength(body) > RECORD_BYTES) malformed();
  body = body.replace(/\r\n?/gu, "\n");
  // A numeric unit mark belongs to the preceding number (14", 5'10").
  const ordinary =
    /[\t \r]+|\n|[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*(?:['’]|(?<=\p{Nd})")?|`+|=>|\?\?|\?\.|[\s\S]/guy;
  const singleString = /'(?:[^'\\\n]|\\[\s\S])*'/uy;
  const doubleString = /"(?:[^"\\]|\\[\s\S])*"/uy;
  const shortYear = /'\d{2}s?(?![\p{L}\p{N}_])/uy;
  const quotes = new Map(
    ['""', "''", "‘’", "“”", "«»", "‹›", "「」", "『』", "｢｣"].map(
      (pair) => [pair[0], pair[1]] as const,
    ),
  );
  const marks = new RegExp(
    `\\\\[\\s\\S]|[{${[...quotes].flat().join("")}]`,
    "gu",
  );
  const key = /\{\s*"(?:[^"\\\n]|\\.)*"\s*:/uy;
  // A displayed JSON sample owns its string delimiters, not the surrounding
  // prose. Walk only its contiguous tokens: the sample needn't be complete
  // and can't borrow a brace or a string terminator from a later paragraph.
  function quotedObjectEnd(text: string, at: number) {
    const tokens =
      /\s+|"(?:[^"\\\n]|\\.)*"|[{}[\],:]|true|false|null|-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?/uy;
    let end = at,
      depth = 1;
    tokens.lastIndex = end;
    for (let t = tokens.exec(text); t; t = tokens.exec(text)) {
      end = tokens.lastIndex;
      if (t[0] === "{") depth++;
      if (t[0] === "}" && !--depth) break;
    }
    return { end, complete: !depth };
  }
  let words: Intl.Segmenter | undefined;
  // Only the flanking code points participate in a word-internal mark. Do
  // not segment the entire selected message again for every apostrophe.
  function withinWord(text: string, mark: number) {
    const from = Math.max(0, mark - 2);
    words ??= new Intl.Segmenter("und", { granularity: "word" });
    return words.segment(text.slice(from, mark + 3)).containing(mark - from)
      ?.isWordLike;
  }
  const possessive =
    /(?<=[sS])['’](?:[^\S\n]+|[^\S\n]*\n[^\S\n]*)(?=[\p{L}\p{N}_])/uy;
  // Two possessive-looking closers can straddle a record. Require evidence
  // *outside the opening quote* for the short reading: the writer names or
  // inspects a term. Neither the spelling of that term nor a preposition
  // inside a quoted passage establishes where the passage ends.
  const namesTerm =
    /\b(?:called|named|labeled|labelled|(?:labels?|names?|calls?) (?:the|this|that) [\p{L}-]+)\s*$/iu;
  const term =
    "label|name|term|title|word|phrase|literal|identifier|heading|caption|string|symbol";
  const namedSubject = new RegExp(
    `(?:^|[.!?]\\s+|\\n\\s*\\n)\\s*(?:(?:the|an?|this|that|my|our) [\\p{L}-]+|(?:${term}))\\s*$`,
    "iu",
  );
  // A noun in object position can name a whole archived string. Unlike a
  // naming predicate or subject, it isn't proof of a short label by itself.
  // The remaining sentence can corroborate a mention by qualifying where,
  // how, or how often the inspection happened.
  const mentionObject = new RegExp(
    `\\b(?:${inspection})(?: (?:the |this |that )?(?:${term}))?\\s*$`,
    "iu",
  );
  const mentionAdjunct =
    /^\s+(?:(?:once|twice|thrice|again|[\p{L}-]+ly|[\p{L}\p{N}-]+ times?)(?=[\s.!?])(?:\s+|(?=[.!?])))*(?:(?:in|on|at|with|across|between) (?:both|all|each|every|the|this|that|these|those) [^\n.!?]+)?[.!?]/iu;
  // A separate note starts a block, not necessarily a capitalized sentence.
  const noteAfterRecord =
    /^[.!?。！？]?(?:[ \t]*\n[ \t]*(?:`{3,}|~{3,})[ \t]*)?[ \t]*\n[ \t]*\n/u;
  function introducesSeparateRecord(lead: string) {
    const prose = lead.replace(
      /\n[\t ]*(?:`{3,}|~{3,})(?:json)?[\t ]*\n\s*$/iu,
      "",
    );
    // The paragraph containing the ambiguous mark must finish independently
    // of the record. It may contain any number of explanatory sentences.
    const paragraph = prose.split(/\n[ \t]*\n/u, 1)[0];
    return (
      /[.!?。！？](?=\s|$)/u.test(paragraph) &&
      (paragraph === prose || /[.!?。！？]\s*$/u.test(paragraph))
    );
  }
  const wordAfter = /[\p{L}\p{N}_]/uy;
  const wordBefore = /(?<=[\p{L}\p{N}_])/uy;
  function atom(text: string, at: number, source = false, offset = 0) {
    const open = text[at];
    const close = quotes.get(open);
    if (!close) {
      ordinary.lastIndex = at;
      return ordinary.exec(text)![0];
    }
    if (source) {
      const string = open === "'" ? singleString : doubleString;
      string.lastIndex = at;
      const literal = string.exec(text);
      if (literal) return literal[0];
    }
    shortYear.lastIndex = at;
    const year = !source && shortYear.exec(text);
    marks.lastIndex = at + 1;
    let possibleEnd = at + 1,
      nested = 0,
      literalUntil = 0,
      objectEnd = -1,
      inlineEnd = -1,
      separateEnd = -1,
      quotedRecord = false;
    function ambiguousCloser(mark: number) {
      if (objectEnd >= 0) {
        if (
          separateEnd < 0 &&
          inlineEnd >= 0 &&
          noteAfterRecord.test(text.slice(objectEnd, mark))
        )
          separateEnd = inlineEnd;
        // Keep lexing. A later unequivocal delimiter can settle what was
        // only a possible possessive (or unit mark) on this reading.
        quotedRecord = true;
        inlineEnd = objectEnd = -1;
      }
      possibleEnd = mark + 1;
    }
    for (let m = marks.exec(text); m; m = marks.exec(text)) {
      if (m[0] === "{") {
        key.lastIndex = m.index;
        if (m.index < literalUntil || !key.test(text)) continue;
        const sample = quotedObjectEnd(text, key.lastIndex);
        // If this is just a prefix, no internal lexer gets to consume an
        // unambiguous typographic closer on behalf of a broken string.
        if (open !== close && !sample.complete) literalUntil = sample.end;
        else marks.lastIndex = sample.end;
        if (objectEnd < 0) {
          const short =
            possibleEnd > at + 1
              ? possibleEnd
              : at + (year ? year[0].length : 0);
          // In a clause introducing a quotation, a compound possessive
          // inside it is not a quoted label in the surrounding sentence.
          // Once a record was enclosed, its subsequent closer can instead
          // finish that quotation before the next, independent submission.
          if (
            short > at &&
            introducesSeparateRecord(text.slice(short, m.index))
          ) {
            const prefix = captionBefore(offset + at);
            // An elision can be a numeric modifier in a noun phrase, a
            // parenthetical date or a field value. Merely following a word
            // (as in “they wrote '90s…”) doesn't establish that reading.
            const date =
              year &&
              (ends.at(-1)?.close === text[short] ||
                /\b(?:the|these|those|in|from|since|during)\s*$/iu.test(
                  prefix,
                ) ||
                (/:\s*$/u.test(prefix) &&
                  !["exhibit", "display"].includes(
                    displayCaption(prefix)?.role ?? "",
                  )));
            const label = text.slice(at + 1, short - 1);
            const mention =
              possibleEnd === short &&
              !/[\n{}]/u.test(label) &&
              (namesTerm.test(prefix) ||
                namedSubject.test(prefix) ||
                (mentionObject.test(prefix) &&
                  mentionAdjunct.test(text.slice(short, m.index))));
            if (quotedRecord || mention || date) inlineEnd = short;
          }
        }
        objectEnd = sample.end;
      } else if (m[0] === close) {
        if (close === "'" || close === "’") {
          wordAfter.lastIndex = marks.lastIndex;
          if (wordAfter.test(text)) {
            wordBefore.lastIndex = m.index;
            if (wordBefore.test(text)) {
              // Infix apostrophes belong to words (don't, l’avis). Adjacent
              // words needn't have spaces around a real quotation delimiter.
              if (withinWord(text, m.index)) continue;
            } else if (close === "'") break;
          }
          // A plural possessive stays attached across a soft wrap. Prefer a
          // distinct closing mark, including one followed by attribution.
          possessive.lastIndex = m.index;
          if (possessive.test(text)) {
            if (!nested) ambiguousCloser(m.index);
            continue;
          }
        } else if (
          close === '"' &&
          possibleEnd > at + 1 &&
          /\s/u.test(text[m.index - 1]) &&
          !/\s/u.test(text[marks.lastIndex] ?? " ")
        ) {
          // A new opening quotation after an ambiguous closer belongs to
          // the next passage. Don't extend this quote to its opening mark.
          break;
        }
        if (
          (close === "'" || close === '"') &&
          /\p{Nd}/u.test(text[m.index - 1])
        ) {
          // The same prime may denote feet/inches or close the quotation.
          ambiguousCloser(m.index);
          continue;
        }
        if (!nested) return text.slice(at, marks.lastIndex);
        nested--;
      } else if (open !== close && m[0] === open) {
        nested++;
      } else if (
        open === "'" &&
        m[0] === '"' &&
        !/\p{Nd}/u.test(text[m.index - 1])
      ) {
        doubleString.lastIndex = m.index;
        if (doubleString.test(text)) marks.lastIndex = doubleString.lastIndex;
      }
    }
    if (separateEnd >= 0) return text.slice(at, separateEnd);
    return year && possibleEnd === at + 1
      ? year[0]
      : text.slice(at, possibleEnd);
  }
  const ends: ReviewGroup[] = [];
  // A slash-bearing path in text ends at the token boundary (or when we
  // leave its enclosing group), not at the end of the line like a comment.
  const pathTail = /\/[/*][^\s<>"'`{}]+/uy;
  const globSegment = /\/\*+(?:\.[\p{L}\p{N}_-]+|\/[\p{L}\p{N}_.-]+)/uy;
  // Mixed prose and source examples have ambiguous tokens. Ask the Node TS
  // syntax reader about the enclosing clause, never execute the example or
  // classify its words as English. Bound aggregate work as well as input size.
  let syntaxBudget = RECORD_BYTES * 8;
  function syntax(text: string) {
    syntaxBudget -= Math.max(512, text.length);
    if (syntaxBudget < 0) malformed();
    try {
      stripTypeScriptTypes(text);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ERR_INVALID_TYPESCRIPT_SYNTAX") return false;
      // Parsing succeeded; e.g. an enum can't be *stripped*. We need no JS.
      if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return true;
      throw error;
    }
  }
  let clauseStart = 0,
    previousLine = 0;
  function clauseStarts() {
    return new Set([
      Math.max(lineStart, clauseStart),
      Math.max(previousLine, clauseStart),
      clauseStart,
    ]);
  }
  function sourceClause(text: string) {
    return syntax(text) || syntax(`async function* f(){${text}\n}`);
  }
  // If the source reading needs a continuation, it must occur in this
  // message. Test through a statement boundary, not a convenient token
  // inside a prose line (e.g. the ')' of a numbered note).
  function continuedSource(
    head: string,
    rest: string,
    required?: string,
    parses = sourceClause,
  ) {
    // No statement can finish before its required delimiter. In particular
    // don't repeatedly probe a long verdict following an ordinary link.
    const at = required ? rest.indexOf(required) : rest.search(/\S/u);
    if (at < 0) return false;
    const boundary = /[;\n]\s*|$/gu;
    boundary.lastIndex = at;
    for (let m = boundary.exec(rest); m; m = boundary.exec(rest)) {
      const tail = rest.slice(0, m.index + Number(m[0][0] === ";"));
      if (parses(head + tail)) return true;
      if (!m[0]) break;
    }
    return false;
  }
  // Quoted member names distinguish an object *value* from a JS block:
  // `export default {"k":0}` is code; `Verdict: {"k":0}` is not. Split
  // the marker across a newline so a line comment can't swallow the probe.
  function ownsObject(at: number, starts = clauseStarts(), end?: number) {
    for (const from of starts) {
      const prefix = body.slice(from, at);
      if (!prefix.trim()) continue;
      const sample = `${prefix}{"k":(\n0)}`;
      if (
        sourceClause(sample) ||
        (end !== undefined &&
          prefix.includes("?") &&
          continuedSource(sample, body.slice(end), ":"))
      )
        return true;
    }
    return false;
  }
  function sourceStringAt(at: number) {
    if (assignment || ownsObject(at)) return true;
    const group = ends.at(-1);
    if (group?.close === "}") return true;
    singleString.lastIndex = at;
    if (!singleString.test(body)) return false;
    // A source literal can close immediately before a keyword (`'x'as T`),
    // even as the first operand of a conditional. Test the actual enclosing
    // statement, not just the characters touching its possible closing mark.
    const end = singleString.lastIndex;
    const nl = body.indexOf("\n", end);
    const starts = clauseStarts();
    // Parentheses and brackets occur in narrative too. When a literal
    // competes with an elided year, require the actual source group, not
    // just its opener. Its closing bracket may come on a later line.
    if (group) {
      for (
        let close = body.indexOf(group.close, end);
        close >= 0;
        close = body.indexOf(group.close, close + 1)
      )
        if (syntax(`(${body.slice(group.start, close + 1)}\n)`)) return true;
    }
    // A bare literal (even after a label) always parses. That's not
    // corroboration for ending a prose quotation at a line-final possessive.
    // Require source syntax outside the literal, as with a group or operand.
    const lineEnd = nl < 0 ? body.length : nl;
    return (
      (!!body.slice(end, lineEnd).trim() &&
        [...starts].some((from) => sourceClause(body.slice(from, lineEnd)))) ||
      ownsObject(at, starts, end)
    );
  }
  function afterComment(slash: number) {
    const line = body[slash + 1] === "/";
    const end = body.indexOf(line ? "\n" : "*/", slash + 2);
    return end < 0 ? body.length : end + (line ? 1 : 2);
  }
  // An indexed call needs both its actual callee and source continuing
  // outside the comment. A balanced Markdown destination needs neither.
  function continuedCall(slash: number) {
    const rest = afterComment(slash);
    return [...clauseStarts()].some((from) =>
      continuedSource(body.slice(from, rest), body.slice(rest), ")"),
    );
  }
  // A bare identifier could be a path caption or the receiver of a call.
  // In the latter reading, removing comment trivia leaves *one expression*,
  // not two separately parseable statements on either side of the comment.
  let receiverEnd = 0;
  function continuedReceiver(
    receiver: string,
    slash: number,
    pathEnd: number,
    inProgram: boolean,
  ) {
    const end = paragraphEnd(body, slash, margins, paragraphStart);
    const next = /\S/gu;
    const commentEnd = afterComment(slash);
    next.lastIndex = commentEnd;
    for (let token = next.exec(body); token; token = next.exec(body)) {
      const at = token.index;
      if (body.startsWith("//", at) || body.startsWith("/*", at)) {
        next.lastIndex = afterComment(at);
        continue;
      }
      // A paragraph break can separate two independent constructs, not the
      // operands of a single expression. Ask about the same parsed suffix
      // with and without the receiver; member access and infix operators
      // both require the left operand even across blank lines.
      const separated = at >= end;
      const tail = body.slice(at, separated ? undefined : end);
      if (
        !/^(?:[.([?!,+*/%<>=&|^-]|`(?!`)|\b(?:as|satisfies|in|instanceof)\b)/u.test(
          tail,
        )
      )
        return false;
      const nl = tail.indexOf("\n");
      const block = listContent(tail.slice(0, nl < 0 ? undefined : nl));
      const markup =
        separated &&
        (block.marker || block.interrupts || block.text.startsWith(">"));
      // An independent Markdown note does not prove the *preceding* line
      // was source, with or without punctuation. Resolve the overlap using
      // source context outside the note, then test the actual expression.
      // A value embedded directly in the comment's phrase is not an
      // independent decision after a path explanation. Keep that reading
      // for a bare receiver too, if the actual operand completes it.
      const intro =
        markup && /^[^{\n]*?(?=\{)/u.exec(body.slice(pathEnd, commentEnd));
      const embedded = intro && !/\p{P}\s*$|[.!?。！？]\s/u.test(intro[0]);
      let owned = false;
      continuedSource("", tail, undefined, (suffix) => {
        const expr = suffix.replace(/;$/u, "");
        if (!syntax(`(${receiver}\n${expr}\n)`)) return false;
        owned =
          inProgram ||
          (markup
            ? !!embedded || followsProgram(new Set(expr.match(identifiers)))
            : !separated || !sourceClause(suffix));
        if (owned) receiverEnd = at + suffix.length;
        // Decide at the first complete expression; a later note cannot
        // contribute a missing operand or corroborate an unrelated caption.
        return true;
      });
      return owned;
    }
    return false;
  }
  const identifiers = /[$_\p{ID_Start}][$\p{ID_Continue}]*/gu;
  // Resolve a bare receiver against declarations/uses in the same passage,
  // not punctuation inside its possible comment. An intervening statement
  // doesn't end the program; two unrelated but parseable lines don't prove one.
  function followsProgram(operands: Set<string>) {
    if (!operands.size) return false;
    // Blank lines are trivia in a program, not evidence of a new caption.
    // Try a contiguous source suffix through the receiver. Its first line
    // may be a declaration after unrelated prose, and there may be other
    // statements between that declaration and this use. Never look through
    // a consumed decision or a Markdown block for a source reference.
    const before = body.slice(passageStart, lineStart);
    const starts = new Set([Math.max(0, previousLine - passageStart), 0]);
    let line = 0;
    for (const text of before.split("\n")) {
      if (text.match(identifiers)?.some((name) => operands.has(name)))
        starts.add(line);
      line += text.length + 1;
    }
    for (const from of starts) {
      const prior = before.slice(from).trim();
      if (
        !prior ||
        operands.has(prior.replace(/;$/u, "").trim()) ||
        !sourceClause(prior)
      )
        continue;
      // A name in a string or comment is not a source reference: corrupting
      // its spelling there cannot break the parse of the original program.
      const probe = prior.replace(identifiers, (name) =>
        operands.has(name) ? ")" : name,
      );
      if (probe !== prior && !sourceClause(probe)) return true;
    }
    return false;
  }
  function sourceBeforePath(slash: number, pathEnd: number) {
    const line = Math.max(lineStart, clauseStart);
    const word = /^([$_\p{ID_Start}][$\p{ID_Continue}]*)[ \t]+$/u.exec(
      body.slice(line, slash).trimStart(),
    );
    if (word) {
      const inProgram = followsProgram(new Set([word[1]]));
      if (continuedReceiver(word[1], slash, pathEnd, inProgram) || inProgram)
        return true;
    }
    const caption =
      word &&
      // The result may be parenthesized or set off by punctuation. Require
      // explanatory text on this line, not words *inside* the decision.
      /^[ \t]+[^\n{]*?[\p{L}\p{N}]/u.test(body.slice(pathEnd)) &&
      syntax(`let ${word[1]};`) &&
      !(
        line > lineStart &&
        body[line - 1] === ";" &&
        sourceClause(body.slice(lineStart, slash))
      );
    for (const from of clauseStarts()) {
      const prefix = body.slice(from, slash);
      if (!prefix.trim()) continue;
      // A scheme or a prose label looks like a TS statement label. A label
      // alone isn't evidence for a comment; a colon in an unfinished source
      // expression (including a nested conditional) needs its actual tail.
      const label =
        /(?<![$\p{ID_Continue}])[$_\p{ID_Start}][$\p{ID_Continue}]*[ \t]*:[ \t]*$/u.exec(
          prefix,
        );
      if (label) {
        const before = prefix.slice(0, label.index);
        if (
          !before.trim() ||
          (sourceClause(before) && sourceClause(`${prefix};`))
        )
          continue;
      }
      if (sourceClause(prefix)) {
        // A word followed by a separate path and further narrative is a
        // caption, not affirmative evidence of a source expression. A
        // member/call/declaration or a comment directly containing a record
        // does not acquire that reading merely by varying its whitespace.
        if (caption && (from === line || sourceClause(body.slice(from, line))))
          continue;
        return true;
      }
      const rest = afterComment(slash);
      if (continuedSource(body.slice(from, rest), body.slice(rest)))
        return true;
    }
    return false;
  }
  let pathUntil = 0,
    pathDepth = 0;
  let start = 0,
    valueStarts: Set<number> | undefined,
    atPeerStart = false,
    verdictMember = false,
    conditional = 0,
    previous = "",
    objects = 0;
  // Only an object in operand position belongs to the expression. Seeing an
  // equals sign earlier in prose doesn't turn the rest of it into code.
  let assignment: "operand" | "value" | null = null;
  let assignmentAt = -1;
  let inlineText = "";
  let deleted: ReturnType<typeof deletions> | undefined;
  let emphasis = 0;
  let paragraphStart = true;
  let paragraphAt = 0;
  // Inline values (including <code>, quoted text and JSON) can fill a peer
  // paragraph, but a soft wrap on either side doesn't create a new output.
  function startsPeer(at: number) {
    if (at === paragraphAt) return true;
    // Never classify the contents of a previously consumed exhibit as prose.
    const prefix = body.slice(Math.max(paragraphAt, captionStart), at);
    return (
      captionColon.test(prefix) && displayCaption(prefix)?.role === "display"
    );
  }
  function endsPeer(at: number) {
    const nl = body.indexOf("\n", at);
    return (
      !body.slice(at, nl < 0 ? undefined : nl).trim() &&
      (nl < 0 || !paragraphContinuation(body, nl, margins))
    );
  }
  let lineStart = 0;
  let passageStart = 0;
  // A prose caption names one value or a series. A Markdown heading instead
  // supplies a scope through its subsections, inside its list container.
  let captionStart = 0,
    outside = "";
  const captionBefore = (at: number) => outside + body.slice(captionStart, at);
  function resetCaption(to: number, prefix = "") {
    outside = prefix;
    captionStart = to;
  }
  const frames: { verdict: ReviewVerdict | null; draft: boolean }[] = [];
  let pending: "submitted" | "shown" | null = null;
  function finishPrevious(at: number, betweenFrames = false) {
    const prose = captionBefore(at);
    const spent = pending && attributedEnd(prose, betweenFrames);
    if (!spent) return prose;
    if (pending === "submitted" && spent.role !== "submission") {
      if (spent.role !== "draft") frames.pop();
      else frames[frames.length - 1].draft = true;
    }
    pending = null;
    return prose.slice(spent.end);
  }
  const sections: { level: number; depth: number; role: FrameRole }[] = [];
  function leaveSections(
    at: number,
    leave: (s: (typeof sections)[number]) => boolean,
  ) {
    if (!sections.length || !leave(sections[sections.length - 1])) return;
    finishPrevious(at);
    pending = null;
    resetCaption(at);
    while (sections.length && leave(sections[sections.length - 1]))
      sections.pop();
  }
  let series:
    | { remaining: DisplayCount; depth: number; completeItem: boolean }
    | undefined;
  function startSeries(count: DisplayCount | undefined) {
    if (!series && count !== undefined)
      series = { remaining: count, depth: margins.length, completeItem: false };
  }
  function spendPeer(collection = false) {
    if (!series) return;
    if (series.remaining === "collection")
      series.remaining = collection ? 1 : Infinity;
    if (--series.remaining === 0) series = undefined;
  }
  function spendValue(collection = false) {
    if (!series) return;
    if (series.depth === margins.length) spendPeer(collection);
    // A direct list item is one peer, regardless of how many frames it
    // contains. Its remaining contents stay displayed until the item ends.
    else if (series.depth < margins.length) series.completeItem = true;
  }
  function heading(at: number, level: number, depth: number, title: string) {
    leaveSections(at, (s) => s.depth === depth && s.level >= level);
    // Only restrictive roles persist. A heading cannot authenticate a
    // later object. A display section also owns the captions in its body.
    if (sections.at(-1)?.role === "display") return;
    const role = displayCaption(title)?.role;
    if (role && role !== "submission") sections.push({ level, depth, role });
    else if (role === "submission" && series && depth <= series.depth)
      series = undefined;
  }
  function record(from: number, to: number, content: string, peer = true) {
    const frame = readFrame(content);
    if (frame === undefined) {
      consumedDisplay(from, to, true, peer ? "value" : undefined);
      return;
    }
    const before = finishPrevious(from, true);
    const section = sections.at(-1)?.role;
    const label = section === "display" ? undefined : displayCaption(before);
    startSeries(label?.count);
    if (
      label?.role === "submission" &&
      series &&
      margins.length <= series.depth
    )
      series = undefined;
    const role = series ? "display" : (label?.role ?? section);
    if (peer && frame) spendValue();
    if (frame === "evidence-only" && role === "display") {
      resetCaption(to, label ? before.slice(0, label.start) + "\n\n" : "");
      return;
    }
    const verdict = frame === "evidence-only" ? null : frame;
    // Even a fully decodable example is only shown. Keep the strict
    // ambiguity guard for incomplete obligations in a decision fence.
    const shown = role === "exhibit" || (role === "display" && !!verdict);
    if (!shown) frames.push({ verdict, draft: role === "draft" });
    if (verdict) pending = shown ? "shown" : "submitted";
    else if (!shown) pending = null;
    resetCaption(to);
  }
  // A caption naming an example belongs to the example itself, including a
  // code block with no decision. Spend only that label, not an attribution
  // to a receipt or a pending frame before the example.
  function consumedDisplay(
    from: number,
    to: number,
    framed = false,
    peer?: "value" | "collection",
  ) {
    if (from < captionStart || ends.length) return;
    if (
      !framed &&
      series &&
      !assignment &&
      (quotes.has(body[from]) || body[from] === "`") &&
      startsPeer(from) &&
      endsPeer(to)
    ) {
      framed = true;
      peer = "value";
    }
    if (
      framed ||
      quotes.has(body[from]) ||
      /[`~<]/u.test(body[from]) ||
      body.startsWith("/*", from) ||
      body.startsWith("//", from)
    ) {
      const exhibit = body.slice(from, to);
      const shown = containsDecision(exhibit);
      let before = captionBefore(from);
      let label =
        framed &&
        (!shown || (peer && !series && sections.at(-1)?.role !== "display"))
          ? displayCaption(before)
          : undefined;
      if (!shown && pending && label?.role === "display") {
        before = finishPrevious(from);
        label = displayCaption(before);
      }
      // Count the whole peer designated by the block/value lexer, never a
      // copy of its contents quoted in a sentence about that peer.
      if (peer) {
        startSeries(label?.count);
        spendValue(peer === "collection");
      }
      if (shown) {
        finishPrevious(from);
        pending = "shown";
        // Removing an inline exhibit from a sentence must not turn its
        // trailing noun (e.g. “Inline <code>…</code> sample.”) into a
        // standalone caption for the next paragraph.
        const postfix =
          !framed &&
          body.slice(lineStart, from).trim() &&
          /^[ \t]+([^\n.!?;:：{}]+)[.!?]/u.exec(body.slice(to));
        resetCaption(
          to,
          postfix && exhibitHead.test(postfix[1].trim()) ? " … " : "",
        );
      } else {
        // Opaque text can't attribute either neighbor. Keep their pending
        // ownership and the prose outside the display, in both directions.
        const prefix =
          label?.role === "display" ? before.slice(0, label.start) : before;
        // A block ending just before its newline separates the prose on its
        // two sides as surely as a block that consumed the newline itself.
        const boundary = body[to - 1] === "\n" || (framed && body[to] === "\n");
        resetCaption(to, prefix + (boundary ? "\n\n" : " …"));
      }
    }
  }
  let margins: readonly number[] = [];
  let codeUntil = 0;
  let from = 0;
  for (let i = 0; i < body.length; ) {
    // Quoted, commented and other opaque examples are skipped in a single
    // advance. Like a closed outer group, they can spend their own caption.
    if (i - from > 1) consumedDisplay(from, i);
    from = i;
    // Block markup has no significance inside a literal (including evidence).
    if (i === 0 || body[i - 1] === "\n") {
      const nl = body.indexOf("\n", i);
      const text = body.slice(i, nl < 0 ? body.length : nl);
      const next = nl < 0 ? body.length : nl + 1;
      // Whitespace isn't a right-hand side, even when it fills a code indent.
      if (!text.trim()) {
        paragraphStart = true;
        emphasis = 0;
        i = next;
        continue;
      }
      const parents = margins;
      const content = listContent(text, parents, !paragraphStart);
      if (!ends.length) {
        margins = content.margins;
        leaveSections(i, (s) => s.depth > content.retained);
        if (series && content.retained < series.depth) series = undefined;
        else if (series?.completeItem && content.retained === series.depth) {
          // The captions left inside that item don't name its next peer.
          finishPrevious(i);
          pending = null;
          resetCaption(i);
          series.completeItem = false;
          spendPeer();
        }
      }
      if (
        paragraphStart &&
        !ends.length &&
        assignment === "value" &&
        !content.code &&
        (content.marker || content.interrupts)
      )
        assignment = null;
      // A setext underline ends the preceding paragraph. It is block markup,
      // not a run of operators awaiting the next (possibly fenced) object.
      // Keep actual expression continuations, including a split assignment
      // whose `=` is alone on its line, in the expression lexer.
      const underline =
        !paragraphStart &&
        !ends.length &&
        !content.indented &&
        !content.marker &&
        !content.lazy &&
        headingUnderline.test(content.text) &&
        !(
          content.text.trimEnd() === "=" &&
          possibleBinding(body.slice(lineStart, i))
        ) &&
        // An inline parameter in the title is not a binding either. Keep a
        // multi-line expression or one with an identifiable assignment target.
        (!assignment ||
          (assignment === "value" &&
            assignmentAt > lineStart &&
            !possibleBinding(body.slice(lineStart, assignmentAt))));
      previousLine = lineStart;
      lineStart = i + text.length - content.text.length;
      if (content.marker && !ends.length) clauseStart = lineStart;
      if (paragraphStart || content.marker || content.interrupts)
        paragraphAt = lineStart;
      paragraphStart = !content.text || content.interrupts;
      const codeBlock = !ends.length && content.code && !assignment;
      const comment =
        !codeBlock && !ends.length && content.text.startsWith("//");
      let end = i;
      let decisionFence = false;
      let peer: "value" | "collection" | undefined;
      const atx =
        !ends.length &&
        !content.indented &&
        /^(#{1,6})(?:[ \t]+|$)/u.exec(content.text);
      if (atx) heading(i, atx[1].length, margins.length, content.text);
      if (underline) {
        // Reset source-expression state at the underline as usual, without
        // discarding the title that would be visible in ATX layout.
        const prose = captionBefore(i).trimEnd();
        const title = prose.split(/\n[ \t]*\n/u).at(-1) ?? "";
        heading(
          i,
          content.text[0] === "=" ? 1 : 2,
          margins.length,
          `# ${title}`,
        );
        resetCaption(
          next,
          `${captionStart === i ? "" : prose.slice(0, prose.length - title.length)}# ${title}\n\n`,
        );
        end = next;
      } else if (
        !ends.length &&
        content.indented &&
        assignment &&
        (content.code || assignment === "operand") &&
        !comment
      ) {
        // Indented continuation of a historical expression: lex its comments,
        // delimiters and operators without letting an object there submit.
        codeUntil = next;
        paragraphStart = true;
      } else if (codeBlock) {
        end = afterIndentedCode(body, next, content.margin);
        peer = "value";
      } else if (comment) end = next;
      else if (!content.indented && content.text.startsWith(">")) {
        end = afterQuote(body, i, parents);
        peer = "value";
      } else if (!ends.length && !content.indented) {
        const fence = openingFence(content.text);
        if (fence) {
          peer = "value";
          const frame = afterFence(body, nl, content.margin, fence[1]);
          const info = fence[2].trim().toLowerCase();
          // Typed code and patch fences are examples. In a decision fence the
          // *entire* body must decode; a nested record or suffix cannot submit.
          if (
            assignment !== "operand" &&
            (info === "json" || (!info && frame.content.startsWith("{"))) &&
            !ownsObject(lineStart, clauseStarts(), frame.end)
          ) {
            if (++objects > 64) malformed();
            record(lineStart, frame.end, frame.content);
            decisionFence = true;
          }
          end = frame.end;
        } else {
          end = afterTable(body, content, nl);
          if (end > i) peer = "collection";
          else if (
            series &&
            !assignment &&
            /^["\dtfn-]/u.test(content.text) &&
            startsPeer(lineStart) &&
            endsPeer(nl < 0 ? body.length : nl) &&
            readFrame(content.text) === undefined &&
            !ownsObject(lineStart)
          ) {
            // A scalar JSON log can occupy a whole output block as well.
            end = next;
            peer = "value";
          }
        }
      }
      if (end > i) {
        if (!decisionFence && !underline) consumedDisplay(i, end, true, peer);
        i = end;
        if (!comment) passageStart = clauseStart = i;
        emphasis = 0;
        paragraphStart = true;
        if (!ends.length && !comment) assignment = null;
        previous = "";
        continue;
      }
    }
    const lineComment = body.startsWith("//", i);
    const blockComment = body.startsWith("/*", i);
    if ((lineComment || blockComment) && i >= pathUntil) {
      // A path can have an explicit scheme or be mentioned directly in
      // a sentence. Don't infer a comment boundary
      // from the character touching the slash: code permits no space there.
      // In prose, a bare /* still brackets a comment. A filename's wildcard
      // segment (src/*.ts, src/**/tests) belongs to that filename instead.
      globSegment.lastIndex = i;
      const from = Math.max(lineStart, clauseStart);
      const prefix = body.slice(from, i);
      pathTail.lastIndex = i;
      const pathEnd = pathTail.test(body) ? pathTail.lastIndex : i;
      const scheme = lineComment && /[a-z\d]:$/iu.test(prefix);
      const pathSegment =
        pathEnd > i &&
        (!ends.length || scheme) &&
        !ends.some((g) => g.close === "}") &&
        !assignment &&
        (lineComment
          ? /[^\s<>"'`{}]/u.test(body[i + 2] ?? "")
          : /[\p{L}\p{N}_.-]/u.test(body[i - 1] ?? "") &&
            globSegment.test(body)) &&
        (prefix.trim()
          ? !sourceBeforePath(i, pathEnd)
          : from === clauseStart && body[from - 1] === ":");
      if (pathSegment) {
        pathUntil = pathEnd;
        pathDepth = ends.length;
        // This path is prose. Don't parse it again as a source comment
        // when deciding who owns a later path or object on the same line.
        if (!ends.length) clauseStart = pathEnd;
      }
    }
    if (i < pathUntil && (lineComment || blockComment)) {
      i += 2;
      continue;
    }
    // Do not reframe the proven continuation as a lazy Markdown quotation
    // and accidentally consume the independent paragraph after it.
    if (i < receiverEnd) {
      i = clauseStart = receiverEnd;
      previous = "";
      continue;
    }
    if (lineComment) {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      if (!ends.length) {
        paragraphStart = true;
        emphasis = 0;
        previous = "";
      }
      continue;
    }
    if (blockComment || body.startsWith("<!--", i)) {
      const close = body[i] === "/" ? "*/" : "-->";
      const end = body.indexOf(close, i + 2);
      if (end < 0) malformed();
      i = end + close.length;
      continue;
    }
    if (body[i] === "<") {
      const end = afterHtml(body, i);
      if (end > i) {
        // A standalone display element delimits one output just like a
        // Markdown block. Inline markup in narrative doesn't delimit peers.
        const tag = /^<(pre|code|samp|blockquote|table)(?=[\s>])/iu.exec(
          body.slice(i, end),
        );
        if (
          tag &&
          !ends.length &&
          !assignment &&
          i === lineStart &&
          (/^(?:pre|blockquote|table)$/iu.test(tag[1])
            ? /^[ \t]*(?:\n|$)/u.test(body.slice(end))
            : startsPeer(i) && endsPeer(end))
        )
          consumedDisplay(
            i,
            end,
            true,
            tag[1].toLowerCase() === "table" ? "collection" : "value",
          );
        i = end;
        clauseStart = i;
        continue;
      }
    }
    if (body[i] === "`" || body[i] === "~") {
      if (i >= inlineText.length) {
        inlineText = body.slice(
          0,
          paragraphEnd(body, i, margins, paragraphStart),
        );
        deleted = undefined;
      }
      if (body[i] === "~") {
        deleted ??= deletions(body, i, inlineText.length, (text, at, offset) =>
          atom(text, at, false, offset),
        );
        const end = deleted.get(i);
        if (end !== undefined) {
          i = end;
          clauseStart = i;
          continue;
        }
      }
    }
    const sourceString =
      (body[i] === "'" && sourceStringAt(i)) ||
      (body[i] === '"' && ends.some((g) => g.close === "}"));
    const token = atom(body, i, sourceString);
    const at = i;
    i += token.length;
    if (!ends.length && quotes.has(token[0]) && token.length > 1) {
      // A date used as a field value has already consumed its introducing
      // colon; it doesn't introduce a second value in the next paragraph.
      shortYear.lastIndex = at;
      if (
        shortYear.test(body) &&
        shortYear.lastIndex === i &&
        /[:：]\s*$/u.test(captionBefore(at))
      )
        resetCaption(i);
    }
    // Bind a plural introducer in its own container, before the first value
    // (which may open a child item or be an opaque example). Its count is
    // spent on whole values only, never on members of a JSON decision.
    if (
      !ends.length &&
      !assignment &&
      token === "\n" &&
      sections.at(-1)?.role !== "display"
    ) {
      const title = body.slice(Math.max(captionStart, lineStart), at);
      const noun = plainCaption(title).replace(/[.!?。！？]+$/u, "");
      if (pluralExhibit.test(noun) || countedChineseDisplay.test(noun))
        startSeries(displayCaption(title)?.count);
    }
    if (/^\s/u.test(token)) continue;
    if (token === "\\" && /[\\*~`]/u.test(body[i] ?? "")) i++;
    if (!ends.length && token === "*") {
      while (body[i] === "*") i++;
      const width = i - at;
      const flank = delimiterFlanks(body, at, width);
      // Only stars opened in prose can close emphasis. Real multiplication,
      // powers and unfinished assignments retain their operand across lines.
      const closed = flank.closes ? Math.min(emphasis, width) : 0;
      emphasis -= closed;
      if (width === closed) {
        clauseStart = i;
        continue;
      }
      if (flank.opens && !assignment) emphasis += width - closed;
    }
    if (token[0] === "`") {
      const end = afterTicks(inlineText, i, token);
      // An unmatched Markdown run is literal in this paragraph. It cannot
      // swallow a later block. Don't reinterpret an unfinished source value
      // or the inside of a malformed decision as a prose paragraph.
      if (end === i && (ends.length || assignment || ownsObject(at)))
        malformed();
      i = end;
    } else if (quotes.has(token)) {
      // Numeric elisions were consumed as words, not unmatched quotes. An
      // ambiguous fragment still can't release a record in its paragraph.
      if (
        token !== "'" ||
        !/^[\p{L}\p{N}]/u.test(body.slice(i)) ||
        sourceString ||
        body
          .slice(i, paragraphEnd(body, at, margins, paragraphStart))
          .includes("{")
      )
        malformed();
    }

    // A reserved name at object depth one, not the value of a member, is a
    // possible decision even if its separators are damaged. Only the wire
    // decoder can establish that it actually is one.
    if (
      valueStarts &&
      ends.length === 1 &&
      ends[0].close === "}" &&
      previous !== ":" &&
      previous !== "="
    ) {
      try {
        const name = token.startsWith('"')
          ? JSON.parse(token)
          : token.replace(/^'|'$/gu, "");
        verdictMember ||= VERDICT_KEYS.has(name);
      } catch {
        // Let the frame decoder reject a malformed outer record; an escape
        // in a JS string inside a source-owned object isn't review syntax.
        verdictMember = true;
      }
    }
    const assignedOperand = assignment === "operand";
    if (
      !ends.length &&
      at >= pathUntil &&
      (token === ";" ||
        (token === ":" &&
          !conditional &&
          !/^[ \t]*\/\//u.test(body.slice(i)) &&
          !ownsObject(i)))
    )
      clauseStart = i;
    if (!ends.length && at >= pathUntil) {
      if (!assignment) conditional = 0;
      if (token === "=" || token === "=>") {
        if (!assignment) assignmentAt = at;
        assignment = "operand";
      } else if (assignment === "operand") {
        if (!/^(?:[+!~\-&|*]|await|typeof|void|delete|new)$/u.test(token))
          assignment = "value";
      } else if (assignment === "value") {
        if (token === "?") {
          conditional++;
          assignment = "operand";
        } else if (token === ":" && conditional) {
          conditional--;
          assignment = "operand";
        } else if (
          /^(?:[+,&|*/%<>^-]|\?\?|\?\.|in|instanceof)$/u.test(token) ||
          (token === "." && !/\s/u.test(body[i] ?? ""))
        )
          assignment = "operand";
        else if (token !== "(" && token !== "[") assignment = null;
      }
    }
    if (token === "{" || token === "[" || token === "(") {
      if (!ends.length) {
        start = at;
        valueStarts =
          token !== "(" && !assignedOperand && at >= codeUntil
            ? clauseStarts()
            : undefined;
        atPeerStart = !!valueStarts && startsPeer(at);
        verdictMember = false;
        if (token === "{" && ++objects > 64) malformed();
      }
      if (ends.length > 64) malformed();
      ends.push(reviewGroup(token, at));
    } else if (token === "," && ends.length) {
      const group = ends[ends.length - 1];
      group.comma = group.comma === undefined ? at : null;
    } else if (token === "}" || token === "]" || token === ")") {
      const end = ends.pop();
      if (ends.length < pathDepth) pathUntil = 0;
      // A numbered prose point can start with `1)`. Once a group opens, a
      // mismatched delimiter cannot release a child into submission position.
      if (end ? !closesGroup(body, at, token, end) : token !== ")") malformed();
      // A destination is a path regardless of its scheme. Mark only its
      // token inside the parentheses, not prose after the link or comments
      // inside an indexed call like handlers[i](...).
      if (
        !assignment &&
        end?.close === "]" &&
        token === "]" &&
        body[i] === "(" &&
        !ends.some((g) => g.close === "}")
      ) {
        const dest = linkPath(body, i);
        if (dest && !continuedCall(dest.slash)) {
          i = dest.end;
          clauseStart = i;
        }
      }
      if (end && !ends.length) {
        const peer = atPeerStart && endsPeer(i);
        // The outer JSON value owns its members. An unfenced log object or
        // array can spend a peer, but an inline range or source operand can't.
        if (
          valueStarts &&
          (verdictMember ||
            (peer && readFrame(body.slice(start, i)) === undefined)) &&
          !ownsObject(start, valueStarts, i)
        ) {
          if (verdictMember) {
            record(start, i, body.slice(start, i), peer);
            passageStart = clauseStart = i;
          } else consumedDisplay(start, i, true, "value");
        }
        if (end.start >= captionStart) consumedDisplay(end.start, i, true);
      }
    }
    previous = token;
  }
  if (ends.length) malformed();
  if (body.length - from > 1) consumedDisplay(from, body.length);
  if (pending) finishPrevious(body.length);
  return frames;
}

/** Comparison only: retain the selected verdict's order for display/dispatch.
 * Blockers can allocate new family IDs in order. Their location hints, pending
 * browser items, addressed receipts and independent claims aren't positional. */
function verdictMeaning(verdict: ReviewVerdict) {
  return {
    ...verdict,
    summary: undefined,
    blockingIssues: verdict.blockingIssues.map((issue) =>
      typeof issue === "string"
        ? issue
        : { ...issue, writes: new Set(issue.writes) },
    ),
    pendingBrowser:
      verdict.pendingBrowser && [...verdict.pendingBrowser].sort(),
    closedFamilies: new Set(verdict.closedFamilies),
    verifiedCases: new Map(
      verdict.verifiedCases?.map((c) => [c.ref, c.evidence]),
    ),
    evidence: verdict.evidence
      ?.map((claim) =>
        canonicalJson(
          {
            ...claim,
            refs: claim.refs
              .map((ref) => canonicalJson(ref, RECORD_BYTES))
              .sort(),
            ...(claim.dependsOn && { dependsOn: [...claim.dependsOn].sort() }),
          },
          RECORD_BYTES,
        ),
      )
      .sort(),
  };
}

/** Accept one unambiguous verdict alone, fenced, or embedded in prose. */
export function reviewVerdict(reply: string): ReviewVerdict | null {
  let found: ReviewVerdict | null = null,
    submitted: ReviewVerdict | null = null;
  try {
    for (const { verdict: next, draft } of reviewFrames(reply)) {
      if (
        !next ||
        (found &&
          !isDeepStrictEqual(verdictMeaning(found), verdictMeaning(next)))
      )
        return null;
      found = next;
      if (!draft) submitted = next;
    }
    return submitted;
  } catch {
    return null;
  }
}
/** Parse the complete selected review before making any display projection.
 * Bounded field excerpts keep JSON valid and preserve the verdict derived from
 * ALL issues; the raw selected message remains in the retained transcript. */
export function reviewReport(
  reply: string,
  secrets: readonly string[],
): { verdict: ReviewVerdict | null; text: string; truncated: boolean } {
  const verdict = reviewVerdict(reply);
  if (!verdict)
    return {
      verdict: null,
      text: "Agent review did not return one unambiguous complete verdict.",
      truncated: false,
    };
  const cleanSummary = sanitizeText(verdict.summary, secrets);
  const cleanIssues = verdict.blockingIssues.map((issue) => {
    const clean = (s: string) => sanitizeText(s, secrets);
    if (typeof issue === "string") return clean(issue);
    // Capture may already have redacted a literal. Neither a redaction nor
    // a diagnostic excerpt is an acceptance source, family or write hint.
    const unsafe = (s: string) =>
      !completeObservation(s) ||
      clean(s) !== s ||
      diagnosticText(s, Buffer.byteLength(s), secrets) !== s;
    const evidence = clean(issue.evidence);
    const verify = clean(issue.verify);
    if (
      unsafe(issue.id) ||
      (issue.family !== undefined && unsafe(issue.family)) ||
      (issue.source !== undefined && unsafe(issue.source)) ||
      !evidence.trim() ||
      !verify.trim()
    )
      return clean(issueText(issue));
    const cleanFamilySummary =
      issue.familySummary !== undefined
        ? clean(issue.familySummary)
        : undefined;
    return {
      ...issue,
      // Incomplete hints cannot justify direct dispatch, but the review's
      // safe case identity, observation and closing condition remain binding.
      writes: issue.writes.some(unsafe) ? [] : issue.writes,
      ...(cleanFamilySummary !== undefined
        ? { familySummary: diagnosticText(cleanFamilySummary, 256) }
        : {}),
      evidence,
      verify,
    };
  });
  const displayCases: VerifiedCase[] = [];
  const trustedCases: VerifiedCase[] = [];
  for (const { ref, evidence } of verdict.verifiedCases ?? []) {
    if (ref !== sanitizeText(ref, secrets)) continue;
    const clean = diagnosticText(
      sanitizeText(evidence, secrets),
      CASE_EVIDENCE_BYTES,
    );
    if (!clean.trim()) continue;
    displayCases.push({ ref, evidence: clean });
    // A readable excerpt isn't a closure receipt. Compare with the submission
    // even when clipping hid a redaction, and distrust prior capture markers.
    if (clean === evidence && completeObservation(clean))
      trustedCases.push({ ref, evidence });
  }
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
  const common = {
    approved: verdict.approved,
    summary: cleanSummary,
    blockingIssues: cleanIssues,
    ...(cleanClosed?.length ? { closedFamilies: cleanClosed } : {}),
    ...(cleanPending?.length ? { pendingBrowser: cleanPending } : {}),
    ...(cleanEvidence?.length ? { evidence: cleanEvidence } : {}),
  };
  const complete = {
    ...common,
    ...(trustedCases.length ? { verifiedCases: trustedCases } : {}),
  };
  const display = {
    ...common,
    ...(displayCases.length ? { verifiedCases: displayCases } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(display)) <= 16384)
    return {
      verdict: complete,
      text: canonicalJson(display, 16384),
      truncated: false,
    };
  // Only the display is compacted. Never use these excerpts as selectors,
  // evidence identities or an exhaustive set of cases for the owner.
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
      ...(displayCases.length && cleanIssues.length <= count
        ? {
            verifiedCases: displayCases.map((v) => ({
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
      return {
        verdict: complete,
        text: canonicalJson(projected, 16384),
        truncated: true,
      };
    } catch {
      /* Retry with tighter field caps until within 16 KiB. */
    }
  }
  return {
    verdict: complete,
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
