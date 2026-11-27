import { createHash } from "node:crypto";
import type { Plugin } from "vite";

const REVIEWED_KATEX_CSS_SHA256 =
  "50d9c78e03da144a021001b7de679133355179bcb06fd11e9e309223056a03dd";
const LEGACY_FONT_FALLBACK =
  /(url\(fonts\/KaTeX_[A-Za-z0-9_-]+\.woff2\)\s*format\("woff2"\)),url\(fonts\/KaTeX_[A-Za-z0-9_-]+\.woff\)\s*format\("woff"\),url\(fonts\/KaTeX_[A-Za-z0-9_-]+\.ttf\)\s*format\("truetype"\)/g;

/** Reviewed KaTeX 0.18.7 CSS lists WOFF2, WOFF and TTF for each of its 20 faces.
 * Cadence targets ES2022 and CSS light-dark(), so every supported browser loads
 * WOFF2; strip the unused legacy fallbacks before Vite resolves asset URLs.
 * A different stylesheet refuses rather than matching loosely. */
export function stripLegacyKatexFonts(css: string): string {
  if (
    createHash("sha256").update(css).digest("hex") !== REVIEWED_KATEX_CSS_SHA256
  )
    throw new Error("unreviewed-katex-css");
  let count = 0;
  const transformed = css.replace(LEGACY_FONT_FALLBACK, (_match, woff2) => {
    count++;
    return woff2;
  });
  if (
    count !== 20 ||
    /\.(?:woff|ttf)\b|format\("(?:woff|truetype)"\)/.test(transformed)
  )
    throw new Error("katex-font-closure");
  return transformed;
}

export function woff2OnlyKatexFonts(): Plugin {
  return {
    name: "cadence-katex-woff2-only",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      const cleanId = id.split("?", 1)[0].replaceAll("\\", "/");
      if (!cleanId.endsWith("/katex/dist/katex.min.css")) return;
      return { code: stripLegacyKatexFonts(code), map: null };
    },
  };
}
