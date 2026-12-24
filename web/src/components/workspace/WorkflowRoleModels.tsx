import { useEffect, useMemo, useRef, useState } from "react";
import { FiSliders } from "react-icons/fi";
import type { ModelSelector } from "../../../../src/service/contracts/domain.ts";
import {
  modelLabel,
  type RoleBinding,
  type RoleMap,
  recordedRoles,
  type WorkflowRole,
  workflowRoles,
} from "../../../../src/service/contracts/models.ts";
import type { WorkflowRun } from "../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import { nearestSelectableThinkingLevel } from "../../../../src/service-contract.ts";
import { describeError, useT } from "../../i18n/locale";
import type { ModelCandidate } from "../../types";
import {
  LEVEL_LABELS,
  scoreModelSearch,
} from "../actions/model-picker-helpers";
import { ModelSettingsDialog, WORKFLOW_ROLE_META } from "./ModelSettingsDialog";

const RUN_ROLES: readonly WorkflowRole[] = [
  "planning",
  "implementation",
  "research",
];

export function RoleSummary({
  roles,
  inherited,
  archived,
}: {
  archived?: boolean;
  roles?: RoleMap<RoleBinding>;
  inherited: string;
}) {
  const { t, tx } = useT();
  const visible = archived
    ? recordedRoles.filter(
        (role) => RUN_ROLES.some((active) => role === active) || roles?.[role],
      )
    : RUN_ROLES;
  return (
    <dl className="role-summary">
      {visible.map((role) => {
        const binding = roles?.[role];
        return (
          <div key={role} data-role-binding={binding ? "custom" : "inherited"}>
            <dt>
              {role in WORKFLOW_ROLE_META
                ? t(WORKFLOW_ROLE_META[role as WorkflowRole].title)
                : tx(role)}
            </dt>
            <dd>
              {binding
                ? binding.selected
                  ? modelLabel(binding.selected) +
                    (binding.requested.thinking !== binding.selected.thinking
                      ? ` (${t("Requested thinking: {level}", { level: binding.requested.thinking })})`
                      : "")
                  : t("Unavailable: {model}", {
                      model: modelLabel(binding.requested),
                    })
                : t("Conversation model: {model}", { model: inherited })}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** No discovery and no mutations on mount of the conversation or history view. */
export function RoleEditor({
  client,
  run,
  refresh,
  canChange,
  viewer,
  onOpenSettings,
}: {
  client?: ServiceClient;
  run?: WorkflowRun;
  refresh?(): void;
  canChange?(run: WorkflowRun): boolean;
  viewer?: import("./chat/types").ViewerTicket;
  onOpenSettings?(): void;
}) {
  const [open, setOpen] = useState(false);
  const { t } = useT();
  if (!run) {
    if (onOpenSettings) {
      return (
        <button
          type="button"
          className="more-menu-action"
          onClick={(event) => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            onOpenSettings();
          }}
        >
          <FiSliders aria-hidden="true" />
          <span className="more-menu-text">
            <span>{t("Model & role settings")}</span>
            <small>{t("Assign models to workflow roles and favorites")}</small>
          </span>
        </button>
      );
    }
    return (
      <>
        <button
          type="button"
          className="more-menu-action"
          onClick={() => setOpen(true)}
        >
          <FiSliders aria-hidden="true" />
          <span className="more-menu-text">
            <span>{t("Model & role settings")}</span>
            <small>{t("Assign models to workflow roles and favorites")}</small>
          </span>
        </button>
        {open && client && (
          <ModelSettingsDialog
            client={client}
            onClose={() => setOpen(false)}
            onSettingsChanged={refresh}
          />
        )}
      </>
    );
  }
  return (
    <details
      className="workflow-role-editor"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{t("Change a role model for this run")}</summary>
      {open && client && (
        <RunRoleForm
          client={client}
          run={run}
          canChange={canChange}
          viewer={viewer}
          refresh={refresh}
        />
      )}
    </details>
  );
}

function RunRoleForm({
  client,
  run,
  refresh,
  canChange,
  viewer,
}: {
  client: ServiceClient;
  run: WorkflowRun;
  refresh?(): void;
  canChange?(run: WorkflowRun): boolean;
  viewer?: import("./chat/types").ViewerTicket;
}) {
  const { t } = useT();
  const [role, setRole] = useState<WorkflowRole>("implementation");
  const [catalog, setCatalog] = useState<{
    epoch: string;
    entries: ModelCandidate[];
    choices: ModelSelector[];
  } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setCatalog(null);
    void client.models(abort.signal).then((reply) => {
      if (abort.signal.aborted) return;
      if (reply.kind === "error") {
        setError(reply.error.code);
        return;
      }
      const entries = reply.value.entries.filter(
        (e) => e.api && e.eligibility === "candidate",
      );
      setCatalog({
        epoch: reply.value.version.epoch,
        entries,
        choices: entries.flatMap(({ api, provider, model, thinking }) =>
          api
            ? thinking
                .filter((x) => x.selectable)
                .map((x) => ({
                  provider,
                  model,
                  api,
                  thinking: x.level,
                }))
            : [],
        ),
      });
    });
    return () => abort.abort();
  }, [client]);
  const epoch = run.epoch;
  const choice = catalog?.choices.find((m) => JSON.stringify(m) === selected);
  const valid =
    !!catalog &&
    epoch === catalog.epoch &&
    (selected === "inherit" || !!choice);
  const inherited = run.execution?.model
    ? t("Conversation model: {model}", {
        model: modelLabel(run.execution.model),
      })
    : t("Use the conversation model");
  const target = choice ? modelLabel(choice) : inherited;
  const previous = run.roleModels?.[role];
  const revision = run.modelChanges?.length ?? 0;
  const change = JSON.stringify([
    run.id,
    epoch,
    role,
    revision,
    previous,
    run.execution?.model,
    selected,
  ]);
  const identity = useMemo(
    () => ({ client, catalog, change, viewer }),
    [client, catalog, change, viewer],
  );
  const latest = useRef(identity);
  latest.current = identity;
  const [confirmation, review] = useState<typeof identity | null>(null);
  const confirmed = useRef(confirmation);
  confirmed.current = confirmation;
  const lock = useRef(false);
  useEffect(
    () => () => {
      confirmed.current = null;
    },
    [],
  );
  async function save() {
    if (!valid || !epoch || busy || lock.current || latest.current !== identity)
      return;
    if (
      confirmed.current !== identity ||
      (canChange && !canChange(run)) ||
      (viewer && (!viewer.current() || !viewer.attached(run.epoch)))
    )
      return;
    lock.current = true;
    confirmed.current = null;
    review(null);
    setBusy(true);
    setError("");
    try {
      const reply = await client.workbenchCommand({
        commandId: crypto.randomUUID(),
        epoch,
        role,
        choice: choice ?? null,
        kind: "workflow-role-change",
        confirmed: true,
        runId: run.id,
        revision,
      });
      if (reply.kind === "error") setError(reply.error.code);
      setSelected("");
      refresh?.();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const choiceGroups = useMemo(() => {
    const byProvider = new Map<
      string,
      {
        key: string;
        entry: ModelCandidate;
        provider: string;
        model: string;
        api: ModelSelector["api"];
        levels: ModelSelector[];
      }[]
    >();
    const modelMap = new Map<
      string,
      {
        key: string;
        entry: ModelCandidate;
        provider: string;
        model: string;
        api: ModelSelector["api"];
        levels: ModelSelector[];
      }
    >();
    const entryByKey = new Map(
      (catalog?.entries ?? []).map((e) => [
        `${e.provider}\0${e.model}\0${e.api ?? ""}`,
        e,
      ]),
    );
    for (const c of catalog?.choices ?? []) {
      const key = `${c.provider}\0${c.model}\0${c.api}`;
      let modelItem = modelMap.get(key);
      if (!modelItem) {
        const entry = entryByKey.get(key);
        if (!entry) continue;
        modelItem = {
          key,
          entry,
          provider: c.provider,
          model: c.model,
          api: c.api,
          levels: [],
        };
        modelMap.set(key, modelItem);
        const list = byProvider.get(c.provider) ?? [];
        list.push(modelItem);
        byProvider.set(c.provider, list);
      }
      modelItem.levels.push(c);
    }
    return { groups: [...byProvider.entries()], byKey: modelMap };
  }, [catalog]);
  const selectedModelKey = choice
    ? `${choice.provider}\0${choice.model}\0${choice.api}`
    : selected === "inherit"
      ? "inherit"
      : "";
  const selectedModelGroup = choice
    ? choiceGroups.byKey.get(selectedModelKey)
    : undefined;
  const trimmedModelFilter = modelFilter.trim().toLowerCase();
  const { filteredGroups, hasFilterMatches } = useMemo(() => {
    if (!trimmedModelFilter)
      return { filteredGroups: choiceGroups.groups, hasFilterMatches: true };
    const out: typeof choiceGroups.groups = [];
    let matched = false;
    for (const [provider, models] of choiceGroups.groups) {
      const kept = models.filter((item) => {
        const hit = scoreModelSearch(item.entry, trimmedModelFilter) !== null;
        if (hit) matched = true;
        return hit || item.key === selectedModelKey;
      });
      if (kept.length > 0) out.push([provider, kept]);
    }
    return { filteredGroups: out, hasFilterMatches: matched };
  }, [choiceGroups.groups, trimmedModelFilter, selectedModelKey]);
  const preferredThinking =
    choice?.thinking ??
    previous?.selected?.thinking ??
    run.execution?.model?.thinking ??
    "medium";
  return (
    <section>
      <label>
        {t("Workflow role")}{" "}
        <select
          value={role}
          onChange={(e) => {
            setRole(e.target.value as WorkflowRole);
            setSelected("");
          }}
        >
          {RUN_ROLES.map((r) => (
            <option key={r} value={r}>
              {t(WORKFLOW_ROLE_META[r].title)}
            </option>
          ))}
        </select>
      </label>
      {choiceGroups.byKey.size > 4 && (
        <label>
          {t("Filter models…")}{" "}
          <input
            type="search"
            value={modelFilter}
            placeholder={t("Filter models…")}
            aria-label={t("Filter models…")}
            onChange={(e) => setModelFilter(e.target.value)}
          />
        </label>
      )}
      <label>
        {t("Model")}{" "}
        <select
          value={selectedModelKey}
          onChange={(e) => {
            const next = e.target.value;
            if (!next || next === "inherit") {
              setSelected(next);
              return;
            }
            const group = choiceGroups.byKey.get(next);
            if (!group) return;
            const nearest = nearestSelectableThinkingLevel(
              group.levels.map((level) => ({
                level: level.thinking,
                selectable: true,
              })),
              preferredThinking,
            );
            const picked =
              group.levels.find((level) => level.thinking === nearest) ??
              group.levels[0];
            if (picked) setSelected(JSON.stringify(picked));
          }}
          disabled={!catalog || busy}
        >
          <option value="">{t("Choose a model")}</option>
          <option value="inherit">{inherited}</option>
          {trimmedModelFilter && !hasFilterMatches && (
            <option value="" disabled>
              {t("No matching models")}
            </option>
          )}
          {filteredGroups.map(([provider, models]) => (
            <optgroup key={provider} label={provider}>
              {models.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.entry.name && item.entry.name !== item.model
                    ? `${item.model} (${item.entry.name})`
                    : item.model}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {selectedModelGroup && selectedModelGroup.levels.length > 1 && (
        <label>
          {t("Thinking")}{" "}
          <select
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
            disabled={busy}
          >
            {selectedModelGroup.levels.map((level) => (
              <option key={level.thinking} value={JSON.stringify(level)}>
                {t(LEVEL_LABELS[level.thinking])}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && <p role="alert">{describeError(t, error)}</p>}
      <p>
        {t(
          "Applies only to future workers of this role in this run; already running workers continue unchanged.",
        )}
      </p>
      {confirmation === identity ? (
        <fieldset aria-label={t("Confirm change")}>
          <p>
            {t(
              "Change {role} in run {id} from {previous} to {model}? Only new agents in this run will change. Workers already preparing or running keep their model.",
              {
                role: t(WORKFLOW_ROLE_META[role].title),
                id: run.id,
                previous: previous
                  ? modelLabel(previous.selected ?? previous.requested)
                  : inherited,
                model: target,
              },
            )}
          </p>
          <button
            type="button"
            disabled={busy || !valid}
            onClick={() => void save()}
          >
            {t("Confirm change")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              confirmed.current = null;
              review(null);
            }}
          >
            {t("Cancel")}
          </button>
        </fieldset>
      ) : (
        <button
          type="button"
          disabled={busy || !valid}
          onClick={() => {
            confirmed.current = identity;
            review(identity);
          }}
        >
          {t("Review change")}
        </button>
      )}
    </section>
  );
}

export { ModelSettingsDialog, workflowRoles };
