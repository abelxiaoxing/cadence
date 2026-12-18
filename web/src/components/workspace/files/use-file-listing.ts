/** Directory browsing, home resolution, hidden-file preference and breadcrumbs
 * for FilesPanel. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  breadcrumbsFor,
  fileErrorMessage,
  isAbsolutePath,
  isHiddenName,
  MACHINE_ROOT,
  normalizeWireDir,
  type UserFileListing,
  type UserFilesClient,
} from "../../../client/user-files";
import { useT } from "../../../i18n/locale";

const LS_SHOW_HIDDEN = "cadence:files-show-hidden";

function readShowHidden(): boolean {
  try {
    return localStorage.getItem(LS_SHOW_HIDDEN) === "1";
  } catch {
    return false;
  }
}

export function useFileListing({
  baseCwd,
  providedHome,
  client,
  initialListing,
  initialError,
  saved,
}: {
  baseCwd: string;
  providedHome?: string;
  client: UserFilesClient;
  initialListing?: UserFileListing;
  initialError?: string;
  saved: number;
}) {
  const { t } = useT();
  const tRef = useRef(t);
  tRef.current = t;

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
  const [showHidden, setShowHidden] = useState(readShowHidden);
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

  const prevBaseCwdRef = useRef(baseCwd);
  useEffect(() => {
    if (prevBaseCwdRef.current === baseCwd) return;
    prevBaseCwdRef.current = baseCwd;
    setCurrentPath("");
    setListingState(undefined);
    setListError(null);
  }, [baseCwd]);

  const bumpList = useCallback(() => setListVersion((v) => v + 1), []);

  const toggleShowHidden = useCallback(() => {
    setShowHidden((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_SHOW_HIDDEN, next ? "1" : "0");
      } catch {}
      return next;
    });
  }, []);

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
  const canMutateHere = !!baseCwd && currentPath !== MACHINE_ROOT;

  return {
    homeDir,
    normBaseCwd,
    currentPath,
    setCurrentPath,
    showHidden,
    toggleShowHidden,
    listing,
    visibleEntries,
    listError,
    listVersion,
    bumpList,
    crumbs,
    atHome,
    atProject,
    canMutateHere,
  };
}
