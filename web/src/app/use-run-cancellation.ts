import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ActiveRuns } from "../../../src/service-contract.ts";
import type { BrowserClient } from "../client/browser";
import { type CommandObservation, mergeObservation } from "../client/receipts";
import { useT } from "../i18n/locale";

/** An old button may consult the latest roster to disqualify its run, never
 * to borrow the next viewer's grant. Receipts survive view changes. */
export function useRunCancellation({
  client,
  roster,
  mounted,
  allocated,
  viewCurrent,
  refresh,
}: {
  client: BrowserClient["client"];
  roster?: ActiveRuns;
  mounted: { readonly current: boolean };
  allocated(epoch: string): boolean;
  viewCurrent(): boolean;
  refresh(): void;
}) {
  const { t } = useT();
  const [receipts, setReceipts] = useState<CommandObservation[]>([]);
  const [canceling, setCanceling] = useState(() => new Set<string>());
  // Lock synchronously, before React has committed the disabled button.
  const pending = useRef(canceling);
  const setReceipt = useCallback(
    (value: CommandObservation) => {
      if (!mounted.current) return;
      setReceipts((previous) => {
        const index = previous.findIndex(
          (item) => item.commandId === value.commandId,
        );
        if (index < 0) return [...previous, value];
        return previous.map((item, i) =>
          i === index ? mergeObservation(item, value) : item,
        );
      });
    },
    [mounted],
  );
  const latestRoster = useRef(roster);
  useLayoutEffect(() => {
    latestRoster.current = roster;
  }, [roster]);
  const cancel = useCallback(
    (runId: string) => {
      const original =
        roster?.status === "complete"
          ? roster.runs.find((run) => run.runId === runId)
          : undefined;
      const latest = latestRoster.current;
      if (
        !original ||
        !allocated(original.epoch) ||
        latest?.status !== "complete" ||
        latest.epoch !== original.epoch ||
        !latest.runs.some(
          (run) =>
            run.runId === runId &&
            run.taskId === original.taskId &&
            run.operationId === original.operationId &&
            run.epoch === original.epoch,
        ) ||
        pending.current.has(runId)
      )
        return;
      const commandId = crypto.randomUUID();
      pending.current = new Set(pending.current).add(runId);
      setCanceling(pending.current);
      setReceipt({ commandId, error: t("Stopping…") });
      void client
        .cancel({ commandId, epoch: original.epoch, runId })
        .then((reply) => {
          if (reply.kind === "error")
            console.warn("[cadence] cancel failed:", reply.error);
          setReceipt(
            reply.kind === "ok"
              ? { commandId, receipt: reply.value }
              : { commandId, error: t("Cancel status unconfirmed.") },
          );
          if (reply.kind === "ok" && viewCurrent()) refresh();
        })
        .catch(() => {
          console.warn("[cadence] cancel uncertain:", { commandId, runId });
          setReceipt({ commandId, error: t("Cancel status unconfirmed.") });
        })
        .finally(() => {
          // Lock the in-flight request only. Another click after a refusal or
          // lost reply is explicit; never automatically retry.
          if (!mounted.current) return;
          const next = new Set(pending.current);
          next.delete(runId);
          pending.current = next;
          setCanceling(next);
        });
    },
    [client, roster, allocated, mounted, refresh, setReceipt, t, viewCurrent],
  );
  return { receipts, setReceipt, canceling, cancel };
}
