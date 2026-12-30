/** Standalone workflow record (sidebar) and embedded runtime-metadata view
 * (below the unified timeline inside WorkflowLine). */
import { useState } from "react";
import { modelLabel } from "../../../../../src/service/contracts/models.ts";
import {
  type WorkflowRun,
  workflowDiagnostics,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { WorkbenchStreamClient } from "../../../client/observer";
import { useWorkbench } from "../../../client/use-workbench";
import type { RunReader } from "../../../client/workflow-observation";
import { describeError, useT } from "../../../i18n/locale";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";
import type { WorkflowAgent } from "../AgentDock";
import type { ViewerTicket } from "../chat/types";
import {
  AssignmentBoard,
  DeliveryDetails,
  Deviations,
} from "../WorkflowEvidence";
import { RoleEditor, RoleSummary } from "../WorkflowRoleModels";
import { AmendmentCard } from "./AmendmentCard";
import { CircuitBreakerPanel } from "./CircuitBreakerPanel";
import { EpicWavePanel } from "./EpicWavePanel";
import {
  RunTimeline,
  useStepPages,
  WorkflowAttemptSummary,
} from "./RunTimeline";
import { WorkflowOutcome } from "./WorkflowLine";
import {
  type CanCancelWorkflow,
  type CanRecoverWorkflow,
  useWorkflowStop,
  workflowLive,
  workflowPaused,
} from "./workflow-helpers";

export { WorkflowAttemptSummary };

export type WorkflowCardProps = {
  /** An enclosing WorkflowLine already owns the heading, stages, timeline,
   * assignments, outcome and Stop; render only configuration and diagnostics. */
  embedded?: boolean;
  viewer?: ViewerTicket;
  reader?: RunReader;
  client: ServiceClient;
  workbenchStream?: WorkbenchStreamClient;
  canCancelWorkflow?: CanCancelWorkflow;
  canRecoverWorkflow?: CanRecoverWorkflow;
  id: string;
  onChanged?(): void;
  onOpenAgent?(agent: WorkflowAgent): void;
};

export function WorkflowRunState({ run }: { run: WorkflowRun }) {
  const { tx } = useT();
  return (
    <span>
      {!workflowPaused(run) && `${tx(run.phase)} · `}
      <span className={`workflow-status ${run.status}`}>{tx(run.status)}</span>
    </span>
  );
}

export function WorkflowCard(props: WorkflowCardProps) {
  // A different run must not inherit an archive cursor, stopped polling or a
  // selected step belonging to the previous run.
  return <WorkflowCardView key={props.id} {...props} />;
}

function WorkflowCardView({
  embedded,
  client,
  reader = client,
  viewer,
  workbenchStream,
  id,
  onChanged,
  onOpenAgent,
  canCancelWorkflow,
  canRecoverWorkflow,
}: WorkflowCardProps) {
  const { t } = useT();
  const page = useWorkbench(reader, { kind: "workflow", id }, 1000);
  const run =
    page.value?.kind === "workflow" && page.value.response.type === "run"
      ? page.value.response.run
      : null;
  const paged = useStepPages(
    embedded ? undefined : reader,
    embedded ? null : run,
  );

  const [diagnostics, showDiagnostics] = useState(false);
  const [agreement, showAgreement] = useState(false);
  const [git, showGit] = useState(false);
  const [environment, showEnvironment] = useState(false);
  const [tasks, showTasks] = useState(false);
  const agreementRead = useWorkbench(
    reader,
    run && agreement ? { kind: "workflow-agreement", id } : null,
  );
  const active = run && workflowLive(run);
  const paused = run && workflowPaused(run);
  const handleChanged = () => {
    page.refresh();
    onChanged?.();
  };
  const { busy, error, stop } = useWorkflowStop(
    client,
    run,
    canCancelWorkflow,
    handleChanged,
  );

  return (
    <article className="workflow-card" aria-label={t("Workflow progress")}>
      {(!embedded || !run) && (
        <header>
          <strong>{run?.goal ?? t("Reading workflow…")}</strong>
          {run && <WorkflowRunState run={run} />}
        </header>
      )}
      {(page.error || (!embedded && paged.error) || error) && (
        <p role="alert">
          {describeError(
            t,
            error || page.error || (!embedded ? paged.error : "") || "",
          )}
        </p>
      )}
      {/* What the delivery could not meet leads the view, before anything
          that reads as an ordinary outcome. */}
      {!embedded && run && (
        <AmendmentCard
          run={run}
          reader={reader}
          client={client}
          canAct={canRecoverWorkflow}
          onChanged={handleChanged}
        />
      )}
      {!embedded && run && (
        <CircuitBreakerPanel
          run={run}
          client={client}
          canAct={canRecoverWorkflow}
          onChanged={handleChanged}
        />
      )}
      {!embedded && run && (
        <EpicWavePanel
          run={run}
          steps={paged.steps}
          reader={reader}
          workbenchStream={workbenchStream}
          client={client}
          canAct={canRecoverWorkflow}
          onChanged={handleChanged}
          onOpenStep={
            onOpenAgent &&
            ((step) =>
              onOpenAgent({
                runId: id,
                stepId: step.id,
                label: workflowAgentLabel(step.id),
              }))
          }
        />
      )}
      {!embedded && run && <Deviations run={run} />}
      {!embedded && run && !active && <WorkflowOutcome run={run} />}
      {run?.notice &&
        !run.epic?.activeBreaker &&
        ((!embedded && active) || run.status === "completed") && (
          <p>{run.notice}</p>
        )}
      {run?.execution && (
        <details
          onToggle={(event) => showEnvironment(event.currentTarget.open)}
        >
          <summary>{t("Execution context")}</summary>
          {environment && (
            <>
              {run?.execution && (
                <p className="inspector-note">
                  {t("Context fixed when the reply started:")}{" "}
                  <code>{run.execution.cwd}</code> {"·"}
                  {run.execution.model
                    ? `${run.execution.model.provider}/${run.execution.model.model} · ${run.execution.model.thinking}`
                    : t("No model")}
                </p>
              )}
              {run?.execution?.model && (
                <details>
                  <summary>{t("Workflow role models")}</summary>
                  <RoleSummary
                    archived={
                      !!(
                        run.roleModels?.review ||
                        run.roleModels?.diagnosis ||
                        run.roleModels?.knowledge
                      )
                    }
                    roles={run.roleModels}
                    inherited={modelLabel(run.execution.model)}
                  />
                </details>
              )}
              {run?.modelChanges?.map((c) => (
                <p key={c.commandId}>
                  {new Date(c.at).toLocaleString()} · {c.attachmentId} ·{" "}
                  {t("Workflow role")}: {c.role} · {modelLabel(c.from)} →{" "}
                  {modelLabel(c.to)}
                  {c.inherited ? ` (${t("Use the conversation model")})` : ""}
                </p>
              ))}
            </>
          )}
        </details>
      )}
      {active &&
        !paused &&
        canCancelWorkflow?.(run) &&
        !page.error &&
        (!viewer || viewer.current()) && (
          <RoleEditor
            client={client}
            run={run}
            canChange={canCancelWorkflow}
            viewer={viewer}
            refresh={page.refresh}
          />
        )}
      {!embedded && run && !!run.tasks?.length && !run.epic?.waves.length && (
        <details onToggle={(event) => showTasks(event.currentTarget.open)}>
          <summary>{t("Assignments")}</summary>
          {tasks && (
            <AssignmentBoard
              run={run}
              steps={paged.steps}
              partial={!!paged.cursor}
              onOpen={
                onOpenAgent &&
                ((step) =>
                  onOpenAgent({
                    runId: id,
                    stepId: step.id,
                    label: workflowAgentLabel(step.id),
                  }))
              }
            />
          )}
        </details>
      )}
      {run && ((run.revision ?? 0) > 0 || !!run.scope?.length) && (
        <section className="workflow-route" aria-label={t("Route revisions")}>
          {(run.revision ?? 0) > 0 && (
            <p>
              {t("Implementation route updates")}: {run.revision}
            </p>
          )}
          {!!run.scope?.length && (
            <>
              <p>{t("Paths added to the write scope:")}</p>
              <ul className="workflow-scope">
                {run.scope.map((path) => (
                  <li key={path}>
                    <code>{path}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
      {run?.delivery && (
        <details onToggle={(event) => showGit(event.currentTarget.open)}>
          <summary>
            {t("Git delivery")} ·{" "}
            <code>{run.delivery.binding.target.branch}</code>
          </summary>
          {git && (
            <DeliveryDetails delivery={run.delivery} status={run.status} />
          )}
        </details>
      )}
      {run && (run.stage || run.delivery) && (
        <details onToggle={(event) => showAgreement(event.currentTarget.open)}>
          <summary>{t("Execution agreement")}</summary>
          {agreement &&
            (agreementRead.loading && !agreementRead.value ? (
              <p className="inspector-note">
                {t("Reading execution agreement…")}
              </p>
            ) : agreementRead.value?.kind === "file" ? (
              <>
                <pre className="workflow-detail">
                  {agreementRead.value.text}
                </pre>
                {agreementRead.value.limited && (
                  <p className="inspector-note">{t("Preview is truncated.")}</p>
                )}
              </>
            ) : agreementRead.error && agreementRead.error !== "unavailable" ? (
              <p className="inspector-note" role="alert">
                {describeError(t, agreementRead.error)}{" "}
                <button type="button" onClick={() => agreementRead.refresh()}>
                  {t("Try again")}
                </button>
              </p>
            ) : agreementRead.error === "unavailable" ? (
              <p className="inspector-note">
                {t("Execution agreement unavailable.")}{" "}
                <button type="button" onClick={() => agreementRead.refresh()}>
                  {t("Try again")}
                </button>
              </p>
            ) : (
              <p className="inspector-note">{t("No execution agreement.")}</p>
            ))}
        </details>
      )}
      {run?.quality && (
        <p>
          {t("Quality cleanup")} · {run.quality.changed} {t("changed files")}
          {run.quality.reverted ? ` · ${t("Reverted")}` : ""}
        </p>
      )}
      {!embedded && run && (
        <RunTimeline
          run={run}
          steps={paged.steps}
          cursor={paged.cursor}
          older={paged.older}
          loadingEarlier={paged.loading}
          earlierError={paged.error}
          onLoadEarlier={paged.loadEarlier}
          reader={reader}
          workbenchStream={workbenchStream}
          onOpenStep={
            onOpenAgent &&
            ((step) =>
              onOpenAgent({
                runId: id,
                stepId: step.id,
                label: workflowAgentLabel(step.id),
              }))
          }
          showAll
        />
      )}
      {run && (
        <details
          className="workflow-diagnostics"
          onToggle={(event) => showDiagnostics(event.currentTarget.open)}
        >
          <summary>{t("Timing and runtime")}</summary>
          {diagnostics && (
            <pre className="workflow-detail">{workflowDiagnostics(run)}</pre>
          )}
        </details>
      )}
      {!embedded && active && busy && <p role="status">{t("Stopping…")}</p>}
      {!embedded && active && (
        <button
          type="button"
          className="danger"
          disabled={paused || busy || !canCancelWorkflow?.(run)}
          onClick={stop}
        >
          {t("Cancel workflow — request stop")}
        </button>
      )}
      {(page.error || (!embedded && paged.error)) && (
        <button
          type="button"
          className="ghost"
          onClick={() => {
            if (page.error) page.refresh();
            if (!embedded && paged.error) paged.refresh();
          }}
        >
          {t("Try again")}
        </button>
      )}
    </article>
  );
}
