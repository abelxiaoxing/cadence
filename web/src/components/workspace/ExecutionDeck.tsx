/** Single-line workflow controls; detailed activity only mounts on request. */
import {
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
import { WorkflowStages } from "./workflow/WorkflowLine";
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

interface ExecutionDeckProps {
  client: Pick<ServiceClient, "workbenchRead">;
  runs: readonly WorkflowRun[];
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
  const byRun = useMemo(() => {
    const byRun = new Map<WorkflowRun, DeckMember[]>();
    for (const member of members) {
      const group = byRun.get(member.run);
      if (group) group.push(member);
      else byRun.set(member.run, [member]);
    }
    return byRun;
  }, [members]);
  return (
    <section
      className="deck-details"
      ref={panel}
      id={id}
      aria-label={t("Workflow progress")}
    >
      <header className="deck-heading">
        <strong>{t("Workflow progress")}</strong>
        {members.length > 0 && (
          <span>
            {t("{count} running", {
              count: members.reduce(
                (n, m) => n + Number(m.step.status === "running"),
                0,
              ),
            })}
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
            {run.notice && <p className="deck-notice">{tx(run.notice)}</p>}
            <WorkflowStages run={run} />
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
                <div className="deck-row" key={key}>
                  <button
                    type="button"
                    className="ghost deck-row-open"
                    aria-current={selected ? "true" : undefined}
                    onClick={() =>
                      open({ runId: run.id, stepId: step.id, label })
                    }
                  >
                    <span
                      className={`agent-dot ${step.status}`}
                      aria-hidden="true"
                    />
                    <span className="deck-row-name">
                      <strong>{label}</strong>
                      {model && <span>{model}</span>}
                    </span>
                    <span className="deck-row-info">
                      <span>{activity}</span>
                      {member.issue && step.text && (
                        <span className="deck-reason">
                          {step.text.slice(0, 180)}
                        </span>
                      )}
                      {context && <span>{context}</span>}
                    </span>
                    <span className="deck-row-stats">
                      {start != null && end != null && (
                        <time>{formatElapsed(end - start)}</time>
                      )}
                      {step.live && (
                        <span>
                          {t("Tools")} {step.live.toolCount}
                        </span>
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
  const primary = active[0];
  if (!primary) return null;
  return (
    <DeckBar key={`${primary.epoch}:${primary.id}`} {...props} runs={active} />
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
}: ExecutionDeckProps) {
  const translator = useT();
  const { t, tx } = translator;
  const [expanded, setExpanded] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget;
    setExpanded((shown) => !shown);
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
  const live = runs.some(workflowLive);
  const issues = members.reduce((n, member) => n + Number(member.issue), 0);
  const title = single
    ? primary.goal || tx(live ? workflowActivity(primary) : primary.status)
    : t("{count} active runs", { count: runs.length });
  const toggleLabel = expanded
    ? t("Hide workflow progress")
    : t("Show workflow progress");
  const open = (agent: WorkflowAgent) => {
    setExpanded(false);
    onOpenAgent?.(agent);
  };
  const close = useCallback(() => {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const outside = (event: Event) => {
      if (!shell.current?.contains(event.target as Node)) setExpanded(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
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
  }, [expanded, close]);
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
          <span className="deck-pulse" aria-hidden="true">
            {live ? (
              <HalfRingSpinner />
            ) : (
              <span className={`agent-dot ${primary.status}`} />
            )}
          </span>
          {single && <DeckClock run={primary} />}
          <button
            type="button"
            className="ghost deck-goal"
            title={title}
            aria-label={`${toggleLabel} · ${title}`}
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            onClick={toggle}
          >
            <span>{title}</span>
          </button>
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
                  issue,
                } = member;
                const selected =
                  viewingAgent?.runId === run.id &&
                  viewingAgent.stepId === step.id;
                const info = [
                  !single && run.goal,
                  label,
                  activity,
                  model,
                  context,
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
                    data-issue={issue || undefined}
                    aria-label={`${t("Open subagent context")} ${number} · ${info}`}
                    aria-current={selected ? "true" : undefined}
                    onClick={() =>
                      open({ runId: run.id, stepId: step.id, label })
                    }
                  >
                    {selected ? (
                      <FiEye aria-hidden="true" />
                    ) : issue ? (
                      <FiAlertTriangle aria-hidden="true" />
                    ) : step.status === "completed" ? (
                      <FiCheck aria-hidden="true" />
                    ) : (
                      <span
                        className={`agent-dot ${step.status}`}
                        aria-hidden="true"
                      />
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
