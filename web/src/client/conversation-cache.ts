/** Bounded in-memory readonly display cache for recently viewed conversations.
 * Stores only pure serializable data — never ViewerTicket, observation grants,
 * actionsReady, or ConversationReader closures (detail/image). Cleared
 * synchronously on ObservationAccess refusal (401/403) or project unmount. */
import type {
  ChatCache,
  ChatContext,
  ChatStep,
  ChatSummary,
  ChatTurnHeader,
} from "../../../src/service/contracts/workbench.ts";
import type { HeightEntry } from "../transcript/lazy-window";

export interface CachedTurnData {
  ordinal: number;
  renderId?: string;
  header: ChatTurnHeader;
  steps: readonly ChatStep[];
}

export interface CachedConversationEntry {
  summary: ChatSummary | null;
  leaf: string | null;
  pinned: boolean;
  branches: number;
  runs: string[];
  count: number;
  first: number | null;
  turns: CachedTurnData[];
  context?: ChatContext;
  cache?: ChatCache;
  scrollTop: number;
  stick: boolean;
  measuredHeights: ReadonlyMap<string, HeightEntry>;
  approxBytes: number;
}

export const CONVERSATION_CACHE_MAX_ENTRIES = 8;
export const CONVERSATION_CACHE_MAX_BYTES = 4 * 1024 * 1024;

export function toCachedTurns(
  turns: readonly {
    ordinal: number;
    renderId?: string;
    header: ChatTurnHeader;
    steps: readonly ChatStep[];
  }[],
): CachedTurnData[] {
  return turns.map(({ ordinal, renderId, header, steps }) => ({
    ordinal,
    ...(renderId !== undefined ? { renderId } : {}),
    header,
    steps,
  }));
}

function estimateBytes(entry: Omit<CachedConversationEntry, "approxBytes">) {
  let bytes = 512;
  if (entry.summary) bytes += entry.summary.title.length * 2 + 128;
  for (const turn of entry.turns) {
    bytes += 128 + turn.header.notice.length * 2;
    for (const step of turn.steps) {
      bytes +=
        64 +
        step.text.length * 2 +
        step.target.length * 2 +
        step.name.length * 2;
    }
  }
  bytes += entry.measuredHeights.size * 48;
  return bytes;
}

const cacheKey = (id: string, leaf: string | null) => `${id}:${leaf ?? ""}`;

export class ConversationViewCache {
  private readonly entries = new Map<string, CachedConversationEntry>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = CONVERSATION_CACHE_MAX_ENTRIES,
    private readonly maxBytes = CONVERSATION_CACHE_MAX_BYTES,
  ) {}

  get(id: string, leaf: string | null): CachedConversationEntry | undefined {
    const key = cacheKey(id, leaf);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  put(
    id: string,
    leaf: string | null,
    input: Omit<CachedConversationEntry, "approxBytes">,
  ): void {
    const key = cacheKey(id, leaf);
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.approxBytes;
      this.entries.delete(key);
    }
    const approxBytes = estimateBytes(input);
    if (approxBytes > this.maxBytes) return;
    const entry: CachedConversationEntry = { ...input, approxBytes };
    this.entries.set(key, entry);
    this.totalBytes += approxBytes;
    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.approxBytes;
    }
  }

  updateScroll(
    id: string,
    leaf: string | null,
    scrollTop: number,
    stick: boolean,
    measuredHeights: ReadonlyMap<string, HeightEntry>,
  ): void {
    const key = cacheKey(id, leaf);
    const prev = this.entries.get(key);
    if (!prev) return;
    this.put(id, leaf, {
      ...prev,
      scrollTop,
      stick,
      measuredHeights: new Map(measuredHeights),
    });
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }
}
