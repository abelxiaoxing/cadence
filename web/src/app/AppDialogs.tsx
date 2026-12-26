/** Independent recovery for sibling overlays. The same Close action dismisses
 * both the live dialog and its fallback, releasing any inert shell. */
import type { PreviewModels } from "../client/model-preview";
import { ModelSettingsDialog } from "../components/workspace/WorkflowRoleModels";
import { SectionBoundary } from "../layout/SectionBoundary";
import type {
  ReadCursor,
  SearchHit,
  ServiceClient,
  WorkspaceBootstrap,
} from "../types";
import {
  LazyExportDialog as ExportDialog,
  LazyGlobalSearchModal as GlobalSearchModal,
  LazyProjectPicker as ProjectPicker,
} from "./lazy-views";
import type { NavigationDialogs } from "./use-app-navigation";
import type { useModelSettings } from "./use-model-settings";

export function AppDialogs({
  dialogs,
  client,
  workspace,
  actionsReady,
  historyClient,
  historyKey,
  scopeId,
  searchSeed,
  onHit,
  modelSettings,
  canOpenModelSettings,
  entryCsrf,
  previewModels,
  projects = [],
  homeFolder,
  workingFolder,
  onOpenProject,
  onBeforeNavigate,
}: {
  dialogs: NavigationDialogs;
  client: ServiceClient;
  workspace?: WorkspaceBootstrap;
  actionsReady: boolean;
  historyClient: ServiceClient;
  historyKey: string;
  scopeId?: string;
  searchSeed: ReadCursor | null;
  onHit(hit: SearchHit): void;
  modelSettings: ReturnType<typeof useModelSettings>;
  canOpenModelSettings: boolean;
  entryCsrf?: string;
  previewModels?: PreviewModels;
  projects?: { path: string; current: boolean }[];
  homeFolder?: string;
  workingFolder?: string;
  onOpenProject?(path: string): Promise<void>;
  onBeforeNavigate(): boolean;
}) {
  const scopeKey = `${historyKey}:${scopeId}`;
  const closeProject = () => dialogs.setProjectOpen(false);
  const closeSearch = () => dialogs.setSearchOpen(false);
  const closeExport = () => dialogs.setExportOpen(false);

  return (
    <>
      {dialogs.projectOpen && workspace && (
        <SectionBoundary
          area="dialog"
          resetKey={workspace.epoch}
          onEscape={closeProject}
        >
          <ProjectPicker
            onOpen={onOpenProject}
            projects={projects}
            client={client}
            current={workingFolder ?? workspace.rootLabel}
            home={homeFolder}
            epoch={workspace.epoch}
            onClose={closeProject}
          />
        </SectionBoundary>
      )}
      {dialogs.searchOpen && searchSeed && (
        <SectionBoundary
          area="dialog"
          resetKey={scopeKey}
          onEscape={closeSearch}
        >
          <GlobalSearchModal
            key={scopeKey}
            client={historyClient}
            seed={searchSeed}
            onClose={closeSearch}
            onHit={(value) => {
              if (!onBeforeNavigate()) return;
              onHit(value);
            }}
          />
        </SectionBoundary>
      )}
      {modelSettings.open && canOpenModelSettings && (
        <SectionBoundary
          area="dialog"
          resetKey={historyKey}
          onEscape={modelSettings.closeSettings}
        >
          <ModelSettingsDialog
            client={client}
            actionsReady={actionsReady}
            csrf={entryCsrf}
            previewModels={previewModels}
            onClose={modelSettings.closeSettings}
            onSettingsChanged={modelSettings.refreshSettings}
          />
        </SectionBoundary>
      )}
      {dialogs.exportOpen && searchSeed && (
        <SectionBoundary
          area="dialog"
          resetKey={scopeKey}
          onEscape={closeExport}
        >
          <ExportDialog
            key={scopeKey}
            request={{
              storeId: searchSeed.storeId,
              scope: searchSeed.scope,
              snapshotSeq: searchSeed.snapshotSeq,
              format: "ndjson",
            }}
            onClose={closeExport}
          />
        </SectionBoundary>
      )}
    </>
  );
}
