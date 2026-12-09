/** Recorded task view tabs and details/export/link menu in the top toolbar. */
import { useRef } from "react";
import type { IconType } from "react-icons";
import {
  FiChevronDown,
  FiClock,
  FiDownload,
  FiGitBranch,
  FiLayers,
  FiLink,
  FiMessageSquare,
  FiTool,
} from "react-icons/fi";
import { historyUrl } from "../history/history-url";
import { useT } from "../i18n/locale";
import { notify } from "../layout/toasts";
import { copyTextToClipboard } from "../rich/use-copy-feedback";
import type { ListRequest, ReadCursor, Scope } from "../types";

const VIEWS: readonly (readonly [string, IconType])[] = [
  ["tools", FiTool],
  ["context", FiLayers],
  ["timeline", FiClock],
  ["runs", FiGitBranch],
];

export function AppToolbar({
  scope,
  taskId,
  selectedSnapshot,
  tab,
  detail,
  seed,
  onSelectTab,
  onOpenExport,
}: {
  scope: Scope;
  taskId: string | null;
  selectedSnapshot?: string;
  tab: string;
  detail?: ReadCursor;
  seed: ListRequest | null;
  onSelectTab(tab: string): void;
  onOpenExport(): void;
}) {
  const { t, tx } = useT();
  const viewMenu = useRef<HTMLDetailsElement>(null);

  return (
    <nav className="tb-tabs" aria-label={t("Recorded views")}>
      <button
        type="button"
        className="tb-tab"
        aria-pressed={tab === "messages" && !detail}
        onClick={() => onSelectTab("messages")}
      >
        <FiMessageSquare aria-hidden="true" />
        {t("Conversation")}
      </button>
      <details
        className="view-menu"
        ref={viewMenu}
        onKeyDown={(event) => {
          if (event.key === "Escape" && viewMenu.current) {
            viewMenu.current.open = false;
            viewMenu.current.querySelector("summary")?.focus();
          }
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            event.currentTarget.open = false;
        }}
      >
        <summary className="chip">
          {tab === "messages" ? t("Details") : tx(tab)}
          <FiChevronDown aria-hidden="true" />
        </summary>
        <div className="view-menu-items">
          {VIEWS.map(([view, Icon]) => (
            <button
              type="button"
              key={view}
              aria-pressed={tab === view}
              onClick={() => {
                onSelectTab(view);
                if (viewMenu.current) {
                  viewMenu.current.open = false;
                  viewMenu.current.querySelector("summary")?.focus();
                }
              }}
            >
              <Icon aria-hidden="true" />
              {tx(view)}
            </button>
          ))}
          <div className="view-menu-actions">
            <button
              type="button"
              aria-label={t("Export selected scope")}
              disabled={!seed}
              onClick={() => {
                if (viewMenu.current) {
                  viewMenu.current.open = false;
                  viewMenu.current.querySelector("summary")?.focus();
                }
                onOpenExport();
              }}
            >
              <FiDownload aria-hidden="true" />
              {t("Export selected scope")}
            </button>
            <button
              type="button"
              aria-label={t("Copy token-free link")}
              disabled={!taskId}
              onClick={() => {
                if (taskId)
                  void copyTextToClipboard(
                    historyUrl(taskId, detail, {
                      scope,
                      snapshotSeq: selectedSnapshot,
                    }),
                  ).then((ok) =>
                    ok
                      ? notify("info", t("Link copied."))
                      : notify("error", t("Could not copy the link.")),
                  );
              }}
            >
              <FiLink aria-hidden="true" />
              {t("Copy token-free link")}
            </button>
          </div>
        </div>
      </details>
    </nav>
  );
}
