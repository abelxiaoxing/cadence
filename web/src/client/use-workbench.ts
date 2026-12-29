import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  decodeWorkbenchRead,
  type WorkbenchRead,
  type WorkbenchResult,
} from "../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import { publicError } from "../../../src/service-contract.ts";
import { observationRetryMs, refusedAccess } from "./observation-read";
import type { ObservationAccess } from "./observer";
import { onPageVisible, pageHidden } from "./visibility";
import { watchRun } from "./workflow-observation";

/** Readonly polling only; never replays a command after loss, navigation or reconnect. */
export function useWorkbench(
  client: Pick<ServiceClient, "workbenchRead">,
  request: WorkbenchRead | null,
  interval = 0,
  access?: ObservationAccess,
  attachmentVersion: number | string = 0,
  allocation?: AbortSignal,
) {
  const key = JSON.stringify(request);
  const scope = useMemo(
    () => ({ client, key, attachmentVersion, access, allocation }),
    [client, key, attachmentVersion, access, allocation],
  );
  const latest = useRef(scope);
  latest.current = scope;
  // A shorter cadence (notably a lost stream) wakes a sleeping poll. Never
  // abort or enqueue another read if the current one is still in flight.
  const cadence = useRef(interval);
  const wakeSleeping = useRef<() => void>(undefined);
  useEffect(() => {
    const previous = cadence.current;
    cadence.current = interval;
    if (interval > 0 && interval < previous) wakeSleeping.current?.();
  }, [interval]);
  const polling = interval > 0;
  const [revision, setRevision] = useState(0);
  const next = useRef(0);
  const refreshRun = useRef<() => void>(undefined);
  const retire = useRef<() => void>(undefined);
  const nudgeRun = useRef<() => void>(undefined);
  const [state, setState] = useState<{
    scope: typeof scope;
    revision: number;
    value?: WorkbenchResult;
    serialized?: string;
    error?: string;
  }>();
  useEffect(() => {
    if (key === "null" || access?.signal.aborted || allocation?.aborted) return;
    const read = JSON.parse(key) as WorkbenchRead;
    if (
      read.kind === "workflow" &&
      read.before === undefined &&
      polling &&
      !access &&
      !allocation
    ) {
      const publish = () => {
        const snapshot = sub.snapshot();
        if (!snapshot || scope !== latest.current) return;
        const { run, error } = snapshot;
        setState({
          scope,
          revision,
          error,
          value: run
            ? {
                kind: "workflow",
                commandId: null,
                response: { type: "run", run },
              }
            : undefined,
        });
      };
      const sub = watchRun(client, read.id, publish);
      refreshRun.current = sub.refresh;
      publish();
      return () => {
        refreshRun.current = undefined;
        sub.release();
      };
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paused = false;
    let inFlight = false;
    let queued = false;
    const stop = () => {
      abort.abort();
      paused = false;
      queued = false;
      clearTimeout(timer);
    };
    retire.current = stop;
    const unsubscribe = access?.subscribe(stop);
    allocation?.addEventListener("abort", stop);
    const load = async () => {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      clearTimeout(timer);
      timer = undefined;
      let reply: Awaited<ReturnType<typeof client.workbenchRead>>;
      try {
        reply = await client
          .workbenchRead(decodeWorkbenchRead(JSON.parse(key)), abort.signal)
          .catch(() => ({
            kind: "error" as const,
            error: publicError("unavailable"),
          }));
      } finally {
        inFlight = false;
      }
      if (
        abort.signal.aborted ||
        latest.current !== scope ||
        next.current !== revision
      )
        return;
      if (reply.kind === "error" && access && refusedAccess(reply.error.code)) {
        access.refuse("viewer", reply.error.code);
        return;
      }
      setState((previous) => {
        if (reply.kind === "ok") {
          const serialized = JSON.stringify(reply.value);
          if (
            previous?.scope === scope &&
            previous.revision === revision &&
            previous.error === undefined &&
            previous.serialized === serialized
          )
            return previous;
          return { scope, revision, value: reply.value, serialized };
        }
        const value =
          previous?.scope === scope &&
          !refusedAccess(reply.error.code) &&
          reply.error.code !== "stale"
            ? previous.value
            : undefined;
        const serialized =
          previous?.scope === scope ? previous.serialized : undefined;
        if (
          previous?.scope === scope &&
          previous.revision === revision &&
          previous.error === reply.error.code &&
          previous.value === value
        )
          return previous;
        return {
          scope,
          revision,
          value,
          serialized,
          error: reply.error.code,
        };
      });
      if (queued && !abort.signal.aborted) {
        queued = false;
        void load();
        return;
      }
      const delay = polling
        ? cadence.current
        : access && reply.kind === "error"
          ? observationRetryMs
          : 0;
      if (delay) {
        if (pageHidden()) paused = true;
        else timer = setTimeout(() => void load(), delay);
      }
    };
    nudgeRun.current = () => {
      if (abort.signal.aborted || latest.current !== scope) return;
      if (pageHidden()) {
        paused = true;
        return;
      }
      paused = false;
      void load();
    };
    wakeSleeping.current = () => {
      if (
        timer === undefined ||
        abort.signal.aborted ||
        latest.current !== scope
      )
        return;
      clearTimeout(timer);
      timer = undefined;
      if (pageHidden()) paused = true;
      else void load();
    };
    const unsubscribeVisible = onPageVisible(() => {
      if (!paused || abort.signal.aborted) return;
      paused = false;
      void load();
    });
    void load();
    return () => {
      nudgeRun.current = undefined;
      wakeSleeping.current = undefined;
      unsubscribeVisible();
      allocation?.removeEventListener("abort", stop);
      unsubscribe?.();
      stop();
    };
  }, [client, key, revision, polling, access, scope, allocation]);
  const refresh = useCallback(() => {
    if (latest.current !== scope || access?.signal.aborted) return;
    if (refreshRun.current) return refreshRun.current();
    retire.current?.();
    setRevision(++next.current);
  }, [scope, access]);
  /** Quiet event-driven refresh: re-reads immediately without bumping revision
   * or flashing `loading: true`. */
  const nudge = useCallback(() => {
    if (latest.current !== scope || access?.signal.aborted) return;
    if (refreshRun.current) return refreshRun.current();
    nudgeRun.current?.();
  }, [scope, access]);
  const sameAttachment =
    !access?.signal.aborted && !allocation?.aborted && state?.scope === scope;
  return {
    ...(sameAttachment ? state : {}),
    // Retained display data is not a settled initial/explicit observation.
    loading: key !== "null" && (!sameAttachment || state.revision !== revision),
    refresh,
    nudge,
  };
}
export function cadenceInput(
  value: string,
  selected: "chat" | "cadence",
): { mode: "chat" | "cadence"; text: string } {
  // Only the slash command: a bare "cadence ..." sentence would otherwise turn
  // on persistent Cadence mode for the whole conversation.
  const prefix = /^\/cadence(?:\s+|$)/.exec(value.trimStart());
  return prefix
    ? { mode: "cadence", text: value.trimStart().slice(prefix[0].length) }
    : { mode: selected, text: value };
}
