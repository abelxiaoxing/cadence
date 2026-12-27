/** Circuit Breaker decision queue rendered when an Epic run is paused at a
 * hard policy/retry/scope/dispute red line. Dispatches confirmed
 * `workflow-resume` decisions without auto-retrying or losing completed waves. */
import { useState } from "react";
import {
  FiAlertTriangle,
  FiPlay,
  FiRefreshCw,
  FiRotateCcw,
  FiX,
} from "react-icons/fi";
import type { CircuitBreakerDecision } from "../../../../../src/service/contracts/epic.ts";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { describeError, type MessageKey, useT } from "../../../i18n/locale";
import { type CanRecoverWorkflow, resumeWorkflow } from "./workflow-helpers";

export interface CircuitBreakerPanelProps {
  run: WorkflowRun;
  client?: Pick<ServiceClient, "workbenchCommand">;
  canAct?: CanRecoverWorkflow;
  onChanged?(): void;
}

const DECISION_LABEL: Readonly<Record<CircuitBreakerDecision, MessageKey>> = {
  resume: "Resume",
  "retry-wave": "Retry wave",
  "rollback-wave": "Rollback wave",
  abort: "Abort run",
};

function DecisionIcon({ decision }: { decision: CircuitBreakerDecision }) {
  if (decision === "resume") return <FiPlay aria-hidden="true" />;
  if (decision === "retry-wave") return <FiRefreshCw aria-hidden="true" />;
  if (decision === "rollback-wave") return <FiRotateCcw aria-hidden="true" />;
  return <FiX aria-hidden="true" />;
}

export function CircuitBreakerPanel({
  run,
  client,
  canAct,
  onChanged,
}: CircuitBreakerPanelProps) {
  const { t, tx } = useT();
  const breaker = run.epic?.activeBreaker ?? null;
  const paused = run.status === "paused";
  const [pending, setPending] = useState<CircuitBreakerDecision | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!breaker && !paused) return null;

  if (!breaker) {
    return (
      <section className="epic-breaker" aria-label={t("Circuit breaker")}>
        <header className="epic-breaker-head">
          <FiAlertTriangle aria-hidden="true" />
          <strong>{t("Paused workflow")}</strong>
        </header>
        {run.notice && <p className="epic-breaker-summary">{run.notice}</p>}
      </section>
    );
  }

  const disabled = busy || (canAct ? !canAct(run) : false);
  const completedWaves = breaker.completedWaves.length
    ? breaker.completedWaves
        .map((idx) => t("Wave {index}", { index: idx + 1 }))
        .join(", ")
    : t("None");

  const confirmDecision = async () => {
    if (!client || !pending || busy) return;
    setBusy(true);
    setError("");
    const code = await resumeWorkflow(
      client,
      run,
      { breakerId: breaker.id, decision: pending, note },
      canAct,
    );
    setBusy(false);
    if (code) {
      setError(code);
      return;
    }
    setPending(null);
    setNote("");
    onChanged?.();
  };

  return (
    <section className="epic-breaker" aria-label={t("Circuit breaker")}>
      <header className="epic-breaker-head">
        <FiAlertTriangle aria-hidden="true" />
        <strong>
          {t("Circuit breaker paused Wave {index}", {
            index: breaker.waveIndex + 1,
          })}
        </strong>
        <span className="epic-breaker-reason">{tx(breaker.reason)}</span>
        {breaker.taskId && (
          <code className="epic-meta">
            {t("Task {id}", { id: breaker.taskId })}
          </code>
        )}
      </header>
      <p className="epic-breaker-summary">{breaker.summary}</p>
      <dl className="epic-breaker-facts">
        <dt>{t("Completed waves preserved")}</dt>
        <dd>{completedWaves}</dd>
        {breaker.evidence.length > 0 && (
          <>
            <dt>{t("Evidence")}</dt>
            <dd>
              <ul className="epic-breaker-evidence">
                {breaker.evidence.map((item) => (
                  <li key={item}>
                    <code>{item}</code>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {client && !pending && (
        <div className="epic-breaker-actions">
          {breaker.options.map((decision) => (
            <button
              key={decision}
              type="button"
              className={decision === "abort" ? "danger" : "ghost"}
              disabled={disabled}
              data-breaker-decision={decision}
              onClick={() => {
                setError("");
                setPending(decision);
              }}
            >
              <DecisionIcon decision={decision} />
              {t(DECISION_LABEL[decision])}
            </button>
          ))}
        </div>
      )}
      {client && pending && (
        <div className="epic-confirm">
          <p>
            {t("Confirm {action} for Wave {index}?", {
              action: t(DECISION_LABEL[pending]),
              index: breaker.waveIndex + 1,
            })}
          </p>
          <input
            type="text"
            className="epic-breaker-note"
            aria-label={t("Resolution note")}
            placeholder={t("Optional note for this decision…")}
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
          <div className="epic-confirm-actions">
            <button
              type="button"
              className={pending === "abort" ? "danger" : undefined}
              disabled={disabled}
              onClick={confirmDecision}
            >
              {busy ? t("Applying decision…") : t("Confirm decision")}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => {
                setPending(null);
                setError("");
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
    </section>
  );
}
