import { useEffect, useState } from "react";
import type { ModelSelector } from "../../../../src/service/contracts/domain.ts";
import {
  modelLabel,
  type RoleBinding,
  type RoleMap,
  type WorkflowRole,
  workflowRoles,
} from "../../../../src/service/contracts/models.ts";
import type { WorkflowRun } from "../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import { useWorkbench } from "../../client/use-workbench";
import { describeError, useT } from "../../i18n/locale";

export function RoleSummary({
  roles,
  inherited,
  version,
}: {
  version?: number;
  roles?: RoleMap<RoleBinding>;
  inherited: string;
}) {
  const { t, tx } = useT();
  return (
    <dl>
      {workflowRoles
        .filter((role) => role !== "review" || version !== 6)
        .map((role) => {
          const binding = roles?.[role];
          return (
            <div key={role}>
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
}: {
  client: ServiceClient;
  run?: WorkflowRun;
  refresh?(): void;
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
      {open && <EditorForm client={client} run={run} refresh={refresh} />}
    </details>
  );
}
function EditorForm({
  client,
  run,
  refresh,
}: {
  client: ServiceClient;
  run?: WorkflowRun;
  refresh?(): void;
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
  async function save() {
    if (!valid || !epoch || busy) return;
    const inherited = run?.execution?.model
      ? t("Conversation model: {model}", {
          model: modelLabel(run.execution.model),
        })
      : t("Use the conversation model");
    const target = choice ? modelLabel(choice) : inherited;
    const previous = run?.roleModels?.[role];
    if (
      run &&
      !window.confirm(
        t(
          "Change {role} in run {id} from {previous} to {model}? Workers already preparing or running keep their model.",
          {
            previous: previous
              ? modelLabel(previous.selected ?? previous.requested)
              : inherited,
            model: target,
            role: tx(role),
            id: run.id,
          },
        ),
      )
    )
      return;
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
              revision: run.modelChanges?.length ?? 0,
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
      setBusy(false);
    }
  }
  return (
    <section>
      {values && (
        <dl>
          {workflowRoles
            .filter(
              (r) => r !== "review" || (!!run && run.agreementVersion !== 6),
            )
            .map((r) => (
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
          {workflowRoles
            .filter(
              (r) => r !== "review" || (!!run && run.agreementVersion !== 6),
            )
            .map((r) => (
              <option key={r} value={r}>
                {tx(r)}
              </option>
            ))}
        </select>
      </label>
      <label>
        {t("Model")}{" "}
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option disabled value="">
            {t("Choose a model")}
          </option>
          <option value="inherit">{t("Use the conversation model")}</option>
          {catalog?.choices.map((m) => (
            <option key={JSON.stringify(m)} value={JSON.stringify(m)}>
              {modelLabel(m)}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        disabled={busy || !valid}
        onClick={() => void save()}
      >
        {run ? t("Confirm change") : t("Save workflow default")}
      </button>
      {(error || settings.error) && (
        <p role="alert">{describeError(t, error || settings.error || "")}</p>
      )}
    </section>
  );
}
