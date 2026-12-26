/** Native CLI display helpers for rolling-wave Epics, wave DAGs and circuit breakers.
 * Stub seam locked in Foundation so protocol-worker can wire src/cadence-mode.ts
 * while scheduler-ui-worker expands rich CLI formatting independently. */
import type { WorkflowRun } from "./service/contracts/workflow.ts";

/** Concise one-line or compact multi-line CLI summary for an Epic run, or empty string
 * when the run has no Epic projection. */
export function formatEpicCliSummary(run: WorkflowRun): string {
  const epic = run.epic;
  if (!epic) return "";
  const doneMilestones = epic.milestones.filter(
    (m) => m.status === "done",
  ).length;
  const totalWaves = Math.max(1, epic.totalWaves);
  const currentWave = Math.min(epic.currentWave + 1, totalWaves);
  const parts = [
    `Epic ${epic.epicId} [${epic.status}]`,
    `wave ${currentWave}/${totalWaves}`,
    `milestones ${doneMilestones}/${epic.milestones.length}`,
  ];
  if (epic.activeBreaker) {
    parts.push(`breaker: ${epic.activeBreaker.reason}`);
  }
  return parts.join(" · ");
}

/** Formatted wave/task lines for native CLI status output, or [] when no waves exist. */
export function formatWaveDagLines(run: WorkflowRun): string[] {
  const epic = run.epic;
  if (!epic?.waves.length) return [];
  const lines: string[] = [];
  for (const wave of epic.waves) {
    const milestoneLabel = wave.milestoneIds.length
      ? ` [${wave.milestoneIds.join(", ")}]`
      : "";
    lines.push(
      `Wave ${wave.index + 1}${milestoneLabel}: ${wave.status} (${wave.tasks.length} task${wave.tasks.length === 1 ? "" : "s"})`,
    );
    for (const task of wave.tasks) {
      const deps = task.after.length ? ` after ${task.after.join(",")}` : "";
      lines.push(
        `  - [stage ${task.stage}] ${task.id} (${task.state}${deps}): ${task.title}`,
      );
    }
  }
  return lines;
}

/** Formatted operator prompt when a run is paused at a circuit breaker, or null otherwise. */
export function formatBreakerCliPrompt(run: WorkflowRun): string | null {
  const breaker = run.epic?.activeBreaker;
  if (!breaker) return null;
  const lines = [
    `Circuit breaker paused wave ${breaker.waveIndex + 1} (${breaker.reason}): ${breaker.summary}`,
    `Options: ${breaker.options.join(" | ")}`,
  ];
  if (breaker.evidence.length) {
    lines.push(`Evidence: ${breaker.evidence.slice(0, 3).join("; ")}`);
  }
  return lines.join("\n");
}
