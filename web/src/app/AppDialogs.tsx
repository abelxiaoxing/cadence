/** Independent recovery for sibling overlays. The same Close action dismisses
 * both the live dialog and its fallback, releasing any inert shell. */
import { useMemo } from "react";
import type { ChatSummary } from "../../../src/service/contracts/workbench.ts";
import type { PreviewModels } from "../client/model-preview";
import { ModelSettingsDialog } from "../components/workspace/WorkflowRoleModels";
import { historyUrl } from "../history/history-url";
import { SectionBoundary } from "../layout/SectionBoundary";
import {
  LazyCommandPalette as CommandPalette,
  LazyExportDialog as ExportDialog,
  LazyGlobalSearchModal as GlobalSearchModal,
  LazyProjectPicker as ProjectPicker,
} from "./lazy-views";
import type { useAppConnection } from "./use-app-connection";
import type { useAppNavigation } from "./use-app-navigation";
import type { useAppPalette } from "./use-app-palette";
import type { FilePreviewApi } from "./use-file-preview";
import type { useModelSettings } from "./use-model-settings";

export function AppDialogs({
  nav,
  conn,
  paletteState,
  modelSettings,
  canOpenModelSettings,
  entryCsrf,
  previewModels,
  projects = [],
  homeFolder,
  workingFolder,
  conversations = [],
  activeChats,
  filesCwd,
  onOpenProject,
  onOpenFile,
  onBeforeNavigate,
  selectChat,
}: {
  nav: ReturnType<typeof useAppNavigation>;
  conn: ReturnType<typeof useAppConnection>;
  paletteState: ReturnType<typeof useAppPalette>;
  modelSettings: ReturnType<typeof useModelSettings>;
  canOpenModelSettings: boolean;
  entryCsrf?: string;
  previewModels?: PreviewModels;
  projects?: { path: string; current: boolean }[];
  homeFolder?: string;
  workingFolder?: string;
  conversations?: ChatSummary[];
  activeChats?: ChatSummary[];
  filesCwd: string;
  onOpenProject?(path: string): Promise<void>;
  onOpenFile: FilePreviewApi["openFilePreview"];
  onBeforeNavigate(): boolean;
  selectChat(id: string): boolean;
}) {
  const historyKey = `${conn.historyKey}:${nav.scope?.id}`;
  const closeProject = () => nav.setProjectOpen(null);
  const closeSearch = () => nav.setSearchOpen(false);
  const closeExport = () => nav.setExportOpen(false);
  const activeConversationIds = useMemo(
    () =>
      activeChats
        ?.filter(
          (chat) => chat.status === "running" || chat.status === "starting",
        )
        .map((chat) => chat.id) ?? [],
    [activeChats],
  );

  return (
    <>
      {nav.projectOpen !== null && conn.workspace.workspace && (
        <SectionBoundary
          area="dialog"
          resetKey={nav.projectOpen}
          onEscape={closeProject}
        >
          <ProjectPicker
            onOpen={onOpenProject}
            projects={projects}
            client={conn.api.client}
            current={workingFolder ?? conn.workspace.workspace.rootLabel}
            initial={nav.projectOpen || undefined}
            home={homeFolder}
            epoch={conn.workspace.workspace.epoch}
            onClose={closeProject}
          />
        </SectionBoundary>
      )}
      {nav.searchOpen && conn.searchSeed && (
        <SectionBoundary
          area="dialog"
          resetKey={historyKey}
          onEscape={closeSearch}
        >
          <GlobalSearchModal
            key={historyKey}
            client={conn.historyClient}
            seed={conn.searchSeed}
            onClose={closeSearch}
            onHit={(value) => {
              if (!onBeforeNavigate()) return;
              nav.setHit(value);
              nav.setDetail(value.cursor);
              if (nav.taskId)
                history.replaceState(
                  null,
                  "",
                  historyUrl(
                    nav.taskId,
                    value.cursor,
                    nav.scope
                      ? { scope: nav.scope, snapshotSeq: nav.selectedSnapshot }
                      : undefined,
                  ),
                );
            }}
          />
        </SectionBoundary>
      )}
      {modelSettings.open && canOpenModelSettings && (
        <SectionBoundary
          area="dialog"
          resetKey={conn.historyKey}
          onEscape={modelSettings.closeSettings}
        >
          <ModelSettingsDialog
            client={conn.api.client}
            actionsReady={conn.actionsReady}
            csrf={entryCsrf}
            previewModels={previewModels}
            onClose={modelSettings.closeSettings}
            onSettingsChanged={modelSettings.refreshSettings}
          />
        </SectionBoundary>
      )}
      {paletteState.palette.open && !conn.signInRequired && (
        <SectionBoundary
          area="dialog"
          resetKey={paletteState.palette.tab}
          onEscape={paletteState.closePalette}
        >
          <CommandPalette
            tab={paletteState.palette.tab}
            initialQuery={paletteState.paletteSeedQuery}
            onTabChange={paletteState.setPaletteTab}
            client={conn.api.client}
            conversations={conversations}
            currentConversationId={nav.chatId}
            activeConversationIds={activeConversationIds}
            projects={projects}
            filesCwd={filesCwd || undefined}
            actions={paletteState.paletteActions}
            onSelectConversation={(id) => {
              selectChat(id);
              nav.closeDrawer();
            }}
            onSelectProject={
              onOpenProject
                ? (path) => {
                    nav.closeDrawer();
                    void onOpenProject(path);
                  }
                : undefined
            }
            onOpenFile={
              filesCwd
                ? (path) => {
                    onOpenFile(path, "chat");
                    nav.closeDrawer();
                  }
                : undefined
            }
            onSelectMessageHit={paletteState.onSelectMessageHit}
            onClose={paletteState.closePalette}
          />
        </SectionBoundary>
      )}
      {nav.exportOpen && conn.searchSeed && (
        <SectionBoundary
          area="dialog"
          resetKey={historyKey}
          onEscape={closeExport}
        >
          <ExportDialog
            key={historyKey}
            request={{
              storeId: conn.searchSeed.storeId,
              scope: conn.searchSeed.scope,
              snapshotSeq: conn.searchSeed.snapshotSeq,
              format: "ndjson",
            }}
            onClose={closeExport}
          />
        </SectionBoundary>
      )}
    </>
  );
}
