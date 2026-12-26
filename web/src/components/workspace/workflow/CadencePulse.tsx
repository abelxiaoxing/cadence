import { FiAlertTriangle, FiCheck, FiPauseCircle, FiX } from "react-icons/fi";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";

/** Decorative only: the adjacent phase or outcome supplies the actual state. */
export function CadencePulse({ run }: { run: WorkflowRun }) {
  if (run.status === "completed") {
    return run.delivery?.integration.status === "branch" ||
      run.deviations?.length ? (
      <FiAlertTriangle className="pulse-warning" aria-hidden="true" />
    ) : (
      <FiCheck className="pulse-complete" aria-hidden="true" />
    );
  }
  if (run.status === "paused")
    return <FiPauseCircle className="pulse-warning" aria-hidden="true" />;
  if (run.status === "unknown")
    return <FiAlertTriangle className="pulse-warning" aria-hidden="true" />;
  if (run.status !== "running" && run.status !== "queued")
    return <FiX className={`pulse-end ${run.status}`} aria-hidden="true" />;
  const rhythm =
    run.status === "queued"
      ? "queued"
      : run.phase === "planning" || run.phase === "reviewing"
        ? "thinking"
        : "working";
  return (
    <span className={`cadence-pulse ${rhythm}`} aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
      <span />
    </span>
  );
}
