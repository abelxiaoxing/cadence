/** Native CLI display helpers for rolling-wave Epics, wave DAGs,
 * acceptance/verifier verdicts, and circuit breaker interaction. */
import type {
  CircuitBreakerDecision,
  EpicMilestoneProjection,
  WaveRecord,
  WaveTaskLedger,
} from "./service/contracts/epic.ts";
import type { WorkflowRun } from "./service/contracts/workflow.ts";

const MILESTONE_GLYPH: Readonly<
  Record<EpicMilestoneProjection["status"], string>
> = {
  done: "x",
  active: ">",
  blocked: "!",
  pending: " ",
};

const TASK_GLYPH: Readonly<Record<WaveTaskLedger["state"], string>> = {
  completed: "x",
  running: ">",
  failed: "!",
  blocked: "!",
  canceled: "-",
  pending: " ",
};

const STAGE_LABEL: Readonly<Record<0 | 1 | 2, string>> = {
  0: "Phase 0 · Contract / Skeleton",
  1: "Phase 1 · Parallel Worktrees",
  2: "Phase 2 · Serial Integration",
};

const DECISION_HINT: Readonly<Record<CircuitBreakerDecision, string>> = {
  resume: "resume (continue from paused wave)",
  "retry-wave": "retry-wave (re-run current wave from base)",
  "rollback-wave": "rollback-wave (restore last wave checkpoint)",
  abort: "abort (stop epic run)",
};

/** Concise one-line CLI summary for an Epic run, or empty string
 * when the run has no Epic projection. */
export function formatEpicCliSummary(run: WorkflowRun): string {
  const epic = run.epic;
  if (!epic) return "";
  const doneMilestones = epic.milestones.filter(
    (m) => m.status === "done",
  ).length;
  const totalWaves = Math.max(1, epic.totalWaves);
  const currentWave = Math.min(epic.currentWave + 1, totalWaves);
  const currentRecord =
    epic.waves.find((w) => w.index === epic.currentWave) ?? epic.waves.at(-1);
  const parts = [
    `Epic ${epic.epicId} [${epic.status}]`,
    `wave ${currentWave}/${totalWaves}`,
    `milestones ${doneMilestones}/${epic.milestones.length}`,
  ];
  if (currentRecord?.verifierVerdict) {
    parts.push(`verifier: ${currentRecord.verifierVerdict.verdict}`);
  }
  if (epic.activeBreaker) {
    parts.push(`breaker: ${epic.activeBreaker.reason}`);
  }
  return parts.join(" · ");
}

/** Formatted milestone progress lines for native CLI output, or [] when absent. */
export function formatMilestoneLines(run: WorkflowRun): string[] {
  const epic = run.epic;
  if (!epic?.milestones.length) return [];
  const done = epic.milestones.filter((m) => m.status === "done").length;
  const lines = [`Milestones (${done}/${epic.milestones.length}):`];
  for (const m of epic.milestones) {
    lines.push(
      `  [${MILESTONE_GLYPH[m.status]}] ${m.id} (${m.status}): ${m.title} — ${m.acceptance}`,
    );
  }
  return lines;
}

function formatTaskLines(task: WaveTaskLedger): string[] {
  const deps = task.after.length ? ` after ${task.after.join(",")}` : "";
  const counters = [
    task.retries > 0 ? `retries=${task.retries}` : "",
    task.scopeViolations > 0 ? `scopeViolations=${task.scopeViolations}` : "",
  ].filter(Boolean);
  const meta = counters.length ? ` [${counters.join(", ")}]` : "";
  const lines = [
    `    [${TASK_GLYPH[task.state]}] ${task.id} (${task.state}${deps})${meta}: ${task.title}`,
  ];
  const deny = task.writeScope.denyHotspots?.length
    ? ` | deny: ${task.writeScope.denyHotspots.join(", ")}`
    : "";
  lines.push(`      scope: ${task.writeScope.allow.join(", ")}${deny}`);
  if (task.acceptance) {
    const parts: string[] = [];
    if (task.acceptance.redBaseline) {
      const obs = task.acceptance.redBaseline.observed ?? "declared";
      parts.push(`red=${obs} (${task.acceptance.redBaseline.description})`);
    }
    parts.push(`green=${task.acceptance.greenCriteria.description}`);
    if (task.acceptance.protectedTestPaths?.length) {
      parts.push(`protectedTests=${task.acceptance.protectedTestPaths.length}`);
    }
    lines.push(`      acceptance: ${parts.join(" | ")}`);
  }
  if (task.specDispute) {
    const dispute = task.specDispute;
    const resolution = dispute.resolution
      ? ` -> ${dispute.resolution.verdict} (${dispute.resolution.note})`
      : " (unresolved)";
    lines.push(
      `      spec-dispute [${dispute.kind}${dispute.protectedPath ? ` @ ${dispute.protectedPath}` : ""}]: expected="${dispute.expected}" observed="${dispute.observed}"${resolution}`,
    );
  }
  return lines;
}

function formatWaveBlock(wave: WaveRecord): string[] {
  const milestoneLabel = wave.milestoneIds.length
    ? ` [${wave.milestoneIds.join(", ")}]`
    : "";
  const details = [
    `${wave.tasks.length} task${wave.tasks.length === 1 ? "" : "s"}`,
    wave.retries > 0 ? `retries: ${wave.retries}` : "",
    wave.checkpointRef
      ? `checkpoint: ${wave.checkpointRef}${wave.checkpointCommit ? ` @ ${wave.checkpointCommit.slice(0, 7)}` : ""}`
      : "",
  ].filter(Boolean);
  const lines = [
    `Wave ${wave.index + 1}${milestoneLabel}: ${wave.status} (${details.join(" · ")})`,
  ];
  for (const stage of [0, 1, 2] as const) {
    const stageTasks = wave.tasks.filter((task) => task.stage === stage);
    if (!stageTasks.length) continue;
    lines.push(`  ${STAGE_LABEL[stage]}`);
    for (const task of stageTasks) {
      lines.push(...formatTaskLines(task));
    }
  }
  if (wave.verifierVerdict) {
    const v = wave.verifierVerdict;
    lines.push(
      `  Verifier: ${v.verdict} (attempt #${v.attempt}) — ${v.summary}`,
    );
    if (v.contractDrift) {
      lines.push(`    contract drift: ${v.contractDrift}`);
    }
    for (const finding of v.findings) {
      const loc = finding.path ? `${finding.path}: ` : "";
      const ref = finding.acceptanceRef ? ` [${finding.acceptanceRef}]` : "";
      lines.push(`    - [${finding.severity}] ${loc}${finding.detail}${ref}`);
    }
  }
  return lines;
}

/** Formatted wave/task lines grouped by Phase 0 / Phase 1 / Phase 2 with
 * acceptance & verifier details, or [] when no waves exist. */
export function formatWaveDagLines(run: WorkflowRun): string[] {
  const epic = run.epic;
  if (!epic?.waves.length) return [];
  const lines: string[] = [];
  for (const wave of epic.waves) {
    lines.push(...formatWaveBlock(wave));
  }
  return lines;
}

/** Formatted operator prompt when a run is paused at a circuit breaker, or null otherwise. */
export function formatBreakerCliPrompt(run: WorkflowRun): string | null {
  const breaker = run.epic?.activeBreaker;
  if (!breaker) return null;
  const completed = breaker.completedWaves.length
    ? breaker.completedWaves.map((idx) => `Wave ${idx + 1}`).join(", ")
    : "none";
  const lines = [
    `Circuit breaker paused wave ${breaker.waveIndex + 1} (${breaker.reason})${breaker.taskId ? ` · task ${breaker.taskId}` : ""}: ${breaker.summary}`,
    `Completed waves preserved: ${completed}`,
  ];
  if (breaker.evidence.length) {
    lines.push(`Evidence: ${breaker.evidence.slice(0, 8).join("; ")}`);
  }
  lines.push(
    `Options: ${breaker.options.map((opt) => DECISION_HINT[opt] ?? opt).join(" | ")}`,
  );
  return lines.join("\n");
}

/** Complete multi-line CLI report for an Epic run, or empty string when non-epic. */
export function formatEpicCliReport(run: WorkflowRun): string {
  if (!run.epic) return "";
  const sections = [
    formatEpicCliSummary(run),
    ...formatMilestoneLines(run),
    ...formatWaveDagLines(run),
  ];
  const breaker = formatBreakerCliPrompt(run);
  if (breaker) sections.push(breaker);
  return sections.filter(Boolean).join("\n");
}
