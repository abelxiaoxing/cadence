/** Local heading and footnote anchor lookup inside a Markdown container.
 * Keeps `#fragment` clicks scoped to the rendered container without ever
 * modifying `window.location.hash` (which owns `#chat=<id>`). */
import { assignHeadingIds, slugifyHeading } from "../../review/preview-toc";

function escapeCssIdent(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function")
    return CSS.escape(value);
  return value.replace(/([^\w-])/g, "\\$1");
}

/** GitHub-flavored Markdown heading slug: lowercase, strip punctuation other
 * than letters/numbers/spaces/underscores/hyphens, replace spaces with `-`
 * without collapsing repeated hyphens. */
export function gfmSlugHeading(label: string): string {
  return String(label ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/\s/g, "-");
}

function safeDecodeFragment(raw: string): string {
  const stripped = raw.replace(/^#/, "");
  if (!stripped) return "";
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

/** Locate an in-container target (exact element id, GFM heading slug,
 * `preview-toc` heading slug, or normalized heading text) for `#fragment`. */
export function findAnchorTarget(
  container: HTMLElement,
  rawFragment: string,
): HTMLElement | null {
  const rawId = rawFragment.replace(/^#/, "");
  if (!rawId) return null;
  const decoded = safeDecodeFragment(rawId);

  for (const id of decoded === rawId ? [rawId] : [decoded, rawId]) {
    const exact = container.querySelector<HTMLElement>(
      `[id="${escapeCssIdent(id)}"]`,
    );
    if (exact) return exact;
  }

  const headings = Array.from(
    container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"),
  );
  if (!headings.length) return null;

  const targetLower = decoded.toLowerCase();
  const targetGfm = gfmSlugHeading(decoded);
  const targetToc = slugifyHeading(decoded).toLowerCase();
  const targetPlain = decoded.trim().replace(/\s+/g, " ").toLowerCase();

  // 1) GFM slug pass (GitHub deduplicates repeated headings starting at `-1`).
  // Reserve every distinct natural slug so a generated suffix cannot steal
  // the slug of a distinct heading such as `A-1`, wherever it appears.
  const gfmBases = headings.map((heading) =>
    gfmSlugHeading(heading.textContent ?? ""),
  );
  const natural = new Set(gfmBases.filter((base) => base));
  const emitted = new Set<string>();
  const nextSuffix = new Map<string, number>();
  for (let i = 0; i < headings.length; i++) {
    const base = gfmBases[i];
    if (!base) continue;
    let slug = base;
    if (emitted.has(base)) {
      let suffix = nextSuffix.get(base) ?? 1;
      do {
        slug = `${base}-${suffix}`;
        suffix += 1;
      } while (emitted.has(slug) || natural.has(slug));
      nextSuffix.set(base, suffix);
    }
    emitted.add(slug);
    if (slug === targetLower || slug === targetGfm) return headings[i];
  }

  // 2) `preview-toc` slug pass (deduplicates starting at `-2`).
  const tocAssigned = assignHeadingIds(
    headings.map((heading) => ({
      level: Number(heading.tagName[1]) || 1,
      label: heading.textContent ?? "",
    })),
  );
  for (let i = 0; i < tocAssigned.length; i++) {
    const idLower = tocAssigned[i].id.toLowerCase();
    if (idLower === targetLower || idLower === targetToc) return headings[i];
  }

  // 3) Case-insensitive whitespace-normalized plain heading text fallback.
  for (const heading of headings) {
    const plain = (heading.textContent ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    if (plain && plain === targetPlain) return heading;
  }

  return null;
}
