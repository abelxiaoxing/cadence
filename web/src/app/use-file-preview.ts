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
  }));
  const path = open.cwd === baseCwd ? open.path : null;
  const pathRef = useRef(path);
  pathRef.current = path;

  const [file, setFile] = useState<UserFileReadResult>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const pendingPathRef = useRef(pendingPath);
  pendingPathRef.current = pendingPath;
  const [pendingClose, setPendingClose] = useState(false);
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
    setPendingPath(null);
    setPendingClose(false);
  }, [baseCwd]);

  const show = useCallback((filePath: string) => {
    setOpen({ cwd: cwdRef.current, path: filePath });
    setFile(undefined);
    setLoading(true);
    setError(null);
    setPendingPath(null);
    setPendingClose(false);
  }, []);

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

  const openFilePreview = useCallback(
    (filePath: string) => {
      if (pathRef.current === filePath) {
        setPendingPath(null);
        setPendingClose(false);
        // Reading the open file again would replace unsaved edits.
        if (!dirtyRef.current) setVersion((count) => count + 1);
        return;
      }
      if (dirtyRef.current) {
        // The preview asks whether to discard the open edits first.
        setPendingPath(filePath);
        setPendingClose(false);
        return;
      }
      show(filePath);
    },
    [show],
  );

  const confirmPendingSwitch = useCallback(() => {
    const next = pendingPathRef.current;
    if (next === null) return;
    dirtyRef.current = false;
    setDirty(false);
    show(next);
  }, [show]);

  const cancelPendingSwitch = useCallback(() => {
    setPendingPath(null);
    setPendingClose(false);
  }, []);

  const closePreview = useCallback(() => {
    setOpen({ cwd: cwdRef.current, path: null });
    dirtyRef.current = false;
    setDirty(false);
    setPendingPath(null);
    setPendingClose(false);
  }, []);

  /** Closes at once, or asks the preview to confirm discarding its edits and
   * returns false so the caller does not continue as if it had closed. */
  const requestClose = useCallback(() => {
    if (dirtyRef.current) {
      // The latest request owns the confirmation bar.
      setPendingPath(null);
      setPendingClose(true);
      return false;
    }
    closePreview();
    return true;
  }, [closePreview]);

  const refresh = useCallback(() => {
    if (!dirtyRef.current) setVersion((count) => count + 1);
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
        setFile((prev) =>
          prev && prev.path === filePath && prev.kind === "text"
            ? {
                ...prev,
                text,
                size: savedFile.size,
                limited: false,
                editable: true,
              }
            : prev,
        );
        dirtyRef.current = false;
        setDirty(false);
        setPendingPath(null);
        setPendingClose(false);
        setVersion((count) => count + 1);
      }
      // The listing reads the new size and time.
      setSaved((count) => count + 1);
      notify("info", t("Saved {name}", { name: lastSegment(filePath) }));
    },
    [baseCwd, client, t],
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
      refresh,
      isDirtyUnder,
      remapPath: remapOpenPath,
      dropPath,
    }),
    [
      path,
      saved,
      openFilePreview,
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
      file,
      loading,
      error,
      dirty,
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
      confirmPendingSwitch,
      cancelPendingSwitch,
      requestClose,
      closePreview,
      /** Reads the open file again unless it has unsaved edits. */
      refresh,
      /** True while a file at or under `base` has unsaved edits. */
      isDirtyUnder,
      remapPath: remapOpenPath,
      dropPath,
      savePreviewText,
    }),
    [
      path,
      file,
      loading,
      error,
      dirty,
      pendingPath,
      pendingClose,
      saved,
      panelPreview,
      rawUrl,
      handleDirtyChange,
      openFilePreview,
      confirmPendingSwitch,
      cancelPendingSwitch,
      requestClose,
      closePreview,
      refresh,
      isDirtyUnder,
      remapOpenPath,
      dropPath,
      savePreviewText,
    ],
  );
}
