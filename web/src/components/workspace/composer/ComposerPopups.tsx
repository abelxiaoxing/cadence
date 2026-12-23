/** Presentational popups and folded-paste controls for `ChatComposer`. */
import type { RefObject } from "react";
import { FiFile, FiFolder, FiTerminal, FiX } from "react-icons/fi";
import type { FileEntry } from "../../../../../src/service/contracts/workbench.ts";
import {
  editPastes,
  expandRange,
  type PasteDraft,
  pasteBody,
} from "../../../composer/pasted-text";
import { describeError, useT } from "../../../i18n/locale";
import type { ComposerSlashCommand } from "./use-composer-menus";

export function ComposerPastePills({
  folded,
  value,
  locked,
  expanded,
  setExpanded,
  caretTo,
  commit,
  inputRef,
}: {
  folded: PasteDraft;
  value: string;
  locked: boolean;
  expanded?: string;
  setExpanded(label?: string): void;
  caretTo: RefObject<number | null>;
  commit(next: PasteDraft): void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useT();
  return (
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
  );
}

export function ComposerMentionMenu({
  listId,
  useFuzzySearch,
  folder,
  error,
  loading,
  limited,
  entries,
  activeRow,
  onHover,
  onAccept,
}: {
  listId: string;
  useFuzzySearch: boolean;
  folder: string;
  error?: string;
  loading: boolean;
  limited: boolean;
  entries: readonly FileEntry[];
  activeRow?: FileEntry;
  onHover(index: number): void;
  onAccept(entry: FileEntry): void;
}) {
  const { t } = useT();
  return (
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
              : folder
                ? `@${folder}`
                : t("Files in the conversation folder")}
          </span>
          <span>{t("Enter inserts the path · Esc closes")}</span>
        </div>
        {error ? (
          <p className="mention-menu-note" role="alert">
            {describeError(t, error)}
          </p>
        ) : loading ? (
          <p className="mention-menu-note quiet-loading" role="status">
            <span className="working-spin" aria-hidden="true" />
            <span className="visually-hidden">{t("Reading files…")}</span>
          </p>
        ) : entries.length === 0 ? (
          <p className="mention-menu-note">{t("No matching files")}</p>
        ) : null}
        {entries.map((entry, index) => (
          <button
            type="button"
            role="option"
            key={entry.path}
            id={`${listId}-${index}`}
            className={`mention-item${entry === activeRow ? " active" : ""}`}
            aria-selected={entry === activeRow}
            tabIndex={-1}
            title={entry.path}
            onMouseEnter={() => onHover(index)}
            onClick={() => onAccept(entry)}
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
        {limited && (
          <p className="mention-menu-note">
            {t("Bounded listing; narrow the directory to see more.")}
          </p>
        )}
      </div>
    </div>
  );
}

export function ComposerSlashMenu({
  listId,
  commands,
  activeRow,
  onHover,
  onAccept,
}: {
  listId: string;
  commands: readonly ComposerSlashCommand[];
  activeRow?: ComposerSlashCommand;
  onHover(index: number): void;
  onAccept(item: ComposerSlashCommand): void;
}) {
  const { t } = useT();
  return (
    <div
      className="mention-menu slash-menu"
      id={listId}
      role="listbox"
      aria-label={t("Composer commands")}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="mention-list">
        <div className="mention-menu-hint">
          <span className="mention-menu-folder">{t("Cadence commands")}</span>
          <span>{t("Enter or Tab applies · Esc closes")}</span>
        </div>
        {commands.map((item, index) => (
          <button
            type="button"
            role="option"
            key={item.id}
            id={`${listId}-${index}`}
            className={`mention-item${item === activeRow ? " active" : ""}`}
            aria-selected={item === activeRow}
            tabIndex={-1}
            onMouseEnter={() => onHover(index)}
            onClick={() => onAccept(item)}
          >
            <FiTerminal aria-hidden="true" />
            <span className="mention-name">{item.command}</span>
            <span className="mention-path">{item.description}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
