/* Adapted from pi-web-ui/web/src/stream-markdown.ts @ e8bab487af208bc9a1ab60a821652323f598127f.
 * Copyright (c) 2026 xing-shuyin. MIT; see licenses/pi-web-ui-MIT.txt.
 * Cadence: scoped presentation only; see provenance/webui-reuse.json. */
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import remarkBackslashMath from "./remark-backslash-math";

/** The same CommonMark/GFM/math syntax as MarkdownBody (without its expensive
 * HTML, KaTeX and highlighting stages). Boundaries come from the whole source
 * tree, not blank-line guesses: lists, quotes, code and math stay intact.
 * Reparse on content changes: new syntax can extend a container, close TeX
 * delimiters or resolve earlier references. Only unchanged prefixes are cached. */
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkBackslashMath);

export interface StreamSegment {
  /** UTF-16 source offset, including indentation, not a trimmed-text count. */
  start: number;
  /** Exact source slice, including inter-block separators. */
  text: string;
}

export interface StreamSegments {
  segments: StreamSegment[];
}

function needsDocumentContext(node: {
  type: string;
  children?: readonly { type: string }[];
}): boolean {
  // Definitions may live inside any container. Include references as well as
  // definitions so the entire dependency region shares resolution, footnote
  // numbering/backlinks and ONE footer at the document's end. All earlier
  // top-level nodes are independent; keeping them separate preserves their
  // components when a later definition first resolves an earlier reference.
  return (
    node.type === "definition" ||
    node.type === "linkReference" ||
    node.type === "imageReference" ||
    node.type === "footnoteDefinition" ||
    node.type === "footnoteReference" ||
    (node.children?.some(needsDocumentContext) ?? false)
  );
}

/** Partition the original source at independently parseable top-level roots.
 * From the first document-dependent root onward, conservatively parse together.
 * Every delimiter/indent/CRLF is retained so keys stay bound to real offsets. */
export function segmentStream(text: string): StreamSegments {
  const { children } = parser.parse(text);
  const starts = text ? [0] : [];
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    const point = node.position?.start;
    // Start at the source LINE boundary: dropping indentation changes code,
    // list and math semantics. The first slice also retains leading blanks.
    if (i > 0 && point?.offset !== undefined)
      starts.push(point.offset - (point.column - 1));
    if (needsDocumentContext(node)) break;
  }
  const segments = starts.map((start, i) => ({
    start,
    text: text.slice(start, starts[i + 1]),
  }));
  return { segments };
}
