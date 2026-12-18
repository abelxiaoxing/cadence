/** Debounced recursive file search and search-tree collapse state for FilesPanel. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildSearchTree,
  type UserFileSearchHit,
  type UserFilesClient,
} from "../../../client/user-files";

export function useFileSearch({
  baseCwd,
  currentPath,
  showHidden,
  listVersion,
  saved,
  client,
}: {
  baseCwd: string;
  currentPath: string;
  showHidden: boolean;
  listVersion: number;
  saved: number;
  client: UserFilesClient;
}) {
  const [searching, setSearching] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<UserFileSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<string[]>([]);

  const prevBaseCwdRef = useRef(baseCwd);
  useEffect(() => {
    if (prevBaseCwdRef.current === baseCwd) return;
    prevBaseCwdRef.current = baseCwd;
    setSearching(false);
    setSearchQuery("");
  }, [baseCwd]);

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

  const clearSearch = useCallback(() => {
    setSearching(false);
    setSearchQuery("");
  }, []);

  return {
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
    clearSearch,
  };
}
