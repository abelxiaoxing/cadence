/** Conversation header with title, status badges, and branch actions. */
import { FiDownload, FiMessageSquare, FiSearch } from "react-icons/fi";
import type { ChatSummary } from "../../../../../src/service/contracts/workbench.ts";
import type { Translator } from "../../../i18n/locale";
import { ConversationTreeIcon } from "../BranchesPanel";

export interface ChatHeaderProps {
  t: Translator["t"];
  tx: Translator["tx"];
  title?: string;
  activitySelected: boolean;
  headStale: boolean;
  modeUnavailable: boolean;
  status?: ChatSummary["status"];
  archived?: boolean;
  branches: number;
  pinned: boolean;
  onOpenSearch?(): void;
  onExportMarkdown?(): void;
  exporting?: boolean;
  onOpenBranches?(): void;
  onShowLatest(): void;
}

export function ChatHeader({
  t,
  tx,
  title,
  activitySelected,
  headStale,
  modeUnavailable,
  status,
  archived,
  branches,
  pinned,
  onOpenSearch,
  onExportMarkdown,
  exporting = false,
  onOpenBranches,
  onShowLatest,
}: ChatHeaderProps) {
  const hasBranchControls =
    modeUnavailable ||
    status === "starting" ||
    !!archived ||
    (!!onOpenBranches && (branches > 1 || pinned)) ||
    pinned;
  const hasHeaderActions = !!onOpenSearch || !!onExportMarkdown;

  return (
    <header
      className="conversation-header"
      title={
        headStale
          ? t(
              "Conversation state is not current. Previously read content may be shown; this does not mean work has stopped.",
            )
          : undefined
      }
    >
      <div className="conversation-heading">
        <FiMessageSquare aria-hidden="true" />
        <h2>
          {title ??
            (activitySelected ? t("Discovered session") : t("Conversation"))}
        </h2>
      </div>
      {hasBranchControls && (
        <div className="conversation-branch">
          {modeUnavailable && (
            <span className="conversation-meta">
              {t("Cadence state unavailable")}
            </span>
          )}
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
      {hasHeaderActions && (
        <div className="conversation-actions">
          {onOpenSearch && (
            <button
              type="button"
              className="ghost icon"
              aria-label={t("Find in this conversation")}
              title={t("Find in this conversation")}
              onClick={onOpenSearch}
            >
              <FiSearch aria-hidden="true" />
            </button>
          )}
          {onExportMarkdown && (
            <button
              type="button"
              className="ghost icon"
              disabled={exporting}
              aria-label={t("Export Markdown")}
              title={t("Export conversation as Markdown")}
              onClick={onExportMarkdown}
            >
              {exporting ? (
                <span className="working-spin" aria-hidden="true" />
              ) : (
                <FiDownload aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      )}
    </header>
  );
}
