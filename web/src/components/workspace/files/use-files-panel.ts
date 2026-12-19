/** Custom hook composing file listing, search, guarded CRUD mutations and
 * uploads for FilesPanel. Previewing lives above it in app/use-file-preview.ts:
 * this list opens that preview and refuses mutations of its unsaved edits. */
import {
  type DragEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createUserFilesClient,
  fileErrorMessage,
  normalizeWireDir,
  type UserFileListing,
  type UserFilesClient,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
import type { UploadItem } from "./FileToolbar";
import { useFileListing } from "./use-file-listing";
import {
  type FilesPanelPreview,
  matchesPathOrDescendant,
  remapPath,
  useFileMutations,
} from "./use-file-mutations";
import { useFileSearch } from "./use-file-search";

export { type FilesPanelPreview, matchesPathOrDescendant, remapPath };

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

  // A preview save changes a listed size, like a listing mutation does.
  const saved = preview?.saved ?? 0;

  const listingState = useFileListing({
    baseCwd,
    providedHome,
    client,
    initialListing,
    initialError,
    saved,
  });

  const search = useFileSearch({
    baseCwd,
    currentPath: listingState.currentPath,
    showHidden: listingState.showHidden,
    listVersion: listingState.listVersion,
    saved,
    client,
  });

  const refreshAll = useCallback(() => {
    listingState.bumpList();
    preview?.refresh();
  }, [listingState.bumpList, preview]);

  const lastObserved = useRef(observed);
  useEffect(() => {
    if (lastObserved.current === observed) return;
    lastObserved.current = observed;
    refreshAll();
  }, [observed, refreshAll]);

  const upload = useFileUploads({
    baseCwd,
    currentPath: listingState.currentPath,
    client,
    listRef,
    mountedRef,
    onUploaded: listingState.bumpList,
  });

  const clearInlineRef = useRef(() => {});
  const navigateTo = useCallback(
    (nextPath: string) => {
      const normalized = normalizeWireDir(nextPath);
      const wire =
        listingState.normBaseCwd && normalized === listingState.normBaseCwd
          ? ""
          : normalized;
      listingState.setCurrentPath(wire);
      clearInlineRef.current();
      search.clearSearch();
    },
    [listingState.normBaseCwd, listingState.setCurrentPath, search.clearSearch],
  );

  const mutations = useFileMutations({
    baseCwd,
    cwdRef,
    currentPath: listingState.currentPath,
    client,
    mountedRef,
    preview,
    bumpList: listingState.bumpList,
    refreshAll,
    navigateTo,
    startUploadPicker: upload.startUploadPicker,
    onReference,
  });
  clearInlineRef.current = mutations.clearInline;

  return {
    listRef,
    homeDir: listingState.homeDir,
    currentPath: listingState.currentPath,
    showHidden: listingState.showHidden,
    toggleShowHidden: listingState.toggleShowHidden,
    searching: search.searching,
    setSearching: search.setSearching,
    searchQuery: search.searchQuery,
    setSearchQuery: search.setSearchQuery,
    trimmedSearch: search.trimmedSearch,
    searchTree: search.searchTree,
    searchTruncated: search.searchTruncated,
    searchLoading: search.searchLoading,
    collapsedDirs: search.collapsedDirs,
    setCollapsedDirs: search.setCollapsedDirs,
    listing: listingState.listing,
    visibleEntries: listingState.visibleEntries,
    listError: listingState.listError,
    clipboard: mutations.clipboard,
    copyBusy: mutations.copyBusy,
    clearClipboard: mutations.clearClipboard,
    pasteClipboard: mutations.pasteClipboard,
    creating: mutations.creating,
    setCreating: mutations.setCreating,
    createDraft: mutations.createDraft,
    setCreateDraft: mutations.setCreateDraft,
    createBusy: mutations.createBusy,
    renaming: mutations.renaming,
    setRenaming: mutations.setRenaming,
    renameDraft: mutations.renameDraft,
    setRenameDraft: mutations.setRenameDraft,
    renameBusy: mutations.renameBusy,
    deleting: mutations.deleting,
    setDeleting: mutations.setDeleting,
    deleteBusy: mutations.deleteBusy,
    menu: mutations.menu,
    setMenu: mutations.setMenu,
    menuItems: mutations.menuItems,
    crumbs: listingState.crumbs,
    atHome: listingState.atHome,
    atProject: listingState.atProject,
    canMutateHere: listingState.canMutateHere,
    upload,
    navigateTo,
    startCreate: mutations.startCreate,
    submitCreate: mutations.submitCreate,
    startRename: mutations.startRename,
    submitRename: mutations.submitRename,
    confirmDelete: mutations.confirmDelete,
    refreshAll,
    openContextMenu: mutations.openContextMenu,
    openButtonMenu: mutations.openButtonMenu,
  };
}
