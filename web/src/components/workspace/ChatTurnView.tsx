/* A conversation turn in pi-web-ui's Message composition: a meta line (speaker,
 * model, time) over a body of message text, thinking blocks and tool cards in
 * recorded order, with the reply's action bar in its byline. MIT (c) 2026 xing-shuyin.
 * Cadence: where the session forks, the user's message also carries a version
 * pager; its actions and the pager only choose what is read or where the next
 * message will continue, never send. */
import {
  memo,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  FiAlertTriangle,
  FiChevronLeft,
  FiChevronRight,
  FiCornerDownRight,
  FiCpu,
  FiEdit2,
  FiFileText,
  FiLayers,
  FiSearch,
  FiTerminal,
  FiX,
} from "react-icons/fi";
import { formatCompactDuration } from "../../../../src/compact-duration.ts";
import { modelActivityLabel } from "../../../../src/worker-public.ts";
import { type TurnSource, unsettled } from "../../client/conversation-reader";
import { useT } from "../../i18n/locale";
import { StreamMarkdown } from "../StreamMarkdown";
import { CollapsibleHead } from "../transcript/CollapsibleHead";
import {
  type IndexedStep,
  LEGACY_OMITTED_NOTICE,
  ReadBatchItem,
  StepText,
  ThinkingStep,
  ToolStep,
  toolState,
  turnParts,
} from "./ChatSteps";
import { RequestDiagnostics } from "./chat/RequestDiagnostics";
import { TurnRequestedFiles } from "./chat/TurnRequestedFiles";
import {
  CopyMessageAction,
  MessageAction,
  MessageActions,
} from "./MessageActions";
import { traceGroups } from "./trace-groups";
import { stepActive } from "./turn-source";
import "./trace-groups.css";

const clock = (at: number, locale: string) =>
  new Date(at).toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

function escapeAttrSelector(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
/** The reply's place while the model has said nothing readable yet. Only
 * the spinner is seen; the status word is for readers of the page and the
 * tests that look for it. */
export function WorkingRow({ label }: { label: string }) {
  return (
    <p className="msg-working" role="status">
      <span className="working-spin" aria-hidden="true" />
      <span className="visually-hidden">{label}</span>
    </p>
  );
}

/** Memoized: a settled turn keeps its source, so polling never re-renders it. */
export const ChatTurnView = memo(function ChatTurnView({
  turn,
  onContinue,
  onEdit,
  version = 0,
  versions = 0,
  onVersion,
  off = false,
  reading = false,
  expandedSteps,
  onExpandSteps,
}: {
  turn: TurnSource;
  /** Present when the next message may continue from this turn's end: it only
   * moves the composer's anchor, and that message starts a new branch there. */
  onContinue?(turnId: string): void;
  /** Present when the turn's message may be put back in the composer to be
   * rewritten: sending it starts a branch beside this turn. */
  onEdit?(turnId: string): void;
  /** This message's place (from 1) among the `versions` the session holds of
   * it; a step shows the neighbouring version's branch. */
  version?: number;
  versions?: number;
  onVersion?(turnId: string, step: -1 | 1): void;
  /** Shown, but the message being composed will not have it in its context. */
  off?: boolean;
  /** The transcript reader left follow mode. */
  reading?: boolean;
  /** Only an explicit group disclosure survives a windowed turn's unmount. */
  expandedSteps?: ReadonlySet<string>;
  onExpandSteps?(turnId: string, steps: ReadonlySet<string>): void;
}) {
  const { t, tx, locale } = useT();
  const { header } = turn;
  const { user, replies } = turnParts(turn.steps);
  const [revealedStep, setRevealedStep] = useState<{
    key: string;
    ticket: number;
  } | null>(null);
  const revealTicketRef = useRef(0);
  // A whole-reply copy takes the answer's text parts in recorded order: no tool
  // card, and no failed or incomplete attempt (its own labelled block).
  const answer = replies.filter(
    ({ step }) => step.role === "assistant" && !step.error,
  );
  const live = unsettled(header.status);
  // "After this turn": offered on the turn's last message, once Pi ended it.
  const continueAction = onContinue && header.entry && (
    <MessageAction
      icon={<FiCornerDownRight aria-hidden="true" />}
      label={t("Continue from here")}
      title={t("Continue from here")}
      showLabel
      onClick={() => onContinue(header.id)}
    />
  );
  const editAction = onEdit && !live && (
    <MessageAction
      icon={<FiEdit2 aria-hidden="true" />}
      label={t("Edit and resend")}
      title={t("Edit and resend")}
      onClick={() => onEdit(header.id)}
    />
  );
  const [context, setContext] = useState(false);
  // Readable thinking is a block in the reply; this flag is thinking that
  // could not be read (stored unreadable, or not kept by a workflow capture).
  const { thinking, media, other } = header.omitted;
  const omitted = [
    thinking && t("Thinking that could not be read is not shown."),
    media && t("Media is not kept."),
    other && t("Other content is not kept."),
  ].filter((note) => note !== false);
  const notice = header.notice
    .split("\n")
    .filter((line) => line && line !== LEGACY_OMITTED_NOTICE);
  const { execution } = header;
  // Stable is a read-cache boundary, never evidence of model/tool activity.
  const requestLabel =
    header.status === "running" &&
    !header.retry &&
    modelActivityLabel(header.request, tx);
  const repeating =
    header.status === "running" &&
    !header.retry &&
    !!header.request?.repetition?.continuing;
  const waiting =
    live &&
    !replies.some(
      ({ step }) =>
        stepActive(step) && !(step.role === "thinking" && step.parts === 0),
    );
  const time = header.at > 0 && (
    <time className="msg-time" dateTime={new Date(header.at).toISOString()}>
      {clock(header.at, locale)}
    </time>
  );
  const replied =
    replies.length > 0 ||
    live ||
    omitted.length > 0 ||
    !!header.request?.metrics;
  // Remember steps, not a group's changing bounds. A newly settled call can
  // join two groups without closing a detail or reparenting its focused row.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedHead, setFocusedHead] = useState<string>();
  const replyBody = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState<ReadonlySet<string>>(() => new Set());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const observedRef = useRef<Set<Element>>(new Set());
  const visibleRef = useRef<Set<string>>(new Set());
  // Keep one persistent IntersectionObserver while reading so streaming updates
  // only observe/unobserve changed step nodes instead of recreating the observer.
  useLayoutEffect(() => {
    const body = replyBody.current;
    if (!reading || !body || typeof IntersectionObserver === "undefined") {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedRef.current.clear();
      visibleRef.current.clear();
      setInView((previous) => (previous.size ? new Set() : previous));
      return;
    }
    const observer = new IntersectionObserver(
      (changes) => {
        const visible = visibleRef.current;
        for (const change of changes) {
          const key = (change.target as HTMLElement).dataset.readingStep;
          if (key !== undefined) {
            if (change.isIntersecting) visible.add(key);
            else visible.delete(key);
          }
        }
        setInView((previous) =>
          previous.size === visible.size &&
          [...visible].every((key) => previous.has(key))
            ? previous
            : new Set(visible),
        );
      },
      { root: body.closest(".chat-messages") },
    );
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
      observedRef.current.clear();
      visibleRef.current.clear();
    };
  }, [reading]);
  useLayoutEffect(() => {
    // Settlement can regroup earlier rows without changing the steps.
    void turn.header.status;
    void turn.steps;
    void kept;
    void expandedSteps;
    const body = replyBody.current;
    const observer = observerRef.current;
    if (!reading || !body || !observer) return;
    const nextNodes = new Set<Element>(
      body.querySelectorAll("[data-reading-step]"),
    );
    const currentNodes = observedRef.current;
    let removedVisible = false;
    for (const node of currentNodes) {
      if (!nextNodes.has(node)) {
        observer.unobserve(node);
        currentNodes.delete(node);
        const key = (node as HTMLElement).dataset.readingStep;
        if (key !== undefined && visibleRef.current.delete(key))
          removedVisible = true;
      }
    }
    for (const node of nextNodes) {
      if (!currentNodes.has(node)) {
        currentNodes.add(node);
        observer.observe(node);
      }
    }
    if (removedVisible) {
      const visible = visibleRef.current;
      setInView((previous) =>
        previous.size === visible.size &&
        [...visible].every((key) => previous.has(key))
          ? previous
          : new Set(visible),
      );
    }
  }, [reading, turn.header.status, turn.steps, kept, expandedSteps]);
  const hasLiveAnswer =
    live &&
    replies.some(
      ({ step }) => step.role === "assistant" && step.text.trim() !== "",
    );
  const latestLiveThinkingKey =
    live && !hasLiveAnswer
      ? replies.findLast(
          ({ step }) => step.role === "thinking" && step.parts > 0,
        )?.key
      : undefined;
  const isBatchableRead = (part: IndexedStep) =>
    part.step.role === "tool" &&
    part.step.name === "read" &&
    Boolean(part.step.target) &&
    toolState(turn, part.index) === "ok";
  function renderPart({ step, index, key }: IndexedStep, grouped = false) {
    if (step.role === "thinking" && step.parts === 0) {
      return <ThinkingStep key={key} turn={turn} index={index} step={step} />;
    }
    if (step.role === "tool" || step.role === "thinking") {
      const keep = () =>
        setKept((prior) => (prior.has(key) ? prior : new Set(prior).add(key)));
      return (
        <div
          className="trace-entry"
          data-reading-step={grouped ? undefined : key}
          data-step-key={key}
          key={key}
          onFocusCapture={keep}
          onPointerDownCapture={keep}
          onClickCapture={keep}
        >
          {step.role === "tool" ? (
            <ToolStep
              key={key}
              turn={turn}
              index={index}
              step={step}
              forceOpenTicket={
                revealedStep?.key === key ? revealedStep.ticket : 0
              }
            />
          ) : (
            <ThinkingStep
              key={key}
              turn={turn}
              index={index}
              step={step}
              inlinePreview={
                live && (stepActive(step) || key === latestLiveThinkingKey)
              }
            />
          )}
        </div>
      );
    }
    return (
      <div className="msg-part" key={key}>
        {step.error && (
          <span className="ep-state failed">
            {t("Incomplete model response")}
          </span>
        )}
        <StepText
          turn={turn}
          index={index}
          step={step}
          copy={live || step.error || answer.length !== 1}
          render={(text) => (
            <StreamMarkdown
              text={text}
              streaming={live && step.state === "streaming"}
              projectLinks
              turnCwd={execution?.cwd}
            />
          )}
        />
      </div>
    );
  }
  function renderStepList(parts: readonly IndexedStep[], grouped = false) {
    const nodes: ReactNode[] = [];
    for (let i = 0; i < parts.length; ) {
      if (
        isBatchableRead(parts[i]) &&
        i + 1 < parts.length &&
        isBatchableRead(parts[i + 1])
      ) {
        let j = i + 2;
        while (j < parts.length && isBatchableRead(parts[j])) j++;
        const batch = parts.slice(i, j);
        nodes.push(
          <div className="read-batch" key={`read-batch:${batch[0].key}`}>
            <span className="read-batch-lead">
              <FiFileText aria-hidden="true" />
              <span>Read</span>
            </span>
            <div className="read-batch-pills">
              {batch.map((part) => {
                const keep = () =>
                  setKept((prior) =>
                    prior.has(part.key) ? prior : new Set(prior).add(part.key),
                  );
                return (
                  <div
                    className="trace-entry read-batch-entry"
                    data-reading-step={grouped ? undefined : part.key}
                    data-step-key={part.key}
                    key={part.key}
                    onFocusCapture={keep}
                    onPointerDownCapture={keep}
                    onClickCapture={keep}
                  >
                    <ReadBatchItem
                      turn={turn}
                      index={part.index}
                      step={part.step}
                    />
                  </div>
                );
              })}
            </div>
          </div>,
        );
        i = j;
      } else {
        nodes.push(renderPart(parts[i], grouped));
        i++;
      }
    }
    return nodes;
  }
  const handleLocateStep = useCallback((stepKey: string) => {
    setKept((prior) =>
      prior.has(stepKey) ? prior : new Set(prior).add(stepKey),
    );
    setRevealedStep({
      key: stepKey,
      ticket: ++revealTicketRef.current,
    });
    requestAnimationFrame(() => {
      const el = replyBody.current?.querySelector(
        `[data-step-key="${escapeAttrSelector(stepKey)}"]`,
      );
      el?.scrollIntoView?.({
        block: "nearest",
        behavior: "smooth",
      });
    });
  }, []);
  const timelineEntries = traceGroups(turn, replies);
  const groupedEntries = timelineEntries.filter(
    (entry): entry is Exclude<typeof entry, IndexedStep> => !("step" in entry),
  );
  const allGroupsExpanded =
    groupedEntries.length > 0 &&
    groupedEntries.every(({ members }) =>
      members.some(({ key }) => kept.has(key) || expandedSteps?.has(key)),
    );
  const toggleAllGroups = () => {
    const keys = groupedEntries.flatMap(({ members }) =>
      members.map(({ key }) => key),
    );
    const update = (prior?: ReadonlySet<string>) => {
      const next = new Set(prior);
      for (const key of keys) {
        if (allGroupsExpanded) next.delete(key);
        else next.add(key);
      }
      return next;
    };
    if (onExpandSteps)
      onExpandSteps(turn.renderId ?? header.id, update(expandedSteps));
    if (!onExpandSteps || allGroupsExpanded) setKept(update);
    if (allGroupsExpanded) setInView(update);
  };
  const toggleAllStepsAction = groupedEntries.length > 1 && (
    <MessageAction
      icon={<FiLayers aria-hidden="true" />}
      label={t(allGroupsExpanded ? "Collapse all steps" : "Expand all steps")}
      showLabel
      onClick={toggleAllGroups}
    />
  );
  const timeline: ReactNode[] = [];
  for (let i = 0; i < timelineEntries.length; ) {
    const entry = timelineEntries[i];
    if ("step" in entry) {
      let j = i + 1;
      while (j < timelineEntries.length && "step" in timelineEntries[j]) j++;
      timeline.push(
        ...renderStepList(timelineEntries.slice(i, j) as IndexedStep[]),
      );
      i = j;
      continue;
    }
    i++;
    const { members, count, errors } = entry;
    const open = members.some(
      ({ key }) => kept.has(key) || expandedSteps?.has(key),
    );
    if (!open && reading && members.some(({ key }) => inView.has(key))) {
      timeline.push(...renderStepList(members));
      continue;
    }
    const results = members.filter(({ step }) => step.role === "tool").length;
    const activity = [
      entry.reads && t("Reads {count}", { count: entry.reads }),
      entry.searches && t("Searches {count}", { count: entry.searches }),
      entry.commands && t("Commands {count}", { count: entry.commands }),
      errors > 0 && `${t("Tool error recorded")}: ${errors}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const breakdown = [
      results > errors && `${t("Tool result recorded")}: ${results - errors}`,
      errors > 0 && `${t("Tool error recorded")}: ${errors}`,
      count > results && `${t("Thinking")}: ${count - results}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const anchor = members.find(({ key }) => key === focusedHead) ?? members[0];
    const summary = t(
      errors ? "Process steps: {count}" : "{count} steps completed",
      { count },
    );
    const label = `${summary} · ${t(open ? "Hide steps" : "Show steps")}`;
    timeline.push(
      <div
        className="trace-summary"
        key={`summary:${anchor.key}`}
        onFocusCapture={() => setFocusedHead(anchor.key)}
        onBlurCapture={() => setFocusedHead(undefined)}
      >
        <CollapsibleHead
          open={open}
          onToggle={() => {
            const toggle = (prior?: ReadonlySet<string>) => {
              const next = new Set(prior);
              for (const { key } of members) {
                if (open) next.delete(key);
                else next.add(key);
              }
              return next;
            };
            if (onExpandSteps)
              onExpandSteps(turn.renderId ?? header.id, toggle(expandedSteps));
            // Without windowing the choice is local too. Collapse always
            // releases member interaction/visibility holds in this group.
            if (!onExpandSteps || open) setKept(toggle);
            if (open) setInView(toggle);
          }}
          headClassName="trace-group-head"
          titleText={breakdown}
          icon={<FiLayers aria-hidden="true" />}
        >
          <span className="trace-icon-cluster" aria-hidden="true">
            {entry.thinking > 0 && <FiCpu />}
            {entry.searches > 0 && <FiSearch />}
            {entry.reads > 0 && <FiFileText />}
            {entry.commands > 0 && <FiTerminal />}
            {errors > 0 && (
              <span className="trace-err-badge">
                <FiX />
                {errors}
              </span>
            )}
            <span className="trace-cluster-count">+{count}</span>
          </span>
          <span className="trace-label-text">{label}</span>
          {activity && <span className="trace-counts"> · {activity}</span>}
        </CollapsibleHead>
      </div>,
      ...(open ? renderStepList(members, true) : []),
    );
  }
  return (
    <section
      className={off ? "chat-turn off-branch" : "chat-turn"}
      aria-label={
        off
          ? t("Conversation turn, not in the new message's context")
          : t("Conversation turn")
      }
    >
      {user.map(({ step, index, key }, position) => {
        const copyable = step.text.trim() !== "";
        const edit = position === 0 && editAction;
        // Without a reply the user's message is the turn's last.
        const branch =
          !replied && position === user.length - 1 && continueAction;
        return (
          <article className="msg msg-user" key={key}>
            <div className="msg-meta">
              <span className="msg-role">{t("You")}</span>
              {time}
              {position === 0 && versions > 1 && (
                // biome-ignore lint/a11y/useSemanticElements: a compact pager in a meta line, not a form fieldset
                <span
                  className="msg-versions"
                  role="group"
                  aria-label={t("Version {index} of {count}", {
                    index: version,
                    count: versions,
                  })}
                >
                  <button
                    type="button"
                    className="msg-version-step"
                    aria-label={t("Previous version")}
                    title={t("Previous version")}
                    disabled={!onVersion || version <= 1}
                    onClick={() => onVersion?.(header.id, -1)}
                  >
                    <FiChevronLeft aria-hidden="true" />
                  </button>
                  <span className="msg-version-count" aria-hidden="true">
                    {version}/{versions}
                  </span>
                  <button
                    type="button"
                    className="msg-version-step"
                    aria-label={t("Next version")}
                    title={t("Next version")}
                    disabled={!onVersion || version >= versions}
                    onClick={() => onVersion?.(header.id, 1)}
                  >
                    <FiChevronRight aria-hidden="true" />
                  </button>
                </span>
              )}
            </div>
            <div className="msg-body">
              <StepText turn={turn} index={index} step={step} copy={false} />
            </div>
            {/* An image-only message with no action offered has no bar. */}
            {(copyable || edit || branch) && (
              <MessageActions label={t("Message actions")}>
                {edit}
                {copyable && (
                  <CopyMessageAction
                    turn={turn}
                    parts={[{ step, index, key }]}
                  />
                )}
                {branch}
              </MessageActions>
            )}
          </article>
        );
      })}
      {replied && (
        <article className="msg msg-assistant">
          <div className="msg-meta">
            <span className="msg-role">Cadence</span>
            {execution && (
              <button
                type="button"
                className="msg-model"
                aria-expanded={context}
                title={t("Context fixed when the reply started:")}
                onClick={() => setContext((shown) => !shown)}
              >
                {execution.model
                  ? `${execution.model.provider}/${execution.model.model}`
                  : t("No model")}
              </button>
            )}
            {user.length === 0 && time}
            {typeof header.firstTokenMs === "number" &&
              header.firstTokenMs > 15_000 && (
                <span
                  className="msg-first-token"
                  title={t("Time to first token")}
                >
                  <FiAlertTriangle aria-hidden="true" />
                  {t("first token after {duration}", {
                    duration: formatCompactDuration(header.firstTokenMs),
                  })}
                </span>
              )}
            {!live &&
              (answer.length > 0 || continueAction || toggleAllStepsAction) && (
                <MessageActions label={t("Message actions")}>
                  {toggleAllStepsAction}
                  {answer.length > 0 && (
                    <CopyMessageAction turn={turn} parts={answer} />
                  )}
                  {continueAction}
                </MessageActions>
              )}
          </div>
          {execution && context && (
            <p className="msg-context">
              {t("Context fixed when the reply started:")}{" "}
              <code>{execution.cwd}</code>
              {" · "}
              {execution.model
                ? `${execution.model.provider}/${execution.model.model} · ${execution.model.thinking}`
                : t("No model")}
            </p>
          )}
          {header.request?.metrics && (
            <RequestDiagnostics
              request={header.request}
              live={header.status === "running"}
            />
          )}
          <div className="msg-body" ref={replyBody}>
            {timeline}
            <TurnRequestedFiles
              replies={replies}
              executionCwd={execution?.cwd}
              onLocateStep={handleLocateStep}
            />
            {waiting && (
              <WorkingRow
                label={
                  (!repeating && requestLabel) ||
                  (header.status === "running"
                    ? t("Working…")
                    : tx(header.status))
                }
              />
            )}
            {omitted.map((note) => (
              <p className="msg-omitted" key={note}>
                {note}
              </p>
            ))}
          </div>
        </article>
      )}
      {requestLabel &&
        (repeating ? (
          <p className="inspector-note chat-turn-retry" role="status">
            {requestLabel}
          </p>
        ) : !waiting ? (
          <span className="visually-hidden" role="status">
            {requestLabel}
          </span>
        ) : null)}
      {header.status === "running" && header.retry && (
        <p className="inspector-note chat-turn-retry" role="status">
          {header.retry.phase === "waiting"
            ? t(
                "Connection interrupted; retrying in {seconds}s ({attempt}/{maxAttempts})",
                {
                  attempt: header.retry.attempt,
                  maxAttempts: header.retry.maxAttempts,
                  seconds: Math.ceil(header.retry.delayMs / 1000),
                },
              )
            : t("Retrying ({attempt}/{maxAttempts})…", {
                attempt: header.retry.attempt,
                maxAttempts: header.retry.maxAttempts,
              })}
          {header.retry.reason && ` · ${header.retry.reason}`}
        </p>
      )}
      {header.status === "failed" &&
        /context_length_exceeded|maximum context length|context (?:window|length) (?:has been )?exceeded|exceeds? (?:the )?(?:model['’]s )?context window|prompt is too long/i.test(
          header.notice,
        ) && (
          <p className="inspector-note chat-turn-notice">
            {t("Message exceeds model context window.")}
          </p>
        )}
      {notice.length > 0 && (
        <p className="inspector-note chat-turn-notice">
          {notice.map((line) => tx(line)).join("\n")}
        </p>
      )}
      {!live && header.status !== "completed" && (
        <p className={`ep-state ${header.status}`}>{tx(header.status)}</p>
      )}
    </section>
  );
});
