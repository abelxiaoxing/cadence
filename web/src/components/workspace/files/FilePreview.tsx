/** A file's text, image or binary view and its source editor: the content of
 * the centre preview layer. A Markdown file opens rendered and can be shown
 * as numbered source instead; editing is always on the source. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FiDownload,
  FiEdit2,
  FiFile,
  FiLink,
  FiList,
  FiSave,
  FiX,
} from "react-icons/fi";
import { isComposingEvent } from "../../../app/use-app-shortcuts";
import {
  fileErrorMessage,
  formatFileSize,
  hostPath,
  isAbsolutePath,
  lastSegment,
  MACHINE_ROOT,
  parentWireOf,
  type UserFileReadResult,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import {
  assignHeadingIds,
  shouldShowToc,
  type TocHeading,
} from "../../../review/preview-toc";
import { CopyButton } from "../../rich/CopyButton";
import { Markdown } from "../../rich/Markdown";
import { findAnchorTarget } from "../../rich/markdown-anchors";
import {
  handleImageZoomKey,
  ImageZoomControls,
  zoomStep,
} from "../ImageLightbox";
import { FilePreviewText } from "./FilePreviewText";

export { FilePreviewText };

function FilePreviewImage({
  rawUrl,
  name,
  fileSize,
}: {
  rawUrl: string;
  name: string;
  fileSize: number;
}) {
  const { t } = useT();
  const imageRef = useRef<HTMLImageElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void rawUrl;
    setSize({ width: 0, height: 0 });
    setZoom(null);
    setFailed(false);
    const img = imageRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      setSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, [rawUrl]);

  const changeZoom = useCallback(
    (factor: number) => {
      if (!size.width) return;
      const fitted = (imageRef.current?.clientWidth || size.width) / size.width;
      setZoom((current) => zoomStep(current ?? fitted, factor));
    },
    [size.width],
  );

  useEffect(() => {
    if (
      !size.width ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingEvent(event)) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.(
          'input, textarea, select, [contenteditable], dialog[open], [role="dialog"][aria-modal="true"]',
        )
      )
        return;
      if (
        typeof document !== "undefined" &&
        typeof document.querySelector === "function" &&
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]',
        )
      )
        return;
      handleImageZoomKey(event, true, changeZoom, setZoom);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [size.width, changeZoom]);

  return (
    <>
      <div
        className={`file-preview-image-wrap${zoom === null ? "" : " is-zoomed"}`}
      >
        {!failed && (
          <img
            ref={imageRef}
            className="file-preview-image"
            src={rawUrl}
            alt={name}
            style={
              zoom === null || !size.width
                ? undefined
                : { width: size.width * zoom, height: size.height * zoom }
            }
            onDoubleClick={() => {
              if (!size.width) return;
              setZoom((current) => (current === null ? 1 : null));
            }}
            onLoad={(event) =>
              setSize({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })
            }
            onError={() => setFailed(true)}
          />
        )}
        {failed && <p role="alert">{t("Image unavailable.")}</p>}
        <p className="inspector-note">
          {name} · {formatFileSize(fileSize)}
        </p>
      </div>
      <ImageZoomControls
        size={size}
        zoom={zoom}
        onChangeZoom={changeZoom}
        onSetZoom={setZoom}
      />
    </>
  );
}

/** Replace a textarea range through `insertText` when supported so the
 * browser's native undo stack stays intact, with a controlled fallback. */
function replaceTextareaRange(
  ta: HTMLTextAreaElement,
  start: number,
  end: number,
  replacement: string,
  nextStart: number,
  nextEnd: number,
  fallbackUpdate: (next: string) => void,
) {
  ta.setSelectionRange(start, end);
  let applied = false;
  if (
    typeof document !== "undefined" &&
    typeof document.execCommand === "function"
  ) {
    try {
      applied = document.execCommand("insertText", false, replacement);
    } catch {
      applied = false;
    }
  }
  if (applied) {
    if (ta.selectionStart !== nextStart || ta.selectionEnd !== nextEnd)
      ta.setSelectionRange(nextStart, nextEnd);
    return;
  }
  const nextText = ta.value.slice(0, start) + replacement + ta.value.slice(end);
  if (typeof ta.setRangeText === "function")
    ta.setRangeText(replacement, start, end, "end");
  fallbackUpdate(nextText);
  requestAnimationFrame(() => {
    if (ta.isConnected !== false) ta.setSelectionRange(nextStart, nextEnd);
  });
}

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
  autoEditTicket = 0,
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
  /** Monotonic ticket asking an editable text file to open straight into edit mode. */
  autoEditTicket?: number;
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
  const [tocOpen, setTocOpen] = useState(false);
  const [tocItems, setTocItems] = useState<TocHeading[]>([]);
  const mountedRef = useRef(true);
  const pathRef = useRef(path);
  pathRef.current = path;
  const targetLineRef = useRef(targetLine);
  targetLineRef.current = targetLine;
  const saveTokenRef = useRef(0);
  const sectionRef = useRef<HTMLElement>(null);
  const renderedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingEditLineRef = useRef<number | null>(null);
  const consumedAutoEditRef = useRef(0);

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
    setTocOpen(false);
    setTocItems([]);
    setView(targetLineRef.current !== null ? "source" : "rendered");
  }, [path]);

  useEffect(() => {
    if (
      editing ||
      !markdown ||
      view !== "rendered" ||
      currentFile?.kind !== "text"
    ) {
      setTocItems((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const container = renderedRef.current;
    if (!container) {
      setTocItems((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const headings = Array.from(
      container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"),
    );
    setTocItems(
      assignHeadingIds(
        headings.map((heading) => ({
          level: Number(heading.tagName[1]) || 1,
          label: heading.textContent ?? "",
        })),
      ),
    );
  }, [editing, markdown, view, currentFile]);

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

  // Open a newly created editable text file directly into edit mode once loaded.
  useEffect(() => {
    if (
      !autoEditTicket ||
      consumedAutoEditRef.current === autoEditTicket ||
      !currentFile
    )
      return;
    consumedAutoEditRef.current = autoEditTicket;
    if (currentFile.kind === "text" && currentFile.editable && onSave) {
      setDraft(null);
      setEditing(true);
      setConfirmDiscard(false);
    }
  }, [autoEditTicket, currentFile, onSave]);

  useEffect(() => {
    void path;
    if (!editing) return;
    const ta = textareaRef.current;
    if (ta && document.activeElement !== ta) {
      ta.focus({ preventScroll: true });
    }
  }, [editing, path]);

  const enterEdit = () => {
    if (currentFile?.kind !== "text" || !currentFile.editable) return;
    pendingEditLineRef.current = targetLine;
    setDraft(null);
    setEditing(true);
    setConfirmDiscard(false);
  };

  useEffect(() => {
    if (!editing || pendingEditLineRef.current === null) return;
    const lineNo = pendingEditLineRef.current;
    pendingEditLineRef.current = null;
    const ta = textareaRef.current;
    if (!ta) return;
    const text = ta.value;
    let offset = 0;
    let current = 1;
    while (current < lineNo) {
      const nl = text.indexOf("\n", offset);
      if (nl < 0) break;
      offset = nl + 1;
      current++;
    }
    ta.setSelectionRange(offset, offset);
    const totalLines = Math.max(1, text.split("\n").length);
    const raf = requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      const ratio = Math.max(0, (current - 1) / totalLines);
      node.scrollTop = Math.max(
        0,
        ratio * node.scrollHeight - node.clientHeight / 3,
      );
    });
    return () => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, [editing]);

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
    const savedText = editorValue;
    const token = ++saveTokenRef.current;
    setSaving(true);
    try {
      await onSave(targetPath, savedText);
      if (
        !mountedRef.current ||
        saveTokenRef.current !== token ||
        pathRef.current !== targetPath
      )
        return;
      setDraft((prev) => (prev === savedText ? null : prev));
      setConfirmDiscard(false);
      // Clicking Save disables the button once clean; return focus to the
      // editor only if focus stayed in the preview or dropped to document.body,
      // never stealing focus from another control the user moved to during save.
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        const active = document.activeElement;
        const shouldReturnFocus =
          !active ||
          active === document.body ||
          Boolean(sectionRef.current?.contains(active));
        if (
          mountedRef.current &&
          pathRef.current === targetPath &&
          node &&
          active !== node &&
          shouldReturnFocus
        ) {
          node.focus({ preventScroll: true });
        }
      });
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
  const parentDir = path !== MACHINE_ROOT ? parentWireOf(path) : "";
  const parentPrefix =
    parentDir === "/" ? "/" : parentDir ? `${parentDir}/` : "";
  const canEdit =
    !!onSave && currentFile?.kind === "text" && currentFile.editable;
  // Only a text file can be rendered; other kinds have a view of their own.
  const renders = markdown && currentFile?.kind === "text";
  const rendered = renders && view === "rendered";
  const hasToc = rendered && !editing && shouldShowToc(tocItems);
  const exitEditLabel = dirty ? t("Cancel editing") : t("Done editing");

  return (
    <section className="file-preview" ref={sectionRef}>
      <header>
        <FiFile aria-hidden="true" />
        <span
          className="file-preview-title"
          title={cwd ? hostPath(cwd, path) : path}
        >
          {parentPrefix && (
            <span className="file-preview-dir">{parentPrefix}</span>
          )}
          <strong className="file-preview-name">{titleName}</strong>
          {dirty && <span className="file-preview-dirty"> *</span>}
        </span>
        {path !== MACHINE_ROOT && (
          <CopyButton
            text={path}
            className="crumb file-preview-copy"
            label={t("Copy relative path")}
          />
        )}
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
              aria-label={exitEditLabel}
              title={exitEditLabel}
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
            {hasToc && (
              <button
                type="button"
                className="crumb"
                aria-pressed={tocOpen}
                aria-label={t("Outline")}
                title={t("Outline")}
                onClick={() => setTocOpen((open) => !open)}
              >
                <FiList aria-hidden="true" />
              </button>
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

      {loading && (
        <p className="quiet-loading" role="status">
          <span className="working-spin" aria-hidden="true" />
          <span className="visually-hidden">{t("Reading…")}</span>
        </p>
      )}
      {!loading && error && <p role="alert">{error}</p>}
      {!error &&
        currentFile?.kind === "text" &&
        (editing ? (
          <textarea
            ref={textareaRef}
            className="file-editor"
            // biome-ignore lint/a11y/noAutofocus: explicit edit action
            autoFocus
            spellCheck={false}
            value={editorValue}
            aria-label={t("Edit file")}
            readOnly={saving}
            onChange={(event) => {
              if (!saving) updateDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key.toLowerCase() === "s"
              ) {
                event.preventDefault();
                if (!saving && dirty) void handleSave();
              } else if (isComposingEvent(event)) {
                return;
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                requestCancelEdit();
              } else if (event.key === "Tab") {
                event.preventDefault();
                if (saving) return;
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
                  const nextStart = Math.max(lineStart, start - removedFirst);
                  const nextEnd = Math.max(nextStart, end - removedTotal);
                  replaceTextareaRange(
                    ta,
                    lineStart,
                    end,
                    unindented,
                    nextStart,
                    nextEnd,
                    updateDraft,
                  );
                } else if (start === end) {
                  replaceTextareaRange(
                    ta,
                    start,
                    end,
                    "  ",
                    start + 2,
                    start + 2,
                    updateDraft,
                  );
                } else {
                  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
                  const block = value.slice(lineStart, end);
                  const lines = block.split("\n");
                  const indented = lines.map((ln) => `  ${ln}`).join("\n");
                  replaceTextareaRange(
                    ta,
                    lineStart,
                    end,
                    indented,
                    start + 2,
                    end + lines.length * 2,
                    updateDraft,
                  );
                }
              }
            }}
          />
        ) : rendered ? (
          <div className="file-preview-rendered-wrap">
            {hasToc && tocOpen && (
              <nav className="file-preview-toc" aria-label={t("Outline")}>
                {tocItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`file-preview-toc-item level-${item.level}`}
                    onClick={() => {
                      if (!renderedRef.current) return;
                      findAnchorTarget(
                        renderedRef.current,
                        item.id,
                      )?.scrollIntoView?.({ block: "start" });
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </nav>
            )}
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
        <FilePreviewImage
          rawUrl={rawUrl}
          name={currentFile.name}
          fileSize={currentFile.size}
        />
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
