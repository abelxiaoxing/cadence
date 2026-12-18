/** Presentational model catalog listbox and status notes renderers for
 * `ModelPicker` (pure render functions so element-tree probes and React keep
 * a flat popover tree with zero extra wrapper fibers). */
import type { RefObject } from "react";
import { FiCheck, FiChevronDown } from "react-icons/fi";
import type { Translator } from "../../i18n/locale";
import type { ModelCandidate, ModelSelector } from "../../types";
import {
  entryKey,
  hasThinkingChoices,
  LEVEL_LABELS,
  type Level,
  MODEL_ERRORS,
  type ModelCatalogView,
  nearestLevel,
  sameModel,
} from "./model-picker-helpers";

export function renderModelPickerList({
  t,
  listRef,
  loading,
  catalog,
  trimmedFilter,
  recentEntries,
  groups,
  current,
  activeExpandedKey,
  selectionEnabled,
  pending,
  locked,
  switchingChoice,
  onChoose,
  onOptionClick,
}: {
  t: Translator["t"];
  listRef: RefObject<HTMLDivElement | null>;
  loading: boolean;
  catalog?: ModelCatalogView;
  trimmedFilter: string;
  recentEntries: readonly ModelCandidate[];
  groups: readonly [string, readonly ModelCandidate[]][];
  current: ModelSelector | null;
  activeExpandedKey: string | null;
  selectionEnabled: boolean;
  pending: boolean;
  locked: boolean;
  switchingChoice: string | null;
  onChoose(entry: ModelCandidate, level: Level): void;
  onOptionClick(entry: ModelCandidate, isExpanded: boolean): void;
}) {
  return (
    <div
      className="model-list"
      role="listbox"
      aria-label={t("Models")}
      ref={listRef}
    >
      {loading && (
        <p className="model-empty" role="status">
          {t("Reading models…")}
        </p>
      )}
      {recentEntries.length > 0 && (
        <fieldset className="model-group model-group-recent">
          <legend className="model-group-label">{t("Recent")}</legend>
          {recentEntries.map((entry) => {
            const key = entryKey(entry);
            const isCurrent = sameModel(entry, current);
            return (
              <div
                key={`recent:${key}`}
                className={`model-item${isCurrent ? " current" : ""}`}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={isCurrent}
                  className="model-option"
                  disabled={!selectionEnabled || pending || locked}
                  title={`${entry.provider}/${entry.model}${entry.api ? ` · ${entry.api}` : ""}`}
                  onClick={() =>
                    onChoose(
                      entry,
                      nearestLevel(entry, current?.thinking ?? "medium"),
                    )
                  }
                >
                  <span className="model-option-name">{entry.model}</span>
                  <span className="model-option-note">{entry.provider}</span>
                  {isCurrent && (
                    <FiCheck
                      className="model-option-check"
                      aria-hidden="true"
                    />
                  )}
                </button>
              </div>
            );
          })}
        </fieldset>
      )}
      {groups.map(([provider, entries]) => (
        <fieldset key={provider} className="model-group">
          <legend className="model-group-label">{provider}</legend>
          {entries.map((entry) => {
            const key = entryKey(entry);
            const usable = entry.eligibility === "candidate";
            const isCurrent = sameModel(entry, current);
            const canThink = hasThinkingChoices(entry);
            const isExpanded = canThink && activeExpandedKey === key;
            return (
              <div
                key={key}
                className={`model-item${isCurrent ? " current" : ""}${isExpanded ? " expanded" : ""}`}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={isCurrent}
                  aria-busy={
                    switchingChoice?.startsWith(`${key}:`) || undefined
                  }
                  className="model-option"
                  disabled={!selectionEnabled || !usable || pending || locked}
                  title={`${entry.provider}/${entry.model}${entry.api ? ` · ${entry.api}` : ""}`}
                  onClick={() => onOptionClick(entry, isExpanded)}
                >
                  <span className="model-option-name">{entry.model}</span>
                  {!usable && (
                    <span className="model-option-note">
                      {entry.eligibility === "auth-unavailable"
                        ? t("Credentials unavailable")
                        : t("Not supported")}
                    </span>
                  )}
                  {isCurrent ? (
                    <FiCheck
                      className="model-option-check"
                      aria-hidden="true"
                    />
                  ) : (
                    usable &&
                    canThink && (
                      <FiChevronDown
                        className={`model-option-chevron${isExpanded ? " open" : ""}`}
                        aria-hidden="true"
                      />
                    )
                  )}
                </button>
                {isExpanded && (
                  <fieldset
                    className="model-thinking"
                    aria-label={t("Thinking")}
                  >
                    <span className="model-thinking-label" aria-hidden="true">
                      {t("Thinking")}
                    </span>
                    {entry.thinking.map((level) => (
                      <button
                        key={level.level}
                        type="button"
                        aria-label={t("Thinking level: {level}", {
                          level: t(LEVEL_LABELS[level.level]),
                        })}
                        aria-pressed={
                          isCurrent && current?.thinking === level.level
                        }
                        aria-busy={
                          switchingChoice === `${key}:${level.level}` ||
                          undefined
                        }
                        disabled={
                          !selectionEnabled ||
                          !usable ||
                          !level.selectable ||
                          pending ||
                          locked
                        }
                        onClick={() => onChoose(entry, level.level)}
                      >
                        {t(LEVEL_LABELS[level.level])}
                      </button>
                    ))}
                  </fieldset>
                )}
              </div>
            );
          })}
        </fieldset>
      ))}
      {trimmedFilter && groups.length === 0 && (
        <p className="model-empty">{t("No matching models")}</p>
      )}
      {!trimmedFilter &&
        catalog?.status === "complete" &&
        groups.length === 0 && (
          <p className="model-empty">
            {t(
              "No models are configured; add a provider to Pi's models.json or auth.json, then reopen the picker.",
            )}
          </p>
        )}
    </div>
  );
}

export function renderModelPickerNotes({
  t,
  locked,
  lockReason,
  catalog,
  hasReadError,
  catalogError,
  reread,
  error,
  pending,
}: {
  t: Translator["t"];
  locked: boolean;
  lockReason?: string;
  catalog?: ModelCatalogView;
  hasReadError: boolean;
  catalogError?: string;
  reread(force?: boolean): void;
  error: string;
  pending: boolean;
}) {
  const hasNotes =
    locked ||
    catalog?.status === "capacity" ||
    !!catalog?.withheld ||
    hasReadError ||
    !!error ||
    pending;
  if (!hasNotes) return null;
  return (
    <div className="model-popover-notes">
      {locked && (
        <p>
          {lockReason ?? t("Switch models after the current reply finishes.")}
        </p>
      )}
      {catalog?.status === "capacity" && (
        <p role="alert">
          {t(
            "Too many models are configured to list; none can be chosen here.",
          )}
        </p>
      )}
      {!!catalog?.withheld && (
        <p role="alert">
          {t(
            catalog.withheld === 1
              ? "{count} model not shown: its provider or model ID contains a credential value or control characters. Change that value or ID, then reopen the picker."
              : "{count} models not shown: their provider or model IDs contain a credential value or control characters. Change those values or IDs, then reopen the picker.",
            { count: catalog.withheld },
          )}
        </p>
      )}
      {hasReadError && (
        <p role="alert">
          {t("The model list could not be read ({code}).", {
            code: catalogError ?? "",
          })}{" "}
          <button type="button" className="link" onClick={() => reread(true)}>
            {t("Read again")}
          </button>
        </p>
      )}
      {error && (
        <p role="alert">
          {MODEL_ERRORS[error]
            ? t(MODEL_ERRORS[error])
            : t("The model was not changed ({code}).", {
                code: error,
              })}
        </p>
      )}
      {pending && <p role="status">{t("Switching model…")}</p>}
    </div>
  );
}
