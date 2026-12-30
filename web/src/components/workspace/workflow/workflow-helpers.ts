/** Shared workflow run helpers, placement, windowing, and stop-request hook. */
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AmendmentDecision,
  CircuitBreakerDecision,
  CommandReceipt,
  PauseMode,
} from "../../../../../src/service/contracts/epic.ts";
import type {
  DeliveryObservation,
  WorkflowRun,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { Translator } from "../../../i18n/locale";

export type CanCancelWorkflow = (run: WorkflowRun) => boolean;
export type CanRecoverWorkflow = (run: WorkflowRun) => boolean;

const LIVE = ["queued", "running", "paused"];
export const workflowLive = (run: WorkflowRun) => LIVE.includes(run.status);
export const workflowPaused = (run: WorkflowRun) => run.status === "paused";

/** Whether an Epic run can accept recovery commands (`workflow-resume` at an
 * active circuit breaker, or `workflow-rollback` to a recorded wave checkpoint
 * while not actively executing). Independent of `run.epoch` so paused/settled
 * runs remain recoverable after an owner/service restart. */
export function workflowRecoverable(run: WorkflowRun): boolean {
  if (!run.epic) return false;
  if (run.status === "queued" || run.status === "running") {
    return run.epic.schema === "cadence-epic/2";
  }
  if (
    (run.status === "paused" || run.epic.status === "blocked") &&
    (run.epic.activeBreaker || run.epic.activePause || run.epic.pendingDraft)
  )
    return true;
  return run.epic.waves.some((wave) =>
    Boolean(wave.checkpointRef && wave.checkpointCommit),
  );
}

/** When the owner accepted a run (its own clock); older records carry only
 * their first child's creation, and some nothing at all. */
export function workflowStartedAt(run: WorkflowRun): number | null {
  return (
    run.diagnostics?.acceptedAt ??
    (run.stepsBefore
      ? null
      : run.steps.reduce<number | null>((first, step) => {
          const at = step.timing?.createdAt;
          return at === undefined ? first : Math.min(first ?? at, at);
        }, null))
  );
}

/** A live run's status word: what it is doing now. */
export function workflowActivity(run: WorkflowRun): string {
  if (run.status === "queued") return "queued";
  if (run.status === "paused") return "paused";
  return run.phase === "research" ? "researching" : run.phase;
}

/** Where each workflow line goes: after the newest turn shown that began
 * before the run, or ahead of every turn when none did and no earlier turn is
 * left to read (it waits while one is). An undated run ends the transcript,
 * and settled runs wait until a turn is read. Without a dock, keep active
 * controls available even while their turn is outside the loaded window. */
export function placeWorkflows(
  turns: readonly { header: { id: string; at: number } }[],
  runs: Iterable<WorkflowRun>,
  earlier: boolean,
  inlineLive = false,
): {
  start: WorkflowRun[];
  after: ReadonlyMap<string, WorkflowRun[]>;
  end: WorkflowRun[];
} {
  const start: WorkflowRun[] = [],
    end: WorkflowRun[] = [];
  const after = new Map<string, WorkflowRun[]>();
  if (!turns.length) {
    if (inlineLive) {
      for (const run of runs) if (workflowLive(run)) end.push(run);
    }
    return { start, after, end };
  }
  const dated = turns.filter((turn) => turn.header.at > 0);
  const begin = (run: WorkflowRun) =>
    workflowStartedAt(run) ?? Number.MAX_SAFE_INTEGER;
  for (const run of [...runs].sort((a, b) => begin(a) - begin(b))) {
    const at = workflowStartedAt(run);
    const holder =
      at === null ? undefined : dated.findLast((turn) => turn.header.at <= at);
    if (at === null || !dated.length) end.push(run);
    else if (holder)
      after.set(holder.header.id, [
        ...(after.get(holder.header.id) ?? []),
        run,
      ]);
    else if (!earlier) start.push(run);
    else if (inlineLive && workflowLive(run)) end.push(run);
  }
  return { start, after, end };
}

/** Workflows of one list read at first, and added each time the turns shown
 * could hold older ones. */
export const RUN_WINDOW = 8;

/** The next number of a list's newest workflow IDs (oldest first) to read: it
 * grows once every ID in the window was read or found unreadable while the
 * oldest run read began after the oldest turn shown, or once all are shown. */
export function nextRunWindow(
  ids: readonly string[],
  size: number,
  runs: ReadonlyMap<string, WorkflowRun>,
  unreadable: ReadonlySet<string>,
  firstTurnAt: number | undefined,
  allTurns: boolean,
): number {
  if (size >= ids.length) return size;
  const window = ids.slice(-size);
  if (window.some((id) => !runs.has(id) && !unreadable.has(id))) return size;
  const starts = window.flatMap((id) => {
    const run = runs.get(id);
    const at = run ? workflowStartedAt(run) : null;
    return at === null ? [] : [at];
  });
  const oldest = starts.length ? Math.min(...starts) : Number.POSITIVE_INFINITY;
  return allTurns || (firstTurnAt !== undefined && oldest >= firstTurnAt)
    ? size + RUN_WINDOW
    : size;
}

/** A whole seconds count as a compact duration, in the reader's locale. */
export function formatElapsed(s: number, t: Translator["t"]): string {
  if (s < 60) return t("{s}s", { s });
  if (s < 3600) return t("{m}m {s}s", { m: Math.floor(s / 60), s: s % 60 });
  return t("{h}h {m}m", {
    h: Math.floor(s / 3600),
    m: Math.floor((s % 3600) / 60),
  });
}

/** Acceptance to settlement, both by the owner's clock; never the browser's. */
export function workflowDuration(run: WorkflowRun, t: Translator["t"]): string {
  const start = run.diagnostics?.acceptedAt,
    end = run.diagnostics?.settledAt;
  if (!start || !end || end < start) return "";
  return formatElapsed(Math.round((end - start) / 1000), t);
}

export const branchName = (ref: string) => ref.replace(/^refs\/heads\//u, "");

export function merged(run: WorkflowRun) {
  return (
    run.mergedCommit ??
    (run.delivery?.integration.status === "applied"
      ? run.delivery.integration.after
      : null)
  );
}

export function research(run: WorkflowRun) {
  return (
    !run.stage &&
    !run.delivery &&
    (run.phase === "research" ||
      (!run.stepsBefore &&
        !run.tasks?.length &&
        run.steps.length > 0 &&
        run.steps.every((s) => s.kind === "research")))
  );
}

export function branchWarning(d: DeliveryObservation, t: Translator["t"]) {
  return t("not merged into {branch}; the result is on {task}", {
    branch: branchName(d.binding.target.branch),
    task: branchName(d.taskBranch),
  });
}

/** Request orderly closure of one workflow; the reply is an observation, never a retry. */
export async function cancelWorkflow(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  canCancelWorkflow: CanCancelWorkflow,
): Promise<string> {
  if (!canCancelWorkflow(run)) return "stale";
  const reply = await client.workbenchCommand({
    kind: "workflow-cancel",
    commandId: crypto.randomUUID(),
    epoch: run.epoch,
    runId: run.id,
    ...(run.epic?.activeExecutionId
      ? { executionId: run.epic.activeExecutionId }
      : {}),
  });
  return reply.kind === "error" ? reply.error.code : "";
}

/** Dispatch a confirmed circuit-breaker decision (`workflow-resume`).
 * Omits `epoch` so paused runs remain resumable across owner restarts while
 * `breakerId` guards exact breaker identity. */
export async function resumeWorkflow(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  params: {
    breakerId: string;
    decision: CircuitBreakerDecision;
    note?: string;
  },
  canAct?: CanRecoverWorkflow,
): Promise<string> {
  if (canAct && !canAct(run)) return "stale";
  const trimmedNote = params.note?.trim();
  const reply = await client.workbenchCommand({
    kind: "workflow-resume",
    commandId: crypto.randomUUID(),
    runId: run.id,
    breakerId: params.breakerId,
    decision: params.decision,
    ...(trimmedNote ? { note: trimmedNote } : {}),
    ...(run.epic?.controlRevision !== undefined
      ? { controlRevision: run.epic.controlRevision }
      : {}),
  });
  return reply.kind === "error" ? reply.error.code : "";
}

/** Dispatch a confirmed per-wave checkpoint rollback (`workflow-rollback`).
 * Omits `epoch` so paused/settled runs remain rollable across owner restarts
 * while `waveIndex` + checkpoint OID verification guard target integrity. */
export async function rollbackWave(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  waveIndex: number,
  canAct?: CanRecoverWorkflow,
): Promise<string> {
  if (canAct && !canAct(run)) return "stale";
  const reply = await client.workbenchCommand({
    kind: "workflow-rollback",
    commandId: crypto.randomUUID(),
    runId: run.id,
    waveIndex,
    ...(run.epic?.controlRevision !== undefined
      ? { controlRevision: run.epic.controlRevision }
      : {}),
  });
  return reply.kind === "error" ? reply.error.code : "";
}

/** Request or cancel a graceful `after-wave` pause on a running v2 Epic. */
export async function pauseWorkflow(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  mode: PauseMode,
  canAct?: CanRecoverWorkflow,
): Promise<string> {
  if (canAct && !canAct(run)) return "stale";
  const reply = await client.workbenchCommand({
    kind: "workflow-pause",
    commandId: crypto.randomUUID(),
    runId: run.id,
    mode,
    ...(run.epic?.activeExecutionId
      ? { executionId: run.epic.activeExecutionId }
      : {}),
    ...(run.epic?.controlRevision !== undefined
      ? { controlRevision: run.epic.controlRevision }
      : {}),
  });
  return reply.kind === "error" ? reply.error.code : "";
}

/** Update `milestoneId`-bound wave breakpoints without creating a contract revision. */
export async function setWorkflowBreakpoints(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  breakpoints: string[],
  canAct?: CanRecoverWorkflow,
): Promise<string> {
  if (canAct && !canAct(run)) return "stale";
  const reply = await client.workbenchCommand({
    kind: "workflow-breakpoints",
    commandId: crypto.randomUUID(),
    runId: run.id,
    breakpoints,
    ...(run.epic?.controlRevision !== undefined
      ? { controlRevision: run.epic.controlRevision }
      : {}),
  });
  return reply.kind === "error" ? reply.error.code : "";
}

/** Dispatch a single-click confirmed decision (`apply`, `apply-and-resume`, or
 * `dismiss`) for a staged `cadence-epic/2` amendment draft. */
export async function decideAmendment(
  client: Pick<ServiceClient, "workbenchCommand">,
  run: WorkflowRun,
  params: {
    draftDigest: string;
    decision: AmendmentDecision;
    note?: string;
  },
  canAct?: CanRecoverWorkflow,
): Promise<{ error: string; receipt?: CommandReceipt }> {
  if (canAct && !canAct(run)) return { error: "stale" };
  const trimmedNote = params.note?.trim();
  const reply = await client.workbenchCommand({
    kind: "workflow-amend-decision",
    commandId: crypto.randomUUID(),
    runId: run.id,
    draftDigest: params.draftDigest,
    decision: params.decision,
    ...(trimmedNote ? { note: trimmedNote } : {}),
    ...(run.epic?.controlRevision !== undefined
      ? { controlRevision: run.epic.controlRevision }
      : {}),
  });
  if (reply.kind === "error") return { error: reply.error.code };
  const receipt =
    reply.value.kind === "workflow" ? reply.value.receipt : undefined;
  return { error: "", receipt };
}

/** An accepted Stop is not settlement. A retained button must still pass
 * both its own allocation gate and the currently displayed live run. */
export function useWorkflowStop(
  client: ServiceClient,
  run: WorkflowRun | null,
  allowed?: CanCancelWorkflow,
  refresh?: () => void,
) {
  const id = run?.id,
    epoch = run?.epoch,
    executionId = run?.epic?.activeExecutionId,
    live = !!run && workflowLive(run) && !workflowPaused(run);
  const target = useMemo(
    () => ({ client, id, epoch, executionId, live }),
    [client, id, epoch, executionId, live],
  );
  const current = useRef<typeof target | null>(target);
  current.current = target;
  const issued = useRef<typeof target | null>(null);
  const [reply, setReply] = useState<{
    target: typeof target;
    error: string;
  } | null>(null);
  useEffect(() => {
    current.current = target;
    return () => {
      current.current = null;
    };
  }, [target]);
  const stop = async () => {
    if (
      !live ||
      current.current !== target ||
      issued.current === target ||
      !allowed?.(run)
    )
      return;
    issued.current = target;
    setReply({ target, error: "" });
    const error = await cancelWorkflow(client, run, allowed);
    if (current.current !== target) return;
    if (error) {
      issued.current = null;
      setReply({ target, error });
    }
    refresh?.();
  };
  return {
    stop,
    busy: issued.current === target,
    error: reply?.target === target ? reply.error : "",
  };
}
