/** A file's text, image or binary view and its source editor: the content of
 * the centre preview layer. A Markdown file opens rendered and can be shown
 * as numbered source instead; editing is always on the source. */
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { FiDownload, FiEdit2, FiFile, FiSave, FiX } from "react-icons/fi";
import {
  fileErrorMessage,
  formatFileSize,
  hostPath,
  lastSegment,
  type UserFileReadResult,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import {
  getHighlighterRevision,
  type HighlightSpan,
  highlightCodeLines,
  subscribeHighlighter,
} from "../../../rich/code-highlight";
import { detectLanguage } from "../../../rich/file-diff";
import { CopyButton } from "../../rich/CopyButton";
import { Markdown } from "../../rich/Markdown";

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

/** Text files named as Markdown open rendered. Only the extension decides. */
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

export function FilePreview({
  path,
  cwd,
  loading,
  error,
  file,
  rawUrl,
  downloadUrl,
  pendingSwitch,
  pendingClose,
  diskChanged,
  onDismissDiskChanged,
  onReloadFromDisk,
  onDirtyChange,
  onConfirmSwitch,
  onCancelSwitch,
  onSave,
  onClose,
}: {
  path: string | null;
  cwd?: string;
  loading: boolean;
  error?: string | null;
  file?: UserFileReadResult;
  rawUrl?: string;
  downloadUrl?: string;
  /** Another file waits for these edits to be kept or discarded. */
  pendingSwitch?: string | null;
  /** A requested close waits for these edits to be kept or discarded. */
  pendingClose?: boolean;
  /** File changed on disk while unsaved edits are active. */
  diskChanged?: boolean;
  onDismissDiskChanged?(): void;
  onReloadFromDisk?(): void;
  onDirtyChange?(dirty: boolean): void;
  onConfirmSwitch?(): void;
  /** Nothing waits for these edits any more: keep editing. */
  onCancelSwitch?(): void;
  onSave?(path: string, text: string): Promise<void>;
  onClose(): void;
}) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  // `null` means the editor has not diverged from `originalText`, so a quiet
  // disk refresh while clean stays synced without flipping `dirty` to true.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Kept across editing, so saving returns to the view that was showing.
  const [view, setView] = useState<"rendered" | "source">("rendered");
  const mountedRef = useRef(true);
  const pathRef = useRef(path);
  pathRef.current = path;
  const saveTokenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const currentFile = file && file.path === path ? file : undefined;
  const originalText = currentFile?.kind === "text" ? currentFile.text : "";
  const editorValue = draft ?? originalText;
  const dirty = editing && draft !== null && draft !== originalText;
  const markdown = path !== null && isMarkdownPath(path);

  const updateDraft = (next: string) => {
    setDraft(next === originalText ? null : next);
  };

  useEffect(() => {
    onDirtyChange?.(dirty);
    if (!dirty) setConfirmDiscard(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // Leave clean edit mode if the disk file disappears or stops being editable.
  useEffect(() => {
    if (
      editing &&
      !dirty &&
      (currentFile?.kind !== "text" || !currentFile.editable)
    ) {
      setEditing(false);
      setDraft(null);
    }
  }, [editing, dirty, currentFile]);

  // Reset edit state and invalidate any in-flight save when switching files.
  useEffect(() => {
    void path;
    ++saveTokenRef.current;
    setEditing(false);
    setDraft(null);
    setSaving(false);
    setConfirmDiscard(false);
    setView("rendered");
  }, [path]);

  const enterEdit = () => {
    if (currentFile?.kind !== "text" || !currentFile.editable) return;
    setDraft(null);
    setEditing(true);
    setConfirmDiscard(false);
  };

  const requestCancelEdit = () => {
    if (saving) return;
    if (dirty) {
      // Cancelling the edit replaces the file switch or close still waiting.
      onCancelSwitch?.();
      setConfirmDiscard(true);
      return;
    }
    setEditing(false);
    setDraft(null);
    setConfirmDiscard(false);
  };

  const handleSave = async () => {
    if (!path || !onSave || saving) return;
    const targetPath = path;
    const token = ++saveTokenRef.current;
    setSaving(true);
    try {
      await onSave(targetPath, editorValue);
      if (
        !mountedRef.current ||
        saveTokenRef.current !== token ||
        pathRef.current !== targetPath
      )
        return;
      setEditing(false);
      setDraft(null);
      setConfirmDiscard(false);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      notify(
        "error",
        t("Save failed: {error}", {
          error: fileErrorMessage(err, t("Operation failed")),
        }),
      );
    } finally {
      if (
        mountedRef.current &&
        saveTokenRef.current === token &&
        pathRef.current === targetPath
      )
        setSaving(false);
    }
  };

  if (!path) return null;
  const titleName = lastSegment(path);
  const canEdit =
    !!onSave && currentFile?.kind === "text" && currentFile.editable;
  // Only a text file can be rendered; other kinds have a view of their own.
  const renders = markdown && currentFile?.kind === "text";
  const rendered = renders && view === "rendered";

  return (
    <section className="file-preview">
      <header>
        <FiFile aria-hidden="true" />
        <span title={cwd ? hostPath(cwd, path) : path}>
          {titleName}
          {dirty ? " *" : ""}
        </span>
        {editing ? (
          <>
            <button
              type="button"
              className="crumb active"
              disabled={saving || !dirty}
              aria-label={t("Save file")}
              title={t("Save file")}
              onClick={() => void handleSave()}
            >
              <FiSave aria-hidden="true" />
            </button>
            <button
              type="button"
              className="crumb"
              disabled={saving}
              aria-label={t("Cancel editing")}
              title={t("Cancel editing")}
              onClick={requestCancelEdit}
            >
              <FiX aria-hidden="true" />
            </button>
          </>
        ) : (
          <>
            {renders && (
              // biome-ignore lint/a11y/useSemanticElements: a header's two-button view switch, not a form fieldset
              <div
                className="file-view-toggle"
                role="group"
                aria-label={t("View")}
              >
                <button
                  type="button"
                  className="crumb"
                  aria-pressed={rendered}
                  onClick={() => setView("rendered")}
                >
                  {t("Rendered")}
                </button>
                <button
                  type="button"
                  className="crumb"
                  aria-pressed={!rendered}
                  onClick={() => setView("source")}
                >
                  {t("Source")}
                </button>
              </div>
            )}
            {canEdit && (
              <button
                type="button"
                className="crumb"
                aria-label={t("Edit file")}
                title={t("Edit file")}
                onClick={enterEdit}
              >
                <FiEdit2 aria-hidden="true" />
              </button>
            )}
            {downloadUrl && (
              <a
                className="crumb file-download-link"
                href={downloadUrl}
                download={titleName}
                aria-label={t("Download file {path}", { path: titleName })}
                title={t("Download file {path}", { path: titleName })}
              >
                <FiDownload aria-hidden="true" />
              </a>
            )}
            <button
              type="button"
              className="crumb file-preview-close"
              aria-label={t("Close preview")}
              title={t("Close preview")}
              onClick={onClose}
            >
              <FiX aria-hidden="true" />
            </button>
          </>
        )}
      </header>

      {diskChanged &&
        editing &&
        !confirmDiscard &&
        !pendingSwitch &&
        !pendingClose && (
          <div className="file-unsaved-bar" role="status">
            <span>{t("File changed on disk.")}</span>
            <button
              type="button"
              className="crumb"
              disabled={saving}
              onClick={() => onDismissDiskChanged?.()}
            >
              {t("Keep editing")}
            </button>
            <button
              type="button"
              className="crumb danger"
              disabled={saving}
              onClick={() => {
                if (saving) return;
                setEditing(false);
                setDraft(null);
                setConfirmDiscard(false);
                onReloadFromDisk?.();
              }}
            >
              {t("Reload from disk")}
            </button>
          </div>
        )}

      {(confirmDiscard || pendingSwitch || pendingClose) && (
        <div className="file-unsaved-bar" role="alert">
          <span>{t("Discard unsaved changes?")}</span>
          <button
            type="button"
            className="crumb"
            disabled={saving}
            onClick={() => {
              setConfirmDiscard(false);
              onCancelSwitch?.();
            }}
          >
            {t("Keep editing")}
          </button>
          <button
            type="button"
            className="crumb danger"
            disabled={saving}
            onClick={() => {
              if (saving) return;
              setEditing(false);
              setDraft(null);
              setConfirmDiscard(false);
              if (pendingSwitch && onConfirmSwitch) onConfirmSwitch();
              else if (pendingClose) onClose();
            }}
          >
            {t("Discard")}
          </button>
        </div>
      )}

      {loading && <p role="status">{t("Reading…")}</p>}
      {!loading && error && <p role="alert">{error}</p>}
      {!error &&
        currentFile?.kind === "text" &&
        (editing ? (
          <textarea
            className="file-editor"
            // biome-ignore lint/a11y/noAutofocus: explicit edit action
            autoFocus
            spellCheck={false}
            value={editorValue}
            aria-label={t("Edit file")}
            disabled={saving}
            onChange={(event) => updateDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key.toLowerCase() === "s"
              ) {
                event.preventDefault();
                if (dirty) void handleSave();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                requestCancelEdit();
              } else if (event.key === "Tab") {
                event.preventDefault();
                const ta = event.currentTarget;
                const start = ta.selectionStart;
                const end = ta.selectionEnd;
                const value = ta.value;
                if (event.shiftKey) {
                  // Unindent selected line(s) by up to 2 leading spaces.
                  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
                  const block = value.slice(lineStart, end);
                  const lines = block.split("\n");
                  let removedFirst = 0;
                  let removedTotal = 0;
                  const unindented = lines
                    .map((ln, idx) => {
                      const cut = ln.startsWith("  ")
                        ? 2
                        : ln.startsWith("\t") || ln.startsWith(" ")
                          ? 1
                          : 0;
                      if (idx === 0) removedFirst = cut;
                      removedTotal += cut;
                      return ln.slice(cut);
                    })
                    .join("\n");
                  if (removedTotal === 0) return;
                  const nextText =
                    value.slice(0, lineStart) + unindented + value.slice(end);
                  updateDraft(nextText);
                  const nextStart = Math.max(lineStart, start - removedFirst);
                  const nextEnd = Math.max(nextStart, end - removedTotal);
                  requestAnimationFrame(() =>
                    ta.setSelectionRange(nextStart, nextEnd),
                  );
                } else if (start === end) {
                  const nextText = `${value.slice(0, start)}  ${value.slice(end)}`;
                  updateDraft(nextText);
                  requestAnimationFrame(() =>
                    ta.setSelectionRange(start + 2, start + 2),
                  );
                } else {
                  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
                  const block = value.slice(lineStart, end);
                  const lines = block.split("\n");
                  const indented = lines.map((ln) => `  ${ln}`).join("\n");
                  const nextText =
                    value.slice(0, lineStart) + indented + value.slice(end);
                  updateDraft(nextText);
                  requestAnimationFrame(() =>
                    ta.setSelectionRange(start + 2, end + lines.length * 2),
                  );
                }
              }
            }}
          />
        ) : rendered ? (
          <div className="file-preview-rendered">
            <Markdown text={currentFile.text} />
            {currentFile.limited && (
              <p className="inspector-note">
                {t("Preview truncated; this is not the whole file.")}
              </p>
            )}
          </div>
        ) : (
          <>
            <FilePreviewText path={currentFile.path} text={currentFile.text} />
            {currentFile.limited && (
              <p className="inspector-note">
                {t("Preview truncated; this is not the whole file.")}
              </p>
            )}
          </>
        ))}
      {!error && currentFile?.kind === "image" && rawUrl && (
        <div className="file-preview-image-wrap">
          <img
            className="file-preview-image"
            src={rawUrl}
            alt={currentFile.name}
          />
          <p className="inspector-note">
            {currentFile.name} · {formatFileSize(currentFile.size)}
          </p>
        </div>
      )}
      {!error && currentFile?.kind === "binary" && (
        <div className="file-preview-binary">
          <p>
            {t("Binary file ({size})", {
              size: formatFileSize(currentFile.size),
            })}
          </p>
          {downloadUrl && (
            <a
              className="file-download-btn"
              href={downloadUrl}
              download={titleName}
            >
              <FiDownload aria-hidden="true" />
              {t("Download")}
            </a>
          )}
        </div>
      )}
    </section>
  );
}
