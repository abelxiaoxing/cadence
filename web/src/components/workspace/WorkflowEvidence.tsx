/** Recorded task, verification and delivery evidence, independent of paging and timers. */
import { Fragment } from "react";
import {
  FiAlertTriangle,
  FiCheckCircle,
  FiClock,
  FiSlash,
  FiXCircle,
} from "react-icons/fi";
import {
  type DeliveryArtifact,
  type DeliveryObservation,
  deliveryLabels,
  stepDisplayState,
  type WorkflowRun,
  type WorkflowStep,
} from "../../../../src/service/contracts/workflow.ts";
import { type Translator, useT } from "../../i18n/locale";
import {
  type AssignmentState,
  assignmentCounts,
  assignmentRows,
  checkSetAside,
  describeCounts,
  researchLabel,
  workflowAgentLabel,
} from "../../navigation/workflow-assignments";
import { HalfRingSpinner } from "./ChatSteps";

/** Preserve the owner's native status, including historical exceptions. */
export function WorkflowStepSummary({
  run,
  step,
}: {
  run: WorkflowRun;
  step: WorkflowStep;
}) {
  const { t, tx } = useT();
  const assignment = workflowAgentLabel(step.id);
  const question = step.kind === "research" && researchLabel(assignment, t);
  return (
    <>
      <span className="workflow-step-name">
        {question ||
          (assignment === step.kind
            ? tx(step.kind)
            : `${tx(step.kind)} · ${assignment}`)}
      </span>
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

export function acceptanceLabel(
  record: NonNullable<DeliveryObservation["acceptance"]>,
  t: Translator["t"],
) {
  if (record.waived?.length)
    return t(
      "Accepted with {count} of {total} checks set aside by a recorded deviation; the others and the automatic Agent review passed",
      { count: record.waived.length, total: record.checks.length },
    );
  if (record.review) return t("Checks and automatic Agent review passed");
  return checkLabel(record, t);
}
export function checkLabel(
  record: { caseCount?: number; testFileCount?: number },
  t: Translator["t"],
) {
  if (record.testFileCount)
    return t("{count} verified test file(s) and repository checks passed", {
      count: record.testFileCount,
    });
  return record.caseCount
    ? t("{count} named case(s) and repository checks passed", {
        count: record.caseCount,
      })
    : t("Required commands and repository checks passed");
}
/** Every deviation the run recorded: what could not be met as written, why,
 * what was delivered instead and which declared checks it set aside. */
export function Deviations({ run }: { run: WorkflowRun }) {
  const { t } = useT();
  const deviations = run.deviations ?? [];
  if (!deviations.length) return null;
  return (
    <section
      className="workflow-deviations"
      aria-label={t("Deviations from the agreement")}
    >
      <h3>
        <FiAlertTriangle aria-hidden="true" />
        {t("Deviations from the agreement: {count}", {
          count: deviations.length,
        })}
      </h3>
      <ol>
        {deviations.map((deviation) => (
          <li key={`${deviation.revision}:${deviation.item}`}>
            <dl>
              <dt>{t("Could not be met")}</dt>
              <dd>{deviation.item}</dd>
              <dt>{t("Why")}</dt>
              <dd>{deviation.reason}</dd>
              <dt>{t("Delivered instead")}</dt>
              <dd>{deviation.delivered}</dd>
              <dt>{t("Checks set aside")}</dt>
              <dd>
                {deviation.waives.length
                  ? deviation.waives.map((name) => (
                      <code key={name}>{name}</code>
                    ))
                  : t("None")}
              </dd>
              <dt>{t("Recorded at")}</dt>
              <dd>
                {t("route revision {revision}", {
                  revision: deviation.revision,
                })}
              </dd>
            </dl>
          </li>
        ))}
      </ol>
    </section>
  );
}

function AssignmentIcon({ state }: { state: AssignmentState }) {
  return state === "running" ? (
    <HalfRingSpinner />
  ) : state === "completed" ? (
    <FiCheckCircle aria-hidden="true" />
  ) : state === "failed" ? (
    <FiXCircle aria-hidden="true" />
  ) : state === "superseded" ? (
    <FiSlash aria-hidden="true" />
  ) : (
    <FiClock aria-hidden="true" />
  );
}
/** What is recorded about an assignment's own worktree, in words. */
function worktreeFacts(artifact: DeliveryArtifact, t: Translator["t"]) {
  return [
    t("own worktree"),
    artifact.applied ? t("integrated") : "",
    artifact.state === "retained" ? t("kept for inspection") : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
/** The assignments of the run's current route and where each stands, each
 * with the listed steps that carry its ID: the agreement's, as plan revisions
 * left them. States come from the run, never from its steps. */
export function AssignmentBoard({
  run,
  steps,
  partial = false,
  onOpen,
}: {
  run: WorkflowRun;
  /** The steps shown: the newest page, or an earlier one being read. */
  steps: readonly WorkflowStep[];
  /** Other step pages exist, so the grouping below is not every step. */
  partial?: boolean;
  onOpen?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  const counts = assignmentCounts(run);
  if (!counts) return null;
  return (
    <section className="workflow-board" aria-label={t("Assignments")}>
      <h3>
        {t("Assignments")}
        <span className="workflow-board-counts">
          {describeCounts(counts, t)}
        </span>
      </h3>
      {partial && (
        <p className="inspector-note">{t("Showing steps on this page.")}</p>
      )}
      <ul>
        {assignmentRows(run, steps).map(({ task, steps: own, artifact }) => (
          <li className="workflow-task" key={task.id}>
            <span className={`workflow-task-state ${task.state}`}>
              <AssignmentIcon state={task.state} />
              {tx(task.state)}
            </span>
            <div className="workflow-task-body">
              <div className="workflow-task-title">
                <span>{task.title}</span>
                <code>{task.id}</code>
              </div>
              {(task.after.length > 0 ||
                artifact ||
                task.revision !== undefined) && (
                <div className="workflow-task-meta">
                  {task.revision !== undefined && (
                    <span className="workflow-task-revised">
                      {t(
                        task.state === "superseded"
                          ? "dropped by route revision {revision}"
                          : "added or rewritten by route revision {revision}",
                        { revision: task.revision },
                      )}
                    </span>
                  )}
                  {task.after.length > 0 && (
                    <span>
                      {t("after {ids}", { ids: task.after.join(", ") })}
                    </span>
                  )}
                  {artifact && (
                    <span className="workflow-task-worktree">
                      {worktreeFacts(artifact, t)}
                    </span>
                  )}
                </div>
              )}
              {artifact?.state === "retained" && (
                <code className="workflow-task-path">{artifact.path}</code>
              )}
              {own.length > 0 && (
                <div className="workflow-task-steps">
                  {own.map((step) =>
                    step.childRunId && onOpen ? (
                      <button
                        type="button"
                        className="ghost"
                        key={step.id}
                        title={t("Open subagent context")}
                        onClick={() => onOpen(step)}
                      >
                        {`${tx(step.kind)} · ${tx(stepDisplayState(step))}`}
                      </button>
                    ) : (
                      <span key={step.id}>
                        {`${tx(step.kind)} · ${tx(stepDisplayState(step))}`}
                      </span>
                    ),
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Only owner-recorded facts; an accepted candidate is not an applied merge. */
export function DeliveryDetails({
  delivery: d,
  status,
}: {
  delivery: DeliveryObservation;
  status: WorkflowRun["status"];
}) {
  const { t, tx } = useT();
  const labels = deliveryLabels(d, status);
  const rows: [string, string][] = [
    [t("Task branch"), d.taskBranch],
    [t("Task worktree"), d.worktreeRoot],
    [
      t("Delivery target"),
      `${d.binding.target.branch} @ ${d.binding.target.head}`,
    ],
    [t("Worktree preparation"), tx(labels.preparation)],
    ...(d.lastCheckpoint !== undefined || d.checkpointCount !== undefined
      ? [
          [
            t("Last confirmed checkpoint"),
            `${d.lastCheckpoint ?? t(labels.missingCandidate)}${d.checkpointCount ? ` (${d.checkpointCount})` : ""}`,
          ] as [string, string],
        ]
      : []),
    [t("Candidate commit"), d.candidate ?? t(labels.missingCandidate)],
    [
      t("Candidate acceptance"),
      d.acceptance
        ? `${
            // A check a deviation set aside failed: never "checks passed".
            acceptanceLabel(d.acceptance, t)
          } · ${d.acceptance.candidate}${
            // Verified once, as part of several deliveries landed together.
            d.acceptance.group
              ? ` · ${t("together with other deliveries, as {tip}", {
                  tip: d.acceptance.group.tip,
                })}`
              : ""
          }`
        : t(labels.missingCandidate),
    ],
    [
      t("Local integration"),
      `${tx(labels.integration)}${d.integration.after ? ` · ${d.integration.after}` : ""}`,
    ],
    // How the branch was moved, once it was; retained runs show the checks
    // they once reran in the target checkout instead.
    ...(d.integration.sync
      ? [
          [
            t("Target branch update"),
            d.integration.sync.worktree
              ? d.integration.sync.backup
                ? t(
                    "Fast-forward in {worktree}; uncommitted changes to {count} files carried over, as they were in {backup}",
                    {
                      worktree: d.integration.sync.worktree,
                      count: d.integration.sync.fused?.length ?? 0,
                      backup: d.integration.sync.backup.ref,
                    },
                  )
                : t("Fast-forward in {worktree}", {
                    worktree: d.integration.sync.worktree,
                  })
              : t("Branch reference only; no worktree had it checked out"),
          ] as [string, string],
        ]
      : []),
    ...(d.postChecks === undefined
      ? []
      : [[t("Post-merge checks"), tx(d.postChecks)] as [string, string]]),
    [t("Worktree cleanup"), tx(labels.cleanup)],
  ];
  return (
    <section
      className="workflow-delivery"
      aria-label={t("Task branch delivery")}
    >
      <dl>
        {rows.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>
              <code>{value}</code>
            </dd>
          </Fragment>
        ))}
      </dl>
      {d.integration.reason && <p>{d.integration.reason}</p>}
      {d.cleanup.reason && <p>{d.cleanup.reason}</p>}
    </section>
  );
}
