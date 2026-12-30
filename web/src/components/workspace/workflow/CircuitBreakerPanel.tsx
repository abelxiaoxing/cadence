/** Circuit Breaker decision queue rendered when an Epic run is paused at a
 * hard policy/retry/scope/dispute red line. Dispatches confirmed
 * `workflow-resume` decisions without auto-retrying or losing completed waves. */
import { useState } from "react";
import {
  FiAlertTriangle,
  FiPauseCircle,
  FiPlay,
  FiRefreshCw,
  FiRotateCcw,
  FiX,
} from "react-icons/fi";
import type { CircuitBreakerDecision } from "../../../../../src/service/contracts/epic.ts";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { describeError, type MessageKey, useT } from "../../../i18n/locale";
import { WorkerFailure } from "./WorkerFailure";
import { type CanRecoverWorkflow, resumeWorkflow } from "./workflow-helpers";
import { pausedWorkerStep } from "./workflow-telemetry";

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
  const pause = run.epic?.activePause ?? null;
  const active = pause ?? run.epic?.activeBreaker;
  const hasPendingDraft = Boolean(run.epic?.pendingDraft);
  const paused = run.status === "paused";
  const [confirmation, setConfirmation] = useState<{
    id: string;
    revision?: number;
    decision: CircuitBreakerDecision;
    note: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!active && !paused) return null;

  if (!active) {
    return (
      <section className="epic-breaker" aria-label={t("Circuit breaker")}>
        <header className="epic-breaker-head">
          <FiAlertTriangle aria-hidden="true" />
          <strong>{t("Paused workflow")}</strong>
        </header>
        {run.notice && <p className="epic-breaker-summary">{tx(run.notice)}</p>}
        <p className="epic-breaker-summary">
          {t("Not running. No recovery decision is recorded for this pause.")}
        </p>
      </section>
    );
  }

  const pauseKind = pause?.kind ?? "breaker";
  const isIntentionalPause =
    pauseKind === "user-pause" || pauseKind === "breakpoint";
  const disabled = busy || !paused || (canAct ? !canAct(run) : false);
  const revision = run.epic?.controlRevision;
  const pending =
    confirmation?.id === active.id &&
    confirmation.revision === revision &&
    active.options.includes(confirmation.decision) &&
    (!hasPendingDraft || confirmation.decision === "abort")
      ? confirmation
      : null;
  const step = pausedWorkerStep(run);
  const wave = run.epic?.waves[active.waveIndex];
  const completedWaves = active.completedWaves.length
    ? active.completedWaves
        .map((idx) => t("Wave {index}", { index: idx + 1 }))
        .join(", ")
    : t("None");

  const confirmDecision = async () => {
    if (!client || !pending || disabled) return;
    setBusy(true);
    setError("");
    const code = await resumeWorkflow(
      client,
      run,
      { breakerId: pending.id, decision: pending.decision, note: pending.note },
      canAct,
    );
    setBusy(false);
    if (code) {
      setError(code);
      return;
    }
    setConfirmation(null);
    onChanged?.();
  };

  return (
    <section
      className={`epic-breaker${isIntentionalPause ? " epic-pause-neutral" : ""}`}
      data-pause-kind={pauseKind}
      aria-label={
        isIntentionalPause ? t("Paused workflow") : t("Circuit breaker")
      }
    >
      <header className="epic-breaker-head">
        {isIntentionalPause ? (
          <FiPauseCircle aria-hidden="true" />
        ) : (
          <FiAlertTriangle aria-hidden="true" />
        )}
        <strong>
          {t(
            pauseKind === "breaker"
              ? "Circuit breaker paused Wave {index}"
              : isIntentionalPause && active.reason !== "pause-now"
                ? "Paused before Wave {index}"
                : "Paused at Wave {index}",
            { index: active.waveIndex + 1 },
          )}
        </strong>
        <span className="epic-breaker-reason">{tx(active.reason)}</span>
        {active.taskId && (
          <code className="epic-meta">
            {t("Task {id}", { id: active.taskId })}
          </code>
        )}
      </header>
      {paused && (
        <strong role="status">
          {t("Not running. Waiting for your decision.")}
        </strong>
      )}
      {step && (
        <div style={{ overflowWrap: "anywhere" }}>
          <strong>
            {t("Failed worker: {kind}", {
              kind: step.kind === "planning" ? t("Plan") : tx(step.kind),
            })}
          </strong>
          {" · "}
          <code>{step.id}</code>
          {step.attemptNo !== undefined && (
            <span>
              {" · "}
              {t("Wave attempt: {count}", { count: step.attemptNo })}
            </span>
          )}
          {step.workerFailure ? (
            <WorkerFailure step={step} />
          ) : (
            <p className="epic-breaker-summary">
              {t(
                "No worker diagnostics recorded. Review the step result before retrying.",
              )}
            </p>
          )}
        </div>
      )}
      {active.reason === "retry-limit" && (
        <p className="epic-breaker-summary">
          {wave &&
            `${t("Wave retry counter: {count}", { count: wave.retries })} · `}
          {t(
            "The retry-limit breaker also covers other execution failures. It does not prove that model request retries or assignment repairs were exhausted.",
          )}
        </p>
      )}
      <p className="epic-breaker-summary">{active.summary}</p>
      <dl className="epic-breaker-facts">
        <dt>{t("Completed waves preserved")}</dt>
        <dd>{completedWaves}</dd>
        {active.evidence.length > 0 && (
          <>
            <dt>{t("Evidence")}</dt>
            <dd>
              <ul className="epic-breaker-evidence">
                {active.evidence.map((item) => (
                  <li key={item}>
                    <code>{item}</code>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {client && !busy && disabled && paused && (
        <p className="epic-meta">
          {t("Reconnect to the project owner to enable recovery controls.")}
        </p>
      )}
      {active.options.includes("resume") &&
        active.options.includes("retry-wave") && (
          <p className="epic-meta">
            {t(
              "Resume can reuse a saved candidate. Retry wave starts this wave over. Neither action resends the chat message.",
            )}
          </p>
        )}
      {hasPendingDraft && (
        <p className="epic-meta">
          {t(
            "Confirm or dismiss the pending plan amendment above before resuming.",
          )}
        </p>
      )}
      {client && !pending && (
        <div className="epic-breaker-actions">
          {active.options.map((decision) => (
            <button
              key={decision}
              type="button"
              className={decision === "abort" ? "danger" : "ghost"}
              disabled={disabled || (hasPendingDraft && decision !== "abort")}
              data-breaker-decision={decision}
              onClick={() => {
                setError("");
                setConfirmation({
                  id: active.id,
                  revision,
                  decision,
                  note: "",
                });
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
              action: t(DECISION_LABEL[pending.decision]),
              index: active.waveIndex + 1,
            })}
          </p>
          <input
            type="text"
            className="epic-breaker-note"
            aria-label={t("Resolution note")}
            placeholder={t("Optional note for this decision…")}
            value={pending.note}
            disabled={busy}
            onChange={(event) =>
              setConfirmation({ ...pending, note: event.currentTarget.value })
            }
          />
          <div className="epic-confirm-actions">
            <button
              type="button"
              className={pending.decision === "abort" ? "danger" : undefined}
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
                setConfirmation(null);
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
