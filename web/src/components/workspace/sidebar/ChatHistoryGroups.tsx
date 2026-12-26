/* Adapted from pi-web-ui LeftPanel.tsx time-grouped conversation rows.
 * MIT (c) 2026 xing-shuyin. */
import type { ReactNode } from "react";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import type { ChatSummary } from "../../../../../src/service/contracts/workbench.ts";
import type { MessageKey, Translator } from "../../../i18n/locale";
import type { TimeGroupKey } from "../../../navigation/time-groups";

const TIME_GROUPS: Readonly<Record<TimeGroupKey, MessageKey>> = {
  today: "Today",
  yesterday: "Yesterday",
  earlier: "Earlier",
};

/** Pure render helper returning time-grouped rows inline in TaskSidebar's JSX
 * tree (keeping shallow tree structure identical without an extra fiber). */
export function renderChatHistoryGroups({
  t,
  favoriteChats,
  hasMore,
  shownPinned,
  todayChats,
  yesterdayChats,
  earlierChats,
  earlierExpanded,
  loadingMore,
  summaries,
  renderRow,
  onToggleEarlier,
}: {
  t: Translator["t"];
  favoriteChats: readonly ChatSummary[];
  hasMore?: boolean;
  shownPinned: readonly string[];
  todayChats: readonly ChatSummary[];
  yesterdayChats: readonly ChatSummary[];
  earlierChats: readonly ChatSummary[];
  earlierExpanded: boolean;
  loadingMore?: boolean;
  summaries: ReadonlyMap<string, ChatSummary>;
  renderRow(id: string, chat?: ChatSummary): ReactNode;
  onToggleEarlier(): void;
}): ReactNode {
  return (
    <>
      {favoriteChats.length > 0 && (
        <div className="lp-time-group" key="favorites">
          <h3 className="lp-time-label">{t("Favorites")}</h3>
          {favoriteChats.map((chat) => renderRow(chat.id, chat))}
        </div>
      )}
      {(shownPinned.length > 0 || todayChats.length > 0) && (
        <div className="lp-time-group" key="today">
          <h3 className="lp-time-label">{t(TIME_GROUPS.today)}</h3>
          {shownPinned.map((id) => renderRow(id, summaries.get(id)))}
          {todayChats.map((chat) => renderRow(chat.id, chat))}
        </div>
      )}
      {yesterdayChats.length > 0 && (
        <div className="lp-time-group" key="yesterday">
          <h3 className="lp-time-label">{t(TIME_GROUPS.yesterday)}</h3>
          {yesterdayChats.map((chat) => renderRow(chat.id, chat))}
        </div>
      )}
      {(earlierChats.length > 0 ||
        hasMore ||
        (earlierExpanded && loadingMore)) && (
        <div className="lp-time-group" key="earlier">
          <button
            type="button"
            className="lp-time-label lp-time-toggle"
            aria-expanded={earlierExpanded}
            onClick={onToggleEarlier}
          >
            {earlierExpanded ? (
              <FiChevronDown aria-hidden="true" />
            ) : (
              <FiChevronRight aria-hidden="true" />
            )}
            <span>{t(TIME_GROUPS.earlier)}</span>
            {earlierChats.length > 0 && (
              <span className="lp-time-count">{earlierChats.length}</span>
            )}
          </button>
          {earlierExpanded &&
            earlierChats.map((chat) => renderRow(chat.id, chat))}
          {earlierExpanded && loadingMore && (
            <p className="quiet-loading" role="status">
              <span className="working-spin" aria-hidden="true" />
              <span className="visually-hidden">
                {t("Loading older conversations…")}
              </span>
            </p>
          )}
        </div>
      )}
    </>
  );
}
