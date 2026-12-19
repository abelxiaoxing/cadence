/** One file over the whole centre column, in AppShell's overlay slot. The chat
 * under it stays mounted but inert; the file tree stays usable, so another
 * row replaces this file without closing the layer. */
import { type KeyboardEvent, useLayoutEffect, useRef } from "react";
import { isComposingEvent } from "../../../app/use-app-shortcuts";
import type { UserFileReadResult } from "../../../client/user-files";
import { FilePreview } from "./FilePreview";

/** The row's button for a still-listed file: where keyboard focus returns. */
function fileRow(path: string | null): HTMLElement | null {
  if (path === null || typeof document === "undefined") return null;
  for (const row of document.querySelectorAll<HTMLElement>(
    ".file-item[data-path]",
  )) {
    if (row.dataset.path !== path) continue;
    return row.querySelector<HTMLElement>("button.file-main") ?? row;
  }
  return null;
}

export function FilePreviewLayer({
  path,
  cwd,
  preview,
  onReference,
}: {
  /** The open file's path inside `cwd`. */
  path: string;
  cwd: string;
  /** The app-level preview's state and actions (app/use-file-preview.ts). */
  preview: {
    file?: UserFileReadResult;
    openerSource?: "tree" | "chat";
    targetLine?: number | null;
    targetLineTicket?: number;
    targetAnchor?: string | null;
    targetAnchorTicket?: number;
    autoEditTicket?: number;
    loading: boolean;
    error: string | null;
    diskChanged?: boolean;
    pendingPath: string | null;
    pendingClose: boolean;
    rawUrl(path: string, download?: boolean): string;
    handleDirtyChange(dirty: boolean): void;
    dismissDiskChanged?(): void;
    reloadFromDisk?(): void;
    confirmPendingSwitch(): void;
    cancelPendingSwitch(): void;
    /** Closes, or returns false after asking to confirm discarding edits. */
    requestClose(options?: {
      restoreFocus?: boolean;
      closeIfClean?: boolean;
    }): boolean;
    closePreview(options?: { restoreFocus?: boolean }): void;
    consumeRestoreFocus?(): boolean;
    savePreviewText(path: string, text: string): Promise<void>;
  };
  onReference?(path: string): void;
}) {
  const layer = useRef<HTMLElement>(null);
  const pathRef = useRef(path);
  pathRef.current = path;
  const sourceRef = useRef(preview.openerSource ?? "tree");
  sourceRef.current = preview.openerSource ?? "tree";
  const consumeRestoreFocusRef = useRef(preview.consumeRestoreFocus);
  consumeRestoreFocusRef.current = preview.consumeRestoreFocus;

  // Focus enters the layer, leaving the chat that has just become inert.
  useLayoutEffect(() => {
    const control = (node: Element | null | undefined): HTMLElement | null =>
      node instanceof HTMLElement ? node : null;
    const opener = control(document.activeElement);
    control(layer.current?.querySelector(".file-preview-close"))?.focus({
      preventScroll: true,
    });
    // Closing hands focus back to the originating control: chat links return
    // directly to the chat trigger rather than jumping into the file tree.
    return () => {
      if (consumeRestoreFocusRef.current && !consumeRestoreFocusRef.current())
        return;
      const target =
        sourceRef.current === "chat"
          ? opener?.isConnected
            ? opener
            : fileRow(pathRef.current)
          : (fileRow(pathRef.current) ?? (opener?.isConnected ? opener : null));
      target?.focus({ preventScroll: true });
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // The editor cancels editing itself and an open context menu handles
    // Escape first; neither reaches here unmarked. Ignore IME composition so
    // cancelling an input-method candidate never closes the preview layer.
    if (
      isComposingEvent(event) ||
      event.key !== "Escape" ||
      event.defaultPrevented
    )
      return;
    event.preventDefault();
    preview.requestClose();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the layer only forwards Escape to its guarded close; its buttons handle the rest
    <section className="file-preview-layer" ref={layer} onKeyDown={onKeyDown}>
      <FilePreview
        path={path}
        cwd={cwd}
        targetLine={preview.targetLine}
        targetLineTicket={preview.targetLineTicket}
        targetAnchor={preview.targetAnchor}
        targetAnchorTicket={preview.targetAnchorTicket}
        autoEditTicket={preview.autoEditTicket}
        loading={preview.loading}
        error={preview.error}
        file={preview.file}
        rawUrl={preview.rawUrl(path)}
        downloadUrl={preview.rawUrl(path, true)}
        pendingSwitch={preview.pendingPath}
        pendingClose={preview.pendingClose}
        diskChanged={preview.diskChanged}
        onDismissDiskChanged={preview.dismissDiskChanged}
        onReloadFromDisk={preview.reloadFromDisk}
        onDirtyChange={preview.handleDirtyChange}
        onConfirmSwitch={preview.confirmPendingSwitch}
        onCancelSwitch={preview.cancelPendingSwitch}
        onSave={preview.savePreviewText}
        onReference={onReference}
        onClose={preview.closePreview}
      />
    </section>
  );
}
