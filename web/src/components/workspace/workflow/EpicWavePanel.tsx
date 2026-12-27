/** Rolling-wave Epic progress, 3-stage Wave DAG board (Phase 0 / Phase 1 /
 * Phase 2), subtask acceptance / spec dispute display, independent verifier
 * verdict & findings, and confirmed per-wave checkpoint rollback. */
import { useState } from "react";
import {
  FiAlertTriangle,
  FiCheckCircle,
  FiClock,
  FiGitBranch,
  FiLayers,
  FiRotateCcw,
  FiShield,
  FiSlash,
  FiXCircle,
} from "react-icons/fi";
import type {
  EpicMilestoneProjection,
  VerifierVerdict,
  WaveRecord,
  WaveTaskLedger,
} from "../../../../../src/service/contracts/epic.ts";
import type {
  WorkflowRun,
  WorkflowStep,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { describeError, type MessageKey, useT } from "../../../i18n/locale";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";
import { HalfRingSpinner } from "../ChatSteps";
import { type CanRecoverWorkflow, rollbackWave } from "./workflow-helpers";

export interface EpicWavePanelProps {
  run: WorkflowRun;
  client?: Pick<ServiceClient, "workbenchCommand">;
  canAct?: CanRecoverWorkflow;
  onChanged?(): void;
  onOpenStep?(step: WorkflowStep): void;
}

const STAGE_TITLES: readonly (readonly [0 | 1 | 2, MessageKey])[] = [
  [0, "Phase 0 · Contract / Skeleton"],
  [1, "Phase 1 · Parallel Worktrees"],
  [2, "Phase 2 · Serial Integration"],
];

function MilestoneIcon({
  status,
}: {
  status: EpicMilestoneProjection["status"];
}) {
  if (status === "done") return <FiCheckCircle aria-hidden="true" />;
  if (status === "active") return <HalfRingSpinner />;
  if (status === "blocked") return <FiAlertTriangle aria-hidden="true" />;
  return <FiClock aria-hidden="true" />;
}

function WaveTaskIcon({ state }: { state: WaveTaskLedger["state"] }) {
  if (state === "running") return <HalfRingSpinner />;
  if (state === "completed") return <FiCheckCircle aria-hidden="true" />;
  if (state === "failed") return <FiXCircle aria-hidden="true" />;
  if (state === "blocked") return <FiAlertTriangle aria-hidden="true" />;
  if (state === "canceled") return <FiSlash aria-hidden="true" />;
  return <FiClock aria-hidden="true" />;
}

function VerifierVerdictBlock({ verdict }: { verdict: VerifierVerdict }) {
  const { t, tx } = useT();
  const tone =
    verdict.verdict === "approved"
      ? "success"
      : verdict.verdict === "changes_requested"
        ? "warning"
        : "error";
  return (
    <section
      className={`epic-verifier ${verdict.verdict}`}
      data-tone={tone}
      aria-label={t("Independent verifier")}
    >
      <header className="epic-verifier-head">
        <span className="epic-verifier-title">
          <FiShield aria-hidden="true" />
          <strong>{t("Independent verifier")}</strong>
        </span>
        <span className={`epic-verdict-badge ${verdict.verdict}`}>
          {tx(verdict.verdict)}
        </span>
        <span className="epic-meta">
          {t("Attempt #{attempt}", { attempt: verdict.attempt })}
        </span>
      </header>
      <p className="epic-verifier-summary">{verdict.summary}</p>
      {verdict.contractDrift && (
        <p className="epic-verifier-drift">
          <strong>{t("Contract drift")}:</strong> {verdict.contractDrift}
        </p>
      )}
      {!!verdict.checkedCommands?.length && (
        <div className="epic-verifier-commands">
          <span>{t("Checked commands")}:</span>
          {verdict.checkedCommands.map((cmd) => (
            <code key={cmd}>{cmd}</code>
          ))}
        </div>
      )}
      {!!verdict.findings.length && (
        <div className="epic-verifier-findings-wrap">
          <h5>{t("Findings ({count})", { count: verdict.findings.length })}</h5>
          <ul className="epic-verifier-findings">
            {verdict.findings.map((finding) => (
              <li
                key={`${finding.severity}:${finding.path ?? ""}:${finding.acceptanceRef ?? ""}:${finding.detail}`}
                className={`epic-finding ${finding.severity}`}
              >
                <span className={`epic-finding-severity ${finding.severity}`}>
                  {tx(finding.severity)}
                </span>
                {finding.path && <code>{finding.path}</code>}
                <span>{finding.detail}</span>
                {finding.acceptanceRef && (
                  <code className="epic-finding-ref">
                    {finding.acceptanceRef}
                  </code>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function WaveTaskCard({
  task,
  step,
  onOpenStep,
}: {
  task: WaveTaskLedger;
  step?: WorkflowStep;
  onOpenStep?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  return (
    <li className={`epic-task ${task.state}`}>
      <div className="epic-task-head">
        <span className={`epic-task-state ${task.state}`}>
          <WaveTaskIcon state={task.state} />
          {tx(task.state)}
        </span>
        <span className="epic-task-title">{task.title}</span>
        <code>{task.id}</code>
        {step?.childRunId && onOpenStep && (
          <button
            type="button"
            className="ghost epic-task-open"
            onClick={() => onOpenStep(step)}
          >
            {t("Open subagent context")}
          </button>
        )}
      </div>
      {(task.after.length > 0 ||
        task.retries > 0 ||
        task.scopeViolations > 0) && (
        <div className="epic-task-meta">
          {task.after.length > 0 && (
            <span>{t("after {ids}", { ids: task.after.join(", ") })}</span>
          )}
          {task.retries > 0 && (
            <span>{t("Retries: {count}", { count: task.retries })}</span>
          )}
          {task.scopeViolations > 0 && (
            <span className="epic-task-warn">
              {t("Scope violations: {count}", {
                count: task.scopeViolations,
              })}
            </span>
          )}
        </div>
      )}
      <div className="epic-scope">
        <span className="epic-field-label">{t("Write scope")}:</span>
        {task.writeScope.allow.map((path) => (
          <code key={path}>{path}</code>
        ))}
        {!!task.writeScope.denyHotspots?.length && (
          <>
            <span className="epic-field-label">{t("Protected hotspots")}:</span>
            {task.writeScope.denyHotspots.map((path) => (
              <code key={path} className="epic-hotspot">
                {path}
              </code>
            ))}
          </>
        )}
      </div>
      {task.acceptance && (
        <div className="epic-acceptance">
          {task.acceptance.redBaseline && (
            <div className="epic-acceptance-row">
              <span className="epic-field-label">{t("Red baseline")}:</span>
              {task.acceptance.redBaseline.observed && (
                <span
                  className={`epic-badge ${task.acceptance.redBaseline.observed}`}
                >
                  {tx(task.acceptance.redBaseline.observed)}
                </span>
              )}
              <span>{task.acceptance.redBaseline.description}</span>
            </div>
          )}
          <div className="epic-acceptance-row">
            <span className="epic-field-label">{t("Green criteria")}:</span>
            <span>{task.acceptance.greenCriteria.description}</span>
            {task.acceptance.greenCriteria.outputAssertions && (
              <span className="epic-badge">{t("Output assertions")}</span>
            )}
          </div>
          {!!task.acceptance.protectedTestPaths?.length && (
            <div className="epic-acceptance-row">
              <span className="epic-field-label">
                {t("Protected tests ({count})", {
                  count: task.acceptance.protectedTestPaths.length,
                })}
                :
              </span>
              {task.acceptance.protectedTestPaths.map((path) => (
                <code key={path}>{path}</code>
              ))}
            </div>
          )}
        </div>
      )}
      {task.specDispute && (
        <div className="epic-dispute">
          <div className="epic-dispute-head">
            <FiAlertTriangle aria-hidden="true" />
            <strong>{t("Spec dispute")}</strong>
            <span className="epic-badge">{tx(task.specDispute.kind)}</span>
            {task.specDispute.protectedPath && (
              <code>{task.specDispute.protectedPath}</code>
            )}
          </div>
          <dl className="epic-dispute-dl">
            <dt>{t("Expected")}</dt>
            <dd>{task.specDispute.expected}</dd>
            <dt>{t("Observed")}</dt>
            <dd>{task.specDispute.observed}</dd>
            <dt>{t("Proposal")}</dt>
            <dd>{task.specDispute.proposal}</dd>
            {task.specDispute.resolution && (
              <>
                <dt>{t("Resolution")}</dt>
                <dd>
                  <strong>{tx(task.specDispute.resolution.verdict)}</strong>
                  {` · ${task.specDispute.resolution.note}`}
                </dd>
              </>
            )}
          </dl>
        </div>
      )}
    </li>
  );
}

function renderWaveCard({
  run,
  wave,
  isCurrent,
  client,
  canAct,
  confirming,
  busy,
  error,
  onStartConfirm,
  onCancelConfirm,
  onConfirmRollback,
  onOpenStep,
  t,
  tx,
}: {
  run: WorkflowRun;
  wave: WaveRecord;
  isCurrent: boolean;
  client?: Pick<ServiceClient, "workbenchCommand">;
  canAct?: CanRecoverWorkflow;
  confirming: boolean;
  busy: boolean;
  error: string;
  onStartConfirm(): void;
  onCancelConfirm(): void;
  onConfirmRollback(): Promise<void>;
  onOpenStep?(step: WorkflowStep): void;
  t: ReturnType<typeof useT>["t"];
  tx: ReturnType<typeof useT>["tx"];
}) {
  const canRollback = Boolean(
    client && wave.checkpointRef && wave.checkpointCommit,
  );
  const stages = STAGE_TITLES.map(([stage, label]) => ({
    stage,
    label,
    tasks: wave.tasks.filter((task) => task.stage === stage),
  })).filter((entry) => entry.tasks.length > 0);
  const stepByTask = new Map<string, WorkflowStep>();
  for (const step of run.steps) {
    if (step.childRunId) stepByTask.set(workflowAgentLabel(step.id), step);
  }
  return (
    <section
      key={wave.index}
      className={`epic-wave ${wave.status}${isCurrent ? " current" : ""}`}
      aria-label={t("Wave {index}", { index: wave.index + 1 })}
    >
      <header className="epic-wave-head">
        <div className="epic-wave-title">
          <strong>{t("Wave {index}", { index: wave.index + 1 })}</strong>
          <span className={`workflow-status ${wave.status}`}>
            {tx(wave.status)}
          </span>
          {wave.milestoneIds.map((id) => (
            <code key={id} className="epic-milestone-chip">
              {id}
            </code>
          ))}
          {wave.retries > 0 && (
            <span className="epic-meta">
              {t("Retries: {count}", { count: wave.retries })}
            </span>
          )}
        </div>
        {(wave.checkpointRef || wave.checkpointCommit) && (
          <div className="epic-checkpoint">
            <FiGitBranch aria-hidden="true" />
            <span className="epic-field-label">{t("Wave checkpoint")}:</span>
            {wave.checkpointRef && <code>{wave.checkpointRef}</code>}
            {wave.checkpointCommit && (
              <code>{wave.checkpointCommit.slice(0, 7)}</code>
            )}
            {canRollback && !confirming && (
              <button
                type="button"
                className="ghost epic-rollback-btn"
                disabled={busy || (canAct ? !canAct(run) : false)}
                onClick={onStartConfirm}
              >
                <FiRotateCcw aria-hidden="true" />
                {t("Rollback to Wave {index}", { index: wave.index + 1 })}
              </button>
            )}
          </div>
        )}
      </header>
      {confirming && wave.checkpointRef && (
        <div className="epic-confirm">
          <p>
            {t(
              "Confirm rollback to Wave {index}? Target branch will be restored to {ref} and later waves reset to pending.",
              { index: wave.index + 1, ref: wave.checkpointRef },
            )}
          </p>
          <div className="epic-confirm-actions">
            <button
              type="button"
              className="danger"
              disabled={busy || (canAct ? !canAct(run) : false)}
              onClick={onConfirmRollback}
            >
              {busy ? t("Rolling back…") : t("Confirm rollback")}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={onCancelConfirm}
            >
              {t("Cancel")}
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="epic-error">
          {describeError(t, error)}
        </p>
      )}
      {stages.length > 0 && (
        <div className="epic-phases">
          {stages.map(({ stage, label, tasks }) => (
            <div key={stage} className={`epic-phase stage-${stage}`}>
              <h5 className="epic-phase-head">{t(label)}</h5>
              <ul className="epic-task-list">
                {tasks.map((task) => (
                  <WaveTaskCard
                    key={task.id}
                    task={task}
                    step={stepByTask.get(task.id)}
                    onOpenStep={onOpenStep}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      {wave.verifierVerdict && (
        <VerifierVerdictBlock verdict={wave.verifierVerdict} />
      )}
    </section>
  );
}

/** Graceful no-op for legacy non-epic runs; displays overall milestone
 * progress, per-wave 3-stage DAG, acceptance specs, verifier verdicts, and
 * confirmed per-wave checkpoint rollbacks for rolling-wave Epic runs. */
export function EpicWavePanel({
  run,
  client,
  canAct,
  onChanged,
  onOpenStep,
}: EpicWavePanelProps) {
  const { t, tx } = useT();
  const [confirmingWave, setConfirmingWave] = useState<number | null>(null);
  const [busyWave, setBusyWave] = useState<number | null>(null);
  const [errorState, setErrorState] = useState<{
    waveIndex: number;
    code: string;
  } | null>(null);
  const epic = run.epic;
  if (!epic) return null;
  const totalMilestones = epic.milestones.length;
  const doneMilestones = epic.milestones.filter(
    (milestone) => milestone.status === "done",
  ).length;
  const percent = totalMilestones
    ? Math.round((doneMilestones / totalMilestones) * 100)
    : 0;
  const totalWaves = Math.max(1, epic.totalWaves);
  const currentWave = Math.min(epic.currentWave + 1, totalWaves);
  const confirmRollback = async (waveIndex: number) => {
    if (!client || busyWave !== null) return;
    setBusyWave(waveIndex);
    setErrorState(null);
    const code = await rollbackWave(client, run, waveIndex, canAct);
    setBusyWave(null);
    if (code) {
      setErrorState({ waveIndex, code });
      return;
    }
    setConfirmingWave(null);
    onChanged?.();
  };
  return (
    <div className="epic-panel">
      <section className="epic-milestones" aria-label={t("Epic milestones")}>
        <header className="epic-milestones-head">
          <span className="epic-milestones-title">
            <FiLayers aria-hidden="true" />
            <h4>{t("Epic milestones")}</h4>
          </span>
          <span className="epic-meta">
            {t("{count} / {total} completed", {
              count: doneMilestones,
              total: totalMilestones,
            })}
          </span>
          <span className="epic-meta">
            {t("Wave {current} of {total}", {
              current: currentWave,
              total: totalWaves,
            })}
          </span>
          <span className={`workflow-status ${epic.status}`}>
            {tx(epic.status)}
          </span>
        </header>
        {totalMilestones > 0 && (
          <div className="epic-progress-bar" aria-hidden="true">
            <span
              className={`epic-progress-fill ${epic.status}`}
              style={{ width: `${percent}%` }}
            />
          </div>
        )}
        {totalMilestones > 0 && (
          <ol className="epic-milestone-list">
            {epic.milestones.map((milestone) => (
              <li
                key={milestone.id}
                className={`epic-milestone ${milestone.status}`}
              >
                <span className={`epic-milestone-state ${milestone.status}`}>
                  <MilestoneIcon status={milestone.status} />
                  {tx(milestone.status)}
                </span>
                <div className="epic-milestone-body">
                  <div className="epic-milestone-name">
                    <code>{milestone.id}</code>
                    <strong>{milestone.title}</strong>
                  </div>
                  <p>{milestone.acceptance}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
      {epic.waves.length > 0 && (
        <section className="epic-waves" aria-label={t("Wave DAG")}>
          {epic.waves.map((wave) =>
            renderWaveCard({
              run,
              wave,
              isCurrent: wave.index === epic.currentWave,
              client,
              canAct,
              confirming: confirmingWave === wave.index,
              busy: busyWave === wave.index,
              error:
                errorState?.waveIndex === wave.index ? errorState.code : "",
              onStartConfirm: () => {
                setErrorState(null);
                setConfirmingWave(wave.index);
              },
              onCancelConfirm: () => {
                setConfirmingWave(null);
                setErrorState(null);
              },
              onConfirmRollback: () => confirmRollback(wave.index),
              onOpenStep,
              t,
              tx,
            }),
          )}
        </section>
      )}
    </div>
  );
}
