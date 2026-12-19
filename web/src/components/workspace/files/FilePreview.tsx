/** A file's text, image or binary view and its source editor: the content of
 * the centre preview layer. A Markdown file opens rendered and can be shown
 * as numbered source instead; editing is always on the source. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FiDownload,
  FiEdit2,
  FiFile,
  FiLink,
  FiSave,
  FiX,
} from "react-icons/fi";
import {
  fileErrorMessage,
  formatFileSize,
  hostPath,
  isAbsolutePath,
  lastSegment,
  MACHINE_ROOT,
  type UserFileReadResult,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import { Markdown } from "../../rich/Markdown";
import { findAnchorTarget } from "../../rich/markdown-anchors";
import { FilePreviewText } from "./FilePreviewText";

export { FilePreviewText };

/** Text files named as Markdown open rendered. Only the extension decides. */
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

export function FilePreview({
  path,
  cwd,
  targetLine = null,
  targetLineTicket = 0,
  targetAnchor = null,
  targetAnchorTicket = 0,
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
  onReference,
  onClose,
}: {
  path: string | null;
  cwd?: string;
  targetLine?: number | null;
  targetLineTicket?: number;
  targetAnchor?: string | null;
  targetAnchorTicket?: number;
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
  onReference?(path: string): void;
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
  // When opening a Markdown file at a specific line number, start in source
  // view so the `.code-line` target exists and scrolls into view.
  const [view, setView] = useState<"rendered" | "source">(() =>
    targetLine !== null ? "source" : "rendered",
  );
  const mountedRef = useRef(true);
  const pathRef = useRef(path);
  pathRef.current = path;
  const targetLineRef = useRef(targetLine);
  targetLineRef.current = targetLine;
  const saveTokenRef = useRef(0);
  const renderedRef = useRef<HTMLDivElement>(null);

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
    setView(targetLineRef.current !== null ? "source" : "rendered");
  }, [path]);

  // Jumping to a specific line in an already-open Markdown file switches to
  // source view so the numbered line can scroll into view.
  useEffect(() => {
    void targetLineTicket;
    if (targetLine !== null) setView("source");
  }, [targetLine, targetLineTicket]);

  // Jumping to a `#section` anchor switches Markdown back to rendered view
  // and scrolls to the matching local heading once the file text is mounted.
  useEffect(() => {
    void targetAnchorTicket;
    if (targetAnchor && targetLine === null) setView("rendered");
  }, [targetAnchor, targetAnchorTicket, targetLine]);

  useEffect(() => {
    void targetAnchorTicket;
    if (
      !targetAnchor ||
      targetLine !== null ||
      editing ||
      !markdown ||
      view !== "rendered" ||
      currentFile?.kind !== "text"
    )
      return;
    const raf = requestAnimationFrame(() => {
      const container = renderedRef.current;
      if (!container) return;
      findAnchorTarget(container, targetAnchor)?.scrollIntoView?.({
        block: "start",
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [
    targetAnchor,
    targetAnchorTicket,
    targetLine,
    editing,
    markdown,
    view,
    currentFile,
  ]);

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

  const handleReferenceLine = useCallback(
    (line: number) => {
      const target = pathRef.current;
      if (!target || target === MACHINE_ROOT || !onReference) return;
      onReference(`${target}:${line}`);
    },
    [onReference],
  );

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
            {onReference && path !== MACHINE_ROOT && (
              <button
                type="button"
                className="crumb file-preview-ref"
                aria-label={t(
                  "Reference {path} in the chat (the agent reads it when needed)",
                  { path: titleName },
                )}
                title={t(
                  "Reference {path} in the chat (the agent reads it when needed)",
                  { path: titleName },
                )}
                onClick={() => onReference(path)}
              >
                <FiLink aria-hidden="true" />
              </button>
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
          <div className="file-preview-rendered" ref={renderedRef}>
            <Markdown
              text={currentFile.text}
              projectLinks={
                !isAbsolutePath(currentFile.path) &&
                currentFile.path !== MACHINE_ROOT
              }
              hostFilePath={
                !isAbsolutePath(currentFile.path) &&
                currentFile.path !== MACHINE_ROOT
                  ? currentFile.path
                  : undefined
              }
            />
            {currentFile.limited && (
              <p className="inspector-note">
                {t("Preview truncated; this is not the whole file.")}
              </p>
            )}
          </div>
        ) : (
          <>
            <FilePreviewText
              path={currentFile.path}
              text={currentFile.text}
              targetLine={targetLine}
              targetLineTicket={targetLineTicket}
              onReferenceLine={
                onReference && currentFile.path !== MACHINE_ROOT
                  ? handleReferenceLine
                  : undefined
              }
            />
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
