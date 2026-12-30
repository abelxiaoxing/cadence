import type { WorkflowRun } from "../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../types";
import { refusedAccess } from "./observation-read";
import type { WorkbenchStreamClient } from "./observer";
import { onPageVisible, pageHidden } from "./visibility";

export type RunReader = Pick<ServiceClient, "workbenchRead"> & {
  /** Only a still-current navigation can isolate a stale reply to one run. */
  isCurrent?(): boolean;
};
type Snapshot = { run?: WorkflowRun; error?: string };
type Entry = {
  id: string;
  value?: Snapshot;
  listeners: Set<() => void>;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  paused: boolean;
  queued: boolean;
};
const scopes = new WeakMap<RunReader, RunScope>();
const streams = new WeakMap<RunReader, WorkbenchStreamClient>();

const RUN_LIVE_POLL_MS = 1000;
const RUN_STREAM_FALLBACK_MS = 30000;
const RUN_ERROR_POLL_MS = 10000;

// Wire values are JSON trees. Do not retain a second serialized copy of the
// entire history, or use a text length, page position or revision as equality.
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        equal(Reflect.get(a, key), Reflect.get(b, key)),
    )
  );
}
function reconcile(previous: WorkflowRun | undefined, run: WorkflowRun) {
  if (!previous || previous.epoch !== run.epoch) return run;
  const byId = new Map(previous.steps.map((s) => [s.id, s]));
  const steps = run.steps.map((s) => {
    const old = byId.get(s.id);
    return old && equal(old, s) ? old : s;
  });
  const unchanged =
    steps.length === previous.steps.length &&
    steps.every((s, i) => s === previous.steps[i]);
  const next = { ...run, steps: unchanged ? previous.steps : steps };
  return unchanged && equal(previous, next) ? previous : next;
}

/** One request queue per scoped reader. Only latest run pages participate;
 * approval reconciliation, rosters, historical pages and files are separate. */
class RunScope {
  private entries = new Map<string, Entry>();
  private queue = new Set<Entry>();
  private active = 0;
  private denied = false;
  private authDenied = false;
  private stream?: WorkbenchStreamClient;
  private stopStream?: () => void;
  private wasConnected = false;
  private visible = onPageVisible(() => {
    for (const entry of this.entries.values())
      if (entry.paused) this.schedule(entry);
  });
  constructor(
    private reader: RunReader,
    stream?: WorkbenchStreamClient,
  ) {
    this.setStream(stream);
  }
  setStream(stream?: WorkbenchStreamClient) {
    const prevConnected = this.wasConnected;
    const nextConnected = !!stream?.connected;
    this.wasConnected = nextConnected;
    if (this.stream !== stream) {
      this.stopStream?.();
      this.stopStream = undefined;
      this.stream = stream;
      if (stream) {
        this.stopStream = stream.onEvent((event) => {
          if (
            event.kind !== "workbench-dirty" ||
            !event.topics.includes("workflow-active")
          )
            return;
          for (const entry of this.entries.values()) {
            if (!event.runId || event.runId === entry.id) this.schedule(entry);
          }
        });
      }
    }
    // When WS drops, wake live entries instead of waiting out a 30s timer.
    if (prevConnected && !nextConnected && !this.denied) {
      for (const entry of this.entries.values()) {
        const status = entry.value?.run?.status;
        if (
          (status === "running" || status === "queued") &&
          !entry.controller
        ) {
          this.schedule(entry);
        }
      }
    }
  }
  private schedule(entry: Entry) {
    if (this.denied || !entry.listeners.size) return;
    if (entry.controller) {
      entry.queued = true;
      return;
    }
    clearTimeout(entry.timer);
    entry.paused = pageHidden();
    if (entry.paused) return;
    this.queue.add(entry);
    this.drain();
  }
  private drain() {
    while (this.active < 4 && this.queue.size) {
      const entry = this.queue.values().next().value;
      if (!entry) return;
      this.queue.delete(entry);
      if (pageHidden()) {
        entry.paused = true;
        continue;
      }
      this.active++;
      void this.read(entry).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }
  private publish(entry: Entry, value: Snapshot) {
    if (entry.value?.run === value.run && entry.value?.error === value.error)
      return;
    entry.value = value;
    for (const changed of entry.listeners) changed();
  }
  private retire(entry: Entry) {
    this.queue.delete(entry);
    entry.queued = false;
    entry.controller?.abort();
    entry.controller = undefined;
    entry.paused = false;
    clearTimeout(entry.timer);
  }
  private async read(entry: Entry) {
    const controller = new AbortController();
    entry.controller = controller;
    let next: WorkflowRun | undefined, error: string | undefined;
    try {
      const reply = await this.reader.workbenchRead(
        { kind: "workflow", id: entry.id },
        controller.signal,
      );
      if (
        reply.kind === "ok" &&
        reply.value.kind === "workflow" &&
        reply.value.response.type === "run" &&
        reply.value.response.run.id === entry.id
      )
        next = reply.value.response.run;
      else error = reply.kind === "error" ? reply.error.code : "unavailable";
    } catch {
      error = "unavailable";
    }
    if (controller.signal.aborted) return;
    entry.controller = undefined;
    if (
      refusedAccess(error) ||
      (error === "stale" && !this.reader.isCurrent?.())
    ) {
      this.denied = true;
      if (refusedAccess(error)) this.authDenied = true;
      for (const other of this.entries.values()) {
        this.retire(other);
        this.publish(other, { error });
      }
      return;
    }
    const previous = entry.value?.run;
    const run = next
      ? reconcile(previous, next)
      : error === "stale"
        ? undefined
        : previous;
    this.publish(entry, { run, error });
    if (!entry.listeners.size) return;
    const live = (value?: WorkflowRun) =>
      value?.status === "running" || value?.status === "queued";
    if (entry.queued) {
      entry.queued = false;
      this.schedule(entry);
    } else if (live(previous) && next && !live(next)) {
      this.schedule(entry);
    } else if (error || live(run)) {
      const delay = error
        ? RUN_ERROR_POLL_MS
        : this.stream?.connected
          ? RUN_STREAM_FALLBACK_MS
          : RUN_LIVE_POLL_MS;
      entry.timer = setTimeout(() => this.schedule(entry), delay);
    }
  }
  refresh(id: string) {
    const entry = this.entries.get(id);
    if (!entry || this.authDenied) return;
    this.denied = false;
    this.schedule(entry);
  }
  subscribe(id: string, changed: () => void) {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { id, listeners: new Set(), paused: false, queued: false };
      this.entries.set(id, entry);
    }
    entry.listeners.add(changed);
    if (!entry.value && !entry.controller) this.schedule(entry);
    return {
      snapshot: () => entry.value,
      refresh: () => this.refresh(id),
      release: () => {
        entry.listeners.delete(changed);
        if (!entry.listeners.size) {
          this.retire(entry);
          this.entries.delete(id);
        }
        if (!this.entries.size) {
          this.stopStream?.();
          this.stopStream = undefined;
          this.visible();
          scopes.delete(this.reader);
        }
      },
    };
  }
}
/** Bind (or update) the workbench WS stream accelerating live runs for this
 * scoped reader without changing `useWorkbench` call sites. */
export function attachRunStream(
  reader: RunReader,
  stream?: WorkbenchStreamClient,
) {
  if (stream) streams.set(reader, stream);
  else streams.delete(reader);
  scopes.get(reader)?.setStream(stream);
}
/** Paused runs have no poll. A local recovery must also work without WS. */
export function refreshWatchedRun(reader: RunReader, id: string) {
  scopes.get(reader)?.refresh(id);
}
export function watchRun(reader: RunReader, id: string, changed: () => void) {
  let scope = scopes.get(reader);
  if (!scope) {
    scope = new RunScope(reader, streams.get(reader));
    scopes.set(reader, scope);
  } else {
    scope.setStream(streams.get(reader));
  }
  return scope.subscribe(id, changed);
}
