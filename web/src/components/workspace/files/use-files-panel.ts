/** Custom hook separating file browsing, search, CRUD mutations and uploads
 * for FilesPanel. Previewing lives above it in app/use-file-preview.ts: this
 * list opens that preview and refuses mutations of its unsaved edits. */
import {
  type DragEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  breadcrumbsFor,
  buildSearchTree,
  createUserFilesClient,
  fileErrorMessage,
  hostPath,
  isAbsolutePath,
  isHiddenName,
  isProtectedRootPath,
  MACHINE_ROOT,
  normalizeWireDir,
  parentWireOf,
  type UserFileEntry,
  type UserFileListing,
  type UserFileSearchHit,
  type UserFilesClient,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import { copyTextToClipboard } from "../../../rich/use-copy-feedback";
import type { UploadItem } from "./FileToolbar";
import {
  buildFileMenuItems,
  type FileMenuActions,
  type FileMenuTarget,
} from "./file-menu";

const LS_SHOW_HIDDEN = "cadence:files-show-hidden";

function readShowHidden(): boolean {
  try {
    return localStorage.getItem(LS_SHOW_HIDDEN) === "1";
  } catch {
    return false;
  }
}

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
  /** Reads the open file again unless it has unsaved edits. */
  refresh(): void;
  /** True while a file at or under `base` has unsaved edits. */
  isDirtyUnder(base: string, isDir: boolean): boolean;
  /** A rename or move changed the paths under `oldPath`. */
  remapPath(oldPath: string, newPath: string, isDir: boolean): void;
  /** A delete removed `path` together with anything under it. */
  dropPath(path: string): void;
}

function useFileUploads({
  baseCwd,
  currentPath,
  client,
  listRef,
  mountedRef,
  onUploaded,
}: {
  baseCwd: string;
  currentPath: string;
  client: UserFilesClient;
  listRef: RefObject<HTMLElement | null>;
  mountedRef: RefObject<boolean>;
  onUploaded(): void;
}) {
  const { t } = useT();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const uploadDirRef = useRef<string>("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const uploadControllersRef = useRef<Set<AbortController>>(new Set());

  const cancelUploads = useCallback(() => {
    for (const controller of uploadControllersRef.current) controller.abort();
    uploadControllersRef.current.clear();
    for (const timer of uploadTimersRef.current) clearTimeout(timer);
    uploadTimersRef.current.clear();
  }, []);

  useEffect(() => () => cancelUploads(), [cancelUploads]);

  const prevUploadCwd = useRef(baseCwd);
  useEffect(() => {
    if (prevUploadCwd.current === baseCwd) return;
    prevUploadCwd.current = baseCwd;
    cancelUploads();
    setUploads([]);
  }, [baseCwd, cancelUploads]);

  const uploadFiles = useCallback(
    (dir: string, files: File[]) => {
      if (!baseCwd || files.length === 0) return;
      for (const file of files) {
        const id = crypto.randomUUID();
        const controller = new AbortController();
        uploadControllersRef.current.add(controller);
        setUploads((rows) => [
          ...rows,
          { id, name: file.name, dir, phase: "uploading", percent: 0 },
        ]);
        void client
          .upload(
            baseCwd,
            dir,
            file,
            (percent) => {
              if (!mountedRef.current || controller.signal.aborted) return;
              setUploads((rows) =>
                rows.map((r) => (r.id === id ? { ...r, percent } : r)),
              );
            },
            controller.signal,
          )
          .then(() => {
            if (!mountedRef.current || controller.signal.aborted) return;
            setUploads((rows) =>
              rows.map((r) =>
                r.id === id ? { ...r, phase: "done", percent: 100 } : r,
              ),
            );
            onUploaded();
            const timer = setTimeout(() => {
              uploadTimersRef.current.delete(timer);
              if (!mountedRef.current) return;
              setUploads((rows) => rows.filter((r) => r.id !== id));
            }, 2500);
            uploadTimersRef.current.add(timer);
          })
          .catch((error: unknown) => {
            if (!mountedRef.current || controller.signal.aborted) return;
            const msg = fileErrorMessage(error, t("Upload failed"));
            setUploads((rows) =>
              rows.map((r) =>
                r.id === id ? { ...r, phase: "error", error: msg } : r,
              ),
            );
            notify(
              "error",
              t("Upload of {name} failed: {error}", {
                name: file.name,
                error: msg,
              }),
            );
          })
          .finally(() => {
            uploadControllersRef.current.delete(controller);
          });
      }
    },
    [baseCwd, client, mountedRef, onUploaded, t],
  );

  const startUploadPicker = useCallback((dir: string) => {
    uploadDirRef.current = dir;
    if (fileInputRef.current) fileInputRef.current.value = "";
    fileInputRef.current?.click();
  }, []);

  const dismissUpload = useCallback((id: string) => {
    setUploads((rows) => rows.filter((r) => r.id !== id));
  }, []);

  const isFileDrag = (event: DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const clearDropHighlight = useCallback(() => {
    listRef.current
      ?.querySelectorAll(".file-item.drop-target")
      .forEach((el) => {
        el.classList.remove("drop-target");
      });
    listRef.current?.classList.remove("drop-root");
  }, [listRef]);

  const dropTargetDir = (target: EventTarget | null): string => {
    const row =
      target instanceof Element
        ? (target.closest(".file-item") as HTMLElement | null)
        : null;
    if (row?.dataset.type === "dir" && row.dataset.path !== undefined)
      return row.dataset.path;
    return currentPath;
  };

  const applyDropHighlight = (dir: string) => {
    clearDropHighlight();
    if (dir !== currentPath) {
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(dir)
          : dir.replaceAll('"', '\\"');
      const row = listRef.current?.querySelector(
        `.file-item[data-path="${escaped}"]`,
      );
      if (row) {
        row.classList.add("drop-target");
        return;
      }
    }
    listRef.current?.classList.add("drop-root");
  };

  return {
    uploads,
    uploadDirRef,
    fileInputRef,
    uploadFiles,
    startUploadPicker,
    dismissUpload,
    isFileDrag,
    clearDropHighlight,
    dropTargetDir,
    applyDropHighlight,
  };
}

export function useFilesPanel({
  baseCwd,
  providedHome,
  csrf,
  observed,
  providedClient,
  initialListing,
  initialError,
  preview,
  onReference,
}: {
  baseCwd: string;
  providedHome?: string;
  csrf?: string;
  observed: string;
  providedClient?: UserFilesClient;
  initialListing?: UserFileListing;
  initialError?: string;
  /** The app-level preview rows open into; rows open nothing without it. */
  preview?: FilesPanelPreview;
  onReference(path: string): void;
}) {
  const { t } = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const cwdRef = useRef(baseCwd);
  cwdRef.current = baseCwd;
  const csrfRef = useRef(csrf);
  csrfRef.current = csrf;

  const client = useMemo(
    () => providedClient ?? createUserFilesClient(() => csrfRef.current),
    [providedClient],
  );

  const listRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [homeDir, setHomeDir] = useState(
    providedHome ? normalizeWireDir(providedHome) : "",
  );
  useEffect(() => {
    if (providedHome) setHomeDir(normalizeWireDir(providedHome));
  }, [providedHome]);

  useEffect(() => {
    if (homeDir) return;
    const abort = new AbortController();
    void client
      .meta(abort.signal)
      .then((meta) => {
        if (!abort.signal.aborted && meta.home)
          setHomeDir(normalizeWireDir(meta.home));
      })
      .catch(() => {});
    return () => abort.abort();
  }, [client, homeDir]);

  const normBaseCwd = useMemo(
    () => (baseCwd ? normalizeWireDir(baseCwd) : ""),
    [baseCwd],
  );

  const [currentPath, setCurrentPath] = useState("");
  const copyBusyRef = useRef(false);
  const [showHidden, setShowHidden] = useState(readShowHidden);
  const [searching, setSearching] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<UserFileSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<string[]>([]);

  const [listingState, setListingState] = useState<
    { requestedPath: string; data: UserFileListing } | undefined
  >(
    initialListing
      ? { requestedPath: initialListing.path, data: initialListing }
      : undefined,
  );
  const listing =
    listingState && listingState.requestedPath === currentPath
      ? listingState.data
      : undefined;
  const [listError, setListError] = useState<string | null>(
    initialError ?? null,
  );
  const [listVersion, setListVersion] = useState(0);
  // A preview save changes a listed size, like a listing mutation does.
  const saved = preview?.saved ?? 0;

  const [clipboard, setClipboard] = useState<{
    src: string;
    cut: boolean;
  } | null>(null);
  const [creating, setCreating] = useState<{
    dir: string;
    dirLabel: string | null;
    kind: "file" | "dir";
  } | null>(null);
  const [createDraft, setCreateDraft] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const [renaming, setRenaming] = useState<UserFileEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);

  const [deleting, setDeleting] = useState<UserFileEntry | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    target: FileMenuTarget;
  } | null>(null);

  const prevBaseCwdRef = useRef(baseCwd);
  useEffect(() => {
    if (prevBaseCwdRef.current === baseCwd) return;
    prevBaseCwdRef.current = baseCwd;
    setCurrentPath("");
    setSearching(false);
    setSearchQuery("");
    setCreating(null);
    setRenaming(null);
    setDeleting(null);
    setClipboard(null);
    setMenu(null);
    setListingState(undefined);
    setListError(null);
  }, [baseCwd]);

  const bumpList = useCallback(() => setListVersion((v) => v + 1), []);
  const refreshAll = useCallback(() => {
    setListVersion((v) => v + 1);
    preview?.refresh();
  }, [preview]);

  const upload = useFileUploads({
    baseCwd,
    currentPath,
    client,
    listRef,
    mountedRef,
    onUploaded: bumpList,
  });

  const toggleShowHidden = useCallback(() => {
    setShowHidden((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_SHOW_HIDDEN, next ? "1" : "0");
      } catch {}
      return next;
    });
  }, []);

  const lastObserved = useRef(observed);
  useEffect(() => {
    if (lastObserved.current === observed) return;
    lastObserved.current = observed;
    refreshAll();
  }, [observed, refreshAll]);

  useEffect(() => {
    void listVersion;
    void saved;
    if (!baseCwd) return;
    const requestedPath = currentPath;
    const abort = new AbortController();
    setListError(null);
    void client
      .list(baseCwd, requestedPath, abort.signal)
      .then((next) => {
        if (abort.signal.aborted) return;
        setListingState({ requestedPath, data: next });
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        setListError(
          fileErrorMessage(error, tRef.current("Failed to list directory")),
        );
      });
    return () => abort.abort();
  }, [baseCwd, currentPath, listVersion, saved, client]);

  const trimmedSearch = searchQuery.trim();
  useEffect(() => {
    void trimmedSearch;
    void currentPath;
    void showHidden;
    setCollapsedDirs([]);
  }, [trimmedSearch, currentPath, showHidden]);

  useEffect(() => {
    void listVersion;
    void saved;
    if (!baseCwd || !trimmedSearch) {
      setSearchHits([]);
      setSearchTruncated(false);
      setSearchLoading(false);
      return;
    }
    setSearchLoading(true);
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void client
        .search(baseCwd, trimmedSearch, currentPath, showHidden, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          setSearchHits(res.results);
          setSearchTruncated(res.truncated);
          setSearchLoading(false);
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setSearchHits([]);
          setSearchTruncated(false);
          setSearchLoading(false);
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [
    baseCwd,
    trimmedSearch,
    currentPath,
    showHidden,
    listVersion,
    saved,
    client,
  ]);

  const searchTree = useMemo(
    () => (trimmedSearch ? buildSearchTree(searchHits, currentPath) : []),
    [trimmedSearch, searchHits, currentPath],
  );

  const navigateTo = useCallback(
    (nextPath: string) => {
      const normalized = normalizeWireDir(nextPath);
      const wire = normBaseCwd && normalized === normBaseCwd ? "" : normalized;
      setCurrentPath(wire);
      setCreating(null);
      setRenaming(null);
      setSearching(false);
      setSearchQuery("");
    },
    [normBaseCwd],
  );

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
      setRenaming(null);
      setCreateDraft("");
      setCreating({ dir, dirLabel, kind });
    },
    [],
  );

  const submitCreate = useCallback(() => {
    if (!baseCwd || !creating || createBusy) return;
    const name = createDraft.trim();
    if (!name) {
      setCreating(null);
      return;
    }
    const kind = creating.kind;
    setCreateBusy(true);
    void client
      .create(baseCwd, creating.dir, name, kind)
      .then((created) => {
        if (!mountedRef.current) return;
        setCreating(null);
        setCreateDraft("");
        setListVersion((v) => v + 1);
        notify(
          "info",
          t(
            kind === "dir" ? "Folder created: {name}" : "File created: {name}",
            { name: created.name },
          ),
        );
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        notify(
          "error",
          t("Create failed: {error}", {
            error: fileErrorMessage(error, t("Invalid name")),
          }),
        );
      })
      .finally(() => {
        if (mountedRef.current) setCreateBusy(false);
      });
  }, [baseCwd, creating, createBusy, createDraft, client, t]);

  const startRename = useCallback((entry: UserFileEntry) => {
    if (isProtectedRootPath(entry.path)) return;
    setCreating(null);
    setRenameDraft(entry.name);
    setRenaming(entry);
  }, []);

  const submitRename = useCallback(() => {
    if (!baseCwd || !renaming || renameBusy) return;
    const nextName = renameDraft.trim();
    if (!nextName || nextName === renaming.name) {
      setRenaming(null);
      return;
    }
    const oldPath = renaming.path;
    const isDir = renaming.directory;
    if (preview?.isDirtyUnder(oldPath, isDir)) {
      setRenaming(null);
      notify("error", t("Save or discard unsaved changes first."));
      return;
    }
    const targetCwd = baseCwd;
    setRenameBusy(true);
    void client
      .rename(targetCwd, oldPath, nextName)
      .then((renamed) => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        setRenaming(null);
        setListVersion((v) => v + 1);
        preview?.remapPath(oldPath, renamed.path, isDir);
        setClipboard((prev) => {
          if (!prev) return prev;
          const remapped = remapPath(prev.src, oldPath, renamed.path, isDir);
          return remapped !== null ? { ...prev, src: remapped } : prev;
        });
        notify("info", t("Renamed to {name}", { name: renamed.name }));
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        notify(
          "error",
          t("Rename failed: {error}", {
            error: fileErrorMessage(error, t("Invalid name")),
          }),
        );
      })
      .finally(() => {
        if (mountedRef.current) setRenameBusy(false);
      });
  }, [baseCwd, renaming, renameBusy, renameDraft, client, t, preview]);

  const runCopyOrMove = useCallback(
    (src: string, destDir: string, move: boolean) => {
      if (!baseCwd || copyBusyRef.current) return;
      if (move && preview?.isDirtyUnder(src, true)) {
        notify("error", t("Save or discard unsaved changes first."));
        return;
      }
      const targetCwd = baseCwd;
      copyBusyRef.current = true;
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
          setListVersion((v) => v + 1);
          notify(
            "info",
            t(move ? "Moved {name}" : "Copied {name}", { name: res.name }),
          );
        })
        .catch((error: unknown) => {
          if (!mountedRef.current) return;
          notify(
            "error",
            t(move ? "Move failed: {error}" : "Copy failed: {error}", {
              error: fileErrorMessage(error, t("Operation failed")),
            }),
          );
        })
        .finally(() => {
          copyBusyRef.current = false;
        });
    },
    [baseCwd, client, t, preview],
  );

  const confirmDelete = useCallback(() => {
    if (!baseCwd || !deleting || deleteBusy) return;
    const target = deleting;
    const targetCwd = baseCwd;
    if (preview?.isDirtyUnder(target.path, true)) {
      setDeleting(null);
      notify("error", t("Save or discard unsaved changes first."));
      return;
    }
    setDeleteBusy(true);
    void client
      .remove(targetCwd, target.path)
      .then(() => {
        if (!mountedRef.current || cwdRef.current !== targetCwd) return;
        setDeleting(null);
        setClipboard((prev) =>
          prev && matchesPathOrDescendant(prev.src, target.path, true)
            ? null
            : prev,
        );
        preview?.dropPath(target.path);
        setListVersion((v) => v + 1);
        notify("info", t("Deleted {name}", { name: target.name }));
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        notify(
          "error",
          t("Delete failed: {error}", {
            error: fileErrorMessage(error, t("Operation failed")),
          }),
        );
      })
      .finally(() => {
        if (mountedRef.current) setDeleteBusy(false);
      });
  }, [baseCwd, deleting, deleteBusy, client, t, preview]);

  const menuActions = useMemo<FileMenuActions>(
    () => ({
      onPreview: (entry) => preview?.openFilePreview(entry.path),
      onOpenDir: (path) => navigateTo(path),
      onDownload: triggerDownload,
      onReference: (entry) => onReference(entry.path),
      onCreate: startCreate,
      onUpload: upload.startUploadPicker,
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
      upload.startUploadPicker,
      clipboard,
      runCopyOrMove,
      startRename,
      copyWithFeedback,
      baseCwd,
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
    [baseCwd],
  );

  const openButtonMenu = useCallback(
    (event: MouseEvent<HTMLButtonElement>, target: FileMenuTarget) => {
      if (!baseCwd) return;
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      setMenu({ x: rect.right, y: rect.bottom + 2, target });
    },
    [baseCwd],
  );

  const visibleEntries = useMemo(() => {
    if (!listing) return undefined;
    return showHidden
      ? listing.entries
      : listing.entries.filter((entry) => !isHiddenName(entry.name));
  }, [listing, showHidden]);

  const crumbs = useMemo(
    () => breadcrumbsFor(baseCwd || undefined, currentPath, t("Not read yet")),
    [baseCwd, currentPath, t],
  );

  const atHome =
    !!homeDir &&
    (currentPath === homeDir ||
      currentPath.startsWith(`${homeDir}/`) ||
      (currentPath === "" && normBaseCwd === homeDir));
  const atProject = !isAbsolutePath(currentPath);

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

  const canMutateHere = !!baseCwd && currentPath !== MACHINE_ROOT;

  return {
    listRef,
    homeDir,
    currentPath,
    showHidden,
    toggleShowHidden,
    searching,
    setSearching,
    searchQuery,
    setSearchQuery,
    trimmedSearch,
    searchTree,
    searchTruncated,
    searchLoading,
    collapsedDirs,
    setCollapsedDirs,
    listing,
    visibleEntries,
    listError,
    clipboard,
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
    crumbs,
    atHome,
    atProject,
    canMutateHere,
    upload,
    navigateTo,
    startCreate,
    submitCreate,
    startRename,
    submitRename,
    confirmDelete,
    refreshAll,
    openContextMenu,
    openButtonMenu,
  };
}
