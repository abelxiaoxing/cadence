import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FiArrowDown, FiCpu, FiSquare } from "react-icons/fi";
import { modelLabel } from "../../../../src/service/contracts/models.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import type { WorkbenchStreamClient } from "../../client/observer";
import { useWorkbench } from "../../client/use-workbench";
import { useWorkspaceGit } from "../../client/use-workspace-git";
import { lastSegment } from "../../client/user-files";
import { describeError, useT } from "../../i18n/locale";
import { ConversationTitle } from "../../layout/ConversationTitle";
import { workflowAgentLabel } from "../../navigation/workflow-assignments";
import {
  followResize,
  useActiveScrollRelease,
  useFollowResize,
} from "../../transcript/use-lazy-window";
import { Markdown } from "../rich/Markdown";
import type { WorkflowAgent } from "./AgentDock";
import { ChatTurnView } from "./ChatTurnView";
import { ReadOnlyAgentComposer } from "./ReadOnlyAgentComposer";
import { RetainedStepResult } from "./RetainedStepResult";
import { recordedTurn } from "./turn-source";
import { assignStepsToWaves } from "./workflow/epic-projections";
import { MemberIcon } from "./workflow/SubagentTelemetry";
import { WorkerFailure } from "./workflow/WorkerFailure";
import {
  type CanCancelWorkflow,
  useWorkflowStop,
  workflowLive,
} from "./workflow/workflow-helpers";
import { memberSurface, subagentMembers } from "./workflow/workflow-telemetry";

// One lazy entry keeps both record readers inside the audited overlays chunk.
export { WorkflowCard } from "./workflow/WorkflowCard";

const LIVE = ["queued", "running"];

interface AgentViewProps {
  client: ServiceClient;
  reader?: import("../../client/workflow-observation").RunReader;
  viewer?: import("./chat/types").ViewerTicket;
  workbenchStream?: WorkbenchStreamClient;
  mobile?: boolean;
  canCancelWorkflow?: CanCancelWorkflow;
  agent: WorkflowAgent;
  backLabel: string;
  onBack(): void;
  onOpenAgent(agent: WorkflowAgent): void;
}

const ESC_BLOCKING_OVERLAYS =
  'dialog[open], [role="dialog"][aria-modal="true"]:not([hidden]), [role="menu"], .ctx-menu, .file-preview-layer, details.more-menu[open], .panel-drawer.open, .mobile-details-sheet.open';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

/** Navigation retires the old polling, expanded detail and scroll lifetime. */
export function WorkflowAgentView(props: AgentViewProps) {
  const binding = useRef({
    client: props.reader ?? props.client,
    generation: 0,
  });
  const restoreFocusStep = useRef<string | null>(null);
  if (binding.current.client !== (props.reader ?? props.client))
    binding.current = {
      client: props.reader ?? props.client,
      generation: binding.current.generation + 1,
    };
  return (
    <AgentView
      key={`${binding.current.generation}:${props.agent.runId}:${props.agent.stepId}`}
      restoreFocusStep={restoreFocusStep}
      {...props}
    />
  );
}

/** Full transcript for one explicitly selected subagent. */
function AgentView({
  client,
  reader = client,
  workbenchStream,
  mobile,
  agent,
  backLabel,
  onBack,
  onOpenAgent,
  canCancelWorkflow,
  restoreFocusStep,
}: AgentViewProps & { restoreFocusStep: RefObject<string | null> }) {
  const translator = useT();
  const { t, tx } = translator;
  const streamConnected = !!workbenchStream?.connected;

  const page = useWorkbench(
    reader,
    { kind: "workflow", id: agent.runId },
    1000,
  );
  const run =
    page.value?.kind === "workflow" && page.value.response.type === "run"
      ? page.value.response.run
      : null;
  const step = run?.steps.find((s) => s.id === agent.stepId);
  const waveGroups = useMemo(() => {
    if (!run?.epic || run.epic.totalWaves <= 1) return null;
    const stepWaves = assignStepsToWaves(run, run.steps);
    const loadedByStep = new Map<string, (typeof run.steps)[number]>();
    for (const s of run.steps) if (s.childRunId) loadedByStep.set(s.id, s);
    const groups: {
      waveIndex: number;
      label: string;
      steps: (typeof run.steps)[number][];
    }[] = [];
    for (const wave of run.epic.waves) {
      const seen = new Set<string>();
      const waveSteps: (typeof run.steps)[number][] = [];
      for (const a of wave.agents ?? []) {
        if (seen.has(a.stepId)) continue;
        seen.add(a.stepId);
        waveSteps.push(
          loadedByStep.get(a.stepId) ?? {
            id: a.stepId,
            waveIndex: wave.index,
            childRunId: a.childRunId,
            kind: a.kind,
            status: a.status,
            text: "",
            exitCode: null,
            truncated: false,
          },
        );
      }
      for (const s of run.steps) {
        if (
          s.childRunId &&
          stepWaves.get(s.id) === wave.index &&
          !seen.has(s.id)
        ) {
          seen.add(s.id);
          waveSteps.push(s);
        }
      }
      if (waveSteps.length > 0) {
        groups.push({
          waveIndex: wave.index,
          label: wave.milestoneIds[0] ?? `W${wave.index + 1}`,
          steps: waveSteps,
        });
      }
    }
    return groups.length > 0 ? groups : null;
  }, [run]);
  const ownerWaveIndex = useMemo(() => {
    if (!waveGroups) return null;
    const found = waveGroups.find((g) =>
      g.steps.some((s) => s.id === agent.stepId),
    );
    return (
      found?.waveIndex ?? waveGroups[waveGroups.length - 1]?.waveIndex ?? null
    );
  }, [waveGroups, agent.stepId]);
  const [selectedWave, setSelectedWave] = useState<number | null>(null);
  const activeWaveIndex = selectedWave ?? ownerWaveIndex;
  const siblingSteps = useMemo(() => {
    if (waveGroups && activeWaveIndex !== null) {
      return (
        waveGroups.find((g) => g.waveIndex === activeWaveIndex)?.steps ?? []
      );
    }
    return (run?.steps ?? []).filter((s) => Boolean(s.childRunId));
  }, [run?.steps, waveGroups, activeWaveIndex]);
  const totalSiblingCount = useMemo(
    () =>
      waveGroups
        ? waveGroups.reduce((sum, g) => sum + g.steps.length, 0)
        : siblingSteps.length,
    [waveGroups, siblingSteps.length],
  );
  const siblingMembers = useMemo(() => {
    const map = new Map<string, ReturnType<typeof subagentMembers>[number]>();
    if (!run) return map;
    for (const member of subagentMembers([run], translator))
      map.set(member.step.id, member);
    return map;
  }, [run, translator]);
  const siblingsNavRef = useRef<HTMLElement>(null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        isEditableElement(event.target)
      )
        return;
      if (document.querySelector(ESC_BLOCKING_OVERLAYS)) return;
      event.preventDefault();
      event.stopPropagation();
      onBackRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (siblingSteps.length < 2 || restoreFocusStep.current !== agent.stepId)
      return;
    const nav = siblingsNavRef.current;
    if (!nav) return;
    const targetBtn = Array.from(
      nav.querySelectorAll<HTMLButtonElement>("button[data-sibling-step]"),
    ).find((btn) => btn.dataset.siblingStep === agent.stepId);
    if (!targetBtn) return;
    restoreFocusStep.current = null;
    targetBtn.focus({ preventScroll: true });
  }, [agent.stepId, siblingSteps, restoreFocusStep]);
  const archived = Boolean(run && !step && (run.stepsBefore ?? 0) > 0);
  const live =
    !!run && LIVE.includes(run.status) && !!step && LIVE.includes(step.status);
  const liveInterval = streamConnected ? 30000 : 1000;
  const transcript = useWorkbench(
    reader,
    !run || step?.childRunId || archived
      ? { kind: "workflow-transcript", id: agent.runId, stepId: agent.stepId }
      : null,
    live || !run ? liveInterval : 0,
  );
  const recorded =
    transcript.value?.kind === "workflow-transcript"
      ? transcript.value.turn
      : null;
  // An archive selection never retires the live observation. Page numbers
  // are immutable, not relative offsets into the current rolling window.
  const [selected, setSelected] = useState<number>();
  const pages = recorded?.transcript?.pages ?? 0;
  const omitted = recorded?.transcript?.omitted ?? 0;
  const current =
    selected && selected > omitted && selected <= pages ? selected : undefined;
  const history = useWorkbench(
    reader,
    current
      ? {
          kind: "workflow-transcript",
          id: agent.runId,
          stepId: agent.stepId,
          page: current,
        }
      : null,
  );
  const visible =
    current === undefined
      ? recorded
      : history.value?.kind === "workflow-transcript" &&
          history.value.turn?.transcript?.page === current
        ? history.value.turn
        : null;
  const turn = useMemo(
    () => (visible ? recordedTurn(visible) : null),
    [visible],
  );
  const [detail, setDetail] = useState(false);
  const { busy: stopBusy, stop } = useWorkflowStop(
    client,
    run,
    canCancelWorkflow,
    () => page.refresh(),
  );
  const git = useWorkspaceGit(
    client,
    mobile ? null : (run?.execution?.version.conversation ?? null),
  );
  const result = useWorkbench(
    reader,
    detail
      ? { kind: "workflow-detail", id: agent.runId, stepId: agent.stepId }
      : null,
    // Changing to zero performs one final read, including failure/cancellation.
    detail && live ? liveInterval : 0,
  );
  const transcriptNudge = transcript.nudge;
  const resultNudge = result.nudge;
  useEffect(() => {
    if (!workbenchStream) return;
    return workbenchStream.onEvent((event) => {
      if (event.kind !== "workbench-dirty") return;
      const matchesRun = !event.runId || event.runId === agent.runId;
      const matchesStep = !event.stepId || event.stepId === agent.stepId;
      if (!matchesRun || !matchesStep) return;
      if (
        event.topics.includes("workflow-transcript") ||
        event.topics.includes("workflow-active")
      ) {
        transcriptNudge();
        if (detail) resultNudge();
      }
    });
  }, [
    workbenchStream,
    agent.runId,
    agent.stepId,
    detail,
    transcriptNudge,
    resultNudge,
  ]);
  const scroll = useRef<HTMLDivElement>(null),
    stick = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const lastTop = useRef(0);
  const started = useRef(false);
  useLayoutEffect(() => {
    if (!started.current && run) {
      started.current = true;
      stick.current = live;
      if (scroll.current)
        scroll.current.scrollTop = stick.current
          ? scroll.current.scrollHeight
          : 0;
      lastTop.current = scroll.current?.scrollTop ?? 0;
    }
    if (run && !live) stick.current = false;
  }, [run, live]);
  // A fresh retained read can replace same-size text; it is not a resize.
  useFollowResize(scroll, body, stick, false);
  useActiveScrollRelease(scroll, false, () => {
    if (!stick.current) return;
    stick.current = false;
    setAway(true);
  });
  const stopControl =
    run && workflowLive(run) && canCancelWorkflow?.(run) ? (
      <button
        type="button"
        className={
          mobile ? "ghost workflow-line-stop" : "danger readonly-composer-stop"
        }
        aria-label={t("Cancel workflow — request stop")}
        title={t("Cancel workflow — request stop")}
        disabled={stopBusy}
        onClick={stop}
      >
        <FiSquare aria-hidden="true" />
        {mobile && t("Stop")}
      </button>
    ) : undefined;
  return (
    <section
      className="chat-workspace workflow-agent"
      aria-label={t("Subagent context")}
    >
      {!mobile && (
        <ConversationTitle>
          <div className="conversation-header">
            <div className="conversation-heading">
              <button type="button" className="ghost" onClick={onBack}>
                {backLabel}
              </button>
              <FiCpu aria-hidden="true" />
              <h2 title={agent.stepId}>
                {step
                  ? `${tx(step.kind)} · ${agent.label}${step.model ? ` · ${modelLabel(step.model)}` : ""}`
                  : agent.label}
              </h2>
              <span className="conversation-badge">{t("Subagent")}</span>
            </div>
            {(step ?? run) && (
              <span className={`ep-state ${(step ?? run)?.status}`}>
                {tx((step ?? run)?.status ?? "")}
              </span>
            )}
          </div>
        </ConversationTitle>
      )}
      <div
        className="chat-messages"
        ref={scroll}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el.clientHeight === 0) return;
          const atBottom =
            el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          // Only upward movement (or wheel/touch release) leaves follow mode;
          // only explicit downward scrolling back into the bottom zone re-engages.
          if (stick.current) {
            if (el.scrollTop < lastTop.current && !atBottom) {
              stick.current = false;
              setAway(true);
            }
          } else if (
            live &&
            !current &&
            el.scrollTop > lastTop.current &&
            atBottom
          ) {
            stick.current = true;
            setAway(false);
          }
          lastTop.current = el.scrollTop;
        }}
      >
        <div ref={body}>
          {page.error && (
            <p role="alert" className="banner-notice">
              {describeError(t, page.error)}
            </p>
          )}
          {run && totalSiblingCount > 1 && (
            <div className="workflow-agent-nav">
              {waveGroups && waveGroups.length > 1 && (
                <nav
                  className="workflow-agent-waves"
                  aria-label={t("Epic waves")}
                >
                  {waveGroups.map((group) => {
                    const active = group.waveIndex === activeWaveIndex;
                    return (
                      <button
                        key={group.waveIndex}
                        type="button"
                        className={`ghost workflow-agent-wave-tab${active ? " active" : ""}`}
                        aria-pressed={active}
                        onClick={() => setSelectedWave(group.waveIndex)}
                      >
                        {`W${group.waveIndex + 1} · ${group.label} (${group.steps.length})`}
                      </button>
                    );
                  })}
                </nav>
              )}
              <nav
                ref={siblingsNavRef}
                className="workflow-agent-siblings"
                aria-label={t("Subagents in this run")}
              >
                {siblingSteps.map((sibling) => {
                  const label = workflowAgentLabel(sibling.id);
                  const currentSibling = sibling.id === agent.stepId;
                  const member = siblingMembers.get(sibling.id);
                  return (
                    <button
                      type="button"
                      key={sibling.id}
                      data-sibling-step={sibling.id}
                      className={`ghost workflow-agent-sibling${currentSibling ? " active" : ""}`}
                      aria-current={currentSibling ? "page" : undefined}
                      title={
                        member
                          ? [
                              member.label,
                              member.activity,
                              member.model,
                              member.context &&
                                `${member.context} · ${member.percent}%`,
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          : undefined
                      }
                      {...(member ? memberSurface(member) : {})}
                      onClick={() => {
                        if (currentSibling) return;
                        restoreFocusStep.current = sibling.id;
                        onOpenAgent({
                          runId: run.id,
                          stepId: sibling.id,
                          label,
                        });
                      }}
                    >
                      {member ? (
                        <MemberIcon member={member} />
                      ) : (
                        <span
                          className={`agent-dot ${sibling.status}`}
                          aria-hidden="true"
                        />
                      )}
                      <span>{`${tx(sibling.kind)} · ${label}`}</span>
                      {member?.percent !== undefined && (
                        <span className="deck-percent">{member.percent}%</span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>
          )}
          {mobile && (
            <div className="workflow-agent-mobile-meta">
              <span>{t("Subagent read-only view")}</span>
              {step && (
                <span className={`ep-state ${step.status}`}>
                  {tx(step.status)}
                </span>
              )}
              {step?.model && <span>{modelLabel(step.model)}</span>}
              {stopControl}
            </div>
          )}
          {run && (
            <p className="inspector-note workflow-agent-goal">
              {t("Workflow")}: {run.goal} ·{" "}
              {run.status !== "paused" && `${tx(run.phase)} · `}
              {tx(run.status)}
            </p>
          )}
          {transcript.error && (
            <p role="alert">{describeError(t, transcript.error)}</p>
          )}
          {pages > 0 && (
            <nav aria-label={t("Earlier agent activity")}>
              <button
                type="button"
                className="ghost"
                disabled={(current ?? pages + 1) <= omitted + 1}
                onClick={() => {
                  stick.current = false;
                  setSelected((current ?? pages + 1) - 1);
                }}
              >
                {t("Earlier agent activity")}
              </button>
              {current !== undefined && (
                <>
                  <span>
                    {current} / {pages}
                  </span>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() =>
                      setSelected(current === pages ? undefined : current + 1)
                    }
                  >
                    {t("Next page")}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      setSelected(undefined);
                      stick.current = live;
                    }}
                  >
                    {t("Latest messages")}
                  </button>
                </>
              )}
              {omitted > 0 && (
                <p className="inspector-note">
                  {t("Older activity is no longer retained.")}
                </p>
              )}
              {current && history.error && (
                <p role="alert">{describeError(t, history.error)}</p>
              )}
            </nav>
          )}
          {turn ? (
            <ChatTurnView
              key={current ?? "latest"}
              turn={turn}
              reading={away || !!current}
            />
          ) : (
            <p className="inspector-note">{t("No transcript yet.")}</p>
          )}
          {(step || archived) && (
            <section
              className="workflow-agent-result"
              aria-label={t("Step result")}
            >
              <h3>{t("Step result")}</h3>
              {step?.workerFailure && <WorkerFailure step={step} />}
              {step && step.exitCode !== null && (
                <p>
                  {t("Exit code")}: {step.exitCode}
                </p>
              )}
              {step ? (
                step.text ? (
                  <Markdown
                    text={step.text}
                    projectLinks
                    turnCwd={run?.execution?.cwd}
                  />
                ) : (
                  !step.workerFailure && (
                    <p className="inspector-note">{t("No result yet.")}</p>
                  )
                )
              ) : null}
              {step?.truncated && <p>{t("Preview is truncated.")}</p>}
              <button
                type="button"
                className="ghost"
                aria-expanded={detail}
                onClick={() => setDetail((shown) => !shown)}
              >
                {t("Read recorded step result")}
              </button>
              {detail && result.value?.kind === "file" && (
                <RetainedStepResult file={result.value} />
              )}
              {detail && result.error && (
                <p role="alert">{describeError(t, result.error)}</p>
              )}
            </section>
          )}
        </div>
      </div>
      {away && !current && (
        <button
          type="button"
          className="scroll-bottom"
          onClick={() => {
            stick.current = true;
            followResize(scroll.current, true);
            lastTop.current = scroll.current?.scrollTop ?? 0;
            setAway(false);
          }}
        >
          <FiArrowDown aria-hidden="true" />
          {t("Latest messages")}
        </button>
      )}
      {!mobile && (
        <ReadOnlyAgentComposer
          label={agent.label}
          model={step?.model ? modelLabel(step.model) : undefined}
          folderName={
            run?.execution?.cwd ? lastSegment(run.execution.cwd) : undefined
          }
          folderTitle={run?.execution?.cwd}
          git={git}
          costUsd={step?.live?.costUsd}
          context={
            step?.live
              ? {
                  tokens: step.live.contextTokens,
                  window: step.live.contextWindow,
                }
              : undefined
          }
          stop={stopControl}
        />
      )}
    </section>
  );
}
