/** Pure catalog filtering, Pi-style fuzzy search, distinct-name display,
 * grouping, thinking-level fallback, and localStorage recent-model helpers
 * for `ModelPicker` and `WorkflowRoleModels`. */
import { nearestSelectableThinkingLevel } from "../../../../src/service-contract.ts";
import type { MessageKey } from "../../i18n/locale";
import type {
  ModelAuthSource,
  ModelCandidate,
  ModelCatalog,
  ModelSelector,
} from "../../types";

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

/** Unambiguous auth-type labels: `api_key` and `config` both represent API-key
 * configurations, and `oauth` is labeled "OAuth" so it never reads as a login button. */
export const AUTH_SOURCE_LABELS: Record<ModelAuthSource, MessageKey> = {
  oauth: "OAuth",
  api_key: "API key",
  config: "API key",
  environment: "Env",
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

export const favoriteKey = (
  entry: Pick<ModelCandidate, "provider" | "model">,
) => `${entry.provider}/${entry.model}`;

export const hasThinkingChoices = (entry: ModelCandidate) =>
  entry.thinking.length > 1;

const splitLabelTokens = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Mirrors Pi CLI's `getDistinctModelName`: returns `name` only when it adds
 * words not already restated by the model ID (e.g. "Kimi K3.2 Flash" for
 * "k3.2-flash", while omitting "LocalModel" for "LocalModel"). */
export function distinctModelName(
  entry: Pick<ModelCandidate, "model" | "name">,
): string | undefined {
  const name = entry.name?.trim();
  if (!name) return undefined;
  const idWords = splitLabelTokens(entry.model);
  const idTokens = new Set(idWords);
  const compactId = idWords.join("");
  const isCovered = (word: string) =>
    idTokens.has(word) || (word.length > 1 && compactId.includes(word));
  return splitLabelTokens(name).every(isCovered) ? undefined : name;
}

const RANK_SEARCH_PENALTY = 5;

function searchText(entry: ModelCandidate): string {
  const name = entry.name ? ` ${entry.name}` : "";
  const label = entry.label ? ` ${entry.label}` : "";
  const api = entry.api ? ` ${entry.api}` : "";
  return `${entry.provider} ${entry.provider}/${entry.model} ${entry.model}${name}${label}${api}`.toLowerCase();
}

function tokenFuzzyScore(token: string, target: string): number | null {
  const direct = target.indexOf(token);
  if (direct >= 0) {
    const boundary = direct === 0 || /[\s/_.:-]/.test(target[direct - 1] ?? "");
    return direct * 0.5 + (boundary ? 0 : 4);
  }
  let pos = 0;
  let score = 0;
  let prev = -1;
  for (let i = 0; i < token.length; i++) {
    const found = target.indexOf(token[i], pos);
    if (found < 0) return null;
    const gap = prev < 0 ? found : found - prev - 1;
    const boundary = found === 0 || /[\s/_.:-]/.test(target[found - 1] ?? "");
    score += gap === 0 ? 0 : boundary ? 1 : 3 + Math.min(gap, 12);
    prev = found;
    pos = found + 1;
  }
  return score + 10;
}

/** Lower score = better match; `null` = does not match query. */
export function scoreModelSearch(
  entry: ModelCandidate,
  normalizedQuery: string,
): number | null {
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const text = searchText(entry);
  let total = (entry.rank ?? 0) * RANK_SEARCH_PENALTY;
  for (const token of tokens) {
    const score = tokenFuzzyScore(token, text);
    if (score === null) return null;
    total += score;
  }
  if (entry.eligibility !== "candidate") total += 1000;
  return total;
}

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
  "entries" | "status" | "withheld" | "sdk"
>;

/** Filter catalog entries using Pi-style fuzzy search, intersect recent keys
 * with live eligible candidates when unfiltered, apply Pi `scoped-models`
 * (or fallback favorites) scope, and group entries by provider. */
export function groupCatalogModels(
  catalog: ModelCatalogView | undefined,
  trimmedFilter: string,
  recentKeys: readonly string[],
  options?: {
    scope?: "all" | "scoped" | "favorites";
    favorites?: readonly string[];
    current?: ModelSelector | null;
  },
): {
  recentEntries: ModelCandidate[];
  groups: [string, ModelCandidate[]][];
} {
  const all = catalog?.entries ?? [];
  const hasPiScoped = all.some(
    (entry) => entry.eligibility === "candidate" && entry.scoped,
  );
  const favSet =
    options?.favorites && options.favorites.length > 0
      ? new Set(options.favorites)
      : null;
  const scoped =
    options?.scope === "scoped" && hasPiScoped
      ? all.filter(
          (entry) =>
            entry.scoped === true || sameModel(entry, options.current ?? null),
        )
      : (options?.scope === "favorites" || options?.scope === "scoped") &&
          favSet
        ? all.filter(
            (entry) =>
              favSet.has(favoriteKey(entry)) ||
              sameModel(entry, options.current ?? null),
          )
        : all;

  let ordered: ModelCandidate[];
  if (trimmedFilter) {
    const scored: { entry: ModelCandidate; score: number }[] = [];
    for (const entry of scoped) {
      const score = scoreModelSearch(entry, trimmedFilter);
      if (score !== null) scored.push({ entry, score });
    }
    scored.sort(
      (a, b) =>
        a.score - b.score ||
        a.entry.provider.localeCompare(b.entry.provider) ||
        a.entry.model.localeCompare(b.entry.model),
    );
    ordered = scored.map((item) => item.entry);
  } else {
    ordered = [
      ...scoped.filter((e) => e.eligibility === "candidate"),
      ...scoped.filter((e) => e.eligibility !== "candidate"),
    ];
  }

  // Pin recently used models when unfiltered in full view (skipped in compact scoped view).
  const recent: ModelCandidate[] = [];
  if (
    !trimmedFilter &&
    options?.scope !== "scoped" &&
    options?.scope !== "favorites" &&
    recentKeys.length > 0 &&
    all.length > 3
  ) {
    const byKey = new Map(all.map((entry) => [entryKey(entry), entry]));
    for (const k of recentKeys) {
      const hit = byKey.get(k);
      if (hit && hit.eligibility === "candidate") recent.push(hit);
    }
  }
  const map = new Map<string, ModelCandidate[]>();
  for (const entry of ordered) {
    let bucket = map.get(entry.provider);
    if (!bucket) {
      bucket = [];
      map.set(entry.provider, bucket);
    }
    bucket.push(entry);
  }
  return { recentEntries: recent, groups: [...map] };
}
