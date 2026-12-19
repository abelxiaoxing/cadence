/** Mutually exclusive interaction state machine (create, rename, delete, context
 * menu) and guarded file CRUD / clipboard actions for FilesPanel. */
import {
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  fileErrorMessage,
  hostPath,
  isProtectedRootPath,
  parentWireOf,
  type UserFileEntry,
  type UserFilesClient,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import { copyTextToClipboard } from "../../../rich/use-copy-feedback";
import {
  buildFileMenuItems,
  type FileMenuActions,
  type FileMenuTarget,
} from "./file-menu";

/** Whether `candidate` is `base` itself or, for a folder, lies under it. */
export function matchesPathOrDescendant(
  candidate: string,
  base: string,
  isDir = true,
): boolean {
  return candidate === base || (isDir && candidate.startsWith(`${base}/`));
}

/** `candidate` after `oldBase` was renamed or moved to `newBase`; null when
 * `candidate` is some other path. */
export function remapPath(
  candidate: string,
  oldBase: string,
  newBase: string,
  isDir = true,
): string | null {
  if (candidate === oldBase) return newBase;
  if (isDir && candidate.startsWith(`${oldBase}/`))
    return `${newBase}${candidate.slice(oldBase.length)}`;
  return null;
}

/** What the file list needs from the app-level file preview
 * (app/use-file-preview.ts). */
export interface FilesPanelPreview {
  /** The open file, highlighted in the list; null while closed. */
  path: string | null;
  /** Counts preview saves; the listing reads again when it changes. */
  saved: number;
  openFilePreview(path: string): void;
  /** Opens a newly created text file directly into edit mode when editable. */
  openFileForEdit?(path: string): void;
  /** Reads the open file again unless it has unsaved edits. */
  refresh(): void;
  /** True while a file at or under `base` has unsaved edits. */
  isDirtyUnder(base: string, isDir: boolean): boolean;
  /** A rename or move changed the paths under `oldPath`. */
  remapPath(oldPath: string, newPath: string, isDir: boolean): void;
  /** A delete removed `path` together with anything under it. */
  dropPath(path: string): void;
}

export interface FileCreateState {
  dir: string;
  dirLabel: string | null;
  kind: "file" | "dir";
}

export interface FileMenuState {
  x: number;
  y: number;
  target: FileMenuTarget;
}

export type FilePanelInteraction =
  | { kind: "idle" }
  | {
      kind: "create";
      opId: number;
      target: FileCreateState;
      draft: string;
      busy: boolean;
    }
  | {
      kind: "rename";
      opId: number;
      entry: UserFileEntry;
      draft: string;
      busy: boolean;
    }
  | {
      kind: "delete";
      opId: number;
      entry: UserFileEntry;
      busy: boolean;
    }
  | {
      kind: "menu";
      opId: number;
      menu: FileMenuState;
    };

export type FilePanelInteractionAction =
  | { type: "START_CREATE"; opId: number; target: FileCreateState }
  | { type: "START_RENAME"; opId: number; entry: UserFileEntry }
  | { type: "START_DELETE"; opId: number; entry: UserFileEntry }
  | { type: "OPEN_MENU"; opId: number; menu: FileMenuState }
  | { type: "CLOSE_MENU" }
  | { type: "SET_DRAFT"; kind: "create" | "rename"; draft: string }
  | {
      type: "SET_BUSY";
      kind: "create" | "rename" | "delete";
      opId: number;
      busy: boolean;
    }
  | { type: "FINISH"; kind: "create" | "rename" | "delete"; opId: number }
  | { type: "CANCEL"; kind: "create" | "rename" | "delete" }
  | { type: "CLEAR_INLINE" }
  | { type: "RESET" };

const IDLE: FilePanelInteraction = { kind: "idle" };

/** Pure reducer keeping create/rename/delete/menu mutually exclusive while
 * guarding async completion by opId and preventing stale CLOSE_MENU from
 * wiping an active create/rename/delete interaction. */
export function fileInteractionReducer(
  state: FilePanelInteraction,
  action: FilePanelInteractionAction,
): FilePanelInteraction {
  switch (action.type) {
    case "START_CREATE":
      return {
        kind: "create",
        opId: action.opId,
        target: action.target,
        draft: "",
        busy: false,
      };
    case "START_RENAME":
      return {
        kind: "rename",
        opId: action.opId,
        entry: action.entry,
        draft: action.entry.name,
        busy: false,
      };
    case "START_DELETE":
      return {
        kind: "delete",
        opId: action.opId,
        entry: action.entry,
        busy: false,
      };
    case "OPEN_MENU":
      return { kind: "menu", opId: action.opId, menu: action.menu };
    case "CLOSE_MENU":
      return state.kind === "menu" ? IDLE : state;
    case "SET_DRAFT":
      return state.kind === action.kind
        ? { ...state, draft: action.draft }
        : state;
    case "SET_BUSY":
      return state.kind === action.kind && state.opId === action.opId
        ? { ...state, busy: action.busy }
        : state;
    case "FINISH":
      return state.kind === action.kind && state.opId === action.opId
        ? IDLE
        : state;
    case "CANCEL":
      return state.kind === action.kind ? IDLE : state;
    case "CLEAR_INLINE":
      return state.kind === "create" || state.kind === "rename" ? IDLE : state;
    case "RESET":
      return IDLE;
  }
}

export function useFileMutations({
  baseCwd,
  cwdRef,
  currentPath,
  client,
  mountedRef,
  preview,
  bumpList,
  refreshAll,
  navigateTo,
  startUploadPicker,
  onReference,
}: {
  baseCwd: string;
  cwdRef: RefObject<string>;
  currentPath: string;
  client: UserFilesClient;
  mountedRef: RefObject<boolean>;
  preview?: FilesPanelPreview;
  bumpList(): void;
  refreshAll(): void;
  navigateTo(path: string): void;
  startUploadPicker(dir: string): void;
  onReference(path: string): void;
}) {
  const { t } = useT();
  const [interaction, dispatch] = useReducer(fileInteractionReducer, IDLE);
  const nextOpId = useRef(0);

  const [clipboard, setClipboard] = useState<{
    src: string;
    cut: boolean;
  } | null>(null);
  const copyBusyRef = useRef(false);
  const [copyBusy, setCopyBusy] = useState(false);

  const prevBaseCwdRef = useRef(baseCwd);
  useEffect(() => {
    if (prevBaseCwdRef.current === baseCwd) return;
    prevBaseCwdRef.current = baseCwd;
    dispatch({ type: "RESET" });
    setClipboard(null);
  }, [baseCwd]);

  const creating = interaction.kind === "create" ? interaction.target : null;
  const createDraft = interaction.kind === "create" ? interaction.draft : "";
  const createBusy = interaction.kind === "create" ? interaction.busy : false;
  const renaming = interaction.kind === "rename" ? interaction.entry : null;
  const renameDraft = interaction.kind === "rename" ? interaction.draft : "";
  const renameBusy = interaction.kind === "rename" ? interaction.busy : false;
  const deleting = interaction.kind === "delete" ? interaction.entry : null;
  const deleteBusy = interaction.kind === "delete" ? interaction.busy : false;
  const menu = interaction.kind === "menu" ? interaction.menu : null;

  const clearInline = useCallback(() => dispatch({ type: "CLEAR_INLINE" }), []);

  const setCreating = useCallback((next: FileCreateState | null) => {
    if (next)
      dispatch({
        type: "START_CREATE",
        opId: ++nextOpId.current,
        target: next,
      });
    else dispatch({ type: "CANCEL", kind: "create" });
  }, []);

  const setCreateDraft = useCallback((draft: string) => {
    dispatch({ type: "SET_DRAFT", kind: "create", draft });
  }, []);

  const setRenaming = useCallback((next: UserFileEntry | null) => {
    if (next)
      dispatch({
        type: "START_RENAME",
        opId: ++nextOpId.current,
        entry: next,
      });
    else dispatch({ type: "CANCEL", kind: "rename" });
  }, []);

  const setRenameDraft = useCallback((draft: string) => {
    dispatch({ type: "SET_DRAFT", kind: "rename", draft });
  }, []);

  const setDeleting = useCallback((next: UserFileEntry | null) => {
    if (next)
      dispatch({
        type: "START_DELETE",
        opId: ++nextOpId.current,
        entry: next,
      });
    else dispatch({ type: "CANCEL", kind: "delete" });
  }, []);

  const setMenu = useCallback((next: FileMenuState | null) => {
    if (next)
      dispatch({ type: "OPEN_MENU", opId: ++nextOpId.current, menu: next });
    else dispatch({ type: "CLOSE_MENU" });
  }, []);

  const triggerDownload = useCallback(
    (entry: UserFileEntry) => {
      if (!baseCwd) return;
      const url = client.rawUrl(baseCwd, entry.path, true);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = entry.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    },
    [baseCwd, client],
  );

  const copyWithFeedback = useCallback(
    (text: string) => {
      void copyTextToClipboard(text).then((ok) => {
        if (ok) notify("info", t("Copied to clipboard"));
        else notify("error", t("Copy unavailable"));
      });
    },
    [t],
  );

  const startCreate = useCallback(
    (dir: string, dirLabel: string | null, kind: "file" | "dir") => {
      dispatch({
        type: "START_CREATE",
        opId: ++nextOpId.current,
        target: { dir, dirLabel, kind },
      });
    },
    [],
  );

  const submitCreate = useCallback(() => {
    if (!baseCwd || interaction.kind !== "create" || interaction.busy) return;
    const { opId, target, draft } = interaction;
    const name = draft.trim();
    if (!name) {
      dispatch({ type: "FINISH", kind: "create", opId });
      return;
    }
    const targetCwd = baseCwd;
    const kind = target.kind;
    dispatch({ type: "SET_BUSY", kind: "create", opId, busy: true });
    void client
      .create(targetCwd, target.dir, name, kind)
      .then((created) => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        dispatch({ type: "FINISH", kind: "create", opId });
        bumpList();
        notify(
          "info",
          t(
            kind === "dir" ? "Folder created: {name}" : "File created: {name}",
            { name: created.name },
          ),
        );
        if (kind === "file") {
          if (preview?.openFileForEdit) preview.openFileForEdit(created.path);
          else preview?.openFilePreview(created.path);
        }
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        notify(
          "error",
          t("Create failed: {error}", {
            error: fileErrorMessage(error, t("Invalid name")),
          }),
        );
      })
      .finally(() => {
        if (mountedRef.current)
          dispatch({ type: "SET_BUSY", kind: "create", opId, busy: false });
      });
  }, [baseCwd, interaction, client, mountedRef, cwdRef, bumpList, preview, t]);

  const startRename = useCallback((entry: UserFileEntry) => {
    if (isProtectedRootPath(entry.path)) return;
    dispatch({ type: "START_RENAME", opId: ++nextOpId.current, entry });
  }, []);

  const submitRename = useCallback(() => {
    if (!baseCwd || interaction.kind !== "rename" || interaction.busy) return;
    const { opId, entry, draft } = interaction;
    const nextName = draft.trim();
    if (!nextName || nextName === entry.name) {
      dispatch({ type: "FINISH", kind: "rename", opId });
      return;
    }
    const oldPath = entry.path;
    const isDir = entry.directory;
    if (preview?.isDirtyUnder(oldPath, isDir)) {
      dispatch({ type: "FINISH", kind: "rename", opId });
      notify("error", t("Save or discard unsaved changes first."));
      return;
    }
    const targetCwd = baseCwd;
    dispatch({ type: "SET_BUSY", kind: "rename", opId, busy: true });
    void client
      .rename(targetCwd, oldPath, nextName)
      .then((renamed) => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        dispatch({ type: "FINISH", kind: "rename", opId });
        bumpList();
        preview?.remapPath(oldPath, renamed.path, isDir);
        setClipboard((prev) => {
          if (!prev) return prev;
          const remapped = remapPath(prev.src, oldPath, renamed.path, isDir);
          return remapped !== null ? { ...prev, src: remapped } : prev;
        });
        notify("info", t("Renamed to {name}", { name: renamed.name }));
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        notify(
          "error",
          t("Rename failed: {error}", {
            error: fileErrorMessage(error, t("Invalid name")),
          }),
        );
      })
      .finally(() => {
        if (mountedRef.current)
          dispatch({ type: "SET_BUSY", kind: "rename", opId, busy: false });
      });
  }, [baseCwd, interaction, client, mountedRef, cwdRef, bumpList, t, preview]);

  const runCopyOrMove = useCallback(
    (src: string, destDir: string, move: boolean) => {
      if (!baseCwd || copyBusyRef.current) return;
      if (move && preview?.isDirtyUnder(src, true)) {
        notify("error", t("Save or discard unsaved changes first."));
        return;
      }
      const targetCwd = baseCwd;
      copyBusyRef.current = true;
      setCopyBusy(true);
      void client
        .copy(targetCwd, src, destDir, move)
        .then((res) => {
          if (!mountedRef.current || cwdRef.current !== targetCwd) return;
          if (move) {
            setClipboard((prev) =>
              prev && matchesPathOrDescendant(prev.src, src, true)
                ? null
                : prev,
            );
            preview?.remapPath(src, res.path, true);
          }
          bumpList();
          notify(
            "info",
            t(move ? "Moved {name}" : "Copied {name}", { name: res.name }),
          );
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || cwdRef.current !== targetCwd) return;
          notify(
            "error",
            t(move ? "Move failed: {error}" : "Copy failed: {error}", {
              error: fileErrorMessage(error, t("Operation failed")),
            }),
          );
        })
        .finally(() => {
          copyBusyRef.current = false;
          if (mountedRef.current) setCopyBusy(false);
        });
    },
    [baseCwd, client, mountedRef, cwdRef, bumpList, t, preview],
  );

  const confirmDelete = useCallback(() => {
    if (!baseCwd || interaction.kind !== "delete" || interaction.busy) return;
    const { opId, entry: target } = interaction;
    const targetCwd = baseCwd;
    if (preview?.isDirtyUnder(target.path, true)) {
      dispatch({ type: "FINISH", kind: "delete", opId });
      notify("error", t("Save or discard unsaved changes first."));
      return;
    }
    dispatch({ type: "SET_BUSY", kind: "delete", opId, busy: true });
    void client
      .remove(targetCwd, target.path)
      .then(() => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        dispatch({ type: "FINISH", kind: "delete", opId });
        setClipboard((prev) =>
          prev && matchesPathOrDescendant(prev.src, target.path, true)
            ? null
            : prev,
        );
        preview?.dropPath(target.path);
        bumpList();
        notify("info", t("Deleted {name}", { name: target.name }));
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        notify(
          "error",
          t("Delete failed: {error}", {
            error: fileErrorMessage(error, t("Operation failed")),
          }),
        );
      })
      .finally(() => {
        if (mountedRef.current)
          dispatch({ type: "SET_BUSY", kind: "delete", opId, busy: false });
      });
  }, [baseCwd, interaction, client, mountedRef, cwdRef, bumpList, t, preview]);

  const menuActions = useMemo<FileMenuActions>(
    () => ({
      onPreview: (entry) => preview?.openFilePreview(entry.path),
      onOpenDir: (path) => navigateTo(path),
      onDownload: triggerDownload,
      onReference: (entry) => onReference(entry.path),
      onCreate: startCreate,
      onUpload: startUploadPicker,
      onPaste: (destDir) => {
        if (!clipboard) return;
        runCopyOrMove(clipboard.src, destDir, clipboard.cut);
      },
      onRename: startRename,
      onDuplicate: (entry) =>
        runCopyOrMove(entry.path, parentWireOf(entry.path), false),
      onCut: (entry) => setClipboard({ src: entry.path, cut: true }),
      onCopy: (entry) => setClipboard({ src: entry.path, cut: false }),
      onCopyName: (entry) => copyWithFeedback(entry.name),
      onCopyFullPath: (entry) =>
        copyWithFeedback(baseCwd ? hostPath(baseCwd, entry.path) : entry.path),
      onCopyRelativePath: (entry) => copyWithFeedback(entry.path),
      onDelete: (entry) => setDeleting(entry),
      onRefresh: refreshAll,
    }),
    [
      navigateTo,
      triggerDownload,
      onReference,
      startCreate,
      startUploadPicker,
      clipboard,
      runCopyOrMove,
      startRename,
      copyWithFeedback,
      baseCwd,
      setDeleting,
      refreshAll,
      preview,
    ],
  );

  const openContextMenu = useCallback(
    (event: MouseEvent, target: FileMenuTarget) => {
      if (!baseCwd) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY, target });
    },
    [baseCwd, setMenu],
  );

  const openButtonMenu = useCallback(
    (event: MouseEvent<HTMLButtonElement>, target: FileMenuTarget) => {
      if (!baseCwd) return;
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      setMenu({ x: rect.right, y: rect.bottom + 2, target });
    },
    [baseCwd, setMenu],
  );

  const menuItems = useMemo(
    () =>
      menu
        ? buildFileMenuItems(menu.target, {
            currentPath,
            hasClipboard: !!clipboard,
            t,
            actions: menuActions,
          })
        : [],
    [menu, currentPath, clipboard, t, menuActions],
  );

  const clearClipboard = useCallback(() => setClipboard(null), []);
  const pasteClipboard = useCallback(
    (destDir: string) => {
      if (!clipboard) return;
      runCopyOrMove(clipboard.src, destDir, clipboard.cut);
    },
    [clipboard, runCopyOrMove],
  );

  return {
    clipboard,
    copyBusy,
    clearClipboard,
    pasteClipboard,
    creating,
    setCreating,
    createDraft,
    setCreateDraft,
    createBusy,
    renaming,
    setRenaming,
    renameDraft,
    setRenameDraft,
    renameBusy,
    deleting,
    setDeleting,
    deleteBusy,
    menu,
    setMenu,
    menuItems,
    clearInline,
    startCreate,
    submitCreate,
    startRename,
    submitRename,
    confirmDelete,
    openContextMenu,
    openButtonMenu,
  };
}
