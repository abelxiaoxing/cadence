/** Pure projections for rolling-wave Epic UI: milestone copy deduplication,
 * wave-to-step attribution (with durable wave.agents fallback across archived
 * step pages), retry-chain slot folding, tail/active-priority shortcut windows,
 * per-wave lifecycle stages, and header focus telemetry. */
import type {
  EpicMilestoneProjection,
  WaveAgentRecord,
  WaveRecord,
  WaveStatus,
} from "../../../../../src/service/contracts/epic.ts";
import type {
  WorkflowRun,
  WorkflowStep,
} from "../../../../../src/service/contracts/workflow.ts";
import type { MessageKey, Translator } from "../../../i18n/locale";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";
import { workflowLive } from "./workflow-helpers";
import {
  type SubagentMember,
  subagentMembers,
  type TimelineIssue,
} from "./workflow-telemetry";

export interface MilestoneCopy {
  headline: string;
  detail: string;
}

const HEADLINE_MAX = 84;

function clipHeadline(text: string, max = HEADLINE_MAX): string {
  const chars = [...text.trim()];
  if (chars.length <= max) return text.trim();
  return `${chars.slice(0, max).join("").trimEnd()}…`;
}

function splitFirstSentence(text: string): [string, string] | null {
  const trimmed = text.trim();
  const match =
    /^([^\n]{2,140})\n+([\s\S]+)$/u.exec(trimmed) ??
    /^(.{2,140}?)[。；]\s*([\s\S]+)$/u.exec(trimmed) ??
    /^(.{2,140}?)\.\s+([\s\S]+)$/u.exec(trimmed);
  if (!match) return null;
  const head = match[1].trim();
  const rest = match[2].trim();
  return head && rest ? [head, rest] : null;
}

function sharedPrefixLength(a: string, b: string): number {
  const ca = [...a];
  const cb = [...b];
  const len = Math.min(ca.length, cb.length);
  let i = 0;
  while (i < len && ca[i] === cb[i]) i++;
  return i;
}

/** Deduplicate milestone title vs acceptance (including historical runs where
 * Chinese prose without `—` was clipped mid-sentence into `title` and repeated
 * verbatim in `acceptance`). */
export function formatMilestoneCopy(
  title: string,
  acceptance: string,
): MilestoneCopy {
  const cleanTitle = title.trim();
  const cleanAcceptance = acceptance.trim();
  if (!cleanAcceptance) return { headline: cleanTitle, detail: "" };
  if (!cleanTitle) {
    const split = splitFirstSentence(cleanAcceptance);
    return split
      ? { headline: clipHeadline(split[0]), detail: split[1] }
      : { headline: clipHeadline(cleanAcceptance), detail: "" };
  }
  const duplicated =
    cleanAcceptance === cleanTitle ||
    cleanAcceptance.startsWith(cleanTitle) ||
    cleanTitle.startsWith(cleanAcceptance) ||
    (cleanTitle.length >= 24 &&
      sharedPrefixLength(cleanTitle, cleanAcceptance) >=
        Math.min(cleanTitle.length, cleanAcceptance.length) * 0.8);
  if (!duplicated) {
    return { headline: cleanTitle, detail: cleanAcceptance };
  }
  const full =
    cleanAcceptance.length >= cleanTitle.length ? cleanAcceptance : cleanTitle;
  const split = splitFirstSentence(full);
  if (split) {
    return { headline: clipHeadline(split[0]), detail: split[1] };
  }
  if ([...full].length <= HEADLINE_MAX) {
    return { headline: full, detail: "" };
  }
  return { headline: clipHeadline(full), detail: full };
}

function explicitWaveFromStep(
  step: WorkflowStep,
  waveCount: number,
  stepIdToWave: ReadonlyMap<string, number>,
  milestoneIdToWave: ReadonlyMap<string, number>,
): number | undefined {
  if (step.milestoneId !== undefined) {
    const byMilestone = milestoneIdToWave.get(step.milestoneId);
    if (byMilestone !== undefined) return byMilestone;
  }
  if (
    step.waveIndex !== undefined &&
    step.waveIndex >= 0 &&
    step.waveIndex < waveCount
  ) {
    return step.waveIndex;
  }
  const mapped = stepIdToWave.get(step.id);
  if (mapped !== undefined) return mapped;
  const label = workflowAgentLabel(step.id);
  const marker =
    /^epic-(?:wave|checkpoint-wave)-(\d+)(?:-done)?$/u.exec(label) ??
    /^independent-verifier:\s*wave\s+(\d+)\b/iu.exec(label) ??
    /^verify-wave-(\d+)-/u.exec(label);
  if (marker) {
    const idx = Number(marker[1]);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < waveCount) return idx;
  }
  return undefined;
}

/** Map every loaded step to its zero-based Epic wave index. Uses stable
 * `step.milestoneId` first (v2), then `step.waveIndex` / durable `wave.agents`
 * / `task.stepId`, falling back to `epic-wave-<n>-done` checkpoint boundaries. */
export function assignStepsToWaves(
  run: WorkflowRun,
  steps: readonly WorkflowStep[] = run.steps,
): Map<string, number> {
  const result = new Map<string, number>();
  const epic = run.epic;
  if (!epic || !epic.waves.length) return result;
  const waveCount = epic.waves.length;
  const stepIdToWave = new Map<string, number>();
  const milestoneIdToWave = new Map<string, number>();
  for (const wave of epic.waves) {
    for (const mid of wave.milestoneIds) {
      milestoneIdToWave.set(mid, wave.index);
    }
    for (const agent of wave.agents ?? [])
      stepIdToWave.set(agent.stepId, wave.index);
    for (const task of wave.tasks) {
      if (task.stepId) stepIdToWave.set(task.stepId, wave.index);
    }
  }

  let cursor = 0;
  if ((run.stepsBefore ?? 0) > 0) {
    // When earlier pages were archived, anchor the cursor to the earliest
    // explicit wave signal present on the loaded page, else currentWave.
    let inferred: number | undefined;
    for (const step of steps) {
      const explicit = explicitWaveFromStep(
        step,
        waveCount,
        stepIdToWave,
        milestoneIdToWave,
      );
      if (explicit !== undefined) {
        inferred = explicit;
        break;
      }
    }
    cursor = inferred ?? Math.min(epic.currentWave, waveCount - 1);
  }

  for (const step of steps) {
    const explicit = explicitWaveFromStep(
      step,
      waveCount,
      stepIdToWave,
      milestoneIdToWave,
    );
    const waveIdx = explicit ?? cursor;
    result.set(step.id, Math.max(0, Math.min(waveIdx, waveCount - 1)));
    const label = workflowAgentLabel(step.id);
    const doneMarker = /^epic-wave-(\d+)-done$/u.exec(label);
    if (doneMarker && step.status === "completed") {
      cursor = Math.min(Number(doneMarker[1]) + 1, waveCount - 1);
    } else if (explicit !== undefined && explicit > cursor) {
      cursor = explicit;
    }
  }
  return result;
}

export interface WaveSubagentEntry {
  stepId: string;
  childRunId?: string;
  waveIndex: number;
  label: string;
  title: string;
  kind: WorkflowStep["kind"];
  status: WorkflowStep["status"];
  taskId?: string;
  step: WorkflowStep;
  member?: SubagentMember;
  issueCategory?: TimelineIssue;
  isActive: boolean;
  isCurrentIssue: boolean;
  archived: boolean;
}

const ISSUE_STATUS = new Set<WorkflowStep["status"]>([
  "failed",
  "timeout",
  "canceled",
  "unknown",
  "blocked",
  "partial",
  "rejected",
]);

function syntheticStepFromAgent(
  agent: WaveAgentRecord,
  waveIndex: number,
): WorkflowStep {
  return {
    id: agent.stepId,
    waveIndex,
    childRunId: agent.childRunId,
    kind: agent.kind,
    status: agent.status,
    text: "",
    exitCode: null,
    truncated: false,
  };
}

/** Merge durable `wave.agents` (archive-proof) with loaded `steps` for one
 * wave so completed waves retain clickable subagent chips even after raw steps
 * page out behind `stepsBefore > 0`, while live waves get full context%/tool telemetry. */
export function waveSubagentEntries(
  wave: WaveRecord,
  steps: readonly WorkflowStep[],
  stepWaves: ReadonlyMap<string, number>,
  issuesById: ReadonlyMap<string, TimelineIssue>,
  membersByStepId: ReadonlyMap<string, SubagentMember>,
): WaveSubagentEntry[] {
  const taskById = new Map(wave.tasks.map((task) => [task.id, task]));
  const loadedByStepId = new Map<string, WorkflowStep>();
  for (const step of steps) {
    if (stepWaves.get(step.id) === wave.index) {
      loadedByStepId.set(step.id, step);
    }
  }

  const waveSettled = wave.status === "done" || wave.status === "merged";
  const entries: WaveSubagentEntry[] = [];
  const seen = new Set<string>();

  const pushEntry = (
    step: WorkflowStep,
    archived: boolean,
    explicitLabel?: string,
    explicitTaskId?: string,
  ) => {
    if (seen.has(step.id)) return;
    seen.add(step.id);
    const label = explicitLabel || workflowAgentLabel(step.id);
    const taskId = explicitTaskId ?? (taskById.has(label) ? label : undefined);
    const task = taskId ? taskById.get(taskId) : undefined;
    const member = membersByStepId.get(step.id);
    const title = task?.title || member?.label || label;
    const rawIssue = !step.expectedRed && ISSUE_STATUS.has(step.status);
    let issueCategory = issuesById.get(step.id);
    if (!issueCategory && rawIssue) {
      issueCategory = waveSettled ? "history" : "current";
    }
    entries.push({
      stepId: step.id,
      childRunId: step.childRunId,
      waveIndex: wave.index,
      label,
      title,
      kind: step.kind,
      status: step.status,
      taskId,
      step,
      member,
      issueCategory,
      isActive: step.status === "running",
      isCurrentIssue: rawIssue && issueCategory === "current",
      archived,
    });
  };

  // Preserve durable wave.agents first (keeps archived waves intact).
  for (const agent of wave.agents ?? []) {
    const loaded = loadedByStepId.get(agent.stepId);
    if (loaded) {
      pushEntry(loaded, false, agent.label, agent.taskId);
    } else {
      pushEntry(
        syntheticStepFromAgent(agent, wave.index),
        true,
        agent.label,
        agent.taskId,
      );
    }
  }

  // Also include loaded child steps for this wave (handles pre-wave.agents runs).
  for (const step of steps) {
    if (stepWaves.get(step.id) !== wave.index) continue;
    if (
      !step.childRunId &&
      (step.status !== "running" ||
        ["check", "checkpoint", "git"].includes(step.kind))
    )
      continue;
    pushEntry(step, false);
  }

  // Fallback for archived task pointers when `wave.agents` wasn't present.
  for (const task of wave.tasks) {
    if (task.stepId && task.childRunId && !seen.has(task.stepId)) {
      const status: WorkflowStep["status"] =
        task.state === "pending" ? "not-run" : task.state;
      pushEntry(
        {
          id: task.stepId,
          waveIndex: wave.index,
          childRunId: task.childRunId,
          kind: "implementation",
          status,
          text: "",
          exitCode: null,
          truncated: false,
        },
        true,
        task.id,
        task.id,
      );
    }
  }

  return entries;
}

export interface WaveSubagentSlot {
  slotKey: string;
  number: number;
  latest: WaveSubagentEntry;
  attempts: WaveSubagentEntry[];
  retryCount: number;
  priorFailures: number;
  isDagTask: boolean;
}

function logicalSlotKey(entry: WaveSubagentEntry): string {
  if (entry.taskId) return `task:${entry.taskId}`;
  if (entry.kind === "planning" && entry.label === "route-plan")
    return "role:route-plan";
  if (
    entry.kind === "review" &&
    (/^(?:independent-verifier:|verify-wave-)/iu.test(entry.label) ||
      entry.label === "review")
  )
    return "role:independent-verifier";
  if (entry.kind === "implementation" && /^repair(?:-\d+)?$/u.test(entry.label))
    return "role:repair";
  return `step:${entry.stepId}`;
}

/** Collapse retry chains within a wave into stable logical slots (so e.g.
 * 3 failed `route-plan` attempts + 1 completed `route-plan` occupy 1 slot
 * with retryCount=3 rather than burying active DAG engineers in `+N`). */
export function collapseWaveSlots(
  entries: readonly WaveSubagentEntry[],
): WaveSubagentSlot[] {
  const byKey = new Map<string, WaveSubagentEntry[]>();
  const order: string[] = [];
  for (const entry of entries) {
    const key = logicalSlotKey(entry);
    const list = byKey.get(key);
    if (list) list.push(entry);
    else {
      byKey.set(key, [entry]);
      order.push(key);
    }
  }
  return order.map((slotKey, index) => {
    const attempts = byKey.get(slotKey)!;
    const latest = attempts[attempts.length - 1];
    let priorFailures = 0;
    for (let i = 0; i < attempts.length - 1; i++) {
      if (ISSUE_STATUS.has(attempts[i].status)) priorFailures++;
    }
    return {
      slotKey,
      number: index + 1,
      latest,
      attempts,
      retryCount: attempts.length - 1,
      priorFailures,
      isDagTask: Boolean(latest.taskId),
    };
  });
}

export interface WaveShortcutSelection {
  visible: WaveSubagentSlot[];
  hiddenCount: number;
  totalSlots: number;
  totalRawAgents: number;
  activeCount: number;
  currentIssues: number;
  recoveredCount: number;
  historyCount: number;
}

/** Tail/active-priority windowing within a wave:
 * 1. Always show running and current-issue slots;
 * 2. Next prefer DAG implementation tasks (from newest backwards);
 * 3. Fill remaining slots from the tail;
 * 4. Re-sort chosen slots into stable ascending wave-local order. */
export function selectWaveShortcuts(
  slots: readonly WaveSubagentSlot[],
  limit = 4,
): WaveShortcutSelection {
  let totalRawAgents = 0;
  let activeCount = 0;
  let currentIssues = 0;
  let recoveredCount = 0;
  let historyCount = 0;

  for (const slot of slots) {
    totalRawAgents += slot.attempts.length;
    if (slot.latest.isActive) activeCount++;
    if (slot.latest.isCurrentIssue) currentIssues++;
    else if (slot.latest.issueCategory === "recovered") recoveredCount++;
    else if (slot.latest.issueCategory === "history") historyCount++;
    for (let i = 0; i < slot.attempts.length - 1; i++) {
      const attempt = slot.attempts[i];
      if (!ISSUE_STATUS.has(attempt.status)) continue;
      if (attempt.issueCategory === "history") historyCount++;
      else recoveredCount++;
    }
  }

  if (slots.length <= limit) {
    return {
      visible: [...slots],
      hiddenCount: 0,
      totalSlots: slots.length,
      totalRawAgents,
      activeCount,
      currentIssues,
      recoveredCount,
      historyCount,
    };
  }

  const picked = new Set<WaveSubagentSlot>();
  const add = (slot: WaveSubagentSlot) => {
    if (picked.size < limit) picked.add(slot);
  };
  for (const slot of slots) {
    if (slot.latest.isActive || slot.latest.isCurrentIssue) add(slot);
  }
  for (let i = slots.length - 1; i >= 0 && picked.size < limit; i--) {
    if (slots[i].isDagTask) add(slots[i]);
  }
  for (let i = slots.length - 1; i >= 0 && picked.size < limit; i--) {
    add(slots[i]);
  }

  const visible = slots.filter((slot) => picked.has(slot));
  return {
    visible,
    hiddenCount: Math.max(0, slots.length - visible.length),
    totalSlots: slots.length,
    totalRawAgents,
    activeCount,
    currentIssues,
    recoveredCount,
    historyCount,
  };
}

export interface EpicHeaderFocus {
  waveIndex: number;
  waveNumber: number;
  waveStatus?: WaveStatus;
  waveStartedAt?: number;
  members: SubagentMember[];
  hiddenCount: number;
  currentIssues: number;
}

/** Focus on active/issue members of the current wave. Between assignments,
 * keep its last member visible and count the rest of that wave as hidden. */
export function epicHeaderFocusMembers(
  run: WorkflowRun,
  steps: readonly WorkflowStep[],
  translator: Translator,
): EpicHeaderFocus | null {
  const epic = run.epic;
  if (!epic || epic.totalWaves <= 1) return null;
  const waveIndex = Math.max(
    0,
    Math.min(epic.currentWave, Math.max(0, epic.waves.length - 1)),
  );
  const wave = epic.waves[waveIndex];
  const effectiveRun =
    steps === run.steps ? run : { ...run, steps: [...steps] };
  const stepWaves = assignStepsToWaves(effectiveRun, steps);
  const visible: SubagentMember[] = [];
  let last: SubagentMember | undefined;
  let waveCount = 0;
  let activeCount = 0;
  let currentIssues = 0;
  for (const member of subagentMembers([effectiveRun], translator)) {
    if (stepWaves.get(member.step.id) !== waveIndex) continue;
    last = member;
    waveCount++;
    if (member.currentIssue) currentIssues++;
    else if (member.step.status !== "running") continue;
    activeCount++;
    if (visible.length < 4) visible.push({ ...member, number: waveCount });
  }
  if (!activeCount && last) visible.push({ ...last, number: waveCount });

  return {
    waveIndex,
    waveNumber: waveIndex + 1,
    waveStatus: wave?.status,
    waveStartedAt: wave?.startedAt,
    members: visible,
    hiddenCount: (activeCount || waveCount) - visible.length,
    currentIssues,
  };
}

export type WaveStageState = "done" | "current" | "failed" | "pending";

export interface WaveLifecycleStage {
  key: MessageKey;
  state: WaveStageState;
  detail?: string;
}

/** 4 per-wave lifecycle stages (Plan -> Implement/Integrate -> Verify -> Local merge),
 * strictly scoped to this wave so a prior wave's `mergedCommit` never marks an
 * active wave green. */
export function waveLifecycleStages(
  wave: WaveRecord,
  slots: readonly WaveSubagentSlot[],
  run: WorkflowRun,
): WaveLifecycleStage[] {
  const done = wave.status === "done" || wave.status === "merged";
  const blocked = wave.status === "blocked";
  const hasTasks = wave.tasks.length > 0;
  const anyTaskRunning = wave.tasks.some((task) => task.state === "running");
  const allTasksDone =
    hasTasks && wave.tasks.every((task) => task.state === "completed");
  const planSlot = slots.find((s) => s.slotKey === "role:route-plan");
  const verifierSlot = slots.find(
    (s) => s.slotKey === "role:independent-verifier",
  );
  const hasVerdict = Boolean(wave.verifierVerdict);
  const verifierApproved = wave.verifierVerdict?.verdict === "approved";

  const planState: WaveStageState =
    done ||
    hasTasks ||
    ["executing", "integrating", "verifying"].includes(wave.status)
      ? "done"
      : wave.status === "planning"
        ? "current"
        : blocked && !hasTasks
          ? "failed"
          : "pending";

  const implementState: WaveStageState =
    done || wave.status === "verifying" || (allTasksDone && !anyTaskRunning)
      ? "done"
      : wave.status === "executing" ||
          wave.status === "integrating" ||
          anyTaskRunning
        ? "current"
        : blocked && hasTasks && !hasVerdict
          ? "failed"
          : "pending";

  const verifyState: WaveStageState =
    done || verifierApproved
      ? "done"
      : wave.status === "verifying" || verifierSlot?.latest.isActive
        ? "current"
        : blocked && hasVerdict && !verifierApproved
          ? "failed"
          : "pending";

  const mergeState: WaveStageState =
    done || wave.checkpointCommit
      ? "done"
      : blocked && verifierApproved
        ? "failed"
        : !workflowLive(run) &&
            run.status !== "completed" &&
            verifyState === "done"
          ? "failed"
          : "pending";

  return [
    {
      key: "Plan",
      state: planState,
      ...(planSlot && planSlot.priorFailures > 0
        ? { detail: `↺${planSlot.priorFailures}` }
        : {}),
    },
    {
      key: wave.status === "integrating" ? "Integrate" : "Implement code",
      state: implementState,
    },
    {
      key: "Independent verifier",
      state: verifyState,
      ...(verifierSlot && verifierSlot.priorFailures > 0
        ? { detail: `↺${verifierSlot.priorFailures}` }
        : {}),
    },
    {
      key: "Local merge",
      state: mergeState,
    },
  ];
}

/** Truthful live activity status for a workflow run: on multi-wave Epics,
 * prefers the active wave's recorded status (`planning`/`executing`/`integrating`/`verifying`)
 * rather than a stale top-level `run.phase`. */
export function epicActivityLabel(run: WorkflowRun): string {
  if (run.status === "queued") return "queued";
  if (run.status === "paused") return "paused";
  const epic = run.epic;
  if (epic && epic.totalWaves > 1) {
    const wave = epic.waves[epic.currentWave];
    if (wave && wave.status !== "pending") return wave.status;
  }
  return run.phase === "research" ? "researching" : run.phase;
}

export function milestoneForWave(
  milestones: readonly EpicMilestoneProjection[],
  wave: WaveRecord,
): EpicMilestoneProjection | undefined {
  for (const id of wave.milestoneIds) {
    const found = milestones.find((m) => m.id === id);
    if (found) return found;
  }
  return milestones[wave.index];
}
