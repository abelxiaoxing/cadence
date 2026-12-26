/* A conversation's sidebar row, adapted from pi-web-ui
 * web/src/components/LeftPanel.tsx @ b627452c: the row that becomes a field
 * while it is renamed (RowMain and the rename input). MIT (c) 2026 xing-shuyin.
 * Cadence: rename and archive are owner commands requested once and observed.
 * Nothing is shown as changed until a list read shows it; no context menu,
 * drag ordering, delete or optimistic title. */
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  FiArchive,
  FiArrowLeft,
  FiCheck,
  FiClock,
  FiEdit2,
  FiMoreHorizontal,
  FiRotateCcw,
  FiStar,
  FiX,
} from "react-icons/fi";
import {
  type ChatSummary,
  CONVERSATION_NAME_CHARS,
} from "../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import {
  archiveCommand,
  type ConversationCommand,
  type ConversationOutcome,
  conversationCommand,
  conversationName,
  renameCommand,
} from "../../client/conversation-admin";
import type { useConversationHistory } from "../../client/use-conversation-history";
import { type MessageKey, useT } from "../../i18n/locale";
import { dismissToasts, notify } from "../../layout/toasts";
import { rowTime } from "../../navigation/time-groups";
import { isComposingEvent, isPostCompositionEnter } from "../ui/keyboard";

export type RowAction = "rename" | "archive" | "unarchive";
/** What stays with a row: the request in flight, or an outcome that is not
 * known (which no toast may carry away). */
export interface RowState {
  pending?: RowAction;
  unknown?: { action: RowAction; code: string };
}
const PENDING: Readonly<Record<RowAction, MessageKey>> = {
  rename: "Renaming…",
  archive: "Archiving…",
  unarchive: "Unarchiving…",
};
const REFUSED: Readonly<Record<RowAction, MessageKey>> = {
  rename: "Failed to rename.",
  archive: "Failed to archive.",
  unarchive: "Failed to unarchive.",
};
const UNKNOWN: Readonly<Record<RowAction, MessageKey>> = {
  rename: "Rename unconfirmed.",
  archive: "Archive unconfirmed.",
  unarchive: "Unarchive unconfirmed.",
};
const toastKey = (id: string) => `conversation-row:${id}`;

/** What a request's outcome leaves behind. A definite refusal changed nothing:
 * it is a toast and no list is read again. An accepted request leaves nothing
 * with the row, and an unknown outcome stays with it; for both the lists are
 * read again, because only they say what is recorded. */
export function settleRow(
  action: RowAction,
  outcome: ConversationOutcome,
): {
  row?: RowState;
  refusal?: { text: MessageKey; code: string };
  reread: boolean;
} {
  if (outcome.kind === "refused")
    return {
      refusal: { text: REFUSED[action], code: outcome.code },
      reread: false,
    };
  return {
    ...(outcome.kind === "unknown"
      ? { row: { unknown: { action, code: outcome.code } } }
      : {}),
    reread: true,
  };
}

/** Rename and archive requests for the listed conversations, one at a time
 * per conversation. `onChanged` asks for the lists to be read again.
 * Changing `client` or `scopeKey` (epoch/access) synchronously retires in-flight
 * responses and clears prior-epoch states without remounting the sidebar. */
export function useConversationCommands(
  client: Pick<ServiceClient, "workbenchCommand">,
  onChanged: (id: string) => void,
  scopeKey = "",
) {
  const { t } = useT();
  const [scope, setScope] = useState({ client, scopeKey });
  const [states, setStates] = useState<ReadonlyMap<string, RowState>>(
    () => new Map(),
  );
  const generation = useRef(0);
  if (scope.client !== client || scope.scopeKey !== scopeKey) {
    generation.current++;
    setScope({ client, scopeKey });
    if (states.size) setStates(new Map());
  }
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const request = (action: RowAction, command: ConversationCommand) => {
    const id = command.conversationId;
    if (states.get(id)?.pending) return;
    const ticket = generation.current;
    const set = (state?: RowState) =>
      setStates((previous) => {
        const next = new Map(previous);
        if (state) next.set(id, state);
        else next.delete(id);
        return next;
      });
    dismissToasts(toastKey(id));
    set({ pending: action });
    void conversationCommand(client, command).then((outcome) => {
      if (!alive.current || generation.current !== ticket) return;
      if (outcome.kind !== "accepted")
        console.warn("[cadence] conversation command:", action, outcome);
      const { row, refusal, reread } = settleRow(action, outcome);
      set(row);
      if (refusal) notify("error", t(refusal.text), toastKey(id));
      else if (!row && action === "archive")
        notify("info", t("Archived."), toastKey(id));
      if (reread) onChanged(id);
    });
  };
  return {
    states,
    rename: (id: string, name: string) =>
      request("rename", renameCommand(id, name)),
    archive: (id: string, archived: boolean) =>
      request(archived ? "archive" : "unarchive", archiveCommand(id, archived)),
  };
}

/** One conversation: its title and last-modified time, a state line only when
 * there is something to say, and its actions. `unavailable` names why the
 * actions cannot be requested now; they are then shown disabled. */
export function ConversationRow({
  chat,
  displayTitle,
  favorite,
  waiting,
  unread,
  onFavorite,
  selected,
  state = "",
  tone = "",
  activityLabel,
  activityState,
  onOpen,
  row,
  unavailable = "",
  onRename,
  onArchive,
}: {
  // A roster link can identify a conversation outside either history page.
  // Without a summary there is no observed origin, modification time or action.
  chat: Pick<ChatSummary, "id" | "title"> &
    Partial<Pick<ChatSummary, "origin" | "archived" | "updatedAt">>;
  displayTitle?: string;
  favorite?: boolean;
  waiting?: boolean;
  unread?: boolean;
  onFavorite?(): void;
  selected: boolean;
  /** Preserve an independently observed reply outcome. */
  state?: string;
  tone?: string;
  activityLabel?: string;
  /** Distinguishes confirmed live activity from a stale observation. */
  activityState?: "live" | "stale";
  onOpen(): void;
  row?: RowState;
  unavailable?: string;
  /** Absent where the row offers no rename (an archived conversation). */
  onRename?(name: string): void;
  /** Absent where the row offers no actions at all (running work). */
  onArchive?(archived: boolean): void;
}) {
  const { t, locale } = useT();
  const tag = locale === "zh" ? "zh-CN" : "en-GB";
  // Null while the row is not being renamed.
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;
  const field = useRef<HTMLInputElement>(null);
  const options = useRef<HTMLElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    const input = field.current;
    if (!editing || !input) {
      // A rename ended from the keyboard returns focus to where it began.
      if (refocus.current) options.current?.focus({ preventScroll: true });
      refocus.current = false;
      return;
    }
    input.focus({ preventScroll: true });
    input.select();
    // Escape ends only this rename: it must not also reach a phone drawer's
    // own Escape, which listens on an ancestor of this field.
    const key = (event: KeyboardEvent) => {
      if (isComposingEvent(event)) {
        if (isPostCompositionEnter(event)) event.preventDefault();
        return;
      }
      if (event.key !== "Escape") return;
      event.stopPropagation();
      refocus.current = true;
      setDraft(null);
    };
    input.addEventListener("keydown", key);
    return () => input.removeEventListener("keydown", key);
  }, [editing]);
  const origin =
    chat.origin === "terminal"
      ? t("Started in the terminal")
      : chat.origin === "webui"
        ? t("Started in the WebUI")
        : undefined;
  const disabled = !!unavailable || !!row?.pending;
  const actions = !!onArchive || !!onFavorite;
  const closeOptions = () => {
    const menu = options.current?.closest("details");
    if (menu) menu.open = false;
    options.current?.focus({ preventScroll: true });
  };
  const commit = () => {
    if (draft === null || disabled) return;
    const name = conversationName(draft);
    if (name === null) {
      // The browser itself refuses this; the field stays open for a fix.
      notify(
        "error",
        t("A name can have at most {count} characters.", {
          count: CONVERSATION_NAME_CHARS,
        }),
        toastKey(chat.id),
      );
      return;
    }
    refocus.current = true;
    setDraft(null);
    if (name !== chat.title) onRename?.(name);
  };
  const pendingLabel = row?.pending ? t(PENDING[row.pending]) : "";
  const unknownNote = row?.unknown ? t(UNKNOWN[row.unknown.action]) : "";
  if (editing)
    return (
      // A form: Enter in the field submits it, never while an IME composes.
      <form
        className="conversation-row renaming"
        onSubmit={(event) => {
          event.preventDefault();
          commit();
        }}
        onBlur={(event) => {
          // Leaving the row keeps the recorded name; only Enter or Save asks.
          if (!event.currentTarget.contains(event.relatedTarget))
            setDraft(null);
        }}
      >
        <div className={`session-item renaming${selected ? " active" : ""}`}>
          <input
            ref={field}
            className="session-rename-input"
            value={draft}
            aria-label={t("Conversation name")}
            placeholder={t("Empty: titled by its first message")}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
        <span className="session-actions">
          {/* A press must not blur the field first: a browser that does not
              focus a pressed button would end the rename before its click. */}
          <button
            type="submit"
            className="session-action"
            disabled={disabled}
            title={unavailable || t("Save name")}
            aria-label={t("Save name")}
            aria-description={unavailable || undefined}
            onMouseDown={(event) => event.preventDefault()}
          >
            <FiCheck aria-hidden="true" />
          </button>
          <button
            type="button"
            className="session-action"
            title={t("Keep the current name")}
            aria-label={t("Keep the current name")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              refocus.current = true;
              setDraft(null);
            }}
          >
            <FiX aria-hidden="true" />
          </button>
        </span>
      </form>
    );
  const liveState = activityState ?? (activityLabel ? "live" : undefined);
  const favoriteLabel = onFavorite
    ? t(favorite ? "Remove from favorites" : "Add to favorites")
    : undefined;
  return (
    <div
      className={`conversation-row${actions ? " has-actions" : ""}${pendingLabel ? " pending" : ""}`}
    >
      <button
        type="button"
        className={`session-item${selected ? " active" : ""}${
          liveState === "live"
            ? " running"
            : liveState === "stale"
              ? " stale-running"
              : ""
        }`}
        aria-current={selected ? "true" : undefined}
        onClick={onOpen}
        title={chat.title}
      >
        {origin && <span className="visually-hidden">{origin}</span>}
        {activityLabel && (
          <span
            className={`status-dot ${liveState === "stale" ? "busy" : "live"} history-activity-mark`}
            role="img"
            aria-label={activityLabel}
            title={activityLabel}
          />
        )}
        {waiting && (
          <span
            className="history-waiting"
            role="img"
            aria-label={t("Waiting for your decision")}
            title={t("Waiting for your decision")}
          >
            <FiClock aria-hidden="true" />
          </span>
        )}
        {unread && (
          <span
            className="status-dot history-unread"
            role="img"
            aria-label={t("Unread reply")}
            title={t("Unread reply")}
          />
        )}
        {favorite && (
          <span
            className="history-favorite"
            role="img"
            aria-label={t("Favorite conversation")}
            title={t("Favorite conversation")}
          >
            <FiStar aria-hidden="true" />
          </span>
        )}
        <span className="session-info">
          <span className="session-title">{displayTitle ?? chat.title}</span>
          {state && (
            <span className={`session-sub session-state ${tone}`}>{state}</span>
          )}
        </span>
        {pendingLabel ? (
          <span className="session-pending-mark" role="status">
            <span className="working-spin" aria-hidden="true" />
            <span className="visually-hidden">{pendingLabel}</span>
          </span>
        ) : (
          !activityLabel &&
          chat.updatedAt !== undefined &&
          chat.updatedAt > 0 && (
            <time
              className="session-time"
              dateTime={new Date(chat.updatedAt).toISOString()}
              title={new Date(chat.updatedAt).toLocaleString(tag)}
            >
              {rowTime(chat.updatedAt, tag)}
            </time>
          )
        )}
      </button>
      {actions && (
        <details
          className="session-options"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.stopPropagation();
            closeOptions();
          }}
        >
          <summary
            ref={options}
            aria-label={t("Conversation actions for {title}", {
              title: chat.title,
            })}
            title={t("More actions")}
          >
            <FiMoreHorizontal aria-hidden="true" />
          </summary>
          <span className="session-actions">
            {onFavorite && (
              <button
                type="button"
                className="session-action"
                title={favoriteLabel}
                aria-label={favoriteLabel}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  closeOptions();
                  onFavorite();
                }}
              >
                <FiStar
                  aria-hidden="true"
                  fill={favorite ? "currentColor" : "none"}
                />
              </button>
            )}
            {onRename && (
              <button
                type="button"
                className="session-action"
                disabled={disabled}
                title={unavailable || t("Rename")}
                aria-description={unavailable || undefined}
                aria-label={t("Rename {title}", { title: chat.title })}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  closeOptions();
                  setDraft(chat.title);
                }}
              >
                <FiEdit2 aria-hidden="true" />
              </button>
            )}
            {onArchive && (
              <button
                type="button"
                className="session-action"
                disabled={disabled}
                title={
                  unavailable || t(chat.archived ? "Unarchive" : "Archive")
                }
                aria-description={unavailable || undefined}
                aria-label={t(
                  chat.archived ? "Unarchive {title}" : "Archive {title}",
                  { title: chat.title },
                )}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  closeOptions();
                  onArchive(!chat.archived);
                }}
              >
                {chat.archived ? (
                  <FiRotateCcw aria-hidden="true" />
                ) : (
                  <FiArchive aria-hidden="true" />
                )}
              </button>
            )}
          </span>
        </details>
      )}
      {unknownNote && (
        <p className="session-note" role="alert">
          {unknownNote}
        </p>
      )}
    </div>
  );
}

/** The conversations the history leaves out, read only while this is shown.
 * A failed read says so and never reads as an empty list; rows read before it
 * stay in place. */
export function ArchivedList({
  list,
  onBack,
  row,
}: {
  list: Pick<
    ReturnType<typeof useConversationHistory>,
    | "entries"
    | "error"
    | "loading"
    | "loadingMore"
    | "hasMore"
    | "loadMore"
    | "refresh"
  >;
  onBack(): void;
  row(chat: ChatSummary): ReactNode;
}) {
  const { t } = useT();
  const [filter, setFilter] = useState("");
  const rows = list.entries ?? [];
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? rows.filter((chat) => chat.title.toLowerCase().includes(needle))
    : rows;
  return (
    <nav aria-label={t("Archived conversations")} className="task-list">
      <button type="button" className="ghost lp-back" onClick={onBack}>
        <FiArrowLeft aria-hidden="true" />
        {t("Back to history")}
      </button>
      {rows.length > 0 && (
        <input
          type="search"
          className="session-rename-input"
          value={filter}
          aria-label={t("Filter archived conversations")}
          placeholder={t("Filter archived…")}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      {list.error && (
        <div className="lp-history-error">
          <p role="alert" className="lp-history-error-text">
            {t("Failed to load archived conversations.")}
          </p>
          <button
            type="button"
            className="ghost lp-history-refresh"
            onClick={list.refresh}
          >
            {t("Refresh")}
          </button>
        </div>
      )}
      {list.loading && (
        <p className="quiet-loading" role="status">
          <span className="working-spin" aria-hidden="true" />
          <span className="visually-hidden">
            {t("Reading archived conversations…")}
          </span>
        </p>
      )}
      {shown.map(row)}
      {list.entries && !list.error && rows.length === 0 && (
        <p className="panel-hint">{t("No archived conversations.")}</p>
      )}
      {list.entries && !list.error && rows.length > 0 && shown.length === 0 && (
        <p className="panel-hint">{t("No matching archived conversations.")}</p>
      )}
      {/* Older pages join the rows already shown; nothing is replaced. */}
      {list.hasMore && (
        <button
          type="button"
          disabled={list.loadingMore}
          onClick={list.loadMore}
        >
          {t("Older conversations")}
        </button>
      )}
      {list.loadingMore && (
        <p className="quiet-loading" role="status">
          <span className="working-spin" aria-hidden="true" />
          <span className="visually-hidden">
            {t("Loading older conversations…")}
          </span>
        </p>
      )}
    </nav>
  );
}
