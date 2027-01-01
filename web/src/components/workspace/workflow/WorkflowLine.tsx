/** Inline conversation workflow summary card, live elapsed timer, stages,
 * subagent telemetry shortcuts, hairline progress bar, and settled outcome. */
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FiAlertTriangle,
  FiCheck,
  FiChevronDown,
  FiPause,
  FiPlay,
  FiX,
} from "react-icons/fi";
import {
  continuationCandidate,
  deliveryStages,
  type WorkflowRun,
  type WorkflowStep,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { WorkbenchStreamClient } from "../../../client/observer";
import {
  type RunReader,
  refreshWatchedRun,
} from "../../../client/workflow-observation";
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
import { AmendmentCard } from "./AmendmentCard";
import { CadencePulse } from "./CadencePulse";
import { CircuitBreakerPanel } from "./CircuitBreakerPanel";
import { EpicWavePanel } from "./EpicWavePanel";
import { epicActivityLabel, epicHeaderFocusMembers } from "./epic-projections";
import {
  type PatchObservation,
  RecordedPatch,
  recordedPatch,
} from "./RecordedPatch";
import { RunTimeline, useStepPages } from "./RunTimeline";
import { SubagentShortcuts } from "./SubagentTelemetry";
import {
  branchName,
  branchWarning,
  type CanCancelWorkflow,
  type CanRecoverWorkflow,
  formatElapsed,
  merged,
  pauseWorkflow,
  research,
  resumeWorkflow,
  workflowActivity,
  workflowDuration,
  workflowLive,
  workflowPaused,
} from "./workflow-helpers";
import { subagentMembers, workflowProgress } from "./workflow-telemetry";

/** Only elapsed labels subscribe to the clock. No step list on this path. */
function ElapsedClock({
  at,
  waveAt,
  run,
  now,
}: {
  at?: number | null;
  waveAt?: number | null;
  run?: WorkflowRun;
  now?: number;
}) {
  const { t, tx } = useT();
  const [time, setTime] = useState(() => Date.now());
  useEffect(() => {
    if ((!at && !waveAt) || now !== undefined) return;
    const timer = setInterval(() => setTime(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [at, waveAt, now]);
  const currentNow = now ?? time;
  const age = at
    ? formatElapsed(Math.max(0, Math.round((currentNow - at) / 1000)), t)
    : "";
  if (!run) return <time>{age}</time>;
  const epic = run.epic;
  const isMultiWave = Boolean(epic && epic.totalWaves > 1);
  const phase = tx(
    isMultiWave ? epicActivityLabel(run) : workflowActivity(run),
  );
  const waveTag = isMultiWave
    ? t("Wave {current} of {total}", {
        current: Math.min(epic!.currentWave + 1, epic!.totalWaves),
        total: epic!.totalWaves,
      })
    : "";
  const waveAge =
    isMultiWave && waveAt && (!at || Math.abs(waveAt - at) >= 60_000)
      ? formatElapsed(Math.max(0, Math.round((currentNow - waveAt) / 1000)), t)
      : "";
  const timing =
    waveAge && age
      ? t("wave {wave} · total {total}", { wave: waveAge, total: age })
      : age;
  const label = [waveTag, phase, timing].filter(Boolean).join(" · ");
  return (
    <span className={`workflow-line-meta ep-state ${run.status}`} title={label}>
      {label}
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
    ? ["Environment", "Implement", "Verify", "Merge"]
    : ["Environment", "Implement", "Verify", "Complete"];
  const current = deliveryStages.slice(-4).indexOf(run.stage);
  const runMerged = run.epic
    ? run.status === "completed" && Boolean(merged(run))
    : Boolean(merged(run));
  return stages.map((key, index) => {
    let state: WorkflowStageState;
    if (index === 3 && run.delivery?.integration.status === "branch")
      state = "unmerged";
    else if (
      runMerged ||
      index < current ||
      (index === current && run.status === "completed")
    )
      state = "done";
    else if (run.status === "queued" || index > current) state = "pending";
    else if (run.status === "unknown" || run.status === "paused")
      state = "unknown";
    else state = failed ? "failed" : "current";
    return { key, state };
  });
}

export function WorkflowStages({ run }: { run: WorkflowRun }) {
  const { t } = useT();
  const stages = workflowStages(run);
  if (!stages.length) return null;
  return (
    <ol className="workflow-stages" aria-label={t("Workflow progress")}>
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
  const changes = run.retained?.changes;
  const acceptance = d?.acceptance;
  const direct = !d && run.verification;
  const patches = useMemo(() => {
    const observed: PatchObservation[] = [];
    for (const step of run.steps) {
      const patch = recordedPatch(step);
      if (patch) observed.push(patch);
    }
    return observed;
  }, [run.steps]);
  const risk =
    d &&
    !unmerged &&
    (d.integration.reason ||
      ["blocked", "unknown"].includes(d.integration.status));
  const facts =
    commit ||
    unmerged ||
    changedTotal > 0 ||
    patches.length > 0 ||
    changes ||
    risk ||
    d?.postChecks ||
    acceptance ||
    duration ||
    sync?.backup ||
    direct;
  return (
    <>
      {notice && <p className="workflow-outcome-notice">{tx(notice)}</p>}
      {continuationCandidate(run) && (
        <p>
          {run.retained &&
            t("Preserved files: {files}.", { files: run.retained.files })}{" "}
          {onDiscuss ? (
            <button
              type="button"
              onClick={() =>
                onDiscuss(
                  t(
                    "Prepare a continuation plan for run {id}. Keep all acceptance conditions. Do not start work.",
                    { id: run.id },
                  ),
                )
              }
            >
              {t("Draft a continuation request")}
            </button>
          ) : (
            t("Can be continued in a new delivery.")
          )}
        </p>
      )}
      {facts && (
        <dl className="workflow-outcome">
          {d && (
            <>
              <dt>{t("Delivery target")}</dt>
              <dd>
                <code>{branchName(d.binding.target.branch)}</code>
              </dd>
            </>
          )}
          {d && risk && (
            <>
              <dt>{t("Local integration")}</dt>
              <dd className="workflow-risk">
                {tx(d.integration.status)}
                {d.integration.reason && ` · ${tx(d.integration.reason)}`}
              </dd>
            </>
          )}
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
                <code>{sync.backup.ref}</code> · {t("Expires in 30 days")}
                {!!sync.fused?.length && (
                  <details className="workflow-changed-more">
                    <summary>
                      {t("Carried over local edits ({count})", {
                        count: sync.fused.length,
                      })}
                    </summary>
                    <ul>
                      {sync.fused.map((path) => (
                        <li key={path}>
                          <code>{path}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </dd>
            </>
          )}
          {direct && (
            <>
              <dt>{t("Candidate acceptance")}</dt>
              <dd>
                {run.deviations?.some((item) => item.waives.length)
                  ? t("Checks set aside")
                  : checkLabel(direct, t)}
                <ul className="workflow-checks">
                  {run.steps.map((step) =>
                    step.kind === "check" && direct.steps.includes(step.id) ? (
                      <li key={step.id}>
                        <code title={step.id}>
                          {workflowAgentLabel(step.id)}
                        </code>{" "}
                        · {tx(step.status)}
                      </li>
                    ) : null,
                  )}
                </ul>
              </dd>
            </>
          )}
          {unmerged && (
            <>
              <dt>{t("Local integration")}</dt>
              <dd className="workflow-risk">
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
          {!!acceptance?.checks.length && (
            <>
              <dt>{t("Recorded checks")}</dt>
              <dd>
                {acceptance?.group && (
                  <p>
                    {t("together with other deliveries, as {tip}", {
                      tip: acceptance.group.tip,
                    })}
                  </p>
                )}
                <ul className="workflow-checks">
                  {acceptance.checks.map((id) => (
                    <li key={id}>
                      <code title={id}>{workflowAgentLabel(id)}</code>
                      {acceptance?.waived?.includes(id) && (
                        <span className="workflow-risk">
                          {" "}
                          · {tx("failed")} ·{" "}
                          {t("set aside by a recorded deviation")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          )}
          {d?.postChecks && (
            <>
              <dt>{t("Post-merge checks")}</dt>
              <dd
                className={
                  d.postChecks === "passed" ? undefined : "workflow-risk"
                }
              >
                {tx(d.postChecks)}
              </dd>
            </>
          )}
          {changes && (
            <>
              <dt>{t("Preserved file changes")}</dt>
              <dd>
                {t(
                  "{added} added · {changed} modified · {deleted} deleted",
                  changes,
                )}
              </dd>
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
          {patches.length > 0 && (
            <>
              <dt>{t("Observed diff")}</dt>
              <dd>
                {patches.map((patch) => (
                  <RecordedPatch key={patch.step.id} patch={patch} />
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

interface WorkflowControlProps {
  client: ServiceClient;
  run: WorkflowRun;
  canCancelWorkflow?: CanCancelWorkflow;
  onChanged?(): void;
}

/** Header Pause / Resume control for `cadence-epic/2` runs (single-wave and
 * multi-wave). Terminal cancellation lives on the composer stop control. */
function WorkflowPauseControl({
  client,
  run,
  expanded,
  canRecoverWorkflow,
  onExpand,
  onChanged,
}: {
  client: ServiceClient;
  run: WorkflowRun;
  expanded: boolean;
  canRecoverWorkflow?: CanRecoverWorkflow;
  onExpand(): void;
  onChanged?(): void;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const epic = run.epic;
  const isV2 = epic?.schema === "cadence-epic/2";
  const canControl = canRecoverWorkflow ? canRecoverWorkflow(run) : true;
  const paused = workflowPaused(run);

  useEffect(() => {
    if (!menuOpen) return;
    if (run.status !== "running") {
      setMenuOpen(false);
      return;
    }
    const doc = globalThis.document;
    if (!doc?.addEventListener) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    doc.addEventListener("keydown", onKeyDown);
    doc.addEventListener("pointerdown", onPointerDown);
    return () => {
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuOpen, run.status]);

  if (paused && epic) {
    const active = epic.activePause ?? epic.activeBreaker;
    const canQuickResume = Boolean(
      active &&
        active.options.includes("resume") &&
        !epic.pendingDraft &&
        (epic.activePause?.kind === "user-pause" ||
          epic.activePause?.kind === "breakpoint"),
    );
    // Avoid rendering a decoy Resume button when an already-expanded card is
    // showing a circuit breaker or pending amendment that requires confirmation.
    if (!active || (!canQuickResume && expanded)) return null;
    const handleResume = async () => {
      if (!canQuickResume) {
        onExpand();
        return;
      }
      if (busy || !canControl) return;
      setBusy(true);
      setError("");
      const code = await resumeWorkflow(
        client,
        run,
        { breakerId: active.id, decision: "resume" },
        canRecoverWorkflow,
      );
      setBusy(false);
      if (code) {
        setError(code);
        return;
      }
      onChanged?.();
    };
    return (
      <>
        <button
          type="button"
          className="ghost workflow-line-resume"
          aria-label={t("Resume")}
          title={t("Resume")}
          disabled={busy || (canQuickResume && !canControl)}
          onClick={() => void handleResume()}
        >
          <FiPlay aria-hidden="true" />
          <span className="workflow-action-label">
            {busy ? t("Applying decision…") : t("Resume")}
          </span>
        </button>
        {error && (
          <p className="workflow-line-reason" role="alert">
            {describeError(t, error)}
          </p>
        )}
      </>
    );
  }

  if (!isV2 || run.status !== "running") return null;
  const isMultiWave = epic.totalWaves > 1;
  const pauseMode = epic.pauseRequest?.mode;

  const dispatchPause = async (
    mode: "after-wave" | "now" | "cancel-pending",
  ) => {
    if (busy || !canControl) return;
    setBusy(true);
    setMenuOpen(false);
    setError("");
    const code = await pauseWorkflow(client, run, mode, canRecoverWorkflow);
    setBusy(false);
    if (code) {
      setError(code);
      return;
    }
    onChanged?.();
  };

  return (
    <>
      <div className="workflow-line-pause-wrap" ref={wrapRef}>
        {pauseMode === "now" ? (
          <button
            type="button"
            className="ghost workflow-line-pause active"
            disabled
            data-epic-pause="settling"
          >
            <FiPause aria-hidden="true" />
            <span className="workflow-action-label">{t("Pausing…")}</span>
          </button>
        ) : pauseMode === "after-wave" ? (
          <button
            type="button"
            className="ghost workflow-line-pause active"
            disabled={busy || !canControl}
            data-epic-pause="cancel-pending"
            title={t("Cancel pending pause")}
            onClick={() => void dispatchPause("cancel-pending")}
          >
            <FiX aria-hidden="true" />
            <span className="workflow-action-label">
              {t("Cancel pending pause")}
            </span>
          </button>
        ) : !isMultiWave ? (
          <button
            type="button"
            className="ghost workflow-line-pause"
            aria-label={t("Pause")}
            title={t("Pause now")}
            disabled={busy || !canControl}
            data-epic-pause="now"
            onClick={() => void dispatchPause("now")}
          >
            <FiPause aria-hidden="true" />
            <span className="workflow-action-label">{t("Pause")}</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              className="ghost workflow-line-pause"
              aria-expanded={menuOpen}
              aria-label={t("Pause")}
              title={t("Pause")}
              disabled={busy || !canControl}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <FiPause aria-hidden="true" />
              <span className="workflow-action-label">{t("Pause")}</span>
            </button>
            {menuOpen && (
              <div className="workflow-pause-menu" role="menu">
                <button
                  type="button"
                  className="ghost"
                  role="menuitem"
                  data-epic-pause="after-wave"
                  disabled={busy || !canControl}
                  onClick={() => void dispatchPause("after-wave")}
                >
                  {t("Pause after wave")}
                </button>
                <button
                  type="button"
                  className="ghost"
                  role="menuitem"
                  data-epic-pause="now"
                  disabled={busy || !canControl}
                  onClick={() => void dispatchPause("now")}
                >
                  {t("Pause now")}
                </button>
              </div>
            )}
          </>
        )}
      </div>
      {error && (
        <p className="workflow-line-reason" role="alert">
          {describeError(t, error)}
        </p>
      )}
    </>
  );
}

export function WorkflowLine({
  client,
  reader,
  workbenchStream,
  run,
  defaultExpanded = false,
  canRecoverWorkflow,
  record,
  onOpenStep,
  onDiscuss,
  onChanged,
}: WorkflowControlProps & {
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  defaultExpanded?: boolean;
  canRecoverWorkflow?: CanRecoverWorkflow;
  record?: ReactNode;
  onOpenStep?(step: WorkflowStep): void;
  onDiscuss?(text: string): void;
}) {
  const translator = useT();
  const { t, tx } = translator;
  const goal = useId();
  const bodyId = useId();
  // Preserve explicit user collapse/expand across live polls while allowing
  // live runs, paused circuit-breaker runs, and the latest settled delivery
  // to default expanded.
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const live = workflowLive(run);
  const paused = workflowPaused(run);
  const running = live && !paused;
  const initialExpanded = defaultExpanded || paused;
  const expanded = userToggled ?? initialExpanded;
  const isMultiWaveEpic = Boolean(run.epic && run.epic.totalWaves > 1);
  const activeWaveStartedAt = isMultiWaveEpic
    ? run.epic?.waves[
        Math.max(
          0,
          Math.min(
            run.epic.currentWave,
            Math.max(0, run.epic.waves.length - 1),
          ),
        )
      ]?.startedAt
    : undefined;
  const epicFocus = useMemo(
    () =>
      !expanded && running && isMultiWaveEpic
        ? epicHeaderFocusMembers(run, run.steps, translator)
        : null,
    [expanded, running, isMultiWaveEpic, run, translator],
  );
  const members = useMemo(
    () =>
      !expanded && running && !isMultiWaveEpic
        ? subagentMembers([run], translator)
        : [],
    [expanded, running, isMultiWaveEpic, run, translator],
  );
  const progress = useMemo(
    () => (!expanded && live ? workflowProgress(run) : null),
    [expanded, live, run],
  );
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
  const targetBranch = d ? branchName(d.binding.target.branch) : "";
  const epic = run.epic;
  const pause = epic?.activePause ?? epic?.activeBreaker;
  const epicTag =
    paused && pause
      ? tx(pause.reason)
      : epic && !running && epic.totalWaves > 0
        ? t("Wave {current} of {total}", {
            current: Math.min(epic.currentWave + 1, epic.totalWaves),
            total: epic.totalWaves,
          })
        : "";
  const lead = join([
    unmerged ? branchWarning(unmerged, t) : "",
    tx(run.status),
    epicTag,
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
    (paused && t("Not running. Expand to review recovery options.")) ||
    unmerged?.integration.reason ||
    d?.cleanup.reason ||
    (!live && run.status !== "completed"
      ? run.notice.split("\n").find((line) => line.trim())
      : "");
  const state = join([lead, deviated, tail]);
  return (
    <article
      className={`workflow-line ${run.status}${expanded ? " expanded" : ""}`}
      data-research={research(run) || undefined}
      data-unmerged={!!unmerged || undefined}
      aria-labelledby={goal}
    >
      {/* display:contents keeps open, collapsed shortcuts and Pause/Resume on
          the card's header flex row; progress bar and body take full rows below. */}
      <div className="workflow-line-head">
        <button
          type="button"
          className="workflow-line-open"
          aria-expanded={expanded}
          aria-controls={bodyId}
          title={
            expanded ? t("Hide workflow progress") : t("Show workflow progress")
          }
          onClick={() => setUserToggled((shown) => !(shown ?? initialExpanded))}
        >
          <CadencePulse run={run} />
          <span className="workflow-line-goal" id={goal} title={run.goal}>
            {run.goal}
          </span>
          <span className="workflow-line-sub">
            {running ? (
              <ElapsedClock
                at={run.diagnostics?.acceptedAt}
                waveAt={activeWaveStartedAt}
                run={run}
              />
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
            {targetBranch && (
              <code className="workflow-branch-pill">{targetBranch}</code>
            )}
          </span>
          <FiChevronDown className="workflow-line-chevron" aria-hidden="true" />
        </button>
        {!expanded &&
          running &&
          (epicFocus
            ? (epicFocus.members.length > 0 || epicFocus.currentIssues > 0) && (
                <SubagentShortcuts
                  members={epicFocus.members}
                  wavePrefix={`W${epicFocus.waveNumber}`}
                  hiddenCount={epicFocus.hiddenCount}
                  currentIssues={epicFocus.currentIssues}
                  onOpenStep={onOpenStep}
                />
              )
            : members.length > 0 && (
                <SubagentShortcuts members={members} onOpenStep={onOpenStep} />
              ))}
        {live && (
          <WorkflowPauseControl
            client={client}
            run={run}
            expanded={expanded}
            canRecoverWorkflow={canRecoverWorkflow}
            onExpand={() => setUserToggled(true)}
            onChanged={() => {
              refreshWatchedRun(reader ?? client, run.id);
              onChanged?.();
            }}
          />
        )}
      </div>
      {!expanded && live && progress && (
        <div
          className="workflow-progress-bar"
          data-tone={progress.tone}
          data-indeterminate={progress.indeterminate || undefined}
          title={t("{count} / {total} completed", {
            count: progress.completed,
            total: progress.total,
          })}
        >
          <span
            className="workflow-progress-fill"
            style={{ width: `${progress.percent}%` }}
          />
        </div>
      )}
      {!expanded && reason && (
        <p className="workflow-line-reason" title={reason}>
          {tx(reason)}
        </p>
      )}
      {expanded && (
        <WorkflowLineProgress
          id={bodyId}
          run={run}
          client={client}
          reader={reader ?? client}
          workbenchStream={workbenchStream}
          canRecoverWorkflow={canRecoverWorkflow}
          onDiscuss={onDiscuss}
          onChanged={onChanged}
          record={record}
          onOpenStep={onOpenStep}
        />
      )}
    </article>
  );
}

/** The line's expanded progress: stages, settled outcome, DAG tasks, unified
 * interactive timeline with context-filled subagent rows, and lazy metadata. */
export function WorkflowLineProgress({
  run,
  client,
  reader,
  workbenchStream,
  canRecoverWorkflow,
  now,
  id,
  record,
  onOpenStep,
  onDiscuss,
  onChanged,
}: {
  run: WorkflowRun;
  client?: ServiceClient;
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  canRecoverWorkflow?: CanRecoverWorkflow;
  now?: number;
  id?: string;
  record?: ReactNode;
  onOpenStep?(step: WorkflowStep): void;
  onDiscuss?(text: string): void;
  onChanged?(): void;
}) {
  const { t, tx } = useT();
  const live = workflowLive(run);
  const paged = useStepPages(reader, run);
  const steps = reader ? paged.steps : run.steps;
  const hasEpicWaves = Boolean(run.epic?.waves.length);
  const refreshAfterDecision = () => {
    if (reader) refreshWatchedRun(reader, run.id);
    onChanged?.();
  };
  const isMultiWaveEpic = Boolean(run.epic && run.epic.totalWaves > 1);
  const currentWaveIndex = isMultiWaveEpic
    ? Math.max(
        0,
        Math.min(
          run.epic!.currentWave,
          Math.max(0, run.epic!.waves.length - 1),
        ),
      )
    : undefined;
  return (
    <div className="workflow-line-body" id={id}>
      {research(run) ? (
        <p>{t("Research")}</p>
      ) : (
        !isMultiWaveEpic && <WorkflowStages run={run} />
      )}
      {live && run.notice && !run.epic?.activeBreaker && !hasEpicWaves && (
        <p className="workflow-outcome-notice">{tx(run.notice)}</p>
      )}
      <AmendmentCard
        run={run}
        reader={reader}
        client={client}
        canAct={canRecoverWorkflow}
        onChanged={refreshAfterDecision}
      />
      <CircuitBreakerPanel
        run={run}
        client={client}
        canAct={canRecoverWorkflow}
        onChanged={refreshAfterDecision}
      />
      <EpicWavePanel
        run={run}
        steps={steps}
        reader={reader}
        workbenchStream={workbenchStream}
        now={now}
        client={client}
        canAct={canRecoverWorkflow}
        hidePauseControls
        onChanged={refreshAfterDecision}
        onOpenStep={onOpenStep}
      />
      {!!run.deviations?.length && <Deviations run={run} />}
      {!live && <WorkflowOutcome run={run} onDiscuss={onDiscuss} />}
      {!hasEpicWaves && (
        <AssignmentBoard
          run={run}
          steps={steps}
          partial={((reader ? paged.cursor : run.stepsBefore) ?? 0) > 0}
          onOpen={onOpenStep}
        />
      )}
      <RunTimeline
        run={run}
        steps={steps}
        cursor={reader ? paged.cursor : run.stepsBefore}
        older={reader ? paged.older : null}
        loadingEarlier={reader ? paged.loading : false}
        earlierError={reader ? paged.error : undefined}
        onLoadEarlier={reader ? paged.loadEarlier : undefined}
        reader={reader}
        workbenchStream={workbenchStream}
        now={now}
        onOpenStep={onOpenStep}
        defaultCollapsed={hasEpicWaves}
        waveFilterIndex={currentWaveIndex}
      />
      {record}
    </div>
  );
}
