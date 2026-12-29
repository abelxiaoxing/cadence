import { useLayoutEffect, useMemo, useState } from "react";
import type { CommandObservation } from "../../client/receipts";
import { describeError, useT } from "../../i18n/locale";
import type { ReceiptLookup, ServiceClient } from "../../types";
export function ReceiptPanel({
  client,
  value,
  onChange,
}: {
  client: ServiceClient;
  value: CommandObservation;
  onChange: (r: CommandObservation) => void;
}) {
  const { t, tx } = useT();
  const target = useMemo(
    () => ({
      client,
      commandId: value.commandId,
      pending: null as AbortController | null,
    }),
    [client, value.commandId],
  );
  const [read, setRead] = useState<"idle" | "busy" | "failed">("idle");
  useLayoutEffect(() => {
    setRead("idle");
    return () => {
      target.pending?.abort();
    };
  }, [target]);

  const refresh = async () => {
    if (target.pending) return;
    const request = new AbortController();
    target.pending = request;
    setRead("busy");
    let lookup: ReceiptLookup;
    try {
      lookup = await target.client.receipt(target.commandId, request.signal);
    } catch {
      if (!request.signal.aborted) setRead("failed");
      return;
    } finally {
      if (target.pending === request) target.pending = null;
    }
    if (request.signal.aborted) return;
    setRead("idle");
    onChange({ commandId: target.commandId, lookup });
  };
  const receipt =
    value.receipt ??
    (value.lookup?.status === "found" ? value.lookup.receipt : undefined);
  return (
    <section className="receipt" aria-label={t("Command receipt")}>
      <h3>{t("Command receipt")}</h3>
      <code>{value.commandId}</code>
      {value.error && <p role="alert">{tx(value.error)}</p>}
      {receipt && (
        <dl>
          <dt>{t("Request")}</dt>
          <dd>{tx(receipt.admission)}</dd>
          <dt>{t("Execution")}</dt>
          <dd>
            {receipt.execution ? tx(receipt.execution) : t("not settled")}
          </dd>
          <dt>{t("Publication")}</dt>
          <dd>{tx(receipt.publication)}</dd>
          <dt>{t("Run")}</dt>
          <dd>{receipt.runId ?? t("metadata action")}</dd>
        </dl>
      )}
      {value.lookup && value.lookup.status !== "found" && (
        <p>{tx(value.lookup.status)}</p>
      )}
      {read === "failed" && (
        <p role="alert">{describeError(t, "receipt-inconclusive")}</p>
      )}
      <button type="button" disabled={read === "busy"} onClick={refresh}>
        {t("Read receipt again")}
      </button>
    </section>
  );
}
