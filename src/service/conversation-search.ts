/** Bypass async streaming full-text search over Pi JSONL session files.
 *
 * Strictly readonly: never rewrites Pi sessions, never pollutes `PiSessions`
 * hot LRU caches (`OPEN_SESSIONS = 8`, `BODY_CACHE_BYTES = 8 MiB`), snapshots
 * redaction secrets once per call, skips inline base64 image blocks, and runs
 * `sanitizeText` BEFORE matching to prevent credential-oracle probing. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { LIMITS } from "../worker-public.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { ContractError } from "./contracts/core.ts";
import {
  type ChatCursor,
  type ChatSearchHit,
  type ChatSearchRole,
  CONVERSATION_SEARCH_MAX_HITS,
  CONVERSATION_SEARCH_SNIPPET_BYTES,
  clipText,
  type WorkbenchResult,
} from "./contracts/workbench.ts";

const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const BLOCK_CAP_BYTES = 200 * 1024;
const ARGS_CAP_BYTES = 48 * 1024;
const MAX_FILES = 150;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_MS = 500;
const YIELD_MS = 12;

export interface SearchableSession {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly path: string;
}

/** Per-server concurrency gate matching `LIMITS.searchReaders`. */
export class ConversationSearchLimiter {
  private active = 0;

  constructor(private readonly max = LIMITS.searchReaders) {}

  async run<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new ContractError("unavailable");
    if (this.active >= this.max) throw new ContractError("capacity");
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
    }
  }
}

interface ParsedEntry {
  id: string;
  parentId: string | null;
  type: string;
  role?: string;
  display?: boolean;
  blocks: Array<{
    role: ChatSearchRole;
    stepId?: string;
    toolName?: string;
    text: string;
  }>;
}

const own = (obj: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(obj, key) ? obj[key] : undefined;

function extractTextParts(
  entryId: string,
  content: unknown,
  role: "user" | "assistant" | "toolResult",
  includeTools: boolean,
  toolName?: string,
  toolCallId?: string,
): Array<{
  role: ChatSearchRole;
  stepId?: string;
  toolName?: string;
  text: string;
}> {
  const out: Array<{
    role: ChatSearchRole;
    stepId?: string;
    toolName?: string;
    text: string;
  }> = [];
  const resultStepId =
    role === "toolResult" ? (toolCallId || entryId).slice(0, 128) : undefined;
  if (typeof content === "string") {
    if (content.trim()) {
      out.push({
        role: role === "toolResult" ? "tool" : role,
        ...(resultStepId ? { stepId: resultStepId } : {}),
        ...(toolName ? { toolName } : {}),
        text: clipText(content, BLOCK_CAP_BYTES),
      });
    }
    return out;
  }
  if (!Array.isArray(content)) return out;
  // Preserve raw `content` array index to match `pi-sessions.ts` ChatStep.id
  // (`${entry.id}:${rawContentIndex}` for thinking / un-ID'd tool calls).
  for (let index = 0; index < content.length; index++) {
    const part = content[index];
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const block = part as Record<string, unknown>;
    const kind = own(block, "type");
    // Explicitly skip inline base64 images so multi-MiB media never enters redaction.
    if (kind === "image") continue;
    if (kind === "text") {
      const value = own(block, "text");
      if (typeof value === "string" && value.trim()) {
        out.push({
          role: role === "toolResult" ? "tool" : role,
          ...(resultStepId ? { stepId: resultStepId } : {}),
          ...(toolName ? { toolName } : {}),
          text: clipText(value, BLOCK_CAP_BYTES),
        });
      }
      continue;
    }
    if (
      kind === "thinking" &&
      role === "assistant" &&
      own(block, "redacted") !== true
    ) {
      const value = own(block, "thinking");
      if (typeof value === "string" && value.trim()) {
        out.push({
          role: "thinking",
          stepId: `${entryId}:${index}`.slice(0, 128),
          text: clipText(value, BLOCK_CAP_BYTES),
        });
      }
      continue;
    }
    if (kind === "toolCall" && role === "assistant" && includeTools) {
      const rawId = own(block, "id");
      const stepId = (
        typeof rawId === "string" && rawId ? rawId : `${entryId}:${index}`
      ).slice(0, 128);
      const name = own(block, "name");
      const args = own(block, "arguments");
      const nameStr = typeof name === "string" ? name.slice(0, 128) : undefined;
      let argsText = "";
      if (typeof args === "string") argsText = args;
      else if (args && typeof args === "object") {
        try {
          argsText = JSON.stringify(args);
        } catch {
          argsText = "";
        }
      }
      const combined = [nameStr ?? "", argsText].filter(Boolean).join(" ");
      if (combined.trim()) {
        out.push({
          role: "tool",
          stepId,
          ...(nameStr ? { toolName: nameStr } : {}),
          text: clipText(combined, ARGS_CAP_BYTES),
        });
      }
    }
  }
  return out;
}

function parseSearchLine(
  line: string,
  includeTools: boolean,
): ParsedEntry | null {
  if (!line.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const raw = parsed as Record<string, unknown>;
  const type = own(raw, "type");
  if (typeof type !== "string" || type === "session") return null;
  const id = own(raw, "id");
  if (typeof id !== "string" || !id) return null;
  const rawParent = own(raw, "parentId");
  const parentId =
    typeof rawParent === "string" && rawParent ? rawParent : null;

  const entry: ParsedEntry = { id, parentId, type, blocks: [] };
  if (type === "message") {
    const msg = own(raw, "message");
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return entry;
    const m = msg as Record<string, unknown>;
    const role = own(m, "role");
    if (typeof role !== "string") return entry;
    entry.role = role;
    if (role === "user") {
      entry.blocks = extractTextParts(
        id,
        own(m, "content"),
        "user",
        includeTools,
      );
    } else if (role === "assistant") {
      entry.blocks = extractTextParts(
        id,
        own(m, "content"),
        "assistant",
        includeTools,
      );
      const errMsg = own(m, "errorMessage");
      if (typeof errMsg === "string" && errMsg.trim()) {
        entry.blocks.push({
          role: "assistant",
          text: clipText(errMsg, BLOCK_CAP_BYTES),
        });
      }
    } else if (role === "toolResult" && includeTools) {
      const toolName =
        typeof own(m, "toolName") === "string"
          ? String(own(m, "toolName")).slice(0, 128)
          : undefined;
      const rawToolCallId = own(m, "toolCallId");
      const toolCallId =
        typeof rawToolCallId === "string" && rawToolCallId
          ? rawToolCallId
          : undefined;
      entry.blocks = extractTextParts(
        id,
        own(m, "content"),
        "toolResult",
        includeTools,
        toolName,
        toolCallId,
      );
    } else if (role === "bashExecution" && includeTools) {
      const cmd = own(m, "command");
      const out = own(m, "output");
      const combined = [
        typeof cmd === "string" ? cmd : "",
        typeof out === "string" ? out : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (combined.trim()) {
        entry.blocks.push({
          role: "tool",
          stepId: id.slice(0, 128),
          toolName: "bash",
          text: clipText(combined, BLOCK_CAP_BYTES),
        });
      }
    }
    return entry;
  }
  if (type === "custom_message") {
    entry.display = own(raw, "display") === true;
    if (entry.display) {
      const content = own(raw, "content");
      entry.blocks = extractTextParts(id, content, "assistant", includeTools);
    }
    return entry;
  }
  if (type === "compaction" || type === "branch_summary") {
    const summary = own(raw, "summary");
    if (typeof summary === "string" && summary.trim()) {
      entry.blocks.push({
        role: "assistant",
        text: clipText(summary, BLOCK_CAP_BYTES),
      });
    }
    return entry;
  }
  return entry;
}

function entryIsUser(entry: ParsedEntry): boolean {
  return entry.type === "message" && entry.role === "user";
}

function entryIsShown(entry: ParsedEntry): boolean {
  if (entry.type === "message") {
    return (
      entry.role === "user" ||
      entry.role === "assistant" ||
      entry.role === "toolResult" ||
      entry.role === "bashExecution"
    );
  }
  if (entry.type === "custom_message") return entry.display === true;
  return entry.type === "compaction" || entry.type === "branch_summary";
}

function buildBranchEntries(
  entries: ParsedEntry[],
  requestedLeaf: string | null | undefined,
): { leaf: string | null; path: ParsedEntry[] } {
  if (!entries.length) return { leaf: null, path: [] };
  const byId = new Map<string, ParsedEntry>();
  for (const e of entries) if (!byId.has(e.id)) byId.set(e.id, e);
  const tip =
    (requestedLeaf ? byId.get(requestedLeaf) : undefined) ??
    entries[entries.length - 1];
  const chain: ParsedEntry[] = [];
  const visited = new Set<string>();
  let cursor: ParsedEntry | undefined = tip;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  chain.reverse();
  return { leaf: tip.id, path: chain };
}

function splitBranchTurns(path: ParsedEntry[]): ParsedEntry[][] {
  const turns: ParsedEntry[][] = [];
  for (const entry of path) {
    if (entryIsUser(entry) || !turns.length) turns.push([entry]);
    else turns[turns.length - 1].push(entry);
  }
  if (turns.length && !entryIsUser(turns[0][0]) && !turns[0].some(entryIsShown))
    turns.shift();
  return turns;
}

/** Build a UTF-8 bounded snippet (<= 320 bytes) around `[at, at + len)` in `safe`. */
function buildSnippet(
  safe: string,
  at: number,
  matchLen: number,
): { snippet: string; matchStart: number; matchEnd: number } {
  const flat = safe.replace(/\s+/g, " ");
  // Re-locate on whitespace-normalized text if length shifted.
  const normAt =
    flat.length === safe.length
      ? at
      : flat.toLowerCase().indexOf(
          safe
            .slice(at, at + matchLen)
            .replace(/\s+/g, " ")
            .toLowerCase(),
        );
  const pos = normAt >= 0 ? normAt : 0;
  const len =
    normAt >= 0 ? safe.slice(at, at + matchLen).replace(/\s+/g, " ").length : 0;
  const beforeCtx = 64;
  const afterCtx = 96;
  const start = Math.max(0, pos - beforeCtx);
  const end = Math.min(flat.length, pos + len + afterCtx);
  const lead = start > 0 ? "…" : "";
  const tail = end < flat.length ? "…" : "";
  const rawSnippet = `${lead}${flat.slice(start, end)}${tail}`;
  const snippet = clipText(rawSnippet, CONVERSATION_SEARCH_SNIPPET_BYTES);
  const rawMatchStart = lead.length + (pos - start);
  const matchStart = Math.min(rawMatchStart, snippet.length);
  const matchEnd = Math.min(matchStart + len, snippet.length);
  return { snippet, matchStart, matchEnd };
}

function afterCursor(session: SearchableSession, after: ChatCursor): boolean {
  if (session.updatedAt !== after.updatedAt)
    return session.updatedAt < after.updatedAt;
  return session.id > after.id;
}

export async function searchConversations(options: {
  sessions: readonly SearchableSession[];
  query: string;
  conversationId?: string;
  leaf?: string | null;
  includeTools?: boolean;
  after?: ChatCursor | null;
  secrets: readonly string[];
  assertCurrent: () => void;
  signal?: AbortSignal;
  budgets?: {
    maxHits?: number;
    maxFiles?: number;
    maxBytes?: number;
    maxMs?: number;
  };
}): Promise<Extract<WorkbenchResult, { kind: "conversation-search" }>> {
  const {
    query,
    conversationId,
    leaf,
    includeTools = true,
    after = null,
    secrets,
    assertCurrent,
    signal,
  } = options;
  const maxHits = Math.min(
    options.budgets?.maxHits ?? CONVERSATION_SEARCH_MAX_HITS,
    CONVERSATION_SEARCH_MAX_HITS,
  );
  const maxFiles = options.budgets?.maxFiles ?? MAX_FILES;
  const maxBytes = options.budgets?.maxBytes ?? MAX_SCAN_BYTES;
  const maxMs = options.budgets?.maxMs ?? MAX_SCAN_MS;
  const needle = query.toLowerCase();

  let candidates: SearchableSession[];
  if (conversationId) {
    const target = options.sessions.find((s) => s.id === conversationId);
    candidates = target ? [target] : [];
  } else {
    candidates = [...options.sessions].sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    if (after) candidates = candidates.filter((s) => afterCursor(s, after));
  }

  const hits: ChatSearchHit[] = [];
  let scanned = 0;
  let scannedBytes = 0;
  let truncated = false;
  let next: ChatCursor | null = null;
  const startMs = performance.now();
  let lastYield = startMs;

  const maybeYield = async () => {
    const now = performance.now();
    if (now - lastYield >= YIELD_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      lastYield = performance.now();
      if (signal?.aborted) throw new ContractError("unavailable");
      assertCurrent();
    }
  };

  const budgetLeft = () =>
    hits.length < maxHits &&
    scanned < maxFiles &&
    scannedBytes < maxBytes &&
    performance.now() - startMs < maxMs;

  for (let idx = 0; idx < candidates.length; idx++) {
    if (signal?.aborted) throw new ContractError("unavailable");
    assertCurrent();
    if (!budgetLeft()) {
      truncated = true;
      break;
    }
    const session = candidates[idx];
    const entries: ParsedEntry[] = [];
    let fileReadOk = true;
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(
        session.path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      const st = await fh.stat({ bigint: true });
      if (
        !st.isFile() ||
        (typeof process.getuid === "function" &&
          Number(st.uid) !== process.getuid())
      ) {
        throw new ContractError("forbidden");
      }
      const decoder = new TextDecoder("utf-8");
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      let carry = "";
      let carryBytes = 0;
      let skipOversizeLine = false;
      let readTruncated = false;
      const consumeText = (textChunk: string) => {
        if (!textChunk) return;
        let from = 0;
        for (;;) {
          const nl = textChunk.indexOf("\n", from);
          if (nl < 0) {
            const tail = textChunk.slice(from);
            if (!skipOversizeLine) {
              carryBytes += Buffer.byteLength(tail);
              if (carryBytes > MAX_LINE_BYTES) {
                carry = "";
                skipOversizeLine = true;
              } else {
                carry += tail;
              }
            }
            break;
          }
          const segment = textChunk.slice(from, nl);
          from = nl + 1;
          if (skipOversizeLine) {
            skipOversizeLine = false;
            carry = "";
            carryBytes = 0;
            continue;
          }
          const line = carry ? carry + segment : segment;
          carry = "";
          carryBytes = 0;
          const parsed = parseSearchLine(line, includeTools);
          if (parsed) entries.push(parsed);
        }
      };
      for (;;) {
        await maybeYield();
        if (scannedBytes >= maxBytes || performance.now() - startMs >= maxMs) {
          truncated = true;
          readTruncated = true;
          break;
        }
        const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, null);
        if (bytesRead <= 0) break;
        scannedBytes += bytesRead;
        consumeText(
          decoder.decode(buf.subarray(0, bytesRead), { stream: true }),
        );
      }
      if (!readTruncated) {
        consumeText(decoder.decode());
        if (carry && !skipOversizeLine) {
          const parsed = parseSearchLine(carry, includeTools);
          if (parsed) entries.push(parsed);
        }
      }
    } catch (error) {
      if (error instanceof ContractError) throw error;
      fileReadOk = false;
    } finally {
      await fh?.close().catch(() => {});
    }

    scanned++;
    if (!conversationId)
      next = { id: session.id, updatedAt: session.updatedAt };
    if (!fileReadOk || !entries.length) continue;

    const branch = buildBranchEntries(
      entries,
      conversationId ? leaf : undefined,
    );
    const turns = splitBranchTurns(branch.path);
    const safeTitle = clipText(sanitizeText(session.title, secrets), 200);

    for (let ordinal = 0; ordinal < turns.length; ordinal++) {
      await maybeYield();
      const turnEntries = turns[ordinal];
      const first = turnEntries.find(entryIsUser) ?? turnEntries[0];
      const turnId = first?.id ?? "";
      for (const entry of turnEntries) {
        for (const block of entry.blocks) {
          // Redact BEFORE matching so secrets can never be probed as a search oracle.
          const safe = sanitizeText(block.text, secrets);
          const at = safe.toLowerCase().indexOf(needle);
          if (at < 0) continue;
          const { snippet, matchStart, matchEnd } = buildSnippet(
            safe,
            at,
            query.length,
          );
          hits.push({
            conversationId: session.id,
            title: safeTitle || "Conversation",
            updatedAt: session.updatedAt,
            leaf: branch.leaf,
            turnId,
            ordinal,
            role: block.role,
            ...(block.stepId ? { stepId: block.stepId } : {}),
            ...(block.toolName ? { toolName: block.toolName } : {}),
            snippet,
            matchStart,
            matchEnd,
          });
          if (hits.length >= maxHits) {
            truncated = true;
            break;
          }
        }
        if (hits.length >= maxHits) break;
      }
      if (hits.length >= maxHits) break;
    }
    if (hits.length >= maxHits && idx < candidates.length - 1) {
      truncated = true;
      break;
    }
  }

  if (signal?.aborted) throw new ContractError("unavailable");
  assertCurrent();
  if (!truncated) next = null;
  return {
    kind: "conversation-search",
    hits,
    scanned,
    truncated,
    next: conversationId ? null : next,
  };
}
