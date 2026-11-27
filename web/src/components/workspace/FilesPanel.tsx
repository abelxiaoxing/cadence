/* Adapted from pi-web-ui RightPanel.tsx: toolbar, path breadcrumbs, right-click
 * context menu, inline create/rename, cut/copy/paste/duplicate, drag-and-drop
 * upload, hidden-file toggle, recursive search tree, and inline text/image
 * preview & editing. MIT (c) 2026 xing-shuyin. */
import { FiFile, FiFolder } from "react-icons/fi";
import type { ConversationLocation } from "../../../../src/service/contracts/models.ts";
import {
  hostPath,
  lastSegment,
  type UserFileListing,
  type UserFileReadResult,
  type UserFilesClient,
} from "../../client/user-files";
import { useT } from "../../i18n/locale";
import { ContextMenu } from "../ui/ContextMenu";
import { FileDeleteDialog } from "./files/FileDeleteDialog";
import { FileDirectoryList } from "./files/FileDirectoryList";
import { FilePreview, FilePreviewText } from "./files/FilePreview";
import { findSearchNodeEntry, SearchTreeRows } from "./files/FileSearchTree";
import { FileToolbar } from "./files/FileToolbar";
import {
  buildFileMenuItems,
  type FileMenuActions,
  type FileMenuTarget,
} from "./files/file-menu";
import { InlineNameForm } from "./files/InlineNameForm";
import { useFilesPanel } from "./files/use-files-panel";

export {
  buildFileMenuItems,
  type FileMenuActions,
  type FileMenuTarget,
  FilePreview,
  FilePreviewText,
  hostPath,
};

export function FilesPanel({
  cwd: explicitCwd,
  location,
  home: providedHome,
  csrf,
  observed = "",
  filesClient: providedClient,
  initialListing,
  initialPreview,
  initialError,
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
  initialPreview?: UserFileReadResult;
  initialError?: string;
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
    initialPreview,
    initialError,
    onReference,
  });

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

      {state.listError && (
        <p className="inspector-note" role="alert">
          {state.listError}
        </p>
      )}

      <section
        ref={state.listRef}
        className="file-list"
        aria-label={t("File list")}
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
                selected={state.selected}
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
                onOpenFile={state.openFilePreview}
                onStartRename={state.startRename}
                onRenameChange={state.setRenameDraft}
                onRenameSubmit={state.submitRename}
                onRenameCancel={() => state.setRenaming(null)}
              />
              {state.searchTruncated && (
                <p className="inspector-note">
                  {t("More matches exist; refine the search query.")}
                </p>
              )}
            </>
          ) : (
            <p className="panel-empty">{t("No matching files")}</p>
          )
        ) : !state.listing && !state.listError ? (
          <p className="panel-empty" role="status">
            {t("Reading files…")}
          </p>
        ) : (
          <FileDirectoryList
            listing={state.listing}
            visibleEntries={state.visibleEntries}
            listError={state.listError}
            selected={state.selected}
            cutSrc={state.clipboard?.cut ? state.clipboard.src : null}
            renaming={state.renaming}
            renameDraft={state.renameDraft}
            renameBusy={state.renameBusy}
            onNavigate={state.navigateTo}
            onOpenFile={state.openFilePreview}
            onReference={onReference}
            onStartRename={state.startRename}
            onRenameChange={state.setRenameDraft}
            onRenameSubmit={state.submitRename}
            onRenameCancel={() => state.setRenaming(null)}
            onOpenButtonMenu={state.openButtonMenu}
          />
        )}
      </section>

      <FilePreview
        path={state.selected}
        cwd={baseCwd}
        loading={state.previewLoading}
        error={state.previewError}
        file={state.previewData}
        rawUrl={
          state.selected && baseCwd
            ? state.client.rawUrl(baseCwd, state.selected)
            : undefined
        }
        downloadUrl={
          state.selected && baseCwd
            ? state.client.rawUrl(baseCwd, state.selected, true)
            : undefined
        }
        pendingSwitch={state.pendingSelected}
        onDirtyChange={state.handleDirtyChange}
        onConfirmSwitch={state.confirmPendingSwitch}
        onCancelSwitch={() => state.setPendingSelected(null)}
        onSave={state.savePreviewText}
        onClose={state.closePreview}
      />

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
