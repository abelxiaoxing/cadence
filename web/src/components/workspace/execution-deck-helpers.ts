/** Pure state projections for the bottom ExecutionDeck: member ordering,
 * context percentages, stage/task plan derivation, elapsed clocks, and timeline
 * spans. Kept free of React and DOM dependencies. */
import type { ModelSelector } from "../../../../src/service/contracts/domain.ts";
import type {
  WorkflowRun,
  WorkflowStep,
  WorkflowStepLive,
} from "../../../../src/service/contracts/workflow.ts";
import { contextPercent } from "../../client/context-usage";
import type { MessageKey, useT } from "../../i18n/locale";
import { workflowAgentLabel } from "../../navigation/workflow-assignments";
import {
  formatElapsed,
  workflowActivity,
  workflowLive,
  workflowStartedAt,
} from "./workflow/workflow-helpers";

export interface DeckMember {
  key: string;
  run: WorkflowRun;
  step: WorkflowStep;
  label: string;
}

export interface DeckPlanItem {
  key: string;
  label: string;
  localizedKey?: MessageKey;
  state: "done" | "current" | "pending" | "failed";
}

export function deckMemberKey(runId: string, stepId: string): string {
  return `${runId}:${stepId}`;
}

export function compactModelLabel(model: ModelSelector): string {
  return model.thinking && model.thinking !== "off"
    ? `${model.model} · ${model.thinking}`
    : model.model;
}

export function subagentMembers(runs: readonly WorkflowRun[]): DeckMember[] {
  const members: DeckMember[] = [];
  for (const run of runs) {
    for (const step of run.steps) {
      if (
        !step.childRunId &&
        !(
          step.status === "running" &&
          !["check", "checkpoint", "git"].includes(step.kind)
        )
      )
        continue;
      members.push({
        key: deckMemberKey(run.id, step.id),
        run,
        step,
        label: workflowAgentLabel(step.id),
      });
    }
  }
  return members.sort((a, b) => {
    const liveA = a.step.status === "running" ? 0 : 1;
    const liveB = b.step.status === "running" ? 0 : 1;
    if (liveA !== liveB) return liveA - liveB;
    return (
      (a.step.timing?.startedAt ?? a.step.timing?.createdAt ?? 0) -
      (b.step.timing?.startedAt ?? b.step.timing?.createdAt ?? 0)
    );
  });
}

export function stepContext(
  step: WorkflowStep,
): { used: number; window: number; percent: number } | undefined {
  const live: WorkflowStepLive | undefined = step.live;
  if (!live?.contextTokens || !live.contextWindow) return undefined;
  return {
    used: live.contextTokens,
    window: live.contextWindow,
    percent: contextPercent(live.contextTokens, live.contextWindow),
  };
}

export function formatDeckClock(
  ms: number,
  t: ReturnType<typeof useT>["t"],
): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return formatElapsed(s, t);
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

export function deckActivityLabel(
  run: WorkflowRun,
  members: readonly DeckMember[],
  t: ReturnType<typeof useT>["t"],
  tx: ReturnType<typeof useT>["tx"],
): string {
  const running = members.filter((m) => m.step.status === "running");
  if (running.length > 1) return t("Waiting for parallel steps to finish");
  const current = running[0];
  const currentTool = current?.step.live?.currentTool;
  if (currentTool) return t("Running {tool}", { tool: currentTool });
  if (workflowLive(run)) return tx(workflowActivity(run));
  return tx(run.status);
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

export function deckElapsedMs(
  run: WorkflowRun | undefined,
  startedAt: number | null | undefined,
  live: boolean,
  now: number,
): number {
  const start =
    startedAt ??
    (run
      ? (run.steps.find((s) => s.timing?.startedAt)?.timing?.startedAt ??
        workflowStartedAt(run) ??
        run.diagnostics?.acceptedAt ??
        null)
      : null);
  if (start === null) return 0;
  if (live) return Math.max(0, now - start);
  const settledCandidates = [
    run?.diagnostics?.settledAt ?? null,
    ...(run?.steps.map((s) => s.timing?.settledAt ?? null) ?? []),
  ].filter((ts): ts is number => ts !== null && ts >= start);
  if (!settledCandidates.length) return 0;
  return Math.max(0, Math.max(...settledCandidates) - start);
}

export function deckTimelineWindow(
  runs: readonly WorkflowRun[],
  members: readonly DeckMember[],
  live: boolean,
  now: number,
): { start: number; span: number } | null {
  const starts: number[] = [];
  const ends: number[] = [];
  for (const run of runs) {
    const rs = workflowStartedAt(run) ?? run.diagnostics?.acceptedAt;
    if (rs) starts.push(rs);
    if (run.diagnostics?.settledAt) ends.push(run.diagnostics.settledAt);
  }
  for (const { step } of members) {
    if (step.timing?.startedAt) starts.push(step.timing.startedAt);
    if (step.timing?.settledAt) ends.push(step.timing.settledAt);
    else if (step.status === "running") ends.push(now);
  }
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const end = live ? Math.max(now, ...ends) : Math.max(start + 1000, ...ends);
  return { start, span: Math.max(end - start, 1000) };
}
