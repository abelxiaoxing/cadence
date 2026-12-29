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
export const WORKBENCH_CACHE_MAX_ENTRIES = 16;
export const WORKBENCH_CACHE_MAX_BYTES = 8 * 1024 * 1024;

export interface ProjectDisplaySnapshot {
  /** True once this project's `workspaceId` (possibly `null`) was observed in the current entry epoch. */
  observedWorkspace: boolean;
  workspaceId: string | null;
  chatsHead?: ChatSummary[];
}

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

// Metadata is bounded, acyclic wire data. Count string payloads without
// serializing a second copy of every loaded turn on each observation.
function metadataBytes(value: unknown): number {
  if (typeof value === "string") return value.length * 2;
  if (!value || typeof value !== "object") return 0;
  let bytes = 32;
  for (const key in value) {
    if (Object.hasOwn(value, key))
      bytes += 8 + metadataBytes(Reflect.get(value, key));
  }
  return bytes;
}

function estimateBytes(
  key: string,
  entry: Omit<CachedConversationEntry, "approxBytes">,
) {
  let bytes =
    512 +
    key.length * 2 +
    metadataBytes(entry.summary) +
    metadataBytes(entry.leaf) +
    metadataBytes(entry.context) +
    metadataBytes(entry.runs);
  for (const turn of entry.turns) {
    bytes += 64 + metadataBytes(turn.renderId) + metadataBytes(turn.header);
    for (const step of turn.steps) {
      bytes +=
        96 +
        (step.id.length +
          step.text.length +
          step.target.length +
          step.name.length +
          (step.renderId?.length ?? 0) +
          (step.version?.length ?? 0)) *
          2 +
        metadataBytes(step.images);
    }
  }
  for (const id of entry.measuredHeights.keys()) bytes += 48 + id.length * 2;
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

  has(id: string, leaf: string | null): boolean {
    return this.entries.has(cacheKey(id, leaf));
  }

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
    const approxBytes = estimateBytes(key, input);
    if (approxBytes > this.maxBytes) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.approxBytes;
      this.entries.delete(key);
    }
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

  clear(projectId?: string): void {
    if (projectId === undefined) {
      this.entries.clear();
      this.totalBytes = 0;
      return;
    }
    const prefix = `${projectId}\0`;
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      this.totalBytes -= entry.approxBytes;
      this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Multi-project readonly display LRU cache owned by Workbench.
 * Shares one bounded entry/byte pool across projects while exposing isolated
 * per-project `ConversationViewCache`-compatible views, plus lightweight
 * per-project sidebar head and workspaceId hints. Cleared synchronously on
 * entry epoch change or any 401/403 access refusal. */
export class WorkbenchViewCache {
  private readonly store: ConversationViewCache;
  private readonly projects = new Map<string, ProjectDisplaySnapshot>();
  private readonly views = new Map<string, ConversationViewCache>();

  constructor(
    maxEntries = WORKBENCH_CACHE_MAX_ENTRIES,
    maxBytes = WORKBENCH_CACHE_MAX_BYTES,
  ) {
    this.store = new ConversationViewCache(maxEntries, maxBytes);
  }

  scoped(projectId: string): ConversationViewCache {
    const existing = this.views.get(projectId);
    if (existing) return existing;
    const prefix = `${projectId}\0`;
    const store = this.store;
    const view: ConversationViewCache = {
      has: (id, leaf) => store.has(`${prefix}${id}`, leaf),
      get: (id, leaf) => store.get(`${prefix}${id}`, leaf),
      put: (id, leaf, input) => store.put(`${prefix}${id}`, leaf, input),
      updateScroll: (id, leaf, scrollTop, stick, measuredHeights) =>
        store.updateScroll(
          `${prefix}${id}`,
          leaf,
          scrollTop,
          stick,
          measuredHeights,
        ),
      clear: () => this.clear(),
      get size() {
        return store.size;
      },
    } as ConversationViewCache;
    this.views.set(projectId, view);
    return view;
  }

  getProject(projectId: string): ProjectDisplaySnapshot | undefined {
    return this.projects.get(projectId);
  }

  setProjectWorkspace(projectId: string, workspaceId: string | null): void {
    const prev = this.projects.get(projectId);
    if (prev?.observedWorkspace) {
      if (prev.workspaceId === workspaceId) return;
      this.store.clear(projectId);
    }
    this.projects.set(projectId, {
      chatsHead: prev?.observedWorkspace ? undefined : prev?.chatsHead,
      observedWorkspace: true,
      workspaceId,
    });
  }

  setProjectChats(projectId: string, chatsHead: ChatSummary[]): void {
    const prev = this.projects.get(projectId);
    this.projects.set(projectId, {
      observedWorkspace: prev?.observedWorkspace ?? false,
      workspaceId: prev?.workspaceId ?? null,
      chatsHead,
    });
  }

  clear(): void {
    this.store.clear();
    this.projects.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
