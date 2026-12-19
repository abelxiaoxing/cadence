/** Syntax-highlighted numbered text view for `FilePreview`, rendered directly
 * via the bundled HastEmitter highlighter in memoized 400-line chunks with
 * 3-tier highlighting:
 *   1) <= 400 lines && <= 32 KiB: sync first-frame highlight (SSR-safe)
 *   2) 401..4000 lines && <= 128 KiB: instant plain chunks, next-frame full highlight
 *   3) > 4000 lines || > 128 KiB: instant plain chunks + opt-in highlight button */
import {
  memo,
  useEffect,
  useMemo,
  useRef,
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

export const FILE_PREVIEW_CHUNK_LINES = 400;
export const SYNC_HIGHLIGHT_MAX_LINES = 400;
export const SYNC_HIGHLIGHT_MAX_BYTES = 32 * 1024;
export const AUTO_HIGHLIGHT_MAX_LINES = 4000;
export const AUTO_HIGHLIGHT_MAX_BYTES = 128 * 1024;

function splitRawLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const FilePreviewChunk = memo(function FilePreviewChunk({
  start,
  lines,
  highlighted,
  multi,
  numWidth,
  targetLine,
  lazy,
  onReferenceLine,
  lineLabel,
}: {
  start: number;
  lines: readonly string[];
  highlighted: readonly HighlightSpan[][] | null;
  multi: boolean;
  numWidth?: string;
  targetLine: number | null;
  lazy: boolean;
  onReferenceLine?(line: number): void;
  lineLabel?(line: number): string;
}) {
  return (
    <div className={lazy ? "code-chunk code-chunk-lazy" : "code-chunk"}>
      {lines.map((line, offset) => {
        const lineNo = start + offset + 1;
        const spans = highlighted?.[offset];
        const refLabel = onReferenceLine ? lineLabel?.(lineNo) : undefined;
        return (
          <div
            className={
              targetLine === lineNo ? "code-line is-target-line" : "code-line"
            }
            data-line={lineNo}
            key={lineNo}
          >
            {multi &&
              (onReferenceLine ? (
                <button
                  type="button"
                  tabIndex={-1}
                  data-field-chrome=""
                  className="code-num code-num-btn"
                  style={numWidth ? { width: numWidth } : undefined}
                  aria-label={refLabel}
                  title={refLabel}
                  onClick={() => onReferenceLine(lineNo)}
                >
                  {lineNo}
                </button>
              ) : (
                <span
                  data-field-chrome=""
                  className="code-num"
                  style={numWidth ? { width: numWidth } : undefined}
                >
                  {lineNo}
                </span>
              ))}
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
    </div>
  );
});

/** A previewed file's text rendered directly via the bundled HastEmitter
 * highlighter (bypassing full Markdown parsing): numbered lines, copy & wrap
 * controls, optional target-line scroll/highlight, exact `.codeblock`/`.code-line`
 * DOM contract, and memoized 400-line chunks with 3-tier syntax highlighting. */
export const FilePreviewText = memo(function FilePreviewText({
  path,
  text,
  targetLine = null,
  targetLineTicket = 0,
  onReferenceLine,
}: {
  path: string;
  text: string;
  targetLine?: number | null;
  targetLineTicket?: number;
  onReferenceLine?(line: number): void;
}) {
  const { t, locale } = useT();
  const lineLabel = useMemo(
    () =>
      onReferenceLine
        ? (line: number) => t("Reference line {line} in the chat", { line })
        : undefined,
    [onReferenceLine, t],
  );
  const hlRevision = useSyncExternalStore(
    subscribeHighlighter,
    getHighlighterRevision,
    getHighlighterRevision,
  );
  const language = detectLanguage(path);
  const rawLines = useMemo(() => splitRawLines(text), [text]);
  const textBytes = text.length;
  const isSyncTier =
    rawLines.length <= SYNC_HIGHLIGHT_MAX_LINES &&
    textBytes <= SYNC_HIGHLIGHT_MAX_BYTES;
  const isAutoAsyncTier =
    !isSyncTier &&
    rawLines.length <= AUTO_HIGHLIGHT_MAX_LINES &&
    textBytes <= AUTO_HIGHLIGHT_MAX_BYTES;
  const isOptInTier = !isSyncTier && !isAutoAsyncTier;

  const [expanded, setExpanded] = useState(true);
  const [wrap, setWrap] = useState(false);
  const [optInKey, setOptInKey] = useState<string | null>(null);
  const fileKey = `${path}\0${text.length}`;
  const optInEnabled = optInKey === fileKey;
  const preRef = useRef<HTMLPreElement>(null);

  // Tier 1 (<= 400 lines && <= 32 KiB, including SSR): synchronous highlight.
  const syncHighlighted = useMemo(() => {
    void hlRevision;
    if (!isSyncTier || language === "plaintext") return null;
    return highlightCodeLines(text, language);
  }, [hlRevision, isSyncTier, language, text]);

  // Tier 2 (401..4000 lines && <= 128 KiB) & Tier 3 opt-in: render plain
  // chunks on frame 1, then run one full-text highlight on the next frame so
  // multi-line comments/strings never break across chunk boundaries.
  const [asyncHighlight, setAsyncHighlight] = useState<{
    key: string;
    rev: number;
    lines: HighlightSpan[][] | null;
  } | null>(null);
  const wantAsync =
    language !== "plaintext" &&
    (isAutoAsyncTier || (isOptInTier && optInEnabled));
  const asyncKey = `${fileKey}\0${language}`;

  useEffect(() => {
    if (!wantAsync) {
      setAsyncHighlight(null);
      return;
    }
    let canceled = false;
    const raf = requestAnimationFrame(() => {
      if (canceled) return;
      const lines = highlightCodeLines(text, language);
      if (!canceled) {
        setAsyncHighlight({ key: asyncKey, rev: hlRevision, lines });
      }
    });
    return () => {
      canceled = true;
      cancelAnimationFrame(raf);
    };
  }, [wantAsync, text, language, asyncKey, hlRevision]);

  const highlightedLines = isSyncTier
    ? syncHighlighted
    : asyncHighlight &&
        asyncHighlight.key === asyncKey &&
        asyncHighlight.rev === hlRevision
      ? asyncHighlight.lines
      : null;

  const chunks = useMemo(() => {
    const out: {
      start: number;
      lines: string[];
      highlighted: HighlightSpan[][] | null;
    }[] = [];
    for (
      let start = 0;
      start < rawLines.length;
      start += FILE_PREVIEW_CHUNK_LINES
    ) {
      const end = Math.min(start + FILE_PREVIEW_CHUNK_LINES, rawLines.length);
      out.push({
        start,
        lines: rawLines.slice(start, end),
        highlighted: highlightedLines
          ? highlightedLines.slice(start, end)
          : null,
      });
    }
    return out;
  }, [rawLines, highlightedLines]);

  const validTargetLine =
    targetLine !== null && targetLine >= 1 && targetLine <= rawLines.length
      ? targetLine
      : null;

  useEffect(() => {
    void targetLineTicket;
    if (validTargetLine === null) return;
    setExpanded(true);
    const raf = requestAnimationFrame(() => {
      const row = preRef.current?.querySelector<HTMLElement>(
        `[data-line="${validTargetLine}"]`,
      );
      row?.scrollIntoView?.({ block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [validTargetLine, targetLineTicket]);

  const multi = rawLines.length > 1;
  const numWidth = multi
    ? `${String(rawLines.length).length + 1}ch`
    : undefined;
  const captionLabel =
    language !== "plaintext" ? language : locale === "zh" ? "代码" : "Code";
  const showOptInButton =
    isOptInTier && language !== "plaintext" && !optInEnabled;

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
          <span className="code-caption-actions">
            {showOptInButton && (
              <button
                type="button"
                className="ghost code-caption-btn"
                onClick={() => setOptInKey(fileKey)}
              >
                {t("Enable syntax highlighting")}
              </button>
            )}
            <button
              type="button"
              className="ghost code-caption-btn"
              aria-pressed={wrap}
              onClick={() => setWrap((v) => !v)}
            >
              {t(wrap ? "No wrap" : "Wrap")}
            </button>
            <CopyButton text={text} className="output-copy" />
          </span>
        </div>
        <pre
          ref={preRef}
          className={wrap ? "is-wrapped" : undefined}
          hidden={!expanded}
        >
          {chunks.map((chunk) => {
            const chunkEnd = chunk.start + chunk.lines.length;
            const containsTarget =
              validTargetLine !== null &&
              validTargetLine > chunk.start &&
              validTargetLine <= chunkEnd;
            return (
              <FilePreviewChunk
                key={chunk.start}
                start={chunk.start}
                lines={chunk.lines}
                highlighted={chunk.highlighted}
                multi={multi}
                numWidth={numWidth}
                targetLine={containsTarget ? validTargetLine : null}
                lazy={chunk.start > 0 && !containsTarget}
                onReferenceLine={onReferenceLine}
                lineLabel={lineLabel}
              />
            );
          })}
        </pre>
      </div>
    </div>
  );
});
