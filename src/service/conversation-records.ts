/** Shared readonly Pi session and browser-command records. No SDK, execution owner or writes. */
import { lstatSync, opendirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ConversationLiveFrame } from "../service-wire.ts";
import {
  type ImageModelSelector,
  MESSAGE_BYTES,
  messagePart,
  messageText,
} from "../worker-public.ts";
import { sanitizeText } from "../worker-redaction.ts";
import {
  ContractError,
  closed,
  decodeId,
  integer,
  list,
  oneOf,
  parseWireJson,
  text,
} from "./contracts/core.ts";
import { closures } from "./contracts/domain.ts";
import type { ExecutionContext } from "./contracts/models.ts";
import { decodeExecutionContext } from "./contracts/models.ts";
import type { WorkbenchRead } from "./contracts/workbench.ts";
import {
  CHAT_STATUSES,
  type ChatAttempt,
  type ChatContext,
  type ChatCursor,
  type ChatItem,
  type ChatPending,
  type ChatStatus,
  type ChatSummary,
  type ChatTurnHeader,
  CONVERSATION_NAME_CHARS,
  clipText,
  decodeEntryId,
  decodeSessionId,
  decodeWorkbenchCommand,
  isLiveChatStatus,
  PENDING_TEXT_BYTES,
  STEP_READ,
  UNDELIVERED_TEXT_BYTES,
  WAITING_INPUTS,
  type WorkbenchResult,
} from "./contracts/workbench.ts";
import { textReference } from "./conversation-text.ts";
import type {
  Accepted,
  CommandState,
  LiveInput,
  LiveTurn,
} from "./conversations.ts";
import type { OwnerLease, ServiceCoordination } from "./coordination.ts";
import {
  type BuiltTurn,
  checkoutSessions,
  imagePart,
  listTurn,
  type ParsedSession,
  type PiSessions,
  projectChatStep,
  type SessionEntry,
  sessionImage,
  summaryTitle,
  turnItems,
  turnSpans,
} from "./pi-sessions.ts";
import type { FileSnapshot, PrivateFiles } from "./private-files.ts";
import type { RecoveryLog } from "./recovery-log.ts";

const META_BYTES = 64 * 1024;
const PAGE = 50;
/** Recent browser command overlays, not a session lifetime admission limit. */
export const INDEXED_COMMANDS = 64;
const COMMAND_STATES = 512;
const SUMMARY_STATUSES = 512;
const INTERRUPTED = "Reply interrupted.";
/** How a message sent into a running reply is recorded when that reply's
 * worker ended without giving it to Pi. */
export const NOT_DELIVERED = "Not delivered.";
/** The same when the session could not be read as the reply ended. */
export const UNOBSERVED = "Delivery status unknown.";
/** A message its sender withdrew before Pi was given it; it is not reported
 * as undelivered. */
export const WITHDRAWN = "Withdrawn before it was delivered.";
/** Only these settlements establish that the input did not reach Pi. An
 * unobserved or interrupted input may also have no recorded user entry. */
export function inputNotDelivered(state: CommandState): boolean {
  return (
    state.status === "canceled" &&
    state.user === null &&
    (state.notice === WITHDRAWN || state.notice === NOT_DELIVERED)
  );
}
/** Missing tool results never turn into success merely because the reply ended. */
function settledSteps<T extends BuiltTurn>(turn: T): T {
  if (
    isLiveChatStatus(turn.status) ||
    !turn.items.some((item) =>
      ["pending", "running", "streaming"].includes(item.state ?? ""),
    )
  )
    return turn;
  return {
    ...turn,
    ...listTurn({
      ...turn,
      items: turn.items.map((item) =>
        ["pending", "running", "streaming"].includes(item.state ?? "")
          ? {
              ...item,
              state: turn.status === "canceled" ? "canceled" : "unavailable",
            }
          : item,
      ),
    }),
  };
}
export interface LiveStreamBase {
  leaf: string | null;
  ordinal: number;
  id: string;
  parent: string | null;
  at: number;
  items: ChatItem[];
  earlier: ChatItem[];
  captureMessages: string[];
  omitted: { thinking: boolean; media: boolean; other: boolean };
}
/** Cheap no-follow identity of a retained file ("absent" when missing). It
 * selects cached projections only; every miss re-reads through PrivateFiles. */
export function observedFile(path: string): string {
  try {
    const s = lstatSync(path);
    return [s.dev, s.ino, s.size, s.mode, s.nlink, s.ctimeMs, s.mtimeMs].join(
      ":",
    );
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return "absent";
    throw error;
  }
}

/** Old Cadence transcript identities are not Pi sessions. Presence is enough
 * to refuse reuse; no old decoder, import, repair or deletion is performed. */
export function retiredConversation(
  c: ServiceCoordination,
  id: string,
): boolean {
  decodeSessionId(id);
  return ["identities", "sessions"].some((kind) => {
    const directory = join(c.directory, "conversations-v1", kind);
    return (
      c.files.directory(directory) &&
      observedFile(join(directory, `${id}.json`)) !== "absent"
    );
  });
}
export function assertSupportedConversation(
  c: ServiceCoordination,
  id: string,
): void {
  if (retiredConversation(c, id))
    throw new ContractError("retired-conversation");
}

function ownProp(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}
/** Minimal cross-version metadata from accepted.json: enough to follow a
 * conversation-input to its owning reply and locate Pi entries without
 * strictly decoding unrelated command or model payload fields. */
interface AcceptedMeta {
  kind: "send" | "conversation-input";
  turnId: string;
  session: string;
  parent: string | null;
  offset: number;
}
function decodeAcceptedMeta(value: unknown, commandId: string): AcceptedMeta {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractError("corrupt-selected");
  const command = ownProp(value, "command");
  if (!command || typeof command !== "object" || Array.isArray(command))
    throw new ContractError("corrupt-selected");
  const kind = oneOf(ownProp(command, "kind"), ["send", "conversation-input"]);
  const turnId =
    kind === "conversation-input"
      ? decodeId(ownProp(command, "turnId"))
      : commandId;
  const parent = ownProp(value, "parent");
  return {
    kind,
    turnId,
    session: decodeSessionId(ownProp(value, "session")),
    parent: parent === null ? null : decodeEntryId(parent),
    offset: integer(ownProp(value, "offset"), 0),
  };
}
function isDamageError(error: unknown): boolean {
  return (
    !(error instanceof ContractError) ||
    error.code === "corrupt-selected" ||
    error.code === "invalid" ||
    error.code === "oversize"
  );
}
function readPrivateJson(
  files: PrivateFiles,
  path: string,
  max = META_BYTES,
): unknown | undefined {
  const file = files.read(path, max);
  return file ? parseWireJson(file.bytes.toString("utf8"), max) : undefined;
}
function readNativeClosure(
  files: PrivateFiles,
  root: string,
  commandId: string,
): (typeof closures)[number] | "absent" | "damaged" {
  try {
    const raw = readPrivateJson(
      files,
      join(root, "commands", decodeId(commandId), "native.json"),
    );
    if (raw === undefined) return "absent";
    return oneOf(ownProp(raw, "closure"), closures);
  } catch {
    return "damaged";
  }
}
type CommandSettlement = "settled" | "unconfirmed" | "damaged";
function classifyCommandClosure(
  files: PrivateFiles,
  root: string,
  commandId: string,
): CommandSettlement {
  const cmdPath = (id: string, name: string) =>
    join(root, "commands", decodeId(id), name);
  const readState = (id: string): ChatStatus | "damaged" => {
    try {
      const value = readPrivateJson(files, cmdPath(id, "state.json"));
      if (value === undefined) return "damaged";
      return decodeState(value).status;
    } catch (error) {
      if (isDamageError(error)) return "damaged";
      throw error;
    }
  };
  let turnId = commandId;
  let acceptedDamaged = false;
  try {
    const value = readPrivateJson(files, cmdPath(commandId, "accepted.json"));
    if (value !== undefined)
      turnId = decodeAcceptedMeta(value, commandId).turnId;
  } catch (error) {
    if (!isDamageError(error)) throw error;
    acceptedDamaged = true;
  }
  const latestStatus = readState(commandId);
  const turnStatus = turnId === commandId ? latestStatus : readState(turnId);
  if (latestStatus === "unknown" || turnStatus === "unknown") {
    const native = readNativeClosure(files, root, turnId);
    if (native !== "direct-child-closed" && native !== "not-launched")
      return "unconfirmed";
    return acceptedDamaged ||
      latestStatus === "damaged" ||
      turnStatus === "damaged"
      ? "damaged"
      : "settled";
  }
  if (
    acceptedDamaged ||
    latestStatus === "damaged" ||
    turnStatus === "damaged"
  ) {
    // Never treat an explicit unconfirmed native closure as archivable damage.
    if (readNativeClosure(files, root, turnId) === "unconfirmed")
      return "unconfirmed";
    return "damaged";
  }
  return "settled";
}
export interface ConversationCommandsInspection {
  unconfirmed: boolean;
  corruptRoot: boolean;
  damagedEntries: string[];
}
export function inspectConversationCommands(
  files: PrivateFiles,
  root: string,
  retired?: (id: string) => boolean,
): ConversationCommandsInspection {
  if (!files.directory(dirname(root)))
    return { unconfirmed: false, corruptRoot: false, damagedEntries: [] };
  try {
    if (!files.directory(root))
      return { unconfirmed: false, corruptRoot: false, damagedEntries: [] };
  } catch (error) {
    if (isDamageError(error))
      return { unconfirmed: false, corruptRoot: true, damagedEntries: [] };
    throw error;
  }
  const sessions = join(root, "sessions");
  try {
    if (!files.directory(sessions))
      return { unconfirmed: false, corruptRoot: false, damagedEntries: [] };
  } catch (error) {
    if (isDamageError(error))
      return { unconfirmed: false, corruptRoot: true, damagedEntries: [] };
    throw error;
  }
  const damagedEntries: string[] = [];
  const dir = opendirSync(sessions);
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      const entryPath = join(sessions, e.name);
      if (!e.isFile() || !e.name.endsWith(".json")) {
        damagedEntries.push(entryPath);
        continue;
      }
      try {
        const id = decodeSessionId(e.name.slice(0, -5));
        if (retired?.(id)) {
          damagedEntries.push(entryPath);
          continue;
        }
        const raw = readPrivateJson(files, entryPath, META_BYTES);
        if (raw === undefined) {
          damagedEntries.push(entryPath);
          continue;
        }
        const o = closed(raw, ["schema", "id", "commands"]);
        if (o.schema !== "cadence-session-commands/1" || o.id !== id) {
          damagedEntries.push(entryPath);
          continue;
        }
        const latest = list(o.commands, INDEXED_COMMANDS, decodeId).at(-1);
        if (!latest) continue;
        const status = classifyCommandClosure(files, root, latest);
        if (status === "unconfirmed")
          return { unconfirmed: true, corruptRoot: false, damagedEntries };
        if (status === "damaged") damagedEntries.push(entryPath);
      } catch (error) {
        if (isDamageError(error)) damagedEntries.push(entryPath);
        else throw error;
      }
    }
  } finally {
    dir.closeSync();
  }
  return { unconfirmed: false, corruptRoot: false, damagedEntries };
}
/** Readonly pre-bind check: refuse genuine unconfirmed worker closures before
 * registering a new owner so startup never register-quarantines in a loop. */
export function preflightConversationSettlement(c: ServiceCoordination): void {
  const root = join(c.directory, "conversation-commands-v1");
  if (
    inspectConversationCommands(c.files, root, (id) =>
      retiredConversation(c, id),
    ).unconfirmed
  )
    throw new ContractError("quarantine");
}
/** Archive structurally damaged conversation-command index entries under the
 * owner lease (expiring after 30 days), never touching Pi session files and
 * never clearing a genuine unconfirmed worker closure. */
export function healConversationCommands(
  lease: OwnerLease,
  log: RecoveryLog,
): { healed: boolean; archive: string | null } {
  lease.assert();
  const c = lease.coordination;
  const root = join(c.directory, "conversation-commands-v1");
  const inspected = inspectConversationCommands(c.files, root, (id) =>
    retiredConversation(c, id),
  );
  if (inspected.unconfirmed) throw new ContractError("quarantine");
  if (!inspected.corruptRoot && inspected.damagedEntries.length === 0)
    return { healed: false, archive: null };
  lease.assert();
  const archive = log.archive();
  if (inspected.corruptRoot) {
    archive.keep(root, "conversation-commands-v1");
  } else {
    for (const entryPath of inspected.damagedEntries) {
      lease.assert();
      archive.keep(entryPath);
    }
  }
  if (!archive.used()) return { healed: false, archive: null };
  log.record({
    scope: "project",
    path: c.store.root,
    cause: "storage",
    actions: ["archived-state"],
    workers: 0,
    archive: archive.name,
  });
  return { healed: true, archive: archive.name };
}

function decodeAccepted(value: unknown): Accepted {
  const o = closed(value, [
    "command",
    "at",
    "session",
    "parent",
    "offset",
    ...(Object.hasOwn(value ?? {}, "execution")
      ? ["execution", "directory", "file"]
      : []),
  ]);
  const command = decodeWorkbenchCommand(o.command);
  if (command.kind !== "send" && command.kind !== "conversation-input")
    throw new ContractError("corrupt-selected");
  return {
    command,
    ...(o.execution === undefined
      ? {}
      : {
          execution: decodeExecutionContext(o.execution),
          directory: text(o.directory, 4096, true),
          file: o.file === null ? null : text(o.file, 4096, true),
        }),
    at: integer(o.at, 0),
    session: decodeSessionId(o.session),
    parent: o.parent === null ? null : decodeEntryId(o.parent),
    offset: integer(o.offset, 0),
  };
}
function decodeState(value: unknown): CommandState {
  const o = closed(value, ["status", "notice", "omitted", "user"]);
  const omitted = closed(o.omitted, ["thinking", "media", "other"]);
  return {
    status: oneOf(o.status, CHAT_STATUSES),
    notice: text(o.notice, 4096),
    omitted: {
      thinking: omitted.thinking === true,
      media: omitted.media === true,
      other: omitted.other === true,
    },
    user: o.user === null ? null : decodeEntryId(o.user),
  };
}

/** A live run's entries, one part for each message Pi was given. */
type Parts = ReturnType<ParsedSession["runEntries"]>;

export interface DeliveredMessage {
  commandId: string;
  user: string;
  source: string;
  /** Only a live steer/follow-up, never another message on the branch. */
  inputImageModel?: ImageModelSelector | null;
}

export class ConversationRecords {
  readonly root: string;
  private readonly bindings: string;
  readonly sessions: PiSessions;
  private readonly active: ReadonlyMap<string, LiveTurn>;
  /** The messages sent into the live runs, by their own command. */
  private readonly inputs: ReadonlyMap<string, LiveInput>;
  private knownSecrets: readonly string[] | undefined;
  private readonly states = new Map<
    string,
    { key: string; state: CommandState }
  >();
  // Keep the last observation through live → Pi handoff, never in the Pi
  // session or closure record. Eviction or an owner restart just loses it.
  private readonly recentRequests = new Map<
    string,
    { user: string; request: NonNullable<ChatTurnHeader["request"]> }
  >();
  rememberRequest(
    command: string,
    user: string,
    request: NonNullable<ChatTurnHeader["request"]>,
  ) {
    if (this.recentRequests.size >= INDEXED_COMMANDS) {
      const oldest = this.recentRequests.keys().next().value;
      if (oldest) this.recentRequests.delete(oldest);
    }
    this.recentRequests.set(command, { user, request });
  }
  private readonly summaryStatuses = new Map<
    string,
    {
      listedKey: string;
      indexKey: string;
      watched: readonly [string, string][];
      status: ChatStatus;
    }
  >();
  constructor(
    private readonly o: {
      coordination: ServiceCoordination;
      cwd: string;
      agentDir: string;
      sessionDir?: string;
      secrets(): readonly string[];
      assertCurrent(): void;
      active?: ReadonlyMap<string, LiveTurn>;
      inputs?: ReadonlyMap<string, LiveInput>;
    },
  ) {
    this.root = join(o.coordination.directory, "conversation-commands-v1");
    this.bindings = join(o.coordination.directory, "conversations-v1");
    this.active = o.active ?? new Map();
    this.inputs = o.inputs ?? new Map();
    this.sessions = checkoutSessions(
      o.coordination.store.root,
      o.cwd,
      o.agentDir,
      o.sessionDir,
    );
  }
  private get files() {
    return this.o.coordination.files;
  }
  readSecrets(): readonly string[] {
    try {
      this.knownSecrets = this.o.secrets();
    } catch (error) {
      if (!this.knownSecrets)
        throw error instanceof ContractError
          ? error
          : new ContractError("unavailable");
    }
    return this.knownSecrets;
  }
  path(commandId: string, name: string) {
    return join(this.root, "commands", decodeId(commandId), name);
  }
  assertSupported(id: string): void {
    assertSupportedConversation(this.o.coordination, id);
  }
  isRetired(id: string): boolean {
    return retiredConversation(this.o.coordination, id);
  }
  indexPath(id: string) {
    this.assertSupported(id);
    return join(this.root, "sessions", `${decodeSessionId(id)}.json`);
  }
  read(path: string, max = META_BYTES): unknown | undefined {
    return readPrivateJson(this.files, path, max);
  }
  index(id: string): { file?: FileSnapshot; commands: string[] } {
    const file = this.files.read(this.indexPath(id), META_BYTES);
    if (!file) return { commands: [] };
    const o = closed(parseWireJson(file.bytes.toString("utf8"), META_BYTES), [
      "schema",
      "id",
      "commands",
    ]);
    if (o.schema !== "cadence-session-commands/1" || o.id !== id)
      throw new ContractError("corrupt-selected");
    return { file, commands: list(o.commands, INDEXED_COMMANDS, decodeId) };
  }
  accepted(commandId: string): Accepted | undefined {
    const value = this.read(this.path(commandId, "accepted.json"));
    return value === undefined ? undefined : decodeAccepted(value);
  }
  recordedState(commandId: string): CommandState | undefined {
    const value = this.read(this.path(commandId, "state.json"));
    return value === undefined ? undefined : decodeState(value);
  }
  private acceptedMeta(commandId: string): AcceptedMeta | undefined {
    const value = this.read(this.path(commandId, "accepted.json"));
    return value === undefined
      ? undefined
      : decodeAcceptedMeta(value, commandId);
  }
  /** Cache one verified projection across consecutive part reads. Any change
   * in the body identity or the redaction inputs retires it. */
  private lastBody?: {
    key: string;
    secrets: readonly string[];
    text: string;
    sha256: string;
  };
  private body(accepted: Accepted, secrets: readonly string[]) {
    const { commandId, text, textRef } = accepted.command;
    if (!textRef) {
      const value = sanitizeText(text, secrets);
      return { text: value, sha256: textReference(value).sha256 };
    }
    const path = this.path(commandId, "message.txt");
    const key = `${commandId}:${textRef.sha256}:${textRef.bytes}:${observedFile(path)}`;
    const hit = this.lastBody;
    if (
      hit?.key === key &&
      hit.secrets.length === secrets.length &&
      secrets.every((s, i) => s === hit.secrets[i])
    )
      return hit;
    const file = this.files.read(path, MESSAGE_BYTES);
    if (
      !file ||
      file.identity !== textRef.sha256 ||
      file.bytes.length !== textRef.bytes
    )
      throw new ContractError("corrupt-selected");
    const value = sanitizeText(
      messageText(file.bytes.toString("utf8")),
      secrets,
    );
    this.lastBody = {
      key,
      secrets: [...secrets],
      text: value,
      sha256: textReference(value).sha256,
    };
    return this.lastBody;
  }
  private attemptText(accepted: Accepted, secrets: readonly string[]) {
    const { text, sha256 } = this.body(accepted, secrets);
    const preview = clipText(text, UNDELIVERED_TEXT_BYTES);
    return preview === text
      ? { text }
      : { text: preview, textRef: { bytes: Buffer.byteLength(text), sha256 } };
  }
  /** Tolerates cross-version accepted.json fields when projecting an
   * undelivered attempt's preview text, falling back to command.text. */
  private attemptTextFor(
    commandId: string,
    secrets: readonly string[],
  ): ReturnType<ConversationRecords["attemptText"]> | null {
    try {
      const accepted = this.accepted(commandId);
      return accepted ? this.attemptText(accepted, secrets) : null;
    } catch (error) {
      if (!(error instanceof ContractError) || error.code !== "invalid")
        throw error;
      const raw = this.read(this.path(commandId, "accepted.json"));
      const cmd = ownProp(raw, "command");
      const rawText = ownProp(cmd, "text");
      if (typeof rawText !== "string") return { text: "" };
      return {
        text: clipText(sanitizeText(rawText, secrets), UNDELIVERED_TEXT_BYTES),
      };
    }
  }
  textPart(
    request: Extract<WorkbenchRead, { kind: "conversation-text" }>,
  ): WorkbenchResult {
    const { commandId, id, offset, sha256 } = request;
    const accepted = this.accepted(commandId);
    if (
      !accepted ||
      accepted.session !== id ||
      accepted.command.commandId !== commandId ||
      this.active.has(commandId) ||
      this.inputs.has(commandId) ||
      this.state(commandId).user !== null
    )
      throw new ContractError("stale");
    const body = this.body(accepted, this.readSecrets());
    if (
      sha256 !== body.sha256 ||
      offset >= body.text.length ||
      /[\uDC00-\uDFFF]/.test(body.text.charAt(offset))
    )
      throw new ContractError("stale");
    const data = messagePart(body.text, offset);
    const next = offset + data.length;
    return {
      kind: request.kind,
      data,
      next: next === body.text.length ? null : next,
    };
  }
  state(commandId: string): CommandState {
    const live = this.active.get(commandId) ?? this.inputs.get(commandId);
    if (live) return live.state;
    const path = this.path(commandId, "state.json");
    const key = observedFile(path);
    const hit = this.states.get(commandId);
    if (hit?.key === key) return hit.state;
    const value = this.read(path);
    if (value === undefined) throw new ContractError("corrupt-selected");
    const decoded = decodeState(value);
    // Work left active when the owner stopped is never resumed or reported complete.
    const state = isLiveChatStatus(decoded.status)
      ? { ...decoded, status: "unknown" as const, notice: INTERRUPTED }
      : decoded;
    if (this.states.size >= COMMAND_STATES) this.states.clear();
    this.states.set(commandId, { key, state });
    return state;
  }
  /** Whether the recorded originals leave the worker's closure unconfirmed.
   * A quarantined owner can record an unknown outcome despite known native
   * closure; reading that fact never changes or replays the uncertain command.
   * A command merely left active was cut short by that owner's death. Startup
   * healing stopped its workers, so that one is interrupted, not unknown. A
   * message sent into a reply shares that reply's worker, so its closure is
   * the reply's as well as its own. */
  closureUnknown(commandId: string): boolean {
    const result = classifyCommandClosure(this.files, this.root, commandId);
    if (result === "damaged") throw new ContractError("corrupt-selected");
    return result === "unconfirmed";
  }
  liveFor(id: string): LiveTurn | undefined {
    for (const live of this.active.values())
      if (live.accepted.session === id) return live;
    return undefined;
  }
  controlBound(id: string): boolean {
    const value = this.read(this.controlPath(id));
    if (value === undefined) return false;
    const record = closed(value, ["schema", "conversationId"]);
    if (
      record.schema !== "cadence-conversation-control/1" ||
      record.conversationId !== id
    )
      throw new ContractError("corrupt-selected");
    return true;
  }
  controlPath(id: string) {
    this.assertSupported(id);
    return join(this.bindings, "control-links", `${decodeSessionId(id)}.json`);
  }
  controlKey(id: string): string {
    return observedFile(this.controlPath(id));
  }
  /** The owner's record that the history list leaves a session out. Its
   * presence is the whole fact; Pi's session file is not involved. */
  archivePath(id: string) {
    this.assertSupported(id);
    return join(this.bindings, "archive", `${decodeSessionId(id)}.json`);
  }
  archived(id: string): boolean {
    const path = this.archivePath(id);
    return (
      this.files.directory(join(this.bindings, "archive")) &&
      observedFile(path) !== "absent"
    );
  }
  /** Every archived session, from one directory read rather than a stat each. */
  private archivedSessions(): Set<string> {
    const directory = join(this.bindings, "archive"),
      ids = new Set<string>();
    if (!this.files.directory(directory)) return ids;
    const dir = opendirSync(directory);
    try {
      for (let e = dir.readSync(); e; e = dir.readSync()) {
        if (!e.isFile() || !e.name.endsWith(".json"))
          throw new ContractError("corrupt-selected");
        try {
          ids.add(decodeSessionId(e.name.slice(0, -5)));
        } catch {
          throw new ContractError("corrupt-selected");
        }
      }
    } finally {
      dir.closeSync();
    }
    return ids;
  }
  /** Whether a conversation has this run, live or settled. A message sent
   * into a reply is not one: it has no worker or turn of its own to name. */
  hasCommand(id: string, commandId: string): boolean {
    const meta = this.acceptedMeta(commandId);
    return meta?.session === id && meta.kind === "send";
  }
  /** The run a command belongs to: its own, or that of the reply it was sent
   * into, decoded without unrelated command/model payload fields. */
  private runMetaOf(
    commandId: string,
  ): { commandId: string; meta: AcceptedMeta } | undefined {
    const meta = this.acceptedMeta(commandId);
    if (!meta) return undefined;
    if (meta.kind !== "conversation-input") return { commandId, meta };
    const run = this.acceptedMeta(meta.turnId);
    if (run?.kind !== "send" || run.session !== meta.session)
      throw new ContractError("corrupt-selected");
    return { commandId: meta.turnId, meta: run };
  }
  /** The newest run a conversation records, with the messages sent into it,
   * oldest first. Nothing else is admitted to a session while a run lives, so
   * every command its index names after the run's own is one of them. */
  private recordedRunMeta(id: string) {
    const commands = this.index(id).commands;
    const latest = commands.at(-1);
    const run = latest === undefined ? undefined : this.runMetaOf(latest);
    if (!run) return undefined;
    const at = commands.lastIndexOf(run.commandId);
    const inputs = (at < 0 ? [] : commands.slice(at + 1)).map((commandId) => {
      const meta = this.acceptedMeta(commandId);
      if (meta?.kind !== "conversation-input" || meta.turnId !== run.commandId)
        throw new ContractError("corrupt-selected");
      return { commandId, meta };
    });
    return { ...run, inputs };
  }
  /** What Pi wrote for a run: a part for each of its messages Pi was given. */
  private written(
    session: ParsedSession | undefined,
    run: {
      commandId: string;
      accepted: Pick<Accepted, "parent" | "offset">;
      inputs: readonly {
        commandId: string;
        accepted: Pick<Accepted, "offset">;
      }[];
    },
  ): Parts {
    if (!session) return [];
    return session.runEntries(
      {
        commandId: run.commandId,
        parent: run.accepted.parent,
        offset: run.accepted.offset,
      },
      run.inputs.map((input) => ({
        commandId: input.commandId,
        offset: input.accepted.offset,
      })),
    );
  }
  /** The newest run a conversation records. It is settled once its own
   * message and every message sent into it has ended with a known closure. */
  latestRun(id: string): { commandId: string; settled: boolean } | null {
    this.o.assertCurrent();
    const run = this.recordedRunMeta(id);
    return run
      ? {
          commandId: run.commandId,
          settled: ![run, ...run.inputs].some((message) => {
            const { status } = this.state(message.commandId);
            return status === "unknown" || isLiveChatStatus(status);
          }),
        }
      : null;
  }
  private hasLiveInput(id: string): boolean {
    for (const input of this.inputs.values())
      if (input.accepted.session === id) return true;
    return false;
  }
  summary(
    id: string,
    live: LiveTurn | undefined,
    archived = this.archived(id),
    found?: ReturnType<PiSessions["find"]> | null,
    secrets?: readonly string[],
  ): ChatSummary | null {
    this.assertSupported(id);
    const listed = found === undefined ? this.sessions.find(id) : found;
    const hidden = archived ? { archived: true as const } : {};
    if (!listed) {
      if (!live) return null;
      return {
        id,
        title:
          sanitizeText(live.title, secrets ?? this.readSecrets()) ||
          "Conversation",
        leaf: null,
        status: live.state.status,
        updatedAt: live.accepted.at,
        origin: "webui",
        live: {
          commandId: live.commandId,
          epoch: live.epoch,
          startedAt: live.accepted.at,
        },
        ...hidden,
      };
    }
    const s = listed.summary;
    const redaction = secrets ?? this.readSecrets();
    let status: ChatStatus =
      live?.state.status ?? s.stop?.status ?? "completed";
    // Pi's stop reason is model evidence, not the owner's native/auth/storage
    // settlement. Match only the displayed branch's user, never another branch.
    if (!live) {
      const indexPath = this.indexPath(id);
      const indexKey = observedFile(indexPath);
      if (indexKey === "absent") {
        this.summaryStatuses.delete(id);
      } else {
        const listedKey = `${listed.source}\0${listed.size}\0${listed.end}\0${s.leaf ?? ""}\0${s.stop?.status ?? ""}`;
        const liveInput = this.hasLiveInput(id);
        const cached = !liveInput ? this.summaryStatuses.get(id) : undefined;
        if (
          cached &&
          cached.listedKey === listedKey &&
          cached.indexKey === indexKey &&
          cached.watched.every(([path, key]) => observedFile(path) === key)
        ) {
          status = cached.status;
        } else {
          const commands = this.index(id).commands;
          const watched = new Map<string, string>();
          if (commands.length) {
            const session = this.sessions.session(id, listed);
            const user =
              session && turnSpans(session.branch(s.leaf)).at(-1)?.[0]?.id;
            let recordedStatus: ChatStatus | undefined;
            if (user) {
              for (const commandId of commands) {
                if (this.active.has(commandId) || this.inputs.has(commandId))
                  continue;
                const statePath = this.path(commandId, "state.json");
                const st = this.state(commandId);
                watched.set(statePath, observedFile(statePath));
                let entryUser = st.user;
                if (entryUser === null && st.status === "unknown" && session) {
                  const acceptedPath = this.path(commandId, "accepted.json");
                  const meta = this.acceptedMeta(commandId);
                  watched.set(acceptedPath, observedFile(acceptedPath));
                  entryUser = meta
                    ? this.userEntry(session, commandId, meta)
                    : null;
                }
                if (entryUser === user) recordedStatus = st.status;
              }
            }
            let attemptStatus: ChatStatus | undefined;
            const latest = commands.at(-1);
            if (latest !== undefined) {
              const latestAcceptedPath = this.path(latest, "accepted.json");
              watched.set(latestAcceptedPath, observedFile(latestAcceptedPath));
              const run = this.runMetaOf(latest);
              if (run) {
                if (run.commandId !== latest) {
                  const runAcceptedPath = this.path(
                    run.commandId,
                    "accepted.json",
                  );
                  watched.set(runAcceptedPath, observedFile(runAcceptedPath));
                }
                if (!this.active.has(run.commandId)) {
                  const runStatePath = this.path(run.commandId, "state.json");
                  const st = this.state(run.commandId);
                  watched.set(runStatePath, observedFile(runStatePath));
                  if (
                    st.user === null &&
                    run.meta.parent === s.leaf &&
                    (st.status !== "unknown" ||
                      !session?.commandEntries(
                        run.commandId,
                        run.meta.parent,
                        run.meta.offset,
                      ).length)
                  )
                    attemptStatus = st.status;
                }
              }
            }
            status = attemptStatus ?? recordedStatus ?? status;
          }
          if (!liveInput) {
            if (this.summaryStatuses.size >= SUMMARY_STATUSES)
              this.summaryStatuses.clear();
            this.summaryStatuses.set(id, {
              listedKey,
              indexKey,
              watched: [...watched],
              status,
            });
          }
        }
      }
    }
    return {
      id,
      title: text(
        [...sanitizeText(summaryTitle(s), redaction)]
          .slice(0, CONVERSATION_NAME_CHARS)
          .join("") || "Conversation",
        512,
        true,
      ),
      leaf: s.leaf,
      status,
      updatedAt: Math.max(listed.mtimeMs, live?.accepted.at ?? 0),
      origin: s.webui ? "webui" : "terminal",
      ...(live
        ? {
            live: {
              commandId: live.commandId,
              epoch: live.epoch,
              startedAt: live.accepted.at,
            },
          }
        : {}),
      ...hidden,
    };
  }
  /** The history, without archived sessions; `archived` lists only those. */
  list(after: ChatCursor | null = null, archived = false): WorkbenchResult {
    this.o.assertCurrent();
    const hidden = this.archivedSessions();
    const listed = this.sessions
      .list()
      .filter(
        (row) =>
          hidden.has(row.summary.id) === archived &&
          !retiredConversation(this.o.coordination, row.summary.id),
      );
    let start = 0;
    if (after) {
      start = listed.findIndex(
        (l) =>
          l.mtimeMs < after.updatedAt ||
          (l.mtimeMs === after.updatedAt && l.summary.id > after.id),
      );
      if (start < 0) start = listed.length;
    }
    const page = listed.slice(start, start + PAGE);
    const secrets = page.length ? this.readSecrets() : [];
    const entries = page.flatMap((l) => {
      const summary = this.summary(
        l.summary.id,
        this.liveFor(l.summary.id),
        archived,
        l,
        secrets,
      );
      return summary ? [summary] : [];
    });
    const last = page.at(-1);
    return {
      kind: "conversations",
      entries,
      next:
        last && start + PAGE < listed.length
          ? { id: last.summary.id, updatedAt: last.mtimeMs }
          : null,
    };
  }
  activeConversations(): WorkbenchResult & { kind: "conversation-active" } {
    this.o.assertCurrent();
    const secrets = this.active.size ? this.readSecrets() : [];
    return {
      kind: "conversation-active",
      entries: [...this.active.values()].flatMap((live) => {
        const summary = this.summary(
          live.accepted.session,
          live,
          undefined,
          undefined,
          secrets,
        );
        return summary ? [summary] : [];
      }),
    };
  }
  /** A branch as read. A live run sent from it follows as one more turn, its
   * newest message's: `parts` holds what the run has written, and each of
   * its earlier messages is by then an ordinary turn of the branch, which
   * ends at the entry the newest one continues. A read that names an earlier
   * end of the live run follows the run there, unless it is `exact`. */
  branch(
    id: string,
    leaf: string | null,
    exact: boolean,
    found?: ReturnType<PiSessions["find"]> | null,
  ): {
    session: ParsedSession | undefined;
    leaf: string | null;
    turns: SessionEntry[][];
    live: LiveTurn | undefined;
    /** Undefined without a live run, or while the session's record of it is
     * unusable: the head stays readable and reading the run's turn says why. */
    parts: Parts | undefined;
  } {
    this.assertSupported(id);
    const session = this.sessions.session(id, found);
    const running = this.liveFor(id);
    let parts: Parts | undefined;
    try {
      parts = running && this.written(session, running);
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
    }
    // Where the live run's branch has ended so far: the entry the run was
    // sent from, then the one each message delivered into it continued.
    const ends = running
      ? [
          running.accepted.parent,
          ...(parts ?? []).slice(1).map((part) => part.entries[0].parentId),
        ]
      : [];
    const end = ends.at(-1) ?? null;
    if (leaf !== null && !session?.byId.has(leaf))
      throw new ContractError("stale");
    const view = exact
      ? leaf
      : leaf === null
        ? running
          ? end
          : (session?.current() ?? null)
        : ends.includes(leaf)
          ? end
          : leaf;
    const turns = session ? turnSpans(session.branch(view)) : [];
    const live = running && end === view ? running : undefined;
    return { session, leaf: view, turns, live, parts: live && parts };
  }
  /** The writer still has its read pin and waits for our reply before calling a tool. */
  pinWriterFile(live: LiveTurn, source: string): boolean {
    if (live.source) return live.source === source && !!live.releaseFile;
    try {
      const session = this.sessions.session(live.accepted.session);
      if (session?.read?.source !== source) return false;
      const release = session.pinLiveFile();
      if (!release) return false;
      live.releaseFile = release;
      live.source = source;
      return true;
    } catch {
      // An unverified file cannot furnish evidence.
      return false;
    }
  }
  private coordinatorParts(live: LiveTurn, source = live.source) {
    if (!source) return undefined;
    try {
      const session = this.sessions.session(live.accepted.session);
      const parts = this.written(session, live);
      const read = session?.read;
      if (
        read &&
        read.source === source &&
        (read.fileSource || live.releaseFile)
      )
        return { parts, session, source: read.source };
    } catch {
      // As at run settlement, an unreadable session proves no delivery. It
      // cannot turn a retained research result into a failure or a new call.
    }
    return undefined;
  }
  /** Delivery and file identity come from one read of the active session. */
  deliveredMessage(
    live: LiveTurn,
    source = live.source,
  ): DeliveredMessage | undefined {
    const observed = this.coordinatorParts(live, source);
    const part = observed?.parts.at(-1);
    if (!observed || !part) return undefined;
    const delivery: DeliveredMessage = {
      commandId: part.commandId,
      user: part.entries[0].id,
      source: observed.source,
    };
    if (part.commandId !== live.commandId) {
      const input = live.inputs.find((i) => i.commandId === part.commandId);
      if (input?.sent && !input.withdrawn && input.imageModel !== undefined)
        delivery.inputImageModel = input.imageModel;
    }
    return delivery;
  }
  /** The user entry Pi wrote for a command whose record names none. */
  private userEntry(
    session: ParsedSession,
    commandId: string,
    meta: AcceptedMeta,
  ): string | null {
    if (meta.kind !== "conversation-input")
      return (
        session.commandEntries(commandId, meta.parent, meta.offset)[0]?.id ??
        null
      );
    const run = this.runMetaOf(commandId);
    return (
      (run &&
        this.written(session, {
          commandId: run.commandId,
          accepted: run.meta,
          inputs: [{ commandId, accepted: meta }],
        }).find((part) => part.commandId === commandId)?.entries[0].id) ??
      null
    );
  }
  /** The messages sent into a live run that Pi has not been seen to write. */
  private pending(
    live: LiveTurn,
    session: ParsedSession | undefined,
    secrets?: readonly string[],
  ): ChatPending[] {
    const redaction = secrets ?? this.readSecrets();
    return live.inputs
      .filter(
        (input) => !input.withdrawn && !session?.delivered(input.commandId),
      )
      .slice(0, WAITING_INPUTS)
      .map((input) => ({
        commandId: input.commandId,
        mode: input.accepted.command.mode,
        text: clipText(
          sanitizeText(input.accepted.command.text, redaction),
          PENDING_TEXT_BYTES,
        ),
      }));
  }
  /** The messages sent into the newest run that it ended without giving to
   * Pi, while the branch read still ends in that run. */
  private undelivered(
    id: string,
    view: ReturnType<ConversationRecords["branch"]>,
    secrets?: readonly string[],
  ): ChatAttempt[] {
    const run = this.recordedRunMeta(id);
    if (!run?.inputs.length || this.active.has(run.commandId)) return [];
    let parts: Parts;
    try {
      parts = view.session
        ? this.written(view.session, {
            commandId: run.commandId,
            accepted: run.meta,
            inputs: run.inputs.map(({ commandId, meta }) => ({
              commandId,
              accepted: meta,
            })),
          })
        : [];
    } catch (error) {
      // An unusable record of the run claims nothing about its messages.
      if (error instanceof ContractError) return [];
      throw error;
    }
    const newest = parts.at(-1)?.entries[0].id;
    if (
      newest === undefined
        ? view.leaf !== run.meta.parent
        : view.turns.at(-1)?.[0]?.id !== newest
    )
      return [];
    const redaction = secrets ?? this.readSecrets();
    return run.inputs
      .flatMap(({ commandId }) => {
        const state = this.state(commandId);
        if (
          state.user !== null ||
          state.notice === WITHDRAWN ||
          parts.some((part) => part.commandId === commandId)
        )
          return [];
        const preview = this.attemptTextFor(commandId, redaction);
        if (!preview) throw new ContractError("corrupt-selected");
        return [
          {
            commandId,
            ...preview,
            status: state.status,
            notice: sanitizeText(state.notice, redaction),
          },
        ];
      })
      .slice(0, WAITING_INPUTS);
  }
  /** The newest run's own message when it left nothing in the session. A
   * message sent into that run is reported as undelivered instead. */
  attempt(
    id: string,
    leaf: string | null,
    secrets?: readonly string[],
  ): ChatAttempt | null {
    const latest = this.index(id).commands.at(-1);
    const run = latest === undefined ? undefined : this.runMetaOf(latest);
    if (!run || this.active.has(run.commandId)) return null;
    const { commandId, meta } = run;
    const state = this.state(commandId);
    if (
      state.user !== null ||
      meta.parent !== leaf ||
      (state.status === "completed" && !state.notice)
    )
      return null;
    if (state.status === "unknown") {
      // An interrupted message may still have reached the session.
      const session = this.sessions.session(id);
      if (session?.commandEntries(commandId, meta.parent, meta.offset).length)
        return null;
    }
    const redaction = secrets ?? this.readSecrets();
    const preview = this.attemptTextFor(commandId, redaction);
    if (!preview) return null;
    return {
      commandId,
      ...preview,
      status: state.status,
      notice: sanitizeText(state.notice, redaction),
    };
  }
  /** The branch's context size; a live turn counts what Pi wrote for it so
   * far, so the figure follows each model response. */
  private context(
    view: ReturnType<ConversationRecords["branch"]>,
    secrets?: readonly string[],
  ): ChatContext | undefined {
    if (!view.session) return undefined;
    // The turn read reports an unusable record of a live run; the head
    // claims no figure for it.
    if (view.live && !view.parts) return undefined;
    const leaf = view.parts?.at(-1)?.entries.at(-1)?.id ?? view.leaf;
    const usage = view.session.usage(leaf);
    if (!usage) return undefined;
    const redaction = secrets ?? this.readSecrets();
    return {
      tokens: usage.tokens,
      provider: clipText(sanitizeText(usage.provider, redaction), 128),
      model: clipText(sanitizeText(usage.model, redaction), 256),
    };
  }
  /** Whether the conversation branch ending at `leaf` contains `entry`. */
  branchContains(id: string, leaf: string | null, entry: string): boolean {
    if (!leaf) return false;
    if (leaf === entry) return true;
    try {
      const view = this.branch(id, leaf, false);
      return !!view.session?.contains(view.leaf, entry);
    } catch {
      return false;
    }
  }
  conversation(
    id: string,
    leaf: string | null,
    known: string | null,
  ): WorkbenchResult {
    this.o.assertCurrent();
    this.assertSupported(id);
    // Resolve the session entry once per read so an unstarted conversation ID
    // does not trigger repeated full directory scans inside the same request.
    const listed = this.sessions.find(id);
    const found = listed ?? null;
    const view = this.branch(id, leaf, false, found);
    const running = view.live ?? this.liveFor(id);
    let cachedSecrets: readonly string[] | undefined;
    const secrets = () => (cachedSecrets ??= this.readSecrets());
    const summary = this.summary(
      id,
      running,
      undefined,
      found,
      found || running ? secrets() : undefined,
    );
    const context = view.session ? this.context(view, secrets()) : undefined;
    const cache = view.session?.cache;
    const pending = running
      ? this.pending(running, view.session, secrets())
      : [];
    const undelivered = running
      ? []
      : this.undelivered(id, view, cachedSecrets);
    return {
      kind: "conversation",
      commands: this.index(id).commands,
      ...(context ? { context } : {}),
      ...(cache &&
      (cache.input + cache.read + cache.write > 0 || cache.cost > 0)
        ? {
            cache: {
              input: cache.input,
              read: cache.read,
              write: cache.write,
              ...(cache.cost > 0
                ? { costUsd: Number(cache.cost.toFixed(6)) }
                : {}),
            },
          }
        : {}),
      ...(pending.length ? { pending } : {}),
      ...(undelivered.length ? { undelivered } : {}),
      summary,
      leaf: view.leaf,
      continues:
        known === null ||
        known === view.leaf ||
        !!view.session?.contains(view.leaf, known),
      turns: summary ? view.turns.length + (view.live ? 1 : 0) : 0,
      branches: view.session?.leaves() ?? 0,
      runs: listed?.summary.runs ?? [],
      attempt: view.live ? null : this.attempt(id, view.leaf, cachedSecrets),
    };
  }
  image(
    request: Extract<WorkbenchRead, { kind: "conversation-image" }>,
  ): WorkbenchResult {
    this.o.assertCurrent();
    this.readSecrets();
    const view = this.branch(request.id, request.leaf, true);
    if (request.live) {
      if (view.live?.commandId !== request.entry)
        throw new ContractError("stale");
      // Pi can buffer a new session until its first assistant message. The
      // admitted turn, not a second durable store, owns that input meanwhile.
      const image = view.live.images?.[request.index];
      if (!image) throw new ContractError("stale");
      return imagePart(image.data, image.mimeType, request.offset);
    }
    if (!view.session) throw new ContractError("stale");
    let imageLeaf = view.leaf;
    if (view.live && !view.session.contains(imageLeaf, request.entry)) {
      // A running turn is shown after the branch end. Only its worker-recorded
      // command prefix, never an arbitrary descendant, extends that read view.
      const chain =
        (view.parts ?? this.written(view.session, view.live)).at(-1)?.entries ??
        [];
      if (!chain.some((entry) => entry.id === request.entry))
        throw new ContractError("stale");
      imageLeaf = chain.at(-1)?.id ?? imageLeaf;
    }
    const result = sessionImage(
      view.session,
      imageLeaf,
      request.entry,
      request.index,
      request.offset,
    );
    this.o.assertCurrent();
    return result;
  }
  tree(id: string, leaf: string | null): WorkbenchResult {
    this.o.assertCurrent();
    const view = this.branch(id, leaf, false);
    return {
      kind: "conversation-tree",
      conversationId: id,
      ...(view.session?.tree(view.leaf, this.readSecrets()) ?? {
        nodes: [],
        truncated: false,
      }),
    };
  }
  overlay(id: string, session: ParsedSession | undefined) {
    const out = new Map<
      string,
      CommandState & {
        execution?: ExecutionContext;
        request?: ChatTurnHeader["request"];
      }
    >();
    for (const commandId of this.index(id).commands) {
      if (this.active.has(commandId) || this.inputs.has(commandId)) continue;
      const state = this.state(commandId);

      let user = state.user;
      if (user === null && state.status === "unknown" && session) {
        const meta = this.acceptedMeta(commandId);
        user = meta ? this.userEntry(session, commandId, meta) : null;
      }
      if (user !== null) {
        let execution: ExecutionContext | undefined;
        try {
          execution = this.accepted(commandId)?.execution;
        } catch (error) {
          // Cross-version model/execution metadata omits only the optional
          // turn badge rather than failing reads of an otherwise intact session.
          if (!(error instanceof ContractError) || error.code !== "invalid")
            throw error;
        }
        const observed = this.recentRequests.get(commandId);
        out.set(user, {
          ...state,
          execution,
          ...(observed?.user === user ? { request: observed.request } : {}),
        });
      }
    }
    return out;
  }
  built(
    id: string,
    leaf: string | null,
    ordinal: number,
  ): {
    turn: BuiltTurn & { execution?: ExecutionContext };
    stable: number;
    capture?: ChatTurnHeader["capture"];
  } {
    const view = this.branch(id, leaf, true);
    const secrets = this.readSecrets();
    if (ordinal < view.turns.length && view.session) {
      const turn = this.sessions.turn(
        view.session,
        view.turns[ordinal],
        secrets,
      );
      const recorded = this.overlay(id, view.session).get(turn.id);
      // An earlier message of the live run: its reply has ended as Pi wrote
      // it, and its record waits for the run to settle.
      const running = view.parts
        ?.slice(0, -1)
        .some((part) => part.entries[0].id === turn.id);
      const observed = recorded
        ? {
            ...turn,
            ...(recorded.execution ? { execution: recorded.execution } : {}),
            ...(recorded.request ? { request: recorded.request } : {}),
            status: recorded.status,
            notice: turn.notice || sanitizeText(recorded.notice, secrets),
            // The recorded thinking flag says the live capture kept none; the
            // session holds it, so only what Pi stored unreadable is omitted.
            omitted: {
              thinking: turn.omitted.thinking,
              media: turn.omitted.media || recorded.omitted.media,
              other: turn.omitted.other || recorded.omitted.other,
            },
          }
        : running && view.live
          ? { ...turn, execution: view.live.execution }
          : turn;
      return {
        turn: running ? observed : settledSteps(observed),
        stable: turn.steps.length,
      };
    }
    const live = view.live;
    if (!live || ordinal !== view.turns.length)
      throw new ContractError("stale");
    // An unusable record of the run is reported here, by its turn.
    const parts = view.parts ?? this.written(view.session, live);
    const chain = parts.at(-1)?.entries ?? [];
    // Preserve all explicit identities, including messages with no visible items.
    const session = view.session;
    const earlierTurns = session
      ? parts
          .slice(0, -1)
          .map((part) => this.sessions.turn(session, part.entries, secrets))
      : [];
    const earlier = earlierTurns.flatMap((turn) => turn.items);
    const written = turnItems(chain, secrets);
    const items = chain.length
      ? written.items
      : [
          {
            id: "user",
            renderId: `command:${live.commandId}:user`,
            role: "user" as const,
            text: live.accepted.command.text,
            ...(live.images?.length
              ? {
                  images: live.images.map((image, index) => ({
                    live: true as const,
                    entry: live.commandId,
                    index,
                    mimeType: image.mimeType,
                  })),
                }
              : {}),
            name: "",
            args: "",
            error: false,
          },
        ];
    const extended = live.capture?.extend(items, earlier, [
      ...earlierTurns.flatMap((turn) => turn.captureMessages ?? []),
      ...(written.captureMessages ?? []),
    ]) ?? {
      items,
      stable: items.length,
    };
    const omitted = live.capture?.omitted;
    const activity = live.capture?.activity;
    const turn = listTurn({
      id: chain[0]?.id ?? live.commandId,
      entry: null,
      // Pi may record a model change between the admitted head and the message.
      parent: chain.length ? chain[0].parentId : live.accepted.parent,
      // A message sent into the run began when Pi wrote it.
      at: parts.length > 1 ? written.at : live.accepted.at,
      ...(written.firstTokenMs !== undefined
        ? { firstTokenMs: written.firstTokenMs }
        : {}),
      status: live.state.status,
      notice: sanitizeText(live.capture?.notice ?? "", secrets),
      ...(live.capture?.request ? { request: live.capture.request } : {}),
      ...(live.capture?.retry
        ? {
            retry: {
              ...live.capture.retry,
              ...(live.capture.retry.reason !== undefined
                ? {
                    reason: clipText(
                      sanitizeText(live.capture.retry.reason, secrets),
                      256,
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(activity
        ? {
            activity: {
              ...activity,
              // The reader may know secrets that capture did not yet know.
              ...(activity.name === undefined
                ? {}
                : {
                    name: clipText(sanitizeText(activity.name, secrets), 128),
                  }),
            },
          }
        : {}),
      omitted: {
        thinking: written.omitted.thinking,
        media: written.omitted.media || !!omitted?.media,
        other: written.omitted.other || !!omitted?.other,
      },
      items: extended.items.map((item) => ({
        ...item,
        text: sanitizeText(item.text, secrets),
        name: clipText(sanitizeText(item.name, secrets), 128),
        args: sanitizeText(item.args, secrets),
      })),
    });
    return {
      turn: { ...settledSteps(turn), execution: live.execution },
      capture: {
        commandId: live.commandId,
        sequence: live.capture?.sequence ?? 0,
      },
      stable: isLiveChatStatus(live.state.status)
        ? extended.stable
        : turn.steps.length,
    };
  }
  turnSteps(
    id: string,
    leaf: string | null,
    ordinal: number,
    before: number | null,
  ): WorkbenchResult {
    this.o.assertCurrent();
    const { turn, stable, capture } = this.built(id, leaf, ordinal);
    const end = before ?? turn.steps.length;
    if (end > turn.steps.length) throw new ContractError("stale");
    const start = Math.max(0, end - STEP_READ);
    return {
      kind: "conversation-turn",
      conversationId: id,
      leaf,
      ordinal,
      turn: {
        ...(capture ? { capture } : {}),
        ...(turn.execution ? { execution: turn.execution } : {}),
        ...(turn.retry ? { retry: { ...turn.retry } } : {}),
        ...(turn.request ? { request: turn.request } : {}),
        ...(turn.activity ? { activity: turn.activity } : {}),
        id: turn.id,
        status: turn.status,
        notice: turn.notice,
        omitted: { ...turn.omitted },
        steps: turn.steps.length,
        stable,
        entry: turn.entry,
        parent: turn.parent,
        at: turn.at,
        ...(turn.firstTokenMs !== undefined
          ? { firstTokenMs: turn.firstTokenMs }
          : {}),
      },
      start,
      steps: turn.steps.slice(start, end),
    };
  }
  /** Refresh persisted turn prefix ONLY on structural boundaries (ready,
   * message-start/end, tool-end, writer pin), never on every 40ms chunk. */
  prepareLiveBase(live: LiveTurn): LiveStreamBase | null {
    const view = this.branch(live.accepted.session, null, false);
    if (!view.live || view.live.commandId !== live.commandId) return null;
    const secrets = this.readSecrets();
    const parts = view.parts ?? this.written(view.session, live);
    const chain = parts.at(-1)?.entries ?? [];
    const session = view.session;
    const earlierTurns = session
      ? parts
          .slice(0, -1)
          .map((part) => this.sessions.turn(session, part.entries, secrets))
      : [];
    const earlier = earlierTurns.flatMap((turn) => turn.items);
    const written = turnItems(chain, secrets);
    const items: ChatItem[] = chain.length
      ? written.items
      : [
          {
            id: "user",
            renderId: `command:${live.commandId}:user`,
            role: "user" as const,
            text: live.accepted.command.text,
            ...(live.images?.length
              ? {
                  images: live.images.map((image, index) => ({
                    live: true as const,
                    entry: live.commandId,
                    index,
                    mimeType: image.mimeType,
                  })),
                }
              : {}),
            name: "",
            args: "",
            error: false,
          },
        ];
    return {
      leaf: view.leaf,
      ordinal: view.turns.length,
      id: chain[0]?.id ?? live.commandId,
      parent: chain.length ? chain[0].parentId : live.accepted.parent,
      at: parts.length > 1 ? written.at : live.accepted.at,
      items,
      earlier,
      captureMessages: [
        ...earlierTurns.flatMap((turn) => turn.captureMessages ?? []),
        ...(written.captureMessages ?? []),
      ],
      omitted: { ...written.omitted },
    };
  }
  /** Zero-disk-scan projection of the active tail step(s) for 25Hz WS push.
   * Secondary-redacts with latest fingerprint-cached readSecrets() + live
   * worker credentials, and reuses projectChatStep (exact STEP_TEXT_BYTES
   * ceiling, version hash, and part count as HTTP conversation-turn). */
  projectLiveTail(
    live: LiveTurn,
    base: LiveStreamBase,
    extraSecrets: readonly string[] = [],
  ): ConversationLiveFrame | null {
    if (!live.capture || live.ended) return null;
    const extended = live.capture.extend(
      base.items,
      base.earlier,
      base.captureMessages,
    );
    const total = extended.items.length;
    if (total === 0) return null;
    const rawStart = Math.max(0, Math.min(extended.stable, total - 1));
    const start = Math.max(rawStart, total - STEP_READ);
    const baseSecrets = this.readSecrets();
    const secrets = extraSecrets.length
      ? [...baseSecrets, ...extraSecrets]
      : baseSecrets;
    const tailSteps = extended.items.slice(start).map(
      (item) =>
        projectChatStep({
          ...item,
          text: sanitizeText(item.text, secrets),
          name: clipText(sanitizeText(item.name, secrets), 128),
          args: sanitizeText(item.args, secrets),
        }).step,
    );
    const omitted = live.capture.omitted;
    const activity = live.capture.activity;
    return {
      kind: "conversation-live",
      epoch: live.epoch,
      conversationId: live.accepted.session,
      commandId: live.commandId,
      leaf: base.leaf,
      ordinal: base.ordinal,
      start,
      header: {
        capture: { commandId: live.commandId, sequence: live.capture.sequence },
        execution: live.execution,
        ...(live.capture.request ? { request: live.capture.request } : {}),
        ...(live.capture.retry
          ? {
              retry: {
                ...live.capture.retry,
                ...(live.capture.retry.reason !== undefined
                  ? {
                      reason: clipText(
                        sanitizeText(live.capture.retry.reason, secrets),
                        256,
                      ),
                    }
                  : {}),
              },
            }
          : {}),
        ...(activity
          ? {
              activity: {
                ...activity,
                ...(activity.name === undefined
                  ? {}
                  : {
                      name: clipText(sanitizeText(activity.name, secrets), 128),
                    }),
              },
            }
          : {}),
        id: base.id,
        status: live.state.status,
        notice: sanitizeText(live.capture.notice ?? "", secrets),
        omitted: {
          thinking: base.omitted.thinking,
          media: base.omitted.media || !!omitted?.media,
          other: base.omitted.other || !!omitted?.other,
        },
        steps: total,
        stable: isLiveChatStatus(live.state.status) ? extended.stable : total,
        entry: null,
        parent: base.parent,
        at: base.at,
      },
      steps: tailSteps,
    };
  }
  step(
    id: string,
    leaf: string | null,
    turnId: string,
    step: number,
    part: number,
  ): WorkbenchResult {
    this.o.assertCurrent();
    const view = this.branch(id, leaf, true);
    const ordinal = view.turns.findIndex((turn) => turn[0]?.id === turnId);
    const { turn } = this.built(
      id,
      leaf,
      ordinal >= 0 ? ordinal : view.turns.length,
    );
    if (turn.id !== turnId) throw new ContractError("stale");
    const item = turn.parts[step]?.[part];
    if (!item || part >= turn.steps[step].parts)
      throw new ContractError("stale");
    return {
      kind: "conversation-step",
      conversationId: id,
      leaf,
      turnId,
      step,
      part,
      item,
    };
  }
  closeReads(): void {
    this.sessions.close();
    this.lastBody = undefined;
    this.states.clear();
    this.summaryStatuses.clear();
  }
}
