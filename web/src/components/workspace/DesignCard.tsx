import {
  type KeyboardEvent,
  type Ref,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  FiCheck,
  FiChevronDown,
  FiChevronLeft,
  FiChevronRight,
  FiChevronUp,
} from "react-icons/fi";
import {
  answerText,
  available,
  type DesignAnswer,
  type DesignDraft,
  selectDesign,
} from "../../../../src/service/contracts/design.ts";
import { useT } from "../../i18n/locale";
import { formatShortcutHint } from "../ui/keyboard";
import { stored } from "./chat/types";

export type DesignPlacement =
  | { kind: "none" }
  | { kind: "start" }
  | { kind: "after"; turnId: string }
  | { kind: "end" };

/** Submitted batches stay readable where they were published. */
export function placeDesign(
  turns: readonly { header: { id: string; at: number } }[],
  design: Pick<DesignDraft, "at" | "submitted"> | undefined,
  earlier: boolean,
): DesignPlacement {
  if (!design?.submitted) return { kind: "none" };
  if (design.at === undefined || !turns.length) return { kind: "end" };
  const dated = turns.filter((turn) => turn.header.at > 0);
  if (!dated.length) return { kind: "end" };
  const at = design.at;
  const holder = dated.findLast((turn) => turn.header.at <= at);
  if (holder) return { kind: "after", turnId: holder.header.id };
  return earlier ? { kind: "none" } : { kind: "start" };
}

export function DesignLine({
  draft,
  active,
  buttonRef,
  onOpen,
}: {
  draft: DesignDraft;
  active: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onOpen(): void;
}) {
  const { t } = useT();
  const questions = draft.questions.filter((q) => available(q, draft.answers));
  const summary = questions.map((row) => ({
    question: row.question,
    answer: answerText(
      row,
      draft.answers.find((a) => a.question === row.id),
    ),
  }));
  const imageGrantText =
    draft.imageGrant && draft.next !== "discuss"
      ? t("Image authorization: {model} ({api})", {
          model: `${draft.imageGrant.imageModel.provider}/${draft.imageGrant.imageModel.model}`,
          api: draft.imageGrant.imageModel.api,
        })
      : "";
  return (
    <article
      className="workflow-line design-line"
      aria-label={t("Design choices")}
    >
      <button
        type="button"
        className="workflow-line-open"
        ref={buttonRef}
        disabled={!active}
        title={[
          ...summary.map((row) => `${row.question}: ${row.answer ?? "…"}`),
          ...(imageGrantText ? [imageGrantText] : []),
        ].join("\n")}
        onClick={onOpen}
      >
        <FiCheck className="design-line-icon" aria-hidden="true" />
        <span role="status">{t("Choices saved")}</span>
        <span className="design-line-summary">
          {[
            ...summary.map((row) => row.answer),
            ...(imageGrantText ? [imageGrantText] : []),
          ].join(" · ")}
        </span>
        <span className="design-line-action">
          {t("Review choices")}
          <FiChevronRight aria-hidden="true" />
        </span>
      </button>
    </article>
  );
}

export type DesignReview = "open" | "folded";

export type DesignSave =
  | { kind: "saved"; draft: DesignDraft }
  | { kind: "failed"; error: string };

/** Buttons use their native keyboard activation. A held key is not another
 * choice, and Enter in the free-text field is not its completion action. */
export function designKeys(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.stopPropagation();
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
    return;
  if (event.repeat && event.target instanceof HTMLButtonElement)
    event.preventDefault();
}

const focusCustom = (input: HTMLTextAreaElement | null) => {
  if (!input?.ownerDocument.activeElement?.closest(".chat-composer"))
    input?.focus();
};
const visible = (draft: DesignDraft) =>
  draft.questions.filter((q) => available(q, draft.answers));
const unanswered = (draft: DesignDraft) =>
  visible(draft).find((q) => !draft.answers.some((a) => a.question === q.id));

/** Keyed by design, not revision: a rejected save keeps its editor and text.
 * Only a user's answer calls onEdit; reading a complete batch does nothing. */
export function DesignCard({
  draft,
  foldKey,
  disabled,
  review,
  suspended,
  readOnly,
  onReview,
  requestStatus,
  requestFailed,
  onRetry,
  onEdit,
}: {
  draft: DesignDraft;
  foldKey?: string;
  disabled: boolean;
  review?: DesignReview;
  suspended?: boolean;
  readOnly?: boolean;
  onReview(view: DesignReview | "closed"): void;
  requestStatus?: string;
  requestFailed?: boolean;
  onRetry?(): void;
  onEdit(
    answers: DesignAnswer[],
    options?: { revokeImageGrant?: boolean },
  ): Promise<DesignSave>;
}) {
  const { t } = useT();
  const questions = visible(draft);
  // Only unfinished choices restore a fold. A review is opened explicitly.
  const [initialFold] = useState(() =>
    !draft.submitted && foldKey ? stored(foldKey) : "",
  );
  const [selected, select] = useState(
    () => initialFold || unanswered(draft)?.id || questions[0].id,
  );
  const [draftView, setDraftView] = useState<"open" | "folded" | "paused">(
    initialFold ? "folded" : "open",
  );
  const view = review ?? draftView;
  const collapsed = view === "folded";
  const paused = view === "paused";
  const [jumping, setJumping] = useState(false);
  const bodyId = useId();
  const card = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const progress = useRef<HTMLButtonElement>(null);
  const q =
    questions.find((row) => row.id === selected) ??
    unanswered(draft) ??
    questions[0];
  const index = questions.indexOf(q);
  const [custom, updateCustom] = useState<Record<string, string | undefined>>(
    {},
  );
  const setCustom = (value?: string) =>
    updateCustom((prev) => ({ ...prev, [q.id]: value }));
  const [error, setError] = useState("");
  const saving = useRef(false);
  const [savingAnswer, setSavingAnswer] = useState(false);
  const locked = disabled || savingAnswer;
  const answer = draft.answers.find((a) => a.question === q.id);
  const typed = Object.hasOwn(custom, q.id) ? custom[q.id] : undefined;
  const editing = questions.some(
    (row) => Object.hasOwn(custom, row.id) && custom[row.id] !== undefined,
  );
  const multiple = questions.length > 1;
  const count = multiple ? `${index + 1} / ${questions.length}` : "";
  const foldLabel = t(
    collapsed ? "Expand design choices" : "Collapse design choices",
  );
  useLayoutEffect(() => {
    if (draft.submitted) {
      setDraftView("open");
      setJumping(false);
    }
  }, [draft.submitted]);
  useLayoutEffect(() => {
    if (!multiple) setJumping(false);
  }, [multiple]);
  // A save can advance the question while the card is folded. Persist what
  // the user sees, not the question captured by the earlier toggle click.
  const foldedAt = !draft.submitted && collapsed ? q.id : "";
  useLayoutEffect(() => {
    if (!foldKey) return;
    try {
      if (foldedAt) sessionStorage.setItem(foldKey, foldedAt);
      else sessionStorage.removeItem(foldKey);
    } catch {
      // The current view still works when tab storage is unavailable.
    }
  }, [foldKey, foldedAt]);
  const reviewing = !!review;
  useLayoutEffect(() => {
    if (reviewing) card.current?.focus({ preventScroll: true });
  }, [reviewing]);
  const foldedTop = useRef(0);
  useLayoutEffect(() => {
    if (!collapsed && card.current) card.current.scrollTop = foldedTop.current;
  }, [collapsed]);
  const fold = () => {
    if (!collapsed) foldedTop.current = card.current?.scrollTop ?? 0;
    if (!card.current?.ownerDocument.activeElement?.closest(".chat-composer"))
      toggle.current?.focus({ preventScroll: true });
    const next = collapsed ? "open" : "folded";
    if (review) onReview(next);
    else setDraftView(next);
    setJumping(false);
  };
  // Keep the activation key off both the next answer and any future Start
  // control. Scroll the card itself, never the transcript or document.
  const focusCard = () => {
    if (card.current) {
      card.current.focus({ preventScroll: true });
      card.current.scrollTop = 0;
    }
    setJumping(false);
  };
  const save = async (choices: DesignAnswer[], fill = false) => {
    if (saving.current || disabled) return;
    saving.current = true;
    focusCard();
    setSavingAnswer(true);
    setError("");
    select(q.id);
    try {
      const result = await onEdit(selectDesign(draft.questions, choices, fill));
      if (result.kind === "failed") {
        setError(result.error);
        return;
      }
      setCustom(undefined);
      const next = unanswered(result.draft);
      if (next) select(next.id);
    } finally {
      saving.current = false;
      setSavingAnswer(false);
    }
  };
  const choose = (choice: DesignAnswer) =>
    save([...draft.answers.filter((old) => old.question !== q.id), choice]);
  const revokeImageGrant = async () => {
    if (saving.current || disabled || !draft.imageGrant) return;
    saving.current = true;
    focusCard();
    setSavingAnswer(true);
    setError("");
    try {
      const result = await onEdit(draft.answers, { revokeImageGrant: true });
      if (result.kind === "failed") setError(result.error);
    } finally {
      saving.current = false;
      setSavingAnswer(false);
    }
  };
  const jump = (at: number) => {
    const row = questions[at];
    if (!row || saving.current) return;
    select(row.id);
    setError("");
    focusCard();
  };
  const later = () => {
    if (review) {
      setJumping(false);
      onReview("closed");
    } else {
      focusCard();
      setDraftView("paused");
    }
  };
  const statusOnly = !requestFailed && !!requestStatus;
  const notice = error || (requestFailed && requestStatus);
  const summary = notice || (savingAnswer ? t("Saving answer…") : q.question);
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const target = event.target as HTMLElement;
    if (target.closest?.("input, textarea, select, [contenteditable]")) return;
    designKeys(event);
    if (collapsed || paused) return;
    const option = /^[1-9]$/.test(event.key)
      ? q.options[Number(event.key) - 1]
      : undefined;
    if (
      option &&
      (locked ||
        typed !== undefined ||
        (target.closest?.("button, summary") &&
          !target.closest(".design-options")))
    )
      return;
    if (!option && !["ArrowLeft", "ArrowRight", "Escape"].includes(event.key))
      return;
    event.stopPropagation();
    event.preventDefault();
    if (event.repeat || saving.current) return;
    if (event.key === "Escape") {
      if (jumping && multiple) {
        setJumping(false);
        progress.current?.focus({ preventScroll: true });
      } else later();
      return;
    }
    if (option) void choose({ question: q.id, option: option.id });
    else jump(index + (event.key === "ArrowLeft" ? -1 : 1));
  };
  // Keep fold storage in sync on submission without leaving a second entry in the dock.
  if (suspended || (draft.submitted && !review)) return null;
  return (
    <section
      className="design-card"
      data-choices={!statusOnly || undefined}
      aria-label={t("Design choices")}
      ref={card}
      tabIndex={-1}
      onKeyDown={statusOnly ? designKeys : keys}
    >
      {statusOnly ? (
        <strong role="status">{requestStatus}</strong>
      ) : paused ? (
        <div className="design-tools">
          <strong>{t("Design choices")}</strong>
          <span>
            {t("{answered} of {total} questions answered", {
              answered: draft.answers.length,
              total: questions.length,
            })}
          </span>
          <button
            type="button"
            onClick={() => {
              focusCard();
              setDraftView("open");
            }}
          >
            {t("Resume choices")}
          </button>
        </div>
      ) : (
        <>
          <header>
            <div className="design-heading">
              <h3
                className={collapsed ? "design-summary" : "design-title"}
                id={`${bodyId}-title`}
                aria-live="polite"
              >
                {collapsed ? summary : q.question}
              </h3>
              <span
                className={`design-mode-tag ${
                  draft.next === "discuss" ? "is-discuss" : "is-deliver"
                }`}
              >
                {t(draft.next === "discuss" ? "Discuss" : "Implement directly")}
              </span>
              {count &&
                (collapsed ? (
                  <span>{count}</span>
                ) : (
                  <nav
                    className="design-progress"
                    aria-label={t("Design choices")}
                  >
                    <button
                      type="button"
                      aria-label={t("Previous question")}
                      title={t("Previous question")}
                      disabled={savingAnswer || index === 0}
                      onClick={() => jump(index - 1)}
                    >
                      <FiChevronLeft aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      ref={progress}
                      aria-label={`${t("Jump to question")}: ${t(
                        "Question {current} of {total}",
                        {
                          current: index + 1,
                          total: questions.length,
                        },
                      )}`}
                      title={t("Jump to question")}
                      aria-current={jumping ? undefined : "step"}
                      aria-expanded={jumping}
                      aria-controls={jumping ? `${bodyId}-jump` : undefined}
                      disabled={savingAnswer}
                      onClick={() => setJumping(!jumping)}
                    >
                      {count}
                      <FiChevronDown aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("Next question")}
                      title={t("Next question")}
                      disabled={savingAnswer || index + 1 === questions.length}
                      onClick={() => jump(index + 1)}
                    >
                      <FiChevronRight aria-hidden="true" />
                    </button>
                  </nav>
                ))}
            </div>
            <button
              type="button"
              ref={toggle}
              className="design-toggle"
              aria-label={foldLabel}
              title={foldLabel}
              aria-expanded={!collapsed}
              aria-controls={bodyId}
              onMouseDown={(event) => event.preventDefault()}
              onClick={fold}
            >
              {collapsed ? (
                <FiChevronUp aria-hidden="true" />
              ) : (
                <FiChevronDown aria-hidden="true" />
              )}
            </button>
          </header>
          {/* Keep the native details and editor mounted, but out of layout and Tab. */}
          <div id={bodyId} className="design-body" hidden={collapsed}>
            {jumping && count && (
              <div className="design-jump" id={`${bodyId}-jump`}>
                {questions.map((row, i) => {
                  const chosen = draft.answers.find(
                    (a) => a.question === row.id,
                  );
                  const answered = Boolean(chosen);
                  const chosenText = chosen
                    ? answerText(row, chosen)
                    : undefined;
                  return (
                    <button
                      type="button"
                      key={row.id}
                      aria-current={q === row ? "step" : undefined}
                      data-answered={answered || undefined}
                      onClick={() => jump(i)}
                    >
                      <span>{String(i + 1)}</span>
                      <span className="design-jump-body">
                        <span className="design-jump-question">
                          {row.question}
                        </span>
                        {chosenText && (
                          <span className="design-jump-answer">
                            {chosenText}
                          </span>
                        )}
                      </span>
                      {answered && (
                        <>
                          <FiCheck aria-hidden="true" />
                          <span className="visually-hidden">
                            {t("Answered")}
                          </span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {draft.imageGrant && draft.next !== "discuss" && (
              <div className="design-image-grant" role="note">
                <span>
                  {t("Image authorization: {model} ({api})", {
                    model: `${draft.imageGrant.imageModel.provider}/${draft.imageGrant.imageModel.model}`,
                    api: draft.imageGrant.imageModel.api,
                  })}
                </span>
                {!draft.submitted && !readOnly && (
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => void revokeImageGrant()}
                  >
                    {t("Remove image authorization")}
                  </button>
                )}
              </div>
            )}
            {notice && (
              <p role={error || requestFailed ? "alert" : "status"}>{notice}</p>
            )}
            {requestFailed && onRetry && !readOnly && !draft.submitted && (
              <button
                type="button"
                disabled={locked || editing}
                onClick={(event) => {
                  if (event?.detail > 1 || saving.current) return;
                  focusCard();
                  onRetry();
                }}
              >
                {t("Retry sending choices")}
              </button>
            )}
            <fieldset
              className="design-options"
              aria-labelledby={`${bodyId}-title`}
              disabled={locked}
            >
              {q.options.map((option, i) => {
                const chosen =
                  !!answer && "option" in answer && answer.option === option.id;
                return (
                  <button
                    aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                    key={option.id}
                    type="button"
                    aria-pressed={chosen}
                    disabled={typed !== undefined}
                    onClick={(event) => {
                      if (!(event?.detail > 1))
                        void choose({ question: q.id, option: option.id });
                    }}
                  >
                    {option.label}
                    {option.id === q.recommended && (
                      <small>{t("Recommended")}</small>
                    )}
                    {chosen && (
                      <FiCheck className="design-check" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </fieldset>
            <div className="design-tools">
              {typed === undefined && (
                <button
                  type="button"
                  disabled={locked}
                  aria-pressed={!!answer && "other" in answer}
                  onClick={() =>
                    setCustom(answer && "other" in answer ? answer.other : "")
                  }
                >
                  {t("Other idea")}
                  {answer && "other" in answer && (
                    <>
                      {` · ${answer.other}`}
                      <FiCheck className="design-check" aria-hidden="true" />
                    </>
                  )}
                </button>
              )}
              <details key={q.id}>
                <summary>{t("View trade-offs")}</summary>
                <p>{q.reason}</p>
                <ul>
                  {q.options.map((option) => (
                    <li key={option.id}>
                      {option.label}: {option.cost}
                    </li>
                  ))}
                </ul>
                <p>
                  {t("Acceptance")} · {q.acceptance}
                </p>
              </details>
              {unanswered(draft) && (
                <button
                  type="button"
                  disabled={locked || editing}
                  onClick={(event) => {
                    if (!(event?.detail > 1)) void save(draft.answers, true);
                  }}
                >
                  {t("Use remaining recommendations")}
                </button>
              )}
              <button
                type="button"
                className={review ? "design-back" : undefined}
                disabled={savingAnswer}
                onClick={later}
              >
                {t(review ? "Close choices" : "Continue later")}
              </button>
            </div>
            {typed !== undefined && (
              <fieldset className="design-custom" key={q.id} disabled={locked}>
                <label>
                  {t("Other idea")}
                  <textarea
                    rows={2}
                    value={typed}
                    ref={focusCustom}
                    onChange={(event) => setCustom(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        (event.metaKey || event.ctrlKey) &&
                        !event.altKey &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing &&
                        event.nativeEvent.keyCode !== 229
                      ) {
                        const trimmed = typed.trim();
                        if (!trimmed || locked || saving.current) return;
                        event.preventDefault();
                        event.stopPropagation();
                        void choose({ question: q.id, other: trimmed });
                      }
                    }}
                  />
                </label>
                <button
                  type="button"
                  disabled={!typed.trim()}
                  title={t("Use this answer ({keys})", {
                    keys: formatShortcutHint("Mod+Enter"),
                  })}
                  onClick={() =>
                    void choose({ question: q.id, other: typed.trim() })
                  }
                >
                  {t("Use this answer")}
                </button>
                <button type="button" onClick={() => setCustom(undefined)}>
                  {t("Discard typed answer")}
                </button>
              </fieldset>
            )}
            {savingAnswer && (
              <span className="visually-hidden" role="status">
                {t("Saving answer…")}
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
