/** Reusable subagent telemetry controls: status icon, context-filled shortcuts,
 * inline transcript peek, and subagent context meter. */
import { useEffect } from "react";
import {
  FiAlertTriangle,
  FiCheck,
  FiCpu,
  FiEye,
  FiFileText,
  FiRotateCw,
  FiSearch,
  FiTerminal,
  FiX,
} from "react-icons/fi";
import type { ChatTurn } from "../../../../../src/service/contracts/workbench.ts";
import type { WorkflowStep } from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { contextPercent, formatTokens } from "../../../client/context-usage";
import type { WorkbenchStreamClient } from "../../../client/observer";
import { useWorkbench } from "../../../client/use-workbench";
import { useT } from "../../../i18n/locale";
import { HalfRingSpinner } from "../ChatSteps";
import {
  memberSurface,
  peekTarget,
  type SubagentMember,
} from "./workflow-telemetry";

export function MemberIcon({ member }: { member: SubagentMember }) {
  if (member.retrying) return <FiRotateCw aria-hidden="true" />;
  if (member.step.status === "canceled") return <FiX aria-hidden="true" />;
  if (member.issue) return <FiAlertTriangle aria-hidden="true" />;
  if (member.step.status === "completed") return <FiCheck aria-hidden="true" />;
  return (
    <span className={`agent-dot ${member.step.status}`} aria-hidden="true" />
  );
}

/** Compact circular SVG context-usage gauge that replaces full-row background
 * fills without cutting across row text or confusing context with completion. */
export function ContextRing({
  percent,
  context,
}: {
  percent: number;
  context?: string;
}) {
  const clamped = Math.max(0, Math.min(percent, 100));
  const r = 5;
  const circ = 2 * Math.PI * r;
  const filled = (clamped / 100) * circ;
  const high = percent >= 90;
  return (
    <span
      className="wf-ctx-ring"
      data-high-usage={high || undefined}
      title={context ? `${context} · ${percent}%` : `${percent}%`}
    >
      <svg
        className="wf-ctx-ring-svg"
        width="14"
        height="14"
        viewBox="0 0 14 14"
        aria-hidden="true"
      >
        <circle className="wf-ctx-ring-track" cx="7" cy="7" r={r} />
        <circle
          className="wf-ctx-ring-fill"
          cx="7"
          cy="7"
          r={r}
          strokeDasharray={`${filled.toFixed(2)} ${(circ - filled).toFixed(2)}`}
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span className="deck-usage">{percent}%</span>
    </span>
  );
}

/** Compact 1-line live activity strip embedded inside an active Subagent row. */
export function InlineLiveStrip({
  step,
  activity,
}: {
  step: WorkflowStep;
  activity: string;
}) {
  const { t } = useT();
  const tool = step.live?.currentTool;
  const target = step.live?.currentTarget;
  const count = step.live?.toolCount;
  const label =
    tool || (step.kind === "research" ? t("Research") : t("Thinking"));
  const detail = target || (!tool && activity !== label ? activity : "");
  return (
    <div className="wf-live-strip">
      <span className="wf-live-dot" aria-hidden="true" />
      <span className="wf-live-tool">{label}</span>
      {detail && (
        <span className="wf-live-target" title={detail}>
          {detail}
        </span>
      )}
      {count !== undefined && (
        <span className="wf-live-count">{`${t("Tools")} ${count}`}</span>
      )}
    </div>
  );
}

/** Lazy inline preview of a subagent's 5 most recent tool or thinking items. */
export function PeekTranscript({
  client,
  workbenchStream,
  runId,
  stepId,
  live,
}: {
  client: Pick<ServiceClient, "workbenchRead">;
  workbenchStream?: WorkbenchStreamClient;
  runId: string;
  stepId: string;
  live: boolean;
}) {
  const { t, tx } = useT();
  const streamConnected = !!workbenchStream?.connected;
  const read = useWorkbench(
    client,
    { kind: "workflow-transcript", id: runId, stepId },
    live ? (streamConnected ? 30000 : 1000) : 0,
  );
  const nudge = read.nudge;
  useEffect(() => {
    if (!workbenchStream || !live) return;
    return workbenchStream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      const matchesRun = !event.runId || event.runId === runId;
      const matchesStep = !event.stepId || event.stepId === stepId;
      if (!matchesRun || !matchesStep) return;
      if (
        event.topics.includes("workflow-transcript") ||
        event.topics.includes("workflow-active")
      )
        nudge();
    });
  }, [workbenchStream, live, runId, stepId, nudge]);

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

const SHORTCUTS = 4;

function selectHeaderShortcuts(
  members: readonly SubagentMember[],
  limit = SHORTCUTS,
): SubagentMember[] {
  if (members.length <= limit) return [...members];
  const picked = new Set<SubagentMember>();
  for (const member of members) {
    if (
      picked.size < limit &&
      (member.step.status === "running" || member.currentIssue)
    ) {
      picked.add(member);
    }
  }
  for (const member of members) {
    if (picked.size >= limit) break;
    picked.add(member);
  }
  return members.filter((member) => picked.has(member));
}

/** Numbered subagent shortcut pills whose translucent gradient fill reflects
 * live context usage while their tone tracks step state. */
export function SubagentShortcuts({
  members,
  onOpenStep,
  viewingStepId,
  wavePrefix,
  hiddenCount,
  currentIssues,
}: {
  members: readonly SubagentMember[];
  onOpenStep?(step: WorkflowStep): void;
  viewingStepId?: string;
  /** Optional wave label (e.g. `W2`) for multi-wave Epic header focus pills. */
  wavePrefix?: string;
  hiddenCount?: number;
  currentIssues?: number;
}) {
  const { t } = useT();
  const visible = selectHeaderShortcuts(members, SHORTCUTS);
  const more =
    hiddenCount !== undefined
      ? hiddenCount
      : Math.max(0, members.length - visible.length);
  const issues =
    currentIssues !== undefined
      ? currentIssues
      : members.reduce(
          (count, member) => count + (member.currentIssue ? 1 : 0),
          0,
        );
  if (!visible.length && issues === 0) return null;
  return (
    <div className="deck-shortcuts">
      {visible.map((member) => {
        const { key, step, label, activity, model, context, percent, number } =
          member;
        const selected = viewingStepId === step.id;
        const info = [
          wavePrefix,
          label,
          activity,
          model,
          context && `${context} · ${percent}%`,
          step.live && `${t("Tools")} ${step.live.toolCount}`,
        ]
          .filter(Boolean)
          .join(" · ");
        const clickable = Boolean(step.childRunId && onOpenStep);
        const badge = wavePrefix
          ? visible.length === 1
            ? wavePrefix
            : `${wavePrefix}#${number}`
          : String(number);
        const content = (
          <>
            {selected ? (
              <FiEye aria-hidden="true" />
            ) : (
              <MemberIcon member={member} />
            )}
            <span>{badge}</span>
            {percent !== undefined && (
              <span className="deck-percent">{percent}%</span>
            )}
          </>
        );
        return clickable ? (
          <button
            key={key}
            type="button"
            className={`deck-shortcut ${step.status}`}
            title={info}
            {...memberSurface(member)}
            aria-label={`${t("Open subagent context")} ${badge} · ${info}`}
            aria-current={selected ? "true" : undefined}
            onClick={() => onOpenStep?.(step)}
          >
            {content}
          </button>
        ) : (
          <span
            key={key}
            className={`deck-shortcut ${step.status}`}
            title={info}
            {...memberSurface(member)}
          >
            {content}
          </span>
        );
      })}
      {more > 0 && <span className="deck-shortcuts-more">+{more}</span>}
      {issues > 0 && (
        <span
          className="deck-issues"
          title={t("{count} need attention", { count: issues })}
        >
          <FiAlertTriangle aria-hidden="true" />
          {issues}
        </span>
      )}
    </div>
  );
}

/** Subagent context hairline shown inside the read-only subagent view. */
export function SubagentContextStrip({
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
