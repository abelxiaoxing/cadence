/* Adapted from pi-web-ui web/src/components/ChatInput.tsx @ b627452c: the
 * composer's auto-growing text area with a remembered manual height, prompt
 * recall on Up/Down and the `@` popup. MIT (c) 2026 xing-shuyin.
 * Cadence: the composer holds no message state of its own. The conversation
 * owns the draft, the images and Send; this component only edits the draft,
 * and nothing here sends except the Send control and Enter. The height handle
 * is a keyboard-operable range input, the `@` popup completes a path from the
 * bounded `files` listing one folder at a time, and recalled prompts end with
 * the tab. While a reply runs, the split control beside Stop (pi-web-ui's
 * split-send) offers the text typed to that reply: steer, or queue behind it.
 * No slash commands, plugin providers or server draft sync. */
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  FiArrowUp,
  FiFile,
  FiFolder,
  FiImage,
  FiList,
  FiSquare,
  FiTerminal,
  FiX,
} from "react-icons/fi";
import { IMAGE_TYPES } from "../../../../src/image-content.ts";
import type { ConversationLocation } from "../../../../src/service/contracts/models.ts";
import type { FileEntry } from "../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import { useWorkbench } from "../../client/use-workbench";
import {
  applyMention,
  matchAtToken,
  matchSlashToken,
  mentionEntries,
  mentionQuery,
  mentionReadable,
} from "../../composer/at-mention";
import { caretVisualLineFlags } from "../../composer/caret-visual-line";
import {
  editPastes,
  expandRange,
  foldPaste,
  type PasteDraft,
  pasteBody,
} from "../../composer/pasted-text";
import {
  HISTORY_IDLE,
  loadPromptHistory,
  stepHistory,
} from "../../composer/prompt-history";
import { describeError, useT } from "../../i18n/locale";
import { DRAWER_BREAKPOINT } from "../../layout/workspace-layout";
import { ModelPicker } from "../actions/ModelPicker";
import { CadenceModeButton } from "./CadenceModeButton";
import { DraftImage } from "./ChatImages";

/** The text area's own height bounds, in CSS pixels. A manual height at the
 * lower bound means automatic again. */
export const COMPOSER_MIN_HEIGHT = 64;
export const COMPOSER_MAX_HEIGHT = 320;
export const COMPOSER_MOBILE_MIN_HEIGHT = 34;
export const COMPOSER_MOBILE_MAX_HEIGHT = 132;
export const COMPOSER_HEIGHT_KEY = "cadence:composer-height";
const STEP = 16;

/** A remembered manual height, or null for a text area that grows with its
 * text. A display preference: this browser only. */
export function readComposerHeight(saved: string | null): number | null {
  const value = Number(saved);
  return saved !== null &&
    Number.isFinite(value) &&
    value > COMPOSER_MIN_HEIGHT + 4
    ? Math.min(Math.round(value), COMPOSER_MAX_HEIGHT)
    : null;
}
/** Never more than about two fifths of a short window. */
export const composerHeightCap = (viewport: number): number =>
  viewport > 0
    ? Math.max(160, Math.min(COMPOSER_MAX_HEIGHT, Math.floor(viewport * 0.42)))
    : COMPOSER_MAX_HEIGHT;
/** Mobile keeps a compact single-line entry capped so messages stay visible above the soft keyboard. */
export const composerMobileHeightCap = (viewport: number): number =>
  viewport > 0
    ? Math.max(
        88,
        Math.min(COMPOSER_MOBILE_MAX_HEIGHT, Math.floor(viewport * 0.28)),
      )
    : COMPOSER_MOBILE_MAX_HEIGHT;
export const composerMinHeight = (viewportWidth: number): number =>
  viewportWidth > 0 && viewportWidth <= DRAWER_BREAKPOINT
    ? COMPOSER_MOBILE_MIN_HEIGHT
    : COMPOSER_MIN_HEIGHT;
const isMobileViewport = () =>
  typeof window !== "undefined" &&
  window.innerWidth > 0 &&
  window.innerWidth <= DRAWER_BREAKPOINT;
const isTouchOnlyKeyboard = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse) and (hover: none)").matches;
const viewportHeight = () => {
  if (typeof window === "undefined") return 0;
  const vv = window.visualViewport?.height;
  return Number.isFinite(vv) && vv && vv > 0
    ? Math.round(vv)
    : window.innerHeight;
};
const heightCap = () => composerHeightCap(viewportHeight());

export interface ChatComposerProps {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  onDraft(
    text: string,
    origin?: "edit" | "replace" | "native-history" | "history" | "restore",
  ): void;
  /** A Send is in flight or unconfirmed: its text stays as it was sent. */
  locked: boolean;
  images: readonly File[];
  imageKey(file: File): string | undefined;
  imagesLocked: boolean;
  imageLockReason?: string;
  onAddImages(files: File[]): void;
  onRemoveImage(file: File): void;
  /** What the next message continues, when that is not simply the end of the
   * latest branch. */
  anchor?: ReactNode;
  /** Visible reason Send, steer or queue is unavailable. */
  status?: string;
  /** Routine progress for screen readers; does not add a status row. */
  announcement?: string;
  cadence: Parameters<typeof CadenceModeButton>[0];
  model: Parameters<typeof ModelPicker>[0];
  hint: string;
  /** A live reply: Stop takes Send's place. */
  running: boolean;
  flow?: boolean;
  canStop: boolean;
  stopBlocked?: string;
  onStop(): void;
  canSend: boolean;
  onSend(): void;
  /** While a reply runs: whether the text typed can be sent into it, and how.
   * `steer` reaches the model at its next step; `queue` waits for the reply
   * to end. Absent when the service offers neither. */
  input?: { enabled: boolean; onInput(mode: "steer" | "queue"): void };
  /** Prompts are recalled per checkout. */
  historyScope: string;
  /** The conversation folder's listing; readable once its context (the
   * location) is observed. Optional `search` accelerates cross-directory fuzzy
   * `@` completion when typing a non-empty keyword without trailing `/`. */
  files: {
    client: Pick<ServiceClient, "workbenchRead">;
    location?: ConversationLocation;
    search?(
      query: string,
      signal: AbortSignal,
    ): Promise<{ entries: FileEntry[]; limited: boolean }>;
  };
  /** The composer's height changed: the transcript may keep its end in view. */
  onResized?(): void;
}

export function ChatComposer({
  inputRef,
  draft,
  onDraft,
  locked,
  images,
  imageKey,
  imagesLocked,
  imageLockReason,
  onAddImages,
  onRemoveImage,
  anchor,
  status,
  announcement,
  cadence,
  model,
  hint,
  running,
  flow,
  canStop,
  stopBlocked,
  onStop,
  canSend,
  onSend,
  input,
  historyScope,
  files,
  onResized,
}: ChatComposerProps) {
  const { t } = useT();
  const form = useRef<HTMLFormElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [projection, setProjection] = useState<PasteDraft>();
  const folded = projection?.full === draft ? projection : undefined;
  const value = folded?.value ?? draft;
  const [expanded, setExpanded] = useState<string>();
  const commit = (
    next: PasteDraft,
    origin: Parameters<typeof onDraft>[1] = "edit",
  ) => {
    setProjection(next.pastes.length ? next : undefined);
    onDraft(next.full, origin);
  };

  // ---- Height: grows with the text unless a manual height was set. ----
  const [manual, setManual] = useState<number | null>(() => {
    try {
      return readComposerHeight(localStorage.getItem(COMPOSER_HEIGHT_KEY));
    } catch {
      return null;
    }
  });
  const [height, setHeight] = useState(COMPOSER_MIN_HEIGHT);
  // The form's width (text wraps differently) and the window's height (cap).
  const [frame, setFrame] = useState("");
  useLayoutEffect(() => {
    void value;
    void frame;
    const ta = inputRef.current;
    if (!ta) return;
    const compact = isMobileViewport();
    const minHeight = composerMinHeight(window.innerWidth);
    const cap = compact
      ? composerMobileHeightCap(viewportHeight())
      : heightCap();
    const { style } = ta;
    let next: number;
    let overflow = "auto";
    if (!compact && manual !== null) {
      // Native overflow shows a scrollbar only when the fixed box needs it.
      next = Math.min(manual, cap);
    } else {
      // scrollHeight includes the box itself. At the floor that is exactly
      // what we want; only a taller box can mask a shrink after a deletion.
      if (style.height && style.height !== `${minHeight}px`)
        style.height = "auto";
      const natural = ta.scrollHeight;
      next = Math.min(Math.max(natural, minHeight), cap);
      if (natural <= next) overflow = "hidden";
    }
    if (style.height !== `${next}px`) {
      style.height = `${next}px`;
      setHeight(next);
    }
    if (style.overflowY !== overflow) style.overflowY = overflow;
  }, [value, manual, frame, inputRef]);
  const resized = useRef(onResized);
  resized.current = onResized;
  useEffect(() => {
    const el = form.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let last = el.offsetHeight;
    const measure = () => {
      setFrame(
        `${el.clientWidth}:${viewportHeight()}:${isMobileViewport() ? "m" : "d"}`,
      );
      if (el.offsetHeight === last) return;
      last = el.offsetHeight;
      resized.current?.();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const vv = typeof window === "undefined" ? null : window.visualViewport;
    window.addEventListener("resize", measure);
    vv?.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      vv?.removeEventListener("resize", measure);
    };
  }, []);
  const chooseHeight = (value: number | null, remember: boolean) => {
    const next =
      value === null || value <= COMPOSER_MIN_HEIGHT + 4
        ? null
        : Math.min(Math.round(value), COMPOSER_MAX_HEIGHT);
    setManual(next);
    if (!remember) return;
    try {
      if (next === null) localStorage.removeItem(COMPOSER_HEIGHT_KEY);
      else localStorage.setItem(COMPOSER_HEIGHT_KEY, String(next));
    } catch {
      // The height still applies when storage is unavailable.
    }
  };
  const dragging = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => dragging.current?.(), []);

  // ---- Prompt recall: Up/Down on the first/last visual line. ----
  const recall = useRef(HISTORY_IDLE);
  const recalled = useRef<string | null>(null);
  useEffect(() => {
    // Any other change of the draft ends the walk; its own text is the draft.
    if (draft !== recalled.current) recall.current = HISTORY_IDLE;
  }, [draft]);
  const caretTo = useRef<number | null>(null);
  const [caret, setCaret] = useState(-1);
  useLayoutEffect(() => {
    void value;
    const ta = inputRef.current;
    if (!ta || caretTo.current === null) return;
    ta.setSelectionRange(caretTo.current, caretTo.current);
    setCaret(caretTo.current);
    caretTo.current = null;
  }, [value, inputRef]);
  const show = (text: string, origin: "history" | "restore") => {
    recalled.current = text;
    caretTo.current = text.length;
    onDraft(text, origin);
  };

  // ---- `@` popup: directory browsing or cross-subdirectory fuzzy search. ----
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(-1);
  // Completion is offered for what was typed here: a path the Files pane
  // inserted, a recalled prompt or a message put back to be rewritten opens
  // nothing until it is typed in.
  const [typed, setTyped] = useState<string | null>(null);
  const { location, search: searchFiles } = files;
  const token =
    location && focused && !locked && typed === value
      ? matchAtToken(value, caret)
      : null;
  const query = mentionQuery(token?.query ?? "");
  const open =
    token !== null &&
    token.start !== dismissed &&
    mentionReadable(query.folder);
  const useFuzzySearch = Boolean(
    open &&
      searchFiles &&
      token &&
      token.query.length > 0 &&
      !token.query.endsWith("/") &&
      !token.query.endsWith("\\"),
  );
  const listing = useWorkbench(
    files.client,
    open && !useFuzzySearch && location
      ? { kind: "files", path: query.folder, location }
      : null,
  );
  const [fuzzyState, setFuzzyState] = useState<{
    query: string;
    entries: FileEntry[];
    limited: boolean;
    loading: boolean;
    error?: string;
  }>({ query: "", entries: [], limited: false, loading: false });
  const fuzzyQuery = useFuzzySearch && token ? token.query : "";
  useEffect(() => {
    if (!fuzzyQuery || !searchFiles) {
      setFuzzyState((prev) =>
        prev.query || prev.entries.length || prev.loading || prev.error
          ? { query: "", entries: [], limited: false, loading: false }
          : prev,
      );
      return;
    }
    const abort = new AbortController();
    setFuzzyState((prev) => ({
      ...prev,
      query: fuzzyQuery,
      loading: true,
      error: undefined,
    }));
    const timer = setTimeout(() => {
      void searchFiles(fuzzyQuery, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          setFuzzyState({
            query: fuzzyQuery,
            entries: res.entries,
            limited: res.limited,
            loading: false,
          });
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setFuzzyState({
            query: fuzzyQuery,
            entries: [],
            limited: false,
            loading: false,
            error: "unavailable",
          });
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [fuzzyQuery, searchFiles]);
  const listed = listing.value?.kind === "files" ? listing.value : undefined;
  const entries = useFuzzySearch
    ? fuzzyState.query === fuzzyQuery
      ? fuzzyState.entries
      : []
    : listed
      ? mentionEntries(listed.entries, query.name)
      : [];
  const mentionLoading = useFuzzySearch ? fuzzyState.loading : !listed;
  const mentionError = useFuzzySearch ? fuzzyState.error : listing.error;
  const mentionLimited = useFuzzySearch
    ? fuzzyState.limited
    : !!listed?.limited;
  const [picked, setPicked] = useState(0);
  const tokenKey = token ? `${token.start}:${token.query}` : "";
  useEffect(() => {
    void tokenKey;
    setPicked(0);
    if (!tokenKey) setDismissed(-1);
  }, [tokenKey]);
  const at = Math.min(picked, entries.length - 1);
  const row: FileEntry | undefined = entries[at];
  const rowId = row ? `${listId}-${at}` : undefined;
  useEffect(() => {
    if (rowId)
      document.getElementById(rowId)?.scrollIntoView({ block: "nearest" });
  }, [rowId]);
  const accept = (entry: FileEntry) => {
    if (!token) return;
    const next = applyMention(value, token, caret, entry);
    caretTo.current = next.cursor;
    setTyped(next.text);
    if (folded) commit(editPastes(folded, next.text, next.cursor));
    else onDraft(next.text);
  };

  // ---- `/` popup: explicit Cadence composer directives only. ----
  const [slashDismissed, setSlashDismissed] = useState(-1);
  const slashToken =
    !open && focused && !locked && typed === value
      ? matchSlashToken(value, caret)
      : null;
  const slashCommands = [
    {
      id: "cadence" as const,
      command: "/cadence",
      description: t(
        "Turn on Cadence mode on your next message: agree on a plan before implementation.",
      ),
      visible: !cadence.active,
    },
    {
      id: "cadence-exit" as const,
      command: "/cadence exit",
      description: t("Exit Cadence mode on your next message."),
      visible: cadence.active && !cadence.disabled,
    },
  ].filter(
    (item) =>
      item.visible &&
      (!slashToken?.query ||
        item.command.slice(1).toLowerCase().includes(slashToken.query)),
  );
  const slashOpen =
    slashToken !== null &&
    slashToken.start !== slashDismissed &&
    slashCommands.length > 0;
  const [slashPicked, setSlashPicked] = useState(0);
  const slashKey = slashToken ? `${slashToken.start}:${slashToken.query}` : "";
  useEffect(() => {
    void slashKey;
    setSlashPicked(0);
    if (!slashKey) setSlashDismissed(-1);
  }, [slashKey]);
  const slashAt = Math.min(slashPicked, slashCommands.length - 1);
  const slashRow = slashCommands[slashAt];
  const acceptSlash = (item: (typeof slashCommands)[number]) => {
    if (!slashToken) return;
    const rest = value.slice(caret);
    if (item.id === "cadence") {
      const inserted = "/cadence ";
      const nextText =
        value.slice(0, slashToken.start) + inserted + rest.replace(/^ /, "");
      const nextCursor = slashToken.start + inserted.length;
      caretTo.current = nextCursor;
      setTyped(nextText);
      if (folded) commit(editPastes(folded, nextText, nextCursor));
      else onDraft(nextText);
      return;
    }
    // Toggle Cadence mode off for the next message and clear the typed slash token.
    const nextText = value.slice(0, slashToken.start) + rest.replace(/^ /, "");
    caretTo.current = slashToken.start;
    setTyped(nextText);
    if (folded) commit(editPastes(folded, nextText, slashToken.start));
    else onDraft(nextText);
    if (cadence.active && cadence.armed && !cadence.disabled) cadence.onClick();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (locked || event.nativeEvent.isComposing) return;
    if (open) {
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(token.start);
        return;
      }
      if (row) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          setPicked((at + step + entries.length) % entries.length);
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          accept(row);
          return;
        }
      }
    }
    if (slashOpen && slashToken) {
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashDismissed(slashToken.start);
        return;
      }
      if (slashRow) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          setSlashPicked(
            (slashAt + step + slashCommands.length) % slashCommands.length,
          );
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          acceptSlash(slashRow);
          return;
        }
      }
    }
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const older = event.key === "ArrowUp";
      if (!older && recall.current.index === -1) return;
      const line = caretVisualLineFlags(event.currentTarget);
      if (older ? !line.first : !line.last) return;
      const step = stepHistory(
        loadPromptHistory(historyScope),
        recall.current,
        older ? "older" : "newer",
        draft,
      );
      if (!step) return;
      event.preventDefault();
      recall.current = step.cursor;
      show(step.text, step.cursor.index === -1 ? "restore" : "history");
      return;
    }
    if (event.key === "Escape" && recall.current.index !== -1) {
      event.preventDefault();
      const own = recall.current.draft;
      recall.current = HISTORY_IDLE;
      show(own, "restore");
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      // Touch virtual keyboards lack Shift+Enter: let Enter insert a newline
      // while the circular Send control next to the field submits explicitly.
      if (isTouchOnlyKeyboard()) return;
      event.preventDefault();
      if (event.repeat) return;
      // Into the running reply: Enter steers, Alt+Enter queues behind it.
      if (running && input) {
        if (input.enabled) input.onInput(event.altKey ? "queue" : "steer");
      } else onSend();
    }
  };

  const manualLabel =
    manual === null
      ? t(
          "Message box height: automatic. Drag or use the arrow keys to set it.",
        )
      : t(
          "Message box height: fixed. Double-click or press Home for automatic.",
        );
  return (
    <form
      ref={form}
      className="chat-composer"
      data-flow={flow || undefined}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        onAddImages(Array.from(event.dataTransfer.files));
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (running) return;
        const submitter = (event.nativeEvent as SubmitEvent | undefined)
          ?.submitter;
        // Keyboard activation of Send should not strand focus on a button
        // about to be disabled or replaced by Stop.
        if (canSend && submitter && document.activeElement === submitter)
          inputRef.current?.focus({ preventScroll: true });
        onSend();
      }}
    >
      <input
        type="range"
        className={`composer-resize${manual === null ? "" : " is-manual"}`}
        min={COMPOSER_MIN_HEIGHT}
        max={COMPOSER_MAX_HEIGHT}
        step={STEP}
        value={Math.round(height)}
        aria-label={manualLabel}
        title={manualLabel}
        aria-orientation="vertical"
        aria-valuetext={
          manual === null
            ? t("Automatic")
            : t("{pixels} pixels", { pixels: Math.round(height) })
        }
        onChange={(event) => chooseHeight(Number(event.target.value), true)}
        onKeyDown={(event) => {
          if (event.key !== "Home") return;
          event.preventDefault();
          chooseHeight(null, true);
        }}
        onDoubleClick={() => chooseHeight(null, true)}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.focus();
          dragging.current?.();
          const startY = event.clientY;
          const start =
            inputRef.current?.getBoundingClientRect().height ?? height;
          let next: number | null = null;
          const move = (moved: PointerEvent) => {
            next = Math.min(
              heightCap(),
              Math.max(COMPOSER_MIN_HEIGHT, start + (startY - moved.clientY)),
            );
            chooseHeight(next, false);
          };
          const stop = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", stop);
            window.removeEventListener("pointercancel", stop);
            dragging.current = undefined;
            // A press without a drag changes nothing.
            if (next !== null) chooseHeight(next, true);
          };
          dragging.current = stop;
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", stop, { once: true });
          window.addEventListener("pointercancel", stop, { once: true });
        }}
      />
      <input
        ref={fileInput}
        type="file"
        accept={IMAGE_TYPES.join(",")}
        multiple
        hidden
        disabled={imagesLocked}
        aria-label={t("Add images")}
        onChange={(event) => {
          onAddImages(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}
      />
      {anchor}
      {images.length > 0 && (
        <div className="chat-images">
          {images.map((file) => (
            <DraftImage
              key={imageKey(file)}
              file={file}
              disabled={imagesLocked}
              remove={() => onRemoveImage(file)}
            />
          ))}
        </div>
      )}
      {folded && (
        <div className="composer-pastes">
          {folded.pastes.map((p) => {
            const label = t("Pasted text {index} · {count} characters", {
              index: p.label,
              count: p.characters,
            });
            return (
              <div key={p.label}>
                <button
                  type="button"
                  className="ghost"
                  aria-expanded={expanded === p.label}
                  onClick={() =>
                    setExpanded(expanded === p.label ? undefined : p.label)
                  }
                >
                  {label}
                </button>
                <button
                  type="button"
                  className="ghost icon"
                  aria-label={t("Remove pasted text {index}", {
                    index: p.label,
                  })}
                  disabled={locked}
                  onClick={() => {
                    setExpanded(undefined);
                    caretTo.current = p.at;
                    commit(
                      editPastes(
                        folded,
                        value.slice(0, p.at) + value.slice(p.at + 1),
                        p.at,
                      ),
                    );
                    inputRef.current?.focus();
                  }}
                >
                  <FiX aria-hidden="true" />
                </button>
                {expanded === p.label && (
                  <textarea
                    aria-label={label}
                    readOnly={locked}
                    rows={6}
                    value={p.body}
                    onInput={(event) => {
                      const body = event.currentTarget.value;
                      const pastes = folded.pastes.map((item) =>
                        item === p ? { ...item, ...pasteBody(body) } : item,
                      );
                      commit({
                        value,
                        pastes,
                        full: expandRange(value, pastes),
                      });
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
      {status && (
        <p className="composer-status" role="status">
          {status}
        </p>
      )}
      <span className="visually-hidden" role="status">
        {announcement}
      </span>
      {open && (
        <div
          className="mention-menu"
          id={listId}
          role="listbox"
          aria-label={t("Files to reference")}
          // Choosing a row must not take the caret out of the message.
          onMouseDown={(event) => event.preventDefault()}
        >
          <div className="mention-list">
            <div className="mention-menu-hint">
              <span className="mention-menu-folder">
                {useFuzzySearch
                  ? t("Matching files across folders")
                  : query.folder
                    ? `@${query.folder}`
                    : t("Files in the conversation folder")}
              </span>
              <span>{t("Enter inserts the path · Esc closes")}</span>
            </div>
            {mentionError ? (
              <p className="mention-menu-note" role="alert">
                {describeError(t, mentionError)}
              </p>
            ) : mentionLoading ? (
              <p className="mention-menu-note">{t("Reading files…")}</p>
            ) : entries.length === 0 ? (
              <p className="mention-menu-note">{t("No matching files")}</p>
            ) : null}
            {entries.map((entry, index) => (
              <button
                type="button"
                role="option"
                key={entry.path}
                id={`${listId}-${index}`}
                className={`mention-item${entry === row ? " active" : ""}`}
                aria-selected={entry === row}
                tabIndex={-1}
                title={entry.path}
                onMouseEnter={() => setPicked(index)}
                onClick={() => accept(entry)}
              >
                {entry.directory ? (
                  <FiFolder aria-hidden="true" />
                ) : (
                  <FiFile aria-hidden="true" />
                )}
                <span className="mention-name">{entry.name}</span>
                {entry.path !== entry.name && (
                  <span className="mention-path">{entry.path}</span>
                )}
              </button>
            ))}
            {mentionLimited && (
              <p className="mention-menu-note">
                {t("Bounded listing; narrow the directory to see more.")}
              </p>
            )}
          </div>
        </div>
      )}
      {slashOpen && (
        <div
          className="mention-menu slash-menu"
          role="listbox"
          aria-label={t("Composer commands")}
          onMouseDown={(event) => event.preventDefault()}
        >
          <div className="mention-list">
            <div className="mention-menu-hint">
              <span className="mention-menu-folder">
                {t("Cadence commands")}
              </span>
              <span>{t("Enter or Tab applies · Esc closes")}</span>
            </div>
            {slashCommands.map((item, index) => (
              <button
                type="button"
                role="option"
                key={item.id}
                className={`mention-item${item === slashRow ? " active" : ""}`}
                aria-selected={item === slashRow}
                tabIndex={-1}
                onMouseEnter={() => setSlashPicked(index)}
                onClick={() => acceptSlash(item)}
              >
                <FiTerminal aria-hidden="true" />
                <span className="mention-name">{item.command}</span>
                <span className="mention-path">{item.description}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <textarea
        ref={inputRef}
        // A pending Send freezes its exact draft, but must not blur the
        // focused editor while the very same form moves to its reading dock.
        disabled={locked && !focused}
        readOnly={locked && focused}
        aria-label={t("Message")}
        aria-description={status ?? announcement}
        aria-autocomplete={location ? "list" : undefined}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? rowId : undefined}
        value={value}
        placeholder={t("Message")}
        rows={1}
        onInput={(event) => {
          const { inputType, data } = event.nativeEvent as InputEvent;
          const { value, selectionStart } = event.currentTarget;
          const restored =
            inputType === "historyUndo" || inputType === "historyRedo";
          // An input can replace even identical text. Use what the browser
          // inserted, not a value diff, to identify a fully re-entered draft.
          const replaced =
            inputType?.startsWith("insert") && data?.trim() === value.trim();
          setCaret(selectionStart);
          setTyped(restored ? null : value);
          const origin = restored
            ? "native-history"
            : replaced
              ? "replace"
              : "edit";
          if (folded && !replaced)
            commit(editPastes(folded, value, selectionStart), origin);
          else {
            setProjection(undefined);
            onDraft(value, origin);
          }
        }}
        onSelect={(event) => {
          const { selectionStart, selectionEnd } = event.currentTarget;
          setCaret(selectionStart === selectionEnd ? selectionStart : -1);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onCopy={(event) => {
          if (!folded) return;
          const { selectionStart, selectionEnd } = event.currentTarget;
          if (selectionStart === selectionEnd) return;
          event.clipboardData.setData(
            "text/plain",
            expandRange(value, folded.pastes, selectionStart, selectionEnd),
          );
          event.preventDefault();
        }}
        onCut={(event) => {
          if (!folded || locked) return;
          const { selectionStart: start, selectionEnd: end } =
            event.currentTarget;
          if (start === end) return;
          event.clipboardData.setData(
            "text/plain",
            expandRange(value, folded.pastes, start, end),
          );
          event.preventDefault();
          caretTo.current = start;
          commit(
            editPastes(folded, value.slice(0, start) + value.slice(end), start),
          );
        }}
        onPaste={(event) => {
          if (locked) return;
          const pasted = Array.from(event.clipboardData.files).filter((f) =>
            f.type.startsWith("image/"),
          );
          if (pasted.length) {
            event.preventDefault();
            onAddImages(pasted);
            return;
          }
          const body = event.clipboardData
            .getData?.("text/plain")
            ?.replace(/\r\n?/g, "\n");
          if (!body) return;
          const { selectionStart: start, selectionEnd: end } =
            event.currentTarget;
          const next = foldPaste(value, folded?.pastes ?? [], start, end, body);
          if (!next) return;
          event.preventDefault();
          setExpanded(undefined);
          setTyped(null);
          caretTo.current = start + 1;
          commit(next);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="composer-toolbar">
        <button
          type="button"
          className="ghost icon composer-attach"
          disabled={imagesLocked}
          aria-label={t("Add images")}
          title={imageLockReason ?? t("Add images")}
          aria-description={imageLockReason}
          onClick={() => fileInput.current?.click()}
        >
          <FiImage aria-hidden="true" />
        </button>
        <ModelPicker {...model} />
        <span className="composer-hint">
          {running && input?.enabled ? hint : null}
        </span>
        <CadenceModeButton {...cadence} />
        <span className="composer-mobile-sep" aria-hidden="true" />
        <div className="composer-toolbar composer-delivery">
          {running && input?.enabled && (
            <span className="composer-split">
              <button
                type="button"
                className="composer-queue"
                aria-label={t("Queue behind this reply")}
                title={t("Queue: sent when this reply ends (Alt+Enter)")}
                onClick={() => input.onInput("queue")}
              >
                <FiList aria-hidden="true" />
              </button>
              <button
                type="button"
                className="composer-steer"
                aria-label={t("Steer this reply")}
                title={t("Steer: read at the model's next step (Enter)")}
                onClick={() => input.onInput("steer")}
              >
                <FiArrowUp aria-hidden="true" />
              </button>
            </span>
          )}
          {running ? (
            <button
              type="button"
              className="danger"
              aria-label={t("Stop response")}
              title={(!canStop && stopBlocked) || t("Stop response")}
              disabled={!canStop}
              onClick={onStop}
            >
              <FiSquare aria-hidden="true" />
            </button>
          ) : (
            <button
              aria-label={t("Send")}
              title={(!canSend && status) || hint || t("Send")}
              onMouseDown={(event) => {
                if (document.activeElement === inputRef.current)
                  event.preventDefault();
              }}
              type="submit"
              className="primary"
              disabled={!canSend}
            >
              <FiArrowUp aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
