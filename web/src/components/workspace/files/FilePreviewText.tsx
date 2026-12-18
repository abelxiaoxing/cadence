/** Syntax-highlighted numbered text view for `FilePreview`, rendered directly
 * via the bundled HastEmitter highlighter in 400-line chunks for large files. */
import {
  memo,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useT } from "../../../i18n/locale";
import {
  getHighlighterRevision,
  type HighlightSpan,
  highlightCodeLines,
  subscribeHighlighter,
} from "../../../rich/code-highlight";
import { detectLanguage } from "../../../rich/file-diff";
import { CopyButton } from "../../rich/CopyButton";

const CHUNK_HIGHLIGHT_LINES = 400;

function splitRawLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A previewed file's text rendered directly via the bundled HastEmitter
 * highlighter (bypassing full Markdown parsing): numbered lines, copy action,
 * exact `.codeblock`/`.code-line` DOM contract, and chunked highlighting for
 * large files (>400 lines) so the main thread stays responsive. */
export const FilePreviewText = memo(function FilePreviewText({
  path,
  text,
}: {
  path: string;
  text: string;
}) {
  const { locale } = useT();
  const hlRevision = useSyncExternalStore(
    subscribeHighlighter,
    getHighlighterRevision,
    getHighlighterRevision,
  );
  const language = detectLanguage(path);
  const rawLines = useMemo(() => splitRawLines(text), [text]);
  const isLarge = rawLines.length > CHUNK_HIGHLIGHT_LINES;
  const [expanded, setExpanded] = useState(true);

  // Small files (<=400 lines, including SSR) highlight synchronously in one pass.
  const syncHighlighted = useMemo(() => {
    void hlRevision;
    if (isLarge || language === "plaintext") return null;
    return highlightCodeLines(text, language);
  }, [hlRevision, isLarge, language, text]);

  // Large files highlight the first 400 lines synchronously, then progressively
  // fill subsequent chunks on animation frames so initial paint stays instant.
  const [chunkedLines, setChunkedLines] = useState<
    (HighlightSpan[] | null)[] | null
  >(null);
  const initialChunk = useMemo(() => {
    void hlRevision;
    if (!isLarge || language === "plaintext") return null;
    const head = rawLines.slice(0, CHUNK_HIGHLIGHT_LINES).join("\n");
    return highlightCodeLines(head, language);
  }, [hlRevision, isLarge, language, rawLines]);

  useEffect(() => {
    if (!isLarge || language === "plaintext") {
      setChunkedLines(null);
      return;
    }
    const total = rawLines.length;
    const acc: (HighlightSpan[] | null)[] = new Array(total).fill(null);
    if (initialChunk) {
      for (let i = 0; i < initialChunk.length && i < total; i++)
        acc[i] = initialChunk[i];
    }
    setChunkedLines([...acc]);
    let offset = CHUNK_HIGHLIGHT_LINES;
    let raf = 0;
    let canceled = false;
    const step = () => {
      if (canceled || offset >= total) return;
      const end = Math.min(offset + CHUNK_HIGHLIGHT_LINES, total);
      const slice = rawLines.slice(offset, end).join("\n");
      const highlighted = highlightCodeLines(slice, language);
      if (highlighted) {
        for (let i = 0; i < highlighted.length && offset + i < total; i++)
          acc[offset + i] = highlighted[i];
        setChunkedLines([...acc]);
      }
      offset = end;
      if (offset < total) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => {
      canceled = true;
      cancelAnimationFrame(raf);
    };
  }, [isLarge, language, rawLines, initialChunk]);

  const multi = rawLines.length > 1;
  const numWidth = multi
    ? `${String(rawLines.length).length + 1}ch`
    : undefined;
  const captionLabel =
    language !== "plaintext" ? language : locale === "zh" ? "代码" : "Code";

  return (
    <div className="md">
      <div className="codeblock">
        <div data-field-chrome="" className="code-caption">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((shown) => !shown)}
          >
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
            {captionLabel}
          </button>
          <CopyButton text={text} className="output-copy" />
        </div>
        <pre hidden={!expanded}>
          {rawLines.map((line, i) => {
            const spans = isLarge
              ? (chunkedLines?.[i] ??
                (i < CHUNK_HIGHLIGHT_LINES ? initialChunk?.[i] : null))
              : syncHighlighted?.[i];
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: verbatim file lines are addressed by 1-based line number
              <div className="code-line" key={i}>
                {multi && (
                  <span
                    data-field-chrome=""
                    className="code-num"
                    style={numWidth ? { width: numWidth } : undefined}
                  >
                    {i + 1}
                  </span>
                )}
                <code className="code-line-body hljs">
                  {spans && spans.length > 0
                    ? spans.map((span, j) =>
                        span.className ? (
                          <span
                            // biome-ignore lint/suspicious/noArrayIndexKey: immutable token spans within one line
                            key={j}
                            className={span.className}
                          >
                            {span.text}
                          </span>
                        ) : (
                          span.text
                        ),
                      )
                    : line}
                </code>
              </div>
            );
          })}
        </pre>
      </div>
    </div>
  );
});
