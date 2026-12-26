import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import {
  type ChatSummary,
  CONVERSATION_NAME_CHARS,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../types";

/** Only project a first message. The summary has no explicit name flag, so
 * never guess from wording: a single-line title might be a deliberate rename. */
export function conversationTitle(title: string, firstMessage?: string) {
  if (!/[\r\n]/.test(title)) {
    const first = firstMessage?.trimStart();
    if (
      !first?.startsWith(title) ||
      (first.trimEnd() !== title &&
        [...title].length !== CONVERSATION_NAME_CHARS)
    )
      return title;
  }
  const subject = title
    .trimStart()
    .replace(/^(?:\/cadence\s+|#{1,6}\s+)/i, "")
    .replace(/^(?:(?:please|(?:could|can|would) you|help me)\s+)+/i, "")
    .replace(
      /^(?:你好[，,！!\s]*)?(?:请你?|麻烦你?|能否|可以)?(?:帮我|给我|为我)\s*/,
      "",
    )
    .split(
      /(?:[。！？；\n]|[.!?;]\s|，(?:然后|并且|要求|注意|需要)|, (?:then|and then|but)\b)/i,
      1,
    )[0]
    .replace(/[。！？.!?，,：:]+$/, "")
    .trim();
  if (!subject) return title;
  const limit = /\p{Script=Han}/u.test(subject) ? 24 : 48;
  if (subject.length <= limit) return subject;
  const chars = [...subject];
  if (chars.length <= limit) return subject;
  const head = chars.slice(0, limit).join("");
  const boundary = head.search(/[\s,，、:：][^\s,，、:：]*$/);
  return `${boundary > limit / 2 ? head.slice(0, boundary) : head}…`;
}

interface Hint {
  source: string;
  title: string;
  waitingAt?: string | null;
}

// Only already-opened conversations can supply first-turn or design evidence.
// Never fetch a transcript for a sidebar row or persist message text to disk.
class ConversationHints {
  readonly rows = new Map<string, Hint>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  snapshot = () => this.version;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  publish(id: string, hint: Hint) {
    const old = this.rows.get(id);
    if (
      old?.source === hint.source &&
      old.title === hint.title &&
      old.waitingAt === hint.waitingAt
    )
      return;
    if (hint.source === hint.title && hint.waitingAt === undefined) {
      if (!this.rows.delete(id)) return;
    } else {
      this.rows.delete(id);
      const oldest = this.rows.size >= 128 && this.rows.keys().next().value;
      if (oldest) this.rows.delete(oldest);
      this.rows.set(id, hint);
    }
    this.version++;
    for (const listener of this.listeners) listener();
  }
}
const byClient = new WeakMap<ServiceClient, ConversationHints>();
function hintsFor(client: ServiceClient) {
  let hints = byClient.get(client);
  if (!hints) {
    hints = new ConversationHints();
    byClient.set(client, hints);
  }
  return hints;
}

export function useConversationHints(client: ServiceClient) {
  const hints = hintsFor(client);
  useSyncExternalStore(hints.subscribe, hints.snapshot, hints.snapshot);
  return hints.rows;
}

export function useConversationTitle(
  client: ServiceClient,
  summary: ChatSummary | undefined,
  firstMessage: string | undefined,
  waiting: boolean,
) {
  const hints = hintsFor(client);
  const source = summary?.title;
  const id = summary?.id;
  const old = id ? hints.rows.get(id) : undefined;
  const title = useMemo(
    () =>
      source &&
      (!firstMessage && old?.source === source
        ? old.title
        : conversationTitle(source, firstMessage)),
    [source, firstMessage, old],
  );
  const waitingAt = waiting ? summary?.leaf : undefined;
  useLayoutEffect(() => {
    if (id && source && title) hints.publish(id, { source, title, waitingAt });
  }, [hints, id, source, title, waitingAt]);
  return title;
}
