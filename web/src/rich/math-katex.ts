/** Lazy KaTeX loader mirroring `code-highlight.ts`: renders raw formula text
 * until a math node triggers one-shot dynamic import of `assets/katex.js`,
 * then notifies subscribed Markdown views to re-render with formatted math. */

type RehypeKatexPlugin = typeof import("rehype-katex").default;
type RehypeKatexOptions = Parameters<RehypeKatexPlugin>[0];

interface HastNode {
  type: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

const KATEX_RETRY_COOLDOWN_MS = 15_000;

let loadedPlugin: RehypeKatexPlugin | null = null;
let loadPromise: Promise<boolean> | null = null;
let retryAfter = 0;
let revision = 0;
const listeners = new Set<() => void>();

export function getKatexRevision(): number {
  return revision;
}

export function subscribeKatex(listener: () => void): () => void {
  if (loadedPlugin) return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Load `rehype-katex` + `katex` once; degrades cleanly with a retry cooldown
 * on failure so streaming tokens never storm the network. */
export function loadKatex(): Promise<boolean> {
  if (loadedPlugin) return Promise.resolve(true);
  if (loadPromise) return loadPromise;
  if (Date.now() < retryAfter) return Promise.resolve(false);
  loadPromise = import("./katex-plugin")
    .then(({ rehypeKatex }) => {
      loadedPlugin = rehypeKatex;
      retryAfter = 0;
      revision++;
      const current = [...listeners];
      listeners.clear();
      for (const listener of current) listener();
      return true;
    })
    .catch(() => {
      loadPromise = null;
      retryAfter = Date.now() + KATEX_RETRY_COOLDOWN_MS;
      return false;
    });
  return loadPromise;
}

function hasMathNode(node: HastNode): boolean {
  if (node.type === "element" && Array.isArray(node.properties?.className)) {
    for (const item of node.properties.className) {
      if (
        item === "language-math" ||
        item === "math-display" ||
        item === "math-inline"
      )
        return true;
    }
  }
  if (!node.children) return false;
  for (const child of node.children) {
    if (hasMathNode(child)) return true;
  }
  return false;
}

/** Rehype plugin keeping `rehypePlugins` identity constant across renders:
 * runs KaTeX immediately once loaded, otherwise leaves source math intact and
 * kicks off one shared lazy chunk import when a math node appears. */
export function rehypeMathKatex(options?: RehypeKatexOptions) {
  return (tree: unknown, file: unknown) => {
    if (loadedPlugin) {
      const transform = loadedPlugin(options);
      (transform as (root: unknown, vfile: unknown) => void)(tree, file);
      return;
    }
    if (tree && typeof tree === "object" && hasMathNode(tree as HastNode)) {
      void loadKatex();
    }
  };
}
