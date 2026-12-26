/** Admission of host-heavy shell work by what this machine can take right now.
 * Nothing is counted against a configured limit and nothing is refused: a step
 * that does not fit waits, and steps are admitted in arrival order. A waiting
 * step leaves only through its own abort signal, which the owner raises for
 * every run it stops. It starts no process and knows nothing about a step. */
import { availableParallelism, freemem } from "node:os";
import { ContractError } from "./contracts/core.ts";
import type { HostCapacityRunOptions } from "./workflows/types.ts";

export type { HostCapacityRunOptions };

export interface HostCost {
  /** Cores the step is assumed to keep busy. */
  cores: number;
  /** Memory the step is assumed to need. */
  bytes: number;
}
const GIB = 1024 ** 3;
/** A heavy check is a whole-project suite that fans out by itself; integration
 * checks span multiple components/services; every other shell step (setup,
 * build, an ordinary fast check) is one process tree. */
export const HOST_COST = {
  light: { cores: 1, bytes: GIB / 2 },
  integration: { cores: 2, bytes: GIB },
  heavy: { cores: 4, bytes: 2 * GIB },
} as const satisfies Record<string, HostCost>;
/** Memory left alone for everything else on the machine. */
export const HOST_RESERVE_BYTES = GIB;
/** Newly admitted steps need a moment to allocate their memory before
 * `availableMemory()` drops; hold their budget across this warmup window to
 * prevent simultaneous bursts from oversubscribing the host, then hand back
 * to live OS memory without double-counting. */
export const HOST_WARMUP_MS = 5000;
/** Memory can free up without any of our steps ending. */
const RECHECK_MS = 1000;

export interface HostProbe {
  cores(): number;
  memory(): number;
}
/** Read at every decision: both change with cgroup limits and other work. */
export const hostProbe: HostProbe = {
  cores: () => availableParallelism(),
  memory: () =>
    typeof process.availableMemory === "function"
      ? process.availableMemory()
      : freemem(),
};

interface Waiter {
  cost: HostCost;
  exclusive: boolean;
  resourceLock?: string;
  start(): void;
}
interface RunningStep {
  bytes: number;
  until: number;
  exclusive: boolean;
  resourceLock?: string;
}

export class HostCapacity {
  private readonly waiting: Waiter[] = [];
  private readonly active = new Set<RunningStep>();
  private readonly heldLocks = new Set<string>();
  private exclusiveActive = false;
  private cores = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(
    private readonly probe: HostProbe = hostProbe,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `work` once the machine has room for it and any exclusive barrier or
   * named `resourceLock` mutex is free. `queued` is told how many steps are
   * ahead when it has to wait. Aborting while waiting gives the turn up; a
   * step that started is never interrupted from here. */
  async run<T>(
    cost: HostCost,
    signal: AbortSignal,
    work: () => Promise<T>,
    queued?: (ahead: number) => void,
    options?: HostCapacityRunOptions,
  ): Promise<T> {
    const running = await this.admit(cost, signal, queued, options);
    try {
      return await work();
    } finally {
      this.release(cost, running);
      this.pump();
    }
  }

  private release(cost: HostCost, running: RunningStep): void {
    this.cores -= cost.cores;
    this.active.delete(running);
    if (running.exclusive) this.exclusiveActive = false;
    if (running.resourceLock !== undefined)
      this.heldLocks.delete(running.resourceLock);
  }

  private admit(
    cost: HostCost,
    signal: AbortSignal,
    queued?: (ahead: number) => void,
    options?: HostCapacityRunOptions,
  ): Promise<RunningStep> {
    if (signal.aborted) throw new ContractError("stale");
    const exclusive = Boolean(options?.exclusive);
    const resourceLock = options?.resourceLock;
    let waiter!: Waiter;
    let started: RunningStep | undefined;
    let removeAbort = () => {};
    const admitted = new Promise<RunningStep>((resolve, reject) => {
      const abort = () => {
        const at = this.waiting.indexOf(waiter);
        if (at < 0) return;
        this.waiting.splice(at, 1);
        reject(new ContractError("stale"));
        // The step behind it may be the one that fits or waited on this barrier/lock.
        this.pump();
      };
      removeAbort = () => signal.removeEventListener("abort", abort);
      waiter = {
        cost,
        exclusive,
        ...(resourceLock === undefined ? {} : { resourceLock }),
        start: () => {
          removeAbort();
          const running: RunningStep = {
            bytes: cost.bytes,
            until: this.now() + HOST_WARMUP_MS,
            exclusive,
            ...(resourceLock === undefined ? {} : { resourceLock }),
          };
          this.active.add(running);
          if (exclusive) this.exclusiveActive = true;
          if (resourceLock !== undefined) this.heldLocks.add(resourceLock);
          started = running;
          resolve(running);
        },
      };
      this.waiting.push(waiter);
      signal.addEventListener("abort", abort, { once: true });
    });
    this.pump();
    const ahead = this.waiting.indexOf(waiter);
    if (!started && ahead >= 0 && queued) {
      try {
        queued(ahead);
      } catch (error) {
        removeAbort();
        const at = this.waiting.indexOf(waiter);
        if (at >= 0) this.waiting.splice(at, 1);
        if (started) this.release(cost, started);
        void admitted.catch(() => {});
        this.pump();
        throw error;
      }
    }
    return admitted;
  }

  private warmingBytes(at: number): number {
    let total = 0;
    for (const step of this.active) if (step.until > at) total += step.bytes;
    return total;
  }

  /** One step always runs, whatever the machine reports: a small host makes
   * work slow, never impossible. */
  private fits(cost: HostCost): boolean {
    if (this.active.size === 0) return true;
    const available = this.probe.memory() - this.warmingBytes(this.now());
    return (
      this.cores + cost.cores <= this.probe.cores() &&
      available >= cost.bytes + HOST_RESERVE_BYTES
    );
  }

  private pump(): void {
    if (!this.exclusiveActive) {
      // Strictly in arrival order for capacity and exclusive drain barriers:
      // a large step or exclusive barrier is never overtaken forever. Waiters
      // blocked solely on an already-held named resourceLock stay strictly FIFO
      // for that lock without stalling steps using other locks or no lock.
      const blockedLocks = new Set<string>();
      for (let i = 0; i < this.waiting.length; ) {
        const waiter = this.waiting[i];
        if (waiter.exclusive) {
          if (this.active.size > 0) break;
          this.waiting.splice(i, 1);
          this.cores += waiter.cost.cores;
          waiter.start();
          break;
        }
        if (waiter.resourceLock !== undefined) {
          if (
            this.heldLocks.has(waiter.resourceLock) ||
            blockedLocks.has(waiter.resourceLock)
          ) {
            blockedLocks.add(waiter.resourceLock);
            i++;
            continue;
          }
        }
        if (!this.fits(waiter.cost)) break;
        this.waiting.splice(i, 1);
        this.cores += waiter.cost.cores;
        waiter.start();
      }
    }
    if (this.waiting.length && !this.timer) {
      this.timer = setInterval(() => this.pump(), RECHECK_MS);
      this.timer.unref?.();
    } else if (!this.waiting.length && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
