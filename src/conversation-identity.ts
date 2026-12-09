/** Domain-separated stable identities for native sessions and context versions.
 * These identify public context, never credentials, grants or native capabilities. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import type {
  ExtensionContext,
  MessageStartEvent,
} from "@earendil-works/pi-coding-agent";

/** The caller supplies the canonical location and the opened session file's
 * identity. Appends preserve it; neither an import nor a path takeover does. */
export function sessionFileSource(
  path: string,
  stat: { dev: bigint; ino: bigint; birthtimeNs: bigint },
): string | undefined {
  // An unlinked inode can be reused. Without a creation time we have a
  // location suitable for a reader cache, not a durable evidence binding.
  if (!(stat.birthtimeNs > 0n)) return undefined;
  return conversationIdentity(
    JSON.stringify([
      "pi-session-file/2",
      path,
      String(stat.dev),
      String(stat.ino),
      String(stat.birthtimeNs),
    ]),
  );
}

/** Suitable for evidence only while an open descriptor prevents inode reuse. */
export function liveFileKey(path: string, stat: { dev: bigint; ino: bigint }) {
  return conversationIdentity(
    JSON.stringify([
      "pi-session-live/1",
      path,
      String(stat.dev),
      String(stat.ino),
    ]),
  );
}

export interface SessionFileProof {
  key: string;
  release?: () => void;
}

/** Identify the writer's descriptor, not a subsequent occupant of its path.
 * If the inode has no generation, acquire our own overlapping read pin before
 * returning Pi's descriptor untouched. The caller owns only that read pin. */
export function writerFileProof(
  file: string,
  fd: number,
  identify = sessionFileSource,
): SessionFileProof | undefined {
  const path = join(fs.realpathSync(dirname(file)), basename(file));
  const stat = fs.fstatSync(fd, { bigint: true });
  if (
    !stat.isFile() ||
    stat.ino === 0n ||
    (process.getuid && stat.uid !== BigInt(process.getuid()))
  )
    return;
  const source = identify(path, stat);
  if (source) return { key: source };
  const pin = fs.openSync(
    path,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  let held = false;
  try {
    const other = fs.fstatSync(pin, { bigint: true });
    if (stat.dev !== other.dev || stat.ino !== other.ino) return;
    held = true;
    return { key: liveFileKey(path, stat), release: () => fs.closeSync(pin) };
  } finally {
    if (!held) fs.closeSync(pin);
  }
}

// Only while a known manager is about to persist a particular message. A
// single dispatcher lets independent managers disarm in either order.
const creates = new Set<(path: fs.PathLike, fd?: number) => void>();
let restoreOpen: (() => void) | undefined;
function watchCreates(watch: (path: fs.PathLike, fd?: number) => void) {
  if (!restoreOpen) {
    // A hardened runtime may expose no writable observation point. Leave
    // persistence untouched; we cannot attest that manager's first file.
    if (!Object.getOwnPropertyDescriptor(fs, "openSync")?.writable)
      return () => {};
    const original = fs.openSync;
    const observed: typeof original = function (this: unknown, ...args) {
      let fd: number | undefined;
      try {
        const opened = Reflect.apply(original, this, args);
        fd = opened;
        return opened;
      } finally {
        if (args[1] === "wx")
          for (const observe of creates) {
            try {
              observe(args[0], fd);
            } catch {
              /* Never affect Pi's open or its exception. */
            }
          }
      }
    };
    fs.openSync = observed;
    syncBuiltinESMExports();
    restoreOpen = () => {
      if (fs.openSync === observed) {
        fs.openSync = original;
        syncBuiltinESMExports();
      }
      restoreOpen = undefined;
    };
  }
  creates.add(watch);
  return () => {
    creates.delete(watch);
    if (!creates.size) restoreOpen?.();
  };
}

// Pi persists the original user object, including any message_end edits in
// place. A streamed assistant has no such start object: its message_start is
// a preview. Identify its append by the manager's new assistant entry instead.
function matchesMessage(
  message: { role: string },
  expected: object | "assistant",
) {
  return expected === "assistant"
    ? message.role === expected
    : message === expected;
}

/** Pi installs the new leaf, exclusively creates/writes/closes the file,
 * and rolls the leaf back on error, all in the same synchronous append.
 * Only the surviving entry receives the proof. Never opens a file for Pi. */
export function witnessFirstAppend(
  manager: ExtensionContext["sessionManager"],
  message: object | "assistant",
  accept: (proof: SessionFileProof, entry: string) => void,
) {
  const target = manager.getSessionFile();
  if (
    !target ||
    manager
      .getEntries()
      .some(
        (e) =>
          e.type === "message" &&
          (e.message.role === "user" || e.message.role === "assistant"),
      )
  )
    return;
  let active = true;
  const stop = watchCreates((path, fd) => {
    if (path !== target || manager.getSessionFile() !== target) return;
    const entry = manager.getLeafEntry();
    if (
      entry?.type !== "message" ||
      (entry.message.role !== "user" && entry.message.role !== "assistant")
    )
      return;
    // This manager attempted its first flush. Never keep observing wx on a
    // subsequent leaf, even if this wasn't the expected message or it failed.
    stop();
    if (fd === undefined || !matchesMessage(entry.message, message)) return;
    const proof = writerFileProof(target, fd);
    if (!proof) return;
    queueMicrotask(() => {
      try {
        if (active && manager.getEntry(entry.id) === entry) {
          accept(proof, entry.id);
          return;
        }
      } catch {
        /* A departed context supplies no proof. */
      }
      proof.release?.();
    });
  });
  return () => {
    active = false;
    stop();
  };
}

/** Pi appends a JSONL message entry after the message_end handlers return.
 * Corroborate the manager's new entry on the opened file, not just in its
 * in-memory tree. Start at the pre-append EOF; skip intervening annotations
 * without loading history or decoding message (possibly image) bodies. */
export function writtenMessage(
  manager: ExtensionContext["sessionManager"],
  message:
    | Extract<MessageStartEvent["message"], { role: "user" | "custom" }>
    | "assistant",
  offset: number,
) {
  const parent = manager.getLeafId();
  return (fd: number) => {
    let entry = manager.getLeafEntry();
    while (entry && entry.id !== parent) {
      if (entry.type === "message" && matchesMessage(entry.message, message))
        break;
      if (
        entry.type === "custom_message" &&
        message !== "assistant" &&
        message.role === "custom" &&
        entry.customType === message.customType &&
        entry.content === message.content
      )
        break;
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
    }
    if (!entry || entry.id === parent) return false;
    // SessionManager serializes these adjacent keys at a line boundary: at
    // the start of a message, or the end of a custom_message (after content).
    const keys = `"id":${JSON.stringify(entry.id)},"parentId":${JSON.stringify(entry.parentId)},"timestamp":${JSON.stringify(entry.timestamp)}`;
    const marker = Buffer.from(
      entry.type === "custom_message"
        ? `,${keys}}\n`
        : `\n{"type":"message",${keys},`,
    );
    const end = fs.fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(8192);
    for (let pos = Math.max(0, offset - 1); pos + marker.length <= end; ) {
      const n = fs.readSync(
        fd,
        buffer,
        0,
        Math.min(buffer.length, end - pos),
        pos,
      );
      if (buffer.subarray(0, n).includes(marker)) return true;
      if (n < marker.length) break;
      pos += n - marker.length + 1;
    }
    return false;
  };
}

export function conversationIdentity(identity: string): string {
  const h = createHash("sha256").update(identity).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
