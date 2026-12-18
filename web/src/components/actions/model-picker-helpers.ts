/** Pure catalog filtering, grouping, thinking-level fallback, and localStorage
 * recent-model helpers for `ModelPicker`. */
import { nearestSelectableThinkingLevel } from "../../../../src/service-contract.ts";
import type { MessageKey } from "../../i18n/locale";
import type { ModelCandidate, ModelCatalog, ModelSelector } from "../../types";

export type Level = ModelSelector["thinking"];

export const LEVEL_LABELS: Record<Level, MessageKey> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export const MODEL_ERRORS: Record<string, MessageKey> = {
  conflict:
    "A reply or workflow is still running here; switch models after it finishes.",
  stale: "The model list changed; choose again from the current list.",
  "auth-unavailable":
    "This model's credentials are unavailable; check auth.json or the provider's API key.",
  "unsupported-context": "This model or thinking level is not supported.",
  uncertain:
    "The choice was not confirmed; check the current model before choosing again.",
};

export const sameSelector = (a: ModelSelector, b: ModelSelector) =>
  a.provider === b.provider &&
  a.model === b.model &&
  a.api === b.api &&
  a.thinking === b.thinking;

export const sameModel = (entry: ModelCandidate, model: ModelSelector | null) =>
  !!model &&
  entry.provider === model.provider &&
  entry.model === model.model &&
  entry.api === model.api;

export const entryKey = (entry: ModelCandidate) =>
  `${entry.provider}/${entry.model}/${entry.api ?? ""}`;

export const hasThinkingChoices = (entry: ModelCandidate) =>
  entry.thinking.length > 1;

const RECENT_MODELS_KEY = "cadence:recent-models";
const RECENT_MODELS_LIMIT = 5;

export function readRecentModelKeys(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_MODELS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((v): v is string => typeof v === "string")
          .slice(0, RECENT_MODELS_LIMIT)
      : [];
  } catch {
    return [];
  }
}

export function rememberRecentModelKey(key: string): string[] {
  const next = [key, ...readRecentModelKeys().filter((k) => k !== key)].slice(
    0,
    RECENT_MODELS_LIMIT,
  );
  try {
    localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next));
  } catch {
    /* Storage optional. */
  }
  return next;
}

/** The offered level closest to the wanted one (the lower one on a tie). */
export function nearestLevel(entry: ModelCandidate, wanted: Level): Level {
  return (nearestSelectableThinkingLevel(entry.thinking, wanted) ??
    wanted) as Level;
}

export type ModelCatalogView = Pick<
  ModelCatalog,
  "entries" | "status" | "withheld"
>;

/** Filter catalog entries by search term, intersect recent keys with live
 * eligible candidates when unfiltered, and group entries by provider. */
export function groupCatalogModels(
  catalog: ModelCatalogView | undefined,
  trimmedFilter: string,
  recentKeys: readonly string[],
): {
  recentEntries: ModelCandidate[];
  groups: [string, ModelCandidate[]][];
} {
  const all = catalog?.entries ?? [];
  const filtered = trimmedFilter
    ? all.filter((entry) =>
        `${entry.provider}/${entry.model}/${entry.api ?? ""}`
          .toLowerCase()
          .includes(trimmedFilter),
      )
    : all;
  // Pin recently used models (strictly intersected with current catalog) when unfiltered.
  const recent: ModelCandidate[] = [];
  if (!trimmedFilter && recentKeys.length > 0 && all.length > 3) {
    const byKey = new Map(all.map((entry) => [entryKey(entry), entry]));
    for (const k of recentKeys) {
      const hit = byKey.get(k);
      if (hit && hit.eligibility === "candidate") recent.push(hit);
    }
  }
  const map = new Map<string, ModelCandidate[]>();
  for (const entry of filtered) {
    let bucket = map.get(entry.provider);
    if (!bucket) {
      bucket = [];
      map.set(entry.provider, bucket);
    }
    bucket.push(entry);
  }
  return { recentEntries: recent, groups: [...map] };
}
