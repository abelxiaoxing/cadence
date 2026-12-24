/** Dedicated Cadence model & workflow role settings dialog. Reads/writes
 * Cadence's own `~/.pi/agent/cadence/settings.json` (never Pi's settings.json
 * and never `.env` secrets). */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiCheck, FiRefreshCw, FiSearch, FiStar, FiX } from "react-icons/fi";
import type { ModelSelector } from "../../../../src/service/contracts/domain.ts";
import {
  modelLabel,
  type RoleMap,
  type WorkflowRole,
  workflowRoles,
} from "../../../../src/service/contracts/models.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import {
  type PreviewModels,
  readModelPreview,
  readWorkbenchSettings,
  saveWorkbenchPreferences,
  saveWorkbenchRole,
} from "../../client/model-preview";
import { describeError, type MessageKey, useT } from "../../i18n/locale";
import type { ModelAuthSource, ModelCandidate } from "../../types";
import { ActionDialog } from "../actions/ActionDialog";
import {
  AUTH_SOURCE_LABELS,
  distinctModelName,
  entryKey,
  favoriteKey,
  groupCatalogModels,
  LEVEL_LABELS,
  type Level,
  type ModelCatalogView,
  nearestLevel,
  sameModel,
  scoreModelSearch,
} from "../actions/model-picker-helpers";

type Tier = "strong" | "balanced" | "fast";

interface RoleMeta {
  title: MessageKey;
  tier: Tier;
  tierLabel: MessageKey;
  description: MessageKey;
}

export const WORKFLOW_ROLE_META: Readonly<Record<WorkflowRole, RoleMeta>> = {
  coordinator: {
    title: "Design & Coordination",
    tier: "strong",
    tierLabel: "Recommended: Strong",
    description:
      "Understands goals, aligns design decisions and drafts the delivery agreement. Highest reasoning impact, low token volume.",
  },
  planning: {
    title: "Route Planning",
    tier: "strong",
    tierLabel: "Recommended: Strong",
    description:
      "Splits independent assignments and write boundaries before parallel work. Single short read-only pass.",
  },
  implementation: {
    title: "Engineering & Delivery",
    tier: "balanced",
    tierLabel: "Recommended: Balanced",
    description:
      "Writes code, tests and verification fixes. Largest token volume, backed by real repository test gates.",
  },
  research: {
    title: "Readonly Research",
    tier: "fast",
    tierLabel: "Recommended: Fast / Light",
    description:
      "Runs parallel read-only codebase exploration and summarizes source evidence. Prioritize speed, context and low cost.",
  },
};

type PickerSlot = "default" | WorkflowRole;

export function ModelSettingsDialog({
  client,
  actionsReady = true,
  csrf,
  previewModels,
  onClose,
  onSettingsChanged,
}: {
  client?: ServiceClient;
  /** True when a live project owner is attached; false uses workbench settings/preview without starting an owner. */
  actionsReady?: boolean;
  csrf?: string;
  previewModels?: PreviewModels;
  onClose(): void;
  onSettingsChanged?(): void;
}) {
  const { t } = useT();
  const useLiveOwner = Boolean(actionsReady && client);
  const [tab, setTab] = useState<"roles" | "catalog">("roles");
  const [catalog, setCatalog] = useState<ModelCatalogView | null>(null);
  const [catalogEpoch, setCatalogEpoch] = useState<string | null>(null);
  const [settings, setSettings] = useState<{
    epoch: string;
    roles: RoleMap<ModelSelector>;
    defaultModel: ModelSelector | null;
    favoriteModels: string[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [savingSlot, setSavingSlot] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editingSlot, setEditingSlot] = useState<PickerSlot | null>(null);
  const [filter, setFilter] = useState("");
  const [favoriteFilter, setFavoriteFilter] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const refreshAbort = useRef<AbortController | null>(null);

  const loadAll = useCallback(
    async (signal?: AbortSignal, refreshNetwork = false) => {
      if (refreshNetwork) setRefreshing(true);
      else setLoading(true);
      setError("");
      try {
        if (useLiveOwner && client) {
          const [modelsReply, settingsReply] = await Promise.all([
            client.models(signal, undefined, refreshNetwork, refreshNetwork),
            client.workbenchRead({ kind: "workflow-role-settings" }, signal),
          ]);
          if (signal?.aborted) return;
          if (modelsReply.kind === "error") setError(modelsReply.error.code);
          else {
            setCatalog(modelsReply.value);
            setCatalogEpoch(modelsReply.value.version.epoch);
          }
          if (settingsReply.kind === "error") {
            setError((prev) => prev || settingsReply.error.code);
          } else if (settingsReply.value.kind === "workflow-role-settings") {
            setSettings({
              epoch: settingsReply.value.epoch,
              roles: settingsReply.value.roles,
              defaultModel: settingsReply.value.defaultModel ?? null,
              favoriteModels: settingsReply.value.favoriteModels ?? [],
            });
          }
          if (refreshNetwork && modelsReply.kind === "ok") {
            setNotice(t("Model catalog refreshed."));
          }
          return;
        }
        const readModels =
          previewModels ??
          ((s?: AbortSignal, o?: { refresh?: boolean }) =>
            readModelPreview(undefined, s, o));
        const [previewResult, settingsResult] = await Promise.allSettled([
          readModels(signal, refreshNetwork ? { refresh: true } : undefined),
          readWorkbenchSettings(signal),
        ]);
        if (signal?.aborted) return;
        if (previewResult.status === "fulfilled") {
          setCatalog(previewResult.value);
          if (refreshNetwork)
            setNotice(
              t(
                "Reloaded local Pi model catalog; open a project to fetch remote updates.",
              ),
            );
        } else {
          setError(
            previewResult.reason instanceof Error
              ? previewResult.reason.message
              : "unavailable",
          );
        }
        if (settingsResult.status === "fulfilled") {
          setSettings(settingsResult.value);
        } else {
          setError(
            (prev) =>
              prev ||
              (settingsResult.reason instanceof Error
                ? settingsResult.reason.message
                : "unavailable"),
          );
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [useLiveOwner, client, previewModels, t],
  );

  useEffect(() => {
    const abort = new AbortController();
    void loadAll(abort.signal, false);
    return () => {
      abort.abort();
      refreshAbort.current?.abort();
      refreshAbort.current = null;
    };
  }, [loadAll]);

  const triggerRefresh = () => {
    refreshAbort.current?.abort();
    const abort = new AbortController();
    refreshAbort.current = abort;
    void loadAll(abort.signal, true).finally(() => {
      if (refreshAbort.current === abort) refreshAbort.current = null;
    });
  };

  const epoch = settings?.epoch ?? catalogEpoch ?? null;
  const trimmedFilter = filter.trim().toLowerCase();
  const { groups: pickerGroups } = useMemo(
    () => groupCatalogModels(catalog ?? undefined, trimmedFilter, []),
    [catalog, trimmedFilter],
  );

  const providerSummary = useMemo(() => {
    const map = new Map<
      string,
      {
        provider: string;
        authSource?: ModelAuthSource;
        eligible: number;
        total: number;
      }
    >();
    for (const entry of catalog?.entries ?? []) {
      const existing = map.get(entry.provider) ?? {
        provider: entry.provider,
        authSource: entry.authSource,
        eligible: 0,
        total: 0,
      };
      existing.total++;
      if (entry.eligibility === "candidate") existing.eligible++;
      if (!existing.authSource && entry.authSource)
        existing.authSource = entry.authSource;
      map.set(entry.provider, existing);
    }
    return [...map.values()].sort((a, b) =>
      a.provider.localeCompare(b.provider),
    );
  }, [catalog]);

  const favoriteSet = useMemo(
    () => new Set(settings?.favoriteModels ?? []),
    [settings?.favoriteModels],
  );
  const favoriteCandidates = useMemo(() => {
    const query = favoriteFilter.trim().toLowerCase();
    const candidates = (catalog?.entries ?? []).filter(
      (e) => e.eligibility === "candidate",
    );
    const matching = query
      ? candidates
          .map((entry) => ({
            entry,
            score: scoreModelSearch(entry, query),
          }))
          .filter(
            (item): item is { entry: ModelCandidate; score: number } =>
              item.score !== null,
          )
          .sort((a, b) => {
            const aFav = favoriteSet.has(favoriteKey(a.entry)) ? 0 : 1;
            const bFav = favoriteSet.has(favoriteKey(b.entry)) ? 0 : 1;
            return (
              aFav - bFav ||
              a.score - b.score ||
              a.entry.provider.localeCompare(b.entry.provider) ||
              a.entry.model.localeCompare(b.entry.model)
            );
          })
          .map((item) => item.entry)
      : [...candidates].sort((a, b) => {
          const aFav = favoriteSet.has(favoriteKey(a)) ? 0 : 1;
          const bFav = favoriteSet.has(favoriteKey(b)) ? 0 : 1;
          return (
            aFav - bFav ||
            a.provider.localeCompare(b.provider) ||
            a.model.localeCompare(b.model)
          );
        });
    return matching;
  }, [catalog, favoriteFilter, favoriteSet]);

  const saveRole = async (role: WorkflowRole, choice: ModelSelector | null) => {
    if (!epoch || !settings || savingSlot) return;
    setSavingSlot(role);
    setError("");
    setNotice("");
    try {
      if (useLiveOwner && client) {
        const reply = await client.workbenchCommand({
          kind: "workflow-role-save",
          commandId: crypto.randomUUID(),
          epoch,
          role,
          expected: settings.roles[role] ?? null,
          choice,
        });
        if (reply.kind === "error") {
          setError(reply.error.code);
          return;
        }
        setSettings((prev) => {
          if (!prev) return prev;
          const nextRoles = { ...prev.roles };
          if (choice) nextRoles[role] = choice;
          else delete nextRoles[role];
          return { ...prev, roles: nextRoles };
        });
      } else if (csrf) {
        const updated = await saveWorkbenchRole(
          {
            epoch,
            role,
            expected: settings.roles[role] ?? null,
            choice,
          },
          csrf,
        );
        setSettings(updated);
      } else {
        setError("unavailable");
        return;
      }
      setEditingSlot(null);
      setFilter("");
      setExpandedKey(null);
      onSettingsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "unavailable");
    } finally {
      setSavingSlot(null);
    }
  };

  const saveDefaultModel = async (choice: ModelSelector | null) => {
    if (!epoch || !settings || savingSlot) return;
    setSavingSlot("default");
    setError("");
    setNotice("");
    try {
      if (useLiveOwner && client) {
        const reply = await client.workbenchCommand({
          kind: "cadence-preferences-save",
          commandId: crypto.randomUUID(),
          epoch,
          defaultModel: choice,
        });
        if (reply.kind === "error") {
          setError(reply.error.code);
          return;
        }
        setSettings((prev) =>
          prev ? { ...prev, defaultModel: choice } : prev,
        );
      } else if (csrf) {
        const updated = await saveWorkbenchPreferences(
          { epoch, defaultModel: choice },
          csrf,
        );
        setSettings(updated);
      } else {
        setError("unavailable");
        return;
      }
      setEditingSlot(null);
      setFilter("");
      setExpandedKey(null);
      onSettingsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "unavailable");
    } finally {
      setSavingSlot(null);
    }
  };

  const toggleFavorite = async (key: string) => {
    if (!epoch || !settings || savingSlot) return;
    const next = favoriteSet.has(key)
      ? settings.favoriteModels.filter((k) => k !== key)
      : [...settings.favoriteModels, key];
    setSavingSlot(`fav:${key}`);
    setError("");
    try {
      if (useLiveOwner && client) {
        const reply = await client.workbenchCommand({
          kind: "cadence-preferences-save",
          commandId: crypto.randomUUID(),
          epoch,
          favoriteModels: next,
        });
        if (reply.kind === "error") {
          setError(reply.error.code);
          return;
        }
        setSettings((prev) =>
          prev ? { ...prev, favoriteModels: next } : prev,
        );
      } else if (csrf) {
        const updated = await saveWorkbenchPreferences(
          { epoch, favoriteModels: next },
          csrf,
        );
        setSettings(updated);
      } else {
        setError("unavailable");
        return;
      }
      onSettingsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "unavailable");
    } finally {
      setSavingSlot(null);
    }
  };

  const renderInlinePicker = (
    slot: PickerSlot,
    currentValue: ModelSelector | null,
  ) => {
    const pick = (entry: ModelCandidate, level: Level) => {
      if (!entry.api) return;
      const choice: ModelSelector = {
        provider: entry.provider,
        model: entry.model,
        api: entry.api,
        thinking: level,
      };
      if (slot === "default") void saveDefaultModel(choice);
      else void saveRole(slot, choice);
    };
    return (
      <div className="role-inline-picker">
        <div className="model-filter-bar">
          <label className="model-filter">
            <FiSearch aria-hidden="true" />
            <input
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
            aria-label={t("Close")}
            title={t("Close")}
            onClick={() => {
              setEditingSlot(null);
              setFilter("");
              setExpandedKey(null);
            }}
          >
            <FiX aria-hidden="true" />
          </button>
        </div>
        <div
          className="role-picker-list"
          role="listbox"
          aria-label={t("Models")}
        >
          {pickerGroups.map(([provider, entries]) => {
            const usableEntries = entries.filter(
              (entry) => entry.eligibility === "candidate" && entry.api,
            );
            if (!usableEntries.length) return null;
            const groupSource = usableEntries.find(
              (e) => e.authSource === "oauth" || e.authSource === "environment",
            )?.authSource;
            return (
              <fieldset key={provider} className="model-group">
                <legend className="model-group-label">
                  <span>{provider}</span>
                  {groupSource && (
                    <span className="model-group-auth">
                      {t(AUTH_SOURCE_LABELS[groupSource])}
                    </span>
                  )}
                </legend>
                {usableEntries.map((entry) => {
                  const key = entryKey(entry);
                  const isCurrent = sameModel(entry, currentValue);
                  const levels = entry.thinking.filter((x) => x.selectable);
                  const multi = levels.length > 1;
                  const isExpanded =
                    multi &&
                    (expandedKey === key ||
                      (expandedKey === null && isCurrent));
                  const name = distinctModelName(entry);
                  return (
                    <div
                      key={key}
                      className={`model-item${isCurrent ? " current" : ""}${isExpanded ? " expanded" : ""}`}
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={isCurrent}
                        className="model-option"
                        disabled={savingSlot !== null}
                        onClick={() => {
                          if (multi && !isExpanded) {
                            setExpandedKey(key);
                          } else {
                            pick(
                              entry,
                              nearestLevel(
                                entry,
                                currentValue?.thinking ?? "medium",
                              ),
                            );
                          }
                        }}
                      >
                        <span className="model-option-name">
                          {entry.model}
                          {name && (
                            <span className="model-option-sub"> · {name}</span>
                          )}
                        </span>
                        {isCurrent && (
                          <FiCheck
                            className="model-option-check"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                      {isExpanded && (
                        <fieldset
                          className="model-thinking"
                          aria-label={t("Thinking")}
                        >
                          <span
                            className="model-thinking-label"
                            aria-hidden="true"
                          >
                            {t("Thinking")}
                          </span>
                          {levels.map((level) => (
                            <button
                              key={level.level}
                              type="button"
                              aria-pressed={
                                isCurrent &&
                                currentValue?.thinking === level.level
                              }
                              disabled={savingSlot !== null}
                              onClick={() => pick(entry, level.level)}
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
            );
          })}
          {trimmedFilter &&
            pickerGroups.every(([, entries]) =>
              entries.every((e) => e.eligibility !== "candidate"),
            ) && <p className="model-empty">{t("No matching models")}</p>}
        </div>
      </div>
    );
  };

  return (
    <ActionDialog title={t("Model & role settings")} onClose={onClose}>
      <div className="model-settings-dialog">
        <div className="model-settings-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "roles"}
            className={tab === "roles" ? "active" : ""}
            onClick={() => setTab("roles")}
          >
            {t("Workflow roles")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "catalog"}
            className={tab === "catalog" ? "active" : ""}
            onClick={() => setTab("catalog")}
          >
            {t("Catalog & sign-in")}
          </button>
        </div>

        {error && (
          <p className="model-settings-error" role="alert">
            {describeError(t, error)}
          </p>
        )}
        {notice && (
          <p className="model-settings-notice" role="status">
            {notice}
          </p>
        )}

        {loading && !settings ? (
          <p className="model-empty" role="status">
            {t("Reading models…")}
          </p>
        ) : tab === "roles" ? (
          <div className="model-settings-body">
            <p className="model-settings-lead">
              {t(
                "Leave any role unset to use the current conversation model automatically. Settings are stored in Cadence's own settings.json.",
              )}
            </p>

            <div className="role-card role-card-default">
              <div className="role-card-head">
                <div>
                  <strong>{t("Default conversation model")}</strong>
                  <p className="role-card-desc">
                    {t(
                      "Used for new conversations and any unset workflow role.",
                    )}
                  </p>
                </div>
                <div className="role-card-actions">
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      setEditingSlot(
                        editingSlot === "default" ? null : "default",
                      );
                      setFilter("");
                      setExpandedKey(null);
                    }}
                  >
                    {settings?.defaultModel ? t("Change") : t("Choose a model")}
                  </button>
                  {settings?.defaultModel && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={savingSlot !== null}
                      onClick={() => void saveDefaultModel(null)}
                    >
                      {t("Clear")}
                    </button>
                  )}
                </div>
              </div>
              <p className="role-card-value">
                {settings?.defaultModel
                  ? modelLabel(settings.defaultModel)
                  : t("Not set (choose when sending)")}
              </p>
              {editingSlot === "default" &&
                renderInlinePicker("default", settings?.defaultModel ?? null)}
            </div>

            <div className="role-cards">
              {workflowRoles.map((role) => {
                const meta = WORKFLOW_ROLE_META[role];
                const value = settings?.roles[role] ?? null;
                const isOpen = editingSlot === role;
                return (
                  <div key={role} className="role-card">
                    <div className="role-card-head">
                      <div className="role-card-title-wrap">
                        <div className="role-card-title-row">
                          <strong>{t(meta.title)}</strong>
                          <span className={`role-tier role-tier-${meta.tier}`}>
                            {t(meta.tierLabel)}
                          </span>
                        </div>
                        <p className="role-card-desc">{t(meta.description)}</p>
                      </div>
                      <div className="role-card-actions">
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => {
                            setEditingSlot(isOpen ? null : role);
                            setFilter("");
                            setExpandedKey(null);
                          }}
                        >
                          {value ? t("Change") : t("Assign model")}
                        </button>
                        {value && (
                          <button
                            type="button"
                            className="ghost"
                            disabled={savingSlot !== null}
                            onClick={() => void saveRole(role, null)}
                          >
                            {t("Use the conversation model")}
                          </button>
                        )}
                      </div>
                    </div>
                    <p className={`role-card-value${value ? " bound" : ""}`}>
                      {value
                        ? modelLabel(value)
                        : t("Use the conversation model")}
                    </p>
                    {isOpen && renderInlinePicker(role, value)}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="model-settings-body">
            <div className="catalog-sdk-bar">
              <div className="catalog-sdk-meta">
                <strong>{t("Pi runtime")}</strong>
                <span>
                  {catalog?.sdk
                    ? `${catalog.sdk.version} · ${
                        catalog.sdk.source === "managed"
                          ? t("Pi managed release")
                          : t("Bundled SDK")
                      }`
                    : t("Active Pi SDK")}
                </span>
              </div>
              <button
                type="button"
                className="ghost"
                disabled={refreshing || loading}
                onClick={triggerRefresh}
              >
                <FiRefreshCw
                  className={refreshing ? "spin-icon" : undefined}
                  aria-hidden="true"
                />
                <span>
                  {refreshing
                    ? t("Refreshing catalog…")
                    : t("Refresh model catalog")}
                </span>
              </button>
            </div>

            <p className="model-settings-lead">
              {t(
                "Cadence discovers every provider authenticated in Pi (OAuth /login, API keys, environment variables and models.json). To add or switch accounts, run pi and /login in a terminal, then refresh above.",
              )}
            </p>

            <div className="catalog-providers">
              {providerSummary.length === 0 ? (
                <p className="model-empty">
                  {t(
                    "No models are configured; sign in with Pi (/login) or add a provider in models.json, then reopen the picker.",
                  )}
                </p>
              ) : (
                providerSummary.map((item) => (
                  <div key={item.provider} className="catalog-provider-row">
                    <span className="catalog-provider-name">
                      {item.provider}
                    </span>
                    {item.authSource && (
                      <span
                        className={`model-option-badge auth-${item.authSource}`}
                      >
                        {t(AUTH_SOURCE_LABELS[item.authSource])}
                      </span>
                    )}
                    <span className="catalog-provider-count">
                      {t("{count} models", { count: item.eligible })}
                    </span>
                  </div>
                ))
              )}
            </div>

            {(catalog?.entries.some(
              (e) => e.eligibility === "candidate" && e.scoped,
            ) ?? false) ? (
              <div className="catalog-favorites">
                <h4>{t("Pi scoped models")}</h4>
                <p className="role-card-desc">
                  {t(
                    "Synced from Pi's enabledModels (/scoped-models). The WebUI picker defaults to these models; press Tab in the filter box to switch to all models.",
                  )}
                </p>
                <div className="catalog-favorites-list">
                  {(catalog?.entries ?? [])
                    .filter((e) => e.eligibility === "candidate" && e.scoped)
                    .map((entry) => {
                      const name = distinctModelName(entry);
                      return (
                        <span
                          key={entryKey(entry)}
                          className="catalog-fav-chip active"
                        >
                          <span>
                            {entry.provider}/{entry.model}
                            {name ? ` · ${name}` : ""}
                          </span>
                        </span>
                      );
                    })}
                </div>
              </div>
            ) : (
              (catalog?.entries.length ?? 0) > 0 && (
                <div className="catalog-favorites">
                  <h4>{t("Cadence favorites (Scoped list)")}</h4>
                  <p className="role-card-desc">
                    {t(
                      "Star models you switch between often to filter the model picker with Tab in the filter box.",
                    )}
                  </p>
                  <label className="model-filter">
                    <FiSearch aria-hidden="true" />
                    <input
                      type="search"
                      value={favoriteFilter}
                      placeholder={t("Filter models…")}
                      aria-label={t("Filter models…")}
                      onChange={(event) =>
                        setFavoriteFilter(event.target.value)
                      }
                    />
                  </label>
                  <div className="catalog-favorites-list">
                    {favoriteCandidates.map((entry) => {
                      const fav = favoriteKey(entry);
                      const isFav = favoriteSet.has(fav);
                      const name = distinctModelName(entry);
                      return (
                        <button
                          key={entryKey(entry)}
                          type="button"
                          className={`catalog-fav-chip${isFav ? " active" : ""}`}
                          aria-pressed={isFav}
                          disabled={savingSlot !== null}
                          onClick={() => void toggleFavorite(fav)}
                        >
                          <FiStar aria-hidden="true" />
                          <span>
                            {entry.provider}/{entry.model}
                            {name ? ` · ${name}` : ""}
                          </span>
                        </button>
                      );
                    })}
                    {favoriteFilter.trim() &&
                      favoriteCandidates.length === 0 && (
                        <p className="model-empty">{t("No matching models")}</p>
                      )}
                  </div>
                </div>
              )
            )}
          </div>
        )}
      </div>
    </ActionDialog>
  );
}
