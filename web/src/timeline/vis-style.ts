import { localBuild } from "../client/build-identity";

const LINK_ATTR = "data-cadence-vis-style";
let pending: { href: string; promise: Promise<void> } | null = null;

/** Same-origin path for the build-externalized vis-timeline vendor stylesheet. */
export function visStyleHref(buildId = localBuild?.buildId): string | null {
  return buildId ? `/ui/${buildId}/assets/vis-timeline.css` : null;
}

/** Lazily attach the same-origin vis-timeline stylesheet on first timeline open.
 * Inserts before existing stylesheets so Cadence's timeline.css overrides keep
 * cascade precedence while staying strictly within `style-src-elem 'self'`. */
export function ensureVisStylesheet(
  buildId = localBuild?.buildId,
): Promise<void> {
  if (typeof document === "undefined" || !document.head)
    return Promise.resolve();
  const href = visStyleHref(buildId);
  if (!href) return Promise.resolve();
  const existing = document.head.querySelector<HTMLLinkElement>(
    `link[rel="stylesheet"][${LINK_ATTR}]`,
  );
  const sameExisting =
    existing && existing.getAttribute("href") === href ? existing : null;
  if (sameExisting) {
    if (sameExisting.sheet) return Promise.resolve();
    if (pending?.href === href) return pending.promise;
  } else {
    if (existing) existing.remove();
    if (pending && pending.href !== href) pending = null;
    if (pending) return pending.promise;
  }
  const link = sameExisting ?? document.createElement("link");
  if (!sameExisting) {
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute(LINK_ATTR, "");
  }
  const promise = new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      link.removeEventListener("load", onLoad);
      link.removeEventListener("error", onError);
    };
    const onLoad = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      link.remove();
      if (pending?.href === href) pending = null;
      reject(new Error("vis-style-unavailable"));
    };
    link.addEventListener("load", onLoad, { once: true });
    link.addEventListener("error", onError, { once: true });
    if (!sameExisting) {
      const firstSheet = document.head.querySelector('link[rel="stylesheet"]');
      if (firstSheet) document.head.insertBefore(link, firstSheet);
      else document.head.appendChild(link);
    }
  });
  pending = { href, promise };
  return promise;
}

/** Test-only reset for isolated DOM stub suites. */
export function resetVisStylesheetForTest(): void {
  pending = null;
}
