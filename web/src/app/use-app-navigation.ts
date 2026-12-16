/** App-level navigation, route synchronization, view lifetime, and modal state. */
import { useCallback, useEffect, useRef, useState } from "react";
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

export function useAppNavigation(onChooseFolder?: (cwd?: string) => void) {
  const [activityHash, setActivityHash] = useState(() =>
    typeof window === "undefined" ? "" : window.location.hash,
  );
  const [detached, setDetached] = useState(false);
  const [initial] = useState(readHistoryUrl);
  const [taskId, setTaskId] = useState<string | null>(initial?.taskId ?? null);
  const [chatId, setChatId] = useState<string | null>(() =>
    initial ? null : (chatFromLocation() ?? crypto.randomUUID()),
  );
  // Tracks a conversation ID minted by an explicit "New conversation" click in
  // this tab (never URL/history/refresh navigation), so entry renders directly
  // in the centered new-conversation layout while background reads verify it.
  const [freshChatId, setFreshChatId] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const activitySelection = activityRoute(activityHash, chatId ?? "");
  // A workflow subagent (or run) shown in the main area over the current view.
  const [agent, showAgent] = useState<WorkflowAgent | null>(null);
  const [parentRun, setParentRun] = useState<WorkflowAgent | null>(null);
  const entry = useRef<HTMLElement | null>(null),
    stepEntry = useRef<HTMLElement | null>(null);
  const setAgent = useCallback((next: WorkflowAgent | null) => {
    if (next)
      entry.current = globalThis.document?.activeElement as HTMLElement | null;
    setParentRun(null);
    showAgent(next);
  }, []);
  const openChild = (next: WorkflowAgent) => {
    if (next.stepId && agent && !agent.stepId && agent.runId === next.runId) {
      stepEntry.current = globalThis.document
        ?.activeElement as HTMLElement | null;
      setParentRun(agent);
    } else setParentRun(null);
    showAgent(next);
  };
  const backFromAgent = () => {
    const origin = parentRun ? stepEntry.current : entry.current;
    showAgent(parentRun);
    setParentRun(null);
    if (origin)
      requestAnimationFrame(() => {
        if (origin.isConnected) origin.focus({ preventScroll: true });
      });
  };
  const [projectOpen, setProjectOpen] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<"files" | "branches" | "task">(
    initial ? "task" : "files",
  );
  // The open conversation's session tree, for the Branches tab; another
  // conversation's is never shown for this one.
  const [branchView, setBranchView] = useState<BranchesView>();
  const [reference, setReference] = useState<string>();
  const [chatLocation, setChatLocation] = useState<ConversationLocation>();
  // What the open conversation reports for the statusbar; another
  // conversation's last report is never shown for this one.
  const [reported, setReported] = useState<ConversationActivity>();
  // Counts renames and archives of the open conversation requested from the
  // sidebar, so its head is read again rather than on its next idle poll.
  const [summaryChanges, setSummaryChanges] = useState(0);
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
  const [scope, setScope] = useState<Scope | null>(
    initial ? (initial.scope ?? { kind: "task", id: initial.taskId }) : null,
  );
  const [selectedSnapshot, setSelectedSnapshot] = useState<string | undefined>(
    initial?.snapshotSeq,
  );
  const [taskTitle, setTaskTitle] = useState("");
  const [scopeTitle, setScopeTitle] = useState("");
  const [tab, setTab] = useState("messages");
  const [searchOpen, setSearchOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [hit, setHit] = useState<SearchHit>();
  const [detail, setDetail] = useState<ReadCursor | undefined>(initial?.cursor);
  const [error, setError] = useState("");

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

  const mounted = useRef(true);
  const lifetime = useRef(new ViewLifetime());
  const navigation = useRef(0);
  const departView = useCallback(() => {
    navigation.current++;
    lifetime.current.depart();
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      departView();
    };
  }, [departView]);

  const openBranches = () => {
    setRightTab("branches");
    if (panels.mobile) panels.setDrawer("right");
    else if (!panels.inspector) panels.toggle("right");
  };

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
    const route = activityRoute(location.hash, id);
    // Reopening the visible, healthy history row is only a drawer action.
    // Keep the exact reader ticket (including project and access), draft,
    // scroll and in-flight reads. Activity and agent views still navigate.
    if (
      selected &&
      id === chatId &&
      !taskId &&
      !scope &&
      !agent &&
      !detached &&
      !activitySelection.selected &&
      !route.selected &&
      chatFromLocation() === id &&
      reported?.id === id &&
      reported.selection?.leaf === route.leaf &&
      reported.selection.current()
    ) {
      closeDrawer();
      return;
    }
    const hash = branchHash(`#chat=${id}`, id === chatId ? route.leaf : null);
    setActivityHash(hash);
    setFreshChatId(selected ? null : id);
    if (!selected) {
      setNewConversationCwd(nextCwd);
      setFocusRequest((count) => count + 1);
    }
    setAgent(null);
    if (id !== chatId) setReference(undefined);
    departView();
    setChatId(id);
    setTaskId(null);
    setScope(null);
    setTaskTitle("");
    setScopeTitle("");
    setHit(undefined);
    setDetail(undefined);
    setSelectedSnapshot(undefined);
    setTab("messages");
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
    setFreshChatId(null);
    setAgent(null);
    setChatId(null);
    setRightTab("task");
    setTaskTitle(title ?? "");
    setScopeTitle("");
    setSelectedSnapshot(undefined);
    departView();
    setTaskId(id);
    setScope({ kind: "task", id });
    setHit(undefined);
    setDetail(undefined);
    setTab("messages");
    closeDrawer();
    history.replaceState(null, "", historyUrl(id));
  };

  useEffect(() => {
    const navigate = () => {
      setFreshChatId(null);
      const target = readHistoryUrl();
      if (!target) {
        const chat = chatFromLocation();
        if (chat) {
          setActivityHash(window.location.hash);
          const cwd = history.state?.cadenceCwd;
          if (typeof cwd === "string") setNewConversationCwd(cwd);
          setReference(undefined);
          setAgent(null);
          setChatId(chat);
          setTaskId(null);
          setScope(null);
          setRightTab((current) => (current === "task" ? "files" : current));
          departView();
          closeDrawer();
        }
        return;
      }
      setAgent(null);
      setChatId(null);
      setRightTab("task");
      // Same-document links/back navigation observe the exact new task too.
      // Changing a hash never refreshes a grant or replays an action.
      departView();
      setSelectedSnapshot(target.snapshotSeq);
      setTaskTitle("");
      setScopeTitle("");
      setTaskId(target.taskId);
      setScope(target.scope ?? { kind: "task", id: target.taskId });
      setHit(undefined);
      setDetail(target.cursor);
      setTab("messages");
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
    setSelectedSnapshot(snapshot);
    setScopeTitle(label ?? "");
    departView();
    setScope(value);
    setHit(undefined);
    setDetail(undefined);
    setTab("messages");
    closeDrawer();
    if (taskId)
      history.replaceState(
        null,
        "",
        historyUrl(taskId, undefined, { scope: value, snapshotSeq: snapshot }),
      );
  };

  const openFolderPicker = (workingFolder?: string) => {
    if (onChooseFolder) onChooseFolder(workingFolder);
    else setProjectOpen("");
  };

  const disconnect = () => {
    setSearchOpen(false);
    setExportOpen(false);
    departView();
    setDetached(true);
  };

  return {
    activitySelection,
    detached,
    setDetached,
    taskId,
    chatId,
    freshChatId,
    focusRequest,
    agent,
    parentRun,
    openChild,
    backFromAgent,
    setAgent,
    projectOpen,
    setProjectOpen,
    rightTab,
    setRightTab,
    branchesTab,
    filesTab,
    branchView,
    setBranchView,
    reference,
    setReference,
    clearReference,
    setChatLocation,
    currentChatLocation,
    reported,
    setReported,
    summaryChanges,
    setSummaryChanges,
    newConversationCwd,
    filesConversationId,
    scope,
    selectedSnapshot,
    taskTitle,
    scopeTitle,
    tab,
    setTab,
    searchOpen,
    setSearchOpen,
    exportOpen,
    setExportOpen,
    hit,
    setHit,
    detail,
    setDetail,
    error,
    setError,
    panels,
    closeDrawer,
    mounted,
    lifetime,
    navigation,
    openBranches,
    selectChat,
    selectTask,
    selectScope,
    openFolderPicker,
    disconnect,
  };
}
