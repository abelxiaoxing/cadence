/** Conversation header with title, status badges, and branch actions. */
import type { ChatSummary } from "../../../../../src/service/contracts/workbench.ts";
import type { Translator } from "../../../i18n/locale";
import { ConversationTreeIcon } from "../BranchesPanel";

export interface ChatHeaderProps {
  t: Translator["t"];
  tx: Translator["tx"];
  title?: string;
  displayTitle?: string;
  activitySelected: boolean;
  headStale: boolean;
  status?: ChatSummary["status"];
  archived?: boolean;
  branches: number;
  pinned: boolean;
  onOpenBranches?(): void;
  onShowLatest(): void;
}

export function ChatHeader({
  t,
  tx,
  title,
  displayTitle,
  activitySelected,
  headStale,
  status,
  archived,
  branches,
  pinned,
  onOpenBranches,
  onShowLatest,
}: ChatHeaderProps) {
  const hasBranchControls =
    status === "starting" ||
    !!archived ||
    (!!onOpenBranches && (branches > 1 || pinned)) ||
    pinned;

  return (
    <div
      className="conversation-header"
      title={headStale ? t("Status out of date") : undefined}
    >
      <div
        className="conversation-heading"
        title={headStale ? undefined : title}
      >
        <h2>
          {displayTitle ??
            title ??
            (activitySelected ? t("Discovered session") : t("Conversation"))}
        </h2>
      </div>
      {hasBranchControls && (
        <div className="conversation-branch">
          {status === "starting" && (
            // Only the ring is seen; the status word is for readers of the page.
            <span className="ep-state starting" role="status">
              <span className="working-spin" aria-hidden="true" />
              <span className="visually-hidden">{tx(status)}</span>
            </span>
          )}
          {/* Read by link while the history leaves it out; shown on phones too. */}
          {archived && (
            <span className="conversation-badge">{t("Archived")}</span>
          )}
          {/* The session forks: its tree is the inspector's Tree tab. */}
          {onOpenBranches && (branches > 1 || pinned) && (
            <button
              type="button"
              className="ghost"
              aria-label={t("Conversation paths ({count})", {
                count: branches,
              })}
              title={t("Conversation paths ({count})", {
                count: branches,
              })}
              onClick={onOpenBranches}
            >
              <ConversationTreeIcon />
              {branches}
            </button>
          )}
          {pinned && (
            <button type="button" className="ghost" onClick={onShowLatest}>
              {t("Show the latest")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
