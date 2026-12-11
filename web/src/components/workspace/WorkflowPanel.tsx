import { Fragment, useEffect, useId, useRef, useState } from "react";
import {
  FiAlertTriangle,
  FiCheck,
  FiCheckCircle,
  FiChevronDown,
  FiClock,
  FiSlash,
  FiSquare,
  FiX,
  FiXCircle,
} from "react-icons/fi";
import { modelLabel } from "../../../../src/service/contracts/models.ts";
import {
  CURRENT_WORKFLOW_PLAN_VERSION,
  type DeliveryArtifact,
  type DeliveryObservation,
  deliveryLabels,
  readableDelivery,
  readableWorkflowPlan,
  type WorkflowProposal,
  type WorkflowRun,
  type WorkflowStep,
  workflowDiagnostics,
} from "../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import { useWorkbench } from "../../client/use-workbench";
import {
  describeError,
  type MessageKey,
  type Translator,
  useT,
} from "../../i18n/locale";
import {
  type AssignmentState,
  assignmentCounts,
  assignmentRows,
  checkSetAside,
  describeCounts,
  workflowAgentLabel,
} from "../../navigation/workflow-assignments";
import { Markdown } from "../rich/Markdown";
import type { WorkflowAgent } from "./AgentDock";
import { HalfRingSpinner } from "./ChatSteps";
import { RetainedStepResult } from "./RetainedStepResult";
import { RoleEditor, RoleSummary } from "./WorkflowRoleModels";
import "./plan-proposal.css";

export type CanCancelWorkflow = (run: WorkflowRun) => boolean;

const LIVE = ["queued", "running"];
export const workflowLive = (run: WorkflowRun) => LIVE.includes(run.status);
/** When the owner accepted a run (its own clock); older records carry only
 * their first child's creation, and some nothing at all. */
export function workflowStartedAt(run: WorkflowRun): number | null {
  return (
    run.diagnostics?.acceptedAt ??
    run.steps.find((step) => step.timing)?.timing?.createdAt ??
    null
  );
}
/** A live run's status word: what it is doing now. */
export function workflowActivity(run: WorkflowRun): string {
  if (run.status === "queued") return "queued";
  return run.phase === "research" ? "researching" : run.phase;
}
/** Where each workflow line goes: after the newest turn shown that began
 * before the run, or ahead of every turn when none did and no earlier turn is
 * left to read (it waits while one is). An undated run ends the transcript,
 * and nothing is placed before any turn is read. Workflows belong to the
 * conversation, not to a branch: on any branch a line goes where its time falls. */
export function placeWorkflows(
  turns: readonly { header: { id: string; at: number } }[],
  runs: Iterable<WorkflowRun>,
  earlier: boolean,
): {
  start: WorkflowRun[];
  after: ReadonlyMap<string, WorkflowRun[]>;
  end: WorkflowRun[];
} {
  const start: WorkflowRun[] = [],
    end: WorkflowRun[] = [];
  const after = new Map<string, WorkflowRun[]>();
  if (!turns.length) return { start, after, end };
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
function formatElapsed(s: number, t: Translator["t"]): string {
  if (s < 60) return t("{s}s", { s });
  if (s < 3600) return t("{m}m {s}s", { m: Math.floor(s / 60), s: s % 60 });
  return t("{h}h {m}m", {
    h: Math.floor(s / 3600),
    m: Math.floor((s % 3600) / 60),
  });
}
/** Acceptance to settlement, both by the owner's clock; never the browser's. */
function workflowDuration(run: WorkflowRun, t: Translator["t"]): string {
  const start = run.diagnostics?.acceptedAt,
    end = run.diagnostics?.settledAt;
  if (!start || !end || end < start) return "";
  return formatElapsed(Math.round((end - start) / 1000), t);
}
/** How long ago an owner-recorded timestamp was, against the ticking clock. */
function agoText(at: number, now: number, t: Translator["t"]): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return t("just now");
  if (s < 60) return t("{s}s ago", { s });
  if (s < 3600) return t("{m}m ago", { m: Math.floor(s / 60) });
  return t("{h}h ago", { h: Math.floor(s / 3600) });
}
/** The browser clock for the live line's elapsed time and relative activity.
 * It ticks only while the line is live or expanded; polling stays the source
 * of every fact shown, this clock only re-expresses their timestamps. */
function useNow(active: boolean, fast: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    // Sync immediately when expanding a previously collapsed line so relative
    // timestamps never flash a stale mount-time value before the first tick.
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), fast ? 1000 : 60_000);
    return () => clearInterval(timer);
  }, [active, fast]);
  return now;
}
/** One workflow in the conversation: a line saying what it is doing or how it
 * ended. While live the line says only its phase and how long the owner has
 * had it, with a spinner between. Its chevron opens an in-place progress view
 * (stages, current work, recent activity, assignments and outcome); the full
 * steps, checks, delivery and diagnostics open in the main-area workflow view,
 * its subagents in the dock. */
export function WorkflowLine({
  client,
  run,
  canCancelWorkflow,
  onOpen,
  onOpenStep,
  onChanged,
}: {
  client: ServiceClient;
  run: WorkflowRun;
  canCancelWorkflow?: CanCancelWorkflow;
  onOpen(): void;
  onOpenStep?(step: WorkflowStep): void;
  onChanged?(): void;
}) {
  const { t, tx } = useT();
  const goal = useId();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const live = workflowLive(run);
  const newestStepAt = run.steps.reduce((max, step) => {
    const t =
      step.timing?.settledAt ??
      step.timing?.closedAt ??
      step.timing?.startedAt ??
      step.timing?.createdAt ??
      0;
    return Math.max(max, t);
  }, 0);
  const fastTick =
    live || (newestStepAt > 0 && Date.now() - newestStepAt < 65_000);
  const now = useNow(live || expanded, fastTick);
  // A completed delivery that departed from its agreement says so here.
  const deviations =
    run.status === "completed" ? (run.deviations?.length ?? 0) : 0;
  const deviated = !deviations
    ? ""
    : deviations === 1
      ? t("delivered with 1 deviation")
      : t("delivered with {count} deviations", { count: deviations });
  const join = (parts: string[]) => parts.filter(Boolean).join(" · ");
  // The line's one moving part while live: how long the owner has had it.
  // Everything else changes only when the polled run itself changes.
  const elapsed =
    live && run.diagnostics?.acceptedAt
      ? formatElapsed(
          Math.max(0, Math.round((now - run.diagnostics.acceptedAt) / 1000)),
          t,
        )
      : "";
  const lead = join(
    live ? [tx(workflowActivity(run)), elapsed] : [tx(run.status)],
  );
  // Verified work that stayed on its task branch is not an ordinary completion.
  const unmerged =
    run.status === "completed" && run.delivery?.integration.status === "branch"
      ? run.delivery
      : undefined;
  const branchName = (ref: string) => ref.replace(/^refs\/heads\//u, "");
  const tail = live
    ? ""
    : join([
        run.mergedCommit
          ? t("merged {commit}", { commit: run.mergedCommit.slice(0, 7) })
          : "",
        unmerged
          ? t("not merged into {branch}; the result is on {task}", {
              branch: branchName(unmerged.binding.target.branch),
              task: branchName(unmerged.taskBranch),
            })
          : "",
        workflowDuration(run, t),
      ]);
  // Only an unsuccessful end needs its reason in the conversation.
  const reason =
    live || run.status === "completed"
      ? ""
      : (run.notice.split("\n").find((line) => line.trim()) ?? "");
  const state = join([lead, deviated, tail]);
  return (
    <article
      className={`workflow-line ${run.status}${expanded ? " expanded" : ""}`}
      aria-labelledby={goal}
    >
      {/* display:contents keeps the open and Stop buttons on the line's flex
          row; the progress body takes a full row below them. */}
      <div className="workflow-line-head">
        <button
          type="button"
          className="workflow-line-open"
          aria-expanded={expanded}
          aria-controls={bodyId}
          title={
            expanded ? t("Hide workflow progress") : t("Show workflow progress")
          }
          onClick={() => setExpanded((shown) => !shown)}
        >
          <span className={`agent-dot ${run.status}`} aria-hidden="true" />
          <span className="workflow-line-goal" id={goal}>
            {run.goal}
          </span>
          <span
            className={`workflow-line-meta ep-state ${run.status}`}
            title={state}
          >
            {live ? (
              // Phase · spinner · age. The spinner is not words: the tooltip and
              // screen readers get the same text without it.
              <>
                {tx(workflowActivity(run))}
                {" · "}
                <span className="working-spin" aria-hidden="true" />
                {elapsed && ` · ${elapsed}`}
              </>
            ) : deviated ? (
              <>
                {`${lead} · `}
                <span className="workflow-line-deviation">
                  <FiAlertTriangle aria-hidden="true" />
                  {deviated}
                </span>
                {tail && ` · ${tail}`}
              </>
            ) : (
              state
            )}
          </span>
          <FiChevronDown className="workflow-line-chevron" aria-hidden="true" />
        </button>
        {live && (
          <button
            type="button"
            className="ghost workflow-line-stop"
            aria-label={t("Cancel workflow — request stop")}
            title={t("Cancel workflow — request stop")}
            disabled={busy || !canCancelWorkflow?.(run)}
            onClick={() => {
              if (busy || !canCancelWorkflow?.(run)) return;
              setBusy(true);
              setError("");
              void cancelWorkflow(client, run, canCancelWorkflow)
                .then((code) => {
                  if (!alive.current) return;
                  setError(code);
                  onChanged?.();
                })
                .finally(() => {
                  if (alive.current) setBusy(false);
                });
            }}
          >
            <FiSquare aria-hidden="true" />
            {t("Stop")}
          </button>
        )}
      </div>
      {error ? (
        <p className="workflow-line-reason" role="alert">
          {describeError(t, error)}
        </p>
      ) : (
        !expanded &&
        reason && (
          <p className="workflow-line-reason" title={reason}>
            {tx(reason)}
          </p>
        )
      )}
      {expanded && (
        <WorkflowLineProgress
          id={bodyId}
          run={run}
          now={now}
          onOpen={onOpen}
          onOpenStep={onOpenStep}
        />
      )}
    </article>
  );
}
/** The line's expanded progress: where the run stands, what it is doing now,
 * its latest recorded activity and, once settled, its outcome. Every fact is
 * read from the polled run; the main-area workflow view keeps the complete
 * steps, checks and delivery diagnostics. */
export function WorkflowLineProgress({
  run,
  now,
  id,
  onOpen,
  onOpenStep,
}: {
  run: WorkflowRun;
  now: number;
  id?: string;
  onOpen(): void;
  onOpenStep?(step: WorkflowStep): void;
}) {
  const { t } = useT();
  const live = workflowLive(run);
  return (
    <div className="workflow-line-body" id={id}>
      <WorkflowStages run={run} />
      {live && <CurrentSteps run={run} now={now} />}
      <RecentActivity run={run} now={now} />
      <AssignmentBoard
        run={run}
        steps={run.steps}
        partial={(run.stepsBefore ?? 0) > 0}
        onOpen={onOpenStep}
      />
      {!!run.deviations?.length && <Deviations run={run} />}
      {!live && <WorkflowOutcome run={run} />}
      <p className="workflow-line-actions">
        <button type="button" className="ghost" onClick={onOpen}>
          {t("Open workflow details")}
        </button>
      </p>
    </div>
  );
}
type WorkflowStageState =
  | "done"
  | "current"
  | "failed"
  | "unmerged"
  | "pending";
const STAGE_SEQUENCE: readonly {
  key: MessageKey;
  phases: readonly WorkflowRun["phase"][];
}[] = [
  { key: "Plan", phases: ["planning"] },
  { key: "Develop", phases: ["implementing", "recovering"] },
  { key: "Verify", phases: ["verifying", "reviewing", "learning"] },
  { key: "Merge", phases: ["integrating"] },
];
/** When a non-completed run settles, the owner sets `phase` to `"finished"`.
 * Infer which coarse stage stopped from the run's own recorded facts so
 * failed/canceled/unknown runs never masquerade as all-green or always Plan. */
function settledFailureStage(
  run: WorkflowRun,
  sequence: readonly {
    key: MessageKey;
    phases: readonly WorkflowRun["phase"][];
  }[],
): number {
  const indexOf = (key: MessageKey) =>
    sequence.findIndex((stage) => stage.key === key);
  const mergeIdx = indexOf("Merge");
  const lastStep = run.steps.at(-1);
  if (
    mergeIdx >= 0 &&
    run.delivery &&
    (["applying", "applied", "branch", "unknown"].includes(
      run.delivery.integration.status,
    ) ||
      (run.delivery.integration.status === "blocked" &&
        run.delivery.acceptance !== null &&
        lastStep?.kind !== "knowledge"))
  )
    return mergeIdx;
  const implIdx = run.steps.findIndex((s) => s.kind === "implementation");
  const hasPostImplCheck =
    implIdx >= 0 &&
    run.steps.slice(implIdx + 1).some((s) => s.kind === "check");
  if (
    run.delivery?.acceptance != null ||
    run.steps.some((s) => s.kind === "review" || s.kind === "knowledge") ||
    hasPostImplCheck
  )
    return Math.max(0, indexOf("Verify"));
  if (
    run.tasks?.length ||
    run.steps.some((s) => s.kind === "implementation" || s.kind === "diagnosis")
  )
    return Math.max(0, indexOf("Develop"));
  return 0;
}
/** The run's coarse stages from its phase, not a second state machine: plan →
 * develop → verify, plus merge only for a branch delivery. A research-only
 * run has its single stage. Settled states mark the stage they stopped in. */
function workflowStages(
  run: WorkflowRun,
): { key: MessageKey; state: WorkflowStageState }[] {
  const failed = ["failed", "canceled", "timeout", "unknown"].includes(
    run.status,
  );
  const researchOnly =
    run.phase === "research" ||
    (!run.delivery &&
      !run.tasks?.length &&
      run.steps.length > 0 &&
      run.steps.every((step) => step.kind === "research"));
  if (researchOnly) {
    const state: WorkflowStageState =
      run.status === "completed"
        ? "done"
        : run.status === "queued"
          ? "pending"
          : failed
            ? "failed"
            : "current";
    return [{ key: "Research", state }];
  }
  const sequence = STAGE_SEQUENCE.filter(
    (stage) => stage.key !== "Merge" || run.delivery,
  );
  if (run.status === "completed") {
    const unmerged = run.delivery?.integration.status === "branch";
    return sequence.map((stage) => ({
      key: stage.key,
      state: stage.key === "Merge" && unmerged ? "unmerged" : "done",
    }));
  }
  if (run.status === "queued")
    return sequence.map((stage) => ({ key: stage.key, state: "pending" }));
  const matched = sequence.findIndex((stage) =>
    stage.phases.includes(run.phase),
  );
  const current =
    matched >= 0 ? matched : failed ? settledFailureStage(run, sequence) : 0;
  return sequence.map((stage, index) => ({
    key: stage.key,
    state:
      index < current
        ? "done"
        : index > current
          ? "pending"
          : failed
            ? "failed"
            : "current",
  }));
}
function WorkflowStages({ run }: { run: WorkflowRun }) {
  const { t } = useT();
  const stages = workflowStages(run);
  return (
    <ol className="workflow-stages" aria-label={t("Workflow progress")}>
      {stages.map((stage) => (
        <li key={stage.key} className={`workflow-stage ${stage.state}`}>
          <span className="workflow-stage-dot" aria-hidden="true">
            {stage.state === "done" ? (
              <FiCheck />
            ) : stage.state === "failed" ? (
              <FiX />
            ) : stage.state === "unmerged" ? (
              <FiAlertTriangle />
            ) : stage.state === "current" ? (
              <HalfRingSpinner />
            ) : null}
          </span>
          <span className="workflow-stage-label">{t(stage.key)}</span>
        </li>
      ))}
    </ol>
  );
}
/** What the run is doing right now: each running step with how long it has
 * been going. No running step is said plainly, not as a stalled spinner. */
function CurrentSteps({ run, now }: { run: WorkflowRun; now: number }) {
  const { t, tx } = useT();
  const running = run.steps.filter((step) => step.status === "running");
  return (
    <section className="workflow-line-now" aria-label={t("Current activity")}>
      <h4 className="workflow-line-heading">{t("Current activity")}</h4>
      {running.length ? (
        <ul>
          {running.map((step) => {
            const at = step.timing?.startedAt ?? step.timing?.createdAt;
            return (
              <li key={step.id}>
                <HalfRingSpinner />
                <span>{`${tx(step.kind)} · ${workflowAgentLabel(step.id)}`}</span>
                {at ? (
                  <time>
                    {formatElapsed(
                      Math.max(0, Math.round((now - at) / 1000)),
                      t,
                    )}
                  </time>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="inspector-note">{t("No step is running right now.")}</p>
      )}
    </section>
  );
}
/** The last three events the run's step timings record, newest first: when
 * each step started and when it settled. This is not a separate event log —
 * it re-expresses the same steps the workflow view lists. */
function RecentActivity({ run, now }: { run: WorkflowRun; now: number }) {
  const { t, tx } = useT();
  const items = run.steps
    .flatMap((step) => {
      const label = `${tx(step.kind)} · ${workflowAgentLabel(step.id)}`;
      const started = step.timing?.startedAt ?? step.timing?.createdAt;
      const settled = step.timing?.settledAt ?? step.timing?.closedAt;
      return [
        ...(started
          ? [
              {
                at: started,
                rank: 0,
                verb: t("Started"),
                label,
                id: `${step.id}:start`,
              },
            ]
          : []),
        ...(settled
          ? [
              {
                at: settled,
                rank: 1,
                verb: tx(step.status),
                label,
                id: `${step.id}:settle`,
              },
            ]
          : []),
      ];
    })
    .sort((a, b) => b.at - a.at || b.rank - a.rank)
    .slice(0, 3);
  if (!items.length) return null;
  return (
    <section className="workflow-line-recent" aria-label={t("Recent activity")}>
      <h4 className="workflow-line-heading">{t("Recent activity")}</h4>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <span>{`${item.verb} · ${item.label}`}</span>
            <time>{agoText(item.at, now, t)}</time>
          </li>
        ))}
      </ul>
    </section>
  );
}
/** A settled run's evidence: the actual merge commit, or where the result
 * stayed when it was not merged, what acceptance recorded and how long it
 * took. A run that did not deliver shows its full notice instead. */
function WorkflowOutcome({ run }: { run: WorkflowRun }) {
  const { t, tx } = useT();
  const d = run.delivery;
  if (run.status !== "completed")
    return run.notice ? (
      <p className="workflow-outcome-notice">{tx(run.notice)}</p>
    ) : null;
  const duration = workflowDuration(run, t);
  const unmerged = d?.integration.status === "branch" ? d : undefined;
  const branchName = (ref: string) => ref.replace(/^refs\/heads\//u, "");
  if (!run.mergedCommit && !unmerged && !d?.acceptance && !duration)
    return null;
  return (
    <dl className="workflow-outcome">
      {run.mergedCommit && (
        <>
          <dt>{t("Actual local merge commit:")}</dt>
          <dd>
            <code>{run.mergedCommit}</code>
          </dd>
        </>
      )}
      {unmerged && (
        <>
          <dt>{t("Local integration")}</dt>
          <dd>
            {t("not merged into {branch}; the result is on {task}", {
              branch: branchName(unmerged.binding.target.branch),
              task: branchName(unmerged.taskBranch),
            })}
            {unmerged.integration.reason
              ? ` · ${tx(unmerged.integration.reason)}`
              : ""}
          </dd>
        </>
      )}
      {d?.acceptance && (
        <>
          <dt>{t("Candidate acceptance")}</dt>
          <dd>
            {d.acceptance.waived?.length
              ? t(
                  "Accepted with {count} of {total} checks set aside by a recorded deviation; the others and the automatic Agent review passed",
                  {
                    count: d.acceptance.waived.length,
                    total: d.acceptance.checks.length,
                  },
                )
              : d.acceptance.version === 6
                ? d.acceptance.caseCount
                  ? t("{count} named case(s) and repository checks passed", {
                      count: d.acceptance.caseCount,
                    })
                  : t("Required commands and repository checks passed")
                : t("Checks and automatic Agent review passed")}
          </dd>
        </>
      )}
      {duration && (
        <>
          <dt>{t("Time elapsed")}</dt>
          <dd>{duration}</dd>
        </>
      )}
    </dl>
  );
}
/** A local paint-only highlight: never route pointer movement into React
 * state or treat a click on the context as an approval. */
function highlight(event: import("react").PointerEvent<HTMLElement>) {
  if (
    event.pointerType !== "mouse" ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const el = event.currentTarget,
    rect = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${event.clientX - rect.left}px`);
  el.style.setProperty("--spot-y", `${event.clientY - rect.top}px`);
}
/** Technical evidence for one immutable binding. The comparison shows fields,
 * not another copy of the agreement or another set of actions. */
function ProposalContext({ proposal }: { proposal: WorkflowProposal }) {
  const { t } = useT();
  const { display } = proposal;
  return (
    <div className="plan-binding">
      <p>
        {t("Conversation folder:")} <code>{proposal.cwd}</code>
      </p>
      <p>
        {t("Declared write paths use the checkout root:")}{" "}
        <code>{proposal.checkoutRoot ?? proposal.cwd}</code>
      </p>
      {display && (
        <>
          <p>{t("Model: {model}", { model: display.model })}</p>
          <RoleSummary
            version={proposal.plan.version}
            roles={proposal.roleModels}
            inherited={display.model}
          />
          {(display.branch || display.baseCommit) && (
            <p>
              <code>
                {[display.branch, display.baseCommit]
                  .filter(Boolean)
                  .join(" · ")}
              </code>
            </p>
          )}
          {display.runtime && <p>{display.runtime}</p>}
        </>
      )}
      <details>
        <summary>{t("Plan identity")}</summary>
        <pre>
          {JSON.stringify(
            {
              id: proposal.id,
              digest: proposal.digest,
              epoch: proposal.epoch,
              observation: proposal.observation,
              revalidatedFrom: proposal.revalidatedFrom,
              model: proposal.model,
              delivery: proposal.delivery,
            },
            null,
            2,
          )}
        </pre>
      </details>
    </div>
  );
}

/** A summary of this agreement's effects, not the permissions of the plan
 * that happened to introduce the card. Retained plans have no v3 policy. */
function ApprovalScope({
  proposal,
  compact,
}: {
  proposal: WorkflowProposal;
  compact: boolean;
}) {
  const { t } = useT();
  const { plan } = proposal;
  const local = plan.delivery === "local-merge";
  const target = local ? proposal.delivery?.target : undefined;
  const checkout = local
    ? target?.checkoutRoot
    : (proposal.checkoutRoot ?? proposal.cwd);
  const branch = (local ? target?.branch : proposal.display?.branch)?.replace(
    /^refs\/heads\//,
    "",
  );
  return (
    <section className="plan-scope">
      <h4>{t("What approval allows")}</h4>
      {checkout && (
        <p>
          <strong>{t("Delivery target")}: </strong>
          <code>{checkout}</code>
          {branch && (
            <>
              {" "}
              · <code>{branch}</code>
            </>
          )}
        </p>
      )}
      <p>{t("Tools and checks run on the service host, not in a sandbox.")}</p>
      <ul>
        <li>
          {t(
            !local
              ? "Edit the working copy directly; keep edits on failure. No commit or merge."
              : target
                ? plan.version === 6
                  ? "Verify and land the candidate on the local target branch."
                  : compact
                    ? "Commit in isolated worktrees and integrate the checked, reviewed commit into the local target branch."
                    : "Create a task branch in an isolated checkout, commit locally and move the target branch to the commit that passed checks and automatic Agent review."
                : "This plan requests local branch delivery but has no bound target.",
          )}
        </li>
        <li>
          {plan.version === CURRENT_WORKFLOW_PLAN_VERSION &&
            `${t("The service may revise the route and repository write scope and update project knowledge.")} `}
          {t(
            plan.version === CURRENT_WORKFLOW_PLAN_VERSION
              ? "Strict acceptance: the service may repair and replan, but cannot relax acceptance or waive a declared check."
              : "This saved agreement is read-only; its declared paths and commands are fixed.",
          )}
        </li>
        <li>
          {t(
            plan.version === CURRENT_WORKFLOW_PLAN_VERSION &&
              plan.policy?.installs
              ? "Revisions may add dependency installs with the project’s package manager."
              : plan.setup.length
                ? "Dependency installs are limited to the listed setup commands."
                : "No dependency installation.",
          )}{" "}
          {plan.version === CURRENT_WORKFLOW_PLAN_VERSION &&
            !!plan.links?.length && (
              <>
                {t(
                  "Managed dependency links ({count}): {paths}; each selected worktree gets a private dependency copy, unlinked after identity verification.",
                  {
                    count: plan.links.length,
                    paths: plan.links
                      .map((link) => {
                        if (!compact || !local) return link.path;
                        return t(
                          link.placement === "candidate"
                            ? "{path} (candidate only, from {source} in your checkout)"
                            : "{path} (candidate and child worktrees, from {source} in your checkout)",
                          { path: link.path, source: link.source ?? link.path },
                        );
                      })
                      .join(", "),
                  },
                )}{" "}
              </>
            )}
          {t("No push, publication or deployment.")}
        </li>
        {compact &&
          (local ? (
            (["target", "candidate", "worktree"] as const).map((place) => {
              const commands = plan.setup.filter(
                (command) => (command.placement ?? "worktree") === place,
              );
              return commands.length ? (
                <li key={place}>
                  {t(
                    place === "target"
                      ? "Setup in your original checkout before worktree creation: {names}."
                      : place === "candidate"
                        ? "Setup once in the isolated candidate: {names}."
                        : "Setup in the isolated candidate and each child worktree: {names}.",
                    { names: commands.map((c) => c.name).join(", ") },
                  )}
                </li>
              ) : null;
            })
          ) : plan.setup.length ? (
            <li>{t("The listed setup runs in your working copy.")}</li>
          ) : null)}
      </ul>
    </section>
  );
}

/** The plan awaiting approval: the conversation's one pending decision. */
export function PlanCard({
  proposal,
  designResult = false,
  canApprove,
  approvalHint,
  onApprove,
  action = proposal.plan.version === CURRENT_WORKFLOW_PLAN_VERSION
    ? "approve"
    : "readonly",
  canValidate = false,
  validating = false,
  previous,
  onValidate,
}: {
  proposal: WorkflowProposal;
  designResult?: boolean;
  canApprove: boolean;
  action?: "restore" | "validate" | "approve" | "readonly";
  canValidate?: boolean;
  validating?: boolean;
  previous?: WorkflowProposal;
  onValidate?(): void;
  /** Why approval is unavailable for the displayed plan, if known. */
  approvalHint?: string;
  onApprove(): void;
}) {
  const { t } = useT();
  const { plan } = proposal;
  const statusId = useId();
  if (designResult && !plan.outcomes?.length) action = "readonly";
  const disabled =
    validating || (action === "approve" ? !canApprove : !canValidate);
  const prior =
    previous?.id === proposal.revalidatedFrom ? previous : undefined;
  const status =
    action === "readonly"
      ? ((plan.version === CURRENT_WORKFLOW_PLAN_VERSION
          ? approvalHint
          : undefined) ??
        t("This plan is read-only; implementation needs a new proposal."))
      : validating
        ? t("Validating plan…")
        : disabled
          ? (approvalHint ??
            t(
              action === "approve"
                ? "Plan approval is currently unavailable."
                : "Plan validation is currently unavailable.",
            ))
          : action === "restore"
            ? t("Restore execution before approval.")
            : action === "validate"
              ? t("Validation required before approval.")
              : proposal.revalidatedFrom
                ? t(
                    "The plan is unchanged; its execution context was revalidated. Confirm implementation below. Nothing was approved.",
                  )
                : t("Awaiting plan approval");
  return (
    <section
      className="workflow-plan"
      data-plan-proposal=""
      data-design-result={designResult || undefined}
      aria-label={t("Current implementation plan")}
    >
      <header>
        <p id={statusId} className="plan-status" role="status">
          {status}
        </p>
        <h3>
          <span className="sr-only">{t("Goal")}: </span>
          {plan.goal}
        </h3>
      </header>
      {plan.outcomes && (
        <section>
          <h4>{t("Selected results and conditions")}</h4>
          <ul className="plan-outcomes">
            {plan.outcomes.map(({ result, conditions, choices }, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered rows of one immutable agreement; text may repeat
              <li key={i}>
                {result}
                {choices?.length ? (
                  <ul>
                    {choices.map((choice, j) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: immutable ordered choices may repeat
                      <li key={j}>{choice}</li>
                    ))}
                  </ul>
                ) : null}
                {conditions.length > 0 && (
                  <ul>
                    {conditions.map((line, j) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: immutable ordered conditions may repeat
                      <li key={j}>{line}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!designResult && (
        <section>
          <h4>{t("Proposed changes")}</h4>
          <Markdown text={plan.design} />
        </section>
      )}
      {plan.decisions.trim() && (
        <section>
          <h4>{t("Decisions and non-goals")}</h4>
          <Markdown text={plan.decisions} />
        </section>
      )}
      {designResult && plan.assumptions?.trim() && (
        <section>
          <h4>{t("Assumptions confirmed by approval")}</h4>
          <Markdown text={plan.assumptions} />
        </section>
      )}
      {designResult && proposal.display && (
        <p>
          {t("Model: {model}", { model: proposal.display.model })}
          {proposal.revalidatedFrom &&
            proposal.display.runtime &&
            ` · ${proposal.display.runtime}`}
        </p>
      )}
      <ApprovalScope proposal={proposal} compact={designResult} />
      {prior && prior.observation !== proposal.observation && (
        <p role="status">
          {t(
            "Repository or execution-environment evidence changed. Review the current context before confirming.",
          )}
        </p>
      )}
      <details key={proposal.id}>
        <summary>
          {t("Technical details")} · {t("Complete delivery agreement")}
        </summary>
        <ProposalContext proposal={proposal} />
        {prior && (
          <details>
            <summary>{t("Previous execution context")}</summary>
            <ProposalContext proposal={prior} />
          </details>
        )}
        <pre>{readableWorkflowPlan(plan)}</pre>
        {proposal.delivery && (
          <pre>
            {readableDelivery(proposal.delivery, proposal.plan.version)}
          </pre>
        )}
      </details>
      {action !== "readonly" && (
        <>
          <button
            type="button"
            className="primary"
            aria-describedby={statusId}
            aria-busy={validating || undefined}
            disabled={disabled}
            onClick={action === "approve" ? onApprove : onValidate}
          >
            {t(
              validating
                ? "Validating plan…"
                : action === "restore"
                  ? "Restore execution and validate plan"
                  : action === "validate"
                    ? "Validate plan again"
                    : proposal.revalidatedFrom
                      ? "Confirm implementation"
                      : designResult
                        ? "Start with these choices"
                        : "Implement this plan",
            )}
          </button>
          {action === "approve" && onValidate && !designResult && (
            <>
              {" "}
              <button
                type="button"
                disabled={validating || !canValidate}
                title={
                  validating
                    ? status
                    : !canValidate
                      ? (approvalHint ??
                        t("Plan validation is currently unavailable."))
                      : undefined
                }
                onClick={onValidate}
              >
                {t("Validate plan again")}
              </button>
            </>
          )}
          {action !== "approve" && (
            <p className="inspector-note">
              {t(
                "Validation may start the execution service and apply this model choice; nothing is sent or implemented, and confirmation comes afterward.",
              )}
            </p>
          )}
        </>
      )}
      <p>
        {t(
          "To change the plan, continue the conversation. A changed plan requires fresh approval.",
        )}
      </p>
    </section>
  );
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
  });
  return reply.kind === "error" ? reply.error.code : "";
}
type WorkflowCardProps = {
  client: ServiceClient;
  canCancelWorkflow?: CanCancelWorkflow;
  id: string;
  onChanged?(): void;
  onOpenAgent?(agent: WorkflowAgent): void;
};
export function WorkflowRunState({ run }: { run: WorkflowRun }) {
  const { tx } = useT();
  return (
    <span>
      {tx(run.phase)} ·{" "}
      <span className={`workflow-status ${run.status}`}>{tx(run.status)}</span>
    </span>
  );
}
export function WorkflowCard(props: WorkflowCardProps) {
  // A different run must not inherit an archive cursor, stopped polling or a
  // selected step belonging to the previous run.
  return <WorkflowCardView key={props.id} {...props} />;
}
function WorkflowCardView({
  client,
  id,
  onChanged,
  onOpenAgent,
  canCancelWorkflow,
}: WorkflowCardProps) {
  const { t } = useT();
  const [poll, setPoll] = useState(1000);
  const [before, setBefore] = useState<number | undefined>();
  // Archived steps are immutable, but their run's status and Stop affordance
  // are live observations even while the reader is looking at an older page.
  const page = useWorkbench(client, { kind: "workflow", id }, poll);
  const history = useWorkbench(
    client,
    before === undefined ? null : { kind: "workflow", id, before },
  );
  const historical =
    history.value?.kind === "workflow" && history.value.response.type === "run"
      ? history.value.response.run
      : null;
  const run =
    page.value?.kind === "workflow" && page.value.response.type === "run"
      ? page.value.response.run
      : null;
  const shown = before === undefined ? run : historical;
  const [detail, setDetail] = useState<string | null>(null);
  const result = useWorkbench(
    client,
    detail ? { kind: "workflow-detail", id, stepId: detail } : null,
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const active = run && ["queued", "running"].includes(run.status);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (poll !== 0 && run && !["queued", "running"].includes(run.status))
      setPoll(0);
  }, [run, poll]);
  return (
    <article
      className="workflow-card chat-tool"
      aria-label={t("Workflow progress")}
    >
      <header>
        <strong>{run?.goal ?? t("Reading workflow…")}</strong>
        {run && <WorkflowRunState run={run} />}
      </header>
      {(page.error || history.error || error) && (
        <p role="alert">
          {error || page.error || history.error} ·{" "}
          {t(
            "State unavailable is not completion; nothing is resubmitted automatically.",
          )}
        </p>
      )}
      {/* What the delivery could not meet leads the view, before anything
          that reads as an ordinary outcome. */}
      {run && <Deviations run={run} />}
      {run?.execution && (
        <p className="inspector-note">
          {t("Context fixed when the reply started:")}{" "}
          <code>{run.execution.cwd}</code> {"·"}
          {run.execution.model
            ? `${run.execution.model.provider}/${run.execution.model.model} · ${run.execution.model.thinking}`
            : t("No model")}
        </p>
      )}
      {run?.execution?.model && (
        <details>
          <summary>{t("Workflow role models")}</summary>
          <RoleSummary
            version={run.agreementVersion}
            roles={run.roleModels}
            inherited={modelLabel(run.execution.model)}
          />
        </details>
      )}
      {run?.modelChanges?.map((c) => (
        <p key={c.commandId}>
          {new Date(c.at).toLocaleString()} · {c.attachmentId} ·{" "}
          {t("Workflow role")}: {c.role} · {modelLabel(c.from)} →{" "}
          {modelLabel(c.to)}
          {c.inherited ? ` (${t("Use the conversation model")})` : ""}
        </p>
      ))}
      {active && canCancelWorkflow?.(run) && (
        <RoleEditor client={client} run={run} refresh={page.refresh} />
      )}
      {run?.notice && <p>{run.notice}</p>}
      {run && shown && (
        <AssignmentBoard
          run={run}
          steps={shown.steps}
          partial={(shown.stepsBefore ?? 0) > 0 || before !== undefined}
          onOpen={
            onOpenAgent &&
            ((step) =>
              onOpenAgent({
                runId: id,
                stepId: step.id,
                label: workflowAgentLabel(step.id),
              }))
          }
        />
      )}
      {run && ((run.revision ?? 0) > 0 || !!run.scope?.length) && (
        <section className="workflow-route" aria-label={t("Route revisions")}>
          {(run.revision ?? 0) > 0 && (
            <p>
              {t("Implementation route updates")}: {run.revision}
            </p>
          )}
          {!!run.scope?.length && (
            <>
              <p>{t("Paths added to the write scope after approval:")}</p>
              <ul className="workflow-scope">
                {run.scope.map((path) => (
                  <li key={path}>
                    <code>{path}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
      {run?.delivery && (
        <DeliveryDetails delivery={run.delivery} status={run.status} />
      )}
      {run && (
        <details>
          <summary>{t("Timing and runtime")}</summary>
          <pre className="workflow-detail">{workflowDiagnostics(run)}</pre>
        </details>
      )}
      {run?.mergedCommit && (
        <p>
          {t("Actual local merge commit:")} <code>{run.mergedCommit}</code>
        </p>
      )}
      {run && !run.delivery && run.verification?.caseCount !== undefined && (
        <p>
          {run.verification.caseCount
            ? t("{count} named case(s) and repository checks passed", {
                count: run.verification.caseCount,
              })
            : t("Required commands and repository checks passed")}
        </p>
      )}
      {run?.quality && (
        <p>
          {t("Quality cleanup")} · {run.quality.changed} {t("changed files")}
          {run.quality.reverted ? " · " + t("Reverted") : ""}
        </p>
      )}
      {run && run.agreementVersion !== 6 && (
        <p className="inspector-note">
          {t(
            "Agent review is not human review; isolated checkouts and their results are kept.",
          )}
        </p>
      )}
      {run && ((shown?.stepsBefore ?? 0) > 0 || before !== undefined) && (
        <nav className="workflow-actions">
          {(shown?.stepsBefore ?? 0) > 0 && (
            <button
              type="button"
              className="ghost"
              onClick={() => setBefore(shown?.stepsBefore)}
            >
              {t("Earlier workflow steps")}
            </button>
          )}
          {before !== undefined && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setBefore(undefined);
                if (!run || ["queued", "running"].includes(run.status))
                  setPoll(1000);
                else page.refresh();
              }}
            >
              {t("Latest workflow steps")}
            </button>
          )}
        </nav>
      )}
      {shown && <WorkflowAttemptSummary steps={shown.steps} />}
      {shown?.steps.map((step) => (
        <details key={step.id} className="chat-tool">
          <summary>
            <WorkflowStepSummary run={run ?? shown} step={step} />
          </summary>
          {step.exitCode !== null && (
            <p>
              {t("Exit code")}: {step.exitCode}
            </p>
          )}
          <Markdown text={step.text} />
          {step.childRunId && onOpenAgent && (
            <button
              type="button"
              className="ghost"
              onClick={() =>
                onOpenAgent({
                  runId: id,
                  stepId: step.id,
                  label: workflowAgentLabel(step.id),
                })
              }
            >
              {t("Open subagent context")}
            </button>
          )}
          {step.truncated && <p>{t("Preview is truncated.")}</p>}
          <button
            type="button"
            className="ghost"
            aria-expanded={detail === step.id}
            onClick={() =>
              setDetail((current) => (current === step.id ? null : step.id))
            }
          >
            {t("Read recorded step result")}
          </button>
          {detail === step.id && result.value?.kind === "file" && (
            <RetainedStepResult file={result.value} />
          )}
          {detail === step.id && result.error && (
            <p role="alert">{result.error}</p>
          )}
        </details>
      ))}
      {active && (
        <button
          type="button"
          className="danger"
          disabled={busy || !canCancelWorkflow?.(run)}
          onClick={() => {
            if (busy || !canCancelWorkflow?.(run)) return;
            setBusy(true);
            void cancelWorkflow(client, run, canCancelWorkflow)
              .then((code) => {
                if (!alive.current) return;
                setError(code);
                page.refresh();
                onChanged?.();
              })
              .finally(() => {
                if (alive.current) setBusy(false);
              });
          }}
        >
          {t("Cancel workflow — request stop")}
        </button>
      )}
      <button
        type="button"
        className="ghost"
        onClick={() => {
          page.refresh();
          if (before !== undefined) history.refresh();
          if (detail) result.refresh();
        }}
      >
        {t("Refresh")}
      </button>
    </article>
  );
}

/** Counts only the selected retained page; incomplete assignments are not
 * native crashes, nor successful delivery. */
export function WorkflowAttemptSummary({
  steps,
}: {
  steps: readonly WorkflowStep[];
}) {
  const { t } = useT();
  const count = (status: WorkflowStep["status"]) =>
    steps.filter((s) => s.status === status).length;
  const partial = count("partial"),
    blocked = count("blocked");
  if (!partial && !blocked) return null;
  return (
    <p className="inspector-note">
      {t(
        "Attempts shown: {partial} partial · {blocked} blocked · {failed} failed",
        { partial, blocked, failed: count("failed") },
      )}
      {" · "}
      {t(
        "Partial or blocked assignments preserve work; they are not process failures or delivery approval.",
      )}
    </p>
  );
}

/** A step's one line: its kind, its assignment or name, and its status. A
 * check a recorded deviation set aside ran and failed and stopped gating
 * acceptance: that is said in words, so it never reads as a check that passed. */
export function WorkflowStepSummary({
  run,
  step,
}: {
  run: WorkflowRun;
  step: WorkflowStep;
}) {
  const { t, tx } = useT();
  return (
    <>
      {`${tx(step.kind)} · ${workflowAgentLabel(step.id)} · ${step.model ? `${modelLabel(step.model)} · ` : ""}`}
      <span className={`workflow-status ${step.status}`}>
        {tx(step.status)}
      </span>
      {checkSetAside(run, step) && (
        <span className="workflow-set-aside">
          {t("set aside by a recorded deviation")}
        </span>
      )}
    </>
  );
}

/** Every deviation the run recorded: what could not be met as written, why,
 * what was delivered instead and which declared checks it set aside. */
export function Deviations({ run }: { run: WorkflowRun }) {
  const { t } = useT();
  const deviations = run.deviations ?? [];
  if (!deviations.length) return null;
  return (
    <section
      className="workflow-deviations"
      aria-label={t("Deviations from the agreement")}
    >
      <h3>
        <FiAlertTriangle aria-hidden="true" />
        {t("Deviations from the agreement: {count}", {
          count: deviations.length,
        })}
      </h3>
      <p className="workflow-deviations-note">
        {t(
          "Each is an acceptance item or decision that could not be met as written, with what was delivered instead; the automatic Agent review, not a person, confirms each one.",
        )}
      </p>
      <ol>
        {deviations.map((deviation) => (
          <li key={`${deviation.revision}:${deviation.item}`}>
            <dl>
              <dt>{t("Could not be met")}</dt>
              <dd>{deviation.item}</dd>
              <dt>{t("Why")}</dt>
              <dd>{deviation.reason}</dd>
              <dt>{t("Delivered instead")}</dt>
              <dd>{deviation.delivered}</dd>
              <dt>{t("Checks set aside")}</dt>
              <dd>
                {deviation.waives.length
                  ? deviation.waives.map((name) => (
                      <code key={name}>{name}</code>
                    ))
                  : t("None")}
              </dd>
              <dt>{t("Recorded at")}</dt>
              <dd>
                {t("route revision {revision}", {
                  revision: deviation.revision,
                })}
              </dd>
            </dl>
          </li>
        ))}
      </ol>
    </section>
  );
}

function AssignmentIcon({ state }: { state: AssignmentState }) {
  return state === "running" ? (
    <HalfRingSpinner />
  ) : state === "completed" ? (
    <FiCheckCircle aria-hidden="true" />
  ) : state === "failed" ? (
    <FiXCircle aria-hidden="true" />
  ) : state === "superseded" ? (
    <FiSlash aria-hidden="true" />
  ) : (
    <FiClock aria-hidden="true" />
  );
}
/** What is recorded about an assignment's own worktree, in words. */
function worktreeFacts(artifact: DeliveryArtifact, t: Translator["t"]) {
  return [
    t("own worktree"),
    artifact.applied ? t("integrated") : "",
    artifact.state === "retained" ? t("kept for inspection") : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
/** The assignments of the run's current route and where each stands, each
 * with the listed steps that carry its ID: the agreement's, as plan revisions
 * left them. States come from the run, never from its steps. */
export function AssignmentBoard({
  run,
  steps,
  partial = false,
  onOpen,
}: {
  run: WorkflowRun;
  /** The steps shown: the newest page, or an earlier one being read. */
  steps: readonly WorkflowStep[];
  /** Other step pages exist, so the grouping below is not every step. */
  partial?: boolean;
  onOpen?(step: WorkflowStep): void;
}) {
  const { t, tx } = useT();
  const counts = assignmentCounts(run);
  if (!counts) return null;
  return (
    <section className="workflow-board" aria-label={t("Assignments")}>
      <h3>
        {t("Assignments")}
        <span className="workflow-board-counts">
          {describeCounts(counts, t)}
        </span>
      </h3>
      {partial && (
        <p className="inspector-note">
          {t(
            "Only the steps on this page are grouped below; other pages hold more.",
          )}
        </p>
      )}
      <ul>
        {assignmentRows(run, steps).map(({ task, steps: own, artifact }) => (
          <li className="workflow-task" key={task.id} onPointerMove={highlight}>
            <span className={`workflow-task-state ${task.state}`}>
              <AssignmentIcon state={task.state} />
              {tx(task.state)}
            </span>
            <div className="workflow-task-body">
              <div className="workflow-task-title">
                <span>{task.title}</span>
                <code>{task.id}</code>
              </div>
              {(task.after.length > 0 ||
                artifact ||
                task.revision !== undefined) && (
                <div className="workflow-task-meta">
                  {task.revision !== undefined && (
                    <span className="workflow-task-revised">
                      {t(
                        task.state === "superseded"
                          ? "dropped by route revision {revision}"
                          : "added or rewritten by route revision {revision}",
                        { revision: task.revision },
                      )}
                    </span>
                  )}
                  {task.after.length > 0 && (
                    <span>
                      {t("after {ids}", { ids: task.after.join(", ") })}
                    </span>
                  )}
                  {artifact && (
                    <span className="workflow-task-worktree">
                      {worktreeFacts(artifact, t)}
                    </span>
                  )}
                </div>
              )}
              {artifact?.state === "retained" && (
                <code className="workflow-task-path">{artifact.path}</code>
              )}
              {own.length > 0 && (
                <div className="workflow-task-steps">
                  {own.map((step) =>
                    step.childRunId && onOpen ? (
                      <button
                        type="button"
                        className="ghost"
                        key={step.id}
                        title={t("Open subagent context")}
                        onClick={() => onOpen(step)}
                      >
                        {`${tx(step.kind)} · ${tx(step.status)}`}
                      </button>
                    ) : (
                      <span key={step.id}>
                        {`${tx(step.kind)} · ${tx(step.status)}`}
                      </span>
                    ),
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Only owner-recorded facts; an accepted candidate is not an applied merge. */
export function DeliveryDetails({
  delivery: d,
  status,
}: {
  delivery: DeliveryObservation;
  status: WorkflowRun["status"];
}) {
  const { t, tx } = useT();
  const labels = deliveryLabels(d, status);
  const rows: [string, string][] = [
    [t("Task branch"), d.taskBranch],
    [t("Task worktree"), d.worktreeRoot],
    [
      t("Delivery target"),
      `${d.binding.target.branch} @ ${d.binding.target.head}`,
    ],
    [t("Worktree preparation"), tx(labels.preparation)],
    ...(d.binding.policy !== "task-branch-v1" ||
    d.lastCheckpoint !== undefined ||
    d.checkpointCount !== undefined
      ? [
          [
            t("Last confirmed checkpoint"),
            `${d.lastCheckpoint ?? t(labels.missingCandidate)}${d.checkpointCount ? ` (${d.checkpointCount})` : ""}`,
          ] as [string, string],
        ]
      : []),
    [t("Candidate commit"), d.candidate ?? t(labels.missingCandidate)],
    [
      t("Candidate acceptance"),
      d.acceptance
        ? `${
            // A check a deviation set aside failed: never "checks passed".
            d.acceptance.waived?.length
              ? t(
                  "Accepted with {count} of {total} checks set aside by a recorded deviation; the others and the automatic Agent review passed",
                  {
                    count: d.acceptance.waived.length,
                    total: d.acceptance.checks.length,
                  },
                )
              : d.acceptance.version === 6
                ? d.acceptance.caseCount
                  ? t("{count} named case(s) and repository checks passed", {
                      count: d.acceptance.caseCount,
                    })
                  : t("Required commands and repository checks passed")
                : t("Checks and automatic Agent review passed")
          } · ${d.acceptance.candidate}${
            // Verified once, as part of several deliveries landed together.
            d.acceptance.group
              ? ` · ${t("together with other deliveries, as {tip}", {
                  tip: d.acceptance.group.tip,
                })}`
              : ""
          }`
        : t(labels.missingCandidate),
    ],
    [
      t("Local integration"),
      `${tx(labels.integration)}${d.integration.after ? ` · ${d.integration.after}` : ""}`,
    ],
    // How the branch was moved, once it was; retained runs show the checks
    // they once reran in the target checkout instead.
    ...(d.integration.sync
      ? [
          [
            t("Target branch update"),
            d.integration.sync.worktree
              ? d.integration.sync.backup
                ? t(
                    "Fast-forward in {worktree}; uncommitted changes to {count} files carried over, as they were in {backup}",
                    {
                      worktree: d.integration.sync.worktree,
                      count: d.integration.sync.fused?.length ?? 0,
                      backup: d.integration.sync.backup.ref,
                    },
                  )
                : t("Fast-forward in {worktree}", {
                    worktree: d.integration.sync.worktree,
                  })
              : t("Branch reference only; no worktree had it checked out"),
          ] as [string, string],
        ]
      : []),
    ...(d.postChecks === undefined
      ? []
      : [[t("Post-merge checks"), tx(d.postChecks)] as [string, string]]),
    [t("Worktree cleanup"), tx(labels.cleanup)],
  ];
  return (
    <section
      className="workflow-delivery"
      aria-label={t("Task branch delivery")}
    >
      <dl>
        {rows.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>
              <code>{value}</code>
            </dd>
          </Fragment>
        ))}
      </dl>
      {d.integration.reason && <p>{d.integration.reason}</p>}
      {d.cleanup.reason && <p>{d.cleanup.reason}</p>}
      <p>{t("Policy: keep the task branch; no push or deployment.")}</p>
    </section>
  );
}
