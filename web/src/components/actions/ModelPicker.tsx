/** Composer model control: the current owner model on the button, a provider-
 * grouped list with inline expandable thinking levels in an anchored panel.
 * One click on a model without extra thinking levels or on a thinking chip is
 * one explicit choice; a saved preference is only displayed here, and Send
 * alone installs it. Nothing here probes a provider or starts work. */
import {
  type FocusEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FiChevronDown,
  FiCpu,
  FiRefreshCw,
  FiSearch,
  FiSliders,
  FiX,
} from "react-icons/fi";
import { decodeModelSelector } from "../../../../src/service-contract.ts";
import { isComposingEvent } from "../../app/use-app-shortcuts";
import type {
  ModelAvailability,
  ModelCatalogRead,
} from "../../client/use-model-catalog";
import { useT } from "../../i18n/locale";
import { DRAWER_BREAKPOINT } from "../../layout/workspace-layout";
import type {
  ModelCandidate,
  ModelCatalog,
  ModelSelector,
  ServiceClient,
} from "../../types";
import { containTab, useTabPanel } from "../ui/dialog-keyboard";
import {
  renderModelPickerList,
  renderModelPickerNotes,
} from "./ModelPickerList";
import {
  entryKey,
  favoriteKey,
  groupCatalogModels,
  hasThinkingChoices,
  LEVEL_LABELS,
  type Level,
  MODEL_ERRORS,
  nearestLevel,
  readRecentModelKeys,
  rememberRecentModelKey,
  sameModel,
  sameSelector,
} from "./model-picker-helpers";

export { nearestLevel };

/** Short button text for a selection. */
export function useModelLabel() {
  const { t } = useT();
  return useCallback(
    (model: ModelSelector) =>
      `${model.model} · ${t(LEVEL_LABELS[model.thinking])}`,
    [t],
  );
}

export function ModelPicker({
  client,
  availability,
  read,
  lastModel,
  draftModel,
  pendingModel,
  onPreviewChoice,
  locked,
  lockReason,
  open: controlledOpen,
  openSignal = 0,
  closeSignal = 0,
  onOpenChange,
  onChanged,
  onChosen,
  awaitingSend = false,
  favoriteModels,
  onOpenSettings,
}: {
  client?: Pick<ServiceClient, "chooseModel">;
  availability: ModelAvailability;
  read: ModelCatalogRead;
  /** Retained conversation preference only; never a verified/installed choice. */
  lastModel?: ModelSelector | null;
  /** Local intent, not an installed owner selection. */
  draftModel?: ModelSelector | null;
  /** Purely visual placeholder from the same owner during a brief initial switch; never selectable or authoritative. */
  pendingModel?: ModelSelector | null;
  onPreviewChoice?(choice: ModelSelector): void;
  /** This conversation's reply is live; the owner refuses a change now. */
  locked: boolean;
  lockReason?: string;
  /** Omit to manage popover visibility locally without re-rendering parent workspaces. */
  open?: boolean;
  /** Monotonic signal to open an uncontrolled popover programmatically. */
  openSignal?: number;
  /** Monotonic signal to close an uncontrolled popover programmatically. */
  closeSignal?: number;
  onOpenChange(open: boolean, reason?: "chosen"): void;
  /** An installed choice changed the owner or conversation configuration. */
  onChanged(version?: ModelCatalog["version"]): void;
  /** The panel closed on an installed choice. */
  onChosen?(choice: ModelSelector): void;
  /** A Send is waiting for this choice and continues after it. */
  awaitingSend?: boolean;
  /** Optional fallback favorite keys when Pi has no `enabledModels` scope. */
  favoriteModels?: readonly string[];
  /** Open Cadence's dedicated model & role settings dialog. */
  onOpenSettings?(): void;
}) {
  const { t } = useT();
  const label = useModelLabel();
  const ready = availability.status === "ready";
  const preview = read.preview;
  const browsable =
    ready || !!preview || (read.loading && availability.status !== "preparing");
  const epoch = ready ? availability.epoch : null;
  const attachment = ready ? availability.attachmentVersion : null;
  const { error: catalogError, loading, refreshing = false, reread } = read;
  const liveCatalog = ready ? read.catalog : undefined;
  const catalog = liveCatalog ?? preview;
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [mobileSheet, setMobileSheet] = useState(false);
  const lastOpenSignal = useRef(openSignal);
  const lastCloseSignal = useRef(closeSignal);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [switchingChoice, setSwitchingChoice] = useState<string | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [scopeOverride, setScopeOverride] = useState<"all" | "scoped" | null>(
    null,
  );
  const [recentKeys, setRecentKeys] = useState<string[]>(readRecentModelKeys);
  const wasOpen = useRef(false);
  const dismissed = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const thinkingTrigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const thinkingPopover = useRef<HTMLDivElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const changeOpen = useRef(onOpenChange);
  changeOpen.current = onOpenChange;

  const setOpen = useCallback(
    (next: boolean, reason?: "chosen") => {
      if (next) setThinkingOpen(false);
      if (controlledOpen === undefined) setInternalOpen(next);
      if (reason) changeOpen.current(next, reason);
      else changeOpen.current(next);
    },
    [controlledOpen],
  );
  useEffect(() => {
    if (openSignal !== lastOpenSignal.current) {
      lastOpenSignal.current = openSignal;
      setThinkingOpen(false);
      if (controlledOpen === undefined) {
        setError("");
        setInternalOpen(true);
      }
    }
  }, [openSignal, controlledOpen]);
  useEffect(() => {
    if (closeSignal !== lastCloseSignal.current) {
      lastCloseSignal.current = closeSignal;
      setThinkingOpen(false);
      if (controlledOpen === undefined) {
        setInternalOpen(false);
        setExpandedKey(null);
        setError("");
      }
    }
  }, [closeSignal, controlledOpen]);
  // A refusal from an earlier owner/context is not a failure of this one.
  useEffect(() => {
    void client;
    void epoch;
    void attachment;
    setError("");
    setExpandedKey(null);
    setThinkingOpen(false);
  }, [client, epoch, attachment]);

  useEffect(() => {
    if (open || locked) setThinkingOpen(false);
  }, [open, locked]);

  const closeThinking = useCallback((focus = true) => {
    dismissed.current = true;
    setThinkingOpen(false);
    setError("");
    if (focus) thinkingTrigger.current?.focus({ preventScroll: true });
  }, []);

  const close = useCallback(
    (focus = true, reason?: "chosen") => {
      const wasThinking = thinkingOpen;
      // A late model reply must not move focus back after a desktop exit.
      const restoreFocus = focus && !dismissed.current;
      dismissed.current = true;
      setThinkingOpen(false);
      if (open || reason) setOpen(false, reason);
      setExpandedKey(null);
      setFilter("");
      setError("");
      if (restoreFocus) {
        (wasThinking
          ? (thinkingTrigger.current ?? trigger.current)
          : trigger.current
        )?.focus({
          preventScroll: true,
        });
      }
    },
    [open, thinkingOpen, setOpen],
  );
  const onPopoverBlur = (event: FocusEvent<HTMLDivElement>) => {
    // Calling focus() from close() also fires blur synchronously. That must
    // never turn a "chosen" dismissal into cancellation of a waiting Send.
    if (dismissed.current || event.currentTarget.contains(event.relatedTarget))
      return;
    if (mobileSheet) {
      event.currentTarget.focus({ preventScroll: true });
    } else if (event.relatedTarget) {
      if (thinkingOpen) closeThinking(false);
      else close(false);
    }
  };
  const openMeta = useRef({
    ready,
    loading,
    catalogError,
    reread,
    close,
  });
  openMeta.current = { ready, loading, catalogError, reread, close };
  useEffect(() => {
    if (!open && !thinkingOpen) return;
    dismissed.current = false;
    // Match the scrim in responsive.css, including rotation while open.
    const media = window.matchMedia?.(`(max-width: ${DRAWER_BREAKPOINT}px)`);
    const update = () => setMobileSheet(!!media?.matches);
    update();
    media?.addEventListener?.("change", update);
    return () => media?.removeEventListener?.("change", update);
  }, [open, thinkingOpen]);
  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      setExpandedKey(null);
      setFilter("");
      setScopeOverride(null);
      return;
    }
    if (!wasOpen.current) {
      wasOpen.current = true;
      const meta = openMeta.current;
      if (meta.ready && !meta.loading && !meta.catalogError) {
        meta.reread(true, { background: true });
      }
      // Focus the sheet itself on small/touch screens to avoid summoning
      // the software keyboard before the user chooses to search.
      const avoidKeyboard = window.matchMedia?.(
        `(max-width: ${DRAWER_BREAKPOINT}px), ((pointer: coarse) and (hover: none))`,
      ).matches;
      (avoidKeyboard
        ? popover.current
        : (filterInput.current ?? popover.current)
      )?.focus({ preventScroll: true });
      list.current
        ?.querySelector<HTMLElement>(".model-item.current")
        ?.scrollIntoView?.({ block: "nearest" });
    }
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node))
        openMeta.current.close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  useEffect(() => {
    if (!thinkingOpen) return;
    const panel = thinkingPopover.current;
    const currentBtn = panel?.querySelector<HTMLButtonElement>(
      'button[aria-checked="true"]:not(:disabled), button:not(:disabled)',
    );
    (currentBtn ?? panel)?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) closeThinking(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [thinkingOpen, closeThinking]);

  const selected = liveCatalog?.selected ?? null;
  const current: ModelSelector | null =
    draftModel ??
    selected ??
    (preview ? lastModel : null) ??
    catalog?.remembered ??
    null;
  const trimmedFilter = filter.trim().toLowerCase();
  const favoriteSet = useMemo(
    () => new Set(favoriteModels ?? []),
    [favoriteModels],
  );
  const hasPiScoped = useMemo(
    () =>
      catalog?.entries.some(
        (entry) => entry.eligibility === "candidate" && entry.scoped,
      ) ?? false,
    [catalog],
  );
  const hasScopedFavorites = useMemo(
    () =>
      !hasPiScoped &&
      favoriteSet.size > 0 &&
      (catalog?.entries.some(
        (entry) =>
          entry.eligibility === "candidate" &&
          favoriteSet.has(favoriteKey(entry)),
      ) ??
        false),
    [catalog, favoriteSet, hasPiScoped],
  );
  const hasScope = hasPiScoped || hasScopedFavorites;
  const activeScope: "all" | "scoped" = hasScope
    ? (scopeOverride ?? "scoped")
    : "all";
  const scopeTabs = useTabPanel(activeScope);
  const { recentEntries, groups } = useMemo(
    () =>
      groupCatalogModels(catalog, trimmedFilter, recentKeys, {
        scope: activeScope,
        favorites: favoriteModels,
        current,
      }),
    [catalog, trimmedFilter, recentKeys, activeScope, favoriteModels, current],
  );
  const currentEntry = catalog?.entries.find((entry) =>
    sameModel(entry, current),
  );
  const currentInRecent =
    !!currentEntry &&
    recentEntries.some((entry) => entryKey(entry) === entryKey(currentEntry));
  const firstFilteredCandidate = trimmedFilter
    ? groups
        .flatMap(([, entries]) => entries)
        .find((entry) => entry.eligibility === "candidate")
    : undefined;
  const firstFilteredKey = firstFilteredCandidate
    ? entryKey(firstFilteredCandidate)
    : null;
  const expandedBaseKey = expandedKey?.startsWith("recent:")
    ? expandedKey.slice("recent:".length)
    : expandedKey;
  const activeExpandedKey =
    expandedKey &&
    expandedBaseKey &&
    catalog?.entries.some(
      (entry) =>
        entryKey(entry) === expandedBaseKey && hasThinkingChoices(entry),
    )
      ? expandedKey
      : currentEntry && hasThinkingChoices(currentEntry)
        ? currentInRecent
          ? `recent:${entryKey(currentEntry)}`
          : entryKey(currentEntry)
        : null;
  const selectionEnabled =
    (ready || !!preview) &&
    !!catalog &&
    !loading &&
    !catalogError &&
    read.isCurrent();

  const choose = async (entry: ModelCandidate, level: Level) => {
    if (
      !selectionEnabled ||
      !read.isCurrent() ||
      !catalog ||
      !entry.api ||
      pending ||
      locked
    )
      return;
    const choice = decodeModelSelector({
      provider: entry.provider,
      model: entry.model,
      api: entry.api,
      thinking: level,
    });
    if (preview && onPreviewChoice) {
      setRecentKeys(rememberRecentModelKey(entryKey(entry)));
      onPreviewChoice(choice);
      close(true, "chosen");
      return;
    }
    if (!liveCatalog || !client) return;
    if (selected && sameSelector(selected, choice)) {
      setRecentKeys(rememberRecentModelKey(entryKey(entry)));
      close(true, "chosen");
      onChosen?.(choice);
      return;
    }
    setPending(true);
    setSwitchingChoice(`${entryKey(entry)}:${level}`);
    setError("");
    try {
      const reply = await client.chooseModel({
        expected: liveCatalog.version,
        choice,
      });
      if (!read.isCurrent()) return;
      if (reply.kind === "error") {
        console.warn("[cadence] chooseModel failed:", reply.error.code);
        setError(reply.error.code);
        reread();
        return;
      }
      const next = {
        ...liveCatalog,
        version: reply.value.version,
        selected: reply.value.selected,
      };
      if (!read.accept(next)) return;
      setRecentKeys(rememberRecentModelKey(entryKey(entry)));
      onChanged(reply.value.version);
      close(true, "chosen");
      onChosen?.(choice);
    } catch {
      if (read.isCurrent()) {
        setError("uncertain");
        reread();
      }
    } finally {
      setPending(false);
      setSwitchingChoice(null);
    }
  };

  const onOptionClick = (
    entry: ModelCandidate,
    isExpanded: boolean,
    expandKey = entryKey(entry),
  ) => {
    if (hasThinkingChoices(entry) && !isExpanded) {
      if (
        !selectionEnabled ||
        entry.eligibility !== "candidate" ||
        pending ||
        locked
      )
        return;
      setExpandedKey(expandKey);
      return;
    }
    void choose(entry, nearestLevel(entry, current?.thinking ?? "medium"));
  };

  const options = () =>
    [
      ...(list.current?.querySelectorAll<HTMLButtonElement>(
        "button[role=option]:not(:disabled)",
      ) ?? []),
    ] as HTMLButtonElement[];
  const onPopoverKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isComposingEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab") {
      if (mobileSheet) containTab(event);
      return;
    }
    if (!browsable) return;
    const active = document.activeElement as HTMLElement | null;
    if (
      event.key === "Enter" &&
      trimmedFilter &&
      active === filterInput.current &&
      selectionEnabled &&
      !pending &&
      !locked
    ) {
      const first = firstFilteredCandidate;
      if (!first) return;
      event.preventDefault();
      const key = entryKey(first);
      const preferred = nearestLevel(first, current?.thinking ?? "medium");
      if (hasThinkingChoices(first) && activeExpandedKey !== key) {
        setExpandedKey(key);
        requestAnimationFrame(() => {
          const target =
            list.current?.querySelector<HTMLButtonElement>(
              `.model-thinking button[data-thinking-level="${preferred}"]:not(:disabled)`,
            ) ??
            list.current?.querySelector<HTMLButtonElement>(
              ".model-thinking button:not(:disabled)",
            );
          target?.focus();
        });
      } else {
        void choose(first, preferred);
      }
      return;
    }
    const thinkingRow = active?.closest(".model-thinking");
    if (
      thinkingRow &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      const pills = [
        ...thinkingRow.querySelectorAll<HTMLButtonElement>(
          "button:not(:disabled)",
        ),
      ];
      const at = pills.indexOf(active as HTMLButtonElement);
      if (at < 0) return;
      const next = at + (event.key === "ArrowRight" ? 1 : -1);
      pills[Math.max(0, Math.min(next, pills.length - 1))]?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const all = options();
    if (!all.length) return;
    event.preventDefault();
    const anchor = thinkingRow
      ? (active
          ?.closest(".model-item")
          ?.querySelector<HTMLButtonElement>("button[role=option]") ?? null)
      : (active as HTMLButtonElement | null);
    const at = anchor ? all.indexOf(anchor) : -1;
    if (at < 0) {
      (event.key === "ArrowDown" ? all[0] : all[all.length - 1])?.focus();
      return;
    }
    const next = at + (event.key === "ArrowDown" ? 1 : -1);
    all[Math.max(0, Math.min(next, all.length - 1))]?.focus();
  };

  const deferred =
    availability.status === "stopped" || availability.status === "not-started";
  const history = !catalog ? lastModel : null;
  const previewSurface =
    !!read.preview ||
    (read.loading && !!onPreviewChoice) ||
    (!!catalogError && !!onPreviewChoice);
  // Transient read/connect/prepare states are said by the button's name and
  // tooltip, not by visible text: the text's place holds the ring until a model
  // or explicit error is known.
  const quietSpinner = previewSurface
    ? loading
    : !deferred &&
      (availability.status === "preparing" ||
        availability.status === "connecting" ||
        (availability.status === "ready" && loading));
  const statusText = previewSurface
    ? loading
      ? t("Reading models…")
      : catalogError
        ? t("Model list unavailable")
        : t("Choose a model")
    : deferred
      ? t("Choose a model")
      : availability.status === "preparing"
        ? t("Preparing execution…")
        : availability.status === "connecting"
          ? t("Checking execution state…")
          : availability.status === "unavailable"
            ? t("Execution state unavailable")
            : loading
              ? t("Reading models…")
              : catalogError
                ? t("Model list unavailable")
                : t("Choose a model");
  const visualPlaceholder =
    !current &&
    !history &&
    !catalog &&
    !catalogError &&
    pendingModel &&
    (loading || availability.status === "connecting")
      ? pendingModel
      : null;
  const shown = current ?? history ?? visualPlaceholder;
  const buttonText = current
    ? label(current)
    : history
      ? t("Last used: {model}", { model: label(history) })
      : visualPlaceholder
        ? label(visualPlaceholder)
        : statusText;
  const hasReadError = (ready || !!onPreviewChoice) && !!catalogError;
  const canQuickThink =
    selectionEnabled &&
    !locked &&
    !!shown &&
    !!currentEntry &&
    currentEntry.eligibility === "candidate" &&
    hasThinkingChoices(currentEntry);

  const onThinkingMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposingEvent(event)) return;
    if (mobileSheet && event.key === "Tab") {
      containTab(event);
      return;
    }
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      closeThinking(true);
      return;
    }
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "ArrowUp" &&
      event.key !== "ArrowDown"
    )
      return;
    const pills = [
      ...(thinkingPopover.current?.querySelectorAll<HTMLButtonElement>(
        "button[role=menuitemradio]:not(:disabled)",
      ) ?? []),
    ];
    if (!pills.length) return;
    event.preventDefault();
    const active = document.activeElement as HTMLButtonElement | null;
    const at = active ? pills.indexOf(active) : -1;
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next =
      at < 0
        ? step > 0
          ? 0
          : pills.length - 1
        : (at + step + pills.length) % pills.length;
    pills[next]?.focus();
  };

  return (
    <div className="model-picker" ref={root}>
      <button
        ref={trigger}
        type="button"
        className={`model-trigger${(current && !selected) || history || visualPlaceholder ? " remembered" : ""}${catalog && !current ? " empty" : ""}`}
        aria-label={t("Model: {model}", { model: buttonText })}
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseDown={(event) => {
          if (open) event.preventDefault();
        }}
        title={
          locked
            ? (lockReason ?? t("Wait for reply to finish."))
            : current
              ? `${current.provider}/${current.model} · ${current.api}`
              : history
                ? `${history.provider}/${history.model} · ${history.api}`
                : statusText
        }
        onClick={() => {
          if (open) close();
          else {
            setThinkingOpen(false);
            setError("");
            setOpen(true);
          }
        }}
      >
        <FiCpu aria-hidden="true" />
        <span className="model-trigger-text">
          {current?.model ??
            history?.model ??
            visualPlaceholder?.model ??
            (quietSpinner ? (
              <span className="working-spin" aria-hidden="true" />
            ) : (
              statusText
            ))}
        </span>
        {!canQuickThink && (
          <span className="model-trigger-level" title={t("Thinking")}>
            {t("Thinking")} · {shown ? t(LEVEL_LABELS[shown.thinking]) : "—"}
          </span>
        )}
        <FiChevronDown aria-hidden="true" />
      </button>
      {canQuickThink && currentEntry && shown && (
        <button
          ref={thinkingTrigger}
          type="button"
          className="model-trigger-level model-thinking-trigger"
          aria-label={`${t("Change thinking level")}: ${t(LEVEL_LABELS[shown.thinking])}`}
          aria-haspopup="menu"
          aria-expanded={thinkingOpen}
          onMouseDown={(event) => {
            if (thinkingOpen) event.preventDefault();
          }}
          aria-busy={pending || undefined}
          title={t("Change thinking level")}
          onClick={() => {
            if (pending) return;
            if (thinkingOpen) closeThinking();
            else {
              if (open) setOpen(false);
              setError("");
              setThinkingOpen(true);
            }
          }}
        >
          {t("Thinking")} · {t(LEVEL_LABELS[shown.thinking])}
        </button>
      )}
      {thinkingOpen && !open && canQuickThink && currentEntry && shown && (
        <>
          <button
            type="button"
            tabIndex={-1}
            aria-label={t("Close")}
            className="model-popover-backdrop"
            onClick={() => closeThinking()}
          />
          <div
            ref={thinkingPopover}
            tabIndex={-1}
            className="model-popover model-thinking-popover"
            role="menu"
            aria-label={t("Thinking")}
            onKeyDown={onThinkingMenuKey}
            onBlur={onPopoverBlur}
          >
            <div className="model-thinking">
              <span className="model-thinking-label" aria-hidden="true">
                {t("Thinking")}
              </span>
              {currentEntry.thinking.map((level) => {
                const isSelected = shown.thinking === level.level;
                const key = entryKey(currentEntry);
                return (
                  <button
                    key={level.level}
                    type="button"
                    role="menuitemradio"
                    data-thinking-level={level.level}
                    aria-checked={isSelected}
                    aria-busy={
                      switchingChoice === `${key}:${level.level}` || undefined
                    }
                    disabled={!level.selectable || pending || locked}
                    onClick={() => void choose(currentEntry, level.level)}
                  >
                    {t(LEVEL_LABELS[level.level])}
                  </button>
                );
              })}
            </div>
            {(error || pending) && (
              <div className="model-popover-notes">
                {error && (
                  <p role="alert">
                    {MODEL_ERRORS[error]
                      ? t(MODEL_ERRORS[error])
                      : t("Failed to switch model.")}
                  </p>
                )}
                {pending && <p role="status">{t("Switching model…")}</p>}
              </div>
            )}
          </div>
        </>
      )}
      {open && (
        <>
          <button
            type="button"
            tabIndex={-1}
            aria-label={t("Close")}
            className="model-popover-backdrop"
            onClick={() => close()}
          />
          <div
            ref={popover}
            tabIndex={-1}
            className="model-popover"
            role="dialog"
            aria-modal={mobileSheet || undefined}
            aria-label={t("Choose a model")}
            onKeyDown={onPopoverKey}
            onBlur={onPopoverBlur}
          >
            {mobileSheet && (
              <button
                type="button"
                className="ghost icon"
                aria-label={t("Close")}
                onClick={() => close()}
              >
                <FiX aria-hidden="true" />
              </button>
            )}
            {awaitingSend && (
              <p className="model-popover-lead accent">
                {t("Choose a model to send.")}
              </p>
            )}
            {!browsable && !catalogError && (
              <p className="model-popover-lead" role="status">
                {availability.status === "preparing"
                  ? t("Preparing execution…")
                  : t("Model list unavailable")}
              </p>
            )}
            {history && (
              <p className="model-popover-lead">
                {t("Last used: {model}", { model: label(history) })}
              </p>
            )}
            {browsable && (
              <>
                {((catalog?.entries.length ?? 0) > 0 || !!trimmedFilter) && (
                  <div className="model-filter-bar">
                    <label className="model-filter">
                      <FiSearch aria-hidden="true" />
                      <input
                        ref={filterInput}
                        type="search"
                        value={filter}
                        placeholder={t("Filter models…")}
                        aria-label={t("Filter models…")}
                        onChange={(event) => setFilter(event.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="model-refresh-btn"
                      disabled={loading || refreshing}
                      title={t("Refresh model catalog")}
                      aria-label={t("Refresh model catalog")}
                      onClick={() =>
                        reread(true, {
                          background: true,
                          refreshNetwork: true,
                        })
                      }
                    >
                      <FiRefreshCw
                        className={refreshing ? "spin-icon" : undefined}
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                )}
                {hasScope && (
                  <div
                    className="model-scope-bar"
                    role="tablist"
                    aria-label={t("Model scope")}
                  >
                    <button
                      type="button"
                      {...scopeTabs.tab("scoped")}
                      className={activeScope === "scoped" ? "active" : ""}
                      onClick={() => setScopeOverride("scoped")}
                    >
                      {t("Scoped")}
                    </button>
                    <button
                      type="button"
                      {...scopeTabs.tab("all")}
                      className={activeScope === "all" ? "active" : ""}
                      onClick={() => setScopeOverride("all")}
                    >
                      {t("All models")}
                    </button>
                    <span className="model-scope-hint" aria-hidden="true">
                      ← →
                    </span>
                  </div>
                )}
                <div
                  {...(hasScope ? scopeTabs.panel : undefined)}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    minHeight: 0,
                  }}
                >
                  {renderModelPickerList({
                    t,
                    listRef: list,
                    loading,
                    catalog,
                    trimmedFilter,
                    recentEntries,
                    groups,
                    current,
                    activeExpandedKey,
                    firstFilteredKey,
                    selectionEnabled,
                    pending,
                    locked,
                    switchingChoice,
                    inScopedView: activeScope === "scoped",
                    onShowAll:
                      activeScope === "scoped"
                        ? () => setScopeOverride("all")
                        : undefined,
                    onChoose: (entry, level) => void choose(entry, level),
                    onOptionClick,
                  })}
                </div>
                {onOpenSettings && (
                  <div className="model-popover-footer">
                    <button
                      type="button"
                      className="model-settings-link"
                      onClick={() => {
                        close();
                        onOpenSettings();
                      }}
                    >
                      <FiSliders aria-hidden="true" />
                      <span>{t("Model & role settings…")}</span>
                    </button>
                  </div>
                )}
              </>
            )}
            {renderModelPickerNotes({
              t,
              locked,
              lockReason,
              catalog,
              hasReadError,
              catalogError,
              reread,
              error,
              pending,
            })}
          </div>
        </>
      )}
    </div>
  );
}
