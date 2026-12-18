/** In-conversation search bar state, Markdown branch export, and `@` fuzzy
 * project file lookup for `ChatWorkspace`. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChatSearchHit } from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import {
  exportConversationMarkdown,
  triggerMarkdownDownload,
} from "../../../client/conversation-export";
import type { LoadedTurn } from "../../../client/conversation-reader";
import { createUserFilesClient } from "../../../client/user-files";
import { isProjectRelativePath } from "../../../composer/at-mention";
import { useT } from "../../../i18n/locale";
import type { PendingSearchJump, SearchRevealTarget } from "./types";

export function useChatTools({
  id,
  branch,
  title,
  available,
  centerEntry,
  hidden,
  alive,
  reader,
  count,
  turns,
  contextCwd,
  searchRequest,
  exportRequest,
  pendingSearchJump,
  onSearchJumpConsumed,
  showFrom,
  setJump,
}: {
  id: string;
  branch: string | null;
  title?: string;
  available: boolean;
  centerEntry: boolean;
  hidden: boolean;
  alive: RefObject<boolean>;
  reader: Pick<ServiceClient, "workbenchRead">;
  count: number;
  turns: readonly LoadedTurn[];
  contextCwd?: string;
  searchRequest: number;
  exportRequest: number;
  pendingSearchJump?: PendingSearchJump;
  onSearchJumpConsumed?(ticket: number): void;
  showFrom(ordinal: number): void;
  setJump(jump: { id: string } | null): void;
}) {
  const { t } = useT();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [searchReveal, setSearchReveal] = useState<SearchRevealTarget | null>(
    null,
  );
  const searchTicketRef = useRef(0);
  const lastSearchRequest = useRef(searchRequest);
  useEffect(() => {
    if (searchRequest !== lastSearchRequest.current) {
      lastSearchRequest.current = searchRequest;
      if (!hidden && available && !centerEntry) setSearchOpen(true);
    }
  }, [searchRequest, hidden, available, centerEntry]);

  const handleSelectSearchHit = useCallback(
    (hit: ChatSearchHit, query: string) => {
      showFrom(hit.ordinal);
      setJump({ id: hit.turnId });
      setSearchReveal({
        ticket: ++searchTicketRef.current,
        ordinal: hit.ordinal,
        turnId: hit.turnId,
        role: hit.role,
        toolName: hit.toolName,
        query,
      });
    },
    [showFrom, setJump],
  );

  const consumedJumpRef = useRef(0);
  useEffect(() => {
    if (
      !pendingSearchJump ||
      pendingSearchJump.conversationId !== id ||
      consumedJumpRef.current === pendingSearchJump.ticket
    )
      return;
    consumedJumpRef.current = pendingSearchJump.ticket;
    setSearchInitialQuery(pendingSearchJump.query);
    setSearchOpen(true);
    handleSelectSearchHit(pendingSearchJump.hit, pendingSearchJump.query);
    onSearchJumpConsumed?.(pendingSearchJump.ticket);
  }, [pendingSearchJump, id, handleSelectSearchHit, onSearchJumpConsumed]);

  const [exportingMd, setExportingMd] = useState(false);
  const handleExportMarkdown = useCallback(() => {
    if (!available || centerEntry || exportingMd || count <= 0) return;
    setExportingMd(true);
    const controller = new AbortController();
    void exportConversationMarkdown({
      client: reader,
      conversationId: id,
      leaf: branch,
      title: title || t("Conversation"),
      count,
      loadedTurns: turns,
      signal: controller.signal,
    })
      .then((markdown) => {
        if (!alive.current) return;
        triggerMarkdownDownload(title || id, markdown);
      })
      .catch(() => {
        /* Readonly export failure leaves conversation state untouched. */
      })
      .finally(() => {
        if (alive.current) setExportingMd(false);
      });
  }, [
    available,
    centerEntry,
    exportingMd,
    reader,
    id,
    branch,
    title,
    t,
    count,
    turns,
    alive,
  ]);

  const lastExportRequest = useRef(exportRequest);
  useEffect(() => {
    if (exportRequest !== lastExportRequest.current) {
      lastExportRequest.current = exportRequest;
      if (!hidden) handleExportMarkdown();
    }
  }, [exportRequest, hidden, handleExportMarkdown]);

  const userFiles = useMemo(() => createUserFilesClient(), []);
  const searchProjectFiles = useCallback(
    async (query: string, signal: AbortSignal) => {
      if (!contextCwd) return { entries: [], limited: false };
      const includeHidden = query.startsWith(".") || query.includes("/.");
      const res = await userFiles.search(
        contextCwd,
        query,
        "",
        includeHidden,
        signal,
        "fuzzy",
      );
      return {
        entries: res.results
          .filter((hit) => isProjectRelativePath(hit.path))
          .slice(0, 50)
          .map((hit) => ({
            name: hit.name,
            path: hit.path,
            directory: hit.directory,
          })),
        limited: res.truncated,
      };
    },
    [userFiles, contextCwd],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchReveal(null);
  }, []);

  const toggleSearch = useCallback(() => {
    setSearchOpen((shown) => !shown);
  }, []);

  return {
    searchOpen,
    searchInitialQuery,
    searchReveal,
    handleSelectSearchHit,
    closeSearch,
    toggleSearch,
    exportingMd,
    handleExportMarkdown,
    searchProjectFiles,
  };
}
