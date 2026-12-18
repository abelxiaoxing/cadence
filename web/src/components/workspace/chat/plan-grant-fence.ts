/** Pure deadline-fence and tab-wide design-attempt grant guard for Cadence
 * plan approvals. Render computes `nextDeadlineFence` purely from committed
 * state; `useLayoutEffect` latches the committed fence without render-time
 * ref mutation. */
import { stored } from "./types";

export interface DeadlineFence {
  readonly stamp: string;
  readonly expires: number | undefined;
  readonly changed: boolean;
}

export const EMPTY_DEADLINE_FENCE: DeadlineFence = Object.freeze({
  stamp: "",
  expires: undefined,
  changed: false,
});

/** Purely derives the effective deadline fence for the current render.
 * A deadline can be recorded once for a stamp, never renewed or removed by
 * subsequent polling; any change marks the fence drifted (`changed: true`). */
export function nextDeadlineFence(
  committed: DeadlineFence,
  stamp: string,
  expires: number | undefined,
): DeadlineFence {
  if (committed.stamp !== stamp) {
    return { stamp, expires, changed: false };
  }
  if (committed.expires === undefined) {
    return expires === undefined
      ? committed
      : { stamp, expires, changed: committed.changed };
  }
  if (committed.expires !== expires) {
    return committed.changed
      ? committed
      : { stamp, expires: committed.expires, changed: true };
  }
  return committed;
}

/** True if either the current render's derived fence OR a later committed
 * fence for the same stamp detected deadline drift. Covers both first-frame
 * render checks and in-flight async approval checks. */
export function fenceDrifted(
  currentFence: DeadlineFence,
  committedFence: DeadlineFence,
): boolean {
  return (
    currentFence.changed ||
    (committedFence.stamp === currentFence.stamp && committedFence.changed)
  );
}

/** Effective deadline expiry timestamp for a fence pair. */
export function fenceExpiry(
  currentFence: DeadlineFence,
  committedFence: DeadlineFence,
): number | undefined {
  return currentFence.expires !== undefined
    ? currentFence.expires
    : committedFence.stamp === currentFence.stamp
      ? committedFence.expires
      : undefined;
}

/** Notify a replacement workspace in this tab. The event carries no state:
 * the design attempt is recorded before prepare, not when its reply arrives. */
export const designAttemptChanged = "cadence-design-attempt";

// Covers late replies on this page when session storage is unavailable. A
// cold reader gets the binding's actual grant validity from the owner.
const localDesignMarks = new Map<string, string>();

export function observeDesignInvalidations(changed: () => void) {
  globalThis.window?.addEventListener?.(designAttemptChanged, changed);
  return () =>
    globalThis.window?.removeEventListener?.(designAttemptChanged, changed);
}

export function notifyDesignInvalidations(): void {
  globalThis.window?.dispatchEvent?.(new Event(designAttemptChanged));
}

export function readDesignMark(attemptKey: string): string | null {
  return localDesignMarks.get(attemptKey) ?? (stored(attemptKey) || null);
}

/** Records a design-attempt fence before dispatching approval, returning the
 * previous mark (if any) so a definite no-effect refusal can restore it. */
export function writeDesignMark(
  attemptKey: string,
  stamp: string,
): string | null {
  const priorMark = readDesignMark(attemptKey);
  try {
    sessionStorage.setItem(attemptKey, stamp);
    localDesignMarks.delete(attemptKey);
  } catch {
    localDesignMarks.set(attemptKey, stamp);
  }
  return priorMark;
}

/** Restores the prior mark only if this click's exact stamp is still stored.
 * Failure to restore leaves validation required; the run is never replayed. */
export function releaseDesignMark(
  attemptKey: string,
  stamp: string,
  priorMark: string | null,
): void {
  try {
    if (localDesignMarks.get(attemptKey) === stamp) {
      if (priorMark) localDesignMarks.set(attemptKey, priorMark);
      else localDesignMarks.delete(attemptKey);
    } else if (sessionStorage.getItem(attemptKey) === stamp) {
      if (priorMark) sessionStorage.setItem(attemptKey, priorMark);
      else sessionStorage.removeItem(attemptKey);
    }
  } catch {
    /* keep the durable fence */
  }
}

export function isDesignMarkInvalidated({
  attemptKey,
  proposalId,
  stateRevision,
  currentFence,
  committedFence,
  decisionBusy,
  dispatchingStamp,
  now = Date.now(),
}: {
  attemptKey: string;
  proposalId?: string;
  stateRevision: number;
  currentFence: DeadlineFence;
  committedFence: DeadlineFence;
  decisionBusy: boolean;
  dispatchingStamp: string;
  now?: number;
}): boolean {
  const expires = fenceExpiry(currentFence, committedFence);
  if (
    fenceDrifted(currentFence, committedFence) ||
    (expires !== undefined && expires <= now)
  )
    return true;
  const mark = readDesignMark(attemptKey);
  if (!mark || (decisionBusy && dispatchingStamp === mark)) return false;
  const [revision, markedProposalId] = mark.split(":");
  return markedProposalId === proposalId || Number(revision) > stateRevision;
}
