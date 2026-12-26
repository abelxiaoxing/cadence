/** Markdown branch export and `@` fuzzy project file lookup for `ChatWorkspace`. */
import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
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
  exportRequest,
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
  exportRequest: number;
}) {
  const { t } = useT();
  const exportAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    },
    [],
  );
  const handleExportMarkdown = useCallback(() => {
    if (!available || centerEntry || exportAbortRef.current || count <= 0)
      return;
    const controller = new AbortController();
    exportAbortRef.current = controller;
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
      });
  }, [
    available,
    centerEntry,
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

  return { searchProjectFiles };
}
