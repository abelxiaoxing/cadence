import { useMemo } from "react";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import type { ChatSummary } from "../../../src/service/contracts/workbench.ts";
import type {
  ConversationViewCache,
  ProjectDisplaySnapshot,
} from "../client/conversation-cache";
import type { ActivityListProps } from "../components/workspace/ActivityList";
import { useAppCacheSync } from "./use-app-cache-sync";
import type { RosterSource } from "./use-app-connection";
import type { RosterNavigation } from "./use-app-navigation";
import { useAppRosters } from "./use-app-rosters";
import { useFilePreview } from "./use-file-preview";

/** The sidebar head, displayed transcript and preview share a project scope.
 * Retire cached data in the very render that observes a replacement workspace,
 * before Workbench has had a chance to invalidate its own cache. */
export function useProjectDisplay({
  source,
  nav,
  project,
  observedWorkspaceId,
  cachedProject,
  cachedViews,
  onProjectWorkspace,
  onProjectChats,
  observedDiscovery,
  projectEntries,
  entryCsrf,
  leaf,
  filesTab,
  closeDrawer,
}: {
  source: RosterSource;
  nav: RosterNavigation;
  project?: ProjectEntry;
  observedWorkspaceId: string | null;
  cachedProject?: ProjectDisplaySnapshot;
  cachedViews?: ConversationViewCache;
  onProjectWorkspace?(projectId: string, workspaceId: string | null): void;
  onProjectChats?(projectId: string, entries: ChatSummary[]): void;
  observedDiscovery?: ActivityListProps;
  projectEntries?: { path: string; current: boolean }[];
  entryCsrf?: string;
  leaf: string | null;
  filesTab: boolean;
  closeDrawer(): void;
}) {
  const changed =
    source.projectObserved &&
    cachedProject?.observedWorkspace &&
    cachedProject.workspaceId !== observedWorkspaceId;
  const projectSnapshot = changed ? undefined : cachedProject;
  const rosters = useAppRosters({
    source,
    nav,
    project,
    observedDiscovery,
    initialChatsHead: projectSnapshot?.chatsHead,
  });
  const knownProjectEntries =
    projectEntries ??
    (rosters.projects.value?.kind === "projects"
      ? rosters.projects.value.entries
      : undefined);
  const knownProjectPaths = useMemo(
    () => knownProjectEntries?.map((entry) => entry.path) ?? [],
    [knownProjectEntries],
  );
  const filesCwd = rosters.fileLocation?.cwd ?? rosters.workingFolder ?? "";
  const preview = useFilePreview({ baseCwd: filesCwd, csrf: entryCsrf });
  const { conversationCache, hasCachedChat, filesSyncSeq } = useAppCacheSync({
    project,
    projectCache: changed ? undefined : cachedViews,
    projectSnapshot,
    onProjectWorkspace,
    onProjectChats,
    access: source.access,
    signInRequired: source.signInRequired,
    projectObserved: source.projectObserved,
    observedWorkspaceId,
    conversationAvailable: source.conversationAvailable,
    chatsLoading: rosters.chats.loading,
    liveChatEntries: rosters.chats.entries,
    chatId: nav.chatId,
    leaf,
    isChatBusy: typeof rosters.activity?.replyClock === "number",
    activeWorkflowIds: rosters.activeWorkflowIds,
    filesCwd,
    filesTab,
    previewPath: preview.path,
    onCheckDiskChanged: preview.checkDiskChanged,
    onOpenFilePreview: preview.openFilePreview,
    onCloseDrawer: closeDrawer,
  });
  return {
    rosters,
    knownProjectEntries,
    knownProjectPaths,
    filesCwd,
    filesSyncSeq,
    preview,
    hasCachedChat,
    conversationCache:
      changed || source.signInRequired ? undefined : conversationCache,
    legacyWorkspaceId: project
      ? (observedWorkspaceId ?? projectSnapshot?.workspaceId ?? undefined)
      : undefined,
  };
}
