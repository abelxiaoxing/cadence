/** Pure projections for inline workflow telemetry, subagent context fills,
 * and stage progress bars. */
import type { CSSProperties } from "react";
import {
  deliveryStages,
  stepDisplayState,
  type WorkflowRun,
  type WorkflowStep,
} from "../../../../../src/service/contracts/workflow.ts";
import { contextPercent, formatTokens } from "../../../client/context-usage";
import type { Translator } from "../../../i18n/locale";
import {
  checkSetAside,
  researchLabel,
  workflowAgentLabel,
} from "../../../navigation/workflow-assignments";
import {
  workflowLive,
  workflowPaused,
  workflowStartedAt,
} from "./workflow-helpers";

export type SurfaceTone = "idle" | "active" | "success" | "error" | "warning";

const ISSUE_STATES: Partial<Record<WorkflowStep["status"], true>> = {
  failed: true,
  timeout: true,
  canceled: true,
  unknown: true,
  blocked: true,
  partial: true,
  rejected: true,
};
export type TimelineIssue = "current" | "recovered" | "history" | "cleanup";

/** A retry-limit breaker may be a general execution failure. Only show a
 * worker on its own wave and attempt, not the last failure in run history. */
export function pausedWorkerStep(run: WorkflowRun): WorkflowStep | undefined {
  const epic = run.epic;
  const active = epic?.activePause ?? epic?.activeBreaker;
  if (
    !epic ||
    !active ||
    run.status !== "paused" ||
    (epic.activePause && epic.activePause.kind !== "breaker")
  )
    return;
  const wave = epic.waves[active.waveIndex];
  if (!wave) return;
  const attempt = epic.waveSummaries?.[active.waveIndex];
  const task = active.taskId
    ? wave.tasks.find((item) => item.id === active.taskId)
    : undefined;
  const worker = run.steps.findLast((step) => {
    if (!step.childRunId && !step.workerFailure) return false;
    if (attempt && step.attemptNo !== attempt.attemptNo) return false;
    const cited = active.evidence.includes(step.id);
    const assigned = task?.stepId === step.id;
    if (step.milestoneId !== undefined) {
      if (!wave.milestoneIds.includes(step.milestoneId)) return false;
    } else if (step.waveIndex !== undefined) {
      if (step.waveIndex !== wave.index) return false;
    } else if (epic.totalWaves !== 1 && !cited && !assigned) return false;
    return (
      cited ||
      (active.reason === "retry-limit" &&
        (!active.taskId ||
          assigned ||
          workflowAgentLabel(step.id) === active.taskId))
    );
  });
  return worker && (worker.status === "failed" || worker.status === "timeout")
    ? worker
    : undefined;
}

/** Project only loaded evidence. A completed plan supersedes failed planners,
 * never another assignment, an earlier wave or a cleanup operation. */
export function timelineIssues(
  run: WorkflowRun,
  steps: readonly WorkflowStep[],
) {
  const byId = new Map<string, TimelineIssue>();
  const counts = { current: 0, recovered: 0, history: 0, cleanup: 0 };
  let merged = false;
  let planAccepted = false;
  let verifierApproved = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.kind === "checkpoint" && step.status === "completed") {
      const marker = /^epic-wave-(\d+)-done$/.exec(workflowAgentLabel(step.id));
      if (marker) {
        const wave = run.epic?.waves[Number(marker[1])];
        merged =
          !!wave?.checkpointCommit &&
          (wave.status === "done" || wave.status === "merged");
        planAccepted = false;
        verifierApproved = false;
      }
      continue;
    }
    const planner =
      step.kind === "planning" && workflowAgentLabel(step.id) === "route-plan";
    if (planner && step.status === "completed") planAccepted = true;
    const reviewer = step.kind === "review";
    if (reviewer && step.status === "completed") verifierApproved = true;
    if (step.expectedRed || !ISSUE_STATES[step.status]) continue;
    const { attemptNo, milestoneId } = step;
    let category: TimelineIssue = "current";
    if (
      step.kind === "git" &&
      /^(?:worktree-remove-|cleanup-|remove-merged-worktree$)/.test(
        workflowAgentLabel(step.id),
      )
    )
      category = "cleanup";
    else if (
      attemptNo !== undefined &&
      milestoneId !== undefined &&
      run.epic?.waveSummaries?.some(
        (wave) =>
          wave.milestoneId === milestoneId && wave.attemptNo > attemptNo,
      )
    )
      category = "history";
    else if (planner && planAccepted && step.status === "failed")
      category = "recovered";
    else if (reviewer && verifierApproved && step.status === "rejected")
      category = "recovered";
    else if (merged || run.status === "completed" || checkSetAside(run, step))
      category = "history";
    byId.set(step.id, category);
    counts[category]++;
  }
  return { byId, counts };
}

export interface SubagentMember {
  key: string;
  run: WorkflowRun;
  step: WorkflowStep;
  number: number;
  label: string;
  activity: string;
  model?: string;
  percent?: number;
  context?: string;
  issue: boolean;
  /** True only for unrecovered active issues (never past waves or superseded retries). */
  currentIssue: boolean;
  issueCategory?: TimelineIssue;
  retrying: boolean;
}

export interface WorkflowProgressBar {
  percent: number;
  tone: SurfaceTone;
  indeterminate?: boolean;
  completed: number;
  total: number;
}

export function liveWorkflowRuns(runs: Iterable<WorkflowRun>): WorkflowRun[] {
  const active: WorkflowRun[] = [];
  for (const run of runs) {
    if (
      !workflowPaused(run) &&
      (workflowLive(run) || run.steps.some((step) => step.status === "running"))
    )
      active.push(run);
  }
  return active;
}

/** Number in recorded order, not by current activity: a sibling finishing
 * must not change the target under a pointer or keyboard focus. */
export function subagentMembers(
  runs: readonly WorkflowRun[],
  { t, tx }: Translator,
): SubagentMember[] {
  const members: SubagentMember[] = [];
  for (const run of runs) {
    const { byId } = timelineIssues(run, run.steps);
    let failedQuestions: Set<string> | undefined;
    for (const step of run.steps) {
      if (
        !step.childRunId &&
        (step.status !== "running" ||
          ["check", "checkpoint", "git"].includes(step.kind))
      )
        continue;
      const assignment = workflowAgentLabel(step.id);
      const question = researchLabel(assignment, t);
      const label =
        run.tasks?.find((task) => task.id === assignment)?.title ||
        question ||
        assignment;
      const { live, model } = step;
      const state = stepDisplayState(step);
      // A fresh worker can re-ask a failed numbered research question in this run.
      if (question && step.kind === "research" && state === "failed") {
        failedQuestions ??= new Set();
        failedQuestions.add(assignment);
      }
      const retrying =
        state === "running" &&
        step.kind === "research" &&
        !!failedQuestions?.has(assignment);
      const used = live?.contextTokens;
      const window = live?.contextWindow;
      const percent =
        state === "running" && used !== undefined && window
          ? contextPercent(used, window)
          : undefined;
      const issue = !step.expectedRed && !!ISSUE_STATES[step.status];
      const issueCategory = byId.get(step.id);
      members.push({
        key: `${run.id}:${step.id}`,
        run,
        step,
        number: members.length + 1,
        label,
        retrying,
        issue,
        currentIssue: issue && (!issueCategory || issueCategory === "current"),
        issueCategory,
        activity:
          step.status !== "running"
            ? tx(state)
            : retrying
              ? t("Retrying")
              : live?.currentTarget ||
                (live?.currentTool
                  ? t("Running {tool}", { tool: live.currentTool })
                  : step.kind === "research"
                    ? t("Researching")
                    : t("Thinking")),
        model:
          model &&
          (model.thinking && model.thinking !== "off"
            ? `${model.model} · ${model.thinking}`
            : model.model),
        percent,
        context:
          percent !== undefined && used !== undefined && window
            ? t("Context {used} / {window}", {
                used: formatTokens(used),
                window: formatTokens(window),
              })
            : undefined,
      });
    }
  }
  return members;
}

export function memberTone({
  step,
  issue,
  retrying,
}: Pick<SubagentMember, "step" | "issue" | "retrying">): SurfaceTone {
  return step.status === "canceled"
    ? "idle"
    : retrying || step.status === "partial" || step.status === "blocked"
      ? "warning"
      : issue
        ? "error"
        : step.status === "completed"
          ? "success"
          : step.status === "running"
            ? "active"
            : "idle";
}

export function memberSurface(member: SubagentMember) {
  const tone = memberTone(member);
  const { percent } = member;
  return {
    "data-tone": tone,
    "data-high-usage": (percent !== undefined && percent >= 90) || undefined,
    style:
      percent === undefined
        ? undefined
        : ({ "--deck-fill": `${Math.min(percent, 100)}%` } as CSSProperties),
  };
}

export function peekTarget(args: string | undefined, fallback: string): string {
  if (!args) return fallback;
  try {
    const parsed = JSON.parse(args);
    const value =
      parsed?.path ?? parsed?.pattern ?? parsed?.command ?? parsed?.query ?? "";
    return typeof value === "string" && value ? value : fallback;
  } catch {
    return fallback;
  }
}

export function runStartedAt(run: WorkflowRun) {
  return (
    workflowStartedAt(run) ??
    run.steps.find((s) => s.timing?.startedAt)?.timing?.startedAt
  );
}

export function runElapsedMs(
  run: WorkflowRun,
  now: number,
): number | undefined {
  const start = runStartedAt(run);
  if (start == null) return;
  if (workflowLive(run) && !workflowPaused(run))
    return Math.max(0, now - start);
  let end = run.diagnostics?.settledAt ?? start;
  for (const step of run.steps)
    end = Math.max(end, step.timing?.settledAt ?? start);
  return Math.max(0, end - start);
}

/** Truthful progress fill for a workflow card's hairline bar, derived from
 * owner-recorded epic milestones, delivery stages, DAG tasks, or recorded steps. */
export function workflowProgress(run: WorkflowRun): WorkflowProgressBar | null {
  const unmerged = run.delivery?.integration.status === "branch";
  const hasDeviations = !!run.deviations?.length;
  if (run.epic && run.epic.milestones.length > 0) {
    const total = run.epic.milestones.length;
    const completed = run.epic.milestones.filter(
      (milestone) => milestone.status === "done",
    ).length;
    if (run.status === "completed") {
      return {
        percent: 100,
        tone: unmerged || hasDeviations ? "warning" : "success",
        completed: total,
        total,
      };
    }
    if (run.status === "paused") {
      return {
        percent: Math.max(12, Math.round((completed / total) * 100)),
        tone: "warning",
        completed,
        total,
      };
    }
    if (workflowLive(run)) {
      const hasActive = run.epic.milestones.some((m) => m.status === "active");
      const raw = Math.round(
        ((completed + (hasActive ? 0.35 : 0)) / total) * 100,
      );
      return {
        percent: Math.max(12, Math.min(96, raw)),
        tone: run.status === "queued" ? "idle" : "active",
        indeterminate: completed === 0 && !hasActive,
        completed,
        total,
      };
    }
    return {
      percent: Math.max(10, Math.round((completed / total) * 100)),
      tone:
        run.status === "unknown" || run.status === "canceled"
          ? "warning"
          : "error",
      completed,
      total,
    };
  }
  if (run.stage && (run.delivery || run.execution)) {
    const stageIndex = deliveryStages.slice(-4).indexOf(run.stage);
    if (run.status === "completed") {
      return {
        percent: 100,
        tone: unmerged || hasDeviations ? "warning" : "success",
        completed: 4,
        total: 4,
      };
    }
    if (run.status === "queued") {
      return {
        percent: 6,
        tone: "idle",
        indeterminate: true,
        completed: 0,
        total: 4,
      };
    }
    const done = Math.max(0, stageIndex);
    if (run.status === "paused") {
      const stops = [14, 38, 64, 88];
      return {
        percent: stops[Math.min(done, stops.length - 1)],
        tone: "warning",
        completed: done,
        total: 4,
      };
    }
    if (!workflowLive(run)) {
      const stops = [14, 38, 64, 88];
      return {
        percent: stops[Math.min(done, stops.length - 1)],
        tone:
          run.status === "unknown" || run.status === "canceled"
            ? "warning"
            : "error",
        completed: done,
        total: 4,
      };
    }
    if (stageIndex === 1 && run.tasks?.length) {
      const activeTasks = run.tasks.filter(
        (task) => task.state !== "superseded",
      );
      const doneTasks = activeTasks.filter(
        (task) => task.state === "completed",
      ).length;
      const taskShare = activeTasks.length
        ? Math.round((doneTasks / activeTasks.length) * 44)
        : 0;
      return {
        percent: Math.max(30, 26 + taskShare),
        tone: "active",
        completed: done,
        total: 4,
      };
    }
    const liveStops = [14, 42, 74, 92];
    return {
      percent: stageIndex < 0 ? 8 : liveStops[Math.min(stageIndex, 3)],
      tone: "active",
      completed: done,
      total: 4,
    };
  }
  const total = run.steps.length;
  if (total > 0) {
    const completed = run.steps.filter((s) => s.status === "completed").length;
    if (run.status === "completed") {
      return {
        percent: 100,
        tone: hasDeviations ? "warning" : "success",
        completed: total,
        total,
      };
    }
    if (workflowLive(run)) {
      return {
        percent:
          completed > 0
            ? Math.max(12, Math.round((completed / total) * 100))
            : 14,
        tone:
          run.status === "paused"
            ? "warning"
            : run.status === "queued"
              ? "idle"
              : "active",
        indeterminate: completed === 0 && run.status !== "paused",
        completed,
        total,
      };
    }
    return {
      percent: Math.max(12, Math.round((completed / total) * 100)),
      tone:
        run.status === "unknown" || run.status === "canceled"
          ? "warning"
          : "error",
      completed,
      total,
    };
  }
  if (workflowLive(run)) {
    return {
      percent: 10,
      tone:
        run.status === "paused"
          ? "warning"
          : run.status === "queued"
            ? "idle"
            : "active",
      indeterminate: run.status !== "paused",
      completed: 0,
      total: 1,
    };
  }
  return null;
}
