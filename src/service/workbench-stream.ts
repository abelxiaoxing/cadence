/** Owner-side readonly event hub for workbench WebSocket viewers:
 * - Adaptive 40ms/80ms coalescing of bounded, already-redacted tail-step frames
 * - Immediate flush on step/turn structural boundaries and settlement
 * - On-demand non-persistent fs.watch on Pi's sessionDir (active only while
 *   at least one WS watcher is connected) so terminal writes reach the WebUI
 *   with ~150ms latency without background polling. */
import { type FSWatcher, watch } from "node:fs";
import type {
  ConversationLiveFrame,
  WorkbenchDirtyFrame,
  WorkbenchTopic,
} from "../service-wire.ts";

export type WorkbenchStreamEvent = ConversationLiveFrame | WorkbenchDirtyFrame;

export interface WorkbenchWatchTarget {
  conversationId: string | null;
  leaf: string | null;
}

export interface WorkbenchStreamPort {
  subscribe(
    target: WorkbenchWatchTarget,
    onEvent: (event: WorkbenchStreamEvent) => void,
  ): {
    update(next: WorkbenchWatchTarget): void;
    unsubscribe(): void;
  };
  sessionWatchActive(): boolean;
}

interface WatcherEntry {
  target: WorkbenchWatchTarget;
  onEvent(event: WorkbenchStreamEvent): void;
}

const LIVE_COALESCE_MS = 40;
const LIVE_LARGE_COALESCE_MS = 80;
const LIVE_LARGE_BYTES = 8 * 1024;
const FS_WATCH_DEBOUNCE_MS = 150;
const DIRTY_COALESCE_MS = 150;

export interface DirtyScope {
  runId?: string;
  stepId?: string;
}

export class WorkbenchStreamHub implements WorkbenchStreamPort {
  private readonly watchers = new Set<WatcherEntry>();
  private readonly liveTimers = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      build: () => ConversationLiveFrame | null;
    }
  >();
  private readonly lastLiveSent = new Map<string, number>();
  private readonly dirtyTimers = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      topics: Set<WorkbenchTopic>;
      conversationId?: string;
      runId?: string;
      stepId?: string;
    }
  >();
  private fsWatcher: FSWatcher | undefined;
  private fsTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly epoch: () => string,
    private readonly sessionDir: () => string,
  ) {}

  sessionWatchActive(): boolean {
    return this.fsWatcher !== undefined;
  }

  /** Lazily attach fs.watch when watchers exist and sessionDir is present on disk. */
  ensureSessionWatch(): void {
    if (this.closed || this.watchers.size === 0 || this.fsWatcher) return;
    const dir = this.sessionDir();
    if (!dir) return;
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        if (this.closed || this.watchers.size === 0) return;
        if (this.fsTimer !== undefined) return;
        this.fsTimer = setTimeout(() => {
          this.fsTimer = undefined;
          if (!this.closed && this.watchers.size > 0)
            this.emitDirty(["conversations", "conversation"]);
        }, FS_WATCH_DEBOUNCE_MS);
        this.fsTimer.unref?.();
      });
      watcher.on("error", () => {
        if (this.fsWatcher === watcher) this.fsWatcher = undefined;
        try {
          watcher.close();
        } catch {
          /* Already closed. */
        }
      });
      this.fsWatcher = watcher;
    } catch {
      // Directory may not exist yet on a fresh checkout, or inotify limit hit;
      // clients see watch=false on pong and keep a gentle conversations poll.
    }
  }

  private stopSessionWatch(): void {
    if (this.fsTimer !== undefined) {
      clearTimeout(this.fsTimer);
      this.fsTimer = undefined;
    }
    if (this.fsWatcher) {
      const w = this.fsWatcher;
      this.fsWatcher = undefined;
      try {
        w.close();
      } catch {
        /* Ignore close errors. */
      }
    }
  }

  subscribe(
    target: WorkbenchWatchTarget,
    onEvent: (event: WorkbenchStreamEvent) => void,
  ) {
    const entry: WatcherEntry = { target, onEvent };
    if (!this.closed) {
      this.watchers.add(entry);
      this.ensureSessionWatch();
    }
    return {
      update: (next: WorkbenchWatchTarget) => {
        entry.target = next;
        this.ensureSessionWatch();
      },
      unsubscribe: () => {
        this.watchers.delete(entry);
        if (this.watchers.size === 0) this.stopSessionWatch();
      },
    };
  }

  hasWatchersFor(conversationId: string): boolean {
    for (const watcher of this.watchers)
      if (watcher.target.conversationId === conversationId) return true;
    return false;
  }

  /** Leading+trailing live tail-step push: publishes immediately (0ms) when
   * `immediate` is true or at least `40ms` (`80ms` when active text >8KiB) has
   * elapsed since the last push for this conversation, and coalesces rapid
   * bursts onto a bounded trailing timer. */
  scheduleLive(
    conversationId: string,
    build: () => ConversationLiveFrame | null,
    options?: { immediate?: boolean; large?: boolean },
  ): void {
    if (this.closed || !this.hasWatchersFor(conversationId)) return;
    const delay = options?.large ? LIVE_LARGE_COALESCE_MS : LIVE_COALESCE_MS;
    const existing = this.liveTimers.get(conversationId);
    const now = performance.now();
    const last = this.lastLiveSent.get(conversationId);
    const leading = !existing && (last === undefined || now - last >= delay);
    if (options?.immediate || leading) {
      if (existing) {
        clearTimeout(existing.timer);
        this.liveTimers.delete(conversationId);
      }
      this.lastLiveSent.set(conversationId, now);
      this.publishLive(build);
      return;
    }
    if (existing) {
      existing.build = build;
      return;
    }
    const wait = Math.max(1, Math.ceil(delay - (now - (last ?? now))));
    const timer = setTimeout(() => {
      const entry = this.liveTimers.get(conversationId);
      this.liveTimers.delete(conversationId);
      if (!this.closed && entry && this.hasWatchersFor(conversationId)) {
        this.lastLiveSent.set(conversationId, performance.now());
        this.publishLive(entry.build);
      }
    }, wait);
    timer.unref?.();
    this.liveTimers.set(conversationId, { timer, build });
  }

  clearLive(conversationId: string): void {
    const pending = this.liveTimers.get(conversationId);
    if (pending) {
      clearTimeout(pending.timer);
      this.liveTimers.delete(conversationId);
    }
    this.lastLiveSent.delete(conversationId);
  }

  private publishLive(build: () => ConversationLiveFrame | null): void {
    let frame: ConversationLiveFrame | null;
    try {
      frame = build();
    } catch {
      return;
    }
    if (!frame) return;
    for (const watcher of this.watchers) {
      if (watcher.target.conversationId !== frame.conversationId) continue;
      // Match latest followers (leaf === null) or exact pinned leaf.
      if (watcher.target.leaf !== null && watcher.target.leaf !== frame.leaf)
        continue;
      try {
        watcher.onEvent(frame);
      } catch {
        /* Never fail the producer. */
      }
    }
  }

  emitDirty(
    topics: readonly WorkbenchTopic[],
    conversationId?: string,
    scope?: DirtyScope,
  ): void {
    if (this.closed || this.watchers.size === 0 || topics.length === 0) return;
    if (topics.includes("conversations")) this.ensureSessionWatch();
    let epoch: string;
    try {
      epoch = this.epoch();
    } catch {
      return;
    }
    const frame: WorkbenchDirtyFrame = {
      kind: "workbench-dirty",
      epoch,
      topics: [...new Set(topics)],
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(scope?.runId !== undefined ? { runId: scope.runId } : {}),
      ...(scope?.stepId !== undefined ? { stepId: scope.stepId } : {}),
    };
    for (const watcher of this.watchers) {
      // Conversation-scoped topics only need to wake viewers watching that
      // conversation unless a workspace-wide topic is included too.
      if (
        conversationId !== undefined &&
        watcher.target.conversationId !== conversationId &&
        frame.topics.every(
          (t) => t === "conversation" || t === "context" || t === "cadence",
        )
      )
        continue;
      try {
        watcher.onEvent(frame);
      } catch {
        /* Never fail the producer. */
      }
    }
  }

  /** Coalesce burst dirty notifications (e.g. live workflow subagent transcript
   * updates) on a 150ms window, flushing immediately on structural boundaries. */
  scheduleDirty(
    key: string,
    topics: readonly WorkbenchTopic[],
    options?: {
      delayMs?: number;
      immediate?: boolean;
      conversationId?: string;
      runId?: string;
      stepId?: string;
    },
  ): void {
    if (this.closed || this.watchers.size === 0 || topics.length === 0) return;
    if (options?.immediate) {
      const pending = this.dirtyTimers.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        this.dirtyTimers.delete(key);
        for (const t of topics) pending.topics.add(t);
        this.emitDirty([...pending.topics], options.conversationId, {
          runId: options.runId,
          stepId: options.stepId,
        });
      } else {
        this.emitDirty(topics, options.conversationId, {
          runId: options.runId,
          stepId: options.stepId,
        });
      }
      return;
    }
    const existing = this.dirtyTimers.get(key);
    if (existing) {
      for (const t of topics) existing.topics.add(t);
      return;
    }
    const topicSet = new Set<WorkbenchTopic>(topics);
    const delay = options?.delayMs ?? DIRTY_COALESCE_MS;
    const timer = setTimeout(() => {
      const entry = this.dirtyTimers.get(key);
      this.dirtyTimers.delete(key);
      if (!this.closed && entry) {
        this.emitDirty([...entry.topics], entry.conversationId, {
          runId: entry.runId,
          stepId: entry.stepId,
        });
      }
    }, delay);
    timer.unref?.();
    this.dirtyTimers.set(key, {
      timer,
      topics: topicSet,
      conversationId: options?.conversationId,
      runId: options?.runId,
      stepId: options?.stepId,
    });
  }

  close(): void {
    this.closed = true;
    for (const pending of this.liveTimers.values()) clearTimeout(pending.timer);
    this.liveTimers.clear();
    this.lastLiveSent.clear();
    for (const pending of this.dirtyTimers.values())
      clearTimeout(pending.timer);
    this.dirtyTimers.clear();
    this.stopSessionWatch();
    this.watchers.clear();
  }
}

export const LARGE_LIVE_TEXT_BYTES = LIVE_LARGE_BYTES;
