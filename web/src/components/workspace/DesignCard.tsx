import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { FiSliders } from "react-icons/fi";
import {
  answerText,
  available,
  type DesignAnswer,
  type DesignDraft,
  selectDesign,
} from "../../../../src/service/contracts/design.ts";
import { useT } from "../../i18n/locale";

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
  onOpen,
}: {
  draft: DesignDraft;
  active: boolean;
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
  return (
    <article
      className="workflow-line design-line"
      aria-label={t("Design choices")}
    >
      <button
        type="button"
        className="workflow-line-open"
        disabled={!active}
        title={summary
          .map((row) => `${row.question}: ${row.answer ?? "…"}`)
          .join("\n")}
        onClick={onOpen}
      >
        <FiSliders className="design-line-icon" aria-hidden="true" />
        <span className="workflow-line-goal">
          {t("Design choices")}
          <span className="design-line-summary">
            {" "}
            · {summary.map((row) => row.answer).join(" · ")}
          </span>
        </span>
        <span className="workflow-line-meta ep-state completed" role="status">
          {t("Choices saved")}
        </span>
        <span className="design-line-action">{t("Review choices")}</span>
      </button>
    </article>
  );
}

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

const focusCustom = (input: HTMLInputElement | null) => input?.focus();
const visible = (draft: DesignDraft) =>
  draft.questions.filter((q) => available(q, draft.answers));
const unanswered = (draft: DesignDraft) =>
  visible(draft).find((q) => !draft.answers.some((a) => a.question === q.id));

/** Keyed by design, not revision: a rejected save keeps its editor and text.
 * Only a user's answer calls onEdit; reading a complete batch does nothing. */
export function DesignCard({
  draft,
  disabled,
  reviewing = false,
  suspended,
  compact,
  readOnly,
  onReview,
  onCloseReview,
  children,
  requestStatus,
  requestFailed,
  onEdit,
}: {
  draft: DesignDraft;
  disabled: boolean;
  reviewing?: boolean;
  suspended?: boolean;
  compact?: boolean;
  readOnly?: boolean;
  onReview(): void;
  onCloseReview?(): void;
  children?: ReactNode;
  requestStatus?: string;
  requestFailed?: boolean;
  onEdit(answers: DesignAnswer[]): Promise<DesignSave>;
}) {
  const { t } = useT();
  const questions = visible(draft);
  const [selected, select] = useState(
    () => unanswered(draft)?.id ?? questions[0].id,
  );
  const q =
    questions.find((row) => row.id === selected) ??
    unanswered(draft) ??
    questions[0];
  const index = questions.indexOf(q);
  const [paused, pause] = useState(false);
  const [custom, updateCustom] = useState<Record<string, string | undefined>>(
    {},
  );
  const setCustom = (edit?: { id: string; value: string }) =>
    updateCustom((prev) => ({ ...prev, [q.id]: edit?.value }));
  const [error, setError] = useState("");
  const progress = useRef<HTMLElement>(null);
  const saving = useRef(false);
  const [savingAnswer, setSavingAnswer] = useState(false);
  const answer = draft.answers.find((a) => a.question === q.id);
  const typed = Object.hasOwn(custom, q.id) ? custom[q.id] : undefined;
  const save = async (choices: DesignAnswer[], fill = false) => {
    if (saving.current || disabled) return;
    saving.current = true;
    // Leave focus on a stable, non-actionable part of the card. Neither the
    // next answer nor a future Start control inherits the activation key.
    progress.current?.focus({ preventScroll: true });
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
  const jump = (at: number) => {
    const row = questions[at];
    if (!row || saving.current) return;
    select(row.id);
    setError("");
    progress.current?.focus({ preventScroll: true });
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    designKeys(event);
    if (
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    if (
      (event.target as HTMLElement).closest?.(
        "input, textarea, select, [contenteditable]",
      )
    )
      return;
    const option = /^[1-9]$/.test(event.key)
      ? q.options[Number(event.key) - 1]
      : undefined;
    if (!option && !["ArrowLeft", "ArrowRight", "Escape"].includes(event.key))
      return;
    event.stopPropagation();
    event.preventDefault();
    if (event.repeat || saving.current || paused || statusOnly) return;
    if (event.key === "Escape") {
      if (reviewing) onCloseReview?.();
      else pause(true);
      return;
    }
    if (option) {
      if (typed === undefined)
        void choose({ question: q.id, option: option.id });
    } else jump(index + (event.key === "ArrowLeft" ? -1 : 1));
  };
  const statusOnly = draft.submitted
    ? !reviewing
    : !requestFailed && requestStatus;
  if (suspended) return null;
  return (
    <section
      hidden={compact}
      className="design-card"
      aria-label={t("Design choices")}
      onKeyDown={draft.submitted && !reviewing ? designKeys : keys}
    >
      {/* This node survives the transition from the last choice to its receipt.
          Neither a new option nor the implementation button inherits focus. */}
      <strong
        role="status"
        tabIndex={-1}
        ref={progress}
        className={statusOnly || paused ? "visually-hidden" : undefined}
      >
        {statusOnly || paused
          ? t("Design choices")
          : t("Question {current} of {total}", {
              current: index + 1,
              total: questions.length,
            })}
      </strong>
      {statusOnly ? (
        <>
          {children ?? (
            <strong role="status">
              {compact
                ? t("Choices saved")
                : (requestStatus ?? t("Choices saved"))}
            </strong>
          )}
          {draft.submitted && !readOnly && !compact && (
            <button type="button" onClick={onReview}>
              {t("Review choices")}
            </button>
          )}
        </>
      ) : paused ? (
        <>
          <strong>{t("Design choices")}</strong>
          <span>
            {t("{answered} of {total} questions answered", {
              answered: draft.answers.length,
              total: questions.length,
            })}
          </span>
          <button type="button" onClick={() => pause(false)}>
            {t("Resume choices")}
          </button>
        </>
      ) : (
        <>
          <header>
            {draft.submitted && onCloseReview && (
              <button type="button" onClick={onCloseReview}>
                {t("Back to plan status")}
              </button>
            )}
            <button
              type="button"
              disabled={savingAnswer}
              onClick={() => pause(true)}
            >
              {t("Continue later")}
            </button>
          </header>
          <nav className="design-progress" aria-label={t("Design choices")}>
            {questions.map((row, i) => (
              <button
                type="button"
                key={row.id}
                aria-label={t("Question {current} of {total}", {
                  current: i + 1,
                  total: questions.length,
                })}
                aria-current={q === row ? "step" : undefined}
                data-answered={
                  draft.answers.some((a) => a.question === row.id) || undefined
                }
                onClick={() => jump(i)}
              >
                {String(i + 1)}
              </button>
            ))}
          </nav>
          <fieldset disabled={disabled || savingAnswer} key={q.id}>
            <legend>{q.question}</legend>
            {draft.agreement && (
              <ul className="plan-outcomes">
                {draft.agreement.outcomes?.map((o) => (
                  <li key={o.result}>
                    {o.result}
                    {o.conditions.map((c) => (
                      <div key={c}>{c}</div>
                    ))}
                  </li>
                ))}
                {questions.map((row) => {
                  const selected = draft.answers.find(
                    (a) => a.question === row.id,
                  );
                  const effect =
                    selected &&
                    "option" in selected &&
                    row.options.find((o) => o.id === selected.option)?.outcome;
                  return effect ? (
                    <li key={row.id}>
                      {effect.result}
                      {effect.conditions.map((c) => (
                        <div key={c}>{c}</div>
                      ))}
                    </li>
                  ) : null;
                })}
              </ul>
            )}
            <div className="design-options">
              {q.options.map((option, i) => (
                <button
                  aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                  key={option.id}
                  type="button"
                  aria-pressed={
                    !!answer &&
                    "option" in answer &&
                    answer.option === option.id
                  }
                  disabled={typed !== undefined}
                  onClick={(e) => {
                    if (!(e?.detail > 1))
                      void choose({ question: q.id, option: option.id });
                  }}
                >
                  {option.label}
                  {option.outcome && (
                    <small>
                      {[
                        option.outcome.result,
                        ...option.outcome.conditions,
                      ].join(" · ")}
                    </small>
                  )}
                  {option.id === q.recommended && (
                    <small>{t("Recommended")}</small>
                  )}
                </button>
              ))}
            </div>
            <details>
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
            {typed === undefined ? (
              <button
                type="button"
                aria-expanded={false}
                aria-pressed={!!answer && "other" in answer}
                onClick={() =>
                  setCustom({
                    id: q.id,
                    value: answer && "other" in answer ? answer.other : "",
                  })
                }
              >
                {t("Other idea")}
                {answer && "other" in answer && ` · ${answer.other}`}
              </button>
            ) : (
              <div className="design-custom">
                <label>
                  {t("Other idea")}
                  <input
                    value={typed}
                    ref={focusCustom}
                    onChange={(event) =>
                      setCustom({ id: q.id, value: event.target.value })
                    }
                  />
                </label>
                <button
                  type="button"
                  disabled={!typed.trim()}
                  onClick={() =>
                    void choose({ question: q.id, other: typed.trim() })
                  }
                >
                  {t("Use this answer")}
                </button>
                <button type="button" onClick={() => setCustom(undefined)}>
                  {t("Discard typed answer")}
                </button>
              </div>
            )}
          </fieldset>
          <footer>
            {index > 0 && (
              <button
                type="button"
                disabled={savingAnswer}
                onClick={() => jump(index - 1)}
              >
                {t("Previous question")}
              </button>
            )}
            {answer && index + 1 < questions.length && (
              <button
                type="button"
                disabled={savingAnswer}
                onClick={() => jump(index + 1)}
              >
                {t("Next question")}
              </button>
            )}
            {unanswered(draft) && (
              <button
                type="button"
                disabled={
                  disabled ||
                  savingAnswer ||
                  questions.some(
                    (row) =>
                      Object.hasOwn(custom, row.id) &&
                      custom[row.id] !== undefined,
                  )
                }
                onClick={(event) => {
                  if (!(event?.detail > 1)) void save(draft.answers, true);
                }}
              >
                {t("Use remaining recommendations")}
              </button>
            )}
            <span>
              {savingAnswer
                ? t("Saving answer…")
                : t("The last answer requests a plan, not implementation.")}
            </span>
          </footer>
          {(error || requestFailed) && (
            <p role="alert">{error || requestStatus}</p>
          )}
        </>
      )}
    </section>
  );
}
