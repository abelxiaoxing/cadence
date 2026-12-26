/** Pure projections for the compact workflow bar and its on-demand list. */
import {
  stepDisplayState,
  type WorkflowRun,
  type WorkflowStep,
} from "../../../../src/service/contracts/workflow.ts";
import { contextPercent, formatTokens } from "../../client/context-usage";
import type { MessageKey, Translator } from "../../i18n/locale";
import { workflowAgentLabel } from "../../navigation/workflow-assignments";
import {
  research,
  workflowLive,
  workflowStartedAt,
} from "./workflow/workflow-helpers";

export interface DeckMember {
  key: string;
  run: WorkflowRun;
  step: WorkflowStep;
  number: number;
  label: string;
  activity: string;
  model?: string;
  context?: string;
  issue: boolean;
}

export interface DeckPlanItem {
  key: string;
  label: string;
  localizedKey?: MessageKey;
  state: "done" | "current" | "pending" | "failed";
}

export function conversationDeckRuns(
  runs: Iterable<WorkflowRun>,
): WorkflowRun[] {
  const active: WorkflowRun[] = [];
  for (const run of runs) {
    if (
      workflowLive(run) ||
      run.steps.some((step) => step.status === "running")
    )
      active.push(run);
  }
  return active;
}

/** A shared deck must not attribute another run's agents to this goal. */
export function dockedResearch(runs: readonly WorkflowRun[]) {
  const run = runs[0];
  if (runs.length !== 1 || run.status !== "running") return;
  if (research(run) && run.goal.trim()) return run;
}

/** Number in recorded order, not by current activity: a sibling finishing
 * must not change the target under a pointer or keyboard focus. */
export function subagentMembers(
  runs: readonly WorkflowRun[],
  { t, tx }: Translator,
): DeckMember[] {
  const members: DeckMember[] = [];
  for (const run of runs) {
    for (const step of run.steps) {
      if (
        !step.childRunId &&
        (step.status !== "running" ||
          ["check", "checkpoint", "git"].includes(step.kind))
      )
        continue;
      const assignment = workflowAgentLabel(step.id);
      const question = /^research-(\d+)$/.exec(assignment);
      const label =
        run.tasks?.find((task) => task.id === assignment)?.title ||
        (question
          ? t("Research {number}", { number: question[1].padStart(2, "0") })
          : assignment);
      const { live, model } = step;
      const state = stepDisplayState(step);
      const used = live?.contextTokens;
      const window = live?.contextWindow;
      members.push({
        key: `${run.id}:${step.id}`,
        run,
        step,
        number: members.length + 1,
        label,
        issue: [
          "failed",
          "timeout",
          "canceled",
          "unknown",
          "blocked",
          "partial",
          "rejected",
        ].includes(state),
        activity:
          step.status !== "running"
            ? tx(state)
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
        context:
          used !== undefined && window
            ? t("Context {used} / {window} · {percent}%", {
                used: formatTokens(used),
                window: formatTokens(window),
                percent: contextPercent(used, window),
              })
            : undefined,
      });
    }
  }
  return members;
}

export function runPlan(run: WorkflowRun): DeckPlanItem[] {
  const tasks = run.tasks ?? [];
  if (tasks.length) {
    return tasks.map((task) => ({
      key: task.id,
      label: task.title,
      state:
        task.state === "completed"
          ? "done"
          : task.state === "running"
            ? "current"
            : task.state === "failed"
              ? "failed"
              : "pending",
    }));
  }
  const stages: readonly MessageKey[] =
    run.phase === "research"
      ? ["Research"]
      : ["Prepare", "Implement", "Finish", "Deliver"];
  const phaseStage =
    run.phase === "planning"
      ? 0
      : run.phase === "implementing"
        ? 1
        : run.phase === "verifying" || run.phase === "reviewing"
          ? 2
          : run.phase === "integrating"
            ? 3
            : run.status === "completed" || run.phase === "finished"
              ? stages.length
              : 0;
  return stages.map((stage, index) => ({
    key: stage,
    label: stage,
    localizedKey: stage,
    state:
      run.status === "completed" || index < phaseStage
        ? "done"
        : index === phaseStage && workflowLive(run)
          ? "current"
          : run.status !== "running" &&
              run.status !== "queued" &&
              index === phaseStage
            ? "failed"
            : "pending",
  }));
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

export function deckStartedAt(run: WorkflowRun) {
  return (
    workflowStartedAt(run) ??
    run.steps.find((s) => s.timing?.startedAt)?.timing?.startedAt
  );
}

export function deckElapsedMs(
  run: WorkflowRun,
  now: number,
): number | undefined {
  const start = deckStartedAt(run);
  if (start == null) return;
  if (workflowLive(run)) return Math.max(0, now - start);
  let end = run.diagnostics?.settledAt ?? start;
  for (const step of run.steps)
    end = Math.max(end, step.timing?.settledAt ?? start);
  return Math.max(0, end - start);
}
