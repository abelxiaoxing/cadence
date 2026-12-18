/* A conversation turn in pi-web-ui's Message composition: a meta line (speaker,
 * model, time) over a body of message text, thinking blocks and tool cards in
 * recorded order, with the reply's action bar in its byline. MIT (c) 2026 xing-shuyin.
 * Cadence: where the session forks, the user's message also carries a version
 * pager; its actions and the pager only choose what is read or where the next
 * message will continue, never send. */
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  FiChevronDown,
  FiChevronLeft,
  FiChevronRight,
  FiCornerDownRight,
  FiEdit2,
  FiFileText,
  FiLayers,
} from "react-icons/fi";
import { modelActivityLabel } from "../../../../src/worker-public.ts";
import { type TurnSource, unsettled } from "../../client/conversation-reader";
import { useT } from "../../i18n/locale";
import { StreamMarkdown } from "../StreamMarkdown";
import { CollapsibleHead } from "../transcript/CollapsibleHead";
import {
  type IndexedStep,
  LEGACY_OMITTED_NOTICE,
  StepText,
  ThinkingStep,
  ToolStep,
  turnParts,
} from "./ChatSteps";
import type { SearchRevealTarget } from "./chat/types";
import {
  resolvePreviewTarget,
  useFilePreviewLink,
} from "./file-preview-context";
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
  searchReveal,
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
  /** Non-null ONLY for the single turn matching the active search hit. */
  searchReveal?: SearchRevealTarget;
}) {
  const { t, tx, locale } = useT();
  const previewLink = useFilePreviewLink();
  const { header } = turn;
  const { user, replies } = turnParts(turn.steps);
  const [filesOpen, setFilesOpen] = useState(false);
  const [revealedStepKey, setRevealedStepKey] = useState<string | null>(null);
  // Zero-fetch aggregation of recorded edit/write targets in this turn.
  const requestedFiles = (() => {
    const byPath = new Map<
      string,
      {
        path: string;
        writes: number;
        edits: number;
        failed: boolean;
        stepKey: string;
      }
    >();
    for (const { step, key } of replies) {
      if (
        step.role !== "tool" ||
        (step.name !== "edit" && step.name !== "write")
      )
        continue;
      const target = step.target.trim();
      if (!target) continue;
      const existing = byPath.get(target);
      const errored = Boolean(step.error || step.state === "failed");
      if (existing) {
        if (step.name === "write") existing.writes++;
        else existing.edits++;
        if (errored) existing.failed = true;
        existing.stepKey = key;
      } else {
        byPath.set(target, {
          path: target,
          writes: step.name === "write" ? 1 : 0,
          edits: step.name === "edit" ? 1 : 0,
          failed: errored,
          stepKey: key,
        });
      }
    }
    return [...byPath.values()];
  })();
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
      title={t(
        "Send the next message from the end of this turn. It starts a new path there; later turns stay on their own path and nothing is deleted.",
      )}
      showLabel
      onClick={() => onContinue(header.id)}
    />
  );
  const editAction = onEdit && !live && (
    <MessageAction
      icon={<FiEdit2 aria-hidden="true" />}
      label={t("Edit and resend")}
      title={t(
        "Put this message back in the composer. Sending it starts a new path beside this one; nothing is deleted.",
      )}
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
  const waiting =
    live && !requestLabel && !replies.some(({ step }) => stepActive(step));
  const time = header.at > 0 && (
    <time className="msg-time" dateTime={new Date(header.at).toISOString()}>
      {clock(header.at, locale)}
    </time>
  );
  const replied = replies.length > 0 || live || omitted.length > 0;
  // Remember steps, not a group's changing bounds. A newly settled call can
  // join two groups without closing a detail or reparenting its focused row.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedHead, setFocusedHead] = useState<string>();
  const replyBody = useRef<HTMLDivElement>(null);
  const turnSectionRef = useRef<HTMLElement>(null);
  // Expand matching folded trace/tool step when an in-chat search jumps here.
  useEffect(() => {
    if (!searchReveal) return;
    const q = searchReveal.query.toLowerCase();
    let targetKey: string | null = null;
    if (searchReveal.role === "tool" || searchReveal.role === "thinking") {
      const match =
        replies.find(
          ({ step }) =>
            step.role === searchReveal.role &&
            (!searchReveal.toolName || step.name === searchReveal.toolName) &&
            (step.text.toLowerCase().includes(q) ||
              step.target.toLowerCase().includes(q)),
        ) ??
        replies.find(
          ({ step }) =>
            step.role === searchReveal.role &&
            (!searchReveal.toolName || step.name === searchReveal.toolName),
        );
      if (match) {
        targetKey = match.key;
        setKept((prior) =>
          prior.has(match.key) ? prior : new Set(prior).add(match.key),
        );
        setRevealedStepKey(match.key);
      }
    }
    const timer = setTimeout(() => {
      const el =
        (targetKey
          ? replyBody.current?.querySelector(
              `[data-step-key="${escapeAttrSelector(targetKey)}"]`,
            )
          : null) ?? turnSectionRef.current;
      el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }, 60);
    return () => clearTimeout(timer);
  }, [searchReveal, replies]);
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
  function renderPart({ step, index, key }: IndexedStep, grouped = false) {
    if (step.role === "tool" || step.role === "thinking") {
      const keep = () =>
        setKept((prior) => (prior.has(key) ? prior : new Set(prior).add(key)));
      const Step = step.role === "tool" ? ToolStep : ThinkingStep;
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
          <Step
            key={key}
            turn={turn}
            index={index}
            step={step}
            forceOpen={revealedStepKey === key}
          />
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
            />
          )}
        />
      </div>
    );
  }
  const timeline = traceGroups(turn, replies).flatMap((entry) => {
    if ("step" in entry) return [renderPart(entry)];
    const { members, count, errors } = entry;
    const open = members.some(
      ({ key }) => kept.has(key) || expandedSteps?.has(key),
    );
    if (!open && reading && members.some(({ key }) => inView.has(key)))
      return members.map((part) => renderPart(part));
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
      count > results && `${t("Thinking activity ended")}: ${count - results}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const anchor = members.find(({ key }) => key === focusedHead) ?? members[0];
    const summary = t(
      errors ? "Process steps: {count}" : "{count} steps completed",
      { count },
    );
    const label = `${summary} · ${t(open ? "Hide steps" : "Show steps")}`;
    return [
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
          {label}
          {activity && <span className="trace-counts"> · {activity}</span>}
        </CollapsibleHead>
      </div>,
      ...(open ? members.map((part) => renderPart(part, true)) : []),
    ];
  });
  return (
    <section
      ref={turnSectionRef}
      className={`${off ? "chat-turn off-branch" : "chat-turn"}${searchReveal ? " search-hit-turn" : ""}`}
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
            {!live && (answer.length > 0 || continueAction) && (
              <MessageActions label={t("Message actions")}>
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
          <div className="msg-body" ref={replyBody}>
            {timeline}
            {requestedFiles.length > 0 && (
              <div className="turn-files-summary">
                <button
                  type="button"
                  className="turn-files-toggle"
                  aria-expanded={filesOpen}
                  onClick={() => setFilesOpen((shown) => !shown)}
                >
                  {filesOpen ? (
                    <FiChevronDown aria-hidden="true" />
                  ) : (
                    <FiChevronRight aria-hidden="true" />
                  )}
                  <FiFileText aria-hidden="true" />
                  <span>
                    {t("Files in tool requests ({count})", {
                      count: requestedFiles.length,
                    })}
                  </span>
                </button>
                {filesOpen && (
                  <ul className="turn-files-list">
                    {requestedFiles.map((item) => {
                      const canPreview =
                        !!previewLink &&
                        !!resolvePreviewTarget(
                          item.path,
                          previewLink.baseCwd,
                          execution?.cwd,
                        );
                      return (
                        <li key={item.path} className="turn-files-item">
                          {canPreview && previewLink ? (
                            <button
                              type="button"
                              className="turn-files-path turn-files-link"
                              title={`${item.path} · ${t("Open current file on disk (not a historical snapshot)")}`}
                              onClick={() =>
                                previewLink.open(item.path, execution?.cwd)
                              }
                            >
                              {item.path}
                            </button>
                          ) : (
                            <span className="turn-files-path" title={item.path}>
                              {item.path}
                            </span>
                          )}
                          <span className="turn-files-meta">
                            {item.writes > 0 &&
                              t("write ×{count}", { count: item.writes })}
                            {item.writes > 0 && item.edits > 0 && " · "}
                            {item.edits > 0 &&
                              t("edit ×{count}", { count: item.edits })}
                            {item.failed && ` · ${t("Error recorded")}`}
                          </span>
                          <button
                            type="button"
                            className="ghost turn-files-locate"
                            onClick={() => {
                              setKept((prior) =>
                                prior.has(item.stepKey)
                                  ? prior
                                  : new Set(prior).add(item.stepKey),
                              );
                              setRevealedStepKey(item.stepKey);
                              requestAnimationFrame(() => {
                                const el = replyBody.current?.querySelector(
                                  `[data-step-key="${escapeAttrSelector(item.stepKey)}"]`,
                                );
                                el?.scrollIntoView?.({
                                  block: "nearest",
                                  behavior: "smooth",
                                });
                              });
                            }}
                          >
                            {t("View change")}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
            {waiting && (
              <WorkingRow
                label={
                  header.status === "running"
                    ? t("Working…")
                    : tx(header.status)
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
      {requestLabel && (
        <p className="inspector-note chat-turn-retry" role="status">
          {requestLabel}
        </p>
      )}
      {header.status === "running" && header.retry && (
        <p className="inspector-note chat-turn-retry" role="status">
          {header.retry.phase === "waiting"
            ? t(
                "Upstream interrupted; retry {attempt}/{maxAttempts} in {seconds}s. Completed tool results are kept.",
                {
                  attempt: header.retry.attempt,
                  maxAttempts: header.retry.maxAttempts,
                  seconds: Math.ceil(header.retry.delayMs / 1000),
                },
              )
            : t(
                "Retrying the model request ({attempt}/{maxAttempts}); completed tool results are kept.",
                {
                  attempt: header.retry.attempt,
                  maxAttempts: header.retry.maxAttempts,
                },
              )}
          {header.retry.reason &&
            ` ${t("The provider said: {reason}", { reason: header.retry.reason })}`}
        </p>
      )}
      {header.status === "failed" &&
        /context_length_exceeded|maximum context length|context (?:window|length) (?:has been )?exceeded|exceeds? (?:the )?(?:model['’]s )?context window|prompt is too long/i.test(
          header.notice,
        ) && (
          <p className="inspector-note chat-turn-notice">
            {t(
              "This request exceeds the model's context window. Shorten the message, start a new conversation or choose a model with a larger context.",
            )}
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
