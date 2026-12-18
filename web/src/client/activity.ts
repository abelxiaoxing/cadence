import {
  type ActivityDiscovery,
  decodeActivityDiscovery,
} from "../../../src/service/contracts/activity.ts";
import type { GatewayStreamClient } from "./gateway-stream";
import { observationRead, refusedAccess } from "./observation-read";
import { onPageVisible, pageHidden } from "./visibility";

const ACTIVITY_POLL_MS = 3000;
const ACTIVITY_STREAM_FALLBACK_MS = 30000;

export async function readActivity(
  signal: AbortSignal,
): Promise<ActivityDiscovery> {
  return observationRead(
    "/workbench/v1/activity",
    signal,
    decodeActivityDiscovery,
  );
}
/** After a failed observation, retained rows are never presented as current and
 * disappear after the short uncertainty window; the failure notice remains. */
export function staleActivity(
  value: ActivityDiscovery,
  now: number,
): ActivityDiscovery {
  return {
    ...value,
    completeness: "partial",
    unavailable: Math.max(1, value.unavailable),
    projects: value.projects
      .map((p) => ({
        ...p,
        activities: p.activities
          .filter((a) => now - a.observedAt <= 120000)
          .map((a) => ({ ...a, freshness: "unknown" as const })),
      }))
      .filter((p) => p.activities.length),
  };
}

/** One cancellable, serialized subscription per mounted workbench. Late replies
 * after navigation/unmount never publish into a new identity. */
export function observeActivity(
  epoch: string,
  publish: (value: ActivityDiscovery | undefined, error: string) => void,
  invalidateEntry: (refusal?: string) => void,
  read = readActivity,
  stream?: GatewayStreamClient,
) {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paused = false;
  let inFlight = false;
  let queued = false;
  let latest: ActivityDiscovery | undefined;
  let announcedEpoch: string | undefined;
  let lastKey: string | undefined;
  const pollMs = () =>
    stream?.connected ? ACTIVITY_STREAM_FALLBACK_MS : ACTIVITY_POLL_MS;
  const emit = (next: ActivityDiscovery | undefined, error: string) => {
    // Discovery and row observation times drive expiry, not the displayed state.
    const key = JSON.stringify(
      [error, next ?? null],
      (field, value: unknown) => (field === "observedAt" ? undefined : value),
    );
    if (key === lastKey) return;
    lastKey = key;
    publish(next, error);
  };
  const tick = async () => {
    if (abort.signal.aborted) return;
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    clearTimeout(timer);
    timer = undefined;
    try {
      const next = await read(abort.signal);
      if (abort.signal.aborted) return;
      if (next.epoch !== epoch) {
        if (announcedEpoch !== next.epoch) {
          announcedEpoch = next.epoch;
          invalidateEntry();
        }
        throw new Error("stale");
      }
      announcedEpoch = undefined;
      // Even a silent poll refreshes the per-row clocks for later failures.
      latest = next;
      emit(next, "");
    } catch (error) {
      if (abort.signal.aborted) return;
      const code = error instanceof Error ? error.message : "unavailable";
      if (refusedAccess(code)) {
        abort.abort();
        invalidateEntry(code);
        latest = undefined;
        lastKey = undefined;
        publish(undefined, code);
        return;
      }
      if (latest) latest = staleActivity(latest, Date.now());
      emit(latest, code);
    } finally {
      inFlight = false;
      if (!abort.signal.aborted) {
        if (queued) {
          queued = false;
          if (pageHidden()) paused = true;
          else void tick();
        } else if (pageHidden()) {
          paused = true;
        } else {
          timer = setTimeout(() => void tick(), pollMs());
        }
      }
    }
  };
  const nudge = () => {
    if (abort.signal.aborted) return;
    if (pageHidden()) {
      paused = true;
      return;
    }
    paused = false;
    void tick();
  };
  const unsubscribeDirty = stream?.onDirty((event) => {
    if (event.topics.includes("activity")) nudge();
  });
  let wasConnected = !!stream?.connected;
  const unsubscribeStatus = stream?.onStatusChange((connected) => {
    const dropped = wasConnected && !connected;
    wasConnected = connected;
    if (dropped) nudge();
  });
  const unsubscribeVisible = onPageVisible(() => {
    if (!paused || abort.signal.aborted) return;
    paused = false;
    void tick();
  });
  void tick();
  return () => {
    unsubscribeStatus?.();
    unsubscribeDirty?.();
    unsubscribeVisible();
    abort.abort();
    paused = false;
    queued = false;
    clearTimeout(timer);
  };
}
