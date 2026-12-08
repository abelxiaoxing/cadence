/** A file's text, image or binary view and its source editor: the content of
 * the centre preview layer. A Markdown file opens rendered and can be shown
 * as numbered source instead; editing is always on the source. */
import { memo, useEffect, useRef, useState } from "react";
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
import { fencedCode } from "../../../rich/code-fence";
import { detectLanguage } from "../../../rich/file-diff";
import { Markdown } from "../../rich/Markdown";

/** A previewed file's text through the Markdown code renderer: numbered
 * lines, a copy action and the bundled highlighter for a known extension.
 * Memoized, so a panel re-render never highlights the same text again. */
export const FilePreviewText = memo(function FilePreviewText({
  path,
  text,
}: {
  path: string;
  text: string;
}) {
  return <Markdown text={fencedCode(text, detectLanguage(path))} />;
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
  onDirtyChange?(dirty: boolean): void;
  onConfirmSwitch?(): void;
  /** Nothing waits for these edits any more: keep editing. */
  onCancelSwitch?(): void;
  onSave?(path: string, text: string): Promise<void>;
  onClose(): void;
}) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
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
  const dirty = editing && draft !== originalText;
  const markdown = path !== null && isMarkdownPath(path);

  useEffect(() => {
    onDirtyChange?.(dirty);
    if (!dirty) setConfirmDiscard(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // Reset edit state and invalidate any in-flight save when switching files.
  useEffect(() => {
    void path;
    ++saveTokenRef.current;
    setEditing(false);
    setDraft("");
    setSaving(false);
    setConfirmDiscard(false);
    setView("rendered");
  }, [path]);

  const enterEdit = () => {
    if (currentFile?.kind !== "text" || !currentFile.editable) return;
    setDraft(currentFile.text);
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
    setConfirmDiscard(false);
  };

  const handleSave = async () => {
    if (!path || !onSave || saving) return;
    const targetPath = path;
    const token = ++saveTokenRef.current;
    setSaving(true);
    try {
      await onSave(targetPath, draft);
      if (
        !mountedRef.current ||
        saveTokenRef.current !== token ||
        pathRef.current !== targetPath
      )
        return;
      setEditing(false);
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
            value={draft}
            aria-label={t("Edit file")}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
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
              }
            }}
          />
        ) : rendered ? (
          <div className="file-preview-rendered">
            <Markdown text={currentFile.text} />
            {currentFile.limited && (
              <p className="inspector-note">
                {t("File preview is limited; this is not the complete file.")}
              </p>
            )}
          </div>
        ) : (
          <>
            <FilePreviewText path={currentFile.path} text={currentFile.text} />
            {currentFile.limited && (
              <p className="inspector-note">
                {t("File preview is limited; this is not the complete file.")}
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
