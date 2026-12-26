/** In-conversation search bar state, Markdown branch export, and `@` fuzzy
 * project file lookup for `ChatWorkspace`. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChatSearchHit } from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import {
  type ConversationExportStats,
  exportConversationMarkdown,
  triggerMarkdownDownload,
} from "../../../client/conversation-export";
import type { LoadedTurn } from "../../../client/conversation-reader";
import { createUserFilesClient } from "../../../client/user-files";
import { isProjectRelativePath } from "../../../composer/at-mention";
import { describeError, useT } from "../../../i18n/locale";
import { notify } from "../../../layout/toasts";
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
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const searchOpener = useRef<HTMLElement | null>(null);
  // Capture before the bar's focus effect, once per opening (including shortcuts).
  useLayoutEffect(() => {
    if (searchOpen) {
      const previous = document.activeElement;
      searchOpener.current = previous instanceof HTMLElement ? previous : null;
    } else {
      const previous = searchOpener.current;
      searchOpener.current = null;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    }
  }, [searchOpen]);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [externalSearchJump, setExternalSearchJump] = useState<{
    ticket: number;
    query: string;
    hit: ChatSearchHit;
  } | null>(null);
  const [searchReveal, setSearchReveal] = useState<SearchRevealTarget | null>(
    null,
  );
  const [waitingJump, setWaitingJump] = useState<{
    turnId: string;
    ordinal: number;
    ticket: number;
  } | null>(null);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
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
      const ticket = ++searchTicketRef.current;
      showFrom(hit.ordinal);
      setSearchReveal({
        ticket,
        ordinal: hit.ordinal,
        turnId: hit.turnId,
        role: hit.role,
        ...(hit.stepId ? { stepId: hit.stepId } : {}),
        toolName: hit.toolName,
        query,
      });
      const loaded = turnsRef.current.find(
        (turn) => turn.header.id === hit.turnId || turn.ordinal === hit.ordinal,
      );
      if (loaded) {
        setWaitingJump(null);
        setJump({ id: loaded.header.id });
      } else {
        setWaitingJump({ turnId: hit.turnId, ordinal: hit.ordinal, ticket });
      }
    },
    [showFrom, setJump],
  );

  // Wait for an unloaded earlier page to arrive before jumping so useChatScroll
  // can pin the row, release follow mode (`stick`), and scroll reliably.
  useEffect(() => {
    if (!waitingJump) return;
    const loaded = turns.find(
      (turn) =>
        turn.header.id === waitingJump.turnId ||
        turn.ordinal === waitingJump.ordinal,
    );
    if (!loaded) return;
    setWaitingJump(null);
    setJump({ id: loaded.header.id });
  }, [turns, waitingJump, setJump]);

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
    setExternalSearchJump({
      ticket: pendingSearchJump.ticket,
      query: pendingSearchJump.query,
      hit: pendingSearchJump.hit,
    });
    setSearchOpen(true);
    handleSelectSearchHit(pendingSearchJump.hit, pendingSearchJump.query);
    onSearchJumpConsumed?.(pendingSearchJump.ticket);
  }, [pendingSearchJump, id, handleSelectSearchHit, onSearchJumpConsumed]);

  const [exportingMd, setExportingMd] = useState(false);
  const exportAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    },
    [],
  );
  const handleExportMarkdown = useCallback(() => {
    if (!available || centerEntry || exportingMd || count <= 0) return;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportingMd(true);
    let exportStats: ConversationExportStats = {
      truncatedSteps: 0,
      incompleteTurns: 0,
    };
    void exportConversationMarkdown({
      client: reader,
      conversationId: id,
      leaf: branch,
      title: title || t("Conversation"),
      count,
      loadedTurns: turns,
      signal: controller.signal,
      onStats: (stats) => {
        exportStats = stats;
      },
    })
      .then((markdown) => {
        if (controller.signal.aborted || !alive.current) return;
        triggerMarkdownDownload(title || id, markdown);
        const partial =
          exportStats.truncatedSteps > 0 || exportStats.incompleteTurns > 0;
        notify(
          "info",
          t(
            partial
              ? "Exported conversation as Markdown (some long content was truncated)"
              : "Exported conversation as Markdown",
          ),
        );
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || !alive.current) return;
        const code = err instanceof Error ? err.message : "unavailable";
        notify(
          "error",
          t("Export failed: {error}", { error: describeError(t, code) }),
        );
      })
      .finally(() => {
        if (exportAbortRef.current === controller)
          exportAbortRef.current = null;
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
    setSearchInitialQuery("");
    setExternalSearchJump(null);
    setSearchReveal(null);
    setWaitingJump(null);
  }, []);

  const toggleSearch = useCallback(() => {
    if (searchOpenRef.current) closeSearch();
    else setSearchOpen(true);
  }, [closeSearch]);

  return {
    searchOpen,
    searchInitialQuery,
    externalSearchJump,
    searchReveal,
    handleSelectSearchHit,
    closeSearch,
    toggleSearch,
    exportingMd,
    handleExportMarkdown,
    searchProjectFiles,
  };
}
