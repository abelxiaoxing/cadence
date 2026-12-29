/** Reports only an interactive Pi's real agent lifetime; no presence, owner or control. */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  type ExtensionAPI,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
  ACTIVITY_RENEW_MS,
  ActivityFiles,
  type NativeActivity,
} from "./service/activity-files.ts";
import { normalizeActivityTitle } from "./service/contracts/activity.ts";
import { ContractError } from "./service/contracts/core.ts";
import { selfMark } from "./service/liveness.ts";
import { type FileSnapshot, hash } from "./service/private-files.ts";
import {
  privateWorkspace,
  resolveWorkspaceAsync,
  stateHomeInside,
} from "./workspace.ts";

export interface ActivityPublisherOptions {
  store?: () => Pick<
    ActivityFiles,
    "scope" | "publish" | "withdraw" | "retireDead"
  >;
  now?: () => number;
  canonical?: (cwd: string, signal: AbortSignal) => string | Promise<string>;
}
export interface ActivityPublisherHandle {
  notifyTitle(sessionId: string, title: string): void;
}

export function registerActivity(
  pi: ExtensionAPI,
  options: ActivityPublisherOptions = {},
): ActivityPublisherHandle {
  if (process.env.CADENCE_SUBAGENT_CHILD === "1") return { notifyTitle() {} };
  let instance = randomUUID();
  const now = options.now ?? Date.now;
  let active:
    | {
        id: string;
        sessionId: string;
        abort: AbortController;
        record?: NativeActivity;
        saved?: FileSnapshot;
        store?: ReturnType<NonNullable<ActivityPublisherOptions["store"]>>;
        title?: string;
        publishNow?: () => void;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retired = false;
  const stop = (withdraw = true) => {
    clearTimeout(timer);
    timer = undefined;
    const previous = active;
    active = undefined; // Fence callbacks before any filesystem operation.
    previous?.abort.abort();
    if (!previous?.record) return;
    if (withdraw && previous.store && previous.saved) {
      try {
        previous.store.withdraw(previous.record.instance, previous.saved);
        return;
      } catch {
        /* Preserve the unconfirmed report for stale/unknown discovery. */
      }
    }
    // Never let an uncertain commit or withdrawal reserve the next turn's path.
    instance = randomUUID();
  };
  pi.on("agent_start", (_event, ctx) => {
    if (retired || ctx.mode !== "tui" || !ctx.hasUI) return;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      if (active?.sessionId === sessionId) return; // retries/compaction/queued continuation
      stop();
      const cwdAtStart = ctx.cwd,
        startedAt = now();
      const current = {
        id: randomUUID(),
        sessionId,
        abort: new AbortController(),
      } as NonNullable<typeof active>;
      active = current;
      // Lifecycle hooks never await publication. One callback at a time; timers
      // neither keep Pi alive nor run after settlement/session replacement.
      const schedule = (delay: number) => {
        clearTimeout(timer);
        timer = setTimeout(publish, delay);
        timer.unref?.();
      };
      const publishNow = () => schedule(0);
      const publish = async () => {
        if (active !== current || retired) return;
        timer = undefined;
        // While resolving or recovering, title updates are folded into the next
        // report. Only a healthy renewal timer may be brought forward.
        current.publishNow = undefined;
        try {
          current.store ??=
            options.store?.() ?? new ActivityFiles(getAgentDir());
          const store = current.store;
          if (!current.record) {
            const sessionScope = hash(ctx.sessionManager.getSessionDir());
            const resolving = options.canonical
              ? options.canonical(cwdAtStart, current.abort.signal)
              : resolveWorkspaceAsync(cwdAtStart, current.abort.signal).then(
                  ({ root, cwd }) => {
                    if (privateWorkspace(root) || stateHomeInside(root))
                      throw new Error("private-workspace");
                    return realpathSync(cwd);
                  },
                );
            const cwd =
              typeof resolving === "string" ? resolving : await resolving;
            if (active !== current || retired) return;
            store.retireDead(now());
            current.record = {
              schema: "cadence-pi-activity/1",
              instance,
              activity: current.id,
              scope: store.scope,
              sessionScope,
              process: selfMark(),
              cwd,
              sessionId,
              leaf: null,
              startedAt,
              renewedAt: now(),
            };
          }
          if (ctx.sessionManager.getSessionId() !== sessionId) return stop();
          const record = current.record;
          record.leaf = ctx.sessionManager.getLeafId();
          const title = normalizeActivityTitle(
            ctx.sessionManager.getSessionName?.() ?? current.title,
          );
          if (title) record.title = title;
          else delete record.title;
          record.renewedAt = now();
          current.saved = store.publish(record, current.saved);
          current.publishNow = publishNow;
        } catch (error) {
          if (
            current.record &&
            error instanceof ContractError &&
            error.code === "conflict"
          ) {
            // Never adopt a changed destination, even after a lost write receipt.
            // Keep the turn fenced against duplicate starts until settlement.
            current.saved = undefined;
            return;
          }
          // Retry observation at the renewal cadence, never the Pi work.
        }
        if (active === current && !retired) schedule(ACTIVITY_RENEW_MS);
      };
      publishNow();
    } catch {
      /* Metadata is optional; no error escapes into Pi. */
    }
  });
  // agent_end is deliberately NOT a settlement signal.
  pi.on("agent_settled", (_event, ctx) => {
    if (!active || retired) return;
    try {
      if (active.sessionId === ctx.sessionManager.getSessionId()) stop();
    } catch {
      // An invalidated public context cannot fail Pi's final notification.
      // Preserve uncertain metadata but never keep renewing an idle report.
      stop(false);
    }
  });
  pi.on("session_shutdown", () => {
    retired = true;
    stop();
  });
  return {
    notifyTitle(sessionId: string, title: string) {
      if (retired || !active || active.sessionId !== sessionId) return;
      const clean = normalizeActivityTitle(title);
      if (!clean || active.title === clean) return;
      active.title = clean;
      active.publishNow?.();
    },
  };
}
