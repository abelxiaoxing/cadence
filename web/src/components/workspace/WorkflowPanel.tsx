import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FiAlertTriangle,
  FiCheck,
  FiChevronDown,
  FiSquare,
  FiX,
} from "react-icons/fi";
import { modelLabel } from "../../../../src/service/contracts/models.ts";
import {
  type DeliveryObservation,
  deliveryStages,
  hasReviewHistory,
  type WorkflowRun,
  type WorkflowStep,
  workflowDiagnostics,
} from "../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import { useWorkbench } from "../../client/use-workbench";
import {
  describeError,
  type MessageKey,
  type Translator,
  useT,
} from "../../i18n/locale";
import {
  checkSetAside,
  workflowAgentLabel,
} from "../../navigation/workflow-assignments";
import { CopyButton } from "../rich/CopyButton";
import { Markdown } from "../rich/Markdown";
import type { WorkflowAgent } from "./AgentDock";
import { HalfRingSpinner } from "./ChatSteps";
import { RetainedStepResult } from "./RetainedStepResult";
import {
  AssignmentBoard,
  acceptanceLabel,
  checkLabel,
  DeliveryDetails,
  Deviations,
} from "./WorkflowEvidence";
import { RoleEditor, RoleSummary } from "./WorkflowRoleModels";

export { AssignmentBoard, DeliveryDetails, Deviations };
export type CanCancelWorkflow = (run: WorkflowRun) => boolean;

const LIVE = ["queued", "running"];
export const workflowLive = (run: WorkflowRun) => LIVE.includes(run.status);
/** When the owner accepted a run (its own clock); older records carry only
 * their first child's creation, and some nothing at all. */
export function workflowStartedAt(run: WorkflowRun): number | null {
  return (
    run.diagnostics?.acceptedAt ??
    (run.stepsBefore
      ? null
      : run.steps.reduce<number | null>((first, step) => {
          const at = step.timing?.createdAt;
          return at === undefined ? first : Math.min(first ?? at, at);
        }, null))
  );
}
/** A live run's status word: what it is doing now. */
export function workflowActivity(run: WorkflowRun): string {
  if (run.status === "queued") return "queued";
  return run.phase === "research" ? "researching" : run.phase;
}
/** Where each workflow line goes: after the newest turn shown that began
 * before the run, or ahead of every turn when none did and no earlier turn is
 * left to read (it waits while one is). An undated run ends the transcript,
 * and nothing is placed before any turn is read. Workflows belong to the
 * conversation, not to a branch: on any branch a line goes where its time falls. */
export function placeWorkflows(
  turns: readonly { header: { id: string; at: number } }[],
  runs: Iterable<WorkflowRun>,
  earlier: boolean,
): {
  start: WorkflowRun[];
  after: ReadonlyMap<string, WorkflowRun[]>;
  end: WorkflowRun[];
} {
  const start: WorkflowRun[] = [],
    end: WorkflowRun[] = [];
  const after = new Map<string, WorkflowRun[]>();
  if (!turns.length) return { start, after, end };
  const dated = turns.filter((turn) => turn.header.at > 0);
  const begin = (run: WorkflowRun) =>
    workflowStartedAt(run) ?? Number.MAX_SAFE_INTEGER;
  for (const run of [...runs].sort((a, b) => begin(a) - begin(b))) {
    const at = workflowStartedAt(run);
    const holder =
      at === null ? undefined : dated.findLast((turn) => turn.header.at <= at);
    if (at === null || !dated.length) end.push(run);
    else if (holder)
      after.set(holder.header.id, [
        ...(after.get(holder.header.id) ?? []),
        run,
      ]);
    else if (!earlier) start.push(run);
  }
  return { start, after, end };
}
/** Workflows of one list read at first, and added each time the turns shown
 * could hold older ones. */
export const RUN_WINDOW = 8;
/** The next number of a list's newest workflow IDs (oldest first) to read: it
 * grows once every ID in the window was read or found unreadable while the
 * oldest run read began after the oldest turn shown, or once all are shown. */
export function nextRunWindow(
  ids: readonly string[],
  size: number,
  runs: ReadonlyMap<string, WorkflowRun>,
  unreadable: ReadonlySet<string>,
  firstTurnAt: number | undefined,
  allTurns: boolean,
): number {
  if (size >= ids.length) return size;
  const window = ids.slice(-size);
  if (window.some((id) => !runs.has(id) && !unreadable.has(id))) return size;
  const starts = window.flatMap((id) => {
    const run = runs.get(id);
    const at = run ? workflowStartedAt(run) : null;
    return at === null ? [] : [at];
  });
  const oldest = starts.length ? Math.min(...starts) : Number.POSITIVE_INFINITY;
  return allTurns || (firstTurnAt !== undefined && oldest >= firstTurnAt)
    ? size + RUN_WINDOW
    : size;
}
/** A whole seconds count as a compact duration, in the reader's locale. */
function formatElapsed(s: number, t: Translator["t"]): string {
  if (s < 60) return t("{s}s", { s });
  if (s < 3600) return t("{m}m {s}s", { m: Math.floor(s / 60), s: s % 60 });
  return t("{h}h {m}m", {
    h: Math.floor(s / 3600),
    m: Math.floor((s % 3600) / 60),
  });
}
/** Acceptance to settlement, both by the owner's clock; never the browser's. */
function workflowDuration(run: WorkflowRun, t: Translator["t"]): string {
  const start = run.diagnostics?.acceptedAt,
    end = run.diagnostics?.settledAt;
  if (!start || !end || end < start) return "";
  return formatElapsed(Math.round((end - start) / 1000), t);
}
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
const branchName = (ref: string) => ref.replace(/^refs\/heads\//u, "");
function merged(run: WorkflowRun) {
  return (
    run.mergedCommit ??
    (run.delivery?.integration.status === "applied"
      ? run.delivery.integration.after
      : null)
  );
}
function research(run: WorkflowRun) {
  return (
    !run.stage &&
    !run.delivery &&
    (run.phase === "research" ||
      (!run.stepsBefore &&
        !run.tasks?.length &&
        run.steps.length > 0 &&
        run.steps.every((s) => s.kind === "research")))
  );
}
function branchWarning(d: DeliveryObservation, t: Translator["t"]) {
  return t("not merged into {branch}; the result is on {task}", {
    branch: branchName(d.binding.target.branch),
    task: branchName(d.taskBranch),
  });
}
export function WorkflowLine({
  client,
  run,
  canCancelWorkflow,
  onOpen,
  onOpenStep,
  onDiscuss,
  onChanged,
}: {
  client: ServiceClient;
  run: WorkflowRun;
  canCancelWorkflow?: CanCancelWorkflow;
  onOpen(): void;
  onOpenStep?(step: WorkflowStep): void;
  onDiscuss?(text: string): void;
  onChanged?(): void;
}) {
  const { t, tx } = useT();
  const goal = useId();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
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
          onClick={() => setExpanded((shown) => !shown)}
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
 * and, once settled, its outcome. Every fact is
 * read from the polled run; the main-area workflow view keeps the complete
 * steps, checks and delivery diagnostics. */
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
function WorkflowOutcome({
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
  const facts =
    commit ||
    unmerged ||
    d?.acceptance ||
    duration ||
    sync?.backup ||
    run.verification;
  return (
    <>
      {notice && <p className="workflow-outcome-notice">{tx(notice)}</p>}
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

export { PlanCard } from "./PlanCard";
/** Request orderly closure of one workflow; the reply is an observation, never a retry. */
export async function cancelWorkflow(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  canCancelWorkflow: CanCancelWorkflow,
): Promise<string> {
  if (!canCancelWorkflow(run)) return "stale";
  const reply = await client.workbenchCommand({
    kind: "workflow-cancel",
    commandId: crypto.randomUUID(),
    epoch: run.epoch,
    runId: run.id,
  });
  return reply.kind === "error" ? reply.error.code : "";
}
/** An accepted Stop is not settlement. A retained button must still pass
 * both its own allocation gate and the currently displayed live run. */
function useWorkflowStop(
  client: ServiceClient,
  run: WorkflowRun | null,
  allowed?: CanCancelWorkflow,
  refresh?: () => void,
) {
  const id = run?.id,
    epoch = run?.epoch,
    live = !!run && workflowLive(run);
  const target = useMemo(
    () => ({ client, id, epoch, live }),
    [client, id, epoch, live],
  );
  const current = useRef<typeof target | null>(target);
  current.current = target;
  const issued = useRef<typeof target | null>(null);
  const [reply, setReply] = useState<{
    target: typeof target;
    error: string;
  } | null>(null);
  useEffect(() => {
    current.current = target;
    return () => {
      current.current = null;
    };
  }, [target]);
  const stop = async () => {
    if (
      !live ||
      current.current !== target ||
      issued.current === target ||
      !allowed?.(run)
    )
      return;
    issued.current = target;
    setReply({ target, error: "" });
    const error = await cancelWorkflow(client, run, allowed);
    if (current.current !== target) return;
    if (error) {
      issued.current = null;
      setReply({ target, error });
    }
    refresh?.();
  };
  return {
    stop,
    busy: issued.current === target,
    error: reply?.target === target ? reply.error : "",
  };
}
type WorkflowCardProps = {
  viewer?: import("./chat/types").ViewerTicket;
  reader?: import("../../client/workflow-observation").RunReader;
  client: ServiceClient;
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
  client,
  reader = client,
  viewer,
  id,
  onChanged,
  onOpenAgent,
  canCancelWorkflow,
}: WorkflowCardProps) {
  const { t, tx } = useT();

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
  const [diagnostics, showDiagnostics] = useState(false);
  const [git, showGit] = useState(false);
  const [environment, showEnvironment] = useState(false);
  const [tasks, showTasks] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const result = useWorkbench(
    reader,
    run && detail ? { kind: "workflow-detail", id, stepId: detail } : null,
    run &&
      workflowLive(run) &&
      run.steps.some((s) => s.id === detail && s.status === "running")
      ? 1000
      : 0,
  );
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
  return (
    <article className="workflow-card" aria-label={t("Workflow progress")}>
      <header>
        <strong>{run?.goal ?? t("Reading workflow…")}</strong>
        {run && <WorkflowRunState run={run} />}
      </header>
      {(page.error || history.error || error) && (
        <p role="alert">
          {error || page.error || history.error} ·{" "}
          {t(
            "State unavailable is not completion; nothing is resubmitted automatically.",
          )}
        </p>
      )}
      {/* What the delivery could not meet leads the view, before anything
          that reads as an ordinary outcome. */}
      {run && <Deviations run={run} />}
      {run && !active && <WorkflowOutcome run={run} />}
      {run?.notice && (active || run.status === "completed") && (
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
              <p>{t("Paths added to the write scope after approval:")}</p>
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
      {run && hasReviewHistory(run) && (
        <p className="inspector-note">
          {t(
            "Agent review is not human review; isolated checkouts and their results are kept.",
          )}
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
                  const pane = el?.closest<HTMLElement>(".chat-messages");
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
                onClick={() =>
                  rows.current
                    .get(current.id)
                    ?.scrollIntoView({ block: "center" })
                }
              >
                {t("Go to active step")}
              </button>
            )}
          </nav>
          <WorkflowAttemptSummary steps={steps} />
          <ol className="workflow-timeline">
            {steps.map((step) => {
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
                      <Markdown text={step.text} />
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
      {active && busy && (
        <p role="status">
          {t("Stop requested; settlement is not yet confirmed.")}
        </p>
      )}
      {active && (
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
    steps.filter((s) => s.status === status).length;
  const partial = count("partial"),
    blocked = count("blocked");
  if (!partial && !blocked) return null;
  return (
    <p className="inspector-note">
      {t(
        "Attempts shown: {partial} partial · {blocked} blocked · {failed} failed",
        { partial, blocked, failed: count("failed") },
      )}
      {" · "}
      {t(
        "Partial or blocked assignments preserve work; they are not process failures or delivery approval.",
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
        {step.expectedRed
          ? tx("Expected baseline failure observed")
          : tx(step.status)}
      </span>
      {checkSetAside(run, step) && (
        <span className="workflow-set-aside">
          {t("set aside by a recorded deviation")}
        </span>
      )}
    </>
  );
}
