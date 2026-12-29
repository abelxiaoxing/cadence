/** Native CLI display helpers for rolling-wave Epics, wave DAGs,
 * acceptance/verifier verdicts, and circuit breaker interaction. */
import {
  amendmentCheckSettings,
  type CircuitBreakerDecision,
  currentAmendment,
  type EpicMilestoneProjection,
  type WaveRecord,
  type WaveTaskLedger,
  type WorkflowAmendmentView,
} from "./service/contracts/epic.ts";
import type { WorkflowRun } from "./service/contracts/workflow.ts";

const MILESTONE_GLYPH: Readonly<
  Record<EpicMilestoneProjection["status"], string>
> = {
  done: "x",
  active: ">",
  blocked: "!",
  paused: "=",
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
  } else if (epic.activePause) {
    parts.push(`paused: ${epic.activePause.reason}`);
  }
  if (epic.contractRevision !== undefined && epic.contractRevision > 1) {
    parts.push(`rev ${epic.contractRevision}`);
  }
  return parts.join(" · ");
}

/** Formatted milestone progress lines for native CLI output, or [] when absent.
 * Windows large (>8 wave) Epics around the active wave so 64-wave CLI output stays concise. */
export function formatMilestoneLines(run: WorkflowRun): string[] {
  const epic = run.epic;
  if (!epic?.milestones.length) return [];
  const done = epic.milestones.filter((m) => m.status === "done").length;
  const lines = [`Milestones (${done}/${epic.milestones.length}):`];
  if (epic.milestones.length <= 8) {
    for (const m of epic.milestones) {
      lines.push(
        `  [${MILESTONE_GLYPH[m.status]}] ${m.id} (${m.status}): ${m.title} — ${m.acceptance}`,
      );
    }
    return lines;
  }
  const focus = Math.min(epic.currentWave, epic.milestones.length - 1);
  const start = Math.max(0, focus - 2);
  const end = Math.min(epic.milestones.length, focus + 3);
  if (start > 0) {
    lines.push(`  ... (${start} earlier milestone${start === 1 ? "" : "s"})`);
  }
  for (let i = start; i < end; i++) {
    const m = epic.milestones[i];
    lines.push(
      `  [${MILESTONE_GLYPH[m.status]}] ${m.id} (${m.status}): ${m.title} — ${m.acceptance}`,
    );
  }
  const after = epic.milestones.length - end;
  if (after > 0) {
    lines.push(`  ... (${after} later milestone${after === 1 ? "" : "s"})`);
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
 * acceptance & verifier details, or [] when no waves exist.
 * Windows large (>8 wave) Epics around the active wave to avoid dumping 64 waves. */
export function formatWaveDagLines(run: WorkflowRun): string[] {
  const epic = run.epic;
  if (!epic?.waves.length) return [];
  const lines: string[] = [];
  if (epic.waves.length <= 8) {
    for (const wave of epic.waves) {
      lines.push(...formatWaveBlock(wave));
    }
    return lines;
  }
  const focus = Math.min(epic.currentWave, epic.waves.length - 1);
  const start = Math.max(0, focus - 1);
  const end = Math.min(epic.waves.length, focus + 2);
  if (start > 0) {
    lines.push(`... (${start} earlier wave${start === 1 ? "" : "s"})`);
  }
  for (let i = start; i < end; i++) {
    lines.push(...formatWaveBlock(epic.waves[i]));
  }
  const after = epic.waves.length - end;
  if (after > 0) {
    lines.push(`... (${after} later wave${after === 1 ? "" : "s"})`);
  }
  return lines;
}

/** Formatted operator prompt when a run is paused at a circuit breaker or user pause, or null otherwise. */
export function formatBreakerCliPrompt(run: WorkflowRun): string | null {
  const pause = run.epic?.activePause;
  const breaker = run.epic?.activeBreaker;
  const active = breaker ?? pause;
  if (!active) return null;
  const completed = active.completedWaves.length
    ? active.completedWaves.map((idx) => `Wave ${idx + 1}`).join(", ")
    : "none";
  const prefix = breaker
    ? `Circuit breaker paused wave ${active.waveIndex + 1} (${active.reason})`
    : `Paused at wave ${active.waveIndex + 1} (${pause!.kind}/${active.reason})`;
  const lines = [
    `${prefix}${active.taskId ? ` · task ${active.taskId}` : ""}: ${active.summary}`,
    `Completed waves preserved: ${completed}`,
  ];
  if (active.evidence.length) {
    lines.push(`Evidence: ${active.evidence.slice(0, 8).join("; ")}`);
  }
  lines.push(
    `Options: ${active.options.map((opt) => DECISION_HINT[opt] ?? opt).join(" | ")}`,
  );
  return lines.join("\n");
}

/** Formatted Owner-computed amendment diff & permission impact for native CLI confirmation. */
export function formatAmendmentCliSummary(
  run: WorkflowRun,
  view: WorkflowAmendmentView,
): string {
  const review = currentAmendment(run.epic, view);
  if (!review) return view.diagnostic ?? "Draft changed or details incomplete.";
  const { pending: pointer, diff, details } = review;
  const lines = [
    `Pending plan amendment for ${run.id}: R${pointer.baseRevision} -> R${pointer.baseRevision + 1} [${diff.riskLevel}]`,
    `Draft: ${pointer.draftDigest}`,
    `Summary: ${pointer.summary}`,
  ];
  if (details.goal !== undefined) lines.push(`Updated goal: ${details.goal}`);
  if (details.globalSpec !== undefined)
    lines.push(
      `Updated global specification:\n${details.globalSpec || "None"}`,
    );
  if (details.nonGoals !== undefined) {
    lines.push("Updated non-goals:");
    if (!details.nonGoals.length) lines.push("  None");
    for (const item of details.nonGoals) lines.push(`  - ${item}`);
  }
  if (diff.milestoneChanges.length) {
    lines.push("Milestone changes:");
    const milestones = new Map(details.milestones.map((m) => [m.id, m]));
    for (const c of diff.milestoneChanges) {
      const tag = { insert: "+", remove: "-", move: "<->", update: "~" }[c.op];
      const from = c.beforeIndex === undefined ? "" : `W${c.beforeIndex + 1}`;
      const to = c.afterIndex === undefined ? "" : `W${c.afterIndex + 1}`;
      const position = c.op === "move" ? `${from} -> ${to}` : to || from;
      lines.push(`  ${tag} ${c.id}: ${c.title} (${position})`);
      if (c.op === "insert" || c.op === "update") {
        const milestone = milestones.get(c.id)!;
        lines.push(
          `    Acceptance: ${milestone.acceptance}`,
          `    Dependencies: ${milestone.dependsOn?.join(", ") || "None"}`,
        );
      }
    }
  }
  if (details.checks.length || diff.checksRemoved.length) {
    lines.push("Command & check changes:");
    for (const [i, check] of details.checks.entries()) {
      const tag = i < diff.checksAdded.length ? "+" : "~";
      lines.push(
        `  ${tag} ${check.name}: ${check.command}`,
        `    Check settings (null = unset): ${amendmentCheckSettings(check)}`,
      );
    }
    for (const name of diff.checksRemoved) lines.push(`  - ${name}`);
  }
  if (diff.installsChanged) {
    lines.push(
      `Package installs: ${String(diff.installsChanged.from)} -> ${String(diff.installsChanged.to)}`,
    );
  }
  if (Object.keys(diff.limitsDelta).length) {
    lines.push("Limit changes:");
    for (const [k, d] of Object.entries(diff.limitsDelta)) {
      lines.push(`  ${k}: ${d.from ?? "unset"} -> ${d.to ?? "unset"}`);
    }
  }
  if (diff.invalidatesCurrentSeal) {
    lines.push(`Seal invalidation: ${diff.sealInvalidationReasons.join(" ")}`);
  }
  if (diff.riskReasons.length) {
    lines.push("Permission & risk impact:");
    for (const reason of diff.riskReasons) lines.push(`  ! ${reason}`);
  }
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
