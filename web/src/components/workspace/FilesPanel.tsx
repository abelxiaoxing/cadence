/* Adapted from pi-web-ui RightPanel.tsx: toolbar, path breadcrumbs, right-click
 * context menu, inline create/rename, cut/copy/paste/duplicate, drag-and-drop
 * upload, hidden-file toggle and recursive search tree. MIT (c) 2026 xing-shuyin.
 * Previewing and editing moved out to the centre layer (app/use-file-preview.ts
 * and files/FilePreviewLayer.tsx); this panel opens files into it. */
import { FiClipboard, FiFile, FiFolder, FiX } from "react-icons/fi";
import type { ConversationLocation } from "../../../../src/service/contracts/models.ts";
import {
  hostPath,
  lastSegment,
  type UserFileListing,
  type UserFilesClient,
} from "../../client/user-files";
import { useT } from "../../i18n/locale";
import { ContextMenu } from "../ui/ContextMenu";
import { FileDeleteDialog } from "./files/FileDeleteDialog";
import { FileDirectoryList } from "./files/FileDirectoryList";
import {
  findSearchNodeEntry,
  findSearchNodeWithParent,
  SearchTreeRows,
} from "./files/FileSearchTree";
import { FileToolbar } from "./files/FileToolbar";
import {
  buildFileMenuItems,
  type FileMenuActions,
  type FileMenuTarget,
} from "./files/file-menu";
import { InlineNameForm } from "./files/InlineNameForm";
import { type FilesPanelPreview, useFilesPanel } from "./files/use-files-panel";

export {
  buildFileMenuItems,
  type FileMenuActions,
  type FileMenuTarget,
  type FilesPanelPreview,
  hostPath,
};

/** Rows open nothing when no preview is wired in. */
const noPreview = () => {};

export function FilesPanel({
  cwd: explicitCwd,
  location,
  home: providedHome,
  csrf,
  observed = "",
  filesClient: providedClient,
  initialListing,
  initialError,
  preview,
  onReference,
}: {
  /** Base conversation directory; defaults to `location?.cwd`. */
  cwd?: string;
  location?: ConversationLocation;
  home?: string;
  csrf?: string;
  /** Triggers a quiet refresh when execution starts/stops/changes. */
  observed?: string;
  filesClient?: UserFilesClient;
  /** Optional initial state for SSR/unit tests. */
  initialListing?: UserFileListing;
  initialError?: string;
  /** The centre preview: its open file is the highlighted row. */
  preview?: FilesPanelPreview;
  onReference(path: string): void;
}) {
  const { t } = useT();
  const baseCwd = explicitCwd ?? location?.cwd ?? "";
  const state = useFilesPanel({
    baseCwd,
    providedHome,
    csrf,
    observed,
    providedClient,
    initialListing,
    initialError,
    preview,
    onReference,
  });
  const menuPath =
    state.menu && state.menu.target.kind !== "list" && state.menuItems.length
      ? state.menu.target.entry.path
      : undefined;
  const openButtonMenu: typeof state.openButtonMenu = (event, target) => {
    // Pointer activation does not focus buttons in every browser.
    event.currentTarget.focus({ preventScroll: true });
    state.openButtonMenu(event, target);
  };
  const selected = preview?.path ?? null;
  const openFilePreview = preview?.openFilePreview ?? noPreview;

  return (
    <div className="files-panel">
      <FileToolbar
        baseCwd={baseCwd}
        homeDir={state.homeDir}
        absPath={state.listing?.absPath}
        currentPath={state.currentPath}
        atProject={state.atProject}
        atHome={state.atHome}
        canMutateHere={state.canMutateHere}
        showHidden={state.showHidden}
        searching={state.searching}
        searchQuery={state.searchQuery}
        crumbs={state.crumbs}
        uploads={state.upload.uploads}
        onNavigate={state.navigateTo}
        onStartCreate={state.startCreate}
        onStartUpload={state.upload.startUploadPicker}
        onToggleShowHidden={state.toggleShowHidden}
        onToggleSearching={() => {
          if (state.searching) state.setSearchQuery("");
          state.setSearching((v) => !v);
        }}
        onSearchQueryChange={state.setSearchQuery}
        onCloseSearch={() => {
          state.setSearchQuery("");
          state.setSearching(false);
        }}
        onRefresh={state.refreshAll}
        onDismissUpload={state.upload.dismissUpload}
      />

      {state.clipboard && (
        <div className="files-clipboard-bar" role="status">
          <FiClipboard aria-hidden="true" />
          <span className="files-clipboard-label" title={state.clipboard.src}>
            {t(state.clipboard.cut ? "Cut: {name}" : "Copied: {name}", {
              name: lastSegment(state.clipboard.src),
            })}
          </span>
          {state.canMutateHere && (
            <button
              type="button"
              className="crumb active"
              disabled={state.copyBusy}
              aria-busy={state.copyBusy || undefined}
              title={state.currentPath || baseCwd || undefined}
              onClick={() => state.pasteClipboard(state.currentPath)}
            >
              {t("Paste here")}
            </button>
          )}
          <button
            type="button"
            className="crumb"
            aria-label={t("Clear clipboard")}
            title={t("Clear clipboard")}
            onClick={state.clearClipboard}
          >
            <FiX aria-hidden="true" />
          </button>
        </div>
      )}

      {state.listError && (
        <p className="inspector-note" role="alert">
          {state.listError}
        </p>
      )}

      <section
        ref={state.listRef}
        className="file-list"
        aria-label={t("File list")}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
            return;
          const target = event.target as HTMLElement | null;
          if (
            !target ||
            target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA"
          )
            return;
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            const row = target.closest<HTMLElement>(".file-item");
            if (!row) return;
            const focusPath = (path: string) => {
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>(
                  ".file-item[data-path]",
                ),
              );
              const match = items.find((item) => item.dataset.path === path);
              match
                ?.querySelector<HTMLButtonElement>("button.file-main")
                ?.focus();
            };
            if (state.trimmedSearch) {
              const rowPath = row.dataset.path;
              if (rowPath === undefined) return;
              const found = findSearchNodeWithParent(state.searchTree, rowPath);
              if (!found) return;
              const { node, parent } = found;
              if (event.key === "ArrowRight") {
                if (!node.directory) return;
                const isCollapsed = state.collapsedDirs.includes(node.path);
                if (isCollapsed) {
                  event.preventDefault();
                  state.setCollapsedDirs((prev) =>
                    prev.filter((p) => p !== node.path),
                  );
                } else if (node.children.length > 0) {
                  event.preventDefault();
                  focusPath(node.children[0].path);
                }
                return;
              }
              if (node.directory && !state.collapsedDirs.includes(node.path)) {
                event.preventDefault();
                state.setCollapsedDirs((prev) => [...prev, node.path]);
              } else if (parent) {
                event.preventDefault();
                focusPath(parent.path);
              }
              return;
            }
            if (!target.closest("button.file-main, button.file-item.dir"))
              return;
            if (event.key === "ArrowRight") {
              if (
                row.dataset.type === "dir" &&
                row.dataset.path !== undefined
              ) {
                event.preventDefault();
                state.navigateTo(row.dataset.path);
              }
              return;
            }
            if (state.listing && state.listing.parent !== null) {
              event.preventDefault();
              state.navigateTo(state.listing.parent);
            }
            return;
          }
          if (
            event.key !== "ArrowDown" &&
            event.key !== "ArrowUp" &&
            event.key !== "Home" &&
            event.key !== "End"
          )
            return;
          const rows = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button.file-main, button.file-item.dir",
            ),
          );
          if (!rows.length) return;
          const currentRowBtn =
            target.closest<HTMLButtonElement>(
              "button.file-main, button.file-item.dir",
            ) ??
            target
              .closest<HTMLElement>(".file-item")
              ?.querySelector<HTMLButtonElement>("button.file-main") ??
            (target as HTMLButtonElement);
          const idx = rows.indexOf(currentRowBtn);
          let next = 0;
          if (event.key === "Home") next = 0;
          else if (event.key === "End") next = rows.length - 1;
          else if (idx < 0)
            next = event.key === "ArrowDown" ? 0 : rows.length - 1;
          else
            next =
              (idx + (event.key === "ArrowDown" ? 1 : -1) + rows.length) %
              rows.length;
          event.preventDefault();
          rows[next]?.focus();
        }}
        onContextMenu={(event) => {
          const row = (event.target as Element | null)?.closest(
            ".file-item",
          ) as HTMLElement | null;
          if (row) {
            if (row.classList.contains("file-inline-form")) return;
            const rowPath = row.dataset.path;
            if (rowPath === undefined) {
              event.preventDefault();
              return;
            }
            const entry = state.trimmedSearch
              ? findSearchNodeEntry(state.searchTree, rowPath)
              : state.listing?.entries.find((e) => e.path === rowPath);
            if (entry) {
              state.openContextMenu(event, {
                kind: entry.directory ? "dir" : "file",
                entry,
              });
            }
            return;
          }
          state.openContextMenu(event, {
            kind: "list",
            dir: state.currentPath,
            label: state.currentPath || lastSegment(baseCwd),
          });
        }}
        onDragOver={(event) => {
          if (!state.canMutateHere || !state.upload.isFileDrag(event)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "copy";
          state.upload.applyDropHighlight(
            state.upload.dropTargetDir(event.target),
          );
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget &&
            event.currentTarget.contains(event.relatedTarget as Node)
          )
            return;
          state.upload.clearDropHighlight();
        }}
        onDrop={(event) => {
          state.upload.clearDropHighlight();
          if (!state.canMutateHere || !state.upload.isFileDrag(event)) return;
          event.preventDefault();
          event.stopPropagation();
          const dropped = Array.from(event.dataTransfer?.files ?? []);
          if (dropped.length > 0)
            state.upload.uploadFiles(
              state.upload.dropTargetDir(event.target),
              dropped,
            );
        }}
        onDragEnd={state.upload.clearDropHighlight}
      >
        <input
          ref={state.upload.fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            if (picked.length > 0)
              state.upload.uploadFiles(
                state.upload.uploadDirRef.current,
                picked,
              );
          }}
        />

        {state.creating && (
          <InlineNameForm
            icon={state.creating.kind === "dir" ? <FiFolder /> : <FiFile />}
            prefix={
              state.creating.dir !== state.currentPath
                ? state.creating.dirLabel
                : null
            }
            value={state.createDraft}
            placeholder={
              state.creating.kind === "dir"
                ? t("Folder name or path/to/folder")
                : t("File name or path/to/file")
            }
            ariaLabel={
              state.creating.kind === "dir" ? t("New folder") : t("New file")
            }
            busy={state.createBusy}
            onChange={state.setCreateDraft}
            onSubmit={state.submitCreate}
            onCancel={() => state.setCreating(null)}
          />
        )}

        {!baseCwd ? (
          <p className="panel-empty" role="status">
            {t("No folder selected.")}
          </p>
        ) : state.trimmedSearch ? (
          state.searchLoading ? (
            <p className="panel-empty" role="status">
              {t("Searching files…")}
            </p>
          ) : state.searchTree.length > 0 ? (
            <>
              <SearchTreeRows
                nodes={state.searchTree}
                depth={0}
                collapsed={state.collapsedDirs}
                selected={selected}
                cutSrc={state.clipboard?.cut ? state.clipboard.src : null}
                renaming={state.renaming}
                renameDraft={state.renameDraft}
                renameBusy={state.renameBusy}
                onToggle={(dir) =>
                  state.setCollapsedDirs((prev) =>
                    prev.includes(dir)
                      ? prev.filter((p) => p !== dir)
                      : [...prev, dir],
                  )
                }
                onOpenDir={state.navigateTo}
                onOpenFile={openFilePreview}
                onReference={onReference}
                menuPath={menuPath}
                onOpenButtonMenu={openButtonMenu}
                onStartRename={state.startRename}
                onRenameChange={state.setRenameDraft}
                onRenameSubmit={state.submitRename}
                onRenameCancel={() => state.setRenaming(null)}
              />
              {state.searchTruncated && (
                <p className="inspector-note">
                  {t("Too many matches; narrow the search.")}
                </p>
              )}
            </>
          ) : (
            <p className="panel-empty">{t("No matching files")}</p>
          )
        ) : !state.listing && !state.listError ? (
          <p className="quiet-loading" role="status">
            <span className="working-spin" aria-hidden="true" />
            <span className="visually-hidden">{t("Reading files…")}</span>
          </p>
        ) : (
          <FileDirectoryList
            listing={state.listing}
            visibleEntries={state.visibleEntries}
            listError={state.listError}
            selected={selected}
            cutSrc={state.clipboard?.cut ? state.clipboard.src : null}
            renaming={state.renaming}
            renameDraft={state.renameDraft}
            renameBusy={state.renameBusy}
            onNavigate={state.navigateTo}
            onOpenFile={openFilePreview}
            onReference={onReference}
            onStartRename={state.startRename}
            onRenameChange={state.setRenameDraft}
            onRenameSubmit={state.submitRename}
            onRenameCancel={() => state.setRenaming(null)}
            menuPath={menuPath}
            onOpenButtonMenu={openButtonMenu}
          />
        )}
      </section>

      {state.menu && state.menuItems.length > 0 && (
        <ContextMenu
          x={state.menu.x}
          y={state.menu.y}
          label={
            state.menu.target.kind === "list"
              ? state.menu.target.label || t("File list")
              : state.menu.target.entry.name
          }
          items={state.menuItems}
          onClose={() => state.setMenu(null)}
        />
      )}

      {state.deleting && (
        <FileDeleteDialog
          entry={state.deleting}
          baseCwd={baseCwd}
          busy={state.deleteBusy}
          onClose={() => state.setDeleting(null)}
          onConfirm={state.confirmDelete}
        />
      )}
    </div>
  );
}
