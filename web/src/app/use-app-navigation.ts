/** App-level navigation, discriminated route state, view lifetime, and modal state. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationLocation } from "../../../src/service/contracts/models.ts";
import {
  activityRoute,
  branchHash,
  chatFromLocation,
} from "../client/project-route";
import { ViewLifetime } from "../client/view-lifetime";
import type { WorkflowAgent } from "../components/workspace/AgentDock";
import type { BranchesView } from "../components/workspace/BranchesPanel";
import type { ConversationActivity } from "../components/workspace/ChatWorkspace";
import { historyUrl, readHistoryUrl } from "../history/history-url";
import { usePanelLayout } from "../layout/use-panel-layout";
import type { ReadCursor, Scope, SearchHit } from "../types";
import { useCommittedCallback } from "./use-committed-callback";

export interface ViewSelection {
  chatId: string | null;
  activitySelection: { selected: boolean; leaf: string | null };
  taskId: string | null;
  scope: Scope | null;
  selectedSnapshot?: string;
  detail?: ReadCursor;
}

export interface RosterNavigation {
  chatId: string | null;
  freshChatId: string | null;
  newConversationCwd?: string;
  filesConversationId: string;
  currentChatLocation?: ConversationLocation;
  reported?: ConversationActivity;
  agentLabel?: string;
  historyTitle: string;
}

export interface NavigationTransitions {
  selectChat(
    selected: string | undefined,
    context: {
      workingFolder?: string;
      initialCwd?: string;
      activityEmpty: boolean;
    },
  ): void;
  selectTask(id: string, title?: string): void;
  selectScope(scope: Scope, snapshot?: string, label?: string): void;
  backFromAgent(): void;
  setReference(path: string): void;
}

export interface NavigationDialogs {
  projectOpen: boolean;
  searchOpen: boolean;
  exportOpen: boolean;
  setProjectOpen(open: boolean): void;
  setSearchOpen(open: boolean): void;
  setExportOpen(open: boolean): void;
}

export type ActiveRoute =
  | {
      kind: "chat";
      chatId: string;
      /** Minted by an explicit "New conversation" click in this tab. */
      fresh: boolean;
      activityHash: string;
    }
  | {
      kind: "legacy-task";
      taskId: string;
      scope: Scope;
      snapshotSeq?: string;
      taskTitle: string;
      scopeTitle: string;
      tab: string;
      detail?: ReadCursor;
      hit?: SearchHit;
    };

function initialRoute(): ActiveRoute {
  const initial = readHistoryUrl();
  if (initial) {
    return {
      kind: "legacy-task",
      taskId: initial.taskId,
      scope: initial.scope ?? { kind: "task", id: initial.taskId },
      snapshotSeq: initial.snapshotSeq,
      taskTitle: "",
      scopeTitle: "",
      tab: "messages",
      detail: initial.cursor,
      hit: undefined,
    };
  }
  return {
    kind: "chat",
    chatId: chatFromLocation() ?? crypto.randomUUID(),
    fresh: false,
    activityHash: typeof window === "undefined" ? "" : window.location.hash,
  };
}

export function useAppNavigation() {
  const [route, setRoute] = useState<ActiveRoute>(initialRoute);
  const [focusRequest, setFocusRequest] = useState(0);

  const chatId = route.kind === "chat" ? route.chatId : null;
  const freshChatId =
    route.kind === "chat" && route.fresh ? route.chatId : null;
  const activityHash = route.kind === "chat" ? route.activityHash : "";
  const activitySelection = useMemo(
    () => activityRoute(activityHash, chatId ?? ""),
    [activityHash, chatId],
  );

  const taskId = route.kind === "legacy-task" ? route.taskId : null;
  const scope = route.kind === "legacy-task" ? route.scope : null;
  const selectedSnapshot =
    route.kind === "legacy-task" ? route.snapshotSeq : undefined;
  const taskTitle = route.kind === "legacy-task" ? route.taskTitle : "";
  const scopeTitle = route.kind === "legacy-task" ? route.scopeTitle : "";
  const tab = route.kind === "legacy-task" ? route.tab : "messages";
  const detail = route.kind === "legacy-task" ? route.detail : undefined;
  const hit = route.kind === "legacy-task" ? route.hit : undefined;

  const selectTab = (tab: string) => {
    setRoute((current) =>
      current.kind === "legacy-task"
        ? { ...current, tab, detail: undefined, hit: undefined }
        : current,
    );
  };
  const selectHit = (hit: SearchHit) => {
    if (route.kind !== "legacy-task") return;
    setRoute((current) =>
      current === route ? { ...route, hit, detail: hit.cursor } : current,
    );
    history.replaceState(
      null,
      "",
      historyUrl(route.taskId, hit.cursor, {
        scope: route.scope,
        snapshotSeq: route.snapshotSeq,
      }),
    );
  };

  // Only a child transcript covers the conversation. Sibling switches keep
  // the original return target instead of adding another navigation level.
  const [agent, showAgent] = useState<WorkflowAgent | null>(null);
  const entry = useRef<HTMLElement | null>(null);
  const setAgent = useCallback((next: WorkflowAgent | null) => {
    if (next)
      entry.current = globalThis.document?.activeElement as HTMLElement | null;
    showAgent(next);
  }, []);
  const backFromAgent = useCallback(() => {
    const origin = entry.current;
    showAgent(null);
    if (origin)
      requestAnimationFrame(() => {
        if (origin.isConnected) origin.focus({ preventScroll: true });
      });
  }, []);
  const [projectOpen, setProjectOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"files" | "branches" | "task">(() =>
    route.kind === "legacy-task" ? "task" : "files",
  );
  // The open conversation's session tree, for the Branches tab; another
  // conversation's is never shown for this one.
  const [branchView, setBranchView] = useState<BranchesView>();
  const [reference, setReference] = useState<string>();
  const [chatLocation, setChatLocation] = useState<ConversationLocation>();
  // What the open conversation reports for the statusbar; another
  // conversation's last report is never shown for this one.
  const [reported, setReported] = useState<ConversationActivity>();
  // Retained across views (including legacy task views) so the inspector and
  // folder picker keep the active directory context.
  const [newConversationCwd, setNewConversationCwd] = useState<
    string | undefined
  >(() => {
    const saved = typeof history === "undefined" ? null : history.state;
    const chat = chatFromLocation();
    return chat &&
      saved?.cadenceConversationId === chat &&
      typeof saved?.cadenceCwd === "string"
      ? saved.cadenceCwd
      : undefined;
  });
  const [filesConversationId] = useState(() => crypto.randomUUID());
  const clearReference = useCallback(() => setReference(undefined), []);
  const [searchOpen, setSearchOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const panels = usePanelLayout();
  const { closeDrawer } = panels;
  // One inspector tab at a time: Branches belongs to an open conversation,
  // History details to a task; Files is there for both.
  const branchesTab = rightTab === "branches" && !!chatId;
  const filesTab = !branchesTab && (rightTab !== "task" || !scope);

  const currentChatLocation =
    chatLocation?.id === chatId ? chatLocation : undefined;
  useEffect(() => {
    if (currentChatLocation && chatFromLocation() === currentChatLocation.id)
      history.replaceState(
        {
          ...history.state,
          cadenceCwd: currentChatLocation.cwd,
          cadenceConversationId: currentChatLocation.id,
        },
        "",
        location.href,
      );
  }, [currentChatLocation]);

  const [lifetime] = useState(() => new ViewLifetime());
  const navigation = useRef(0);
  const departView = useCallback(() => {
    navigation.current++;
    lifetime.depart();
  }, [lifetime]);

  const { mobile, inspector, setDrawer, toggle } = panels;
  const openBranches = useCommittedCallback(() => {
    setRightTab("branches");
    if (mobile) setDrawer("right");
    else if (!inspector) toggle("right");
  });

  const selectChat = (
    selected: string | undefined,
    context: {
      workingFolder?: string;
      initialCwd?: string;
      activityEmpty: boolean;
    },
  ) => {
    const { workingFolder, initialCwd, activityEmpty } = context;
    const nextCwd = workingFolder ?? initialCwd;
    // Clicking "New conversation" while already on an empty new conversation in
    // the same folder simply focuses the editor instead of remounting.
    if (
      !selected &&
      chatId &&
      !taskId &&
      !agent &&
      activityEmpty &&
      (!currentChatLocation || currentChatLocation.cwd === nextCwd)
    ) {
      setRightTab((current) => (current === "branches" ? "files" : current));
      closeDrawer();
      setFocusRequest((count) => count + 1);
      return;
    }
    const id = selected ?? crypto.randomUUID();
    const targetRoute = activityRoute(location.hash, id);
    // Reopening the visible, healthy history row is only a drawer action.
    // Keep the exact reader ticket (including project and access), draft,
    // scroll and in-flight reads. Activity and agent views still navigate.
    if (
      selected &&
      id === chatId &&
      !taskId &&
      !scope &&
      !agent &&
      !activitySelection.selected &&
      !targetRoute.selected &&
      chatFromLocation() === id &&
      reported?.id === id &&
      reported.selection?.leaf === targetRoute.leaf &&
      reported.selection.current()
    ) {
      closeDrawer();
      return;
    }
    const hash = branchHash(
      `#chat=${id}`,
      id === chatId ? targetRoute.leaf : null,
    );
    if (!selected) {
      setNewConversationCwd(nextCwd);
      setFocusRequest((count) => count + 1);
    }
    setAgent(null);
    if (id !== chatId) setReference(undefined);
    departView();
    setRoute({
      kind: "chat",
      chatId: id,
      fresh: !selected,
      activityHash: hash,
    });
    // History details belongs to a task; starting a fresh conversation also
    // returns from the empty Tree tab to Files (Tree remains clickable).
    setRightTab((current) =>
      current === "task" || (!selected && current === "branches")
        ? "files"
        : current,
    );
    closeDrawer();
    history.replaceState(
      { cadenceCwd: nextCwd, cadenceConversationId: id },
      "",
      `${location.pathname}${location.search}${hash}`,
    );
  };

  useEffect(() => {
    if (chatId && !window.location.hash)
      history.replaceState(
        null,
        "",
        `${location.pathname}${location.search}#chat=${chatId}`,
      );
  }, [chatId]);

  const selectTask = (id: string, title?: string) => {
    setAgent(null);
    setRightTab("task");
    departView();
    setRoute({
      kind: "legacy-task",
      taskId: id,
      scope: { kind: "task", id },
      snapshotSeq: undefined,
      taskTitle: title ?? "",
      scopeTitle: "",
      tab: "messages",
      detail: undefined,
      hit: undefined,
    });
    closeDrawer();
    history.replaceState(null, "", historyUrl(id));
  };

  useEffect(() => {
    const navigate = () => {
      const target = readHistoryUrl();
      if (!target) {
        const chat = chatFromLocation();
        if (chat) {
          const cwd = history.state?.cadenceCwd;
          if (typeof cwd === "string") setNewConversationCwd(cwd);
          setReference(undefined);
          setAgent(null);
          setRoute({
            kind: "chat",
            chatId: chat,
            fresh: false,
            activityHash: window.location.hash,
          });
          setRightTab((current) => (current === "task" ? "files" : current));
          departView();
          closeDrawer();
        }
        return;
      }
      setAgent(null);
      setRightTab("task");
      // Same-document links/back navigation observe the exact new task too.
      // Changing a hash never refreshes a grant or replays an action.
      departView();
      setRoute({
        kind: "legacy-task",
        taskId: target.taskId,
        scope: target.scope ?? { kind: "task", id: target.taskId },
        snapshotSeq: target.snapshotSeq,
        taskTitle: "",
        scopeTitle: "",
        tab: "messages",
        detail: target.cursor,
        hit: undefined,
      });
      closeDrawer();
    };
    window.addEventListener("hashchange", navigate);
    window.addEventListener("popstate", navigate);
    return () => {
      window.removeEventListener("hashchange", navigate);
      window.removeEventListener("popstate", navigate);
    };
  }, [closeDrawer, departView, setAgent]);

  const selectScope = (value: Scope, snapshot?: string, label?: string) => {
    setAgent(null);
    departView();
    setRoute((current) =>
      current.kind === "legacy-task"
        ? {
            ...current,
            scope: value,
            snapshotSeq: snapshot,
            scopeTitle: label ?? "",
            tab: "messages",
            detail: undefined,
            hit: undefined,
          }
        : current,
    );
    closeDrawer();
    if (taskId)
      history.replaceState(
        null,
        "",
        historyUrl(taskId, undefined, { scope: value, snapshotSeq: snapshot }),
      );
  };

  return {
    selection: {
      chatId,
      activitySelection,
      taskId,
      scope,
      selectedSnapshot,
      detail,
    },
    view: { lifetime, navigation },
    chat: {
      fresh: freshChatId !== null,
      focusRequest,
      reference,
      onReferenceUsed: clearReference,
      onLocation: setChatLocation,
      onActivity: setReported,
      onBranches: setBranchView,
      onOpenBranches: openBranches,
    },
    roster: {
      chatId,
      newConversationCwd,
      filesConversationId,
      currentChatLocation,
      reported,
      freshChatId,
      agentLabel: agent?.label,
      historyTitle: taskTitle || scopeTitle,
    },
    history: { taskTitle, scopeTitle, tab, hit, selectTab, selectHit },
    agent: { current: agent, switchAgent: showAgent, open: setAgent },
    inspector: { rightTab, setRightTab, branchesTab, filesTab, branchView },
    panels,
    dialogs: {
      projectOpen,
      setProjectOpen,
      searchOpen,
      setSearchOpen,
      exportOpen,
      setExportOpen,
    },
    transitions: {
      selectChat,
      selectTask,
      selectScope,
      backFromAgent,
      setReference,
    },
  };
}
