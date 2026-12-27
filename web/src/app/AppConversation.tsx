import { useCallback } from "react";
import type { FolderDraft } from "../client/folder-draft";
import { ChatWorkspace } from "../components/workspace/ChatWorkspace";
import type { ChatWorkspaceProps } from "../components/workspace/chat/types";
import { useT } from "../i18n/locale";
import { SectionBoundary } from "../layout/SectionBoundary";
import type { AppShellCapabilities } from "./app-capabilities";
import type { ViewSelection } from "./use-app-navigation";

/** Cached rows can mount the transcript, but never supply action authority.
 * A branch changes the mounted workspace; an agent only covers it. */
export function AppConversation({
  projectId,
  selection: { chatId, activitySelection },
  chatKey,
  draftNamespace,
  capabilities,
  fresh,
  initialDraft,
  onDraftApplied,
  settings,
  ...workspace
}: Pick<
  ChatWorkspaceProps,
  | "client"
  | "access"
  | "viewer"
  | "readSelected"
  | "modelAvailability"
  | "runReader"
  | "prepareForSend"
  | "available"
  | "canInterrupt"
  | "workbenchStream"
  | "focusRequest"
  | "exportRequest"
  | "reference"
  | "onReferenceUsed"
  | "onLocation"
  | "onActivity"
  | "onBranches"
  | "onOpenBranches"
  | "observe"
  | "onChanged"
  | "onDiagnostics"
  | "fallbackModel"
  | "initialCwd"
  | "workingFolder"
  | "canCancelWorkflow"
  | "canRecoverWorkflow"
  | "activeWorkflowIds"
  | "mobile"
  | "knownProjectPaths"
  | "onOpenFolder"
  | "hidden"
  | "onOpenAgent"
  | "directoryNamespaces"
  | "legacyWorkspaceId"
  | "previewModels"
  | "conversationCache"
> & {
  projectId?: string;
  selection: Pick<ViewSelection, "chatId" | "activitySelection">;
  chatKey: string;
  draftNamespace: string | null;
  capabilities: AppShellCapabilities;
  fresh: boolean;
  initialDraft?: FolderDraft & { conversationId: string };
  onDraftApplied?(id: string): void;
  settings?: { favoriteModels: readonly string[]; openSettings(): void };
}) {
  const { t } = useT();
  // A retiring child may only acknowledge its own draft.
  const applied = useCallback(() => {
    if (chatId) onDraftApplied?.(chatId);
  }, [chatId, onDraftApplied]);
  if (!chatId) return null;
  if (!capabilities.readyForChatMount || !draftNamespace)
    return (
      <div className="chat-reading-shell" role="status">
        <div className="chat-reading-skeleton" aria-hidden="true">
          <span className="chat-reading-bar user" />
          <span className="chat-reading-bar reply long" />
          <span className="chat-reading-bar reply short" />
        </div>
        <span className="visually-hidden">
          {t("Reading this conversation…")}
        </span>
      </div>
    );
  return (
    <SectionBoundary area="chat" resetKey={chatKey} hidden={workspace.hidden}>
      <ChatWorkspace
        {...workspace}
        key={`${projectId ?? draftNamespace}:${chatId}:${activitySelection.leaf ?? ""}`}
        id={chatId}
        workspaceId={draftNamespace}
        freshNew={
          fresh && !activitySelection.selected && !activitySelection.leaf
        }
        activitySelected={activitySelection.selected}
        initialLeaf={activitySelection.leaf}
        enabled={capabilities.chatEnabled}
        actionsReady={capabilities.chatActionsReady}
        initialDraft={
          initialDraft?.conversationId === chatId ? initialDraft : undefined
        }
        onDraftApplied={applied}
        onModelChanged={modelChangedInPlace}
        favoriteModels={settings?.favoriteModels}
        onOpenModelSettings={settings?.openSettings}
      />
    </SectionBoundary>
  );
}

function modelChangedInPlace() {
  // chooseModel installs the confirmed context version in place; it must not
  // tear down or refresh the project/workspace observation.
}
