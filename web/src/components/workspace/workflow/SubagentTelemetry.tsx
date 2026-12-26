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

/** Numbered subagent shortcut pills whose translucent gradient fill reflects
 * live context usage while their tone tracks step state. */
export function SubagentShortcuts({
  members,
  onOpenStep,
  viewingStepId,
}: {
  members: readonly SubagentMember[];
  onOpenStep?(step: WorkflowStep): void;
  viewingStepId?: string;
}) {
  const { t } = useT();
  if (!members.length) return null;
  let issues = 0;
  for (const member of members) if (member.issue) issues++;
  return (
    <div className="deck-shortcuts">
      {members.slice(0, SHORTCUTS).map((member) => {
        const { key, step, label, activity, model, context, percent, number } =
          member;
        const selected = viewingStepId === step.id;
        const info = [
          label,
          activity,
          model,
          context && `${context} · ${percent}%`,
          step.live && `${t("Tools")} ${step.live.toolCount}`,
        ]
          .filter(Boolean)
          .join(" · ");
        const clickable = Boolean(step.childRunId && onOpenStep);
        const content = (
          <>
            {selected ? (
              <FiEye aria-hidden="true" />
            ) : (
              <MemberIcon member={member} />
            )}
            {number}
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
            aria-label={`${t("Open subagent context")} ${number} · ${info}`}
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
      {members.length > SHORTCUTS && (
        <span className="deck-shortcuts-more">
          +{members.length - SHORTCUTS}
        </span>
      )}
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
