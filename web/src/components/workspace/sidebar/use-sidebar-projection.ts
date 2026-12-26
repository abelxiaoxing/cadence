/** Pure sidebar activity projection, stable pinned-session ordering, time
 * grouping, counts, and degraded-reason aggregation for `TaskSidebar`. */
import { useLayoutEffect, useRef } from "react";
import type { ChatSummary } from "../../../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import { unsettled } from "../../../client/conversation-reader";
import { useT } from "../../../i18n/locale";
import {
  activityKey,
  groupProjectActivity,
} from "../../../navigation/project-activity";
import { groupByTime, matchesFilter } from "../../../navigation/time-groups";
import type { ActiveRuns } from "../../../types";
import type { ActivityListProps } from "../ActivityList";

export function useSidebarProjection({
  favorites,
  signInRequired,
  awaitingHistory,
  executionStopped,
  historyReadError,
  listedChats,
  archivedEntries,
  archivedError,
  archivedHasMore,
  archivedOpen,
  activeChats,
  chatActivityKnown,
  chatActivityLoading,
  chatHistoryPartial,
  workflows,
  workflowLinks,
  workflowError,
  workflowLoading,
  activeRuns,
  activeRunsLoading,
  discovery,
  filter,
  legacy,
}: {
  favorites: ReadonlySet<string>;
  signInRequired: boolean;
  awaitingHistory: boolean;
  executionStopped: boolean;
  historyReadError?: string;
  listedChats?: ChatSummary[];
  archivedEntries?: ChatSummary[];
  archivedError?: string;
  archivedHasMore: boolean;
  archivedOpen: boolean;
  activeChats?: ChatSummary[];
  chatActivityKnown: boolean;
  chatActivityLoading: boolean;
  chatHistoryPartial: boolean;
  workflows?: WorkflowRun[];
  workflowLinks: readonly { runId: string; conversationId: string }[];
  workflowError: boolean;
  workflowLoading: boolean;
  activeRuns?: ActiveRuns;
  activeRunsLoading: boolean;
  discovery?: ActivityListProps;
  filter: string;
  legacy: {
    tasksCountKnown: boolean;
    tasksPartial: boolean;
    historyCount: number;
    activeTaskCount: number;
    activeRunCount: number;
  };
}) {
  const { t } = useT();
  // Page order and last-write time change during work. Pin by session identity,
  // not by phase/mtime or by which of several associated runs was seen last.
  const chats = signInRequired || awaitingHistory ? [] : (listedChats ?? []);
  const summaries = new Map(
    [...chats, ...(archivedEntries ?? []), ...(activeChats ?? [])].map(
      (chat) => [chat.id, chat],
    ),
  );
  // The owner keeps a reply on its roster through cleanup, even after its
  // result is recorded. Consult page hints only before the first roster read.
  const liveChats =
    executionStopped || signInRequired || awaitingHistory
      ? []
      : (activeChats ??
        [...summaries.values()].filter(
          (chat) => chat.live || unsettled(chat.status),
        ));
  const replying = new Set(liveChats.map((chat) => chat.id));
  const links = new Map(
    workflowLinks.map((link) => [link.runId, link.conversationId]),
  );
  const linked = new Map<string, WorkflowRun[]>();
  const unlinked: WorkflowRun[] = [];
  const roster =
    executionStopped || signInRequired || awaitingHistory
      ? []
      : (workflows ?? []);
  for (const run of [...roster].sort((a, b) => a.id.localeCompare(b.id))) {
    const parent = links.get(run.id);
    if (parent) {
      const group = linked.get(parent) ?? [];
      group.push(run);
      linked.set(parent, group);
    } else unlinked.push(run);
  }
  const project = discovery?.project;
  const represented = new Set<string>();
  if (project) {
    for (const run of roster)
      represented.add(
        activityKey(project, {
          source: "workflow",
          id: run.id,
          epoch: run.epoch,
        }),
      );
    for (const chat of liveChats)
      if (chat.live)
        represented.add(
          activityKey(project, {
            source: "turn",
            id: chat.live.commandId,
            epoch: chat.live.epoch,
          }),
        );
  }
  const { sessions: discovered, unlinked: unlinkedReports } =
    groupProjectActivity(
      discovery?.value?.projects.find((p) => p.path === project),
      represented,
    );
  const unlinkedCount = unlinked.length + unlinkedReports.length;
  const unlinkedCurrent =
    (unlinked.length > 0 && !workflowError) ||
    (!discovery?.error &&
      unlinkedReports.some((a) => a.freshness === "current"));
  const pinned = new Set([...replying, ...linked.keys(), ...discovered.keys()]);
  // Stable first-observed tie-breaker for concurrent work that carries no
  // immutable start timestamp (e.g. terminal-only reports or older owners).
  const pinnedOrder = useRef<{ seq: number; seen: Map<string, number> }>({
    seq: 0,
    seen: new Map(),
  });
  const pinnedSignature = [...pinned].sort().join(",");
  useLayoutEffect(() => {
    const current = new Set(pinnedSignature ? pinnedSignature.split(",") : []);
    const { seen } = pinnedOrder.current;
    for (const id of [...seen.keys()]) {
      if (!current.has(id)) seen.delete(id);
    }
    for (const id of current) {
      if (!seen.has(id)) seen.set(id, ++pinnedOrder.current.seq);
    }
  }, [pinnedSignature]);

  const activeStartedAt = (id: string) => {
    let latest = summaries.get(id)?.live?.startedAt ?? 0;
    for (const run of linked.get(id) ?? []) {
      const at = run.diagnostics?.acceptedAt ?? 0;
      if (at > latest) latest = at;
    }
    return latest;
  };
  const orderedPinned = [...pinned].sort((a, b) => {
    const diff = activeStartedAt(b) - activeStartedAt(a);
    if (diff !== 0) return diff;
    const seenDiff =
      (pinnedOrder.current.seen.get(b) ?? 0) -
      (pinnedOrder.current.seen.get(a) ?? 0);
    if (seenDiff !== 0) return seenDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const isPinnedLive = (id: string) => {
    const flows = linked.get(id);
    const reports = discovered.get(id);
    return (
      (replying.has(id) && chatActivityKnown) ||
      (!!flows && !workflowError) ||
      (!discovery?.error && !!reports?.some((a) => a.freshness === "current"))
    );
  };
  const pastChats = chats.filter((chat) => !pinned.has(chat.id));
  const activityKnown =
    executionStopped ||
    (chatActivityKnown && !workflowError && activeRuns?.status === "complete");

  const shownPinned = orderedPinned.filter((id) => {
    const title =
      summaries.get(id)?.title ??
      discovered
        .get(id)
        ?.find((a) => a.title?.trim())
        ?.title?.trim() ??
      t("Conversation {id}", { id });
    return matchesFilter(title, filter);
  });
  const favoriteChats: ChatSummary[] = [];
  const shownChats: ChatSummary[] = [];
  for (const chat of pastChats) {
    if (!matchesFilter(chat.title, filter)) continue;
    if (favorites.has(chat.id)) favoriteChats.push(chat);
    else shownChats.push(chat);
  }
  const timeGroups = groupByTime(shownChats, (chat) => chat.updatedAt);
  const todayChats = timeGroups.find((g) => g.key === "today")?.items ?? [];
  const yesterdayChats =
    timeGroups.find((g) => g.key === "yesterday")?.items ?? [];
  const earlierChats = timeGroups.find((g) => g.key === "earlier")?.items ?? [];

  const countKnown =
    activityKnown &&
    (!discovery ||
      (!discovery.error && discovery.value?.completeness === "complete")) &&
    (archivedOpen
      ? !!archivedEntries && !archivedError
      : !!listedChats && legacy.tasksCountKnown);
  const total = archivedOpen
    ? (archivedEntries ?? []).length
    : pastChats.length + legacy.historyCount + legacy.activeTaskCount;
  const partial = archivedOpen
    ? archivedHasMore || legacy.tasksPartial || chatHistoryPartial
    : legacy.tasksPartial || chatHistoryPartial;
  const count = countKnown
    ? `${(archivedOpen ? 0 : pinned.size) + total}${partial ? "+" : ""}`
    : "";
  const collapsedActive = pinned.size + unlinkedCount + legacy.activeRunCount;
  const collapsedLive =
    orderedPinned.some(isPinnedLive) ||
    unlinkedCurrent ||
    legacy.activeRunCount > 0;
  const hasFilterable =
    !signInRequired &&
    !awaitingHistory &&
    (pinned.size > 0 || pastChats.length > 0 || legacy.historyCount > 0);
  const degradedReasons = signInRequired
    ? []
    : awaitingHistory
      ? !executionStopped && historyReadError
        ? [t("Activity list may be incomplete.")]
        : []
      : [
          !executionStopped &&
            !activeRunsLoading &&
            activeRuns?.status !== "complete" &&
            t("Active runs unavailable."),
          !executionStopped &&
            !workflowLoading &&
            workflowError &&
            t("Workflow status unavailable."),
          !executionStopped &&
            !chatActivityLoading &&
            !chatActivityKnown &&
            t("Conversation activity unavailable."),
        ].filter((item): item is string => typeof item === "string");

  return {
    project,
    summaries,
    replying,
    links,
    linked,
    unlinked,
    represented,
    discovered,
    unlinkedReports,
    unlinkedCount,
    unlinkedCurrent,
    pinned,
    isPinnedLive,
    pastChats,
    shownPinned,
    shownChats,
    favoriteChats,
    todayChats,
    yesterdayChats,
    earlierChats,
    countKnown,
    count,
    collapsedActive,
    collapsedLive,
    hasFilterable,
    degradedReasons,
  };
}
