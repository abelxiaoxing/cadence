/** Inline workflow record with step paging, checks and runtime diagnostics. */
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { modelLabel } from "../../../../../src/service/contracts/models.ts";
import {
  stepDisplayState,
  type WorkflowRun,
  type WorkflowStep,
  workflowDiagnostics,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { WorkbenchStreamClient } from "../../../client/observer";
import { useWorkbench } from "../../../client/use-workbench";
import type { RunReader } from "../../../client/workflow-observation";
import { describeError, useT } from "../../../i18n/locale";
import {
  checkSetAside,
  workflowAgentLabel,
} from "../../../navigation/workflow-assignments";
import { Markdown } from "../../rich/Markdown";
import type { WorkflowAgent } from "../AgentDock";
import type { ViewerTicket } from "../chat/types";
import { RetainedStepResult } from "../RetainedStepResult";
import {
  AssignmentBoard,
  DeliveryDetails,
  Deviations,
} from "../WorkflowEvidence";
import { RoleEditor, RoleSummary } from "../WorkflowRoleModels";
import { WorkflowOutcome } from "./WorkflowLine";
import {
  type CanCancelWorkflow,
  useWorkflowStop,
  workflowLive,
} from "./workflow-helpers";

export type WorkflowCardProps = {
  /** An enclosing progress summary already owns the heading, outcome and Stop. */
  embedded?: boolean;
  viewer?: ViewerTicket;
  reader?: RunReader;
  client: ServiceClient;
  workbenchStream?: WorkbenchStreamClient;
  canCancelWorkflow?: CanCancelWorkflow;
  id: string;
  onChanged?(): void;
  onOpenAgent?(agent: WorkflowAgent): void;
};

export function WorkflowRunState({ run }: { run: WorkflowRun }) {
  const { tx } = useT();
  return (
    <span>
      {tx(run.phase)} ·{" "}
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
}: WorkflowCardProps) {
  const { t, tx } = useT();
  const streamConnected = !!workbenchStream?.connected;

  const [before, setBefore] = useState<number | undefined>();
  // Archived steps are immutable, but their run's status and Stop affordance
  // are live observations even while the reader is looking at an older page.
  const page = useWorkbench(reader, { kind: "workflow", id }, 1000);
  const history = useWorkbench(
    reader,
    before === undefined ? null : { kind: "workflow", id, before },
  );
  const historical =
    history.value?.kind === "workflow" && history.value.response.type === "run"
      ? history.value.response.run
      : null;
  const run =
    page.value?.kind === "workflow" && page.value.response.type === "run"
      ? page.value.response.run
      : null;
  // Keep the order supplied by the owner. Overlapping pages can include
  // parallel tasks: latest values win, not the last request to resolve.
  const retained = useRef<{
    reader: typeof reader;
    epoch: string;
    steps: WorkflowStep[];
    cursor?: number;
  } | null>(null);
  const older =
    historical?.id === run?.id && historical?.epoch === run?.epoch
      ? historical
      : null;
  const pageSteps = run?.steps;
  const offset = run?.stepsBefore;
  const epoch = run?.epoch;
  const { steps, cursor } = useMemo(() => {
    const prior = retained.current;
    if (!pageSteps || !epoch) return { steps: [], cursor: undefined };
    const continued =
      prior?.reader === reader && prior.epoch === epoch ? prior : null;
    const cursor = older?.stepsBefore ?? continued?.cursor ?? offset;
    if (!older && (!continued || offset === cursor))
      return { steps: pageSteps, cursor };
    const all = new Map<string, WorkflowStep>();
    // Preserve parallel entries that have rolled off the latest page since
    // it was opened. An older read never replaces a current step or status.
    for (const group of [older?.steps, continued?.steps, pageSteps])
      for (const step of group ?? []) all.set(step.id, step);
    return { steps: [...all.values()], cursor };
  }, [reader, epoch, pageSteps, offset, older]);
  useLayoutEffect(() => {
    retained.current = epoch ? { reader, epoch, steps, cursor } : null;
  }, [reader, epoch, steps, cursor]);
  // Reveal the freshly mounted steps inside the floating list, not by
  // scrolling the conversation or moving focus away from the disclosure.
  const card = useRef<HTMLElement>(null);
  const loaded = !!run;
  useLayoutEffect(() => {
    const list = loaded && card.current?.closest<HTMLElement>(".deck-details");
    if (!list || !card.current) return;
    const heading = list.querySelector(".deck-heading");
    const button = card.current.closest(".workflow-record");
    if (heading && button)
      list.scrollTop += Math.max(
        0,
        button.getBoundingClientRect().top -
          heading.getBoundingClientRect().bottom,
      );
  }, [loaded]);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const prepend = useRef<{
    el: HTMLElement;
    top: number;
    pane: HTMLElement;
  } | null>(null);
  useLayoutEffect(() => {
    const anchor = prepend.current;
    if (!anchor || !older) return;
    anchor.pane.scrollTop += anchor.el.getBoundingClientRect().top - anchor.top;
    prepend.current = null;
  }, [older]);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [issuesOnly, setIssuesOnly] = useState(false);
  const pendingScrollRef = useRef<string | null>(null);
  const [diagnostics, showDiagnostics] = useState(false);
  const [agreement, showAgreement] = useState(false);
  const [git, showGit] = useState(false);
  const [environment, showEnvironment] = useState(false);
  const [tasks, showTasks] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const agreementRead = useWorkbench(
    reader,
    run && agreement ? { kind: "workflow-agreement", id } : null,
  );
  const detailLive = Boolean(
    run &&
      workflowLive(run) &&
      detail &&
      run.steps.some((s) => s.id === detail && s.status === "running"),
  );
  const result = useWorkbench(
    reader,
    run && detail ? { kind: "workflow-detail", id, stepId: detail } : null,
    detailLive ? (streamConnected ? 30000 : 1000) : 0,
  );
  const resultNudge = result.nudge;
  useEffect(() => {
    if (!workbenchStream || !detail) return;
    return workbenchStream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      const matchesRun = !event.runId || event.runId === id;
      const matchesStep = !event.stepId || event.stepId === detail;
      if (!matchesRun || !matchesStep) return;
      if (
        event.topics.includes("workflow-transcript") ||
        event.topics.includes("workflow-active")
      )
        resultNudge();
    });
  }, [workbenchStream, id, detail, resultNudge]);
  const active = run && workflowLive(run);
  const { busy, error, stop } = useWorkflowStop(
    client,
    run,
    canCancelWorkflow,
    () => {
      page.refresh();
      onChanged?.();
    },
  );
  const current = active && run.steps.find((step) => step.status === "running");
  const issueSteps = useMemo(
    () =>
      steps.filter(
        (step) =>
          !step.expectedRed &&
          [
            "failed",
            "timeout",
            "canceled",
            "unknown",
            "blocked",
            "partial",
            "rejected",
          ].includes(stepDisplayState(step)),
      ),
    [steps],
  );
  const canFilterIssues = steps.length > 5 && issueSteps.length > 0;
  const visibleSteps = canFilterIssues && issuesOnly ? issueSteps : steps;
  useEffect(() => {
    const targetId = pendingScrollRef.current;
    if (!targetId || !visibleSteps.some((step) => step.id === targetId)) return;
    const node = rows.current.get(targetId);
    if (!node) return;
    pendingScrollRef.current = null;
    node.scrollIntoView?.({ block: "center" });
  }, [visibleSteps]);
  return (
    <article
      ref={card}
      className="workflow-card"
      aria-label={t("Workflow progress")}
    >
      {(!embedded || !run) && (
        <header>
          <strong>{run?.goal ?? t("Reading workflow…")}</strong>
          {run && <WorkflowRunState run={run} />}
        </header>
      )}
      {(page.error || history.error || error) && (
        <p role="alert">
          {describeError(t, error || page.error || history.error || "")}
        </p>
      )}
      {/* What the delivery could not meet leads the view, before anything
          that reads as an ordinary outcome. */}
      {!embedded && run && <Deviations run={run} />}
      {!embedded && run && !active && <WorkflowOutcome run={run} />}
      {run?.notice && ((!embedded && active) || run.status === "completed") && (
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
      {run && !!run.tasks?.length && (
        <details onToggle={(event) => showTasks(event.currentTarget.open)}>
          <summary>{t("Assignments")}</summary>
          {tasks && (
            <AssignmentBoard
              run={run}
              steps={steps}
              partial={!!cursor}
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
      {run && (
        <details
          onToggle={(event) => showDiagnostics(event.currentTarget.open)}
        >
          <summary>{t("Timing and runtime")}</summary>
          {diagnostics && (
            <pre className="workflow-detail">{workflowDiagnostics(run)}</pre>
          )}
        </details>
      )}
      {run?.quality && (
        <p>
          {t("Quality cleanup")} · {run.quality.changed} {t("changed files")}
          {run.quality.reverted ? ` · ${t("Reverted")}` : ""}
        </p>
      )}
      {run && (
        <>
          <nav className="workflow-actions">
            {!!cursor && (
              <button
                type="button"
                className="ghost"
                disabled={history.loading}
                onClick={() => {
                  const el = rows.current.get(steps[0]?.id);
                  const pane = el?.closest<HTMLElement>(
                    ".deck-details, .chat-messages, .history-run .workflow-card",
                  );
                  if (el && pane)
                    prepend.current = {
                      el,
                      top: el.getBoundingClientRect().top,
                      pane,
                    };
                  if (before === cursor) history.refresh();
                  else setBefore(cursor);
                }}
              >
                {t("Earlier workflow steps")}
              </button>
            )}
            {current && (
              <button
                type="button"
                onClick={() => {
                  const node = rows.current.get(current.id);
                  if (node) {
                    node.scrollIntoView?.({ block: "center" });
                    return;
                  }
                  if (issuesOnly) {
                    pendingScrollRef.current = current.id;
                    setIssuesOnly(false);
                  }
                }}
              >
                {t("Go to active step")}
              </button>
            )}
            {canFilterIssues && (
              <>
                <button
                  type="button"
                  className="ghost"
                  aria-pressed={issuesOnly}
                  title={
                    cursor ? t("Filters currently loaded steps") : undefined
                  }
                  onClick={() => setIssuesOnly((prev) => !prev)}
                >
                  {t("Issues only ({count})", { count: issueSteps.length })}
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() =>
                    rows.current
                      .get(issueSteps[0].id)
                      ?.scrollIntoView?.({ block: "center" })
                  }
                >
                  {t("Go to first issue")}
                </button>
              </>
            )}
          </nav>
          <WorkflowAttemptSummary steps={steps} />
          <ol className="workflow-timeline">
            {visibleSteps.map((step) => {
              const open = expanded.has(step.id);
              return (
                <li
                  key={step.id}
                  ref={(node) => {
                    if (node) rows.current.set(step.id, node);
                    else rows.current.delete(step.id);
                  }}
                >
                  <button
                    className="workflow-step-toggle"
                    type="button"
                    aria-expanded={open}
                    onClick={() => {
                      const next = new Set(expanded);
                      if (open) next.delete(step.id);
                      else next.add(step.id);
                      setExpanded(next);
                      if (detail === step.id) setDetail(null);
                    }}
                  >
                    <StepHeading run={run} step={step} />
                  </button>
                  {!open &&
                    !step.expectedRed &&
                    [
                      "failed",
                      "timeout",
                      "canceled",
                      "unknown",
                      "blocked",
                      "rejected",
                    ].includes(step.status) && (
                      <p className="step-reason">
                        {step.text.split("\n", 1)[0]}
                      </p>
                    )}
                  {open && (
                    <div className="workflow-step-body">
                      <code>{step.id}</code>
                      {step.expectedRed && <p>{tx(step.status)}</p>}
                      {step.exitCode !== null && (
                        <p>
                          {t("Exit code")}: {step.exitCode}
                        </p>
                      )}
                      <Markdown
                        text={step.text}
                        projectLinks
                        turnCwd={run.execution?.cwd}
                      />
                      {step.childRunId && onOpenAgent && (
                        <button
                          type="button"
                          className="ghost"
                          onClick={() =>
                            onOpenAgent({
                              runId: id,
                              stepId: step.id,
                              label: workflowAgentLabel(step.id),
                            })
                          }
                        >
                          {t("Open subagent context")}
                        </button>
                      )}
                      {step.truncated && <p>{t("Preview is truncated.")}</p>}
                      <button
                        type="button"
                        className="ghost"
                        aria-expanded={detail === step.id}
                        onClick={() =>
                          setDetail((current) =>
                            current === step.id ? null : step.id,
                          )
                        }
                      >
                        {t("Read recorded step result")}
                      </button>
                      {detail === step.id && result.value?.kind === "file" && (
                        <RetainedStepResult file={result.value} />
                      )}
                      {detail === step.id && result.error && (
                        <p role="alert">{result.error}</p>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}
      {!embedded && active && busy && <p role="status">{t("Stopping…")}</p>}
      {!embedded && active && (
        <button
          type="button"
          className="danger"
          disabled={busy || !canCancelWorkflow?.(run)}
          onClick={stop}
        >
          {t("Cancel workflow — request stop")}
        </button>
      )}
      <button
        type="button"
        className="ghost"
        onClick={() => {
          page.refresh();
          if (before !== undefined) history.refresh();
          if (detail) result.refresh();
        }}
      >
        {t("Refresh")}
      </button>
    </article>
  );
}

const StepHeading = memo(
  WorkflowStepSummary,
  (a, b) =>
    a.step === b.step &&
    checkSetAside(a.run, a.step) === checkSetAside(b.run, b.step),
);

/** Counts only the selected retained page; incomplete assignments are not
 * native crashes, nor successful delivery. */
export function WorkflowAttemptSummary({
  steps,
}: {
  steps: readonly WorkflowStep[];
}) {
  const { t } = useT();
  const count = (status: WorkflowStep["status"]) =>
    steps.filter((s) => stepDisplayState(s) === status).length;
  const partial = count("partial"),
    blocked = count("blocked");
  if (!partial && !blocked) return null;
  return (
    <p className="inspector-note">
      {t(
        "Attempts shown: {partial} partial · {blocked} blocked · {failed} failed",
        { partial, blocked, failed: count("failed") },
      )}
    </p>
  );
}

/** A step's one line: its kind, its assignment or name, and its status. A
 * check a recorded deviation set aside ran and failed and stopped gating
 * acceptance: that is said in words, so it never reads as a check that passed. */
export function WorkflowStepSummary({
  run,
  step,
}: {
  run: WorkflowRun;
  step: WorkflowStep;
}) {
  const { t, tx } = useT();
  return (
    <>
      {`${tx(step.kind)} · ${workflowAgentLabel(step.id)} · ${step.model ? `${modelLabel(step.model)} · ` : ""}`}
      <span
        className={`workflow-status ${step.expectedRed ? "baseline" : step.status}`}
      >
        {tx(stepDisplayState(step))}
      </span>
      {checkSetAside(run, step) && (
        <span className="workflow-set-aside">
          {t("set aside by a recorded deviation")}
        </span>
      )}
    </>
  );
}
