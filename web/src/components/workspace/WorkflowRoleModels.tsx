import { useEffect, useMemo, useRef, useState } from "react";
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
import { useWorkbench } from "../../client/use-workbench";
import { describeError, useT } from "../../i18n/locale";
import { LEVEL_LABELS } from "../actions/model-picker-helpers";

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
  return (
    <dl className="role-summary">
      {(archived
        ? recordedRoles.filter(
            (role) =>
              workflowRoles.some((active) => role === active) || roles?.[role],
          )
        : workflowRoles
      ).map((role) => {
        const binding = roles?.[role];
        return (
          <div key={role} data-role-binding={binding ? "custom" : "inherited"}>
            <dt>{tx(role)}</dt>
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
}: {
  client: ServiceClient;
  run?: WorkflowRun;
  refresh?(): void;
  canChange?(run: WorkflowRun): boolean;
  viewer?: import("./chat/types").ViewerTicket;
}) {
  const [open, setOpen] = useState(false);
  const { t } = useT();
  return (
    <details
      className="workflow-role-editor"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {run
          ? t("Change a role model for this run")
          : t("Workflow role defaults")}
      </summary>
      {open && (
        <EditorForm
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
function EditorForm({
  client,
  run,
  refresh,
  canChange,
  viewer,
}: {
  client: ServiceClient;
  run?: WorkflowRun;
  refresh?(): void;
  canChange?(run: WorkflowRun): boolean;
  viewer?: import("./chat/types").ViewerTicket;
}) {
  const { t, tx } = useT();
  const [role, setRole] = useState<WorkflowRole>("implementation");
  const settings = useWorkbench(
    client,
    run ? null : { kind: "workflow-role-settings" },
    run ? 0 : 3000,
  );
  const values =
    settings.value?.kind === "workflow-role-settings" ? settings.value : null;
  const [catalog, setCatalog] = useState<{
    epoch: string;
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
      setCatalog({
        epoch: reply.value.version.epoch,
        choices: reply.value.entries.flatMap(
          ({ api, provider, model, eligibility, thinking }) =>
            api && eligibility === "candidate"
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
  const epoch = run?.epoch ?? values?.epoch;
  const choice = catalog?.choices.find((m) => JSON.stringify(m) === selected);
  const valid =
    !!catalog &&
    epoch === catalog.epoch &&
    (selected === "inherit" || !!choice) &&
    (run || (values && !settings.error && !settings.loading));
  const inherited = run?.execution?.model
    ? t("Conversation model: {model}", {
        model: modelLabel(run.execution.model),
      })
    : t("Use the conversation model");
  const target = choice ? modelLabel(choice) : inherited;
  const previous = run?.roleModels?.[role];
  const revision = run?.modelChanges?.length ?? 0;
  const change = JSON.stringify([
    run?.id,
    epoch,
    role,
    revision,
    previous,
    run?.execution?.model,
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
      run &&
      (confirmed.current !== identity ||
        (canChange && !canChange(run)) ||
        (viewer && (!viewer.current() || !viewer.attached(run.epoch))))
    )
      return;
    lock.current = true;
    confirmed.current = null;
    review(null);
    setBusy(true);
    setError("");
    try {
      const common = {
        commandId: crypto.randomUUID(),
        epoch,
        role,
        choice: choice ?? null,
      };
      const reply = await client.workbenchCommand(
        run
          ? {
              ...common,
              kind: "workflow-role-change",
              confirmed: true,
              runId: run.id,
              revision,
            }
          : {
              ...common,
              kind: "workflow-role-save",
              expected: values?.roles[role] ?? null,
            },
      );
      if (reply.kind === "error") setError(reply.error.code);
      setSelected("");
      if (run) refresh?.();
      else settings.refresh();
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
        provider: string;
        model: string;
        api: ModelSelector["api"];
        levels: ModelSelector[];
      }
    >();
    for (const entry of catalog?.choices ?? []) {
      const key = `${entry.provider}\0${entry.model}\0${entry.api}`;
      let modelItem = modelMap.get(key);
      if (!modelItem) {
        modelItem = {
          key,
          provider: entry.provider,
          model: entry.model,
          api: entry.api,
          levels: [],
        };
        modelMap.set(key, modelItem);
        const list = byProvider.get(entry.provider) ?? [];
        list.push(modelItem);
        byProvider.set(entry.provider, list);
      }
      modelItem.levels.push(entry);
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
        const hit = `${item.provider}/${item.model}`
          .toLowerCase()
          .includes(trimmedModelFilter);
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
    values?.roles[role]?.thinking ??
    run?.execution?.model?.thinking ??
    "medium";
  return (
    <section>
      {values && (
        <dl>
          {workflowRoles.map((r) => (
            <div key={r}>
              <dt>{tx(r)}</dt>
              <dd>
                {values.roles[r]
                  ? modelLabel(values.roles[r])
                  : t("Use the conversation model")}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <label>
        {t("Workflow role")}{" "}
        <select
          value={role}
          onChange={(e) => {
            setRole(e.target.value as WorkflowRole);
            setSelected("");
          }}
        >
          {workflowRoles.map((r) => (
            <option key={r} value={r}>
              {tx(r)}
            </option>
          ))}
        </select>
      </label>
      {choiceGroups.byKey.size > 12 && (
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
            const wanted =
              group &&
              nearestSelectableThinkingLevel(
                group.levels.map((item) => ({
                  level: item.thinking,
                  selectable: true,
                })),
                preferredThinking,
              );
            const picked =
              group?.levels.find((item) => item.thinking === wanted) ??
              group?.levels[0];
            setSelected(picked ? JSON.stringify(picked) : "");
          }}
        >
          <option disabled value="">
            {t("Choose a model")}
          </option>
          <option value="inherit">{t("Use the conversation model")}</option>
          {trimmedModelFilter && !hasFilterMatches && (
            <option disabled value="__empty__">
              {t("No matching models")}
            </option>
          )}
          {filteredGroups.map(([provider, models]) => (
            <optgroup key={provider} label={provider}>
              {models.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.model}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {selectedModelGroup && selectedModelGroup.levels.length > 0 && (
        <label>
          {t("Thinking")}{" "}
          <select
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
          >
            {selectedModelGroup.levels.map((level) => (
              <option key={JSON.stringify(level)} value={JSON.stringify(level)}>
                {t(LEVEL_LABELS[level.thinking])}
              </option>
            ))}
          </select>
        </label>
      )}
      {run && confirmation === identity ? (
        <fieldset className="model-confirm" aria-label={t("Review change")}>
          <p>
            {t(
              "Change {role} in run {id} from {previous} to {model}? Only new agents in this run will change. Workers already preparing or running keep their model.",
              {
                previous: previous
                  ? previous.selected
                    ? modelLabel(previous.selected)
                    : t("Unavailable: {model}", {
                        model: modelLabel(previous.requested),
                      })
                  : inherited,
                model: target,
                role: tx(role),
                id: run.id,
              },
            )}
          </p>
          <button
            type="button"
            onClick={() => {
              confirmed.current = null;
              review(null);
            }}
          >
            {t("Cancel")}
          </button>
          <button
            type="button"
            disabled={busy || !valid}
            onClick={() => void save()}
          >
            {t("Confirm change")}
          </button>
        </fieldset>
      ) : (
        <button
          type="button"
          disabled={busy || !valid}
          onClick={() => (run ? review(identity) : void save())}
        >
          {run ? t("Review change") : t("Save workflow default")}
        </button>
      )}
      {(error || settings.error) && (
        <p role="alert">{describeError(t, error || settings.error || "")}</p>
      )}
    </section>
  );
}
