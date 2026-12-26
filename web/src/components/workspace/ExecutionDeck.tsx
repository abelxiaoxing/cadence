/** Compact workflow controls; detailed activity only mounts on request. */
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  useCallback,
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
  FiChevronUp,
  FiCpu,
  FiEye,
  FiFileText,
  FiRotateCw,
  FiSearch,
  FiTerminal,
  FiX,
} from "react-icons/fi";
import type { ChatTurn } from "../../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import {
  type ContextUsage,
  contextPercent,
  formatTokens,
} from "../../client/context-usage";
import { useWorkbench } from "../../client/use-workbench";
import { useT } from "../../i18n/locale";
import { formatElapsed } from "../../layout/StatusItem";
import type { WorkflowAgent } from "./AgentDock";
import { HalfRingSpinner } from "./ChatSteps";
import {
  type DeckMember,
  deckElapsedMs,
  peekTarget,
  subagentMembers,
} from "./execution-deck-helpers";
import { Deviations } from "./WorkflowEvidence";
import { CadencePulse } from "./workflow/CadencePulse";
import { RunTimeline } from "./workflow/RunTimeline";
import { WorkflowOutcome, WorkflowStages } from "./workflow/WorkflowLine";
import {
  WorkflowRecord,
  type WorkflowRecordAccess,
} from "./workflow/WorkflowRecord";
import { workflowActivity, workflowLive } from "./workflow/workflow-helpers";

export { ReadOnlyAgentComposer } from "./ReadOnlyAgentComposer";

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function PeekTranscript({
  client,
  runId,
  stepId,
  live,
}: {
  client: Pick<ServiceClient, "workbenchRead">;
  runId: string;
  stepId: string;
  live: boolean;
}) {
  const { t, tx } = useT();
  const read = useWorkbench(
    client,
    { kind: "workflow-transcript", id: runId, stepId },
    live ? 1000 : 0,
  );
  const turn: ChatTurn | null =
    read.value?.kind === "workflow-transcript" ? read.value.turn : null;
  if (!turn)
    return (
      <p className="deck-peek-note">
        {read.error ? (
          tx(read.error)
        ) : (
          <>
            <span className="working-spin" aria-hidden="true" />
            <span className="visually-hidden">{t("Reading…")}</span>
          </>
        )}
      </p>
    );
  const recent = turn.items
    .filter((item) => item.role === "tool" || item.role === "thinking")
    .slice(-5)
    .reverse();
  if (!recent.length)
    return <p className="deck-peek-note">{t("No steps recorded yet.")}</p>;
  return (
    <ul className="deck-peek-list">
      {recent.map((item) => {
        const stateClass = item.error
          ? "err"
          : item.state === "completed"
            ? "ok"
            : "run";
        return (
          <li key={item.id} className="deck-peek-row">
            <span
              className={`deck-peek-state ${stateClass}`}
              aria-hidden="true"
            >
              {item.error ? (
                <FiX />
              ) : item.state === "completed" ? (
                <FiCheck />
              ) : (
                <HalfRingSpinner />
              )}
            </span>
            <span className="deck-peek-kind">
              {item.role === "thinking" ? (
                <>
                  <FiCpu aria-hidden="true" />
                  {t("Thinking")}
                </>
              ) : item.name === "read" ? (
                <>
                  <FiFileText aria-hidden="true" />
                  read
                </>
              ) : item.name === "grep" || item.name === "find" ? (
                <>
                  <FiSearch aria-hidden="true" />
                  {item.name}
                </>
              ) : (
                <>
                  <FiTerminal aria-hidden="true" />
                  {item.name || t("Tool")}
                </>
              )}
            </span>
            <span className="deck-peek-target">
              {item.role === "thinking"
                ? item.text.trim() || t("Thinking")
                : peekTarget(item.args, item.id)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function memberSurface({ step, issue, retrying, percent }: DeckMember) {
  const tone =
    step.status === "canceled"
      ? "idle"
      : retrying || step.status === "partial" || step.status === "blocked"
        ? "warning"
        : issue
          ? "error"
          : step.status === "completed"
            ? "success"
            : step.status === "running"
              ? "active"
              : "idle";
  return {
    "data-tone": tone,
    "data-high-usage": (percent !== undefined && percent >= 90) || undefined,
    style:
      percent === undefined
        ? undefined
        : ({ "--deck-fill": `${Math.min(percent, 100)}%` } as CSSProperties),
  };
}

function MemberIcon({ member }: { member: DeckMember }) {
  if (member.retrying) return <FiRotateCw aria-hidden="true" />;
  if (member.step.status === "canceled") return <FiX aria-hidden="true" />;
  if (member.issue) return <FiAlertTriangle aria-hidden="true" />;
  if (member.step.status === "completed") return <FiCheck aria-hidden="true" />;
  return (
    <span className={`agent-dot ${member.step.status}`} aria-hidden="true" />
  );
}

interface ExecutionDeckProps {
  client: Pick<ServiceClient, "workbenchRead">;
  runs: readonly WorkflowRun[];
  observedRuns?: ReadonlyMap<string, WorkflowRun>;
  unreadableRuns?: ReadonlySet<string>;
  onDisclose?(ids: readonly string[] | undefined): void;
  observationUnavailable?: boolean;
  stop?: ReactNode;
  context?: ContextUsage;
  record?: WorkflowRecordAccess;
  viewingAgent?: Pick<WorkflowAgent, "runId" | "stepId">;
  onOpenAgent?(agent: WorkflowAgent): void;
  onBackToMain?(): void;
}

function ContextStrip({
  tokens,
  window,
}: {
  tokens?: number | null;
  window?: number | null;
}) {
  const { t } = useT();
  if (tokens == null || !window) return null;
  const percent = contextPercent(tokens, window);
  const size = formatTokens(window);
  const description = t("Context {used} / {window} · {percent}%", {
    used: formatTokens(tokens),
    window: size,
    percent,
  });
  return (
    <div className="deck-hairline" title={description}>
      <span>{percent}%</span>
      <meter
        min={0}
        max={window}
        value={Math.min(tokens, window)}
        aria-label={t("Context window in use")}
        aria-valuetext={description}
      >
        {description}
      </meter>
      <span>{size}</span>
    </div>
  );
}

function DeckClock({ run }: { run: WorkflowRun }) {
  const { t } = useT();
  const elapsed = deckElapsedMs(run, useNow(workflowLive(run)));
  return elapsed !== undefined ? (
    <span className="deck-elapsed" title={t("Time elapsed")}>
      {formatElapsed(elapsed)}
    </span>
  ) : null;
}

function DeckDetails({
  id,
  client,
  runs,
  members,
  open,
  close,
  viewingAgent,
  record,
}: Pick<ExecutionDeckProps, "client" | "runs" | "viewingAgent" | "record"> & {
  id: string;
  members: readonly DeckMember[];
  open(agent: WorkflowAgent): void;
  close(): void;
}) {
  const { t, tx } = useT();
  const [peek, setPeek] = useState<string>();
  const panel = useRef<HTMLElement>(null);
  // A tall draft or the soft keyboard can leave less than half a viewport
  // above the bar. Fit the list to the remaining pane without resizing it.
  useLayoutEffect(() => {
    const el = panel.current;
    const pane = el
      ?.closest(".chat-workspace")
      ?.querySelector(".chat-messages");
    if (!el || !pane) return;
    const fit = () => {
      const available = Math.max(0, pane.clientHeight - 16);
      el.style.setProperty("--deck-room", `${available}px`);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const now = useNow(runs.some(workflowLive));
  const { byRun, completed, running } = useMemo(() => {
    const byRun = new Map<WorkflowRun, DeckMember[]>();
    let completed = 0;
    let running = 0;
    for (const member of members) {
      if (member.step.status === "completed") completed++;
      if (member.step.status === "running") running++;
      const group = byRun.get(member.run);
      if (group) group.push(member);
      else byRun.set(member.run, [member]);
    }
    return { byRun, completed, running };
  }, [members]);
  const success =
    !running &&
    runs.every(
      (run) =>
        run.status === "completed" &&
        !run.deviations?.length &&
        run.delivery?.integration.status !== "branch",
    );
  return (
    <section
      className="deck-details"
      data-success={success || undefined}
      ref={panel}
      id={id}
      aria-label={t("Workflow progress")}
    >
      <header className="deck-heading">
        <strong>
          {success && <FiCheck aria-hidden="true" />}
          {success ? t("Workflow completed") : t("Workflow progress")}
        </strong>
        {members.length > 0 && (
          <span className="deck-counts">
            <span>
              {t("{count} / {total} completed", {
                count: completed,
                total: members.length,
              })}
            </span>
            {running > 0 && (
              <span>{t("{count} running", { count: running })}</span>
            )}
          </span>
        )}
        <button
          type="button"
          className="ghost icon"
          aria-label={t("Close")}
          onClick={close}
        >
          <FiX aria-hidden="true" />
        </button>
      </header>
      {runs.map((run) => {
        const agents = byRun.get(run);
        return (
          <div className="deck-run" key={run.id}>
            <div className="deck-run-header">
              <strong>{run.goal}</strong>
              <span className={`ep-state ${run.status}`}>
                {tx(workflowLive(run) ? workflowActivity(run) : run.status)}
              </span>
            </div>
            {workflowLive(run) && run.notice && (
              <p className="deck-notice">{tx(run.notice)}</p>
            )}
            <WorkflowStages run={run} />
            {!!run.deviations?.length && <Deviations run={run} />}
            {!workflowLive(run) && <WorkflowOutcome run={run} />}
            <RunTimeline run={run} />
            {!!run.tasks?.length && (
              <ol className="deck-plan" aria-label={t("Task list")}>
                {run.tasks.map((task) => (
                  <li key={task.id} className={task.state}>
                    <span
                      className={`agent-dot ${task.state}`}
                      aria-hidden="true"
                    />
                    {task.title} · {tx(task.state)}
                  </li>
                ))}
              </ol>
            )}
            {!!agents?.length && (
              <h4 className="workflow-line-heading">
                {t("Subagents in this run")}
              </h4>
            )}
            {agents?.map((member) => {
              const { key, step, label, model, activity, context } = member;
              const start = step.timing?.startedAt;
              const end =
                step.timing?.settledAt ??
                (step.status === "running" ? now : null);
              const selected =
                viewingAgent?.runId === run.id &&
                viewingAgent.stepId === step.id;
              return (
                <div className="deck-row" key={key} {...memberSurface(member)}>
                  <button
                    type="button"
                    className="ghost deck-row-open"
                    aria-current={selected ? "true" : undefined}
                    onClick={() =>
                      open({ runId: run.id, stepId: step.id, label })
                    }
                  >
                    <MemberIcon member={member} />
                    <span className="deck-row-name" title={model}>
                      <strong>{label}</strong>
                    </span>
                    <span className="deck-row-info">
                      <span>{activity}</span>
                      {member.issue && step.text && (
                        <span className="deck-reason">
                          {step.text.slice(0, 180)}
                        </span>
                      )}
                    </span>
                    <span className="deck-row-stats">
                      {context && (
                        <span className="deck-usage" title={context}>
                          {member.percent}%
                        </span>
                      )}
                      {start != null && end != null && (
                        <time>{formatElapsed(end - start)}</time>
                      )}
                    </span>
                  </button>
                  {step.childRunId && (
                    <button
                      type="button"
                      className="ghost deck-peek-toggle"
                      aria-expanded={peek === key}
                      title={t("Peek subagent activity")}
                      aria-label={`${t("Peek subagent activity")} · ${label}`}
                      onClick={() => setPeek(peek === key ? undefined : key)}
                    >
                      <FiEye aria-hidden="true" />
                    </button>
                  )}
                  {peek === key && step.childRunId && (
                    <div className="deck-peek">
                      <PeekTranscript
                        client={client}
                        runId={run.id}
                        stepId={step.id}
                        live={step.status === "running"}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            {record && (
              <WorkflowRecord {...record} id={run.id} onOpenAgent={open} />
            )}
          </div>
        );
      })}
    </section>
  );
}

const SHORTCUTS = 4;

export function ExecutionDeck(props: ExecutionDeckProps) {
  const { runs, viewingAgent } = props;
  const active = useMemo(
    () =>
      viewingAgent ? runs.filter((r) => r.id === viewingAgent.runId) : runs,
    [runs, viewingAgent],
  );
  // Only an explicitly open panel follows its exact runs through settlement.
  const [opened, setOpened] = useState<Pick<WorkflowRun, "id" | "epoch">[]>([]);
  const { observedRuns, onDisclose } = props;
  useEffect(() => {
    if (!opened.length || !onDisclose) return;
    onDisclose(opened.map(({ id }) => id));
    return () => onDisclose(undefined);
  }, [opened, onDisclose]);
  const visible = useMemo(() => {
    if (!opened.length || !observedRuns || viewingAgent || active.length)
      return active;
    const settled: WorkflowRun[] = [];
    for (const { id, epoch } of opened) {
      const run = observedRuns.get(id);
      if (!run || run.epoch !== epoch) return active;
      settled.push(run);
    }
    return settled;
  }, [active, opened, observedRuns, viewingAgent]);
  const primary = visible[0];
  const expanded =
    !!primary &&
    opened[0]?.id === primary.id &&
    opened[0].epoch === primary.epoch;
  // At coordinator settlement even a complete roster can be empty before
  // history catches up. Keep the disclosure, not an unverified run snapshot.
  if (
    opened.length &&
    !expanded &&
    (primary ||
      !observedRuns ||
      props.observationUnavailable ||
      opened.some(
        ({ id, epoch }) =>
          props.unreadableRuns?.has(id) ||
          (observedRuns.has(id) && observedRuns.get(id)?.epoch !== epoch),
      ))
  )
    setOpened([]);
  if (!primary) return null;
  return (
    <DeckBar
      key={`${primary.epoch}:${primary.id}`}
      {...props}
      runs={visible}
      expanded={expanded}
      setOpened={setOpened}
    />
  );
}

function DeckBar({
  client,
  runs,
  stop,
  context,
  record,
  viewingAgent,
  onOpenAgent,
  onBackToMain,
  expanded,
  setOpened,
}: ExecutionDeckProps & {
  expanded: boolean;
  setOpened(runs: Pick<WorkflowRun, "id" | "epoch">[]): void;
}) {
  const translator = useT();
  const { t, tx } = translator;
  const shell = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget;
    setOpened(expanded ? [] : runs.map(({ id, epoch }) => ({ id, epoch })));
  };
  const panelId = useId();
  const members = useMemo(
    () => subagentMembers(runs, translator),
    [runs, translator],
  );
  const primary = runs[0];
  const selectedLive =
    viewingAgent &&
    primary.steps.find((step) => step.id === viewingAgent.stepId)?.live;
  const single = runs.length === 1;
  let issues = 0;
  let running = 0;
  let current: DeckMember | undefined;
  for (const member of members) {
    if (member.issue) issues++;
    if (member.step.status !== "running") continue;
    running++;
    if (!viewingAgent || member.step.id === viewingAgent.stepId)
      current = member;
  }
  const lead = runs.find(workflowLive) ?? primary;
  const live = workflowLive(lead);
  const phase = tx(live ? workflowActivity(lead) : lead.status);
  const activity =
    running > 1 && !viewingAgent
      ? t("{count} running", { count: running })
      : current &&
          (current.step.live?.currentTarget ||
            current.step.live?.currentTool ||
            current.retrying)
        ? current.activity
        : undefined;
  const title = single
    ? primary.goal || phase
    : live
      ? t("{count} active runs", {
          count: runs.reduce((sum, run) => sum + Number(workflowLive(run)), 0),
        })
      : t("Workflow progress");
  const toggleLabel = expanded
    ? t("Hide workflow progress")
    : t("Show workflow progress");
  const open = (agent: WorkflowAgent) => {
    setOpened([]);
    onOpenAgent?.(agent);
  };
  const close = useCallback(() => {
    setOpened([]);
    trigger.current?.focus({ preventScroll: true });
  }, [setOpened]);
  useEffect(() => {
    if (!expanded) return;
    const dialogOpen = (target: EventTarget | null) =>
      Boolean(
        document.querySelector?.("dialog[open]") ||
          (typeof Element !== "undefined" &&
            target instanceof Element &&
            target.closest("dialog[open]")),
      );
    const outside = (event: Event) => {
      if (dialogOpen(event.target)) return;
      if (!shell.current?.contains(event.target as Node)) setOpened([]);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (dialogOpen(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [expanded, close, setOpened]);
  return (
    <section
      className={`execution-deck${viewingAgent ? " viewing-agent" : ""}`}
      aria-label={t("Execution deck")}
    >
      {viewingAgent && onBackToMain && (
        <button
          type="button"
          className="deck-main-tab"
          title={t("Return to main conversation")}
          onClick={onBackToMain}
        >
          {t("Main conversation")}
        </button>
      )}
      <div className="deck-shell" ref={shell}>
        <div className="deck-telemetry">
          <CadencePulse run={lead} />
          <div className="deck-summary">
            <button
              type="button"
              className="ghost deck-goal"
              title={live && activity ? `${title} · ${activity}` : title}
              aria-label={`${toggleLabel} · ${title}`}
              aria-expanded={expanded}
              aria-controls={expanded ? panelId : undefined}
              onClick={toggle}
            >
              <span>{title}</span>
            </button>
            <span className="deck-activity">
              {single && <span>{phase}</span>}
              {live && activity && <span>{activity}</span>}
            </span>
          </div>
          {single && <DeckClock run={primary} />}
          {members.length > 0 && (
            <div className="deck-shortcuts">
              {members.slice(0, SHORTCUTS).map((member) => {
                const {
                  key,
                  step,
                  run,
                  label,
                  activity,
                  model,
                  context,
                  percent,
                  number,
                } = member;
                const selected =
                  viewingAgent?.runId === run.id &&
                  viewingAgent.stepId === step.id;
                const info = [
                  !single && run.goal,
                  label,
                  activity,
                  model,
                  context && `${context} · ${percent}%`,
                  step.live && `${t("Tools")} ${step.live.toolCount}`,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <button
                    key={key}
                    type="button"
                    className={`deck-shortcut ${step.status}`}
                    title={info}
                    {...memberSurface(member)}
                    aria-label={`${t("Open subagent context")} ${number} · ${info}`}
                    aria-current={selected ? "true" : undefined}
                    onClick={() =>
                      open({ runId: run.id, stepId: step.id, label })
                    }
                  >
                    {selected ? (
                      <FiEye aria-hidden="true" />
                    ) : (
                      <MemberIcon member={member} />
                    )}
                    {number}
                    {percent !== undefined && (
                      <span className="deck-percent">{percent}%</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
          <button
            type="button"
            className="ghost deck-toggle"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            title={toggleLabel}
            aria-label={[
              toggleLabel,
              `${t("Subagents")} ${members.length}`,
              issues && t("{count} need attention", { count: issues }),
            ]
              .filter(Boolean)
              .join(" · ")}
            onClick={toggle}
          >
            {members.length > SHORTCUTS && (
              <span>+{members.length - SHORTCUTS}</span>
            )}
            {!!issues && (
              <span className="deck-issues">
                <FiAlertTriangle aria-hidden="true" />
                {issues}
              </span>
            )}
            <FiChevronUp aria-hidden="true" />
          </button>
          {stop}
        </div>
        <ContextStrip
          tokens={viewingAgent ? selectedLive?.contextTokens : context?.tokens}
          window={viewingAgent ? selectedLive?.contextWindow : context?.window}
        />
        {expanded && (
          <DeckDetails
            id={panelId}
            client={client}
            runs={runs}
            members={members}
            record={record}
            open={open}
            close={close}
            viewingAgent={viewingAgent}
          />
        )}
      </div>
    </section>
  );
}
