/** Gateway-level readonly WebSocket acceleration hub (`/workbench/v1/events`).
 *
 * Pure dirty signaling (`pong` + `gateway-dirty`): never duplicates HTTP
 * authority headers (`X-Cadence-Project-Association`) or fabricates activity
 * `observedAt` clocks. Zero watchers or timers run when no clients connect. */
import { type FSWatcher, watch } from "node:fs";
import { join } from "node:path";
import type { RawData, WebSocket } from "ws";
import { LIMITS } from "../worker-public.ts";
import { canonicalAmbientRoot } from "../workspace.ts";
import type { ActivityDiscoveryReader } from "./activity-discovery.ts";
import { ActivityFiles } from "./activity-files.ts";
import type { ActivityDiscovery } from "./contracts/activity.ts";
import {
  canonicalJson,
  closed,
  nullable,
  oneOf,
  parseWireJson,
} from "./contracts/core.ts";
import { ServiceCoordination } from "./coordination.ts";
import type { Caller } from "./ports.ts";

export const GATEWAY_WS_PATH = "/workbench/v1/events";
export const MAX_GATEWAY_VIEWERS = 64;

export type GatewayTopic = "activity" | "project";

export type GatewaySocketInput =
  | { kind: "watch"; projectId: string | null }
  | { kind: "ping" };

export type GatewaySocketOutput =
  | { kind: "pong"; epoch: string; watch: boolean }
  | {
      kind: "gateway-dirty";
      epoch: string;
      topics: GatewayTopic[];
      projectId?: string;
    };

interface GatewayViewer {
  readonly socket: WebSocket;
  readonly caller: Caller;
  projectId: string | null;
  lastPing: number;
  closed: boolean;
  readonly close: () => void;
}

const ACTIVE_SWEEP_MS = 3000;
const IDLE_SWEEP_MS = 15000;
const FS_DEBOUNCE_MS = 150;
const REGISTRY_LOCK_DELAY_MS = 50;
const MAX_REGISTRY_LOCK_RETRIES = 6;
const HASH_RE = /^[a-f0-9]{64}$/;

function decodeProjectHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value))
    throw new Error("invalid");
  return value;
}

export function decodeGatewaySocketInput(raw: string): GatewaySocketInput {
  const parsed = parseWireJson(raw, LIMITS.wsClientFrameBytes);
  const kind = oneOf(Object.getOwnPropertyDescriptor(parsed, "kind")?.value, [
    "watch",
    "ping",
  ]);
  if (kind === "ping") {
    closed(parsed, ["kind"]);
    return { kind };
  }
  const o = closed(parsed, ["kind", "projectId"]);
  return {
    kind,
    projectId: nullable(o.projectId, decodeProjectHash),
  };
}

function activitySignature(value: ActivityDiscovery): string {
  return JSON.stringify(value, (field, v: unknown) =>
    field === "observedAt" ? undefined : v,
  );
}

export class GatewayStreamHub {
  private readonly viewers = new Set<GatewayViewer>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private sweepTimer: ReturnType<typeof setTimeout> | undefined;
  private activityWatcher: FSWatcher | undefined;
  private registryWatcher: FSWatcher | undefined;
  private activityFsTimer: ReturnType<typeof setTimeout> | undefined;
  private registryFsTimer: ReturnType<typeof setTimeout> | undefined;
  private registryLockRetries = 0;
  private lastActivitySig: string | undefined;
  private lastActivityBusy = false;
  private sweeping = false;
  private disposed = false;

  constructor(
    private readonly o: {
      epoch: () => string;
      stateHome: string;
      agentDir: string;
      activity: Pick<ActivityDiscoveryReader, "read" | "refresh" | "markStale">;
      assertCaller: (caller: Caller) => void;
      assertHealthy: () => void;
      relays: Set<() => void>;
      registryLocked?: () => boolean;
      watchDirs?: boolean;
      heartbeatMs?: number;
      staleMs?: number;
      activeSweepMs?: number;
      idleSweepMs?: number;
      fsDebounceMs?: number;
    },
  ) {}

  get size(): number {
    return this.viewers.size;
  }

  isFull(): boolean {
    return this.viewers.size >= MAX_GATEWAY_VIEWERS;
  }

  watchActive(): boolean {
    return (
      this.activityWatcher !== undefined || this.registryWatcher !== undefined
    );
  }

  attach(socket: WebSocket, caller: Caller): void {
    if (this.disposed || this.isFull()) {
      socket.terminate();
      return;
    }
    const viewer: GatewayViewer = {
      socket,
      caller,
      projectId: null,
      lastPing: Date.now(),
      closed: false,
      close: () => this.closeViewer(viewer),
    };
    this.viewers.add(viewer);
    this.o.relays.add(viewer.close);
    this.startBackground();

    socket.on("message", (data: RawData, binary: boolean) => {
      if (viewer.closed || this.disposed) return;
      if (binary) {
        this.closeViewer(viewer);
        return;
      }
      try {
        this.o.assertCaller(viewer.caller);
        this.o.assertHealthy();
        const text =
          typeof data === "string"
            ? data
            : Buffer.isBuffer(data)
              ? data.toString("utf8")
              : Array.isArray(data)
                ? Buffer.concat(data).toString("utf8")
                : Buffer.from(data).toString("utf8");
        const message = decodeGatewaySocketInput(text);
        viewer.lastPing = Date.now();
        if (message.kind === "ping") {
          this.ensureWatchers();
          this.send(viewer, {
            kind: "pong",
            epoch: this.o.epoch(),
            watch: this.watchActive(),
          });
          return;
        }
        viewer.projectId = message.projectId;
        this.ensureWatchers();
        this.send(viewer, {
          kind: "pong",
          epoch: this.o.epoch(),
          watch: this.watchActive(),
        });
      } catch {
        this.closeViewer(viewer);
      }
    });
    socket.on("error", () => this.closeViewer(viewer));
    socket.on("close", () => this.closeViewer(viewer));

    // Confirm socket liveness immediately so clients can back off HTTP polls.
    this.send(viewer, {
      kind: "pong",
      epoch: this.o.epoch(),
      watch: this.watchActive(),
    });
  }

  /** Emit explicit gateway-side dirty notice (0ms) after durable state changes. */
  notifyDirty(topics: readonly GatewayTopic[], projectId?: string): void {
    if (this.disposed || topics.length === 0) return;
    if (topics.includes("activity")) {
      this.o.activity.markStale();
      this.lastActivitySig = undefined;
    }
    if (this.viewers.size === 0) return;
    this.ensureWatchers();
    this.broadcastDirty(topics, projectId);
  }

  /** Close all connected viewers (e.g. auth revocation) without permanently disposing. */
  closeViewers(): void {
    for (const viewer of [...this.viewers]) this.closeViewer(viewer);
  }

  close(): void {
    this.disposed = true;
    this.closeViewers();
    this.stopBackground();
  }

  private closeViewer(viewer: GatewayViewer): void {
    if (viewer.closed) return;
    viewer.closed = true;
    this.viewers.delete(viewer);
    this.o.relays.delete(viewer.close);
    try {
      viewer.socket.terminate();
    } catch {
      /* Socket already closed. */
    }
    if (this.viewers.size === 0) this.stopBackground();
  }

  private send(viewer: GatewayViewer, payload: GatewaySocketOutput): boolean {
    if (viewer.closed || this.disposed) return false;
    try {
      this.o.assertCaller(viewer.caller);
      this.o.assertHealthy();
      if (viewer.socket.bufferedAmount > LIMITS.controlBytes)
        throw new Error("backpressure");
      viewer.socket.send(canonicalJson(payload, LIMITS.controlBytes));
      return true;
    } catch {
      this.closeViewer(viewer);
      return false;
    }
  }

  private broadcastDirty(
    topics: readonly GatewayTopic[],
    projectId?: string,
  ): void {
    if (this.disposed || this.viewers.size === 0 || topics.length === 0) return;
    let epoch: string;
    try {
      epoch = this.o.epoch();
    } catch {
      return;
    }
    const unique = [...new Set(topics)];
    const projectOnly = unique.length === 1 && unique[0] === "project";
    const frame: GatewaySocketOutput = {
      kind: "gateway-dirty",
      epoch,
      topics: unique,
      ...(projectId !== undefined ? { projectId } : {}),
    };
    for (const viewer of [...this.viewers]) {
      if (
        projectOnly &&
        projectId !== undefined &&
        viewer.projectId !== projectId
      )
        continue;
      this.send(viewer, frame);
    }
  }

  private startBackground(): void {
    if (this.disposed) return;
    this.ensureWatchers();
    if (!this.heartbeatTimer) {
      const heartbeatMs = this.o.heartbeatMs ?? LIMITS.heartbeatMs;
      this.heartbeatTimer = setInterval(
        () => this.tickHeartbeat(),
        heartbeatMs,
      );
      this.heartbeatTimer.unref?.();
    }
    if (!this.sweepTimer) this.scheduleSweep();
  }

  private stopBackground(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    if (this.activityFsTimer) {
      clearTimeout(this.activityFsTimer);
      this.activityFsTimer = undefined;
    }
    if (this.registryFsTimer) {
      clearTimeout(this.registryFsTimer);
      this.registryFsTimer = undefined;
    }
    this.registryLockRetries = 0;
    this.closeWatchers();
  }

  private closeWatchers(): void {
    for (const handle of [this.activityWatcher, this.registryWatcher]) {
      try {
        handle?.close();
      } catch {
        /* Already closed. */
      }
    }
    this.activityWatcher = undefined;
    this.registryWatcher = undefined;
  }

  /** Idempotently attach fs.watch handles; tolerates directories that do not
   * exist yet at cold start and re-attempts on subsequent pings/ticks. */
  ensureWatchers(): void {
    if (this.disposed || this.viewers.size === 0 || this.o.watchDirs === false)
      return;
    const debounceMs = this.o.fsDebounceMs ?? FS_DEBOUNCE_MS;
    if (!this.activityWatcher) {
      const dir = new ActivityFiles(this.o.agentDir, this.o.stateHome)
        .directory;
      try {
        const w = watch(dir, { persistent: false }, () => {
          if (this.disposed || this.viewers.size === 0) return;
          if (this.activityFsTimer !== undefined) return;
          this.activityFsTimer = setTimeout(() => {
            this.activityFsTimer = undefined;
            void this.checkActivityChange(true);
          }, debounceMs);
          this.activityFsTimer.unref?.();
        });
        w.on("error", () => {
          if (this.activityWatcher === w) this.activityWatcher = undefined;
          try {
            w.close();
          } catch {
            /* Ignore close error. */
          }
        });
        this.activityWatcher = w;
      } catch {
        /* Directory not created yet or inotify unavailable; periodic sweep covers. */
      }
    }
    if (!this.registryWatcher) {
      const dir = join(
        canonicalAmbientRoot(this.o.stateHome),
        "service-registry-v1",
      );
      try {
        const w = watch(dir, { persistent: false }, (_event, filename) => {
          if (this.disposed || this.viewers.size === 0) return;
          const name = typeof filename === "string" ? filename : undefined;
          // Ignore transient lock and atomic staging writes so clients never
          // race an in-progress registry update.
          if (name && (name === "registry.lock" || name.startsWith("pending-")))
            return;
          if (this.registryFsTimer !== undefined) return;
          this.registryLockRetries = 0;
          this.registryFsTimer = setTimeout(
            () => this.flushRegistryWatch(),
            debounceMs,
          );
          this.registryFsTimer.unref?.();
        });
        w.on("error", () => {
          if (this.registryWatcher === w) this.registryWatcher = undefined;
          try {
            w.close();
          } catch {
            /* Ignore close error. */
          }
        });
        this.registryWatcher = w;
      } catch {
        /* Directory not created yet or inotify unavailable; periodic sweep covers. */
      }
    }
  }

  private isRegistryLocked(): boolean {
    if (this.o.registryLocked) return this.o.registryLocked();
    try {
      return (
        new ServiceCoordination(null, this.o.stateHome).registryLockDiagnostic()
          ?.owner === "live"
      );
    } catch {
      return false;
    }
  }

  private flushRegistryWatch(): void {
    this.registryFsTimer = undefined;
    if (this.disposed || this.viewers.size === 0) return;
    if (
      this.registryLockRetries < MAX_REGISTRY_LOCK_RETRIES &&
      this.isRegistryLocked()
    ) {
      this.registryLockRetries++;
      this.registryFsTimer = setTimeout(
        () => this.flushRegistryWatch(),
        REGISTRY_LOCK_DELAY_MS,
      );
      this.registryFsTimer.unref?.();
      return;
    }
    this.registryLockRetries = 0;
    this.o.activity.markStale();
    this.lastActivitySig = undefined;
    this.broadcastDirty(["activity", "project"]);
  }

  private tickHeartbeat(): void {
    if (this.disposed || this.viewers.size === 0) return;
    this.ensureWatchers();
    const now = Date.now();
    const staleMs = this.o.staleMs ?? LIMITS.staleMs;
    const epoch = (() => {
      try {
        return this.o.epoch();
      } catch {
        return null;
      }
    })();
    if (!epoch) {
      this.closeViewers();
      return;
    }
    const watch = this.watchActive();
    for (const viewer of [...this.viewers]) {
      if (now - viewer.lastPing >= staleMs) {
        this.closeViewer(viewer);
        continue;
      }
      this.send(viewer, { kind: "pong", epoch, watch });
    }
  }

  private scheduleSweep(): void {
    if (this.disposed || this.viewers.size === 0) return;
    const delay = this.lastActivityBusy
      ? (this.o.activeSweepMs ?? ACTIVE_SWEEP_MS)
      : (this.o.idleSweepMs ?? IDLE_SWEEP_MS);
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      void this.checkActivityChange(false).finally(() => this.scheduleSweep());
    }, delay);
    this.sweepTimer.unref?.();
  }

  private async checkActivityChange(forceRefresh: boolean): Promise<void> {
    if (this.disposed || this.viewers.size === 0 || this.sweeping) return;
    this.sweeping = true;
    try {
      this.ensureWatchers();
      const next = forceRefresh
        ? await this.o.activity.refresh()
        : await this.o.activity.read();
      if (this.disposed || this.viewers.size === 0) return;
      this.lastActivityBusy = next.projects.some(
        (p) => p.activities.length > 0,
      );
      const sig = activitySignature(next);
      if (this.lastActivitySig !== undefined && this.lastActivitySig !== sig) {
        this.lastActivitySig = sig;
        this.broadcastDirty(["activity"]);
      } else {
        this.lastActivitySig = sig;
      }
    } catch {
      /* Clients retain their own HTTP fallback and stale-expiry clocks. */
    } finally {
      this.sweeping = false;
    }
  }
}
