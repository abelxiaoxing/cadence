/** Inline conversation workflow summary row, live elapsed timer, stages,
 * current activity, and settled outcome summary. */
import { useEffect, useId, useState } from "react";
import {
  FiAlertTriangle,
  FiCheck,
  FiChevronDown,
  FiSquare,
  FiX,
} from "react-icons/fi";
import {
  continuationCandidate,
  deliveryStages,
  type WorkflowRun,
  type WorkflowStep,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { describeError, type MessageKey, useT } from "../../../i18n/locale";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";
import { CopyButton } from "../../rich/CopyButton";
import { HalfRingSpinner } from "../ChatSteps";
import {
  AssignmentBoard,
  acceptanceLabel,
  checkLabel,
  Deviations,
} from "../WorkflowEvidence";
import {
  branchWarning,
  type CanCancelWorkflow,
  formatElapsed,
  merged,
  research,
  useWorkflowStop,
  workflowActivity,
  workflowDuration,
  workflowLive,
} from "./workflow-helpers";

/** Only elapsed labels subscribe to the clock. No step list on this path. */
function ElapsedClock({
  at,
  run,
  now,
}: {
  at?: number | null;
  run?: WorkflowRun;
  now?: number;
}) {
  const { t, tx } = useT();
  const [time, setTime] = useState(() => Date.now());
  useEffect(() => {
    if (!at || now !== undefined) return;
    const timer = setInterval(() => setTime(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [at, now]);
  const age = at
    ? formatElapsed(Math.max(0, Math.round(((now ?? time) - at) / 1000)), t)
    : "";
  if (!run) return <time>{age}</time>;
  const phase = tx(workflowActivity(run));
  return (
    <span
      className={`workflow-line-meta ep-state ${run.status}`}
      title={[phase, age].filter(Boolean).join(" · ")}
    >
      {phase}
      {" · "}
      <span className="working-spin" aria-hidden="true" />
      {age && ` · ${age}`}
    </span>
  );
}

type WorkflowStageState =
  | "done"
  | "current"
  | "failed"
  | "unknown"
  | "unmerged"
  | "pending";

/** Only the owner knows which delivery milestone a repair or failure belongs to.
 * Keep a historical record without that fact readable without inventing a stage. */
function workflowStages(
  run: WorkflowRun,
): { key: MessageKey; state: WorkflowStageState }[] {
  const failed = ["failed", "canceled", "timeout", "unknown"].includes(
    run.status,
  );
  if (!run.stage || (!run.delivery && !run.execution)) return [];
  const stages: MessageKey[] = run.delivery
    ? ["Prepare environment", "Implement code", "Final checks", "Local merge"]
    : [
        "Check environment",
        "Implement code",
        "Final checks",
        "Complete delivery",
      ];
  const current = deliveryStages.slice(-4).indexOf(run.stage);
  return stages.map((key, index) => {
    let state: WorkflowStageState;
    if (index === 3 && run.delivery?.integration.status === "branch")
      state = "unmerged";
    else if (
      merged(run) ||
      index < current ||
      (index === current && run.status === "completed")
    )
      state = "done";
    else if (run.status === "queued" || index > current) state = "pending";
    else if (run.status === "unknown") state = "unknown";
    else state = failed ? "failed" : "current";
    return { key, state };
  });
}

function WorkflowStages({ run }: { run: WorkflowRun }) {
  const { t } = useT();
  const stages = workflowStages(run);
  if (!stages.length) return null;
  return (
    <ol className="workflow-stages" aria-label={t("Workflow progress")}>
      {stages.map((stage) => (
        <li key={stage.key} className={`workflow-stage ${stage.state}`}>
          <span className="workflow-stage-dot" aria-hidden="true">
            {stage.state === "done" ? (
              <FiCheck />
            ) : stage.state === "failed" ? (
              <FiX />
            ) : stage.state === "unmerged" ? (
              <FiAlertTriangle />
            ) : stage.state === "current" ? (
              <HalfRingSpinner />
            ) : null}
          </span>
          <span className="workflow-stage-label">{t(stage.key)}</span>
        </li>
      ))}
    </ol>
  );
}

/** What the run is doing right now: each running step with how long it has
 * been going. No running step is said plainly, not as a stalled spinner. */
function CurrentSteps({ run, now }: { run: WorkflowRun; now?: number }) {
  const { t, tx } = useT();
  const running = run.steps.filter((step) => step.status === "running");
  return (
    <section className="workflow-line-now" aria-label={t("Current activity")}>
      <h4 className="workflow-line-heading">{t("Current activity")}</h4>
      {running.length ? (
        <ul>
          {running.map((step) => {
            const at = step.timing?.startedAt;
            return (
              <li key={step.id}>
                <HalfRingSpinner />
                <span>{`${tx(step.kind)} · ${workflowAgentLabel(step.id)}`}</span>
                {at ? <ElapsedClock at={at} now={now} /> : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="inspector-note">{t("No step is running right now.")}</p>
      )}
    </section>
  );
}

export function WorkflowOutcome({
  run,
  onDiscuss,
}: {
  run: WorkflowRun;
  onDiscuss?(text: string): void;
}) {
  const { t, tx } = useT();
  const d = run.delivery;
  const duration = workflowDuration(run, t);
  const unmerged = d?.integration.status === "branch" ? d : undefined;
  const sync = d?.integration.sync;
  const commit = merged(run);
  const notice = run.status !== "completed" && run.notice;
  const prompt = unmerged
    ? t("Discuss merging {task} into {branch}.", {
        task: unmerged.taskBranch,
        branch: unmerged.binding.target.branch,
      })
    : "";
  const changedFiles = run.changedFiles ?? [];
  const changedTotal = Math.max(
    run.changedFilesTotal ?? 0,
    changedFiles.length,
  );
  const changedTruncated = changedTotal > changedFiles.length;
  const facts =
    commit ||
    unmerged ||
    changedTotal > 0 ||
    d?.acceptance ||
    duration ||
    sync?.backup ||
    run.verification;
  return (
    <>
      {notice && <p className="workflow-outcome-notice">{tx(notice)}</p>}
      {continuationCandidate(run) && (
        <p>
          {run.retained &&
            t("Preserved files: {files}, including {frozen} frozen inputs.", {
              files: run.retained.files,
              frozen: run.retained.frozen,
            })}{" "}
          {onDiscuss ? (
            <button
              type="button"
              onClick={() =>
                onDiscuss(
                  t(
                    "Prepare a continuation plan for run {id}. Keep all acceptance conditions and show any proposed test fixes. Do not start work.",
                    { id: run.id },
                  ),
                )
              }
            >
              {t("Draft a continuation request")}
            </button>
          ) : (
            t(
              "Ask Cadence to check whether the preserved work can be continued in a new delivery.",
            )
          )}
        </p>
      )}
      {facts && (
        <dl className="workflow-outcome">
          {commit && (
            <>
              <dt>{t("Actual local merge commit:")}</dt>
              <dd>
                <code>{commit}</code>
              </dd>
            </>
          )}
          {sync?.backup && (
            <>
              <dt>{t("Uncommitted changes preserved")}</dt>
              <dd>
                <code>{sync.backup.ref}</code> ·{" "}
                {t(
                  "Expires 30 days after settlement only if it still points to the same object.",
                )}
              </dd>
            </>
          )}
          {run.verification && !d && (
            <>
              <dt>{t("Candidate acceptance")}</dt>
              <dd>{checkLabel(run.verification, t)}</dd>
            </>
          )}
          {unmerged && (
            <>
              <dt>{t("Local integration")}</dt>
              <dd>
                {branchWarning(unmerged, t)}
                <CopyButton
                  text={unmerged.taskBranch}
                  label={t("Copy task branch")}
                />
                {onDiscuss ? (
                  <button type="button" onClick={() => onDiscuss(prompt)}>
                    {t("Discuss merging")}
                  </button>
                ) : (
                  <p>{prompt}</p>
                )}
                {unmerged.integration.reason
                  ? ` · ${tx(unmerged.integration.reason)}`
                  : ""}
              </dd>
            </>
          )}
          {d?.acceptance && (
            <>
              <dt>{t("Candidate acceptance")}</dt>
              <dd>{acceptanceLabel(d.acceptance, t)}</dd>
            </>
          )}
          {changedTotal > 0 && (
            <>
              <dt>{t("Changed files ({count})", { count: changedTotal })}</dt>
              <dd>
                {changedFiles.slice(0, 5).map((path, index) => (
                  <span key={path}>
                    {index > 0 ? ", " : ""}
                    <code>{path}</code>
                  </span>
                ))}
                {changedFiles.length > 5 && (
                  <details className="workflow-changed-more">
                    <summary>
                      {t("+{count} more files", {
                        count: changedFiles.length - 5,
                      })}
                    </summary>
                    <ul>
                      {changedFiles.slice(5).map((path) => (
                        <li key={path}>
                          <code>{path}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {changedTruncated &&
                  (changedFiles.length === 0 ? (
                    <span>
                      {t("Summary truncated ({total} files changed).", {
                        total: changedTotal,
                      })}
                    </span>
                  ) : (
                    <p className="inspector-note">
                      {t(
                        "Showing {shown} of {total} changed files (summary truncated).",
                        { shown: changedFiles.length, total: changedTotal },
                      )}
                    </p>
                  ))}
              </dd>
            </>
          )}
          {duration && (
            <>
              <dt>{t("Time elapsed")}</dt>
              <dd>{duration}</dd>
            </>
          )}
        </dl>
      )}
      {d?.cleanup.reason && <p>{tx(d.cleanup.reason)}</p>}
    </>
  );
}

export function WorkflowLine({
  client,
  run,
  defaultExpanded = false,
  canCancelWorkflow,
  onOpen,
  onOpenStep,
  onDiscuss,
  onChanged,
}: {
  client: ServiceClient;
  run: WorkflowRun;
  defaultExpanded?: boolean;
  canCancelWorkflow?: CanCancelWorkflow;
  onOpen(): void;
  onOpenStep?(step: WorkflowStep): void;
  onDiscuss?(text: string): void;
  onChanged?(): void;
}) {
  const { t, tx } = useT();
  const goal = useId();
  const bodyId = useId();
  // Preserve explicit user collapse/expand across live polls while allowing a
  // running delivery that settles into the latest outcome to auto-expand once.
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const expanded = userToggled ?? defaultExpanded;
  const { busy, error, stop } = useWorkflowStop(
    client,
    run,
    canCancelWorkflow,
    onChanged,
  );
  const live = workflowLive(run);
  // A completed delivery that departed from its agreement says so here.
  const deviations =
    run.status === "completed" ? (run.deviations?.length ?? 0) : 0;
  const deviated = !deviations
    ? ""
    : deviations === 1
      ? t("delivered with 1 deviation")
      : t("delivered with {count} deviations", { count: deviations });
  const join = (parts: string[]) => parts.filter(Boolean).join(" · ");
  const d = run.delivery;
  const unmerged = d?.integration.status === "branch" ? d : undefined;
  const commit = merged(run);
  const lead = join([
    unmerged ? branchWarning(unmerged, t) : "",
    tx(run.status),
  ]);
  const tail = join([
    commit
      ? t("merged {commit}", { commit: commit.slice(0, 7) })
      : !d && run.stage && run.execution && run.status === "completed"
        ? t("Working copy updated")
        : "",
    workflowDuration(run, t),
  ]);
  const reason =
    unmerged?.integration.reason ||
    d?.cleanup.reason ||
    (!live && run.status !== "completed"
      ? run.notice.split("\n").find((line) => line.trim())
      : "");
  const state = join([lead, deviated, tail]);
  const parallelSteps = run.steps.filter(
    (step) =>
      Boolean(step.childRunId) ||
      (step.status === "running" &&
        !["check", "checkpoint", "git"].includes(step.kind)),
  );
  return (
    <article
      className={`workflow-line ${run.status}${expanded ? " expanded" : ""}`}
      data-research={research(run) || undefined}
      data-unmerged={!!unmerged || undefined}
      aria-labelledby={goal}
    >
      {/* display:contents keeps the open and Stop buttons on the line's flex
          row; the progress body takes a full row below them. */}
      <div className="workflow-line-head">
        <button
          type="button"
          className="workflow-line-open"
          aria-expanded={expanded}
          aria-controls={bodyId}
          title={
            expanded ? t("Hide workflow progress") : t("Show workflow progress")
          }
          onClick={() => setUserToggled((shown) => !(shown ?? defaultExpanded))}
        >
          <span className={`agent-dot ${run.status}`} aria-hidden="true" />
          <span className="workflow-line-goal" id={goal}>
            {run.goal}
          </span>
          {live ? (
            <ElapsedClock at={run.diagnostics?.acceptedAt} run={run} />
          ) : (
            <span
              className={`workflow-line-meta ep-state ${run.status}`}
              title={state}
            >
              {deviated ? (
                <>
                  {`${lead} · `}
                  <span className="workflow-line-deviation">
                    <FiAlertTriangle aria-hidden="true" />
                    {deviated}
                  </span>
                  {tail && ` · ${tail}`}
                </>
              ) : (
                state
              )}
            </span>
          )}
          <FiChevronDown className="workflow-line-chevron" aria-hidden="true" />
        </button>
        {live && (
          <button
            type="button"
            className="ghost workflow-line-stop"
            aria-label={t("Cancel workflow — request stop")}
            title={t("Cancel workflow — request stop")}
            disabled={busy || !canCancelWorkflow?.(run)}
            onClick={stop}
          >
            <FiSquare aria-hidden="true" />
            {t("Stop")}
          </button>
        )}
      </div>
      {live && busy && (
        <p role="status">
          {t("Stop requested; settlement is not yet confirmed.")}
        </p>
      )}
      {error ? (
        <p className="workflow-line-reason" role="alert">
          {describeError(t, error)}
        </p>
      ) : (
        !expanded &&
        reason && (
          <p className="workflow-line-reason" title={reason}>
            {tx(reason)}
          </p>
        )
      )}
      {parallelSteps.length >= 2 && (live || expanded) && (
        <section
          className="workflow-parallel-matrix"
          aria-label={t("Subagents in this run")}
        >
          <p className="workflow-parallel-head">
            {live
              ? t("Waiting for parallel steps to finish")
              : t("Subagents in this run")}
          </p>
          <div className="workflow-parallel-grid">
            {parallelSteps.map((step) => {
              const label = workflowAgentLabel(step.id);
              const started = step.timing?.startedAt;
              const settled = step.timing?.settledAt;
              const elapsed =
                started && settled && settled >= started
                  ? formatElapsed(Math.round((settled - started) / 1000), t)
                  : "";
              const clickable = Boolean(step.childRunId && onOpenStep);
              return clickable ? (
                <button
                  type="button"
                  key={step.id}
                  className={`workflow-parallel-card ${step.status}`}
                  title={step.live?.currentTarget || label}
                  onClick={() => onOpenStep?.(step)}
                >
                  <span
                    className={`agent-dot ${step.status}`}
                    aria-hidden="true"
                  />
                  <span className="workflow-parallel-name">{label}</span>
                  <span className="workflow-parallel-meta">
                    {step.status === "running" && started ? (
                      <ElapsedClock at={started} />
                    ) : (
                      elapsed || tx(step.status)
                    )}
                    {step.live?.toolCount !== undefined
                      ? ` / ${step.live.toolCount}⚙`
                      : ""}
                  </span>
                </button>
              ) : (
                <div
                  key={step.id}
                  className={`workflow-parallel-card ${step.status}`}
                >
                  <span
                    className={`agent-dot ${step.status}`}
                    aria-hidden="true"
                  />
                  <span className="workflow-parallel-name">{label}</span>
                  <span className="workflow-parallel-meta">
                    {step.status === "running" && started ? (
                      <ElapsedClock at={started} />
                    ) : (
                      elapsed || tx(step.status)
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {expanded && (
        <WorkflowLineProgress
          id={bodyId}
          run={run}
          onDiscuss={onDiscuss}
          onOpen={onOpen}
          onOpenStep={onOpenStep}
        />
      )}
    </article>
  );
}

/** The line's expanded progress: where the run stands, what it is doing now,
 * and, once settled, its outcome. Every fact is read from the polled run; the
 * main-area workflow view keeps the complete steps, checks and diagnostics. */
export function WorkflowLineProgress({
  run,
  now,
  id,
  onOpen,
  onOpenStep,
  onDiscuss,
}: {
  run: WorkflowRun;
  now?: number;
  id?: string;
  onOpen(): void;
  onOpenStep?(step: WorkflowStep): void;
  onDiscuss?(text: string): void;
}) {
  const { t } = useT();
  const live = workflowLive(run);
  return (
    <div className="workflow-line-body" id={id}>
      {research(run) ? <p>{t("Research")}</p> : <WorkflowStages run={run} />}
      {live && <CurrentSteps run={run} now={now} />}

      <AssignmentBoard
        run={run}
        steps={run.steps}
        partial={(run.stepsBefore ?? 0) > 0}
        onOpen={onOpenStep}
      />
      {!!run.deviations?.length && <Deviations run={run} />}
      {!live && <WorkflowOutcome run={run} onDiscuss={onDiscuss} />}
      <p className="workflow-line-actions">
        <button type="button" className="ghost" onClick={onOpen}>
          {t("Open workflow details")}
        </button>
      </p>
    </div>
  );
}
