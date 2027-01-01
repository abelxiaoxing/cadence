/** Unified interactive workflow execution timeline: combines ordinary steps
 * with context-filled subagent rows, inline PeekTranscript, step-body
 * inspection, archive paging, and issue filtering. */
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FiChevronDown, FiClock, FiEye } from "react-icons/fi";
import { modelLabel } from "../../../../../src/service/contracts/models.ts";
import {
  stepDisplayState,
  type WorkflowRun,
  type WorkflowStep,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { publicError } from "../../../../../src/service-contract.ts";
import type { WorkbenchStreamClient } from "../../../client/observer";
import { useWorkbench } from "../../../client/use-workbench";
import type { RunReader } from "../../../client/workflow-observation";
import { describeError, useT } from "../../../i18n/locale";
import { checkSetAside } from "../../../navigation/workflow-assignments";
import { Markdown } from "../../rich/Markdown";
import { RetainedStepResult } from "../RetainedStepResult";
import { WorkflowStepSummary } from "../WorkflowEvidence";
import { assignStepsToWaves } from "./epic-projections";
import { ContextRing, MemberIcon, PeekTranscript } from "./SubagentTelemetry";
import { WorkerFailure } from "./WorkerFailure";
import { formatElapsed, workflowLive } from "./workflow-helpers";
import {
  memberSurface,
  type SubagentMember,
  subagentMembers,
  type TimelineIssue,
  timelineIssues,
} from "./workflow-telemetry";

const PREVIEW = 4;

const ISSUE_FILTERS = ["current", "recovered", "history", "cleanup"] as const;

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

const NOOP_READER: Pick<ServiceClient, "workbenchRead"> = {
  workbenchRead: async () => ({
    kind: "error",
    error: publicError("unavailable"),
  }),
};

/** Merge earlier archived step pages with the live page, preserving latest
 * step states for overlapping parallel entries. */
export function useStepPages(
  reader: RunReader | undefined,
  run: WorkflowRun | null,
) {
  const [before, setBefore] = useState<number | undefined>();
  const history = useWorkbench(
    reader ?? NOOP_READER,
    run && reader && before !== undefined
      ? { kind: "workflow", id: run.id, before }
      : null,
  );
  const historical =
    history.value?.kind === "workflow" && history.value.response.type === "run"
      ? history.value.response.run
      : null;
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
      prior && prior.reader === reader && prior.epoch === epoch ? prior : null;
    const cursor = older?.stepsBefore ?? continued?.cursor ?? offset;
    if (!older && (!continued || offset === cursor))
      return { steps: pageSteps, cursor };
    const all = new Map<string, WorkflowStep>();
    for (const group of [older?.steps, continued?.steps, pageSteps])
      for (const step of group ?? []) all.set(step.id, step);
    return { steps: [...all.values()], cursor };
  }, [reader, epoch, pageSteps, offset, older]);
  useLayoutEffect(() => {
    retained.current = epoch ? { reader, epoch, steps, cursor } : null;
  }, [reader, epoch, steps, cursor]);
  const loadEarlier = () => {
    if (!cursor) return;
    if (before === cursor) history.refresh();
    else setBefore(cursor);
  };
  return {
    steps,
    cursor,
    older,
    loadEarlier,
    loading: history.loading,
    error: history.error,
    refresh: history.refresh,
  };
}

/** Leaf elapsed timer so live ticks never re-render the surrounding timeline. */
export function StepElapsed({
  step,
  now,
}: {
  step: WorkflowStep;
  now?: number;
}) {
  const { t } = useT();
  const from = step.timing?.startedAt;
  const to = step.timing?.settledAt;
  const running = step.status === "running" && from != null && to == null;
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!running || now !== undefined) return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, now]);
  if (from == null) return null;
  const end = running ? (now ?? tick) : to;
  if (end == null || end < from) return null;
  return (
    <time>
      {formatElapsed(Math.max(0, Math.round((end - from) / 1000)), t)}
    </time>
  );
}

/** Expanded step body; Markdown only mounts once the step itself is opened. */
function renderStepDetailBody({
  run,
  step,
  hasReader,
  detailOpen,
  detailResult,
  onToggleDetail,
  onRetryDetail,
  onOpenStep,
  t,
  tx,
}: {
  run: WorkflowRun;
  step: WorkflowStep;
  hasReader: boolean;
  detailOpen: boolean;
  detailResult?: ReturnType<typeof useWorkbench>;
  onToggleDetail(): void;
  onRetryDetail(): void;
  onOpenStep?(step: WorkflowStep): void;
  t: ReturnType<typeof useT>["t"];
  tx: ReturnType<typeof useT>["tx"];
}) {
  return (
    <div className="workflow-step-body">
      <code>{step.id}</code>
      {step.workerFailure && <WorkerFailure step={step} />}
      {step.model && (
        <p className="inspector-note">
          {t("Model: {model}", { model: modelLabel(step.model) })}
        </p>
      )}
      {(step.expectedRed ||
        (step.childRunId &&
          step.status !== "completed" &&
          step.status !== "running")) && <p>{tx(step.status)}</p>}
      {step.exitCode !== null && (
        <p>
          {t("Exit code")}: {step.exitCode}
        </p>
      )}
      {step.text && (
        <Markdown text={step.text} projectLinks turnCwd={run.execution?.cwd} />
      )}
      {step.childRunId && onOpenStep && (
        <button
          type="button"
          className="ghost"
          onClick={() => onOpenStep(step)}
        >
          {t("Open subagent context")}
        </button>
      )}
      {step.truncated && <p>{t("Preview is truncated.")}</p>}
      {hasReader && (
        <button
          type="button"
          className="ghost"
          aria-expanded={detailOpen}
          onClick={onToggleDetail}
        >
          {t("Read recorded step result")}
        </button>
      )}
      {detailOpen && detailResult?.value?.kind === "file" && (
        <RetainedStepResult file={detailResult.value} />
      )}
      {detailOpen && detailResult?.error && (
        <p role="alert">
          {describeError(t, detailResult.error)}{" "}
          <button type="button" className="ghost" onClick={onRetryDetail}>
            {t("Try again")}
          </button>
        </p>
      )}
    </div>
  );
}

const StepHeading = memo(
  WorkflowStepSummary,
  (a, b) =>
    a.step === b.step &&
    checkSetAside(a.run, a.step) === checkSetAside(b.run, b.step),
);

export interface RunTimelineProps {
  run: WorkflowRun;
  /** Pre-merged steps when the parent already owns archive paging. */
  steps?: readonly WorkflowStep[];
  /** Remaining archived steps cursor when parent owns paging. */
  cursor?: number;
  older?: WorkflowRun | null;
  loadingEarlier?: boolean;
  earlierError?: string;
  onLoadEarlier?(): void;
  reader?: RunReader;
  workbenchStream?: WorkbenchStreamClient;
  now?: number;
  onOpenStep?(step: WorkflowStep): void;
  /** Start with every step on the loaded page visible (standalone WorkflowCard). */
  showAll?: boolean;
  /** Collapse the raw step timeline behind a summary disclosure (multi-wave Epics). */
  defaultCollapsed?: boolean;
  /** Default wave scope when viewing a multi-wave Epic timeline. */
  waveFilterIndex?: number;
}

export const RunTimeline = memo(function RunTimeline({
  run,
  steps: suppliedSteps,
  cursor: suppliedCursor,
  older: suppliedOlder,
  loadingEarlier: suppliedLoading,
  earlierError: suppliedError,
  onLoadEarlier: suppliedLoadEarlier,
  reader,
  workbenchStream,
  now,
  onOpenStep,
  showAll = false,
  defaultCollapsed = false,
  waveFilterIndex,
}: RunTimelineProps) {
  const translator = useT();
  const { t, tx } = translator;
  const ownPaging = suppliedSteps === undefined;
  const paged = useStepPages(
    ownPaging ? reader : undefined,
    ownPaging ? run : null,
  );
  const steps = suppliedSteps ?? (reader ? paged.steps : run.steps);
  const cursor =
    suppliedSteps !== undefined
      ? suppliedCursor
      : reader
        ? paged.cursor
        : run.stepsBefore;
  const older = suppliedSteps !== undefined ? suppliedOlder : paged.older;
  const loadingEarlier =
    suppliedSteps !== undefined ? !!suppliedLoading : paged.loading;
  const earlierError =
    suppliedSteps !== undefined ? suppliedError : paged.error;
  const loadEarlier =
    suppliedLoadEarlier ?? (reader ? paged.loadEarlier : undefined);

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [waveOnly, setWaveOnly] = useState(waveFilterIndex !== undefined);
  const [all, setAll] = useState(showAll);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [peek, setPeek] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [selectedIssue, setSelectedIssue] = useState<TimelineIssue | null>(
    null,
  );
  const streamConnected = !!workbenchStream?.connected;
  const detailLive = Boolean(
    workflowLive(run) &&
      detail &&
      steps.some((step) => step.id === detail && step.status === "running"),
  );
  const detailResult = useWorkbench(
    reader ?? NOOP_READER,
    reader && detail
      ? { kind: "workflow-detail", id: run.id, stepId: detail }
      : null,
    detailLive ? (streamConnected ? 30000 : 1000) : 0,
  );
  const detailNudge = detailResult.nudge;
  useEffect(() => {
    if (!workbenchStream || !detail) return;
    return workbenchStream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      const matchesRun = !event.runId || event.runId === run.id;
      const matchesStep = !event.stepId || event.stepId === detail;
      if (!matchesRun || !matchesStep) return;
      if (
        event.topics.includes("workflow-transcript") ||
        event.topics.includes("workflow-active")
      )
        detailNudge();
    });
  }, [workbenchStream, run.id, detail, detailNudge]);
  const pendingScrollRef = useRef<string | null>(null);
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

  const effectiveRun = useMemo(
    () => (steps === run.steps ? run : { ...run, steps: [...steps] }),
    [run, steps],
  );
  const membersByStep = useMemo(() => {
    const map = new Map<string, SubagentMember>();
    for (const member of subagentMembers([effectiveRun], translator))
      map.set(member.step.id, member);
    return map;
  }, [effectiveRun, translator]);

  const active = workflowLive(run);
  const stepWaves = useMemo(
    () =>
      waveFilterIndex !== undefined
        ? assignStepsToWaves(effectiveRun, steps)
        : undefined,
    [waveFilterIndex, effectiveRun, steps],
  );
  const scopedSteps = useMemo(
    () =>
      waveOnly && waveFilterIndex !== undefined && stepWaves
        ? steps.filter((step) => stepWaves.get(step.id) === waveFilterIndex)
        : steps,
    [waveOnly, waveFilterIndex, stepWaves, steps],
  );
  const current =
    active && scopedSteps.find((step) => step.status === "running");
  const { byId, counts } = useMemo(
    () => timelineIssues(run, scopedSteps),
    [run, scopedSteps],
  );
  const allIssueCounts = useMemo(
    () => (scopedSteps === steps ? counts : timelineIssues(run, steps).counts),
    [run, steps, scopedSteps, counts],
  );
  const filter = selectedIssue && counts[selectedIssue] ? selectedIssue : null;
  const filteredSteps = useMemo(
    () =>
      filter
        ? scopedSteps.filter((s) => byId.get(s.id) === filter)
        : scopedSteps,
    [scopedSteps, filter, byId],
  );
  const firstIssue = counts.current
    ? scopedSteps.find((s) => byId.get(s.id) === "current")
    : undefined;
  const start =
    showAll || all || filter ? 0 : Math.max(0, filteredSteps.length - PREVIEW);
  const visibleSteps = start ? filteredSteps.slice(start) : filteredSteps;
  const labels = {
    current: t("Needs attention ({count})", { count: counts.current }),
    recovered: t("Recovered ({count})", { count: counts.recovered }),
    history: t("Past issues ({count})", { count: counts.history }),
    cleanup: t("Cleanup warnings ({count})", { count: counts.cleanup }),
  };

  useEffect(() => {
    const targetId = pendingScrollRef.current;
    if (!targetId || !visibleSteps.some((step) => step.id === targetId)) return;
    const node = rows.current.get(targetId);
    if (!node) return;
    pendingScrollRef.current = null;
    node.scrollIntoView?.({ block: "center" });
  }, [visibleSteps]);

  if (!steps.length) return null;

  const toggleExpand = (stepId: string) => {
    const closing = expanded.has(stepId);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (closing) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
    if (closing && detail === stepId) setDetail(null);
  };

  const scrollToStep = (stepId: string) => {
    const node = rows.current.get(stepId);
    if (node) {
      node.scrollIntoView?.({ block: "center" });
      return;
    }
    pendingScrollRef.current = stepId;
    setSelectedIssue(null);
    if (!all) setAll(true);
  };

  const handleLoadEarlier = () => {
    if (!loadEarlier) return;
    const firstId = visibleSteps[0]?.id ?? steps[0]?.id;
    const el = firstId ? rows.current.get(firstId) : undefined;
    const pane = el?.closest<HTMLElement>(
      ".chat-messages, .history-run .workflow-card",
    );
    if (el && pane)
      prepend.current = {
        el,
        top: el.getBoundingClientRect().top,
        pane,
      };
    setAll(true);
    loadEarlier();
  };

  const hasControls =
    waveFilterIndex !== undefined ||
    (!showAll && scopedSteps.length > PREVIEW) ||
    (!!cursor && !!loadEarlier) ||
    (current && scopedSteps.length > 5) ||
    byId.size > 0;

  if (defaultCollapsed && collapsed) {
    const waveStepCount =
      waveFilterIndex !== undefined && stepWaves
        ? steps.filter((step) => stepWaves.get(step.id) === waveFilterIndex)
            .length
        : steps.length;
    const totalStepCount = (cursor ?? 0) + steps.length;
    const summaryParts = [
      waveFilterIndex !== undefined
        ? t("Wave {index}: {count} steps", {
            index: waveFilterIndex + 1,
            count: waveStepCount,
          })
        : "",
      t("{count} total steps", { count: totalStepCount }),
      allIssueCounts.current > 0
        ? t("Needs attention ({count})", { count: allIssueCounts.current })
        : "",
      allIssueCounts.recovered > 0
        ? t("Recovered ({count})", { count: allIssueCounts.recovered })
        : "",
      allIssueCounts.history > 0
        ? t("Past issues ({count})", { count: allIssueCounts.history })
        : "",
      allIssueCounts.cleanup > 0
        ? t("Cleanup warnings ({count})", { count: allIssueCounts.cleanup })
        : "",
    ].filter(Boolean);
    return (
      <section
        className="run-timeline run-timeline-collapsed"
        aria-label={t("Execution timeline")}
      >
        <button
          type="button"
          className="ghost run-timeline-toggle"
          aria-expanded={false}
          onClick={() => setCollapsed(false)}
        >
          <FiChevronDown aria-hidden="true" />
          <span className="workflow-line-heading">
            {t("Execution log & checks")}
          </span>
          <span className="run-timeline-summary">
            {summaryParts.join(" · ")}
          </span>
        </button>
      </section>
    );
  }

  return (
    <section className="run-timeline" aria-label={t("Execution timeline")}>
      <header>
        {defaultCollapsed ? (
          <button
            type="button"
            className="ghost run-timeline-toggle open"
            aria-expanded={true}
            onClick={() => setCollapsed(true)}
          >
            <FiChevronDown aria-hidden="true" />
            <h4 className="workflow-line-heading">
              {t("Execution log & checks")}
            </h4>
          </button>
        ) : (
          <h4 className="workflow-line-heading">{t("Execution timeline")}</h4>
        )}
        {hasControls && (
          <nav className="workflow-actions">
            {waveFilterIndex !== undefined && (
              <button
                type="button"
                className="ghost"
                aria-pressed={waveOnly}
                onClick={() => setWaveOnly((v) => !v)}
              >
                {waveOnly
                  ? t("Wave {index} only", { index: waveFilterIndex + 1 })
                  : t("All waves")}
              </button>
            )}
            {!showAll && !filter && scopedSteps.length > PREVIEW && (
              <button
                type="button"
                className="ghost"
                aria-expanded={all}
                onClick={() => setAll(!all)}
              >
                {all
                  ? t("Show latest steps")
                  : t("Show {count} earlier steps", { count: start })}
              </button>
            )}
            {!!cursor && !!loadEarlier && (
              <button
                type="button"
                className="ghost"
                disabled={loadingEarlier}
                onClick={handleLoadEarlier}
              >
                {t("Earlier workflow steps")}
              </button>
            )}
            {current && scopedSteps.length > 5 && (
              <button
                type="button"
                className="ghost"
                onClick={() => scrollToStep(current.id)}
              >
                {t("Go to active step")}
              </button>
            )}
            {byId.size > 0 &&
              ISSUE_FILTERS.map((key) => {
                if (!counts[key] && key !== "current") return null;
                return (
                  <button
                    key={key}
                    type="button"
                    className="ghost"
                    data-issue={key}
                    aria-pressed={filter === key}
                    disabled={!counts[key]}
                    title={
                      cursor ? t("Filters currently loaded steps") : undefined
                    }
                    onClick={() =>
                      setSelectedIssue(filter === key ? null : key)
                    }
                  >
                    {labels[key]}
                  </button>
                );
              })}
            {firstIssue && scopedSteps.length > PREVIEW && (
              <button
                type="button"
                className="ghost"
                onClick={() => scrollToStep(firstIssue.id)}
              >
                {t("Go to first issue")}
              </button>
            )}
          </nav>
        )}
      </header>
      {earlierError && <p role="alert">{describeError(t, earlierError)}</p>}
      {!!cursor && !loadEarlier && (
        <small>{t("Showing steps on this page.")}</small>
      )}
      <WorkflowAttemptSummary steps={steps} />
      <ol className="workflow-timeline" start={(cursor ?? 0) + start + 1}>
        {visibleSteps.map((step) => {
          const open = expanded.has(step.id);
          const member = membersByStep.get(step.id);
          const issue = byId.get(step.id);
          const past = issue === "history" || issue === "recovered";
          const stateClass = step.expectedRed
            ? "baseline"
            : issue && issue !== "current"
              ? issue
              : step.status;
          if (member) {
            const surface = memberSurface(member);
            const peeking = peek === step.id;
            const canOpenAgent = Boolean(step.childRunId && onOpenStep);
            const kindLabel = tx(step.kind);
            const showKind = kindLabel !== member.label;
            return (
              <li
                key={step.id}
                className={`${stateClass} is-agent`}
                ref={(node) => {
                  if (node) rows.current.set(step.id, node);
                  else rows.current.delete(step.id);
                }}
              >
                <div
                  className="deck-row"
                  {...surface}
                  data-tone={past ? "idle" : surface["data-tone"]}
                >
                  <button
                    type="button"
                    className={
                      canOpenAgent
                        ? "ghost deck-row-open"
                        : "ghost deck-row-open workflow-step-toggle"
                    }
                    aria-expanded={canOpenAgent ? undefined : open}
                    title={
                      canOpenAgent
                        ? [t("Open subagent context"), member.model]
                            .filter(Boolean)
                            .join(" · ")
                        : member.model
                    }
                    onClick={() =>
                      canOpenAgent ? onOpenStep?.(step) : toggleExpand(step.id)
                    }
                  >
                    {past ? (
                      <FiClock aria-hidden="true" />
                    ) : (
                      <MemberIcon member={member} />
                    )}
                    <span className="deck-row-name" title={member.model}>
                      <strong>{member.label}</strong>
                      {showKind && (
                        <span className="deck-row-kind">{kindLabel}</span>
                      )}
                    </span>
                    <span className="deck-row-info">
                      <span>
                        {issue === "recovered"
                          ? t("Superseded by a successful plan")
                          : issue === "history"
                            ? t("Earlier attempt")
                            : member.activity}
                      </span>
                      {step.status === "running" && step.live && (
                        <span className="deck-row-tools">
                          {`${t("Tools")} ${step.live.toolCount}`}
                        </span>
                      )}
                      {issue === "current" && step.text && !open && (
                        <span className="deck-reason">
                          {step.text.slice(0, 180)}
                        </span>
                      )}
                    </span>
                    <span className="deck-row-stats">
                      {member.context && member.percent !== undefined && (
                        <ContextRing
                          percent={member.percent}
                          context={member.context}
                        />
                      )}
                      <StepElapsed step={step} now={now} />
                    </span>
                  </button>
                  {step.childRunId && reader && (
                    <button
                      type="button"
                      className="ghost deck-peek-toggle"
                      aria-expanded={peeking}
                      title={t("Peek subagent activity")}
                      aria-label={`${t("Peek subagent activity")} · ${member.label}`}
                      onClick={() => setPeek(peeking ? null : step.id)}
                    >
                      <FiEye aria-hidden="true" />
                    </button>
                  )}
                  {canOpenAgent && (
                    <button
                      type="button"
                      className="ghost workflow-step-expand"
                      aria-expanded={open}
                      title={t("Step result")}
                      aria-label={`${t("Step result")} · ${member.label}`}
                      onClick={() => toggleExpand(step.id)}
                    >
                      <FiChevronDown aria-hidden="true" />
                    </button>
                  )}
                  {peeking && step.childRunId && reader && (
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
                  {open &&
                    renderStepDetailBody({
                      run,
                      step,
                      hasReader: !!reader,
                      detailOpen: detail === step.id,
                      detailResult,
                      onToggleDetail: () =>
                        setDetail((current) =>
                          current === step.id ? null : step.id,
                        ),
                      onRetryDetail: () => detailResult.refresh(),
                      onOpenStep,
                      t,
                      tx,
                    })}
                </div>
              </li>
            );
          }
          return (
            <li
              key={step.id}
              className={stateClass}
              ref={(node) => {
                if (node) rows.current.set(step.id, node);
                else rows.current.delete(step.id);
              }}
            >
              <button
                type="button"
                className="workflow-step-toggle"
                aria-expanded={open}
                onClick={() => toggleExpand(step.id)}
              >
                <StepHeading run={run} step={step} />
                {issue === "cleanup" && (
                  <span className="workflow-cleanup-label">
                    {t("Check cleanup")}
                  </span>
                )}
                {issue === "history" && <span>{t("Earlier attempt")}</span>}
                <StepElapsed step={step} now={now} />
              </button>
              {!open &&
                (issue === "current" || issue === "cleanup") &&
                step.text && (
                  <p className="step-reason">{step.text.split("\n", 1)[0]}</p>
                )}
              {open &&
                renderStepDetailBody({
                  run,
                  step,
                  hasReader: !!reader,
                  detailOpen: detail === step.id,
                  detailResult,
                  onToggleDetail: () =>
                    setDetail((current) =>
                      current === step.id ? null : step.id,
                    ),
                  onRetryDetail: () => detailResult.refresh(),
                  onOpenStep,
                  t,
                  tx,
                })}
            </li>
          );
        })}
      </ol>
    </section>
  );
});
