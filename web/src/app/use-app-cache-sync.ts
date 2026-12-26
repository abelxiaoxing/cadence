/** Project-scoped readonly view cache lifecycle, settlement-edge file sync,
 * and chat-to-preview file link registration. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import type { ChatSummary } from "../../../src/service/contracts/workbench.ts";
import {
  ConversationViewCache,
  type ProjectDisplaySnapshot,
} from "../client/conversation-cache";
import type { ObservationAccess } from "../client/observer";
import {
  registerFilePreviewLink,
  resolvePreviewTarget,
} from "../components/workspace/file-preview-context";

export function useAppCacheSync({
  project,
  projectCache,
  projectSnapshot,
  onProjectWorkspace,
  onProjectChats,
  access,
  signInRequired,
  projectObserved,
  observedWorkspaceId,
  conversationAvailable,
  chatsLoading,
  liveChatEntries,
  chatId,
  leaf,
  isChatBusy,
  activeWorkflowIds,
  filesCwd,
  filesTab,
  previewPath,
  onCheckDiskChanged,
  onOpenFilePreview,
  onCloseDrawer,
}: {
  project?: ProjectEntry;
  projectCache?: ConversationViewCache;
  projectSnapshot?: ProjectDisplaySnapshot;
  onProjectWorkspace?(projectId: string, workspaceId: string | null): void;
  onProjectChats?(projectId: string, entries: ChatSummary[]): void;
  access: ObservationAccess;
  signInRequired: boolean;
  projectObserved: boolean;
  observedWorkspaceId: string | null;
  conversationAvailable: boolean;
  chatsLoading: boolean;
  liveChatEntries?: ChatSummary[];
  chatId: string | null;
  leaf: string | null;
  isChatBusy: boolean;
  activeWorkflowIds: readonly string[];
  filesCwd: string;
  filesTab: boolean;
  previewPath: string | null;
  onCheckDiskChanged(): void;
  onOpenFilePreview(
    path: string,
    source?: "tree" | "chat",
    line?: number | null,
    anchor?: string | null,
  ): void;
  onCloseDrawer(): void;
}) {
  // Project-scoped readonly display LRU cache (lifted to Workbench for instant
  // cross-project switching; falls back to local cache on standalone direct owners).
  // Cleared synchronously on access revocation (401/403) or sign-in required.
  const conversationCache = useMemo(
    () => projectCache ?? new ConversationViewCache(),
    [projectCache],
  );
  useLayoutEffect(() => {
    if (signInRequired || access.signal.aborted) {
      conversationCache.clear();
      return;
    }
    return access.subscribe(() => conversationCache.clear());
  }, [access, conversationCache, signInRequired]);

  // Record readonly per-project workspaceId and sidebar head snapshots once observed.
  const projectId = project?.id;
  useEffect(() => {
    if (projectId && projectObserved && !signInRequired)
      onProjectWorkspace?.(projectId, observedWorkspaceId);
  }, [
    projectId,
    projectObserved,
    signInRequired,
    observedWorkspaceId,
    onProjectWorkspace,
  ]);
  useEffect(() => {
    if (
      projectId &&
      conversationAvailable &&
      !signInRequired &&
      !chatsLoading &&
      liveChatEntries
    )
      onProjectChats?.(projectId, liveChatEntries.slice(0, 50));
  }, [
    projectId,
    conversationAvailable,
    signInRequired,
    chatsLoading,
    liveChatEntries,
    onProjectChats,
  ]);

  // Quietly refresh FilesPanel and check open FilePreview only on turn or
  // workflow settlement edges (never on 150ms streaming ticks).
  const [filesSyncSeq, setFilesSyncSeq] = useState(0);
  const syncHandles = {
    filesTab,
    previewPath,
    onCheckDiskChanged,
    onOpenFilePreview,
    onCloseDrawer,
  };
  const syncHandlesRef = useRef(syncHandles);
  useLayoutEffect(() => {
    syncHandlesRef.current = syncHandles;
  });
  const prevBusyRef = useRef<{ chat: boolean; wfIds: readonly string[] }>({
    chat: isChatBusy,
    wfIds: activeWorkflowIds,
  });
  useEffect(() => {
    const prev = prevBusyRef.current;
    const chatSettled = prev.chat && !isChatBusy;
    const wfSettled = prev.wfIds.some((id) => !activeWorkflowIds.includes(id));
    prevBusyRef.current = { chat: isChatBusy, wfIds: activeWorkflowIds };
    if (!chatSettled && !wfSettled) return;
    if (syncHandlesRef.current.previewPath !== null)
      syncHandlesRef.current.onCheckDiskChanged();
    if (syncHandlesRef.current.filesTab) setFilesSyncSeq((count) => count + 1);
  }, [isChatBusy, activeWorkflowIds]);

  useEffect(() => {
    if (!filesCwd) return registerFilePreviewLink(null);
    return registerFilePreviewLink({
      baseCwd: filesCwd,
      open(rawPath: string, turnCwd?: string, line?: number, anchor?: string) {
        const target = resolvePreviewTarget(rawPath, filesCwd, turnCwd);
        if (!target) return;
        syncHandlesRef.current.onOpenFilePreview(
          target,
          "chat",
          line ?? null,
          anchor ?? null,
        );
        syncHandlesRef.current.onCloseDrawer();
      },
    });
  }, [filesCwd]);

  const hasCachedChat = Boolean(
    project &&
      !signInRequired &&
      !access.signal.aborted &&
      chatId &&
      projectSnapshot?.observedWorkspace &&
      conversationCache.has(chatId, leaf),
  );

  return { conversationCache, hasCachedChat, filesSyncSeq };
}
