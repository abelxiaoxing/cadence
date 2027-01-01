/** Unified rolling-wave Epic workspace (Option B): flat single-wave and
 * multi-wave layout with unified Subagent list rows (role badges, circular
 * context rings, embedded 1-line live activity strip, inline PeekTranscript),
 * segmented wave rail, breakpoints, verifier verdicts, and confirmed rollback. */
import { useMemo, useRef, useState } from "react";
import {
  FiAlertTriangle,
  FiArrowUpRight,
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
import {
  ContextRing,
  InlineLiveStrip,
  MemberIcon,
  PeekTranscript,
} from "./SubagentTelemetry";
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
  /** True when the enclosing WorkflowLine header already owns Pause controls. */
  hidePauseControls?: boolean;
  onChanged?(): void;
  onOpenStep?(step: WorkflowStep): void;
}

const RECENT_DONE_WINDOW = 3;

type SubagentRole = "planner" | "engineer" | "repair" | "verifier" | "research";

const ROLE_LABELS: Readonly<Record<SubagentRole, MessageKey>> = {
  planner: "Planner",
  engineer: "Engineer",
  repair: "Repair",
  verifier: "Verifier",
  research: "Research",
};

function resolveSubagentRole(
  kind: WorkflowStep["kind"],
  label: string,
): SubagentRole {
  if (kind === "planning") return "planner";
  if (kind === "review") return "verifier";
  if (kind === "research") return "research";
  if (/^repair(?:-\d+)?$/iu.test(label)) return "repair";
  return "engineer";
}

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
  if (state === "completed") return <FiCheck aria-hidden="true" />;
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

/** Wave-local subagent shortcut chips rendered on collapsed multi-wave rows. */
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

/** Per-wave 4-stage lifecycle strip shown inside expanded multi-wave items. */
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

interface UnifiedAgentItem {
  key: string;
  role: SubagentRole;
  slug: string;
  title: string;
  task?: WaveTaskLedger;
  slot?: WaveSubagentSlot;
  entry?: WaveSubagentEntry;
}

/** Merge wave subagent slots and wave DAG tasks into one unified, ordered list
 * (Planner -> Engineers / DAG tasks -> Repair -> Verifier). */
function buildUnifiedAgents(
  wave: WaveRecord,
  slots: readonly WaveSubagentSlot[],
): UnifiedAgentItem[] {
  const slotByTaskId = new Map<string, WaveSubagentSlot>();
  const plannerSlots: WaveSubagentSlot[] = [];
  const otherAuxSlots: WaveSubagentSlot[] = [];
  const verifierSlots: WaveSubagentSlot[] = [];

  for (const slot of slots) {
    if (slot.isDagTask && slot.latest.taskId) {
      slotByTaskId.set(slot.latest.taskId, slot);
      continue;
    }
    const role = resolveSubagentRole(slot.latest.kind, slot.latest.label);
    if (role === "planner") plannerSlots.push(slot);
    else if (role === "verifier") verifierSlots.push(slot);
    else otherAuxSlots.push(slot);
  }

  const items: UnifiedAgentItem[] = [];
  const pushSlot = (slot: WaveSubagentSlot) => {
    const entry = slot.latest;
    const role = resolveSubagentRole(entry.kind, entry.label);
    items.push({
      key: slot.slotKey,
      role,
      slug: entry.label,
      title: entry.title !== entry.label ? entry.title : "",
      slot,
      entry,
    });
  };

  for (const slot of plannerSlots) pushSlot(slot);

  const orderedTasks = [...wave.tasks].sort((a, b) => a.stage - b.stage);
  const usedTaskSlots = new Set<string>();
  for (const task of orderedTasks) {
    const slot = slotByTaskId.get(task.id);
    if (slot) usedTaskSlots.add(task.id);
    items.push({
      key: `task:${task.id}`,
      role: slot
        ? resolveSubagentRole(slot.latest.kind, slot.latest.label)
        : "engineer",
      slug: task.id,
      title: task.title !== task.id ? task.title : "",
      task,
      slot,
      entry: slot?.latest,
    });
  }

  for (const [taskId, slot] of slotByTaskId) {
    if (!usedTaskSlots.has(taskId)) pushSlot(slot);
  }
  for (const slot of otherAuxSlots) pushSlot(slot);
  for (const slot of verifierSlots) pushSlot(slot);

  return items;
}

/** Option B unified Subagent row: settled/pending subagents stay ultra-compact
 * on one line; active/issue subagents elevate with a left status bar, micro
 * ContextRing, and an embedded 1-line live activity strip. */
function UnifiedSubagentRow({
  run,
  wave,
  item,
  reader,
  workbenchStream,
  now,
  peeking,
  onTogglePeek,
  onOpenStep,
}: {
  run: WorkflowRun;
  wave: WaveRecord;
  item: UnifiedAgentItem;
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  now?: number;
  peeking: boolean;
  onTogglePeek?(stepId: string): void;
  onOpenStep?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  const { role, slug, title, task, slot, entry } = item;
  const member = entry?.member;
  const step = entry?.step;
  const status = entry?.status ?? task?.state ?? "pending";
  const isRunning = step?.status === "running" || task?.state === "running";
  const hasIssue = Boolean(
    (entry?.isCurrentIssue && entry.status !== "canceled") ||
      task?.specDispute ||
      (task && (task.state === "failed" || task.state === "blocked")),
  );
  const isLiveRow = isRunning || hasIssue;
  const canOpen = Boolean(step?.childRunId && onOpenStep);
  const canPeek = Boolean(step?.childRunId && reader && onTogglePeek);
  const surface = entry
    ? entrySurface(entry)
    : {
        "data-tone": (isRunning
          ? "active"
          : task?.state === "completed"
            ? "success"
            : hasIssue
              ? "error"
              : "idle") as SurfaceTone,
      };
  const showSpecOpen = Boolean(
    task &&
      (task.specDispute ||
        task.scopeViolations > 0 ||
        wave.status === "blocked" ||
        task.state === "failed" ||
        task.state === "blocked"),
  );
  const hasSpecDetails = Boolean(
    task &&
      (task.writeScope.allow.length ||
        task.writeScope.denyHotspots?.length ||
        task.acceptance),
  );
  const liveActivity =
    step?.status === "running" && member ? member.activity : tx(status);
  const priorFailures = slot?.priorFailures ?? 0;

  const mainContent = (
    <>
      <span className={`wf-agent-state ${status}`} aria-hidden="true">
        {entry ? (
          <EntryIcon entry={entry} />
        ) : task ? (
          <WaveTaskIcon state={task.state} />
        ) : (
          <FiClock />
        )}
      </span>
      <span className={`wf-agent-role role-${role}`}>
        {t(ROLE_LABELS[role])}
      </span>
      <code className="wf-agent-slug">{slug}</code>
      {title && (
        <span className="wf-agent-title" title={title}>
          {title}
        </span>
      )}
      {priorFailures > 0 && (
        <span
          className="epic-chip-retry"
          title={t("Earlier unsuccessful steps: {count}", {
            count: priorFailures,
          })}
        >
          ↺{priorFailures}
        </span>
      )}
      <span className="wf-agent-stats">
        {member?.context && member.percent !== undefined && (
          <ContextRing percent={member.percent} context={member.context} />
        )}
        {step && <StepElapsed step={step} now={now} />}
        {!step && !isRunning && (
          <span className="wf-agent-pending">{tx(status)}</span>
        )}
        {canOpen && (
          <FiArrowUpRight className="wf-agent-open-icon" aria-hidden="true" />
        )}
      </span>
    </>
  );

  return (
    <li
      className={`wf-agent-row ${isLiveRow ? "live" : "compact"} ${status}`}
      {...surface}
    >
      <div className="wf-agent-head">
        {canOpen ? (
          <button
            type="button"
            className="ghost wf-agent-main"
            title={[t("Open subagent context"), member?.model]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => step && onOpenStep?.(step)}
          >
            {mainContent}
          </button>
        ) : (
          <div className="wf-agent-main static">{mainContent}</div>
        )}
        {canPeek && step && (
          <button
            type="button"
            className="ghost deck-peek-toggle"
            aria-expanded={peeking}
            title={t("Peek subagent activity")}
            aria-label={`${t("Peek subagent activity")} · ${title || slug}`}
            onClick={() => onTogglePeek?.(step.id)}
          >
            <FiEye aria-hidden="true" />
          </button>
        )}
      </div>

      {isRunning && step && (
        <InlineLiveStrip step={step} activity={liveActivity} />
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

      {task &&
        (task.after.length > 0 ||
          task.retries > 0 ||
          task.scopeViolations > 0) && (
          <div className="epic-task-meta">
            {task.after.length > 0 && (
              <span>{t("after {ids}", { ids: task.after.join(", ") })}</span>
            )}
            {task.retries > 0 && (
              <span>
                {t("Assignment retry counter: {count}", {
                  count: task.retries,
                })}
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

      {slot && slot.attempts.length > 1 && onOpenStep && (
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

      {hasSpecDetails && task && (isLiveRow || showSpecOpen) && (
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

      {task?.specDispute && (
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

/** Graceful no-op for legacy non-epic runs; displays unified rolling-wave
 * Epic progress, segmented wave rail, flat single-wave or windowed multi-wave
 * views with unified Option-B Subagent rows, verifier verdicts, and rollback. */
export function EpicWavePanel({
  run,
  steps: suppliedSteps,
  reader,
  workbenchStream,
  now,
  client,
  canAct,
  hidePauseControls = false,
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

  const computeWaveElapsed = (wave: WaveRecord) => {
    const end =
      wave.settledAt ??
      (run.status === "paused"
        ? (epic.activePause?.createdAt ??
          epic.activeBreaker?.createdAt ??
          run.diagnostics?.settledAt)
        : (now ?? Date.now()));
    return wave.startedAt != null && end != null
      ? formatElapsed(Math.max(0, Math.round((end - wave.startedAt) / 1000)), t)
      : "";
  };

  const renderWaveBody = (
    wave: WaveRecord,
    slots: readonly WaveSubagentSlot[],
    copyDetail: string,
    waveElapsed: string,
  ) => {
    const unifiedAgents = buildUnifiedAgents(wave, slots);
    const canRollback = Boolean(
      client && wave.checkpointRef && wave.checkpointCommit,
    );
    const confirming = confirmingWave === wave.index;
    const busy = busyWave === wave.index;
    const error = errorState?.waveIndex === wave.index ? errorState.code : "";
    const showSingleMeta =
      !isMultiWave &&
      (wave.retries > 0 ||
        Boolean(wave.checkpointRef || wave.checkpointCommit));

    return (
      <div className="epic-wave-body">
        {isMultiWave && <WaveStageStrip wave={wave} slots={slots} run={run} />}

        {isMultiWave && copyDetail && (
          <p className="epic-milestone-detail">{copyDetail}</p>
        )}

        {isNonTerminalV2 &&
          isMultiWave &&
          client &&
          wave.status === "pending" &&
          wave.milestoneIds[0] && (
            <div className="epic-wave-meta-bar">
              <button
                type="button"
                className={`ghost epic-breakpoint-btn${breakpoints.includes(wave.milestoneIds[0]) ? " active" : ""}`}
                disabled={bpBusy !== null || (canAct ? !canAct(run) : false)}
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

        {(showSingleMeta ||
          (isMultiWave &&
            (wave.retries > 0 ||
              wave.checkpointRef ||
              wave.checkpointCommit))) && (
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

        {unifiedAgents.length > 0 && (
          <ul className="wf-agent-list" aria-label={t("Subagents")}>
            {unifiedAgents.map((item) => (
              <UnifiedSubagentRow
                key={item.key}
                run={run}
                wave={wave}
                item={item}
                reader={reader}
                workbenchStream={workbenchStream}
                now={now}
                peeking={
                  Boolean(item.entry) && peekStepId === item.entry?.stepId
                }
                onTogglePeek={togglePeek}
                onOpenStep={onOpenStep}
              />
            ))}
          </ul>
        )}

        {wave.verifierVerdict && (
          <VerifierVerdictBlock verdict={wave.verifierVerdict} />
        )}
      </div>
    );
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
    const activeSlots = slots.filter((s) => s.latest.isActive).length;
    const doneSlots = slots.filter(
      (s) => s.latest.status === "completed",
    ).length;
    const waveElapsed = computeWaveElapsed(wave);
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

        {expanded && renderWaveBody(wave, slots, copy.detail, waveElapsed)}
      </section>
    );
  };

  // Single-wave 1-milestone degeneration: flat unified Subagent list with zero
  // redundant milestone accordion or phase boxes.
  if (!isMultiWave) {
    const onlyWave = epic.waves[0];
    if (!onlyWave) return null;
    const entries = waveSubagentEntries(
      onlyWave,
      steps,
      stepWaves,
      issuesById,
      membersByStepId,
    );
    const slots = collapseWaveSlots(entries);
    const waveElapsed = computeWaveElapsed(onlyWave);
    const hasAgents = slots.length > 0 || onlyWave.tasks.length > 0;
    const hasSingleMeta =
      onlyWave.retries > 0 ||
      Boolean(onlyWave.checkpointRef || onlyWave.checkpointCommit);
    const hasPendingError =
      errorState?.waveIndex === onlyWave.index && Boolean(errorState.code);
    if (
      !hasAgents &&
      !hasSingleMeta &&
      !hasPendingError &&
      confirmingWave !== onlyWave.index &&
      !onlyWave.verifierVerdict
    )
      return null;
    return (
      <div className="epic-panel single-wave">
        {renderWaveBody(onlyWave, slots, "", waveElapsed)}
      </div>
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
          {!hidePauseControls && isRunningV2 && client && (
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
