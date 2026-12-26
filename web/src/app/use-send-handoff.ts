import { useLayoutEffect, useMemo, useRef } from "react";
import type { ExecutionPreparation } from "../../../src/service/contracts/gateway.ts";
import type { ConversationLocation } from "../../../src/service/contracts/models.ts";
import type { PreparationProgress } from "../client/conversation-send";
import type { ObservationAccess, WorkspaceObserver } from "../client/observer";
import type { ViewLifetime } from "../client/view-lifetime";
import type { ViewerTicket } from "../components/workspace/ChatWorkspace";

export type PrepareProject = (
  purpose: ExecutionPreparation,
  signal: AbortSignal,
  location?: ConversationLocation,
  progress?: PreparationProgress,
) => Promise<string>;

/** A Send may wait for its own newly committed attachment, but never borrow
 * an unrelated navigation's allocation or reactivate an abandoned command. */
export function useSendHandoff({
  onPrepareExecution,
  access,
  ticket,
  viewCurrent,
  actions,
  actionId,
  navigation,
  mounted,
  lifetime,
  handoffs,
  setHandoffs,
  markPrepared,
  reconnect,
  whenReady,
}: {
  onPrepareExecution?: PrepareProject;
  access: ObservationAccess;
  ticket: ViewerTicket;
  viewCurrent(): boolean;
  actions: ViewLifetime;
  actionId: Parameters<ViewLifetime["current"]>[0];
  navigation: { readonly current: number };
  mounted: { readonly current: boolean };
  lifetime: ViewLifetime;
  handoffs: number;
  setHandoffs(update: (count: number) => number): void;
  markPrepared(epoch: string): void;
  reconnect(): number;
  whenReady: WorkspaceObserver["whenReady"];
}) {
  const renderedSignal = ticket.allocation;
  // Only the explicit operation that requested a new observation may receive
  // its committed action ticket. Older handlers retain their original signal.
  const claim = useRef<{
    epoch: string;
    previous?: AbortSignal;
    accept(ticket: ViewerTicket): void;
  }>(undefined);
  useLayoutEffect(() => {
    const request = claim.current;
    if (
      request &&
      request.epoch === ticket.epoch &&
      request.previous !== ticket.allocation &&
      ticket.current()
    )
      request.accept(ticket);
  }, [ticket]);

  const prepared = useRef(markPrepared);
  useLayoutEffect(() => {
    prepared.current = markPrepared;
  }, [markPrepared]);
  return useMemo(
    () =>
      onPrepareExecution
        ? async (
            signal: AbortSignal,
            location?: ConversationLocation,
            progress?: PreparationProgress,
          ) => {
            access.check();
            if (
              signal.aborted ||
              !viewCurrent() ||
              !actions.current(actionId) ||
              renderedSignal?.aborted ||
              handoffs ||
              claim.current
            )
              throw new Error("stale");
            const selected = navigation.current;
            const confirm = prepared.current;
            const departed = () =>
              signal.aborted ||
              !mounted.current ||
              navigation.current !== selected;
            lifetime.depart();
            setHandoffs((count) => count + 1);
            try {
              const epoch = await onPrepareExecution(
                "send",
                signal,
                location,
                progress,
              );
              access.check();
              if (departed()) throw access.waitError(signal, "stale");
              confirm(epoch);
              const observation = reconnect();
              await whenReady(epoch, signal, observation);
              access.check();
              if (departed()) throw access.waitError(signal, "stale");
              // whenReady observes service data, not a React commit. Release
              // the handoff in finally and wait within the same caller deadline.
              return new Promise<ViewerTicket>((resolve, reject) => {
                const clear = () => {
                  claim.current = undefined;
                  signal.removeEventListener("abort", stop);
                  access.signal.removeEventListener("abort", stop);
                };
                const stop = () => {
                  clear();
                  reject(access.waitError(signal, "stale"));
                };
                signal.addEventListener("abort", stop, { once: true });
                access.signal.addEventListener("abort", stop, { once: true });
                claim.current = {
                  epoch,
                  previous: renderedSignal,
                  accept(next) {
                    clear();
                    resolve(next);
                  },
                };
              }).then(async (next) => {
                // Pin the committed allocation through the final observer check.
                if (departed() || !next.current())
                  throw access.waitError(signal, "stale");
                await whenReady(epoch, signal, observation);
                if (departed() || !next.current())
                  throw access.waitError(signal, "stale");
                return next;
              });
            } finally {
              setHandoffs((count) => count - 1);
            }
          }
        : undefined,
    [
      onPrepareExecution,
      setHandoffs,
      access,
      viewCurrent,
      actions,
      actionId,
      renderedSignal,
      handoffs,
      navigation,
      mounted,
      lifetime,
      reconnect,
      whenReady,
    ],
  );
}
