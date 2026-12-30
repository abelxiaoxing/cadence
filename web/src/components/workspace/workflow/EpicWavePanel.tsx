/** Unified rolling-wave Epic workspace: interactive segmented wave rail,
 * windowed milestone/wave accordion, wave-local subagent shortcut chips with
 * retry folding, live context-filled Phase 0/1/2 DAG rows with inline peek,
 * auxiliary planning/verification lane, independent verifier verdicts, and
 * confirmed per-wave checkpoint rollback. */
import { useMemo, useRef, useState } from "react";
import {
  FiAlertTriangle,
  FiBookmark,
  FiCheck,
  FiCheckCircle,
  FiChevronDown,
  FiClock,
  FiEye,
  FiGitBranch,
  FiLayers,
  FiPause,
  FiRotateCcw,
  FiShield,
  FiSlash,
  FiX,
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
import type { WorkbenchStreamClient } from "../../../client/observer";
import { useWorkbench } from "../../../client/use-workbench";
import type { RunReader } from "../../../client/workflow-observation";
import { describeError, type MessageKey, useT } from "../../../i18n/locale";
import { HalfRingSpinner } from "../ChatSteps";
import {
  assignStepsToWaves,
  collapseWaveSlots,
  formatMilestoneCopy,
  milestoneForWave,
  selectWaveShortcuts,
  type WaveSubagentEntry,
  type WaveSubagentSlot,
  waveLifecycleStages,
  waveSubagentEntries,
} from "./epic-projections";
import { StepElapsed } from "./RunTimeline";
import { MemberIcon, PeekTranscript } from "./SubagentTelemetry";
import {
  type CanRecoverWorkflow,
  formatElapsed,
  pauseWorkflow,
  rollbackWave,
  setWorkflowBreakpoints,
} from "./workflow-helpers";
import {
  memberSurface,
  type SubagentMember,
  type SurfaceTone,
  subagentMembers,
  timelineIssues,
} from "./workflow-telemetry";

export interface EpicWavePanelProps {
  run: WorkflowRun;
  /** Merged step pages when available from parent (`useStepPages`). */
  steps?: readonly WorkflowStep[];
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  now?: number;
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

const RECENT_DONE_WINDOW = 3;

function MilestoneIcon({
  status,
}: {
  status: EpicMilestoneProjection["status"] | WaveRecord["status"];
}) {
  if (status === "done" || status === "merged")
    return <FiCheckCircle aria-hidden="true" />;
  if (
    status === "active" ||
    status === "planning" ||
    status === "executing" ||
    status === "integrating" ||
    status === "verifying"
  )
    return <HalfRingSpinner />;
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

function entryTone(entry: WaveSubagentEntry): SurfaceTone {
  if (entry.status === "canceled") return "idle";
  if (entry.isActive) return "active";
  if (entry.issueCategory === "history" || entry.issueCategory === "recovered")
    return "idle";
  if (entry.isCurrentIssue)
    return entry.status === "partial" || entry.status === "blocked"
      ? "warning"
      : "error";
  if (entry.status === "completed") return "success";
  return "idle";
}

function entrySurface(entry: WaveSubagentEntry) {
  if (entry.member) {
    const surface = memberSurface(entry.member);
    if (
      entry.issueCategory === "history" ||
      entry.issueCategory === "recovered"
    ) {
      return { ...surface, "data-tone": "idle" as const };
    }
    return surface;
  }
  return { "data-tone": entryTone(entry) };
}

function EntryIcon({ entry }: { entry: WaveSubagentEntry }) {
  if (entry.member) {
    if (
      entry.issueCategory === "history" ||
      entry.issueCategory === "recovered"
    )
      return <FiClock aria-hidden="true" />;
    return <MemberIcon member={entry.member} />;
  }
  if (entry.status === "canceled") return <FiX aria-hidden="true" />;
  if (entry.isCurrentIssue) return <FiAlertTriangle aria-hidden="true" />;
  if (entry.status === "completed") return <FiCheck aria-hidden="true" />;
  return <span className={`agent-dot ${entry.status}`} aria-hidden="true" />;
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

/** Wave-local subagent shortcut chips rendered on collapsed milestone rows
 * (retry-folded, tail/active-prioritized, and archive-proof). */
function WaveShortcutStrip({
  slots,
  verdict,
  onOpenStep,
}: {
  slots: readonly WaveSubagentSlot[];
  verdict?: VerifierVerdict;
  onOpenStep?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  const selection = selectWaveShortcuts(slots, 4);
  if (!selection.visible.length && !selection.currentIssues && !verdict)
    return null;
  return (
    <div className="deck-shortcuts epic-wave-chips">
      {selection.visible.map((slot) => {
        const entry = slot.latest;
        const member = entry.member;
        const clickable = Boolean(entry.childRunId && onOpenStep);
        const info = [
          entry.title,
          member ? member.activity : tx(entry.status),
          member?.model,
          member?.context &&
            member.percent !== undefined &&
            `${member.context} · ${member.percent}%`,
          entry.step.live && `${t("Tools")} ${entry.step.live.toolCount}`,
          slot.priorFailures > 0 &&
            t("Earlier unsuccessful steps: {count}", {
              count: slot.priorFailures,
            }),
        ]
          .filter(Boolean)
          .join(" · ");
        const surface = entrySurface(entry);
        const content = (
          <>
            <EntryIcon entry={entry} />
            <span>{slot.number}</span>
            {member?.percent !== undefined && (
              <span className="deck-percent">{member.percent}%</span>
            )}
            {slot.priorFailures > 0 && (
              <span className="epic-chip-retry">↺{slot.priorFailures}</span>
            )}
          </>
        );
        return clickable ? (
          <button
            key={slot.slotKey}
            type="button"
            className={`deck-shortcut ${entry.status}`}
            title={info}
            {...surface}
            aria-label={`${t("Open subagent context")} ${slot.number} · ${info}`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenStep?.(entry.step);
            }}
          >
            {content}
          </button>
        ) : (
          <span
            key={slot.slotKey}
            className={`deck-shortcut ${entry.status}`}
            title={info}
            {...surface}
          >
            {content}
          </span>
        );
      })}
      {selection.hiddenCount > 0 && (
        <span
          className="deck-shortcuts-more"
          title={t("{count} subagents in this wave", {
            count: selection.totalRawAgents,
          })}
        >
          +{selection.hiddenCount}
        </span>
      )}
      {selection.currentIssues > 0 && (
        <span
          className="deck-issues"
          title={t("{count} need attention", {
            count: selection.currentIssues,
          })}
        >
          <FiAlertTriangle aria-hidden="true" />
          {selection.currentIssues}
        </span>
      )}
      {selection.currentIssues === 0 &&
        selection.recoveredCount + selection.historyCount > 0 && (
          <span
            className="epic-wave-muted-note"
            title={t("Recovered ({count})", {
              count: selection.recoveredCount + selection.historyCount,
            })}
          >
            ↺{selection.recoveredCount + selection.historyCount}
          </span>
        )}
      {verdict && (
        <span
          className={`epic-verdict-badge ${verdict.verdict}`}
          title={`${t("Independent verifier")}: ${tx(verdict.verdict)}`}
        >
          <FiShield aria-hidden="true" />
          {tx(verdict.verdict)}
        </span>
      )}
    </div>
  );
}

/** Per-wave 4-stage lifecycle strip (Plan -> Implement/Integrate -> Verify -> Merge). */
function WaveStageStrip({
  wave,
  slots,
  run,
}: {
  wave: WaveRecord;
  slots: readonly WaveSubagentSlot[];
  run: WorkflowRun;
}) {
  const { t } = useT();
  const stages = waveLifecycleStages(wave, slots, run);
  return (
    <ol
      className="workflow-stages epic-wave-stages"
      aria-label={t("Wave {index}", { index: wave.index + 1 })}
    >
      {stages.map((stage) => (
        <li
          key={stage.key}
          className={`workflow-stage ${stage.state}`}
          aria-current={stage.state === "current" ? "step" : undefined}
        >
          <span className="workflow-stage-dot" aria-hidden="true">
            {stage.state === "done" ? (
              <FiCheck />
            ) : stage.state === "failed" ? (
              <FiX />
            ) : stage.state === "current" ? (
              <HalfRingSpinner />
            ) : null}
          </span>
          <span className="workflow-stage-label">
            {t(stage.key)}
            {stage.detail && (
              <span className="epic-stage-retry"> {stage.detail}</span>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** Live context-filled Wave DAG task card combining `.deck-row` live telemetry
 * (context %, tool count, elapsed, inline PeekTranscript) with collapsible
 * WriteScope / AcceptanceSpec and prominent SpecDispute alerts. */
function WaveTaskCard({
  run,
  wave,
  task,
  entry,
  reader,
  workbenchStream,
  now,
  peeking,
  onTogglePeek,
  onOpenStep,
}: {
  run: WorkflowRun;
  wave: WaveRecord;
  task: WaveTaskLedger;
  entry?: WaveSubagentEntry;
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  now?: number;
  peeking: boolean;
  onTogglePeek?(stepId: string): void;
  onOpenStep?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  const member = entry?.member;
  const step = entry?.step;
  const canOpen = Boolean(step?.childRunId && onOpenStep);
  const canPeek = Boolean(step?.childRunId && reader && onTogglePeek);
  const surface = entry ? entrySurface(entry) : undefined;
  const showSpecOpen = Boolean(
    task.specDispute ||
      task.scopeViolations > 0 ||
      wave.status === "blocked" ||
      task.state === "failed" ||
      task.state === "blocked",
  );
  const hasSpecDetails = Boolean(
    task.writeScope.allow.length ||
      task.writeScope.denyHotspots?.length ||
      task.acceptance,
  );
  const liveActivity =
    step?.status === "running" && member ? member.activity : tx(task.state);

  return (
    <li className={`epic-task ${task.state}`}>
      <div className="epic-task-deck" {...(surface ?? {})}>
        {canOpen ? (
          <button
            type="button"
            className="ghost epic-task-main"
            title={[t("Open subagent context"), member?.model]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => step && onOpenStep?.(step)}
          >
            <span className={`epic-task-state ${task.state}`}>
              {entry ? (
                <EntryIcon entry={entry} />
              ) : (
                <WaveTaskIcon state={task.state} />
              )}
              {tx(task.state)}
            </span>
            <span className="epic-task-info">
              <span className="epic-task-title-row">
                <span className="epic-task-title">{task.title}</span>
                <code>{task.id}</code>
              </span>
              <span className="epic-task-live-line">
                <span>{liveActivity}</span>
                {step?.status === "running" && step.live && (
                  <span className="deck-row-tools">
                    {`${t("Tools")} ${step.live.toolCount}`}
                  </span>
                )}
              </span>
            </span>
            <span className="deck-row-stats">
              {member?.context && member.percent !== undefined && (
                <span className="deck-usage" title={member.context}>
                  {member.percent}%
                </span>
              )}
              {step && <StepElapsed step={step} now={now} />}
            </span>
          </button>
        ) : (
          <div className="epic-task-main static">
            <span className={`epic-task-state ${task.state}`}>
              <WaveTaskIcon state={task.state} />
              {tx(task.state)}
            </span>
            <span className="epic-task-info">
              <span className="epic-task-title-row">
                <span className="epic-task-title">{task.title}</span>
                <code>{task.id}</code>
              </span>
            </span>
          </div>
        )}
        {canPeek && step && (
          <button
            type="button"
            className="ghost deck-peek-toggle"
            aria-expanded={peeking}
            title={t("Peek subagent activity")}
            aria-label={`${t("Peek subagent activity")} · ${task.title}`}
            onClick={() => onTogglePeek?.(step.id)}
          >
            <FiEye aria-hidden="true" />
          </button>
        )}
        {peeking && step?.childRunId && reader && (
          <div className="deck-peek">
            <PeekTranscript
              client={reader}
              workbenchStream={workbenchStream}
              runId={run.id}
              stepId={step.id}
              live={step.status === "running"}
            />
          </div>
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
            <span>
              {t("Assignment retry counter: {count}", { count: task.retries })}
            </span>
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

      {hasSpecDetails && (
        <details className="epic-task-spec" open={showSpecOpen}>
          <summary>{t("Scope & acceptance")}</summary>
          <div className="epic-task-spec-body">
            <div className="epic-scope">
              <span className="epic-field-label">{t("Write scope")}:</span>
              {task.writeScope.allow.map((path) => (
                <code key={path}>{path}</code>
              ))}
              {!!task.writeScope.denyHotspots?.length && (
                <>
                  <span className="epic-field-label">
                    {t("Protected hotspots")}:
                  </span>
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
                    <span className="epic-field-label">
                      {t("Red baseline")}:
                    </span>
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
                  <span className="epic-field-label">
                    {t("Green criteria")}:
                  </span>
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
          </div>
        </details>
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

/** Non-DAG wave subagents (route-plan, repairs, independent verifier, or single
 * Engineer workers) with live telemetry, peek, and full clickable attempt history. */
function WaveAuxAgentsLane({
  run,
  slots,
  reader,
  workbenchStream,
  now,
  peekStepId,
  onTogglePeek,
  onOpenStep,
}: {
  run: WorkflowRun;
  slots: readonly WaveSubagentSlot[];
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  now?: number;
  peekStepId: string | null;
  onTogglePeek(stepId: string): void;
  onOpenStep?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  const auxSlots = slots.filter((slot) => !slot.isDagTask);
  if (!auxSlots.length) return null;
  const hasAttention = auxSlots.some(
    (slot) => slot.latest.isActive || slot.latest.isCurrentIssue,
  );
  const totalAttempts = auxSlots.reduce(
    (sum, slot) => sum + slot.attempts.length,
    0,
  );
  const totalRetries = auxSlots.reduce(
    (sum, slot) => sum + slot.priorFailures,
    0,
  );
  return (
    <details className="epic-aux-agents" open={hasAttention}>
      <summary className="epic-aux-summary">
        <span>
          {t("Planning & verification ({count})", { count: totalAttempts })}
        </span>
        {totalRetries > 0 && (
          <span className="epic-meta">
            {t("Recovered ({count})", { count: totalRetries })}
          </span>
        )}
      </summary>
      <ul className="epic-aux-list">
        {auxSlots.map((slot) => {
          const entry = slot.latest;
          const member = entry.member;
          const surface = entrySurface(entry);
          const peeking = peekStepId === entry.stepId;
          const canOpen = Boolean(entry.childRunId && onOpenStep);
          const canPeek = Boolean(entry.childRunId && reader);
          return (
            <li key={slot.slotKey} className="epic-aux-item">
              <div className="deck-row" {...surface}>
                <button
                  type="button"
                  className="ghost deck-row-open"
                  disabled={!canOpen}
                  title={[
                    canOpen ? t("Open subagent context") : undefined,
                    member?.model,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  onClick={() => canOpen && onOpenStep?.(entry.step)}
                >
                  <EntryIcon entry={entry} />
                  <span className="deck-row-name">
                    <strong>{entry.title}</strong>
                    <span className="deck-row-kind">
                      {tx(entry.kind)}
                      {slot.priorFailures > 0 && ` · ↺${slot.priorFailures}`}
                    </span>
                  </span>
                  <span className="deck-row-info">
                    <span>{member ? member.activity : tx(entry.status)}</span>
                    {entry.step.status === "running" && entry.step.live && (
                      <span className="deck-row-tools">
                        {`${t("Tools")} ${entry.step.live.toolCount}`}
                      </span>
                    )}
                  </span>
                  <span className="deck-row-stats">
                    {member?.context && member.percent !== undefined && (
                      <span className="deck-usage" title={member.context}>
                        {member.percent}%
                      </span>
                    )}
                    <StepElapsed step={entry.step} now={now} />
                  </span>
                </button>
                {canPeek && (
                  <button
                    type="button"
                    className="ghost deck-peek-toggle"
                    aria-expanded={peeking}
                    title={t("Peek subagent activity")}
                    aria-label={`${t("Peek subagent activity")} · ${entry.title}`}
                    onClick={() => onTogglePeek(entry.stepId)}
                  >
                    <FiEye aria-hidden="true" />
                  </button>
                )}
                {peeking && reader && (
                  <div className="deck-peek">
                    <PeekTranscript
                      client={reader}
                      workbenchStream={workbenchStream}
                      runId={run.id}
                      stepId={entry.stepId}
                      live={entry.isActive}
                    />
                  </div>
                )}
              </div>
              {slot.attempts.length > 1 && onOpenStep && (
                <div className="epic-aux-attempts">
                  {slot.attempts.map((attempt, idx) => (
                    <button
                      key={attempt.stepId}
                      type="button"
                      className={`ghost epic-attempt-pill ${attempt.status}`}
                      title={`${attempt.label} · ${tx(attempt.status)}`}
                      onClick={() => onOpenStep(attempt.step)}
                    >
                      #{idx + 1} · {tx(attempt.status)}
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** Graceful no-op for legacy non-epic runs; displays unified rolling-wave
 * Epic progress, segmented wave rail, windowed milestone/wave accordion with
 * wave-local subagent shortcuts, live DAG telemetry, verifier verdicts, and
 * confirmed per-wave checkpoint rollbacks. */
export function EpicWavePanel({
  run,
  steps: suppliedSteps,
  reader,
  workbenchStream,
  now,
  client,
  canAct,
  onChanged,
  onOpenStep,
}: EpicWavePanelProps) {
  const translator = useT();
  const { t, tx } = translator;
  const [expandedWaves, setExpandedWaves] = useState<Record<number, boolean>>(
    {},
  );
  const [showEarlierDone, setShowEarlierDone] = useState(false);
  const [showPending, setShowPending] = useState(false);
  const [peekStepId, setPeekStepId] = useState<string | null>(null);
  const [confirmingWave, setConfirmingWave] = useState<number | null>(null);
  const [busyWave, setBusyWave] = useState<number | null>(null);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [bpBusy, setBpBusy] = useState<string | null>(null);
  const [controlError, setControlError] = useState("");
  const [showRevisions, setShowRevisions] = useState(false);
  const [errorState, setErrorState] = useState<{
    waveIndex: number;
    code: string;
  } | null>(null);
  const waveRefs = useRef(new Map<number, HTMLElement>());

  const epic = run.epic;
  const isV2 = epic?.schema === "cadence-epic/2";
  const noopReader = useMemo<Pick<ServiceClient, "workbenchRead">>(
    () => ({
      workbenchRead: async () => ({
        kind: "error",
        error: { code: "unavailable", effect: "none", recovery: "observe" },
      }),
    }),
    [],
  );
  const revisionsRead = useWorkbench(
    reader ?? noopReader,
    reader && showRevisions && isV2
      ? { kind: "workflow-revisions", id: run.id }
      : null,
  );
  const steps = suppliedSteps ?? run.steps;
  const effectiveRun = useMemo(
    () => (steps === run.steps ? run : { ...run, steps: [...steps] }),
    [run, steps],
  );
  const stepWaves = useMemo(
    () => assignStepsToWaves(effectiveRun, steps),
    [effectiveRun, steps],
  );
  const { byId: issuesById } = useMemo(
    () => timelineIssues(effectiveRun, steps),
    [effectiveRun, steps],
  );
  const membersByStepId = useMemo(() => {
    const map = new Map<string, SubagentMember>();
    for (const member of subagentMembers([effectiveRun], translator)) {
      map.set(member.step.id, member);
    }
    return map;
  }, [effectiveRun, translator]);

  if (!epic) return null;

  const totalMilestones = epic.milestones.length;
  const doneMilestones = epic.milestones.filter(
    (milestone) => milestone.status === "done",
  ).length;
  const totalWaves = Math.max(1, epic.totalWaves);
  const currentWaveIndex = Math.max(
    0,
    Math.min(epic.currentWave, Math.max(0, epic.waves.length - 1)),
  );
  const currentWaveDisplay = Math.min(epic.currentWave + 1, totalWaves);
  const isMultiWave = totalWaves > 1;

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

  const isWaveExpanded = (wave: WaveRecord) => {
    if (Object.hasOwn(expandedWaves, wave.index))
      return expandedWaves[wave.index];
    if (!isMultiWave) return true;
    if (wave.index === currentWaveIndex || wave.status === "blocked")
      return true;
    if (totalWaves <= 2 && wave.status !== "pending") return true;
    return false;
  };

  const toggleWave = (waveIndex: number) => {
    const wave = epic.waves.find((w) => w.index === waveIndex);
    if (!wave) return;
    const next = !isWaveExpanded(wave);
    setExpandedWaves((prev) => ({ ...prev, [waveIndex]: next }));
  };

  const jumpToWave = (waveIndex: number) => {
    const wave = epic.waves.find((w) => w.index === waveIndex);
    if (!wave) return;
    if (waveIndex < currentWaveIndex) setShowEarlierDone(true);
    if (waveIndex > currentWaveIndex && wave.status === "pending")
      setShowPending(true);
    setExpandedWaves((prev) => ({ ...prev, [waveIndex]: true }));
    requestAnimationFrame(() => {
      waveRefs.current
        .get(waveIndex)
        ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    });
  };

  const togglePeek = (stepId: string) =>
    setPeekStepId((current) => (current === stepId ? null : stepId));

  // Partition waves for windowed rendering on multi-wave Epics.
  const earlierDoneWaves: WaveRecord[] = [];
  const mainWaves: WaveRecord[] = [];
  const pendingWaves: WaveRecord[] = [];

  for (const wave of epic.waves) {
    const settled = wave.status === "done" || wave.status === "merged";
    if (isMultiWave && wave.index < currentWaveIndex && settled) {
      earlierDoneWaves.push(wave);
    } else if (
      isMultiWave &&
      wave.index > currentWaveIndex &&
      wave.status === "pending" &&
      wave.tasks.length === 0
    ) {
      pendingWaves.push(wave);
    } else {
      mainWaves.push(wave);
    }
  }

  const foldedDoneCount =
    showEarlierDone || earlierDoneWaves.length <= RECENT_DONE_WINDOW
      ? 0
      : earlierDoneWaves.length - RECENT_DONE_WINDOW;
  const visibleDoneWaves = foldedDoneCount
    ? earlierDoneWaves.slice(foldedDoneCount)
    : earlierDoneWaves;

  const breakpoints = epic.breakpoints ?? [];
  const canControlV2 = Boolean(client) && isV2 && (canAct ? canAct(run) : true);
  const isRunningV2 = isV2 && run.status === "running";
  const isNonTerminalV2 =
    isV2 && (run.status === "running" || run.status === "paused");

  const handlePauseMode = async (
    mode: "after-wave" | "now" | "cancel-pending",
  ) => {
    if (!client || pauseBusy) return;
    setPauseBusy(true);
    setControlError("");
    const code = await pauseWorkflow(client, run, mode, canAct);
    setPauseBusy(false);
    if (code) {
      setControlError(code);
      return;
    }
    onChanged?.();
  };

  const toggleBreakpoint = async (milestoneId: string) => {
    if (!client || bpBusy) return;
    setBpBusy(milestoneId);
    setControlError("");
    const next = breakpoints.includes(milestoneId)
      ? breakpoints.filter((id) => id !== milestoneId)
      : [...breakpoints, milestoneId];
    const code = await setWorkflowBreakpoints(client, run, next, canAct);
    setBpBusy(null);
    if (code) {
      setControlError(code);
      return;
    }
    onChanged?.();
  };

  const renderWaveItem = (wave: WaveRecord) => {
    const isCurrent = wave.index === currentWaveIndex;
    const expanded = isWaveExpanded(wave);
    const milestone = milestoneForWave(epic.milestones, wave);
    const copy = milestone
      ? formatMilestoneCopy(milestone.title, milestone.acceptance)
      : {
          headline: t("Wave {index}", { index: wave.index + 1 }),
          detail: "",
        };
    const entries = waveSubagentEntries(
      wave,
      steps,
      stepWaves,
      issuesById,
      membersByStepId,
    );
    const slots = collapseWaveSlots(entries);
    const taskEntryById = new Map<string, WaveSubagentEntry>();
    for (const entry of entries) {
      if (entry.taskId) taskEntryById.set(entry.taskId, entry);
    }
    const stages = STAGE_TITLES.map(([stage, label]) => ({
      stage,
      label,
      tasks: wave.tasks.filter((task) => task.stage === stage),
    })).filter((entry) => entry.tasks.length > 0);
    const canRollback = Boolean(
      client && wave.checkpointRef && wave.checkpointCommit,
    );
    const confirming = confirmingWave === wave.index;
    const busy = busyWave === wave.index;
    const error = errorState?.waveIndex === wave.index ? errorState.code : "";
    const activeSlots = slots.filter((s) => s.latest.isActive).length;
    const doneSlots = slots.filter(
      (s) => s.latest.status === "completed",
    ).length;
    const end =
      wave.settledAt ??
      (run.status === "paused"
        ? (epic.activePause?.createdAt ??
          epic.activeBreaker?.createdAt ??
          run.diagnostics?.settledAt)
        : (now ?? Date.now()));
    const waveElapsed =
      wave.startedAt != null && end != null
        ? formatElapsed(
            Math.max(0, Math.round((end - wave.startedAt) / 1000)),
            t,
          )
        : "";
    const statusForIcon = milestone?.status ?? wave.status;

    return (
      <section
        key={wave.index}
        ref={(node) => {
          if (node) waveRefs.current.set(wave.index, node);
          else waveRefs.current.delete(wave.index);
        }}
        className={`epic-wave ${wave.status}${isCurrent ? " current" : ""}${expanded ? " expanded" : " collapsed"}`}
        data-wave-index={wave.index}
        aria-label={t("Wave {index}", { index: wave.index + 1 })}
      >
        <header className="epic-wave-row-head">
          <button
            type="button"
            className="ghost epic-wave-toggle"
            aria-expanded={expanded}
            onClick={() => toggleWave(wave.index)}
          >
            <span className={`epic-milestone-state ${statusForIcon}`}>
              <MilestoneIcon status={wave.status} />
              {tx(milestone?.status ?? wave.status)}
            </span>
            <span className="epic-wave-ids">
              {wave.milestoneIds.map((id) => (
                <code key={id} className="epic-milestone-chip">
                  {id}
                </code>
              ))}
            </span>
            <span className="epic-wave-headline" title={copy.headline}>
              {copy.headline}
            </span>
            {waveElapsed && (
              <span className="epic-meta epic-wave-elapsed">{waveElapsed}</span>
            )}
            <FiChevronDown className="epic-wave-chevron" aria-hidden="true" />
          </button>

          <div className="epic-wave-row-aside">
            {!expanded ? (
              <WaveShortcutStrip
                slots={slots}
                verdict={wave.verifierVerdict}
                onOpenStep={onOpenStep}
              />
            ) : (
              slots.length > 0 && (
                <span className="epic-meta epic-wave-slot-summary">
                  {activeSlots > 0
                    ? t("{done}/{total} · {active} running", {
                        done: doneSlots,
                        total: slots.length,
                        active: activeSlots,
                      })
                    : t("{done}/{total} subagents", {
                        done: doneSlots,
                        total: slots.length,
                      })}
                </span>
              )
            )}
          </div>
        </header>

        {expanded && (
          <div className="epic-wave-body">
            {isMultiWave && (
              <WaveStageStrip wave={wave} slots={slots} run={run} />
            )}

            {copy.detail && (
              <p className="epic-milestone-detail">{copy.detail}</p>
            )}

            {isNonTerminalV2 &&
              client &&
              wave.status === "pending" &&
              wave.milestoneIds[0] && (
                <div className="epic-wave-meta-bar">
                  <button
                    type="button"
                    className={`ghost epic-breakpoint-btn${breakpoints.includes(wave.milestoneIds[0]) ? " active" : ""}`}
                    disabled={
                      bpBusy !== null || (canAct ? !canAct(run) : false)
                    }
                    data-breakpoint-toggle={wave.milestoneIds[0]}
                    onClick={() => toggleBreakpoint(wave.milestoneIds[0])}
                  >
                    <FiBookmark aria-hidden="true" />
                    {breakpoints.includes(wave.milestoneIds[0])
                      ? t("Remove breakpoint")
                      : t("Pause before this wave")}
                  </button>
                </div>
              )}

            {(wave.retries > 0 ||
              wave.checkpointRef ||
              wave.checkpointCommit) && (
              <div className="epic-wave-meta-bar">
                {wave.retries > 0 && (
                  <span className="epic-meta">
                    {t("Wave retry counter: {count}", { count: wave.retries })}
                  </span>
                )}
                {(wave.checkpointRef || wave.checkpointCommit) && (
                  <div className="epic-checkpoint">
                    <FiGitBranch aria-hidden="true" />
                    <span className="epic-field-label">
                      {t("Wave checkpoint")}:
                    </span>
                    {wave.checkpointRef && <code>{wave.checkpointRef}</code>}
                    {wave.checkpointCommit && (
                      <code>{wave.checkpointCommit.slice(0, 7)}</code>
                    )}
                    {canRollback && !confirming && (
                      <button
                        type="button"
                        className="ghost epic-rollback-btn"
                        disabled={busy || (canAct ? !canAct(run) : false)}
                        onClick={() => {
                          setErrorState(null);
                          setConfirmingWave(wave.index);
                        }}
                      >
                        <FiRotateCcw aria-hidden="true" />
                        {t("Rollback to Wave {index}", {
                          index: wave.index + 1,
                        })}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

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
                    onClick={() => confirmRollback(wave.index)}
                  >
                    {busy ? t("Rolling back…") : t("Confirm rollback")}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => {
                      setConfirmingWave(null);
                      setErrorState(null);
                    }}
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
                      {tasks.map((task) => {
                        const matchedEntry =
                          (task.stepId
                            ? entries.find((e) => e.stepId === task.stepId)
                            : undefined) ?? taskEntryById.get(task.id);
                        return (
                          <WaveTaskCard
                            key={task.id}
                            run={run}
                            wave={wave}
                            task={task}
                            entry={matchedEntry}
                            reader={reader}
                            workbenchStream={workbenchStream}
                            now={now}
                            peeking={
                              Boolean(matchedEntry) &&
                              peekStepId === matchedEntry?.stepId
                            }
                            onTogglePeek={togglePeek}
                            onOpenStep={onOpenStep}
                          />
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}

            <WaveAuxAgentsLane
              run={run}
              slots={slots}
              reader={reader}
              workbenchStream={workbenchStream}
              now={now}
              peekStepId={peekStepId}
              onTogglePeek={togglePeek}
              onOpenStep={onOpenStep}
            />

            {wave.verifierVerdict && (
              <VerifierVerdictBlock verdict={wave.verifierVerdict} />
            )}
          </div>
        )}
      </section>
    );
  };

  // Single-wave 1-milestone degeneration: skip redundant milestone rail/accordion.
  if (!isMultiWave) {
    const onlyWave = epic.waves[0];
    if (!onlyWave) return null;
    return (
      <div className="epic-panel single-wave">{renderWaveItem(onlyWave)}</div>
    );
  }

  const nextPending = pendingWaves[0];
  const nextPendingMilestone = nextPending
    ? milestoneForWave(epic.milestones, nextPending)
    : undefined;
  const nextPendingHeadline = nextPendingMilestone
    ? formatMilestoneCopy(
        nextPendingMilestone.title,
        nextPendingMilestone.acceptance,
      ).headline
    : nextPending
      ? t("Wave {index}", { index: nextPending.index + 1 })
      : "";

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
              current: currentWaveDisplay,
              total: totalWaves,
            })}
          </span>
          {isV2 && epic.contractRevision !== undefined && (
            <button
              type="button"
              className="ghost epic-rev-pill"
              aria-expanded={showRevisions}
              onClick={() => setShowRevisions((v) => !v)}
            >
              R{epic.contractRevision}
            </button>
          )}
          <span className={`workflow-status ${epic.status}`}>
            {tx(epic.status)}
          </span>
          {isRunningV2 && client && (
            <span className="epic-wave-controls">
              {epic.pauseRequest?.mode === "now" ? (
                <button
                  type="button"
                  className="ghost epic-pause-btn active"
                  disabled
                  data-epic-pause="settling"
                >
                  <FiPause aria-hidden="true" />
                  {t("Pausing…")}
                </button>
              ) : (
                <>
                  {epic.pauseRequest?.mode === "after-wave" ? (
                    <button
                      type="button"
                      className="ghost epic-pause-btn active"
                      disabled={pauseBusy || !canControlV2}
                      data-epic-pause="cancel-pending"
                      onClick={() => handlePauseMode("cancel-pending")}
                    >
                      <FiX aria-hidden="true" />
                      {t("Cancel pending pause")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ghost epic-pause-btn"
                      disabled={pauseBusy || !canControlV2}
                      data-epic-pause="after-wave"
                      onClick={() => handlePauseMode("after-wave")}
                    >
                      <FiPause aria-hidden="true" />
                      {t("Pause after wave")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost epic-pause-btn"
                    disabled={pauseBusy || !canControlV2}
                    data-epic-pause="now"
                    onClick={() => handlePauseMode("now")}
                  >
                    <FiPause aria-hidden="true" />
                    {t("Pause now")}
                  </button>
                </>
              )}
            </span>
          )}
        </header>

        {controlError && (
          <p role="alert" className="epic-error">
            {describeError(t, controlError)}
          </p>
        )}

        {showRevisions &&
          revisionsRead.value?.kind === "workflow-revisions" && (
            <section
              className="epic-revisions-panel"
              aria-label={t("Plan revision history")}
            >
              <ul className="epic-amendment-list">
                {revisionsRead.value.revisions.revisions.map((rev) => (
                  <li key={rev.revision}>
                    <strong>R{rev.revision}</strong> · {rev.summary}
                  </li>
                ))}
              </ul>
            </section>
          )}

        {epic.waves.length > 0 && (
          <nav
            className="epic-wave-rail"
            aria-label={t("Wave progress overview")}
          >
            {epic.waves.map((wave) => {
              const ms = milestoneForWave(epic.milestones, wave);
              const labelId = wave.milestoneIds[0] ?? `W${wave.index + 1}`;
              const head = ms
                ? formatMilestoneCopy(ms.title, ms.acceptance).headline
                : t("Wave {index}", { index: wave.index + 1 });
              const isCurrent = wave.index === currentWaveIndex;
              return (
                <button
                  key={wave.index}
                  type="button"
                  data-wave-segment={wave.index}
                  className={`epic-wave-segment ${wave.status}${isCurrent ? " current" : ""}`}
                  title={`${labelId} · ${head} · ${tx(wave.status)}`}
                  aria-label={`${labelId} · ${head} · ${tx(wave.status)}`}
                  aria-current={isCurrent ? "step" : undefined}
                  onClick={() => jumpToWave(wave.index)}
                />
              );
            })}
          </nav>
        )}

        <section className="epic-waves" aria-label={t("Wave DAG")}>
          {foldedDoneCount > 0 && (
            <button
              type="button"
              className="ghost epic-fold-toggle"
              aria-expanded={false}
              onClick={() => setShowEarlierDone(true)}
            >
              <FiChevronDown aria-hidden="true" />
              {t("Show {count} earlier completed waves", {
                count: foldedDoneCount,
              })}
            </button>
          )}
          {showEarlierDone && earlierDoneWaves.length > RECENT_DONE_WINDOW && (
            <button
              type="button"
              className="ghost epic-fold-toggle open"
              aria-expanded={true}
              onClick={() => setShowEarlierDone(false)}
            >
              <FiChevronDown aria-hidden="true" />
              {t("Hide earlier completed waves")}
            </button>
          )}

          {visibleDoneWaves.map(renderWaveItem)}
          {mainWaves.map(renderWaveItem)}

          {pendingWaves.length > 0 && (
            <div className="epic-pending-group">
              <button
                type="button"
                className={`ghost epic-fold-toggle${showPending ? " open" : ""}`}
                aria-expanded={showPending}
                onClick={() => setShowPending((open) => !open)}
              >
                <FiChevronDown aria-hidden="true" />
                <span className="epic-pending-label">
                  {t("Pending milestones ({count})", {
                    count: pendingWaves.length,
                  })}
                </span>
                {nextPending && (
                  <span className="epic-pending-next">
                    {t("Next: {id} · {title}", {
                      id:
                        nextPending.milestoneIds[0] ??
                        `W${nextPending.index + 1}`,
                      title: nextPendingHeadline,
                    })}
                  </span>
                )}
              </button>
              {showPending && (
                <div className="epic-pending-list">
                  {pendingWaves.map(renderWaveItem)}
                </div>
              )}
            </div>
          )}
        </section>
      </section>
    </div>
  );
}
