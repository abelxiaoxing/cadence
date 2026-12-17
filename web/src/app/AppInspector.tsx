/** Right inspector tabs and active panel switcher (Files, Tree, History details). */
import { memo } from "react";
import { FiFolder, FiLayers } from "react-icons/fi";
import type { ConversationLocation } from "../../../src/service/contracts/models.ts";
import type { BrowserClient } from "../client/browser";
import {
  BranchesPanel,
  type BranchesView,
  ConversationTreeIcon,
} from "../components/workspace/BranchesPanel";
import {
  FilesPanel,
  type FilesPanelPreview,
} from "../components/workspace/FilesPanel";
import { InspectorPanel } from "../components/workspace/InspectorPanel";
import { useT } from "../i18n/locale";
import type { ListRequest, Scope } from "../types";

export function AppInspectorTabs({
  chatId,
  scope,
  rightTab,
  filesTab,
  branchesTab,
  seed,
  onSelectTab,
}: {
  chatId: string | null;
  scope: Scope | null;
  rightTab: "files" | "branches" | "task";
  filesTab: boolean;
  branchesTab: boolean;
  seed: ListRequest | null;
  onSelectTab(tab: "files" | "branches" | "task"): void;
}) {
  const { t } = useT();
  return (
    <>
      <button
        type="button"
        className="rp-tab"
        aria-pressed={filesTab}
        onClick={() => onSelectTab("files")}
      >
        <FiFolder aria-hidden="true" />
        {t("Files")}
      </button>
      {chatId && (
        <button
          type="button"
          className="rp-tab"
          aria-pressed={branchesTab}
          onClick={() => onSelectTab("branches")}
        >
          <ConversationTreeIcon />
          {t("Tree")}
        </button>
      )}
      {scope && (
        <button
          type="button"
          className="rp-tab"
          aria-pressed={rightTab === "task"}
          disabled={!seed}
          onClick={() => onSelectTab("task")}
        >
          <FiLayers aria-hidden="true" />
          {t("History details")}
        </button>
      )}
    </>
  );
}

export function AppInspector({
  branchesTab,
  filesTab,
  chatId,
  branchView,
  closeDrawer,
  fileLocation,
  workingFolder,
  homeFolder,
  entryCsrf,
  observed,
  preview,
  onReferenceFile,
  seed,
  historyKey,
  taskId,
  historyClient,
  historyPlaceholder,
}: {
  branchesTab: boolean;
  filesTab: boolean;
  chatId: string | null;
  branchView?: BranchesView;
  closeDrawer(): void;
  fileLocation?: ConversationLocation;
  workingFolder?: string;
  homeFolder?: string;
  entryCsrf?: string;
  observed: string;
  /** The centre preview. It lives above these tabs, so another tab does not
   * close an open file. */
  preview?: FilesPanelPreview;
  onReferenceFile(path: string): void;
  seed: ListRequest | null;
  historyKey: string;
  taskId: string | null;
  historyClient: BrowserClient["client"];
  historyPlaceholder: string;
}) {
  if (branchesTab)
    return (
      <BranchesPanel
        key={chatId ?? "tree"}
        view={branchView?.id === chatId ? branchView : undefined}
        onChosen={closeDrawer}
      />
    );
  if (filesTab)
    return (
      <FilesPanel
        key={fileLocation?.cwd ?? workingFolder ?? "owner"}
        cwd={fileLocation?.cwd ?? workingFolder}
        location={fileLocation}
        home={homeFolder}
        csrf={entryCsrf}
        observed={observed}
        preview={preview}
        onReference={onReferenceFile}
      />
    );
  if (seed)
    return (
      <InspectorPanel
        key={`${historyKey}:${taskId}`}
        client={historyClient}
        seed={{
          ...seed,
          scope: { kind: "task", id: taskId ?? seed.scope.id },
        }}
      />
    );
  return (
    <p className="panel-empty" role="status">
      {historyPlaceholder}
    </p>
  );
}

export const MemoAppInspector = memo(AppInspector);
