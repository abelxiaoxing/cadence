import type { Emitter, HLJSOptions, LanguageFn } from "highlight.js";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

interface HastText {
  type: "text";
  value: string;
}

interface HastElement {
  type: "element";
  tagName: string;
  properties: Record<string, unknown>;
  children: HastNode[];
}

interface HastRoot {
  type: "root";
  children: HastNode[];
}

type HastNode =
  | HastRoot
  | HastElement
  | HastText
  | { type: string; children?: HastNode[] };

/** Direct HAST emitter for highlight.js: builds virtual span/text nodes without
 * serializing or reparsing HTML. */
class HastEmitter implements Emitter {
  private readonly classPrefix: string;
  readonly root: HastRoot = { type: "root", children: [] };
  private readonly stack: [HastRoot, ...HastElement[]];

  constructor(options: HLJSOptions) {
    this.classPrefix = options.classPrefix ?? "hljs-";
    this.stack = [this.root];
  }

  addText(value: string): void {
    if (!value) return;
    const current = this.stack[this.stack.length - 1];
    const tail = current.children[current.children.length - 1];
    if (tail && tail.type === "text" && "value" in tail) {
      tail.value += value;
    } else {
      current.children.push({ type: "text", value });
    }
  }

  startScope(rawName: unknown): void {
    this.openNode(String(rawName));
  }

  endScope(): void {
    this.closeNode();
  }

  openNode(name: string): void {
    const className = name
      .split(".")
      .map((part, index) =>
        index ? `${part}${"_".repeat(index)}` : `${this.classPrefix}${part}`,
      );
    const child: HastElement = {
      type: "element",
      tagName: "span",
      properties: { className },
      children: [],
    };
    this.stack[this.stack.length - 1].children.push(child);
    this.stack.push(child);
  }

  closeNode(): void {
    if (this.stack.length > 1) this.stack.pop();
  }

  __addSublanguage(other: Emitter, name: string): void {
    if (!(other instanceof HastEmitter)) return;
    const current = this.stack[this.stack.length - 1];
    const results = other.root.children;
    if (name) {
      current.children.push({
        type: "element",
        tagName: "span",
        properties: { className: [`language-${name}`] },
        children: results,
      });
    } else {
      current.children.push(...results);
    }
  }

  finalize(): void {
    this.stack.length = 1;
  }

  toHTML(): string {
    return "";
  }
}

const CORE_GRAMMARS: Readonly<Record<string, LanguageFn>> = {
  bash,
  css,
  diff,
  go,
  ini,
  javascript,
  json,
  makefile,
  markdown,
  plaintext,
  python,
  rust,
  shell,
  typescript,
  xml,
  yaml,
};

/** Canonical names + highlight.js aliases deferred to the lazy extra chunk. */
const EXTRA_LANGUAGE_NAMES: ReadonlySet<string> = new Set([
  "c",
  "h",
  "cpp",
  "cc",
  "c++",
  "h++",
  "hpp",
  "hh",
  "hxx",
  "cxx",
  "csharp",
  "cs",
  "c#",
  "graphql",
  "gql",
  "java",
  "jsp",
  "kotlin",
  "kt",
  "kts",
  "ktm",
  "ktx",
  "less",
  "lua",
  "pluto",
  "perl",
  "pl",
  "pm",
  "php",
  "r",
  "ruby",
  "rb",
  "gemspec",
  "podspec",
  "thor",
  "irb",
  "scss",
  "sql",
  "swift",
]);

export const CORE_LANGUAGES: readonly string[] = Object.keys(CORE_GRAMMARS);

const highlighter = hljs.newInstance();
highlighter.configure({ __emitter: HastEmitter, classPrefix: "hljs-" });
for (const [name, grammar] of Object.entries(CORE_GRAMMARS))
  highlighter.registerLanguage(name, grammar);

const EXTRA_RETRY_COOLDOWN_MS = 15_000;

let extraLoaded = false;
let extraPromise: Promise<boolean> | null = null;
let extraRetryAfter = 0;
let revision = 0;
const listeners = new Set<() => void>();

export function isExtraLanguage(name: string): boolean {
  return EXTRA_LANGUAGE_NAMES.has(name.toLowerCase());
}

export function getHighlighterRevision(): number {
  return revision;
}

export function subscribeHighlighter(listener: () => void): () => void {
  if (extraLoaded) return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Load and register secondary languages once; degrades cleanly with a retry
 * cooldown on failure so streaming tokens never storm the network. */
export function loadExtraLanguages(): Promise<boolean> {
  if (extraLoaded) return Promise.resolve(true);
  if (extraPromise) return extraPromise;
  if (Date.now() < extraRetryAfter) return Promise.resolve(false);
  extraPromise = import("./highlight-extra")
    .then(({ extraLanguages }) => {
      for (const [name, grammar] of Object.entries(extraLanguages))
        if (!highlighter.getLanguage(name))
          highlighter.registerLanguage(name, grammar);
      extraLoaded = true;
      extraRetryAfter = 0;
      revision++;
      const current = [...listeners];
      listeners.clear();
      for (const listener of current) listener();
      return true;
    })
    .catch(() => {
      extraPromise = null;
      extraRetryAfter = Date.now() + EXTRA_RETRY_COOLDOWN_MS;
      return false;
    });
  return extraPromise;
}

function codeLanguage(node: HastElement): string | false | undefined {
  const list = node.properties.className;
  if (!Array.isArray(list)) return undefined;
  let name: string | undefined;
  for (const item of list) {
    const value = String(item);
    if (value === "no-highlight" || value === "nohighlight") return false;
    if (!name && value.startsWith("lang-")) name = value.slice(5);
    if (!name && value.startsWith("language-")) name = value.slice(9);
  }
  return name?.toLowerCase();
}

function plainTextOf(node: HastNode): string {
  if (node.type === "text" && "value" in node) return node.value;
  if ("children" in node && Array.isArray(node.children))
    return node.children.map(plainTextOf).join("");
  return "";
}

function visitPreCode(node: HastNode): void {
  if (!("children" in node) || !Array.isArray(node.children)) return;
  if (node.type === "element" && "tagName" in node && node.tagName === "pre") {
    for (const child of node.children) {
      if (
        child.type === "element" &&
        "tagName" in child &&
        child.tagName === "code"
      )
        highlightCodeElement(child as HastElement);
    }
    return;
  }
  for (const child of node.children) visitPreCode(child);
}

function highlightCodeElement(node: HastElement): void {
  const lang = codeLanguage(node);
  if (!lang) return;
  if (!highlighter.getLanguage(lang)) {
    if (isExtraLanguage(lang) && typeof window !== "undefined")
      void loadExtraLanguages();
    return;
  }
  let result: ReturnType<typeof highlighter.highlight>;
  try {
    result = highlighter.highlight(plainTextOf(node), {
      language: lang,
      ignoreIllegals: true,
    });
  } catch {
    return;
  }
  let className: unknown[];
  if (Array.isArray(node.properties.className)) {
    className = node.properties.className;
  } else {
    className = [];
    node.properties.className = className;
  }
  if (!className.includes("hljs")) className.unshift("hljs");
  const emitter = result._emitter;
  if (emitter instanceof HastEmitter && emitter.root.children.length > 0)
    node.children = emitter.root.children;
}

/** Rehype plugin: highlights explicit code fences with the core subset and
 * triggers one lazy load when an extended language appears in the browser. */
export function rehypeCodeHighlight() {
  return (tree: HastNode): void => {
    visitPreCode(tree);
  };
}

export interface HighlightSpan {
  readonly text: string;
  readonly className?: string;
}

function flattenHastToLines(
  nodes: readonly HastNode[],
  inheritedClass: string | undefined,
  lines: HighlightSpan[][],
): void {
  for (const node of nodes) {
    if (node.type === "text" && "value" in node) {
      const value = node.value;
      let start = 0;
      for (;;) {
        const nl = value.indexOf("\n", start);
        const segment = nl < 0 ? value.slice(start) : value.slice(start, nl);
        if (segment) {
          const line = lines[lines.length - 1];
          const prev = line[line.length - 1];
          if (prev && prev.className === inheritedClass) {
            line[line.length - 1] = {
              text: prev.text + segment,
              ...(inheritedClass ? { className: inheritedClass } : {}),
            };
          } else {
            line.push(
              inheritedClass
                ? { text: segment, className: inheritedClass }
                : { text: segment },
            );
          }
        }
        if (nl < 0) break;
        lines.push([]);
        start = nl + 1;
      }
      continue;
    }
    if ("children" in node && Array.isArray(node.children)) {
      const cls =
        node.type === "element" &&
        "properties" in node &&
        Array.isArray(node.properties.className)
          ? node.properties.className.map(String).join(" ")
          : undefined;
      const combined =
        inheritedClass && cls
          ? `${inheritedClass} ${cls}`
          : (cls ?? inheritedClass);
      flattenHastToLines(node.children, combined, lines);
    }
  }
}

/** Highlight code directly via the bundled HastEmitter into per-line React-safe
 * spans (never HTML strings). Returns `null` for plaintext or unavailable
 * grammars (and kicks off one lazy load for extra languages in the browser). */
export function highlightCodeLines(
  text: string,
  language: string,
): HighlightSpan[][] | null {
  const lang = language.toLowerCase();
  if (!lang || lang === "plaintext" || lang === "text") return null;
  if (!highlighter.getLanguage(lang)) {
    if (isExtraLanguage(lang) && typeof window !== "undefined")
      void loadExtraLanguages();
    return null;
  }
  let result: ReturnType<typeof highlighter.highlight>;
  try {
    result = highlighter.highlight(text, {
      language: lang,
      ignoreIllegals: true,
    });
  } catch {
    return null;
  }
  const emitter = result._emitter;
  if (!(emitter instanceof HastEmitter)) return null;
  const lines: HighlightSpan[][] = [[]];
  flattenHastToLines(emitter.root.children, undefined, lines);
  // Drop the trailing empty element after a final newline so line count matches
  // `splitCodeLines` / `FilePreviewText` verbatim.
  if (lines.length > 1 && lines[lines.length - 1].length === 0) lines.pop();
  return lines;
}
