/* Adapted from pi-web-ui web/src/components/ChatInput.tsx @ b627452c: the
 * composer's auto-growing text area with a remembered manual height, prompt
 * recall on Up/Down and the `@` popup. MIT (c) 2026 xing-shuyin.
 * Cadence: the composer holds no message state of its own. The conversation
 * owns the draft, the images and Send; this component only edits the draft,
 * and nothing here sends except the Send control and Ctrl/Cmd+Enter. The height handle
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
  FiArrowDown,
  FiArrowUp,
  FiFolder,
  FiList,
  FiPlus,
  FiSquare,
} from "react-icons/fi";
import { IMAGE_TYPES } from "../../../../src/image-content.ts";
import type { ConversationLocation } from "../../../../src/service/contracts/models.ts";
import type { FileEntry } from "../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import { requestNotificationPermission } from "../../client/notification-permission";
import type { WorkspaceGit } from "../../client/use-workspace-git";
import { caretVisualLineFlags } from "../../composer/caret-visual-line";
import {
  editPastes,
  expandRange,
  foldPaste,
  type PasteDraft,
} from "../../composer/pasted-text";
import {
  HISTORY_IDLE,
  loadPromptHistory,
  stepHistory,
} from "../../composer/prompt-history";
import { useT } from "../../i18n/locale";
import { ModelPicker } from "../actions/ModelPicker";
import { formatShortcutHint, isComposingEvent } from "../ui/keyboard";
import { CadenceModeButton } from "./CadenceModeButton";
import { DraftImage } from "./ChatImages";
import {
  ComposerMentionMenu,
  ComposerPastePills,
  ComposerSlashMenu,
} from "./composer/ComposerPopups";
import {
  COMPOSER_HEIGHT_KEY,
  COMPOSER_HEIGHT_STEP,
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  COMPOSER_MOBILE_MAX_HEIGHT,
  COMPOSER_MOBILE_MIN_HEIGHT,
  composerHeightCap,
  composerMinHeight,
  composerMobileHeightCap,
  readComposerHeight,
  useComposerHeight,
} from "./composer/use-composer-height";
import { useComposerMenus } from "./composer/use-composer-menus";
import { WorkspaceGitChip } from "./WorkspaceGitChip";

export {
  COMPOSER_HEIGHT_KEY,
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  COMPOSER_MOBILE_MAX_HEIGHT,
  COMPOSER_MOBILE_MIN_HEIGHT,
  composerHeightCap,
  composerMinHeight,
  composerMobileHeightCap,
  readComposerHeight,
};

export interface ChatComposerProps {
  reading?: { latest(): void; unread: boolean; focusRequest: number };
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
  /** Active background workflow cancellation shown in place of Send when the
   * draft is empty and no chat turn is streaming. Typing restores Send. */
  workflowStop?: {
    busy: boolean;
    canStop: boolean;
    onStop(): void;
  };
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
  /** High-frequency workspace context beside the controls. */
  workspace?: {
    folderName?: string;
    folderPrefix?: string;
    folderSeparator?: string;
    folderTitle?: string;
    onOpenFolder?(): void;
    git?: WorkspaceGit;
    costUsd?: number;
  };
}

export function ChatComposer({
  reading,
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
  workflowStop,
  canSend,
  onSend,
  input,
  historyScope,
  files,
  onResized,
  workspace,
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

  const { manual, height, chooseHeight, onResizePointerDown } =
    useComposerHeight({ form, inputRef, value, onResized });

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

  // Completion is offered for what was typed here: a path the Files pane
  // inserted, a recalled prompt or a message put back to be rewritten opens
  // nothing until it is typed in.
  const [focused, setFocused] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const { mention, slash } = useComposerMenus({
    listId,
    value,
    caret,
    focused,
    locked,
    typed,
    setTyped,
    caretTo,
    folded,
    commit,
    onDraft,
    cadence,
    files,
  });

  // Focus can persist after Send. Reopen on deliberate input, not a stream update.
  const [editing, setEditing] = useState(false);
  const [composing, setComposing] = useState(false);
  const ticket = reading?.focusRequest;
  const focusTicket = useRef(ticket);
  useLayoutEffect(() => {
    if (ticket === undefined) setEditing(false);
    else if (
      focusTicket.current !== undefined &&
      focusTicket.current !== ticket
    )
      setEditing(true);
    focusTicket.current = ticket;
  }, [ticket]);
  const compact =
    reading &&
    !editing &&
    !composing &&
    !draft &&
    !images.length &&
    !anchor &&
    !status &&
    !locked &&
    !model.open &&
    !mention.open &&
    !slash.open;
  const send = () => {
    if (canSend) requestNotificationPermission();
    onSend();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (locked || isComposingEvent(event)) return;
    if (mention.open) {
      if (event.key === "Escape") {
        event.preventDefault();
        mention.dismiss();
        return;
      }
      // A pending or empty file list must not turn completion into Send or Steer.
      if (event.key === "Enter") {
        if (event.shiftKey) return;
        event.preventDefault();
        if (mention.row && !event.repeat) mention.accept(mention.row);
        return;
      }
      if (mention.row) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          mention.setPicked(
            (mention.at + step + mention.entries.length) %
              mention.entries.length,
          );
          return;
        }
        if (event.key === "Tab" && !event.shiftKey) {
          event.preventDefault();
          mention.accept(mention.row);
          return;
        }
      }
    }
    if (slash.open && slash.token) {
      if (event.key === "Escape") {
        event.preventDefault();
        slash.dismiss();
        return;
      }
      if (slash.row) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          slash.setPicked(
            (slash.at + step + slash.commands.length) % slash.commands.length,
          );
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          slash.accept(slash.row);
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
      const submitMod = (event.ctrlKey || event.metaKey) && !event.altKey;
      const queueMod = event.altKey && !event.ctrlKey && !event.metaKey;
      // Into the running reply: Ctrl/Cmd+Enter steers, Alt+Enter queues behind it.
      if (running && input) {
        if (!submitMod && !queueMod) return;
        event.preventDefault();
        if (event.repeat) return;
        if (input.enabled) input.onInput(queueMod ? "queue" : "steer");
        return;
      }
      // Plain Enter inserts a newline; Ctrl/Cmd+Enter sends.
      if (!submitMod) return;
      event.preventDefault();
      if (event.repeat) return;
      send();
    }
  };

  const sendShortcut = formatShortcutHint("Mod+Enter");
  const queueShortcut = formatShortcutHint("Alt+Enter");
  const keyboardHint = running
    ? input?.enabled && hint
    : !locked &&
      !mention.open &&
      !slash.open &&
      !composing &&
      t("{keys} to send · Enter for a new line", { keys: sendShortcut });
  const placeholder = compact
    ? t("Continue conversation…")
    : cadence.known && cadence.armed
      ? t("Describe your goal…")
      : t("What would you like to do?");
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
      data-compact={compact || undefined}
      onFocusCapture={(event) => {
        if (!compact && event.target.tagName !== "TEXTAREA") setEditing(true);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setEditing(false);
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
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
        send();
      }}
    >
      <input
        type="range"
        className={`composer-resize${manual === null ? "" : " is-manual"}`}
        min={COMPOSER_MIN_HEIGHT}
        max={COMPOSER_MAX_HEIGHT}
        step={COMPOSER_HEIGHT_STEP}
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
        onPointerDown={onResizePointerDown}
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
        <ComposerPastePills
          folded={folded}
          value={value}
          locked={locked}
          expanded={expanded}
          setExpanded={setExpanded}
          caretTo={caretTo}
          commit={commit}
          inputRef={inputRef}
        />
      )}
      {status && (
        <p className="composer-status" role="status">
          {status}
        </p>
      )}
      <span className="visually-hidden" role="status">
        {announcement}
      </span>
      {mention.open && (
        <ComposerMentionMenu
          listId={listId}
          useFuzzySearch={mention.useFuzzySearch}
          folder={mention.query.folder}
          error={mention.error}
          loading={mention.loading}
          limited={mention.limited}
          entries={mention.entries}
          activeRow={mention.row}
          onHover={mention.setPicked}
          onAccept={mention.accept}
        />
      )}
      {slash.open && (
        <ComposerSlashMenu
          listId={slash.listId}
          commands={slash.commands}
          activeRow={slash.row}
          onHover={slash.setPicked}
          onAccept={slash.accept}
        />
      )}
      <textarea
        ref={inputRef}
        // A pending Send freezes its exact draft, but must not blur the
        // focused editor while the very same form moves to its reading dock.
        disabled={locked && !focused}
        readOnly={locked && focused}
        aria-label={t("Message")}
        aria-description={status ?? announcement}
        aria-autocomplete={files.location || slash.open ? "list" : undefined}
        aria-controls={
          mention.open ? listId : slash.open ? slash.listId : undefined
        }
        aria-activedescendant={
          mention.open ? mention.rowId : slash.open ? slash.rowId : undefined
        }
        value={value}
        placeholder={placeholder}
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
        onPointerDown={() => {
          if (compact) setEditing(true);
        }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onFocus={() => {
          setFocused(true);
          if (reading) setEditing(true);
        }}
        onBlur={() => {
          setFocused(false);
          setComposing(false);
        }}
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
          <FiPlus aria-hidden="true" />
        </button>
        <ModelPicker {...model} />
        {workspace?.folderName && (
          <button
            type="button"
            className="ghost composer-folder"
            title={workspace.folderTitle ?? workspace.folderName}
            aria-label={t("Workspace folder: {path}", {
              path: workspace.folderTitle ?? workspace.folderName,
            })}
            disabled={!workspace.onOpenFolder}
            onClick={workspace.onOpenFolder}
          >
            <FiFolder aria-hidden="true" />
            {workspace.folderPrefix && (
              <span className="composer-folder-prefix">
                {workspace.folderPrefix}
                {workspace.folderSeparator}
              </span>
            )}
            <span>{workspace.folderName}</span>
          </button>
        )}
        <WorkspaceGitChip git={workspace?.git} />
        <span className="composer-hint">
          {keyboardHint && <span>{keyboardHint}</span>}
        </span>
        <CadenceModeButton {...cadence} />
        {workspace?.costUsd !== undefined && workspace.costUsd > 0 && (
          <output
            className="composer-cost"
            title={t("Session cost")}
            aria-label={t("Session cost: {cost}", {
              cost: `$${workspace.costUsd.toFixed(2)}`,
            })}
          >
            {`$${workspace.costUsd.toFixed(2)}`}
          </output>
        )}
        <span className="composer-mobile-sep" aria-hidden="true" />
        <div className="composer-toolbar composer-delivery">
          {compact && reading && (
            <button
              type="button"
              className="ghost icon island-latest"
              data-unread={reading.unread || undefined}
              aria-label={
                running
                  ? t("Latest messages · Replying")
                  : reading.unread
                    ? t("Latest messages · New reply")
                    : t("Latest messages")
              }
              onClick={reading.latest}
            >
              <FiArrowDown aria-hidden="true" />
            </button>
          )}
          {running && input?.enabled && (
            <span className="composer-split">
              <button
                type="button"
                className="composer-queue"
                aria-label={t("Queue behind this reply")}
                title={t("Queue: sent when this reply ends ({keys})", {
                  keys: queueShortcut,
                })}
                onClick={() => input.onInput("queue")}
              >
                <FiList aria-hidden="true" />
              </button>
              <button
                type="button"
                className="composer-steer"
                aria-label={t("Steer this reply")}
                title={t("Steer: read at the model's next step ({keys})", {
                  keys: sendShortcut,
                })}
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
              aria-description={!canStop ? stopBlocked : undefined}
              disabled={!canStop}
              onClick={onStop}
            >
              <FiSquare aria-hidden="true" />
            </button>
          ) : workflowStop ? (
            <button
              type="button"
              className="danger composer-workflow-stop"
              aria-label={t("Cancel workflow — request stop")}
              title={
                workflowStop.busy
                  ? t("Stopping…")
                  : (!workflowStop.canStop && stopBlocked) ||
                    t("Cancel workflow — request stop")
              }
              aria-description={!workflowStop.canStop ? stopBlocked : undefined}
              disabled={workflowStop.busy || !workflowStop.canStop}
              onClick={workflowStop.onStop}
            >
              <FiSquare aria-hidden="true" />
            </button>
          ) : (
            <button
              aria-label={t("Send")}
              title={
                (!canSend && status) ||
                hint ||
                t("Send ({keys})", { keys: sendShortcut })
              }
              aria-description={!canSend ? (status ?? announcement) : undefined}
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
