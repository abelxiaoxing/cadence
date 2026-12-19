/** Progressive in-turn keyword highlight using the native CSS Custom Highlight
 * API (`CSS.highlights`), without mutating Markdown/code HAST trees. */
import { revealCodeMatch } from "../components/rich/Markdown";

export const SEARCH_HIGHLIGHT_NAME = "cadence-search";
const MAX_HIGHLIGHT_RANGES = 64;

interface CustomHighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

function getHighlightRegistry(): CustomHighlightRegistry | null {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return null;
  const reg = (CSS as unknown as { highlights?: CustomHighlightRegistry })
    .highlights;
  if (!reg || typeof reg.set !== "function" || typeof reg.delete !== "function")
    return null;
  if (typeof (globalThis as { Highlight?: unknown }).Highlight !== "function")
    return null;
  return reg;
}

/** Collect case-insensitive text `Range` matches inside `root`, skipping
 * chrome elements (`[data-field-chrome]`). */
export function collectSearchRanges(
  root: HTMLElement,
  query: string,
  limit = MAX_HIGHLIGHT_RANGES,
): Range[] {
  const needle = query.trim().toLowerCase();
  if (!needle || typeof document === "undefined") return [];
  if (typeof document.createTreeWalker !== "function") return [];
  const doc = root.ownerDocument;
  if (!doc || typeof doc.createRange !== "function") return [];

  const ranges: Range[] = [];
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  let node = walker.nextNode();
  while (node && ranges.length < limit) {
    const parent = node.parentElement;
    if (
      parent &&
      !parent.closest("[data-field-chrome], .visually-hidden, .sr-only")
    ) {
      const value = node.nodeValue ?? "";
      const lower = value.toLowerCase();
      let from = 0;
      while (ranges.length < limit) {
        const at = lower.indexOf(needle, from);
        if (at < 0) break;
        const range = doc.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        ranges.push(range);
        from = at + needle.length;
      }
    }
    node = walker.nextNode();
  }
  return ranges;
}

/** Remove any active in-conversation search highlight. */
export function clearSearchHighlight(): void {
  getHighlightRegistry()?.delete(SEARCH_HIGHLIGHT_NAME);
}

/** Highlight `query` occurrences within `root` using `CSS.highlights`, expand
 * any folded code block holding the first hit, and return the match count plus
 * a cleanup function. */
export function applySearchHighlightResult(
  root: HTMLElement | null,
  query: string,
): { count: number; clear: () => void } {
  const registry = getHighlightRegistry();
  if (!root || !query.trim()) {
    registry?.delete(SEARCH_HIGHLIGHT_NAME);
    return { count: 0, clear: () => {} };
  }
  const ranges = collectSearchRanges(root, query);
  if (ranges[0]) revealCodeMatch(ranges[0]);
  if (!registry) return { count: ranges.length, clear: () => {} };
  if (ranges.length === 0) {
    registry.delete(SEARCH_HIGHLIGHT_NAME);
    return { count: 0, clear: () => {} };
  }
  const HighlightCtor = (
    globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }
  ).Highlight;
  const highlight = new HighlightCtor(...ranges);
  registry.set(SEARCH_HIGHLIGHT_NAME, highlight);
  return {
    count: ranges.length,
    clear: () => {
      registry.delete(SEARCH_HIGHLIGHT_NAME);
    },
  };
}

/** Highlight `query` occurrences within `root` using `CSS.highlights` and
 * expand any folded code block holding the first hit. Returns a cleanup fn. */
export function applySearchHighlight(
  root: HTMLElement | null,
  query: string,
): () => void {
  return applySearchHighlightResult(root, query).clear;
}
