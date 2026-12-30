import { useEffect, useState } from "react";
import { formatCompactDuration } from "../../../../../src/compact-duration.ts";
import {
  type ModelActivity,
  modelActivityLabel,
} from "../../../../../src/worker-public.ts";
import { cacheMetrics } from "../../../client/cache-usage";
import { contextPercent } from "../../../client/context-usage";
import { useT } from "../../../i18n/locale";

/** A local display clock only, mounted while inspecting a live request. */
function RequestAge({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time>{formatCompactDuration(Math.max(0, now - startedAt))}</time>;
}

export function RequestDiagnostics({
  request,
  live,
}: {
  request: ModelActivity;
  live: boolean;
}) {
  const { t, tx } = useT();
  const [open, setOpen] = useState(false);
  const m = request.metrics;
  if (!m) return null;
  const active = live && request.phase !== "ended";
  const cache =
    m.input !== undefined &&
    m.cacheRead !== undefined &&
    m.cacheWrite !== undefined
      ? cacheMetrics({ input: m.input, read: m.cacheRead, write: m.cacheWrite })
      : undefined;
  const total = cache && cache.totalInput > 0 ? cache.totalInput : undefined;
  const size = total ?? m.estimatedTokens;
  const duration = (ms?: number) => formatCompactDuration(ms, "timeline");
  const failure =
    m.failure &&
    {
      aborted: t("Request canceled"),
      length: t("Output limit"),
      auth: t("Authentication failed"),
      "rate-limit": t("Rate limited"),
      server: t("Provider error"),
      request: t("Request rejected"),
      timeout: t("Request timeout"),
      context: t("Context limit"),
      error: t("Request error"),
    }[m.failure];
  return (
    <details
      className="request-diagnostics msg-context"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {t("Request diagnostics · #{number}", { number: request.sequence })}
      </summary>
      <dl>
        <dt>{t("Request phase")}</dt>
        <dd>
          {failure ??
            (active ? modelActivityLabel(request, tx) : t("Observation ended"))}
          {" · "}
          {active && open ? (
            <RequestAge key={request.sequence} startedAt={request.startedAt} />
          ) : (
            duration(m.responseMs)
          )}
          {m.httpStatus !== undefined && ` · HTTP ${m.httpStatus}`}
          {m.retry !== undefined &&
            ` · ${t("Retries: {count}", { count: m.retry })}`}
        </dd>
        <dt>{t("Request timing")}</dt>
        <dd>
          {t("Turn preparation {turn} · context {context} · images {images}", {
            turn: duration(m.prepareMs),
            context: duration(m.contextMs),
            images: duration(m.imageMs),
          })}
        </dd>
        <dt>{t("From stream start")}</dt>
        <dd>
          {t(
            "Payload {payload} · first provider event {event} · first text {text}",
            {
              payload: duration(m.payloadMs),
              event: duration(m.firstEventMs),
              text: duration(m.firstTextMs),
            },
          )}
        </dd>
        <dt>
          {total === undefined
            ? t("Estimated input / window")
            : t("Input / window")}
        </dt>
        <dd>
          {size ?? "—"} / {m.contextWindow ?? "—"}
          {size !== undefined &&
            !!m.contextWindow &&
            ` · ${contextPercent(size, m.contextWindow)}%`}
          {total !== undefined &&
            m.estimatedTokens !== undefined &&
            ` · ${t("Pi estimate: {tokens}", { tokens: m.estimatedTokens })}`}
        </dd>
        <dt>{t("Request contents")}</dt>
        <dd>
          {t("{messages} messages · {calls} tool calls · {bytes} B tool text", {
            messages: m.messages ?? "—",
            calls: m.toolCalls ?? "—",
            bytes: m.toolTextBytes ?? "—",
          })}
          {m.toolMs !== undefined &&
            ` · ${t("Tools (sum): {duration}", { duration: duration(m.toolMs) })}`}
        </dd>
        <dt>{t("Tool images")}</dt>
        <dd>
          {m.toolImages ?? "—"}
          {m.imageLimit !== undefined && ` / ${m.imageLimit}`}
          {m.historyImages !== undefined &&
            ` · ${t("{history} historical, {other} current omitted", { history: m.historyImages, other: m.omittedImages ?? "—" })}`}
          {m.imageBytes !== undefined &&
            ` · ${t("All images: {bytes} B base64", { bytes: m.imageBytes })}`}
        </dd>
        {m.compactions !== undefined && (
          <>
            <dt>{t("Auto-compactions")}</dt>
            <dd>
              {m.compactions}
              {m.compactions > 0 &&
                ` · ${t("Last: {before} → {after} estimated tokens", { before: m.beforeTokens ?? "—", after: m.afterTokens ?? "—" })}`}
            </dd>
          </>
        )}
        <dt>{t("Reported tokens")}</dt>
        <dd>
          {t(
            "Uncached input {input} · output {output} · cache read {read} / write {write}",
            {
              input: m.input ?? "—",
              output: m.output ?? "—",
              read: m.cacheRead ?? "—",
              write: m.cacheWrite ?? "—",
            },
          )}
          {cache &&
            (cache.read > 0 || cache.write > 0) &&
            ` · ${t("Cache hit")} ${(cache.hitRate * 100).toFixed(1)}%`}
        </dd>
        {m.billedUsd !== undefined && (
          <>
            <dt>{t("Provider bill")}</dt>
            <dd>USD {m.billedUsd}</dd>
          </>
        )}
      </dl>
      <p>
        {t(
          "— Not observed. First event includes transport time, not just model processing.",
        )}
      </p>
    </details>
  );
}
