/** Bottom execution deck: live telemetry, stage/task plan popover, context
 * hairline, parallel subagent cards with mini timeline, and peek transcript. */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  FiCheck,
  FiChevronRight,
  FiChevronUp,
  FiCpu,
  FiEye,
  FiFileText,
  FiSearch,
  FiTerminal,
  FiX,
} from "react-icons/fi";
import { modelLabel } from "../../../../src/service/contracts/models.ts";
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
import { HalfRingSpinner } from "./ChatSteps";
import {
  compactModelLabel,
  type DeckMember,
  deckActivityLabel,
  deckElapsedMs,
  deckMemberKey,
  deckTimelineWindow,
  formatDeckClock,
  peekTarget,
  runPlan,
  stepContext,
  subagentMembers,
} from "./execution-deck-helpers";
import { ReadOnlyAgentComposer } from "./ReadOnlyAgentComposer";
import { workflowLive } from "./workflow/workflow-helpers";

export type { DeckMember };
export { ReadOnlyAgentComposer };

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

export interface ExecutionDeckProps {
  client: Pick<ServiceClient, "workbenchRead">;
  runs: readonly WorkflowRun[];
  context?: ContextUsage;
  running?: boolean;
  activity?: string;
  startedAt?: number | null;
  viewingAgent?: { runId: string; stepId: string | null } | null;
  onOpenAgent?(agent: {
    runId: string;
    stepId: string | null;
    label: string;
  }): void;
  onBackToMain?(): void;
}

export function ExecutionDeck({
  client,
  runs,
  context,
  running = false,
  activity,
  startedAt,
  viewingAgent = null,
  onOpenAgent,
  onBackToMain,
}: ExecutionDeckProps) {
  const { t, tx } = useT();
  const [peekKey, setPeekKey] = useState<string | null>(null);
  const [planOpen, setPlanOpen] = useState(false);
  const planWrapRef = useRef<HTMLSpanElement>(null);
  const cardsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!planOpen || typeof document === "undefined") return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        planWrapRef.current &&
        event.target instanceof Node &&
        !planWrapRef.current.contains(event.target)
      )
        setPlanOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setPlanOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [planOpen]);

  const activeRuns = useMemo(
    () =>
      viewingAgent
        ? runs.filter((run) => run.id === viewingAgent.runId)
        : runs.filter(
            (run) =>
              workflowLive(run) ||
              run.steps.some((step) => step.status === "running"),
          ),
    [runs, viewingAgent],
  );
  const primary = activeRuns[0];
  const members = useMemo(() => subagentMembers(activeRuns), [activeRuns]);
  const viewedKey = viewingAgent?.stepId
    ? deckMemberKey(viewingAgent.runId, viewingAgent.stepId)
    : undefined;
  const viewedMember = viewedKey
    ? members.find((m) => m.key === viewedKey)
    : undefined;
  const selectedContext = viewedMember
    ? stepContext(viewedMember.step)
    : undefined;
  const live = activeRuns.some(workflowLive) || running;
  const now = useNow(live);
  if (!viewingAgent && activeRuns.length === 0 && !running) return null;

  const elapsedMs = deckElapsedMs(primary, startedAt, live, now);
  const plan = primary ? runPlan(primary) : [];
  const done = plan.filter((item) => item.state === "done").length;
  const progressLabel = plan.length ? `${done}/${plan.length}` : "";
  const percent =
    selectedContext?.percent ??
    (context?.tokens && context.window
      ? contextPercent(context.tokens, context.window)
      : undefined);
  const windowLabel = selectedContext?.window
    ? formatTokens(selectedContext.window)
    : context?.window
      ? formatTokens(context.window)
      : undefined;
  const headerActivity =
    activity ??
    (primary ? deckActivityLabel(primary, members, t, tx) : t("Working…"));
  const peekMember = peekKey
    ? members.find((m) => m.key === peekKey)
    : undefined;
  const timelineDot = members.some((m) => m.step.status === "running")
    ? "running"
    : members.some((m) => m.step.status === "failed")
      ? "failed"
      : "completed";
  const timelineWindow = deckTimelineWindow(activeRuns, members, live, now);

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
      <div className="deck-shell">
        <div className="deck-telemetry">
          <span className="deck-pulse" aria-hidden="true">
            {live ? (
              <HalfRingSpinner />
            ) : (
              <span className="agent-dot completed" />
            )}
          </span>
          <span className="deck-elapsed">
            {elapsedMs > 0 ? formatDeckClock(elapsedMs, t) : ""}
          </span>
          {elapsedMs > 0 && <span className="deck-sep" aria-hidden="true" />}
          <span className="deck-activity">{headerActivity}</span>
          {plan.length > 0 && (
            <span className="deck-plan-wrap" ref={planWrapRef}>
              <button
                type="button"
                className="deck-plan-trigger"
                aria-expanded={planOpen}
                onClick={() => setPlanOpen((open) => !open)}
              >
                <span className="deck-plan-ring" aria-hidden="true" />
                <span className="deck-plan-count">{progressLabel}</span>
                <FiChevronUp aria-hidden="true" />
              </button>
              {planOpen && (
                <section
                  className="deck-plan-popover"
                  aria-label={t("Task list")}
                >
                  <h4>{t("Task list")}</h4>
                  <ol>
                    {plan.map((item) => (
                      <li
                        key={item.key}
                        className={`deck-plan-item ${item.state}`}
                      >
                        <span className="deck-plan-dot" aria-hidden="true">
                          {item.state === "done" ? <FiCheck /> : null}
                        </span>
                        <span>
                          {item.localizedKey
                            ? t(item.localizedKey)
                            : tx(item.label)}
                        </span>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
            </span>
          )}
        </div>
        {percent !== undefined && (
          // biome-ignore lint/a11y/useSemanticElements: custom 2px hairline progress meter with flank labels
          <div
            className="deck-hairline"
            role="meter"
            aria-label={t("Context window in use")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(percent, 100)}
          >
            <span className="deck-hairline-label">{`${Math.min(percent, 999)}%`}</span>
            <span className="deck-hairline-track" aria-hidden="true">
              <span
                className="deck-hairline-fill"
                style={{ width: `${Math.min(percent, 100)}%` }}
              />
            </span>
            <span className="deck-hairline-max">{windowLabel ?? ""}</span>
          </div>
        )}
        {members.length > 0 && (
          <div className="deck-agents">
            {peekMember && (
              <div className="deck-peek">
                <div className="deck-peek-head">
                  <span>{peekMember.label}</span>
                  <span className="deck-peek-actions">
                    {onOpenAgent && (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => {
                          onOpenAgent({
                            runId: peekMember.run.id,
                            stepId: peekMember.step.id,
                            label: peekMember.label,
                          });
                          setPeekKey(null);
                        }}
                      >
                        {`${t("Open")} ↵`}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost icon"
                      aria-label={t("Close preview")}
                      title={t("Close preview")}
                      onClick={() => setPeekKey(null)}
                    >
                      <FiX aria-hidden="true" />
                    </button>
                  </span>
                </div>
                <PeekTranscript
                  client={client}
                  runId={peekMember.run.id}
                  stepId={peekMember.step.id}
                  live={peekMember.step.status === "running"}
                />
              </div>
            )}
            <div className="deck-card-row">
              <div className="deck-cards" ref={cardsRef}>
                {members.map((member) => {
                  const { key, step, run } = member;
                  const selected =
                    viewingAgent?.stepId === step.id &&
                    viewingAgent.runId === run.id;
                  const ctx = stepContext(step);
                  const stepStart =
                    step.timing?.startedAt ?? step.timing?.createdAt ?? null;
                  const stepEnd =
                    step.timing?.settledAt ??
                    (step.status === "running" ? now : null);
                  const stepElapsed =
                    stepStart !== null && stepEnd !== null
                      ? Math.max(0, stepEnd - stepStart)
                      : 0;
                  const toolCount = step.live?.toolCount;
                  const target =
                    step.live?.currentTarget ||
                    (step.live?.currentTool
                      ? t("Running {tool}", { tool: step.live.currentTool })
                      : step.status === "running"
                        ? step.kind === "research"
                          ? t("Researching")
                          : t("Thinking")
                        : tx(step.status));
                  return (
                    <div
                      key={key}
                      className={`deck-card${selected ? " selected" : ""}${step.status === "running" ? " running" : ""}`}
                    >
                      <button
                        type="button"
                        className="deck-card-main"
                        title={`${member.label} · ${target}`}
                        onClick={() =>
                          onOpenAgent?.({
                            runId: run.id,
                            stepId: step.id,
                            label: member.label,
                          })
                        }
                      >
                        <span className="deck-card-top">
                          <span
                            className={`agent-dot ${step.status}`}
                            aria-hidden="true"
                          />
                          {selected && (
                            <FiEye className="deck-eye" aria-hidden="true" />
                          )}
                          <strong className="deck-card-name">
                            {member.label}
                          </strong>
                          <span className="deck-card-time">
                            {stepElapsed > 0
                              ? formatDeckClock(stepElapsed, t)
                              : tx(step.status)}
                            {toolCount !== undefined && ` / ${toolCount}⚙`}
                          </span>
                        </span>
                        <span className="deck-card-target">{target}</span>
                        <span className="deck-card-foot">
                          <span
                            className="deck-card-model"
                            title={
                              step.model ? modelLabel(step.model) : undefined
                            }
                          >
                            {step.model ? compactModelLabel(step.model) : ""}
                          </span>
                          {ctx && (
                            <span className="deck-card-ctx">{`${ctx.percent}%`}</span>
                          )}
                        </span>
                        {ctx && (
                          <span className="deck-card-bar" aria-hidden="true">
                            <span
                              style={{
                                width: `${Math.min(ctx.percent, 100)}%`,
                              }}
                            />
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="deck-card-peek"
                        aria-label={t("Peek subagent activity")}
                        title={t("Peek subagent activity")}
                        aria-expanded={peekKey === key}
                        onClick={() =>
                          setPeekKey((current) =>
                            current === key ? null : key,
                          )
                        }
                      >
                        <FiChevronUp aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
              {members.length > 3 && (
                <button
                  type="button"
                  className="deck-cards-next"
                  aria-label={t("Scroll subagents")}
                  title={t("Scroll subagents")}
                  onClick={() =>
                    cardsRef.current?.scrollBy({
                      left: 220,
                      behavior: "smooth",
                    })
                  }
                >
                  <FiChevronRight aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="deck-timeline">
              <span className="deck-timeline-track" aria-hidden="true">
                {timelineWindow &&
                  members.map((member) => {
                    const start = member.step.timing?.startedAt ?? null;
                    if (!start) return null;
                    const end =
                      member.step.timing?.settledAt ??
                      (member.step.status === "running" ? now : start);
                    const left = Math.max(
                      0,
                      Math.min(
                        100,
                        ((start - timelineWindow.start) / timelineWindow.span) *
                          100,
                      ),
                    );
                    const width = Math.max(
                      2,
                      Math.min(
                        100 - left,
                        (Math.max(end - start, 1000) / timelineWindow.span) *
                          100,
                      ),
                    );
                    return (
                      <span
                        key={member.key}
                        className={`deck-timeline-seg ${member.step.status}`}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      />
                    );
                  })}
              </span>
              <span className="deck-timeline-count">
                <span
                  className={`agent-dot ${timelineDot}`}
                  aria-hidden="true"
                />
                {members.length}
              </span>
              <span className="deck-timeline-label">{t("Timeline")}</span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
