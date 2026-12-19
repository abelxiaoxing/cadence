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
  const gfmUsed = new Map<string, number>();
  for (const heading of headings) {
    const text = heading.textContent ?? "";
    const base = gfmSlugHeading(text);
    const count = gfmUsed.get(base) ?? 0;
    gfmUsed.set(base, count + 1);
    const slug = count === 0 ? base : `${base}-${count}`;
    if (slug && (slug === targetLower || slug === targetGfm)) return heading;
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
