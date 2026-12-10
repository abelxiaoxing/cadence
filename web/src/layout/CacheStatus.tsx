/* Adapted from pi-web-ui web/src/components/BarItem.tsx @ 29bd28df: the
 * statusbar's cache-hit item. MIT (c) 2026 xing-shuyin.
 * Cadence: one observation the open conversation already holds; no layout
 * editing, context menu or custom label. */
import { FiDatabase } from "react-icons/fi";
import type { ChatCache } from "../../../src/service/contracts/workbench.ts";
import { cacheMetrics } from "../client/cache-usage";
import { formatTokens } from "../client/context-usage";
import { useT } from "../i18n/locale";

/** The share of the open session's input tokens read from the provider's
 * prompt cache. Until its usage records state input tokens there is no item. */
export function CacheStatus({ cache }: { cache?: ChatCache }) {
  const { t } = useT();
  const metrics = cache ? cacheMetrics(cache) : undefined;
  const known = metrics && metrics.totalInput > 0 ? metrics : undefined;
  // No records, or totals of nothing: no item, never 0% or a dash.
  if (!known) return null;
  const rate = `${(known.hitRate * 100).toFixed(1)}%`;
  const tone =
    known.hitRate >= 0.7 ? " ok" : known.hitRate >= 0.4 ? " mid" : " warn";
  const tip = `${t(
    "Cache hit: {rate} · read {read} · write {write} · miss {miss} (of {input} input tokens)",
    {
      rate,
      read: formatTokens(known.read),
      write: formatTokens(known.write),
      miss: formatTokens(known.miss),
      input: formatTokens(known.totalInput),
    },
  )} ${t("Summed over every usage record of this session, across every path.")}`;
  return (
    <span className="status-item status-cache" title={tip}>
      <span className="bar-item-icon" aria-hidden="true">
        <FiDatabase />
      </span>
      <span className="bar-item-text">
        <span className="visually-hidden">{t("Cache hit")} </span>
        <b className={`cache-pct${tone}`}>{rate}</b>
      </span>
    </span>
  );
}
