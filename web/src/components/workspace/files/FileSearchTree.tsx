/** Recursive search tree view and entry lookup for FilesPanel. */
import { Fragment, type MouseEvent } from "react";
import {
  FiChevronDown,
  FiChevronRight,
  FiFile,
  FiFolder,
  FiLink,
  FiMoreHorizontal,
} from "react-icons/fi";
import {
  isProtectedRootPath,
  MACHINE_ROOT,
  renameSelectionRange,
  type SearchTreeNode,
  type UserFileEntry,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import type { FileMenuTarget } from "./file-menu";
import { InlineNameForm } from "./InlineNameForm";

export function findSearchNodeEntry(
  nodes: readonly SearchTreeNode[],
  targetPath: string,
): UserFileEntry | null {
  for (const node of nodes) {
    if (node.path === targetPath) {
      return {
        name: node.name,
        path: node.path,
        directory: node.directory,
      };
    }
    if (node.children.length > 0) {
      const nested = findSearchNodeEntry(node.children, targetPath);
      if (nested) return nested;
    }
  }
  return null;
}

export function findSearchNodeWithParent(
  nodes: readonly SearchTreeNode[],
  targetPath: string,
  parent: SearchTreeNode | null = null,
): { node: SearchTreeNode; parent: SearchTreeNode | null } | null {
  for (const node of nodes) {
    if (node.path === targetPath) return { node, parent };
    if (node.children.length > 0) {
      const nested = findSearchNodeWithParent(node.children, targetPath, node);
      if (nested) return nested;
    }
  }
  return null;
}

export function SearchTreeRows({
  nodes,
  depth,
  collapsed,
  selected,
  cutSrc,
  renaming,
  renameDraft,
  renameBusy,
  onToggle,
  onOpenDir,
  onOpenFile,
  onReference,
  menuPath,
  onOpenButtonMenu,
  onStartRename,
  onRenameChange,
  onRenameSubmit,
  onRenameCancel,
}: {
  nodes: readonly SearchTreeNode[];
  depth: number;
  collapsed: readonly string[];
  selected: string | null;
  cutSrc: string | null;
  renaming: UserFileEntry | null;
  renameDraft: string;
  renameBusy: boolean;
  onToggle(path: string): void;
  onOpenDir(path: string): void;
  onOpenFile(path: string): void;
  onReference?(path: string): void;
  menuPath?: string;
  onOpenButtonMenu?(
    event: MouseEvent<HTMLButtonElement>,
    target: FileMenuTarget,
  ): void;
  onStartRename(entry: UserFileEntry): void;
  onRenameChange(value: string): void;
  onRenameSubmit(): void;
  onRenameCancel(): void;
}) {
  const { t } = useT();
  return (
    <>
      {nodes.map((node) => {
        const entry: UserFileEntry = {
          name: node.name,
          path: node.path,
          directory: node.directory,
        };
        const isCollapsed = collapsed.includes(node.path);
        const isRenaming = renaming?.path === node.path;
        const isCut = cutSrc === node.path;
        return (
          <Fragment key={node.path || node.name}>
            {isRenaming ? (
              <InlineNameForm
                icon={node.directory ? <FiFolder /> : <FiFile />}
                value={renameDraft}
                placeholder={node.name}
                ariaLabel={t("Rename")}
                selectionRange={renameSelectionRange(node.name, node.directory)}
                busy={renameBusy}
                onChange={onRenameChange}
                onSubmit={onRenameSubmit}
                onCancel={onRenameCancel}
              />
            ) : node.directory ? (
              <div
                className={`file-item dir${isCut ? " cut" : ""}`}
                data-type="dir"
                data-path={node.path}
                style={{ paddingLeft: 4 + depth * 12 }}
              >
                <button
                  type="button"
                  className="file-tree-toggle"
                  aria-label={node.path}
                  aria-expanded={!isCollapsed}
                  onClick={() => onToggle(node.path)}
                >
                  {isCollapsed ? (
                    <FiChevronRight aria-hidden="true" />
                  ) : (
                    <FiChevronDown aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="file-main"
                  title={node.path}
                  onClick={() => onOpenDir(node.path)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "F2" &&
                      !isProtectedRootPath(entry.path)
                    ) {
                      event.preventDefault();
                      onStartRename(entry);
                    }
                  }}
                >
                  <FiFolder className="file-icon" aria-hidden="true" />
                  <span className={`file-name${node.matched ? "" : " muted"}`}>
                    {node.name}
                  </span>
                </button>
                {onReference && entry.path !== MACHINE_ROOT && (
                  <button
                    type="button"
                    className="file-attach ref"
                    aria-label={t("Link folder path {path} to the chat", {
                      path: entry.name,
                    })}
                    title={t("Link folder path {path} to the chat", {
                      path: entry.name,
                    })}
                    onClick={() => onReference(entry.path)}
                  >
                    <FiLink aria-hidden="true" />
                  </button>
                )}
                {onOpenButtonMenu && (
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
                      onOpenButtonMenu(event, { kind: "dir", entry })
                    }
                  >
                    <FiMoreHorizontal aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <div
                className={`file-item file${selected === node.path ? " selected" : ""}${isCut ? " cut" : ""}`}
                data-type="file"
                data-path={node.path}
                style={{ paddingLeft: 16 + depth * 12 }}
              >
                <button
                  type="button"
                  className="file-main"
                  aria-current={selected === node.path ? "true" : undefined}
                  title={node.path}
                  onClick={() => onOpenFile(node.path)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "F2" &&
                      !isProtectedRootPath(entry.path)
                    ) {
                      event.preventDefault();
                      onStartRename(entry);
                    }
                  }}
                >
                  <FiFile className="file-icon" aria-hidden="true" />
                  <span className="file-name">{node.name}</span>
                </button>
                {onReference && entry.path !== MACHINE_ROOT && (
                  <button
                    type="button"
                    className="file-attach ref"
                    aria-label={t(
                      "Reference {path} in the chat (the agent reads it when needed)",
                      { path: entry.name },
                    )}
                    title={t(
                      "Reference {path} in the chat (the agent reads it when needed)",
                      { path: entry.name },
                    )}
                    onClick={() => onReference(entry.path)}
                  >
                    <FiLink aria-hidden="true" />
                  </button>
                )}
                {onOpenButtonMenu && (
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
                      onOpenButtonMenu(event, { kind: "file", entry })
                    }
                  >
                    <FiMoreHorizontal aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
            {node.directory && !isCollapsed && (
              <SearchTreeRows
                nodes={node.children}
                depth={depth + 1}
                collapsed={collapsed}
                selected={selected}
                cutSrc={cutSrc}
                renaming={renaming}
                renameDraft={renameDraft}
                renameBusy={renameBusy}
                onToggle={onToggle}
                onOpenDir={onOpenDir}
                onOpenFile={onOpenFile}
                onReference={onReference}
                menuPath={menuPath}
                onOpenButtonMenu={onOpenButtonMenu}
                onStartRename={onStartRename}
                onRenameChange={onRenameChange}
                onRenameSubmit={onRenameSubmit}
                onRenameCancel={onRenameCancel}
              />
            )}
          </Fragment>
        );
      })}
    </>
  );
}
