import { useEffect } from "react";
import type { WorkflowAgent } from "../components/workspace/AgentDock";
import type { Scope } from "../types";
import type { NavigationTransitions } from "./use-app-navigation";
import { useCommittedCallback } from "./use-committed-callback";
import type { FilePreviewApi } from "./use-file-preview";

type LeaveGuard = (options?: { closeIfClean?: boolean }) => boolean;

/** Every surface that leaves the file preview must honour the same pending
 * edit decision. A failed project open must also leave a clean preview intact. */
export function useGuardedNavigation({
  transitions,
  closeDrawer,
  openAgent,
  setProjectOpen,
  chatId,
  filesConversationId,
  fileCwd,
  workingFolder,
  initialCwd,
  activityEmpty,
  previewPath,
  requestClose,
  leaveGuardRef,
  onOpenProject,
  onChooseFolder,
}: {
  transitions: NavigationTransitions;
  closeDrawer(): void;
  openAgent(agent: WorkflowAgent | null): void;
  setProjectOpen(open: boolean): void;
  chatId: string | null;
  filesConversationId: string;
  fileCwd?: string;
  workingFolder?: string;
  initialCwd?: string;
  activityEmpty: boolean;
  previewPath: string | null;
  requestClose: FilePreviewApi["requestClose"];
  leaveGuardRef?: { current: LeaveGuard | null };
  onOpenProject?(path: string): Promise<void>;
  onChooseFolder?(cwd?: string): void;
}) {
  const beforeNavigate = useCommittedCallback<Parameters<LeaveGuard>, boolean>(
    (options) => {
      if (!previewPath) return true;
      if (requestClose({ restoreFocus: false, ...options })) return true;
      closeDrawer(); // Reveal the pending-edits confirmation on mobile.
      return false;
    },
  );
  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = beforeNavigate;
    return () => {
      if (leaveGuardRef.current === beforeNavigate)
        leaveGuardRef.current = null;
    };
  }, [leaveGuardRef, beforeNavigate]);

  const openFolderPicker = useCommittedCallback(() => {
    if (onChooseFolder) onChooseFolder(workingFolder);
    else setProjectOpen(true);
  });
  const openProject = useCommittedCallback(async (path: string) => {
    if (!onOpenProject) return;
    const switching = path !== workingFolder;
    if (switching && !beforeNavigate({ closeIfClean: false })) {
      setProjectOpen(false);
      return;
    }
    await onOpenProject(path);
    if (switching) beforeNavigate();
  });
  const selectChat = useCommittedCallback((selected?: string) => {
    if (!beforeNavigate()) return false;
    transitions.selectChat(selected, {
      workingFolder,
      initialCwd,
      activityEmpty,
    });
    return true;
  });
  const selectTask = useCommittedCallback((id: string, title?: string) => {
    if (beforeNavigate()) transitions.selectTask(id, title);
  });
  const selectScope = useCommittedCallback(
    (scope: Scope, snapshot?: string, label?: string) => {
      if (beforeNavigate()) transitions.selectScope(scope, snapshot, label);
    },
  );
  const openSidebarAgent = useCommittedCallback((next: WorkflowAgent) => {
    if (!beforeNavigate()) return;
    openAgent(next);
    closeDrawer();
  });
  const backFromAgent = useCommittedCallback(() => {
    if (beforeNavigate()) transitions.backFromAgent();
  });
  const referenceFile = useCommittedCallback((path: string) => {
    if (!beforeNavigate()) return;
    if (!chatId) {
      transitions.selectChat(filesConversationId, {
        workingFolder,
        initialCwd,
        activityEmpty,
      });
      // A legacy view can open a conversation in another subdirectory.
      if (
        fileCwd &&
        !path.startsWith("/") &&
        !/^[A-Za-z]:(?:[\\/]|$)/.test(path)
      ) {
        const separator = fileCwd.startsWith("/") ? "/" : "\\";
        path = `${fileCwd.replace(/[\\/]+$/, "")}${separator}${path}`;
      }
    } else openAgent(null);
    transitions.setReference(path);
    closeDrawer();
  });

  return {
    beforeNavigate,
    openFolderPicker,
    openProject: onOpenProject ? openProject : undefined,
    selectChat,
    selectTask,
    selectScope,
    openSidebarAgent,
    backFromAgent,
    referenceFile,
  };
}
