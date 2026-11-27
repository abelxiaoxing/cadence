/** Context menu item builders for file rows, folder rows, and blank list areas. */
import {
  FiClipboard,
  FiCopy,
  FiDownload,
  FiEdit2,
  FiFile,
  FiFilePlus,
  FiFolder,
  FiFolderPlus,
  FiLink,
  FiRefreshCw,
  FiScissors,
  FiTrash2,
  FiUpload,
} from "react-icons/fi";
import {
  isAbsolutePath,
  isProtectedRootPath,
  MACHINE_ROOT,
  type UserFileEntry,
} from "../../../client/user-files";
import type { Translator } from "../../../i18n/locale";
import type { ContextMenuItem } from "../../ui/ContextMenu";

export type FileMenuTarget =
  | { kind: "file"; entry: UserFileEntry }
  | { kind: "dir"; entry: UserFileEntry }
  | { kind: "list"; dir: string; label: string };

export interface FileMenuActions {
  onPreview(entry: UserFileEntry): void;
  onOpenDir(path: string): void;
  onDownload(entry: UserFileEntry): void;
  onReference(entry: UserFileEntry): void;
  onCreate(dir: string, dirLabel: string | null, kind: "file" | "dir"): void;
  onUpload(dir: string): void;
  onPaste(destDir: string): void;
  onRename(entry: UserFileEntry): void;
  onDuplicate(entry: UserFileEntry): void;
  onCut(entry: UserFileEntry): void;
  onCopy(entry: UserFileEntry): void;
  onCopyName(entry: UserFileEntry): void;
  onCopyFullPath(entry: UserFileEntry): void;
  onCopyRelativePath(entry: UserFileEntry): void;
  onDelete(entry: UserFileEntry): void;
  onRefresh(): void;
}

/** Build context menu items for a file row, folder row, or blank list area. */
export function buildFileMenuItems(
  target: FileMenuTarget,
  opts: {
    currentPath: string;
    hasClipboard: boolean;
    t: Translator["t"];
    actions: FileMenuActions;
  },
): ContextMenuItem[] {
  const { currentPath, hasClipboard, t, actions } = opts;
  const items: ContextMenuItem[] = [];

  if (target.kind === "list") {
    const canCreateHere = currentPath !== MACHINE_ROOT;
    if (canCreateHere) {
      items.push(
        {
          id: "new-file",
          group: "new",
          label: t("New file"),
          icon: <FiFilePlus />,
          onSelect: () => actions.onCreate(currentPath, null, "file"),
        },
        {
          id: "new-dir",
          group: "new",
          label: t("New folder"),
          icon: <FiFolderPlus />,
          onSelect: () => actions.onCreate(currentPath, null, "dir"),
        },
        {
          id: "upload",
          group: "new",
          label: t("Upload files to this folder"),
          icon: <FiUpload />,
          onSelect: () => actions.onUpload(currentPath),
        },
      );
      if (hasClipboard) {
        items.push({
          id: "paste",
          group: "new",
          label: t("Paste"),
          icon: <FiClipboard />,
          onSelect: () => actions.onPaste(currentPath),
        });
      }
    }
    items.push({
      id: "refresh",
      group: "view",
      label: t("Refresh"),
      icon: <FiRefreshCw />,
      onSelect: actions.onRefresh,
    });
    return items;
  }

  const { entry } = target;
  const isDir = target.kind === "dir";
  const protectedRoot = isProtectedRootPath(entry.path);
  const absolute = isAbsolutePath(entry.path);

  if (isDir) {
    items.push({
      id: "enter",
      group: "open",
      label: t("Open folder"),
      icon: <FiFolder />,
      onSelect: () => actions.onOpenDir(entry.path),
    });
  } else {
    items.push(
      {
        id: "open",
        group: "open",
        label: t("Open preview"),
        icon: <FiFile />,
        onSelect: () => actions.onPreview(entry),
      },
      {
        id: "download",
        group: "open",
        label: t("Download"),
        icon: <FiDownload />,
        onSelect: () => actions.onDownload(entry),
      },
    );
  }

  if (isDir && entry.path !== MACHINE_ROOT) {
    items.push(
      {
        id: "new-file",
        group: "new",
        label: t("New file"),
        icon: <FiFilePlus />,
        onSelect: () => actions.onCreate(entry.path, entry.name, "file"),
      },
      {
        id: "new-dir",
        group: "new",
        label: t("New folder"),
        icon: <FiFolderPlus />,
        onSelect: () => actions.onCreate(entry.path, entry.name, "dir"),
      },
      {
        id: "upload",
        group: "new",
        label: t("Upload files to this folder"),
        icon: <FiUpload />,
        onSelect: () => actions.onUpload(entry.path),
      },
    );
    if (hasClipboard) {
      items.push({
        id: "paste",
        group: "new",
        label: t("Paste"),
        icon: <FiClipboard />,
        onSelect: () => actions.onPaste(entry.path),
      });
    }
  }

  if (entry.path !== MACHINE_ROOT) {
    items.push({
      id: "reference",
      group: "chat",
      label: isDir
        ? t("Link folder path to chat")
        : t("Reference path to chat"),
      icon: <FiLink />,
      onSelect: () => actions.onReference(entry),
    });
  }

  if (!protectedRoot) {
    items.push(
      {
        id: "rename",
        group: "edit",
        label: t("Rename"),
        shortcut: "F2",
        icon: <FiEdit2 />,
        onSelect: () => actions.onRename(entry),
      },
      {
        id: "duplicate",
        group: "edit",
        label: t("Duplicate"),
        icon: <FiCopy />,
        onSelect: () => actions.onDuplicate(entry),
      },
      {
        id: "cut",
        group: "edit",
        label: t("Cut"),
        icon: <FiScissors />,
        onSelect: () => actions.onCut(entry),
      },
      {
        id: "copy",
        group: "edit",
        label: t("Copy"),
        icon: <FiCopy />,
        onSelect: () => actions.onCopy(entry),
      },
    );
  }

  items.push(
    {
      id: "copy-name",
      group: "clipboard",
      label: t("Copy name"),
      icon: <FiCopy />,
      onSelect: () => actions.onCopyName(entry),
    },
    {
      id: "copy-path",
      group: "clipboard",
      label: t("Copy full path"),
      icon: <FiClipboard />,
      onSelect: () => actions.onCopyFullPath(entry),
    },
  );
  if (!absolute && entry.path !== MACHINE_ROOT) {
    items.push({
      id: "copy-rel",
      group: "clipboard",
      label: t("Copy relative path"),
      icon: <FiClipboard />,
      onSelect: () => actions.onCopyRelativePath(entry),
    });
  }

  if (!protectedRoot) {
    items.push({
      id: "delete",
      group: "danger",
      label: t("Delete"),
      icon: <FiTrash2 />,
      danger: true,
      onSelect: () => actions.onDelete(entry),
    });
  }

  return items;
}
