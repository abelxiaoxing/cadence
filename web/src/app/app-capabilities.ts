/** Pure shell/sidebar/chat capability derivations and stable overlay preload
 * callbacks extracted from `App.tsx`. */
import {
  LazyCommandPalette,
  LazyProjectPicker,
  LazyServiceDialog,
} from "./lazy-views";

export const preloadServiceDialog = () => {
  void LazyServiceDialog.preload();
};
export const preloadCommandPalette = () => {
  void LazyCommandPalette.preload();
};
export const preloadProjectPicker = () => {
  void LazyProjectPicker.preload();
};

export interface AppShellCapabilities {
  readonly readyForChatMount: boolean;
  readonly canSearchChat: boolean;
  readonly canExportChat: boolean;
  readonly activeRunsLoading: boolean;
  readonly chatActivityKnown: boolean;
  readonly chatActivityLoading: boolean;
  readonly workflowError: boolean;
  readonly workflowLoading: boolean;
  readonly chatActionsReady: boolean;
  readonly chatEnabled: boolean;
  readonly retainedConnection: boolean;
}

export function deriveAppShellCapabilities(input: {
  hasProject: boolean;
  projectObserved: boolean;
  hasCachedChat: boolean;
  chatId?: string | null;
  draftNamespace?: string | null;
  signInRequired: boolean;
  hasAgent: boolean;
  conversationAvailable: boolean;
  hasActivity: boolean;
  activityCenterEntry?: boolean;
  activityTurns?: number;
  hasActiveRunsProjection: boolean;
  projectError?: string;
  viewerError?: string;
  wrongWorkspace: boolean;
  independent: boolean;
  executionStopped: boolean;
  chatActivityKind?: string;
  chatActivityError?: string;
  chatActivityLoading: boolean;
  hasBackgroundWorkflows: boolean;
  workflowActivityError?: string;
  workflowActivityLoading: boolean;
  actionsReady: boolean;
  hasPrepareSend: boolean;
  handoffs: boolean;
  hasWorkspace: boolean;
  workspaceAttached?: boolean;
  executionReadiness: string;
  executionStatus?: string;
}): AppShellCapabilities {
  const readyForChatMount =
    !!input.chatId &&
    !!input.draftNamespace &&
    (!input.hasProject || input.projectObserved || input.hasCachedChat);
  const canSearchChat =
    !input.signInRequired &&
    readyForChatMount &&
    !!input.chatId &&
    !input.hasAgent &&
    input.conversationAvailable &&
    input.hasActivity &&
    !input.activityCenterEntry;
  const canExportChat = canSearchChat && (input.activityTurns ?? 0) > 0;

  const noBlockingError =
    !input.wrongWorkspace && !input.projectError && !input.viewerError;
  const awaitingAttachment =
    noBlockingError && !input.independent && !input.executionStopped;
  const transitioningAttachment =
    !input.hasWorkspace || input.workspaceAttached === false || input.handoffs;

  const activeRunsLoading =
    !input.hasActiveRunsProjection && awaitingAttachment;

  const chatActivityKnown =
    input.chatActivityKind === "conversation-active" &&
    !input.chatActivityError &&
    !input.wrongWorkspace;

  const chatActivityLoading =
    !chatActivityKnown &&
    !input.chatActivityError &&
    awaitingAttachment &&
    (input.chatActivityLoading || transitioningAttachment);

  const workflowError =
    !input.hasBackgroundWorkflows ||
    !!input.workflowActivityError ||
    input.wrongWorkspace;

  const workflowLoading =
    workflowError &&
    !input.workflowActivityError &&
    awaitingAttachment &&
    (input.workflowActivityLoading || transitioningAttachment);

  const chatActionsReady =
    !input.hasProject || input.projectObserved ? input.actionsReady : false;

  const chatEnabled =
    !input.hasProject || input.projectObserved
      ? input.hasPrepareSend
        ? input.conversationAvailable && !input.handoffs
        : input.actionsReady
      : false;

  const retainedConnection =
    input.hasWorkspace ||
    (input.executionReadiness === "stale" &&
      input.executionStatus !== undefined &&
      input.executionStatus !== "unavailable");

  return {
    readyForChatMount,
    canSearchChat,
    canExportChat,
    activeRunsLoading,
    chatActivityKnown,
    chatActivityLoading,
    workflowError,
    workflowLoading,
    chatActionsReady,
    chatEnabled,
    retainedConnection,
  };
}
