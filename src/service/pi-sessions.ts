/** Pi session files of one project: the conversation history the terminal and
 * the browser share. Pi writes them (in the terminal, in a browser turn's SDK
 * worker, or in the rename child); this module only reads them, incrementally,
 * and never repairs, rewrites or deletes one. Credentials are redacted from
 * what it returns. */
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { liveFileKey, sessionFileSource } from "../conversation-identity.ts";
import {
  decodeImageBase64,
  IMAGE_LIMITS,
  IMAGE_TYPES,
  validateImageBytes,
} from "../image-content.ts";
import {
  BROWSER_COMMAND_ENTRY,
  CADENCE_MODE_ENTRY,
  WEBUI_SESSION_ENTRY,
} from "../session-entries.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { withinWorkspace } from "../workspace.ts";
import { ContractError, closed, decodeId } from "./contracts/core.ts";
import type { ChatImage, WorkbenchResult } from "./contracts/workbench.ts";
import {
  type ChatActivity,
  type ChatItem,
  type ChatStatus,
  type ChatStep,
  type ChatTreeNode,
  type ChatTurn,
  chatStep,
  clipText,
  decodeEntryId,
  TREE_NODES,
} from "./contracts/workbench.ts";

/** Body cache only, never a session-file or continuation limit. */
const BODY_CACHE_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
/** Session files one listing considers, newest names first. */
const LISTED_FILES = 10_000;
/** Parsed sessions and built turns kept in memory: read caches only. */
const OPEN_SESSIONS = 8;
const BUILT_TURNS = 64;
/** Checkout session sources, not a retained-conversation quota. */
const SESSION_DIRECTORIES = 256;
const KNOWN_DIRECTORIES = 128;
/** Only the identity header is needed to list an oversized session. */
const SETTINGS_BYTES = 1024 * 1024;
const TITLE_CHARS = 100;
const NOTICE_BYTES = 1024;
/** Encoded bytes of one step-detail part: both fields fit one 512 KiB reply. */
const PART_TEXT_BYTES = 200 * 1024;
const PART_ARGS_BYTES = 48 * 1024;
/** Arguments parsed to name a tool's target; longer ones name nothing. */
const TARGET_ARGS = 1024 * 1024;
/** Entries one context-usage walk visits from a branch end, and the results
 * an opened session remembers: bounds on a polled read, never on a session. */
export const USAGE_WALK = 256;
const USAGE_RESULTS = 64;

/** Where Pi keeps this project's sessions, with Pi's own precedence: the
 * PI_CODING_AGENT_SESSION_DIR environment variable, then `sessionDir` in the
 * project's or the agent directory's settings.json, then the per-directory default. */
export function sessionDirectory(
  cwd: string,
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const expand = (value: string) => {
    const home =
      value === "~"
        ? homedir()
        : value.startsWith("~/")
          ? join(homedir(), value.slice(2))
          : value;
    return isAbsolute(home) ? resolve(home) : resolve(cwd, home);
  };
  const fromEnv = env.PI_CODING_AGENT_SESSION_DIR;
  if (fromEnv) return expand(fromEnv);
  let configured: string | undefined;
  for (const file of [
    join(agentDir, "settings.json"),
    join(cwd, ".pi", "settings.json"),
  ]) {
    const value = settingsSessionDir(file);
    if (value) configured = value;
  }
  if (configured) return expand(configured);
  return join(
    agentDir,
    "sessions",
    `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
  );
}
function settingsSessionDir(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > SETTINGS_BYTES) return undefined;
    const buffer = Buffer.alloc(st.size);
    readSync(fd, buffer, 0, st.size, 0);
    const value: unknown = JSON.parse(buffer.toString("utf8"));
    const dir =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).sessionDir
        : undefined;
    return typeof dir === "string" && dir.trim() ? dir.trim() : undefined;
  } catch {
    // Pi ignores unreadable settings the same way.
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One line of a session file after the header. */
export interface SessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  /** Byte offset of the line: the order in which it was appended. */
  pos: number;
  /** Message role captured while indexing so branch/turn walks avoid body reads. */
  role?: string | null;
  /** Custom-message display flag captured while indexing. */
  display?: boolean;
  /** Custom-entry kind captured while indexing. */
  customType?: string | null;
  raw: Record<string, unknown>;
}
interface Header {
  id: string;
  cwd: string;
  version: number;
  timestamp: string;
}
type Line =
  | { kind: "header"; header: Header }
  | { kind: "entry"; entry: SessionEntry };
const own = (o: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(o, key) ? o[key] : undefined;
function parseLine(text: string, pos: number): Line | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Pi skips a malformed line too, including a torn final one.
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const o = value as Record<string, unknown>;
  const type = own(o, "type");
  if (type === "session") {
    const id = own(o, "id"),
      cwd = own(o, "cwd"),
      version = own(o, "version"),
      timestamp = own(o, "timestamp");
    if (typeof id !== "string" || !id) return undefined;
    return {
      kind: "header",
      header: {
        id,
        cwd: typeof cwd === "string" ? cwd : "",
        version: typeof version === "number" ? version : 1,
        timestamp: typeof timestamp === "string" ? timestamp : "",
      },
    };
  }
  const id = own(o, "id"),
    parentId = own(o, "parentId"),
    timestamp = own(o, "timestamp");
  if (
    typeof type !== "string" ||
    typeof id !== "string" ||
    !id ||
    id.length > 64 ||
    !/^[A-Za-z0-9_-]+$/.test(id) ||
    !(parentId === null || typeof parentId === "string")
  )
    return undefined;
  let entryRole: string | null | undefined;
  if (type === "message") {
    const m = own(o, "message");
    const r =
      m && typeof m === "object" && !Array.isArray(m)
        ? own(m as Record<string, unknown>, "role")
        : undefined;
    entryRole = typeof r === "string" ? r : null;
  }
  const display =
    type === "custom_message" ? own(o, "display") === true : undefined;
  const rawCustomType = type === "custom" ? own(o, "customType") : undefined;
  const customType =
    type === "custom"
      ? typeof rawCustomType === "string"
        ? rawCustomType
        : null
      : undefined;
  return {
    kind: "entry",
    entry: {
      type,
      id,
      parentId,
      timestamp: typeof timestamp === "string" ? timestamp : "",
      pos,
      ...(entryRole !== undefined ? { role: entryRole } : {}),
      ...(display !== undefined ? { display } : {}),
      ...(customType !== undefined ? { customType } : {}),
      raw: o,
    },
  };
}
function readIdentity(path: string, st: BigIntStats) {
  const fileSource = sessionFileSource(path, st);
  // A filesystem without generation evidence still supports ordinary reads.
  return { fileSource, source: fileSource ?? liveFileKey(path, st) };
}
const modification = (st: BigIntStats) =>
  `${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
interface Read {
  /** Cache key only. Authorization binds the hash, not this stat observation. */
  modification: string;
  seal?: string;
  fileSource?: string;
  source: string;
  size: number;
  mtimeMs: number;
  /** Offset after the last complete line read. */
  end: number;
}
/** A service account never adopts another account's sessions, even if a
 * configured sessionDir makes them readable (notably under uid 0). */
function assertSessionFile(st: BigIntStats): void {
  if (
    !st.isFile() ||
    (typeof process.getuid === "function" &&
      Number(st.uid) !== process.getuid())
  )
    throw new ContractError("forbidden");
}
/** Reads the complete lines from `from`, or from 0 when the file was replaced
 * or shortened. A final line without its newline is left for the next read. */
function readLines(
  path: string,
  from: Read | undefined,
  onLine: (text: string, pos: number, source: string) => void,
  restart?: () => void,
  sealed = false,
): Read & { restarted: boolean } {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd, { bigint: true });
    assertSessionFile(st);
    const { source, fileSource } = readIdentity(path, st);
    const size = Number(st.size);
    const stamp = modification(st);
    const unchanged = from?.source === source && from.modification === stamp;
    const restarted =
      !from ||
      from.source !== source ||
      (!unchanged && size <= from.size) ||
      (sealed && !(unchanged && from.seal));
    const hash = sealed && restarted ? createHash("sha256") : undefined;
    const start = restarted ? 0 : from.end;
    if (restarted) restart?.();
    let end = start;
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let at = start;
    let parts: Buffer[] = [];
    while (at < size) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at);
      if (!n) break;
      hash?.update(buffer.subarray(0, n));
      let begin = 0;
      for (
        let i = buffer.indexOf(10);
        i >= 0 && i < n;
        i = buffer.indexOf(10, begin)
      ) {
        const piece = buffer.subarray(begin, i);
        const text = parts.length
          ? Buffer.concat([...parts, piece]).toString("utf8")
          : piece.toString("utf8");
        if (text.trim()) onLine(text, end, source);
        parts = [];
        begin = i + 1;
        end = at + begin;
      }
      if (begin < n) parts.push(Buffer.from(buffer.subarray(begin, n)));
      at += n;
    }
    if (sealed) {
      const after = lstatSync(path, { bigint: true });
      assertSessionFile(after);
      if (
        at !== size ||
        end !== size ||
        readIdentity(path, after).source !== source ||
        modification(after) !== stamp ||
        modification(fstatSync(fd, { bigint: true })) !== stamp
      )
        throw new ContractError("stale");
    }
    return {
      source,
      fileSource,
      modification: stamp,
      seal: hash?.digest("hex") ?? (unchanged ? from?.seal : undefined),
      size,
      // Listing order and its wire cursor use whole milliseconds. Keep the
      // nanosecond stamp above for cache invalidation, not for breaking ties.
      mtimeMs: Number(st.mtimeMs),
      end,
      restarted,
    };
  } finally {
    closeSync(fd);
  }
}

const message = (entry: SessionEntry): Record<string, unknown> | undefined => {
  if (entry.type !== "message") return undefined;
  const m = own(entry.raw, "message");
  return m && typeof m === "object" && !Array.isArray(m)
    ? (m as Record<string, unknown>)
    : undefined;
};
const role = (entry: SessionEntry): unknown => {
  if (entry.type !== "message") return undefined;
  if (entry.role !== undefined) return entry.role ?? undefined;
  const m = message(entry);
  return m ? own(m, "role") : undefined;
};
const isUser = (entry: SessionEntry) => role(entry) === "user";
function imageDescriptors(entry: SessionEntry): ChatImage[] {
  const content = message(entry)?.content;
  if (!isUser(entry) || !Array.isArray(content)) return [];
  return content.flatMap((b, index) =>
    b?.type === "image" &&
    IMAGE_TYPES.includes(b.mimeType) &&
    typeof b.data === "string" &&
    b.data.length > 0
      ? [{ entry: entry.id, index, mimeType: b.mimeType }]
      : [],
  );
}
/** Read only one supported image on the exact selected branch. Never exposes a
 * session path, remote URL, or base64 in the regular conversation projection. */
export function sessionImage(
  session: ParsedSession,
  leaf: string | null,
  entry: string,
  index: number,
  offset: number,
): WorkbenchResult {
  if (!session.contains(leaf, entry)) throw new ContractError("stale");
  const row = session.byId.get(entry);
  const descriptor =
    row && imageDescriptors(row).find((image) => image.index === index);
  if (!row || !descriptor) throw new ContractError("invalid");
  const content = message(row)?.content;
  if (!Array.isArray(content)) throw new ContractError("invalid");
  const block = content[index] as { data: string };
  return imagePart(block.data, descriptor.mimeType, offset);
}
/** Same bounded bytes for a retained Pi image and a not-yet-flushed live input. */
export function imagePart(
  encoded: string,
  mimeType: string,
  offset: number,
): WorkbenchResult {
  try {
    validateImageBytes(decodeImageBase64(encoded), mimeType);
  } catch {
    throw new ContractError("corrupt-selected");
  }
  if (
    offset < 0 ||
    offset >= encoded.length ||
    offset % IMAGE_LIMITS.chunkChars
  )
    throw new ContractError("invalid");
  const data = encoded.slice(offset, offset + IMAGE_LIMITS.chunkChars);
  return {
    kind: "conversation-image",
    mimeType,
    data,
    next: offset + data.length < encoded.length ? offset + data.length : null,
  };
}

function contentText(content: unknown, omitted?: ChatTurn["omitted"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b =
      block && typeof block === "object"
        ? (block as Record<string, unknown>)
        : {};
    const kind = own(b, "type");
    const value = own(b, "text");
    if (kind === "text" && typeof value === "string") parts.push(value);
    else if (omitted && kind === "image") omitted.media = true;
    else if (omitted) omitted.other = true;
  }
  return parts.join("\n");
}
const firstLine = (value: string) =>
  [
    ...(value
      .trim()
      .slice(0, 2 * TITLE_CHARS)
      .split("\n", 1)[0] ?? ""),
  ]
    .slice(0, TITLE_CHARS)
    .join("");
const time = (value: string) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};
/** Status from an assistant message's stop reason, as Pi records it. */
function stopStatus(m: Record<string, unknown>): {
  status: ChatStatus;
  notice: string;
} {
  const reason = own(m, "stopReason");
  if (reason === "error") {
    const error = own(m, "errorMessage");
    return {
      status: "failed",
      notice: typeof error === "string" ? error : "The model request failed.",
    };
  }
  if (reason === "aborted") return { status: "canceled", notice: "" };
  return { status: "completed", notice: "" };
}
/** How the reply among a turn's entries ended: its last assistant message's
 * status, as a built turn states it. */
export function replyStatus(entries: readonly SessionEntry[]): ChatStatus {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (role(entries[i]) !== "assistant") continue;
    const m = message(entries[i]);
    if (m) return stopStatus(m).status;
  }
  return "completed";
}

/** Context size as of the last completed model response on a branch. */
export interface BranchUsage {
  /** What that response reported; null when a compaction came after it. */
  tokens: number | null;
  provider: string;
  model: string;
}
/** The tokens an assistant message reported, as Pi counts a valid usage: the
 * reply neither failed nor was aborted, and its total is above zero. */
function reportedUsage(entry: SessionEntry): BranchUsage | undefined {
  if (role(entry) !== "assistant") return undefined;
  const m = message(entry);
  if (!m) return undefined;
  const reason = own(m, "stopReason"),
    usage = own(m, "usage");
  if (
    reason === "aborted" ||
    reason === "error" ||
    !usage ||
    typeof usage !== "object"
  )
    return undefined;
  const count = (key: string) => {
    const value = own(usage as Record<string, unknown>, key);
    return typeof value === "number" ? value : Number.NaN;
  };
  const tokens =
    count("totalTokens") ||
    count("input") + count("output") + count("cacheRead") + count("cacheWrite");
  if (!(tokens > 0) || !Number.isFinite(tokens)) return undefined;
  const provider = own(m, "provider"),
    model = own(m, "model");
  return {
    tokens: Math.min(Math.ceil(tokens), Number.MAX_SAFE_INTEGER),
    provider: typeof provider === "string" ? provider : "",
    model: typeof model === "string" ? model : "",
  };
}

/** A session's input tokens by how the provider's prompt cache took them,
 * summed as Pi's own session statistics sum them: over every usage record in
 * the session file, whichever branch it is on. */
export interface SessionCache {
  /** Sent uncached. */
  input: number;
  read: number;
  write: number;
  /** Summed reported cost in USD. */
  cost: number;
}
/** The usage record an entry carries where Pi's session statistics look for
 * one: a usage entry, a compaction or branch summary, an assistant message or
 * a tool result. */
function recordedUsage(entry: SessionEntry): unknown {
  if (["usage", "compaction", "branch_summary"].includes(entry.type))
    return own(entry.raw, "usage");
  const m = message(entry);
  const from = m && own(m, "role");
  return m && (from === "assistant" || from === "toolResult")
    ? own(m, "usage")
    : undefined;
}

/** What a listing needs, folded line by line so a long session is read once. */
export interface SessionSummary {
  id: string;
  cwd: string;
  version: number;
  created: number;
  name: string | null;
  firstUser: string | null;
  /** The last appended entry: Pi's current leaf when it opens the file. */
  leaf: string | null;
  webui: boolean;
  /** Workflows the terminal recorded in this session, oldest first. */
  runs: string[];
  /** Native Cadence mode as last recorded. */
  cadence: boolean;
  stop: { status: ChatStatus; notice: string } | null;
}
function emptySummary(): SessionSummary {
  return {
    id: "",
    cwd: "",
    version: 0,
    created: 0,
    name: null,
    firstUser: null,
    leaf: null,
    webui: false,
    runs: [],
    cadence: false,
    stop: null,
  };
}
function fold(summary: SessionSummary, line: Line): void {
  if (line.kind === "header") {
    summary.id = line.header.id;
    summary.cwd = line.header.cwd;
    summary.version = line.header.version;
    summary.created = time(line.header.timestamp);
    return;
  }
  const entry = line.entry;
  summary.leaf = entry.id;
  if (entry.type === "session_info") {
    const name = own(entry.raw, "name");
    summary.name = typeof name === "string" && name.trim() ? name : null;
  } else if (entry.type === "custom") {
    const kind = own(entry.raw, "customType");
    if (kind === WEBUI_SESSION_ENTRY) summary.webui = true;
    if (kind === CADENCE_MODE_ENTRY) {
      const data = own(entry.raw, "data");
      const d =
        data && typeof data === "object"
          ? (data as Record<string, unknown>)
          : {};
      const runId = own(d, "runId");
      summary.cadence = own(d, "enabled") === true;
      if (
        typeof runId === "string" &&
        /^[0-9a-f-]{36}$/.test(runId) &&
        !summary.runs.includes(runId) &&
        summary.runs.length < 200
      )
        summary.runs.push(runId);
    }
  } else {
    const m = message(entry);
    if (m && own(m, "role") === "user" && summary.firstUser === null) {
      const text = firstLine(contentText(own(m, "content")));
      if (text) summary.firstUser = text;
    }
    if (m && own(m, "role") === "assistant") summary.stop = stopStatus(m);
  }
}

/** The optional bridge contains identity only; old markers remain valid. */
function commandMarker(entry: SessionEntry) {
  if (
    entry.type !== "custom" ||
    (entry.customType !== undefined
      ? entry.customType
      : own(entry.raw, "customType")) !== BROWSER_COMMAND_ENTRY
  )
    return undefined;
  const value = own(entry.raw, "data");
  const d = closed(value, [
    "commandId",
    "userId",
    ...(Object.hasOwn(value ?? {}, "run") ? ["run"] : []),
    ...(Object.hasOwn(value ?? {}, "captureMessageId")
      ? ["captureMessageId"]
      : []),
    ...(Object.hasOwn(value ?? {}, "captureResultCallId")
      ? ["captureResultCallId"]
      : []),
  ]);
  if (d.captureResultCallId !== undefined && d.captureMessageId === undefined)
    throw new ContractError("corrupt-selected");
  return {
    commandId: decodeId(d.commandId),
    userId: decodeEntryId(d.userId),
    ...(d.run === undefined ? {} : { run: decodeId(d.run) }),
    ...(d.captureMessageId === undefined
      ? {}
      : { captureMessageId: decodeId(d.captureMessageId) }),
    ...(d.captureResultCallId === undefined
      ? {}
      : { captureResultCallId: decodeId(d.captureResultCallId) }),
  };
}
interface CaptureLink {
  messageId: string;
  resultCallId?: string;
}
/** Validate the bridge on this branch, including entries with no visible blocks.
 * Admission parent/offset/run checks remain in runEntries; no text comparison. */
function captureLinks(entries: SessionEntry[]): Map<string, CaptureLink> {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const commands = new Map<string, ReturnType<typeof commandMarker>>();
  const ids = new Set<string>();
  const links = new Map<string, CaptureLink>();
  let user: string | undefined;
  for (const entry of entries) {
    if (isUser(entry)) user = entry.id;
    const marker = commandMarker(entry);
    if (!marker) continue;
    const first = commands.get(marker.commandId);
    const parent = entry.parentId ? byId.get(entry.parentId) : undefined;
    if (
      !parent ||
      parent.pos >= entry.pos ||
      parent.type !== "message" ||
      !["user", "assistant", "toolResult"].includes(role(parent) as string) ||
      marker.userId !== user ||
      (!first && entry.parentId !== marker.userId) ||
      (first && (first.userId !== marker.userId || first.run !== marker.run)) ||
      marker.run === marker.commandId ||
      (marker.captureResultCallId !== undefined &&
        role(parent) !== "toolResult")
    )
      throw new ContractError("corrupt-selected");
    commands.set(marker.commandId, marker);
    if (marker.captureMessageId) {
      if (ids.has(marker.captureMessageId) || links.has(parent.id))
        throw new ContractError("corrupt-selected");
      ids.add(marker.captureMessageId);
      if (marker.captureResultCallId) {
        if (ids.has(marker.captureResultCallId))
          throw new ContractError("corrupt-selected");
        ids.add(marker.captureResultCallId);
      }
      links.set(parent.id, {
        messageId: marker.captureMessageId,
        ...(marker.captureResultCallId
          ? { resultCallId: marker.captureResultCallId }
          : {}),
      });
    }
  }
  return links;
}
/** One `cadence-browser-command/1` entry: the user entry it names and, for a
 * message sent into a running reply, that reply's command. */
interface Boundary {
  entry: SessionEntry;
  user: unknown;
  run: unknown;
}
/** Incremental entry/branch index; bodies are read on demand in a bounded LRU.
 * Metadata still scales with entry count (as does the installed SDK manager). */
export class ParsedSession {
  incarnation = randomUUID();
  readonly entries: SessionEntry[] = [];
  readonly byId = new Map<string, SessionEntry>();
  readonly children = new Map<string, SessionEntry[]>();
  header: Header | null = null;
  read: Read | undefined;
  private bodies = new Map<
    number,
    { value: Record<string, unknown>; bytes: number }
  >();
  private bodyBytes = 0;
  private readonly usages = new Map<string, BranchUsage | null>();
  /** Folded as the file's lines are indexed, so no body is read for it. */
  readonly cache: SessionCache = { input: 0, read: 0, write: 0, cost: 0 };
  /** Each browser command's boundaries in the order Pi appended them. */
  private readonly boundaries = new Map<string, Boundary[]>();
  private readonly captureOccurrences = new Map<string, number>();
  constructor(readonly path: string) {}
  private body(
    pos: number,
    bytes: number,
    source: string,
  ): Record<string, unknown> {
    if (this.read?.source !== source) throw new ContractError("stale");
    const hit = this.bodies.get(pos);
    if (hit) {
      this.bodies.delete(pos);
      this.bodies.set(pos, hit);
      return hit.value;
    }
    const fd = openSync(
      this.path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    let value: Record<string, unknown>;
    try {
      const st = fstatSync(fd, { bigint: true });
      assertSessionFile(st);
      if (
        readIdentity(this.path, st).source !== source ||
        st.size < pos + bytes
      )
        throw new ContractError("stale");
      const buffer = Buffer.allocUnsafe(bytes);
      let at = 0;
      while (at < bytes) {
        const n = readSync(fd, buffer, at, bytes - at, pos + at);
        if (!n) throw new ContractError("unavailable");
        at += n;
      }
      value = JSON.parse(buffer.toString("utf8"));
    } finally {
      closeSync(fd);
    }
    if (bytes <= BODY_CACHE_BYTES) {
      while (this.bodyBytes + bytes > BODY_CACHE_BYTES) {
        const oldest = this.bodies.entries().next().value;
        if (!oldest) throw new ContractError("corrupt-selected");
        this.bodyBytes -= oldest[1].bytes;
        this.bodies.delete(oldest[0]);
      }
      this.bodies.set(pos, { value, bytes });
      this.bodyBytes += bytes;
    }
    return value;
  }
  private count(entry: SessionEntry): void {
    const usage = recordedUsage(entry);
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
    const add = (key: keyof SessionCache, name: string) => {
      const value = own(usage as Record<string, unknown>, name);
      // A count Pi could not have recorded adds nothing, never NaN.
      if (typeof value === "number" && Number.isFinite(value) && value > 0)
        this.cache[key] = Math.min(
          this.cache[key] + Math.ceil(value),
          Number.MAX_SAFE_INTEGER,
        );
    };
    add("input", "input");
    add("read", "cacheRead");
    add("write", "cacheWrite");
    const cost = own(usage as Record<string, unknown>, "cost");
    if (cost && typeof cost === "object" && !Array.isArray(cost)) {
      const total = own(cost as Record<string, unknown>, "total");
      if (typeof total === "number" && Number.isFinite(total) && total > 0)
        this.cache.cost = Math.min(
          this.cache.cost + total,
          Number.MAX_SAFE_INTEGER,
        );
    }
  }
  /** Without a durable file generation, hold the inode for the Send or its
   * published design. Re-index under the pin: a cached dev/ino alone cannot
   * prove what was read before it opened. Later reads must match this source. */
  pinLiveFile(): (() => void) | undefined {
    if (!this.read || this.read.fileSource) return undefined;
    const { source } = this.read;
    const header = this.header;
    const fd = openSync(
      this.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(fd, { bigint: true });
      assertSessionFile(st);
      if (readIdentity(this.path, st).source !== source)
        throw new ContractError("stale");
      this.refresh(true);
      if (
        this.read.source !== source ||
        !header ||
        this.header?.id !== header.id ||
        this.header.cwd !== header.cwd ||
        this.header.version !== header.version
      )
        throw new ContractError("stale");
      return () => closeSync(fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  refresh(reindex = false, sealed = false): this {
    const next = readLines(
      this.path,
      reindex ? undefined : this.read,
      (text, pos, source) => {
        const line = parseLine(text, pos);
        if (!line) return;
        if (line.kind === "header") {
          if (sealed && this.header)
            throw new ContractError("corrupt-selected");
          this.header ??= line.header;
          return;
        }
        const entry = line.entry;
        if (this.byId.has(entry.id)) return;
        if (
          entry.type === "custom" &&
          own(entry.raw, "customType") === BROWSER_COMMAND_ENTRY
        ) {
          const data = own(entry.raw, "data");
          const d =
            data && typeof data === "object" && !Array.isArray(data)
              ? (data as Record<string, unknown>)
              : {};
          for (const field of ["captureMessageId", "captureResultCallId"]) {
            const captureId = own(d, field);
            if (typeof captureId === "string")
              this.captureOccurrences.set(
                captureId,
                (this.captureOccurrences.get(captureId) ?? 0) + 1,
              );
          }
          const commandId = own(d, "commandId");
          if (typeof commandId === "string") {
            const boundary = {
              entry,
              user: own(d, "userId"),
              run: own(d, "run"),
            };
            const known = this.boundaries.get(commandId);
            if (known) known.push(boundary);
            else this.boundaries.set(commandId, [boundary]);
          }
        }
        this.count(entry);
        const bytes = Buffer.byteLength(text);
        // The descriptor retains only its offset/length, not the parsed body or
        // the callback's source text. No original history is rewritten or copied.
        Object.defineProperty(entry, "raw", {
          enumerable: true,
          get: this.body.bind(this, pos, bytes, source),
        });
        this.entries.push(entry);
        this.byId.set(entry.id, entry);
        const key = entry.parentId ?? "";
        const siblings = this.children.get(key);
        if (siblings) siblings.push(entry);
        else this.children.set(key, [entry]);
      },
      () => {
        this.incarnation = randomUUID();
        this.entries.length = 0;
        this.byId.clear();
        this.children.clear();
        this.bodies.clear();
        this.bodyBytes = 0;
        this.usages.clear();
        this.cache.input =
          this.cache.read =
          this.cache.write =
          this.cache.cost =
            0;
        this.boundaries.clear();
        this.captureOccurrences.clear();
        this.header = null;
      },
      sealed,
    );
    this.read = next;
    return this;
  }
  validateCaptures(entries: SessionEntry[]): void {
    for (const link of captureLinks(entries).values())
      for (const id of [link.messageId, link.resultCallId])
        if (id !== undefined && this.captureOccurrences.get(id) !== 1)
          throw new ContractError("corrupt-selected");
  }
  /** Pi's current leaf: the entry appended last. */
  current(): string | null {
    return this.entries.at(-1)?.id ?? null;
  }
  /** Root-to-leaf entries of one branch. */
  branch(leaf: string | null): SessionEntry[] {
    const out: SessionEntry[] = [];
    let entry = leaf === null ? undefined : this.byId.get(leaf);
    if (leaf !== null && !entry) throw new ContractError("stale");
    for (let n = 0; entry && n <= this.entries.length; n++) {
      out.push(entry);
      entry =
        entry.parentId === null ? undefined : this.byId.get(entry.parentId);
    }
    return out.reverse();
  }
  /** Whether `ancestor` is on the branch that ends at `leaf`. */
  contains(leaf: string | null, ancestor: string): boolean {
    let entry = leaf === null ? undefined : this.byId.get(leaf);
    for (let n = 0; entry && n <= this.entries.length; n++) {
      if (entry.id === ancestor) return true;
      entry =
        entry.parentId === null ? undefined : this.byId.get(entry.parentId);
    }
    return false;
  }
  /** The context size the newest valid model response on this branch
   * reported, looking back at most `USAGE_WALK` entries from `leaf` and
   * reading only message bodies. A compaction newer than that response leaves
   * the size unknown. Pi adds an estimate of the messages after the response;
   * this figure does not. Null when the walk finds no such response. */
  usage(leaf: string | null): BranchUsage | null {
    if (leaf === null) return null;
    const known = this.usages.get(leaf);
    if (known !== undefined) return known;
    let found: BranchUsage | null = null,
      compacted = false;
    let entry = this.byId.get(leaf);
    for (let n = 0; entry && n < USAGE_WALK; n++) {
      if (entry.type === "compaction") compacted = true;
      else {
        const usage = reportedUsage(entry);
        if (usage) {
          found = compacted ? { ...usage, tokens: null } : usage;
          break;
        }
      }
      entry =
        entry.parentId === null ? undefined : this.byId.get(entry.parentId);
    }
    // A branch end's ancestors never change while this file is the same one.
    if (this.usages.size >= USAGE_RESULTS)
      this.usages.delete(this.usages.keys().next().value as string);
    this.usages.set(leaf, found);
    return found;
  }
  /** Entries nothing continues from: more than one means the session branched.
   * A name record nothing continues is not a branch: one appended while a
   * terminal held the session ends up beside what the terminal writes next. */
  leaves(): number {
    // Children follow their parents in the file, so one backward pass decides
    // which name records lead only to other name records.
    const names = new Set<string>();
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (
        entry.type === "session_info" &&
        (this.children.get(entry.id) ?? []).every((child) =>
          names.has(child.id),
        )
      )
        names.add(entry.id);
    }
    let count = 0;
    for (const entry of this.entries) {
      if (names.has(entry.id)) continue;
      const children = this.children.get(entry.id);
      if (
        !children ||
        (names.size > 0 && children.every((child) => names.has(child.id)))
      )
        count++;
    }
    return count;
  }
  /** Whether Pi has written the message of a browser command. */
  delivered(commandId: string): boolean {
    return this.boundaries.has(commandId);
  }
  /** A command's user entry and boundaries: the first boundary follows the
   * entry it names, which was written at or after `offset`. */
  private owned(
    commandId: string,
    offset: number,
  ): { user: SessionEntry; boundaries: Boundary[] } | undefined {
    const boundaries = this.boundaries.get(commandId);
    if (!boundaries) return undefined;
    const first = boundaries[0];
    const user =
      typeof first.user === "string" ? this.byId.get(first.user) : undefined;
    if (
      !user ||
      !isUser(user) ||
      first.entry.parentId !== user.id ||
      user.pos < offset ||
      first.entry.pos <= user.pos
    )
      throw new ContractError("corrupt-selected");
    return { user, boundaries };
  }
  /** Whether `entry` continues `parent` through entries written at or after
   * `offset`. */
  private follows(
    entry: SessionEntry | undefined,
    parent: string | null,
    offset: number,
  ): boolean {
    for (
      let n = 0;
      entry && n <= this.entries.length && entry.pos >= offset;
      n++
    ) {
      if (entry.parentId === parent) return true;
      entry =
        entry.parentId === null ? undefined : this.byId.get(entry.parentId);
    }
    return false;
  }
  /** Exact browser ownership, recorded by the worker through Pi's public
   * manager after each finalized message. Equal text is never identity. */
  commandEntries(
    commandId: string,
    parent: string | null,
    offset: number,
  ): SessionEntry[] {
    return this.runEntries({ commandId, parent, offset }, [])[0]?.entries ?? [];
  }
  /** One admitted run as its worker recorded it, a part for each message Pi
   * was given: the run's own, then every message sent into it that has a
   * boundary, in the order Pi wrote them. A part reaches from its user entry
   * to the entry before the next part's, the last to the run's newest
   * boundary. A message without a boundary was not delivered and has none. */
  runEntries(
    run: { commandId: string; parent: string | null; offset: number },
    inputs: readonly { commandId: string; offset: number }[],
  ): { commandId: string; entries: SessionEntry[] }[] {
    const first = this.owned(run.commandId, run.offset);
    const sent = inputs.flatMap((input) => {
      const owned = this.owned(input.commandId, input.offset);
      return owned ? [{ commandId: input.commandId, ...owned }] : [];
    });
    if (!first) {
      // Pi writes a run's own message before any sent into it.
      if (sent.length) throw new ContractError("corrupt-selected");
      return [];
    }
    if (!this.follows(first.user, run.parent, run.offset))
      throw new ContractError("stale");
    if (
      first.boundaries.some((boundary) => boundary.run !== undefined) ||
      sent.some((part) =>
        part.boundaries.some((boundary) => boundary.run !== run.commandId),
      )
    )
      throw new ContractError("corrupt-selected");
    const parts = [
      { commandId: run.commandId, ...first },
      ...sent.sort((a, b) => a.user.pos - b.user.pos),
    ];
    let newest = first.boundaries[0].entry;
    for (const part of parts)
      for (const boundary of part.boundaries)
        if (boundary.entry.pos > newest.pos) newest = boundary.entry;
    const chain = this.branch(newest.id);
    const at = new Map(chain.map((entry, index) => [entry.id, index]));
    const starts = parts.map((part) => at.get(part.user.id) ?? -1);
    return parts.map((part, index) => {
      const start = starts[index],
        end = starts[index + 1] ?? chain.length;
      // Every boundary lies on the one chain, inside its own part, and names
      // that part's user entry.
      if (
        start < 0 ||
        end <= start ||
        part.boundaries.some((boundary) => {
          const position = at.get(boundary.entry.id) ?? -1;
          return (
            position <= start ||
            position >= end ||
            boundary.user !== part.user.id
          );
        })
      )
        throw new ContractError("corrupt-selected");
      const entries = chain.slice(start, end);
      this.validateCaptures(entries);
      return { commandId: part.commandId, entries };
    });
  }

  /** User messages as a tree, each naming the newest entry below it and
   * whether it is on the branch that ends at `leaf`. */
  tree(
    leaf: string | null,
    secrets: readonly string[],
  ): {
    nodes: ChatTreeNode[];
    truncated: boolean;
  } {
    // Newest first: the first descendant to reach an ancestor is its newest.
    const newest = new Map<string, SessionEntry>();
    for (let i = this.entries.length - 1; i >= 0; i--) {
      let entry: SessionEntry | undefined = this.entries[i];
      const leaf = entry;
      for (let n = 0; entry && !newest.has(entry.id) && n <= i; n++) {
        newest.set(entry.id, leaf);
        entry =
          entry.parentId === null ? undefined : this.byId.get(entry.parentId);
      }
    }
    const onBranch = new Set(this.branch(leaf).map((entry) => entry.id));
    const users = this.entries.filter(isUser);
    const kept = users.slice(-TREE_NODES);
    const keep = new Set(kept.map((entry) => entry.id));
    const nodes = kept.map((entry) => {
      let parent: SessionEntry | undefined =
        entry.parentId === null ? undefined : this.byId.get(entry.parentId);
      for (
        let n = 0;
        parent && !keep.has(parent.id) && n <= this.entries.length;
        n++
      )
        parent =
          parent.parentId === null ? undefined : this.byId.get(parent.parentId);
      const m = message(entry) ?? {};
      return {
        id: entry.id,
        parent: parent?.id ?? null,
        text: clipText(
          sanitizeText(firstLine(contentText(own(m, "content"))), secrets),
          512,
        ),
        at: time(entry.timestamp),
        leaf: (newest.get(entry.id) ?? entry).id,
        current: onBranch.has(entry.id),
      };
    });
    return { nodes, truncated: kept.length < users.length };
  }
}

/** A branch split into turns: each starts at a user message. Entries before
 * the first user message form a turn of their own only when one is shown. */
export function turnSpans(path: SessionEntry[]): SessionEntry[][] {
  const turns: SessionEntry[][] = [];
  for (const entry of path) {
    if (isUser(entry) || !turns.length) turns.push([entry]);
    else turns[turns.length - 1].push(entry);
  }
  if (turns.length && !isUser(turns[0][0]) && !turns[0].some(shown))
    turns.shift();
  return turns;
}
function shown(entry: SessionEntry): boolean {
  if (entry.type === "message")
    return ["user", "assistant", "toolResult", "bashExecution"].includes(
      role(entry) as string,
    );
  if (entry.type === "custom_message")
    return entry.display ?? own(entry.raw, "display") === true;
  return entry.type === "compaction" || entry.type === "branch_summary";
}

/** One turn as listed steps, with every item redacted and split into the parts
 * a step-detail read returns. */
export interface BuiltTurn {
  activity?: ChatActivity;
  /** Internal identities, including empty assistant and tool-result messages. */
  captureMessages?: string[];
  retry?: ChatTurn["retry"];
  request?: ChatTurn["request"];
  id: string;
  entry: string | null;
  /** The entry the turn's first message continues, as recorded. */
  parent: string | null;
  at: number;
  /** Milliseconds from the user message to the first assistant output. */
  firstTokenMs?: number;
  status: ChatStatus;
  notice: string;
  omitted: ChatTurn["omitted"];
  items: ChatItem[];
  steps: ChatStep[];
  parts: ChatItem[][];
}
const clip = (value: string, bytes: number) => clipText(value, bytes);
/** Pi's entries of one turn as chat items: user and assistant text, readable
 * thinking, tool calls paired with their results, terminal `!` commands,
 * summaries and extension messages shown in the terminal. Thinking Pi stored
 * unreadable (redacted, or a signature without text) and unsupported media are
 * flagged, not shown; a thinking signature is never returned. */
export function turnItems(
  entries: SessionEntry[],
  secrets: readonly string[],
): Omit<BuiltTurn, "steps" | "parts"> {
  const links = captureLinks(entries);
  const userCommands = new Map(
    entries.flatMap((entry) => {
      const marker = commandMarker(entry);
      return marker && entry.parentId === marker.userId
        ? [[marker.userId, marker.commandId] as const]
        : [];
    }),
  );
  const omitted = { thinking: false, media: false, other: false };
  const items: ChatItem[] = [];
  // Source identity stays local to this projection. Public names are redacted
  // and clipped for display, so they cannot identify a result's declaration.
  const tools = new Map<
    string,
    { rawName: string; item: ChatItem; at: number } | null
  >();
  let status: ChatStatus = "completed",
    notice = "",
    userAt = 0,
    firstOutputAt = 0;
  const add = (item: ChatItem) => {
    items.push({
      ...item,
      id: clip(item.id, 160) || "item",
      name: clip(sanitizeText(item.name, secrets), 128),
      text: sanitizeText(item.text, secrets),
      args: sanitizeText(item.args, secrets),
    });
    return items[items.length - 1];
  };
  const tool = (
    id: string,
    name: string,
    args: string,
    text = "",
    error = false,
  ) =>
    add({
      id,
      renderId: `pi:${id}`,
      role: "tool",
      name,
      args,
      text,
      error,
      state: error ? "failed" : "completed",
    });
  const nonnegative = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.min(Math.round(value), 2147483647)
      : undefined;
  const exitCodeOf = (
    details: unknown,
    text: string,
    toolName: string,
    isError: boolean,
  ) => {
    if (details && typeof details === "object" && !Array.isArray(details)) {
      for (const key of ["exitCode", "exit_code"])
        if (Object.hasOwn(details, key)) {
          const value = (details as Record<string, unknown>)[key];
          if (
            typeof value === "number" &&
            Number.isInteger(value) &&
            value >= -2147483648 &&
            value <= 2147483647
          )
            return value;
        }
    }
    if (isError && (toolName === "bash" || toolName === "powershell")) {
      const match = /(?:^|\n)Command exited with code (-?\d+)\s*$/u.exec(text);
      if (match) {
        const value = Number(match[1]);
        if (
          Number.isInteger(value) &&
          value >= -2147483648 &&
          value <= 2147483647
        )
          return value;
      }
    }
    return undefined;
  };
  for (const entry of entries) {
    const link = links.get(entry.id),
      captureId = link?.messageId;
    const renderId = (index: number) =>
      captureId ? `capture:${captureId}:${index}` : `pi:${entry.id}:${index}`;
    const m = message(entry);
    if (m) {
      const kind = own(m, "role");
      if (kind === "user") {
        userAt ||= time(entry.timestamp);
        const images = imageDescriptors(entry);
        const content = own(m, "content");
        const flags = { thinking: false, media: false, other: false };
        const text = contentText(content, flags);
        omitted.other ||= flags.other;
        omitted.media ||=
          flags.media &&
          (!Array.isArray(content) ||
            content.filter((b) => b?.type === "image").length > images.length);
        add({
          ...(images.length ? { images } : {}),
          id: entry.id,
          renderId: userCommands.has(entry.id)
            ? `command:${userCommands.get(entry.id)}:user`
            : renderId(0),
          state: "completed",
          role: "user",
          text,
          name: "",
          args: "",
          error: false,
        });
      } else if (kind === "assistant") {
        const at = time(entry.timestamp);
        if (!firstOutputAt && at > 0) firstOutputAt = at;
        const content = own(m, "content");
        const state =
          own(m, "stopReason") === "aborted"
            ? "canceled"
            : ["error", "length"].includes(own(m, "stopReason") as string)
              ? "failed"
              : "completed";
        for (const [index, block] of (Array.isArray(content)
          ? content
          : []
        ).entries()) {
          const b =
            block && typeof block === "object"
              ? (block as Record<string, unknown>)
              : {};
          const type = own(b, "type");
          if (type === "text" && typeof own(b, "text") === "string") {
            const value = own(b, "text") as string;
            add({
              id: `${entry.id}:${index}`,
              renderId: renderId(index),
              state,
              role: "assistant",
              text: value,
              name: "",
              args: "",
              error: ["error", "aborted", "length"].includes(
                own(m, "stopReason") as string,
              ),
            });
          } else if (type === "toolCall") {
            const id = own(b, "id"),
              name = own(b, "name"),
              rawName = typeof name === "string" ? name : "tool";
            let args = "";
            try {
              args = JSON.stringify(own(b, "arguments") ?? {}) ?? "";
            } catch {
              omitted.other = true;
            }
            const call = tool(
              typeof id === "string" && id ? id : `${entry.id}:${index}`,
              rawName,
              args,
            );
            call.renderId = renderId(index);
            // A failed response is not a tool result. Only a matching
            // toolResult below can establish this declaration's outcome.
            call.state =
              state === "failed"
                ? "unavailable"
                : state === "canceled"
                  ? "canceled"
                  : "pending";
            if (typeof id === "string") {
              // Duplicate provider call IDs are ambiguous, never overwrite an earlier execution.
              tools.set(
                id,
                tools.has(id)
                  ? null
                  : { rawName, item: call, at: time(entry.timestamp) },
              );
            }
          } else if (type === "thinking" || type === "redactedThinking") {
            const value = own(b, "thinking");
            if (
              type === "thinking" &&
              typeof value === "string" &&
              value.trim() &&
              own(b, "redacted") !== true
            )
              add({
                id: `${entry.id}:${index}`,
                renderId: renderId(index),
                state: "completed",
                role: "thinking",
                text: value,
                name: "",
                args: "",
                error: false,
              });
            else {
              omitted.thinking = true;
              if (captureId)
                add({
                  id: `${entry.id}:${index}`,
                  renderId: renderId(index),
                  state: "unavailable",
                  role: "thinking",
                  text: "",
                  name: "",
                  args: "",
                  error: false,
                });
            }
          } else if (type === "image") omitted.media = true;
          else omitted.other = true;
        }
        ({ status, notice } = stopStatus(m));
      } else if (kind === "toolResult") {
        const id = own(m, "toolCallId"),
          name = own(m, "toolName");
        const output = sanitizeText(
          contentText(own(m, "content"), omitted),
          secrets,
        );
        const call = typeof id === "string" ? tools.get(id) : undefined;
        const resultAt = time(entry.timestamp);
        const duration =
          nonnegative(own(m, "durationMs")) ??
          (call && call.at > 0 && resultAt > call.at
            ? Math.min(resultAt - call.at, 2147483647)
            : undefined);
        const isError = own(m, "isError") === true;
        const toolName = typeof name === "string" ? name : "tool";
        const exitCode = exitCodeOf(
          own(m, "details"),
          output,
          toolName,
          isError,
        );
        if (!link?.resultCallId && call && call.rawName === toolName) {
          call.item.text = output;
          call.item.error = isError;
          call.item.state = call.item.error ? "failed" : "completed";
          if (duration !== undefined) call.item.durationMs = duration;
          if (exitCode !== undefined) call.item.exitCode = exitCode;
          if (typeof id === "string") tools.delete(id);
        } else {
          const orphan = tool(
            typeof id === "string" && id ? id : entry.id,
            toolName,
            "",
            output,
            isError,
          );
          if (duration !== undefined) orphan.durationMs = duration;
          if (exitCode !== undefined) orphan.exitCode = exitCode;
          // This result belongs to an observed independent execution, not an
          // unresolved declaration, even if its source ID/name would match.
          orphan.renderId = link?.resultCallId
            ? `call:${link.resultCallId}`
            : renderId(0);
        }
      } else if (kind === "bashExecution") {
        const command = own(m, "command"),
          output = own(m, "output"),
          code = own(m, "exitCode");
        const item = tool(
          entry.id,
          "bash",
          JSON.stringify({
            command: typeof command === "string" ? command : "",
          }),
          typeof output === "string" ? output : "",
          own(m, "cancelled") === true ||
            (typeof code === "number" && code !== 0),
        );
        const duration = nonnegative(own(m, "durationMs"));
        if (duration !== undefined) item.durationMs = duration;
        if (typeof code === "number" && Number.isInteger(code)) {
          if (code >= -2147483648 && code <= 2147483647) item.exitCode = code;
        }
      }
    } else if (
      entry.type === "custom_message" &&
      own(entry.raw, "display") === true
    ) {
      const kind = own(entry.raw, "customType");
      tool(
        entry.id,
        typeof kind === "string" ? kind : "message",
        "",
        contentText(own(entry.raw, "content"), omitted),
      );
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      const summary = own(entry.raw, "summary");
      tool(
        entry.id,
        entry.type === "compaction" ? "compaction" : "branch-summary",
        "",
        typeof summary === "string" ? summary : "",
      );
    }
  }
  const first = entries.find(isUser) ?? entries[0];
  const firstTokenMs =
    userAt > 0 && firstOutputAt >= userAt
      ? Math.min(firstOutputAt - userAt, 2147483647)
      : undefined;
  return {
    captureMessages: [...links.values()].map((link) => link.messageId),
    id: first?.id ?? "",
    entry: entries.at(-1)?.id ?? null,
    parent: first?.parentId ?? null,
    at: first ? time(first.timestamp) : 0,
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    status,
    notice: clip(sanitizeText(notice, secrets), NOTICE_BYTES),
    omitted,
    items,
  };
}
/** Exact UTF-8 bytes of a string's JSON encoding, one code unit at a time. */
function encodedChunks(value: string, bytes: number): string[] {
  const chunks: string[] = [];
  let start = 0,
    size = 2;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < value.length;
    const unit =
      c === 0x22 || c === 0x5c
        ? 2
        : c < 0x20
          ? [8, 9, 10, 12, 13].includes(c)
            ? 2
            : 6
          : c < 0x80
            ? 1
            : c < 0x800
              ? 2
              : pair
                ? 4
                : c >= 0xd800 && c <= 0xdfff
                  ? 6
                  : 3;
    if (size + unit > bytes && i > start) {
      chunks.push(value.slice(start, i));
      start = i;
      size = 2;
    }
    size += unit;
    if (pair) i++;
  }
  if (start < value.length) chunks.push(value.slice(start));
  return chunks;
}
/** The parts one item's step-detail reads return, in order. */
export function itemParts(item: ChatItem): ChatItem[] {
  const text = encodedChunks(item.text, PART_TEXT_BYTES),
    args = encodedChunks(item.args, PART_ARGS_BYTES);
  const count = Math.max(text.length, args.length, 1);
  return Array.from({ length: count }, (_, i) => ({
    ...item,
    text: text[i] ?? "",
    args: args[i] ?? "",
  }));
}
/** Project one already-redacted ChatItem into its bounded wire ChatStep using
 * the exact same preview ceiling, version hash, and part count as listTurn. */
export function projectChatStep(item: ChatItem): {
  item: ChatItem;
  step: ChatStep;
  parts: ChatItem[];
} {
  const stamped: ChatItem = {
    ...item,
    renderId: item.renderId ?? `pi:${item.id}`,
    version: createHash("sha256")
      .update(JSON.stringify([item.text, item.args, item.images ?? []]))
      .digest("hex"),
  };
  const parts = itemParts(stamped);
  const listed = chatStep(
    stamped.role === "tool" && stamped.args.length > TARGET_ARGS
      ? { ...stamped, args: "" }
      : stamped,
    0,
  );
  const more =
    listed.clipped ||
    ((stamped.role === "tool" || stamped.role === "thinking") &&
      !!(stamped.args || stamped.text));
  return {
    item: stamped,
    step: { ...listed, parts: more ? parts.length : 0 },
    parts,
  };
}
/** A built turn's listed steps and detail parts. `live` items may still change. */
export function listTurn(turn: Omit<BuiltTurn, "steps" | "parts">): BuiltTurn {
  const projected = turn.items.map(projectChatStep);
  return {
    ...turn,
    items: projected.map((p) => p.item),
    steps: projected.map((p) => p.step),
    parts: projected.map((p) => p.parts),
  };
}

interface Listed extends Read {
  path: string;
  summary: SessionSummary;
}
/** The project's sessions as Pi stores them, listed and opened on demand. */
export class PiSessions {
  private readonly listed = new Map<string, Listed>();
  private readonly open = new Map<string, ParsedSession>();
  private readonly built = new Map<string, BuiltTurn>();
  private incomplete: ContractError | undefined;
  constructor(
    readonly directory: string,
    private readonly cwd: string,
    private readonly project?: {
      defaultCwd: string;
      agentDir: string;
      sessionDir?: string;
    },
  ) {}
  private readonly directories = new Map<string, string>();
  directoryFor(cwd: string): string {
    if (!this.project) {
      if (cwd !== this.cwd) throw new ContractError("stale");
      return this.directory;
    }
    if (resolve(cwd) !== cwd || !withinWorkspace(this.cwd, cwd))
      throw new ContractError("forbidden");
    const path =
      this.project.sessionDir ?? sessionDirectory(cwd, this.project.agentDir);
    this.directories.delete(cwd);
    this.directories.set(cwd, path);
    if (this.directories.size > KNOWN_DIRECTORIES)
      this.directories.delete(this.directories.keys().next().value as string);
    return path;
  }
  private includes(cwd: string): boolean {
    return this.project
      ? resolve(cwd) === cwd && withinWorkspace(this.cwd, cwd)
      : cwd === this.cwd;
  }
  private roots(): string[] {
    const paths = new Set([this.directory]);
    if (this.project) {
      paths.add(this.directoryFor(this.project.defaultCwd));
      for (const path of this.directories.values()) paths.add(path);
      // Discover Pi's normal per-directory groups, never the checkout tree or
      // another account. Header cwd, not the flattened name, proves membership.
      const home = join(this.project.agentDir, "sessions");
      const prefix = `--${this.cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}`;
      try {
        for (const entry of readdirSync(home, { withFileTypes: true }))
          if (entry.isDirectory() && entry.name.startsWith(`${prefix}-`))
            paths.add(join(home, entry.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new ContractError("unavailable");
      }
    }
    if (paths.size > SESSION_DIRECTORIES) throw new ContractError("capacity");
    return [...paths];
  }
  close(): void {
    this.listed.clear();
    this.open.clear();
    this.built.clear();
    this.directories.clear();
    this.incomplete = undefined;
  }
  /** Every session of this project, most recently written first. Unreadable
   * files are left out of the listing, never changed. */
  list(): Listed[] {
    this.incomplete = undefined;
    const names: string[] = [];
    const seenDirectories = new Set<string>();
    for (const directory of this.roots()) {
      try {
        const st = lstatSync(directory);
        if (!st.isDirectory() || st.isSymbolicLink())
          throw new ContractError("forbidden");
        // A configured parent alias and Pi's default group can name the same
        // directory. They are one source, not conflicting session identities.
        const canonical = realpathSync(directory);
        if (seenDirectories.has(canonical)) continue;
        seenDirectories.add(canonical);
        for (const d of readdirSync(canonical, { withFileTypes: true }))
          if (d.isFile() && d.name.endsWith(".jsonl"))
            names.push(join(canonical, d.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new ContractError("unavailable");
      }
    }
    names.sort((a, b) => basename(b).localeCompare(basename(a)));
    names.splice(LISTED_FILES);
    const seen = new Set<string>();
    const out: Listed[] = [];
    for (const path of names) {
      seen.add(path);
      try {
        const listed = this.summary(path);
        if (this.includes(listed.summary.cwd) && listed.summary.version >= 3)
          out.push(listed);
      } catch (error) {
        this.listed.delete(path);
        this.incomplete =
          error instanceof ContractError
            ? error
            : new ContractError("unavailable");
      }
    }
    for (const path of this.listed.keys())
      if (!seen.has(path)) this.listed.delete(path);
    // A session ID is the cross-surface conversation identity. Multiple files
    // must not make a selected directory silently choose another transcript.
    if (new Set(out.map((row) => row.summary.id)).size !== out.length)
      throw new ContractError("conflict");
    return out.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || (a.summary.id < b.summary.id ? -1 : 1),
    );
  }
  private summary(path: string): Listed {
    const st = lstatSync(path, { bigint: true });
    assertSessionFile(st);
    const { source } = readIdentity(path, st);
    const cached = this.listed.get(path);
    if (
      cached &&
      cached.source === source &&
      cached.modification === modification(st)
    )
      return cached;
    let summary = cached
      ? { ...cached.summary, runs: [...cached.summary.runs] }
      : emptySummary();
    const read = readLines(
      path,
      cached,
      (text, pos) => {
        const line = parseLine(text, pos);
        if (!line) return;
        if (line.kind === "header" && summary.id)
          throw new ContractError("corrupt-selected");
        fold(summary, line);
      },
      () => {
        summary = emptySummary();
      },
    );
    if (!summary.id) throw new ContractError("corrupt-selected");
    const listed = { path, ...read, summary };
    this.listed.set(path, listed);
    return listed;
  }
  /** The listed session with this id, if Pi has written it. */
  find(id: string): Listed | undefined {
    const candidates = () =>
      [...this.listed.values()].filter(
        (listed) =>
          listed.summary.id === id && this.includes(listed.summary.cwd),
      );
    let matches = candidates();
    if (matches.length !== 1) {
      this.list();
      matches = candidates();
    }
    if (matches.length > 1) throw new ContractError("conflict");
    const known = matches[0];
    if (!known) {
      // An unidentifiable file might hold this ID. Neither unreadability nor
      // an unsupported format can authorize a new same-ID file.
      if (this.incomplete) throw this.incomplete;
      return undefined;
    }
    // Failed revalidation of a known identity is never treated as absence.
    const listed = this.summary(known.path);
    if (listed.summary.id !== id || !this.includes(listed.summary.cwd))
      throw new ContractError("stale");
    if (listed.summary.version < 3) {
      this.listed.delete(listed.path); // Re-observe a possible external upgrade.
      throw new ContractError("unsupported-context");
    }
    return listed;
  }

  /** The parsed session, brought up to date with what Pi has appended. */
  session(
    id: string,
    listed?: Listed | null,
    seal?: "cached" | "fresh",
  ): ParsedSession | undefined {
    const found = listed === undefined ? this.find(id) : listed;
    if (!found) return undefined;
    let parsed = this.open.get(found.path);
    this.open.delete(found.path);
    parsed ??= new ParsedSession(found.path);
    parsed.refresh(seal === "fresh", !!seal);
    if (parsed.read?.source !== found.source) throw new ContractError("stale");
    if (parsed.header?.id !== id) throw new ContractError("corrupt-selected");
    this.open.set(found.path, parsed);
    if (this.open.size > OPEN_SESSIONS)
      this.open.delete(this.open.keys().next().value as string);
    return parsed;
  }
  /** One turn of a settled branch, built once per content and secret set. */
  turn(
    session: ParsedSession,
    entries: SessionEntry[],
    secrets: readonly string[],
  ): BuiltTurn {
    session.validateCaptures(entries);
    const key = [
      session.path,
      session.incarnation,
      entries[0]?.id,
      entries.at(-1)?.id,
      entries.length,
      createHash("sha256").update(secrets.join("\0")).digest("hex"),
    ].join("|");
    const hit = this.built.get(key);
    this.built.delete(key);
    const turn = hit ?? listTurn(turnItems(entries, secrets));
    this.built.set(key, turn);
    if (this.built.size > BUILT_TURNS)
      this.built.delete(this.built.keys().next().value as string);
    return turn;
  }
}
export function summaryTitle(summary: SessionSummary): string {
  return summary.name ?? summary.firstUser ?? "Conversation";
}

/** Same reader/cache for live and cold views; constructing it never writes or imports the SDK. */
export function checkoutSessions(
  root: string,
  cwd: string,
  agentDir: string,
  sessionDir?: string,
): PiSessions {
  return new PiSessions(sessionDir ?? sessionDirectory(cwd, agentDir), root, {
    defaultCwd: cwd,
    agentDir,
    sessionDir,
  });
}
