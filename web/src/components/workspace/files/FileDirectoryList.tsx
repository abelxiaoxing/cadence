/** Directory entry rows with inline rename, chat reference button, and context menu triggers. */
import type { MouseEvent } from "react";
import { FiFile, FiFolder, FiLink, FiMoreHorizontal } from "react-icons/fi";
import { LazyFilePreviewLayer } from "../../../app/lazy-views";
import {
  isHiddenName,
  isProtectedRootPath,
  MACHINE_ROOT,
  renameSelectionRange,
  type UserFileEntry,
  type UserFileListing,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import type { FileMenuTarget } from "./file-menu";
import { InlineNameForm } from "./InlineNameForm";

export function FileDirectoryList({
  listing,
  visibleEntries,
  listError,
  selected,
  cutSrc,
  renaming,
  renameDraft,
  renameBusy,
  onNavigate,
  onOpenFile,
  onReference,
  onStartRename,
  onRenameChange,
  onRenameSubmit,
  onRenameCancel,
  menuPath,
  onOpenButtonMenu,
}: {
  listing?: UserFileListing;
  visibleEntries?: readonly UserFileEntry[];
  listError: string | null;
  selected: string | null;
  cutSrc: string | null;
  renaming: UserFileEntry | null;
  renameDraft: string;
  renameBusy: boolean;
  onNavigate(path: string): void;
  onOpenFile(path: string): void;
  onReference(path: string): void;
  onStartRename(entry: UserFileEntry): void;
  onRenameChange(value: string): void;
  onRenameSubmit(): void;
  onRenameCancel(): void;
  menuPath?: string;
  onOpenButtonMenu(
    event: MouseEvent<HTMLButtonElement>,
    target: FileMenuTarget,
  ): void;
}) {
  const { t } = useT();

  return (
    <>
      {listing && listing.parent !== null && (
        <button
          type="button"
          className="file-item dir"
          aria-label={t("Parent folder")}
          title={t("Parent folder")}
          onClick={() => onNavigate(listing.parent ?? "")}
        >
          <FiFolder className="file-icon" aria-hidden="true" />
          <span className="file-name">..</span>
        </button>
      )}
      {visibleEntries?.map((entry) =>
        renaming?.path === entry.path ? (
          <InlineNameForm
            key={entry.path}
            icon={entry.directory ? <FiFolder /> : <FiFile />}
            value={renameDraft}
            placeholder={entry.name}
            ariaLabel={t("Rename")}
            selectionRange={renameSelectionRange(entry.name, entry.directory)}
            busy={renameBusy}
            onChange={onRenameChange}
            onSubmit={onRenameSubmit}
            onCancel={onRenameCancel}
          />
        ) : (
          <div
            key={entry.path}
            className={`file-item ${entry.directory ? "dir" : "file"}${selected === entry.path ? " selected" : ""}${cutSrc === entry.path ? " cut" : ""}${isHiddenName(entry.name) ? " hidden-entry" : ""}`}
            data-type={entry.directory ? "dir" : "file"}
            data-path={entry.path}
          >
            <button
              type="button"
              className="file-main"
              aria-current={selected === entry.path ? "true" : undefined}
              title={entry.path}
              onMouseEnter={
                entry.directory
                  ? undefined
                  : () => void LazyFilePreviewLayer.preload()
              }
              onFocus={
                entry.directory
                  ? undefined
                  : () => void LazyFilePreviewLayer.preload()
              }
              onClick={() => {
                if (entry.directory) onNavigate(entry.path);
                else onOpenFile(entry.path);
              }}
              onKeyDown={(event) => {
                if (event.key === "F2" && !isProtectedRootPath(entry.path)) {
                  event.preventDefault();
                  onStartRename(entry);
                }
              }}
            >
              {entry.directory ? (
                <FiFolder className="file-icon" aria-hidden="true" />
              ) : (
                <FiFile className="file-icon" aria-hidden="true" />
              )}
              <span className="file-name">{entry.name}</span>
              {entry.symlink ? (
                <span className="file-symlink-tag" aria-hidden="true">
                  ↗
                </span>
              ) : null}
            </button>
            {entry.path !== MACHINE_ROOT && (
              <button
                type="button"
                className="file-attach ref"
                aria-label={t(
                  entry.directory
                    ? "Link folder path {path} to the chat"
                    : "Reference {path} in the chat (the agent reads it when needed)",
                  { path: entry.name },
                )}
                title={t(
                  entry.directory
                    ? "Link folder path {path} to the chat"
                    : "Reference {path} in the chat (the agent reads it when needed)",
                  { path: entry.name },
                )}
                onClick={() => onReference(entry.path)}
              >
                <FiLink aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="file-attach more"
              aria-label={t("More actions for {path}", {
                path: entry.name,
              })}
              title={t("More actions")}
              aria-haspopup="menu"
              aria-expanded={menuPath === entry.path}
              onClick={(event) =>
                onOpenButtonMenu(event, {
                  kind: entry.directory ? "dir" : "file",
                  entry,
                })
              }
            >
              <FiMoreHorizontal aria-hidden="true" />
            </button>
          </div>
        ),
      )}
      {!listError && visibleEntries?.length === 0 && (
        <p className="panel-empty">{t("No visible files")}</p>
      )}
      {listing?.limited && (
        <p className="inspector-note">{t("List truncated.")}</p>
      )}
    </>
  );
}
