/* Adapted from pi-web-ui web/src/components/FileChangeCard.tsx @ b627452c: the
 * card toolbar (path, language, line counts), UnifiedDiffView, DiffLineRow and
 * WriteCodeView. MIT (c) 2026 xing-shuyin.
 * Cadence: the body of an opened `edit` or `write` tool card, built from the
 * call's recorded arguments. It says what the call asked for and is never
 * compared with the file. No split or raw view, fullscreen portal, open-file
 * bridge or streaming state. Copy uses the complete requested write body. */
import { useMemo, useState, useSyncExternalStore } from "react";
import { FiAlertCircle, FiFileText } from "react-icons/fi";
import { useT } from "../../i18n/locale";
import {
  getHighlighterRevision,
  type HighlightSpan,
  highlightCodeLines,
  subscribeHighlighter,
} from "../../rich/code-highlight";
import type {
  DiffLine,
  DiffWordToken,
  FileDiffData,
} from "../../rich/file-diff";

import { CopyButton } from "../rich/CopyButton";
import {
  resolvePreviewTarget,
  useFilePreviewLink,
} from "./file-preview-context";

/** Lines rendered before the rest waits behind an explicit action: a recorded
 * `write` can hold megabytes. */
export const DIFF_LINE_LIMIT = 400;

interface MergedDiffSpan {
  readonly text: string;
  readonly syntaxClass?: string;
  readonly diffClass?: string;
}

/** Intersect HAST syntax highlight spans with word-diff token spans purely
 * via character ranges -> React `<span>` nodes (never `dangerouslySetInnerHTML`).
 * Nests diff classes (`char-add`/`char-del`) inside syntax spans so existing
 * word-diff selectors and tests remain exact. */
function mergeSyntaxAndDiff(
  syntaxSpans: readonly HighlightSpan[],
  diffTokens: readonly DiffWordToken[],
): MergedDiffSpan[] {
  const out: MergedDiffSpan[] = [];
  let sIdx = 0;
  let sOff = 0;
  let tIdx = 0;
  let tOff = 0;
  while (sIdx < syntaxSpans.length && tIdx < diffTokens.length) {
    const s = syntaxSpans[sIdx];
    const t = diffTokens[tIdx];
    const sRem = s.text.length - sOff;
    const tRem = t.text.length - tOff;
    const take = Math.min(sRem, tRem);
    if (take > 0) {
      const piece = s.text.slice(sOff, sOff + take);
      const diffClass = t.type === "same" ? undefined : `char-${t.type}`;
      out.push({
        text: piece,
        ...(s.className ? { syntaxClass: s.className } : {}),
        ...(diffClass ? { diffClass } : {}),
      });
    }
    sOff += take;
    tOff += take;
    if (sOff >= s.text.length) {
      sIdx++;
      sOff = 0;
    }
    if (tOff >= t.text.length) {
      tIdx++;
      tOff = 0;
    }
  }
  return out;
}

function DiffLineRow({
  line,
  syntaxSpans,
}: {
  line: DiffLine;
  syntaxSpans?: readonly HighlightSpan[] | null;
}) {
  const merged: MergedDiffSpan[] | null =
    syntaxSpans && syntaxSpans.length > 0
      ? line.tokens?.length
        ? mergeSyntaxAndDiff(syntaxSpans, line.tokens)
        : syntaxSpans.map(
            (s): MergedDiffSpan => ({
              text: s.text,
              ...(s.className ? { syntaxClass: s.className } : {}),
            }),
          )
      : null;
  return (
    <div className={`diff-line-row ${line.type}`}>
      <span className="diff-gutter-sym">{line.type === "add" ? "+" : "-"}</span>
      <span className="diff-line-content hljs">
        {merged
          ? merged.map((span, index) => {
              if (span.syntaxClass) {
                return (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one recorded line never reorder
                    key={index}
                    className={span.syntaxClass}
                  >
                    {span.diffClass ? (
                      <span className={span.diffClass}>{span.text}</span>
                    ) : (
                      span.text
                    )}
                  </span>
                );
              }
              if (span.diffClass) {
                return (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one recorded line never reorder
                    key={index}
                    className={span.diffClass}
                  >
                    {span.text}
                  </span>
                );
              }
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one recorded line never reorder
                <span key={index}>{span.text}</span>
              );
            })
          : line.tokens?.length
            ? line.tokens.map((token, index) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one recorded line never reorder
                  key={index}
                  className={
                    token.type === "same" ? undefined : `char-${token.type}`
                  }
                >
                  {token.text}
                </span>
              ))
            : line.content || " "}
      </span>
    </div>
  );
}

export function FileChangeCard({
  data,
  failed = false,
  turnCwd,
}: {
  data: FileDiffData;
  /** The call recorded an error: what follows was asked for, not applied. */
  failed?: boolean;
  turnCwd?: string;
}) {
  const { t } = useT();
  const previewLink = useFilePreviewLink();
  const [limit, setLimit] = useState(DIFF_LINE_LIMIT);
  const hlRevision = useSyncExternalStore(
    subscribeHighlighter,
    getHighlighterRevision,
    getHighlighterRevision,
  );
  const previewPath =
    previewLink && data.filePath
      ? resolvePreviewTarget(data.filePath, previewLink.baseCwd, turnCwd)
      : null;
  const total = data.additions + data.deletions;
  const shown = useMemo(() => {
    let room = limit;
    return data.hunks.flatMap((hunk, index) => {
      const lines = hunk.lines.slice(0, Math.max(room, 0));
      room -= lines.length;
      return lines.length > 0 ? [{ hunk, index, lines }] : [];
    });
  }, [data.hunks, limit]);
  // Highlight del lines and add lines separately per hunk so language context stays valid.
  const syntaxByHunk = useMemo(() => {
    void hlRevision;
    if (data.language === "plaintext") return null;
    return shown.map(({ lines }) => {
      const delText = lines
        .filter((l) => l.type === "del")
        .map((l) => l.content)
        .join("\n");
      const addText = lines
        .filter((l) => l.type === "add")
        .map((l) => l.content)
        .join("\n");
      const delHl = delText ? highlightCodeLines(delText, data.language) : null;
      const addHl = addText ? highlightCodeLines(addText, data.language) : null;
      let d = 0;
      let a = 0;
      return lines.map((l) => (l.type === "del" ? delHl?.[d++] : addHl?.[a++]));
    });
  }, [hlRevision, data.language, shown]);
  return (
    <div className={`file-diff-card${failed ? " is-err" : ""}`}>
      <div className="file-diff-toolbar">
        <div className="file-diff-info">
          <FiFileText className="file-diff-file-icon" aria-hidden="true" />
          {previewPath && previewLink ? (
            <button
              type="button"
              className="file-diff-path file-diff-path-link"
              title={`${data.filePath} · ${t("Open current file on disk (not a historical snapshot)")}`}
              onClick={() => previewLink.open(data.filePath, turnCwd)}
            >
              {data.filePath}
            </button>
          ) : (
            <span className="file-diff-path" title={data.filePath}>
              {data.filePath || t("No path recorded")}
            </span>
          )}
          {data.language !== "plaintext" && (
            <span className="file-diff-lang">{data.language}</span>
          )}
          <span
            className="file-diff-stat-badge"
            title={t("{added} lines added, {removed} removed", {
              added: data.additions,
              removed: data.deletions,
            })}
          >
            <span className="add">+{data.additions}</span>
            {!data.isWrite && <span className="del">-{data.deletions}</span>}
          </span>
        </div>
        <span
          className="file-diff-claim"
          title={t(
            "Built from the call's recorded arguments. It is not compared with the file, so it is not proof of what the file holds.",
          )}
        >
          {failed && <FiAlertCircle aria-hidden="true" />}
          {failed
            ? t("Error recorded: requested, not applied")
            : data.isWrite
              ? t("Requested content")
              : t("Requested change")}
        </span>
        {data.isWrite && (
          <CopyButton
            text={data.content}
            className="write-copy"
            label={`${t("Copy full recorded content")} · ${t("Requested content")}`}
          />
        )}
      </div>
      <div className="file-diff-body">
        {total === 0 ? (
          <div className="diff-empty-tip">{t("No lines recorded.")}</div>
        ) : (
          <div className="diff-unified-view">
            {shown.map(({ hunk, index, lines }, hunkPos) => (
              <div className="diff-hunk-section" key={index}>
                {data.hunks.length > 1 && (
                  <div className="diff-hunk-header">
                    <span className="diff-hunk-text">
                      {t(
                        "Replacement {index} of {count}: {removed} lines for {added}",
                        {
                          index: index + 1,
                          count: data.hunks.length,
                          removed: hunk.removed,
                          added: hunk.added,
                        },
                      )}
                    </span>
                  </div>
                )}
                {lines.map((line, at) => (
                  <DiffLineRow
                    // biome-ignore lint/suspicious/noArrayIndexKey: recorded lines never reorder
                    key={at}
                    line={line}
                    syntaxSpans={syntaxByHunk?.[hunkPos]?.[at]}
                  />
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      {total > limit && (
        <p className="file-diff-more">
          {t("Showing the first {shown} of {total} lines.", {
            shown: limit,
            total,
          })}{" "}
          {total - limit > DIFF_LINE_LIMIT && (
            <>
              <button
                type="button"
                onClick={() => setLimit((prev) => prev + DIFF_LINE_LIMIT)}
              >
                {t("Show {count} more lines", { count: DIFF_LINE_LIMIT })}
              </button>{" "}
            </>
          )}
          <button
            type="button"
            onClick={() => setLimit(Number.POSITIVE_INFINITY)}
          >
            {t("Show all lines")}
          </button>
        </p>
      )}
    </div>
  );
}
