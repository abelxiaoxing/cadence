/** App-level file preview: the one file shown over the centre column. The
 * file list opens, follows and closes it; the preview layer reads, edits and
 * saves it. Unsaved edits outlive right-tab changes and are dropped, as a
 * remounted file panel drops them, when another folder is selected. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createUserFilesClient,
  fileErrorMessage,
  lastSegment,
  type UserFileReadResult,
  type UserFilesClient,
} from "../client/user-files";
import {
  type FilesPanelPreview,
  matchesPathOrDescendant,
  remapPath,
} from "../components/workspace/files/use-files-panel";
import { useT } from "../i18n/locale";
import { notify } from "../layout/toasts";

export type FilePreviewApi = ReturnType<typeof useFilePreview>;

export function useFilePreview({
  baseCwd,
  csrf,
  providedClient,
}: {
  /** Folder the previewed paths are relative to; another folder closes it. */
  baseCwd: string;
  csrf?: string;
  /** A client seam for tests; the browser client otherwise. */
  providedClient?: UserFilesClient;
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

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // An open path belongs to the folder it was opened in, so another folder
  // closes it in the same render rather than reading a same-named file there.
  const [open, setOpen] = useState(() => ({
    cwd: baseCwd,
    path: null as string | null,
    source: "tree" as "tree" | "chat",
    line: null as number | null,
    lineTicket: 0,
    anchor: null as string | null,
    anchorTicket: 0,
    autoEditTicket: 0,
  }));
  const path = open.cwd === baseCwd ? open.path : null;
  const openerSource = open.cwd === baseCwd ? open.source : "tree";
  const targetLine = open.cwd === baseCwd ? open.line : null;
  const targetLineTicket = open.cwd === baseCwd ? open.lineTicket : 0;
  const targetAnchor = open.cwd === baseCwd ? open.anchor : null;
  const targetAnchorTicket = open.cwd === baseCwd ? open.anchorTicket : 0;
  const autoEditTicket = open.cwd === baseCwd ? open.autoEditTicket : 0;
  const nextAutoEditRef = useRef(0);
  const pathRef = useRef(path);
  pathRef.current = path;

  const [file, setFile] = useState<UserFileReadResult>();
  const fileRef = useRef(file);
  fileRef.current = file;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [diskChanged, setDiskChanged] = useState(false);
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const pendingPathRef = useRef(pendingPath);
  pendingPathRef.current = pendingPath;
  const [pendingClose, setPendingClose] = useState(false);
  const suppressFocusRestoreRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  // Mutations and refreshes guard on this between renders.
  const dirtyRef = useRef(false);
  const [saved, setSaved] = useState(0);

  const prevCwd = useRef(baseCwd);
  useEffect(() => {
    if (prevCwd.current === baseCwd) return;
    prevCwd.current = baseCwd;
    dirtyRef.current = false;
    setDirty(false);
    setDiskChanged(false);
    setPendingPath(null);
    setPendingClose(false);
  }, [baseCwd]);

  useEffect(() => {
    if (
      !dirty ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      if (typeof window.removeEventListener === "function")
        window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [dirty]);

  const show = useCallback(
    (
      filePath: string,
      source: "tree" | "chat" = "tree",
      line: number | null = null,
      anchor: string | null = null,
      autoEdit = false,
    ) => {
      suppressFocusRestoreRef.current = false;
      const editTicket = autoEdit ? ++nextAutoEditRef.current : 0;
      setOpen((prev) => ({
        cwd: cwdRef.current,
        path: filePath,
        source,
        line,
        lineTicket: prev.lineTicket + 1,
        anchor,
        anchorTicket: prev.anchorTicket + 1,
        autoEditTicket: editTicket,
      }));
      setFile(undefined);
      setLoading(true);
      setError(null);
      setDiskChanged(false);
      setPendingPath(null);
      setPendingClose(false);
    },
    [],
  );

  useEffect(() => {
    void version;
    if (!baseCwd || path === null) {
      setFile(undefined);
      setError(null);
      setLoading(false);
      return;
    }
    const abort = new AbortController();
    setLoading(true);
    setError(null);
    void client
      .read(baseCwd, path, abort.signal)
      .then((next) => {
        if (abort.signal.aborted) return;
        setFile(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (abort.signal.aborted) return;
        setFile(undefined);
        setError(fileErrorMessage(cause, tRef.current("Failed to read file")));
        setLoading(false);
      });
    return () => abort.abort();
  }, [baseCwd, path, version, client]);

  const handleDirtyChange = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
    // Clean edits leave nothing to confirm or discard.
    if (!next) {
      setPendingPath(null);
      setPendingClose(false);
    }
  }, []);

  const pendingSourceRef = useRef<"tree" | "chat">("tree");
  const pendingLineRef = useRef<number | null>(null);
  const pendingAnchorRef = useRef<string | null>(null);
  const pendingAutoEditRef = useRef(false);
  const openFilePreview = useCallback(
    (
      filePath: string,
      source: "tree" | "chat" = "tree",
      line: number | null = null,
      anchor: string | null = null,
      autoEdit = false,
    ) => {
      if (pathRef.current === filePath) {
        setPendingPath(null);
        setPendingClose(false);
        if (autoEdit) {
          suppressFocusRestoreRef.current = false;
          const editTicket = ++nextAutoEditRef.current;
          setOpen((prev) => ({ ...prev, autoEditTicket: editTicket }));
        } else if (line !== null) {
          suppressFocusRestoreRef.current = false;
          setOpen((prev) => ({
            ...prev,
            line,
            lineTicket: prev.lineTicket + 1,
            anchor: null,
          }));
        } else if (anchor !== null) {
          suppressFocusRestoreRef.current = false;
          setOpen((prev) => ({
            ...prev,
            line: null,
            anchor,
            anchorTicket: prev.anchorTicket + 1,
          }));
        }
        // Reading the open file again would replace unsaved edits.
        if (!dirtyRef.current) setVersion((count) => count + 1);
        return;
      }
      if (dirtyRef.current) {
        // The preview asks whether to discard the open edits first.
        pendingSourceRef.current = source;
        pendingLineRef.current = line;
        pendingAnchorRef.current = anchor;
        pendingAutoEditRef.current = autoEdit;
        setPendingPath(filePath);
        setPendingClose(false);
        return;
      }
      show(filePath, source, line, anchor, autoEdit);
    },
    [show],
  );

  const openFileForEdit = useCallback(
    (filePath: string) => openFilePreview(filePath, "tree", null, null, true),
    [openFilePreview],
  );

  const confirmPendingSwitch = useCallback(() => {
    const next = pendingPathRef.current;
    if (next === null) return;
    dirtyRef.current = false;
    setDirty(false);
    const autoEdit = pendingAutoEditRef.current;
    pendingAutoEditRef.current = false;
    show(
      next,
      pendingSourceRef.current,
      pendingLineRef.current,
      pendingAnchorRef.current,
      autoEdit,
    );
  }, [show]);

  const cancelPendingSwitch = useCallback(() => {
    pendingLineRef.current = null;
    pendingAnchorRef.current = null;
    pendingAutoEditRef.current = false;
    setPendingPath(null);
    setPendingClose(false);
  }, []);

  const closePreview = useCallback((options?: { restoreFocus?: boolean }) => {
    suppressFocusRestoreRef.current = options?.restoreFocus === false;
    pendingLineRef.current = null;
    pendingAnchorRef.current = null;
    pendingAutoEditRef.current = false;
    setOpen((prev) => ({
      cwd: cwdRef.current,
      path: null,
      source: "tree",
      line: null,
      lineTicket: prev.lineTicket,
      anchor: null,
      anchorTicket: prev.anchorTicket,
      autoEditTicket: 0,
    }));
    dirtyRef.current = false;
    setDirty(false);
    setDiskChanged(false);
    setPendingPath(null);
    setPendingClose(false);
  }, []);

  /** Closes at once (unless `closeIfClean === false`), or asks the preview to
   * confirm discarding its edits and returns false so the caller does not
   * continue as if it had closed. */
  const requestClose = useCallback(
    (options?: { restoreFocus?: boolean; closeIfClean?: boolean }) => {
      if (dirtyRef.current) {
        // The latest request owns the confirmation bar.
        setPendingPath(null);
        setPendingClose(true);
        return false;
      }
      if (options?.closeIfClean !== false) closePreview(options);
      return true;
    },
    [closePreview],
  );

  const consumeRestoreFocus = useCallback(() => {
    const restore = !suppressFocusRestoreRef.current;
    suppressFocusRestoreRef.current = false;
    return restore;
  }, []);

  const refresh = useCallback(() => {
    if (!dirtyRef.current) setVersion((count) => count + 1);
  }, []);

  const diskCheckAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => diskCheckAbortRef.current?.abort(), []);

  /** Quietly sync the open preview after a turn or workflow settles.
   * Readonly previews update in place without flashing loading state; active
   * edits compare against disk in the background and raise `diskChanged`
   * without overwriting `file` state or invalidating `dirty`. */
  const checkDiskChanged = useCallback(() => {
    const targetCwd = cwdRef.current;
    const targetPath = pathRef.current;
    if (!targetCwd || targetPath === null) return;
    diskCheckAbortRef.current?.abort();
    const abort = new AbortController();
    diskCheckAbortRef.current = abort;
    void client
      .read(targetCwd, targetPath, abort.signal)
      .then((next) => {
        if (
          abort.signal.aborted ||
          !mountedRef.current ||
          cwdRef.current !== targetCwd ||
          pathRef.current !== targetPath
        )
          return;
        const current = fileRef.current;
        const changed =
          !current ||
          current.kind !== next.kind ||
          current.size !== next.size ||
          (current.kind === "text" &&
            next.kind === "text" &&
            current.text !== next.text);
        if (!changed) return;
        if (dirtyRef.current) {
          setDiskChanged(true);
        } else {
          setFile(next);
          setError(null);
          setDiskChanged(false);
        }
      })
      .catch((cause: unknown) => {
        if (
          abort.signal.aborted ||
          !mountedRef.current ||
          cwdRef.current !== targetCwd ||
          pathRef.current !== targetPath
        )
          return;
        if (!dirtyRef.current) {
          setFile(undefined);
          setError(
            fileErrorMessage(cause, tRef.current("Failed to read file")),
          );
        }
      });
  }, [client]);

  const dismissDiskChanged = useCallback(() => {
    setDiskChanged(false);
  }, []);

  const reloadFromDisk = useCallback(() => {
    dirtyRef.current = false;
    setDirty(false);
    setDiskChanged(false);
    setPendingPath(null);
    setPendingClose(false);
    setVersion((count) => count + 1);
  }, []);

  const isDirtyUnder = useCallback((base: string, isDir: boolean) => {
    const current = pathRef.current;
    return (
      current !== null &&
      dirtyRef.current &&
      matchesPathOrDescendant(current, base, isDir)
    );
  }, []);

  const remapOpenPath = useCallback(
    (oldPath: string, newPath: string, isDir: boolean) => {
      const pending = pendingPathRef.current;
      const next =
        pathRef.current === null
          ? null
          : remapPath(pathRef.current, oldPath, newPath, isDir);
      if (next !== null) show(next);
      if (pending)
        setPendingPath(remapPath(pending, oldPath, newPath, isDir) ?? pending);
    },
    [show],
  );

  const dropPath = useCallback(
    (removed: string) => {
      const current = pathRef.current;
      const pending = pendingPathRef.current;
      if (current !== null && matchesPathOrDescendant(current, removed, true))
        closePreview();
      else if (
        pending !== null &&
        matchesPathOrDescendant(pending, removed, true)
      )
        setPendingPath(null);
    },
    [closePreview],
  );

  const savePreviewText = useCallback(
    async (filePath: string, text: string) => {
      if (!baseCwd) throw new Error("No folder");
      const targetCwd = baseCwd;
      const savedFile = await client.write(targetCwd, filePath, text);
      if (!mountedRef.current || cwdRef.current !== targetCwd) return;
      if (pathRef.current === filePath) {
        const prevFile = fileRef.current;
        if (
          prevFile &&
          prevFile.path === filePath &&
          prevFile.kind === "text"
        ) {
          const updated: UserFileReadResult = {
            ...prevFile,
            text,
            size: savedFile.size,
            limited: false,
            editable: true,
          };
          fileRef.current = updated;
          setFile(updated);
        }
        dirtyRef.current = false;
        setDirty(false);
        setDiskChanged(false);
        setPendingPath(null);
        setPendingClose(false);
        checkDiskChanged();
      }
      // The listing reads the new size and time.
      setSaved((count) => count + 1);
      notify("info", t("Saved {name}", { name: lastSegment(filePath) }));
    },
    [baseCwd, client, t, checkDiskChanged],
  );

  const rawUrl = useCallback(
    (filePath: string, download = false) =>
      client.rawUrl(cwdRef.current, filePath, download),
    [client],
  );

  // Narrow, memo-stable view for FilesPanel / MemoAppInspector so reading or
  // editing file contents in the centre preview never re-renders the file tree.
  const panelPreview = useMemo<FilesPanelPreview>(
    () => ({
      path,
      saved,
      openFilePreview,
      openFileForEdit,
      refresh,
      isDirtyUnder,
      remapPath: remapOpenPath,
      dropPath,
    }),
    [
      path,
      saved,
      openFilePreview,
      openFileForEdit,
      refresh,
      isDirtyUnder,
      remapOpenPath,
      dropPath,
    ],
  );

  return useMemo(
    () => ({
      /** The open file's path inside the folder; null while closed. */
      path,
      /** Whether opened from the file tree or from a chat/diff link. */
      openerSource,
      /** Optional 1-based line target when opened from a chat/file reference. */
      targetLine,
      targetLineTicket,
      targetAnchor,
      targetAnchorTicket,
      autoEditTicket,
      file,
      loading,
      error,
      dirty,
      /** True when the open file changed on disk while unsaved edits exist. */
      diskChanged,
      /** Another file requested while the open one has unsaved edits. */
      pendingPath,
      /** A close or reference requested while the open file has unsaved edits. */
      pendingClose,
      /** Counts preview saves; the file list reads again when it changes. */
      saved,
      /** Narrow memo-stable handle for MemoAppInspector / FilesPanel. */
      panelPreview,
      rawUrl,
      handleDirtyChange,
      openFilePreview,
      openFileForEdit,
      confirmPendingSwitch,
      cancelPendingSwitch,
      requestClose,
      closePreview,
      consumeRestoreFocus,
      /** Reads the open file again unless it has unsaved edits. */
      refresh,
      checkDiskChanged,
      dismissDiskChanged,
      reloadFromDisk,
      /** True while a file at or under `base` has unsaved edits. */
      isDirtyUnder,
      remapPath: remapOpenPath,
      dropPath,
      savePreviewText,
    }),
    [
      path,
      openerSource,
      targetLine,
      targetLineTicket,
      targetAnchor,
      targetAnchorTicket,
      autoEditTicket,
      file,
      loading,
      error,
      dirty,
      diskChanged,
      pendingPath,
      pendingClose,
      saved,
      panelPreview,
      rawUrl,
      handleDirtyChange,
      openFilePreview,
      openFileForEdit,
      confirmPendingSwitch,
      cancelPendingSwitch,
      requestClose,
      closePreview,
      consumeRestoreFocus,
      refresh,
      checkDiskChanged,
      dismissDiskChanged,
      reloadFromDisk,
      isDirtyUnder,
      remapOpenPath,
      dropPath,
      savePreviewText,
    ],
  );
}
