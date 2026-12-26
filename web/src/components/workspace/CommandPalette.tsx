/** Global readonly command palette (Mod+K): switch conversations, search all
 * conversation content, switch projects, fuzzy-open workspace files, and run
 * shell-only actions. Never sends messages, starts deliveries, or stops runs. */
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FiCommand,
  FiFile,
  FiFolder,
  FiMessageSquare,
  FiSearch,
  FiX,
} from "react-icons/fi";
import type {
  ChatCursor,
  ChatSearchHit,
  ChatSummary,
} from "../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import {
  formatShortcutHint,
  isApplePlatform,
  isComposingEvent,
} from "../../app/use-app-shortcuts";
import { createUserFilesClient, lastSegment } from "../../client/user-files";
import { isProjectRelativePath } from "../../composer/at-mention";
import { describeError, type MessageKey, useT } from "../../i18n/locale";
import { rowTime } from "../../navigation/time-groups";
import { containTab, useTabPanel } from "../ui/dialog-keyboard";
import { clampUtf8Query } from "./chat/ChatSearchBar";

const MAX_PALETTE_CONVERSATIONS = 40;

export type PaletteTab = "all" | "files" | "messages";

export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  /** Keep the palette open and switch to this tab instead of closing. */
  switchTab?: PaletteTab;
  /** Keep the palette open and show the readonly keyboard shortcuts reference. */
  showShortcuts?: boolean;
  run?(): void;
}

interface PaletteRow {
  key: string;
  kind: "conversation" | "project" | "file" | "action" | "message";
  title: string;
  subtitle?: string;
  shortcut?: string;
  snippet?: ReactNode;
  live?: boolean;
  current?: boolean;
  run(): void;
}

const GROUP_LABELS: Readonly<
  Record<Exclude<PaletteRow["kind"], "message">, MessageKey>
> = {
  action: "Actions",
  conversation: "Conversations",
  project: "Projects",
  file: "Files",
};

function renderSnippet(hit: ChatSearchHit): ReactNode {
  const { snippet, matchStart, matchEnd } = hit;
  if (matchEnd <= matchStart || matchStart >= snippet.length) return snippet;
  return (
    <>
      {snippet.slice(0, matchStart)}
      <mark className="cmd-palette-mark">
        {snippet.slice(matchStart, matchEnd)}
      </mark>
      {snippet.slice(matchEnd)}
    </>
  );
}

export function CommandPalette({
  tab: controlledTab,
  initialTab = "all",
  initialQuery = "",
  onTabChange,
  client,
  conversations = [],
  currentConversationId = null,
  activeConversationIds = [],
  projects = [],
  filesCwd,
  actions = [],
  onSelectConversation,
  onSelectProject,
  onOpenFile,
  onSelectMessageHit,
  onClose,
}: {
  tab?: PaletteTab;
  initialTab?: PaletteTab;
  initialQuery?: string;
  onTabChange?(tab: PaletteTab): void;
  client: Pick<ServiceClient, "workbenchRead">;
  conversations?: readonly ChatSummary[];
  currentConversationId?: string | null;
  activeConversationIds?: readonly string[];
  projects?: readonly { path: string; current: boolean }[];
  filesCwd?: string;
  actions?: readonly PaletteAction[];
  onSelectConversation(id: string): void;
  onSelectProject?(path: string): void;
  onOpenFile?(path: string): void;
  onSelectMessageHit(hit: ChatSearchHit, query: string): void;
  onClose(): void;
}) {
  const { t, locale } = useT();
  const localeTag = locale === "zh" ? "zh-CN" : "en";
  const activeSet = useMemo(
    () => new Set(activeConversationIds),
    [activeConversationIds],
  );
  const [localTab, setLocalTab] = useState<PaletteTab>(initialTab);
  const tab = controlledTab ?? localTab;
  const results = useTabPanel(tab);
  const listId = `${results.panel.id}-list`;
  const selectTab = useCallback(
    (next: PaletteTab) => {
      if (onTabChange) onTabChange(next);
      else setLocalTab(next);
    },
    [onTabChange],
  );
  const [query, setQuery] = useState(initialQuery);
  const [picked, setPicked] = useState(0);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const userFiles = useMemo(() => createUserFilesClient(), []);

  // Restore prior focus when palette closes, skipping hidden/inert openers
  // (e.g. a collapsed mobile drawer or details sheet).
  useEffect(() => {
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      if (
        opener?.isConnected &&
        !opener.closest?.("[hidden], [inert]") &&
        (typeof opener.getClientRects !== "function" ||
          opener.getClientRects().length > 0)
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  // File fuzzy search (Files tab, or All tab when filesCwd is set and query non-empty).
  const trimmed = query.trim();
  const wantFiles =
    !!filesCwd &&
    !!onOpenFile &&
    trimmed.length > 0 &&
    (tab === "files" || tab === "all");
  const [fileHits, setFileHits] = useState<{
    query: string;
    items: { name: string; path: string }[];
    loading: boolean;
    truncated: boolean;
  }>({ query: "", items: [], loading: false, truncated: false });
  useEffect(() => {
    if (!wantFiles || !filesCwd) {
      setFileHits({ query: "", items: [], loading: false, truncated: false });
      return;
    }
    const abort = new AbortController();
    setFileHits((prev) => ({ ...prev, query: trimmed, loading: true }));
    const timer = setTimeout(() => {
      void userFiles
        .search(
          filesCwd,
          trimmed,
          "",
          trimmed.startsWith(".") || trimmed.includes("/."),
          abort.signal,
          "fuzzy",
        )
        .then((res) => {
          if (abort.signal.aborted) return;
          setFileHits({
            query: trimmed,
            items: res.results
              .filter((r) => !r.directory && isProjectRelativePath(r.path))
              .slice(0, tab === "files" ? 40 : 8)
              .map((r) => ({ name: r.name, path: r.path })),
            loading: false,
            truncated: res.truncated,
          });
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setFileHits({
            query: trimmed,
            items: [],
            loading: false,
            truncated: false,
          });
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [wantFiles, filesCwd, trimmed, tab, userFiles]);

  // Cross-conversation full-text search (Messages tab).
  const boundedMessageQuery = clampUtf8Query(query);
  const [msgState, setMsgState] = useState<{
    query: string;
    hits: ChatSearchHit[];
    loading: boolean;
    loadingMore: boolean;
    truncated: boolean;
    next: ChatCursor | null;
    error: string;
  }>({
    query: "",
    hits: [],
    loading: false,
    loadingMore: false,
    truncated: false,
    next: null,
    error: "",
  });
  useEffect(() => {
    if (tab !== "messages" || !boundedMessageQuery) {
      setMsgState({
        query: "",
        hits: [],
        loading: false,
        loadingMore: false,
        truncated: false,
        next: null,
        error: "",
      });
      return;
    }
    const abort = new AbortController();
    setMsgState((prev) => ({
      ...prev,
      query: boundedMessageQuery,
      loading: true,
      loadingMore: false,
      error: "",
    }));
    const timer = setTimeout(() => {
      void client
        .workbenchRead(
          {
            kind: "conversation-search",
            query: boundedMessageQuery,
            includeTools: true,
          },
          abort.signal,
        )
        .then((reply) => {
          if (abort.signal.aborted) return;
          if (
            reply.kind === "ok" &&
            reply.value.kind === "conversation-search"
          ) {
            setMsgState({
              query: boundedMessageQuery,
              hits: reply.value.hits,
              loading: false,
              loadingMore: false,
              truncated: reply.value.truncated,
              next: reply.value.next,
              error: "",
            });
          } else {
            setMsgState({
              query: boundedMessageQuery,
              hits: [],
              loading: false,
              loadingMore: false,
              truncated: false,
              next: null,
              error: reply.kind === "error" ? reply.error.code : "unavailable",
            });
          }
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setMsgState({
            query: boundedMessageQuery,
            hits: [],
            loading: false,
            loadingMore: false,
            truncated: false,
            next: null,
            error: "unavailable",
          });
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [tab, boundedMessageQuery, client]);

  const moreAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => moreAbortRef.current?.abort(), []);
  const loadOlderMessages = useCallback(() => {
    if (
      tab !== "messages" ||
      !msgState.next ||
      msgState.loading ||
      msgState.loadingMore ||
      !boundedMessageQuery
    )
      return;
    moreAbortRef.current?.abort();
    const abort = new AbortController();
    moreAbortRef.current = abort;
    const after = msgState.next;
    setMsgState((prev) => ({ ...prev, loadingMore: true, error: "" }));
    void client
      .workbenchRead(
        {
          kind: "conversation-search",
          query: boundedMessageQuery,
          includeTools: true,
          after,
        },
        abort.signal,
      )
      .then((reply) => {
        if (abort.signal.aborted) return;
        if (reply.kind === "ok" && reply.value.kind === "conversation-search") {
          const page = reply.value;
          setMsgState((prev) => ({
            ...prev,
            hits: [...prev.hits, ...page.hits],
            loadingMore: false,
            truncated: page.truncated,
            next: page.next,
          }));
        } else {
          setMsgState((prev) => ({
            ...prev,
            loadingMore: false,
            error: reply.kind === "error" ? reply.error.code : "unavailable",
          }));
        }
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setMsgState((prev) => ({
          ...prev,
          loadingMore: false,
          error: "unavailable",
        }));
      });
  }, [
    tab,
    msgState.next,
    msgState.loading,
    msgState.loadingMore,
    boundedMessageQuery,
    client,
  ]);

  const rows = useMemo<PaletteRow[]>(() => {
    const q = trimmed.toLowerCase();
    const out: PaletteRow[] = [];
    if (tab === "messages") {
      for (let i = 0; i < msgState.hits.length; i++) {
        const hit = msgState.hits[i];
        out.push({
          key: `msg:${hit.conversationId}:${hit.ordinal}:${i}`,
          kind: "message",
          title: hit.title,
          subtitle: hit.toolName ? `${hit.role} · ${hit.toolName}` : hit.role,
          snippet: renderSnippet(hit),
          run: () => {
            onClose();
            onSelectMessageHit(hit, boundedMessageQuery);
          },
        });
      }
      if (msgState.truncated && msgState.next) {
        out.push({
          key: "msg:load-more",
          kind: "action",
          title: msgState.loadingMore
            ? t("Searching…")
            : t("Search older conversations"),
          run: loadOlderMessages,
        });
      }
      return out;
    }
    if (tab === "files") {
      for (const file of fileHits.items) {
        out.push({
          key: `file:${file.path}`,
          kind: "file",
          title: file.name,
          subtitle: file.path !== file.name ? file.path : undefined,
          run: () => {
            onClose();
            onOpenFile?.(file.path);
          },
        });
      }
      return out;
    }
    // All tab: actions + conversations + projects + matching files.
    for (const action of actions) {
      if (
        !q ||
        action.label.toLowerCase().includes(q) ||
        action.hint?.toLowerCase().includes(q)
      ) {
        out.push({
          key: `act:${action.id}`,
          kind: "action",
          title: action.label,
          shortcut: action.hint,
          run: () => {
            if (action.showShortcuts) {
              setShortcutsOpen(true);
              inputRef.current?.focus({ preventScroll: true });
              return;
            }
            if (action.switchTab) {
              selectTab(action.switchTab);
              setQuery("");
              inputRef.current?.focus({ preventScroll: true });
              action.run?.();
              return;
            }
            onClose();
            action.run?.();
          },
        });
      }
    }
    let addedConversations = 0;
    for (const chat of conversations) {
      if (!q || chat.title.toLowerCase().includes(q)) {
        const isCurrent =
          currentConversationId !== null && chat.id === currentConversationId;
        const isLive =
          activeSet.has(chat.id) ||
          chat.status === "running" ||
          chat.status === "starting";
        const time =
          chat.updatedAt && chat.updatedAt > 0
            ? rowTime(chat.updatedAt, localeTag)
            : undefined;
        out.push({
          key: `chat:${chat.id}`,
          kind: "conversation",
          title: chat.title,
          subtitle: time,
          live: isLive,
          current: isCurrent,
          run: () => {
            onClose();
            onSelectConversation(chat.id);
          },
        });
        addedConversations += 1;
        if (addedConversations >= MAX_PALETTE_CONVERSATIONS) break;
      }
    }
    if (onSelectProject) {
      for (const proj of projects) {
        if (proj.current) continue;
        const name = lastSegment(proj.path);
        if (
          !q ||
          name.toLowerCase().includes(q) ||
          proj.path.toLowerCase().includes(q)
        ) {
          out.push({
            key: `proj:${proj.path}`,
            kind: "project",
            title: name,
            subtitle: proj.path,
            run: () => {
              onClose();
              onSelectProject(proj.path);
            },
          });
        }
      }
    }
    if (trimmed) {
      for (const file of fileHits.items) {
        out.push({
          key: `file:${file.path}`,
          kind: "file",
          title: file.name,
          subtitle: file.path,
          run: () => {
            onClose();
            onOpenFile?.(file.path);
          },
        });
      }
    }
    return out;
  }, [
    tab,
    trimmed,
    actions,
    conversations,
    currentConversationId,
    activeSet,
    localeTag,
    projects,
    fileHits.items,
    msgState.hits,
    msgState.truncated,
    msgState.next,
    msgState.loadingMore,
    loadOlderMessages,
    t,
    boundedMessageQuery,
    onClose,
    selectTab,
    onSelectConversation,
    onSelectProject,
    onOpenFile,
    onSelectMessageHit,
  ]);

  const apple = isApplePlatform();
  const shortcutGroups: readonly {
    label: string;
    items: readonly { label: string; keys: string }[];
  }[] = [
    {
      label: t("Global"),
      items: [
        {
          label: t("Command palette"),
          keys: formatShortcutHint("Mod+K", apple),
        },
        {
          label: t("Find in this conversation"),
          keys: formatShortcutHint("Mod+Shift+F", apple),
        },
        {
          label: t("New conversation"),
          keys: formatShortcutHint(apple ? "Mod+Shift+O" : "Alt+N", apple),
        },
        {
          label: t("Toggle conversation navigation"),
          keys: formatShortcutHint("Mod+B", apple),
        },
        {
          label: t("Toggle workspace panels"),
          keys: formatShortcutHint("Mod+Shift+B", apple),
        },
        { label: t("Focus message box"), keys: "/" },
        { label: t("Steer this reply"), keys: "Enter" },
        {
          label: t("Queue behind this reply"),
          keys: formatShortcutHint("Alt+Enter", apple),
        },
      ],
    },
    {
      label: t("Editing & preview"),
      items: [
        {
          label: t("Save file"),
          keys: formatShortcutHint("Mod+S", apple),
        },
        {
          label: t("Close preview"),
          keys: "Esc",
        },
        {
          label: t("Rename file or folder"),
          keys: "F2",
        },
        {
          label: t("Navigate files"),
          keys: "↑ / ↓ / ← / →",
        },
        {
          label: t("Recall earlier messages"),
          keys: "↑ / ↓ / Esc",
        },
      ],
    },
    {
      label: t("Decision cards"),
      items: [
        {
          label: t("Pick design option"),
          keys: "1–9",
        },
        {
          label: t("Switch design question"),
          keys: "← / →",
        },
        {
          label: t("Apply custom design answer"),
          keys: formatShortcutHint("Mod+Enter", apple),
        },
        {
          label: t("Pause design choices"),
          keys: "Esc",
        },
      ],
    },
  ];

  useEffect(() => {
    void tab;
    void trimmed;
    setPicked(0);
  }, [tab, trimmed]);

  const activeIdx = rows.length ? Math.min(picked, rows.length - 1) : -1;
  useEffect(() => {
    if (activeIdx >= 0) {
      listRef.current
        ?.querySelector<HTMLElement>(`[data-palette-index="${activeIdx}"]`)
        ?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeIdx]);

  const tabs: readonly { id: PaletteTab; label: string }[] = [
    { id: "all", label: t("All") },
    { id: "files", label: t("Files") },
    { id: "messages", label: t("Messages") },
  ];

  const iconFor = (kind: PaletteRow["kind"]) => {
    switch (kind) {
      case "conversation":
        return <FiMessageSquare aria-hidden="true" />;
      case "project":
        return <FiFolder aria-hidden="true" />;
      case "file":
        return <FiFile aria-hidden="true" />;
      case "message":
        return <FiSearch aria-hidden="true" />;
      case "action":
        return <FiCommand aria-hidden="true" />;
    }
  };

  return (
    <div className="cmd-palette-layer">
      <button
        type="button"
        tabIndex={-1}
        aria-label={t("Close")}
        className="cmd-palette-backdrop"
        onClick={onClose}
      />
      <div
        className="cmd-palette"
        role="dialog"
        aria-modal="true"
        aria-label={t("Command palette")}
        onKeyDown={(event) => {
          if (isComposingEvent(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (shortcutsOpen) {
              setShortcutsOpen(false);
              inputRef.current?.focus({ preventScroll: true });
            } else {
              onClose();
            }
            return;
          }
          containTab(event);
        }}
      >
        <div className="cmd-palette-head">
          <FiSearch aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded={!shortcutsOpen}
            aria-autocomplete={shortcutsOpen ? undefined : "list"}
            aria-controls={shortcutsOpen ? undefined : listId}
            aria-activedescendant={
              !shortcutsOpen && activeIdx >= 0
                ? `${listId}-${activeIdx}`
                : undefined
            }
            onKeyDown={(event) => {
              if (
                shortcutsOpen ||
                activeIdx < 0 ||
                event.defaultPrevented ||
                isComposingEvent(event)
              )
                return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setPicked((activeIdx + step + rows.length) % rows.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                rows[activeIdx].run();
              }
            }}
            value={query}
            placeholder={
              tab === "files"
                ? t("Search files in this folder…")
                : tab === "messages"
                  ? t("Search all conversation messages…")
                  : t("Jump to conversation, project, file or command…")
            }
            aria-label={t("Command palette")}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button
            type="button"
            className="ghost icon"
            aria-label={t("Close")}
            onClick={onClose}
          >
            <FiX aria-hidden="true" />
          </button>
        </div>
        {shortcutsOpen ? (
          <div className="cmd-palette-shortcuts">
            <div className="cmd-palette-shortcuts-head">
              <strong>{t("Keyboard shortcuts")}</strong>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setShortcutsOpen(false);
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                {t("Back")}
              </button>
            </div>
            <div className="cmd-palette-shortcuts-groups">
              {shortcutGroups.map((group) => (
                <section key={group.label}>
                  <div className="cmd-palette-group">{group.label}</div>
                  <dl className="cmd-palette-shortcuts-list">
                    {group.items.map((item) => (
                      <div
                        className="cmd-palette-shortcut-row"
                        key={item.label}
                      >
                        <dt>{item.label}</dt>
                        <dd>
                          <kbd className="cmd-palette-kbd">{item.keys}</kbd>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
            </div>
          </div>
        ) : (
          <>
            <div
              className="cmd-palette-tabs"
              role="tablist"
              aria-label={t("Command palette")}
            >
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  {...results.tab(item.id)}
                  className={`cmd-palette-tab${tab === item.id ? " active" : ""}`}
                  onClick={() => selectTab(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className="cmd-palette-list" {...results.panel}>
              {tab === "messages" && msgState.error && (
                <p className="cmd-palette-note" role="alert">
                  {describeError(t, msgState.error)}
                </p>
              )}
              {((tab === "files" && fileHits.loading) ||
                (tab === "messages" && msgState.loading)) && (
                <p className="cmd-palette-note" role="status">
                  {t("Searching…")}
                </p>
              )}
              {tab === "files" && !trimmed && (
                <p className="cmd-palette-note">
                  {t("Type a file name or path fragment to search.")}
                </p>
              )}
              {tab === "messages" && !boundedMessageQuery && (
                <p className="cmd-palette-note">
                  {t(
                    "Type text to search across conversations in this project.",
                  )}
                </p>
              )}
              <div
                id={listId}
                role="listbox"
                aria-labelledby={results.panel["aria-labelledby"]}
                ref={listRef}
              >
                {rows.map((row, index) => {
                  const showHeading =
                    tab === "all" &&
                    row.kind !== "message" &&
                    (index === 0 || rows[index - 1].kind !== row.kind);
                  return (
                    <Fragment key={row.key}>
                      {showHeading && row.kind !== "message" && (
                        <div className="cmd-palette-group" role="presentation">
                          {t(GROUP_LABELS[row.kind])}
                        </div>
                      )}
                      <button
                        type="button"
                        role="option"
                        id={`${listId}-${index}`}
                        tabIndex={-1}
                        data-palette-index={index}
                        onMouseDown={(event) => event.preventDefault()}
                        aria-selected={index === activeIdx}
                        className={`cmd-palette-row${index === activeIdx ? " active" : ""}`}
                        onMouseEnter={() => setPicked(index)}
                        onClick={row.run}
                      >
                        <span className="cmd-palette-icon">
                          {iconFor(row.kind)}
                        </span>
                        <span className="cmd-palette-main">
                          <span className="cmd-palette-title-row">
                            {row.live && (
                              <span
                                className="status-dot live"
                                role="img"
                                aria-label={t("Working")}
                              />
                            )}
                            <span className="cmd-palette-title">
                              {row.title}
                            </span>
                            {row.current && (
                              <span className="cmd-palette-badge">
                                {t("Current")}
                              </span>
                            )}
                          </span>
                          {row.subtitle && (
                            <span className="cmd-palette-sub">
                              {row.subtitle}
                            </span>
                          )}
                          {row.snippet && (
                            <span className="cmd-palette-snippet">
                              {row.snippet}
                            </span>
                          )}
                        </span>
                        {row.shortcut && (
                          <kbd className="cmd-palette-kbd">{row.shortcut}</kbd>
                        )}
                      </button>
                    </Fragment>
                  );
                })}
              </div>
              {!rows.length &&
                trimmed &&
                !(tab === "files" && fileHits.loading) &&
                !(tab === "messages" && msgState.loading) &&
                !msgState.error && (
                  <p className="cmd-palette-note">{t("No matches")}</p>
                )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
