/* Adapted from pi-web-ui web/src/components/MessageList.tsx @ b627452c: the
 * question navigation rail (`qn-rail`) beside the transcript, one numbered bar
 * per user message. MIT (c) 2026 xing-shuyin.
 * Cadence: the questions come from the session tree read, so the rail also
 * names turns that are not loaded yet; a jump only reads and scrolls. The rail
 * opens on focus as well as hover, its buttons are one arrow-key group, and
 * phones do not show it. No per-message tags, skill blocks or paging. */
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n/locale";
import { questionNavLayout } from "../../transcript/question-nav";
import "./question-track.css";

export interface RailQuestion {
  id: string;
  text: string;
}

/** Measure the native gutter, not a guessed scrollbar width. */
export function observeQuestionTrack(
  rail: HTMLElement,
  size: (height: number) => void,
) {
  const transcript =
    rail.parentElement?.querySelector<HTMLElement>(".chat-messages");
  const update = () => {
    if (transcript) {
      const gutter = transcript.offsetWidth - transcript.clientWidth;
      rail.style.setProperty("--qn-scrollbar", `${gutter}px`);
    }
    size(rail.clientHeight);
  };
  update();
  if (typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(update);
  observer.observe(rail);
  if (transcript) observer.observe(transcript);
  return () => observer.disconnect();
}

interface RailProps {
  questions: readonly RailQuestion[];
  /** The question the transcript is at, -1 when none. */
  active: number;
  /** The question whose turn is being read for a jump. */
  reading: string | null;
  onJump(id: string): void;
}

// A pointer's click must not leave the rail open behind it; the keyboard
// (a click with no pointer detail) keeps its place.
function jump(
  event: MouseEvent<HTMLButtonElement>,
  id: string,
  onJump: RailProps["onJump"],
) {
  if (event.detail > 0) event.currentTarget.blur();
  onJump(id);
}

function QuestionList({ questions, active, reading, onJump }: RailProps) {
  const list = useRef<HTMLDivElement>(null);
  const jumpRef = useRef(onJump);
  jumpRef.current = onJump;
  // Seed the static markup for server rendering. Once mounted, only the
  // markers move; neither scrolling nor a pending jump rebuilds the list.
  const [initial] = useState(() => ({
    active,
    busy: reading === null ? -1 : questions.findIndex((q) => q.id === reading),
  }));
  const content = useMemo(
    () => (
      <div className="qn-list" ref={list}>
        {questions.map((question, index) => (
          <button
            type="button"
            key={question.id}
            className={`qn-list-item${index === initial.active ? " active" : ""}`}
            aria-label={`${index + 1}. ${question.text}`}
            aria-current={index === initial.active ? "true" : undefined}
            aria-busy={index === initial.busy || undefined}
            data-question={index}
            tabIndex={-1}
            onClick={(event) => jump(event, question.id, jumpRef.current)}
          >
            <span className="qn-list-idx">{index + 1}</span>
            <span className="qn-list-text">{question.text || "…"}</span>
          </button>
        ))}
      </div>
    ),
    [questions, initial],
  );
  useLayoutEffect(() => {
    // A prepend or replacement can put a new button at a seeded index.
    if (questions[initial.active]) {
      const seed = list.current?.children[initial.active];
      seed?.classList.remove("active");
      seed?.removeAttribute("aria-current");
    }
    if (questions[initial.busy])
      list.current?.children[initial.busy]?.removeAttribute("aria-busy");
  }, [initial, questions]);
  useLayoutEffect(() => {
    if (!questions[active]) return;
    const button = list.current?.children[active];
    if (!button) return;
    button.classList.add("active");
    button.setAttribute("aria-current", "true");
    return () => {
      button.classList.remove("active");
      button.removeAttribute("aria-current");
    };
  }, [active, questions]);
  useLayoutEffect(() => {
    if (!reading) return;
    const index = questions.findIndex((q) => q.id === reading);
    const button = list.current?.children[index];
    if (!button) return;
    button.setAttribute("aria-busy", "true");
    return () => button.removeAttribute("aria-busy");
  }, [reading, questions]);
  return content;
}

export const QuestionRail = memo(function QuestionRail({
  questions,
  active,
  reading,
  onJump,
}: RailProps) {
  const { t } = useT();
  const rail = useRef<HTMLElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const nav = rail.current;
    if (!nav) return;
    const stop = observeQuestionTrack(nav, setHeight);
    // The spine is outside the scroller. Direct its wheel to the same native
    // scrollport as the transcript; leave zoom and the full list's own wheel
    // behavior alone. The resulting scroll event owns follow intent as usual.
    const pane =
      nav.parentElement?.querySelector<HTMLElement>(".chat-messages");
    const wheel = (event: WheelEvent) => {
      if (
        !pane ||
        event.ctrlKey ||
        (event.target instanceof Element && event.target.closest(".qn-list"))
      )
        return;
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? pane.clientHeight
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? parseFloat(getComputedStyle(pane).lineHeight) || 16
            : 1;
      event.preventDefault();
      pane.scrollBy(event.deltaX * unit, event.deltaY * unit);
    };
    nav.addEventListener("wheel", wheel, { passive: false });
    return () => {
      stop?.();
      nav.removeEventListener("wheel", wheel);
    };
  }, []);
  const { indices, gap, many } = useMemo(
    () => questionNavLayout(questions.length, height, active),
    [questions.length, height, active],
  );
  // One tab stop for the whole rail: the bar of the question the transcript
  // is at. The arrow keys walk the bars, or the full list once focus opened it.
  const tabbable = indices.includes(active) ? active : indices.at(-1);
  const walk = (event: KeyboardEvent<HTMLElement>) => {
    const step =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    const buttons = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        many ? ".qn-list-item" : ".qn-bar",
      ),
    ];
    if (!buttons.length) return;
    event.preventDefault();
    const focused = document.activeElement as HTMLElement | null;
    const at = many
      ? Number(focused?.dataset.question ?? 0)
      : buttons.indexOf(focused as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : Math.min(buttons.length - 1, Math.max(0, at + step));
    buttons[next]?.focus();
  };
  // The full list opens on hover or focus: at the question being read.
  const revealActive = () =>
    rail.current
      ?.querySelector(".qn-list-item.active")
      ?.scrollIntoView({ block: "nearest" });
  const label = (index: number) => `${index + 1}. ${questions[index].text}`;
  return (
    <nav
      className={`qn-rail${many ? " many" : ""}`}
      ref={rail}
      aria-label={t("Questions in this conversation")}
      style={{ "--rail-gap": `${gap}px` } as CSSProperties}
      onKeyDown={walk}
      onMouseEnter={revealActive}
      onFocus={(event) => {
        // Only as focus enters: walking the list must not scroll it back.
        if (!event.currentTarget.contains(event.relatedTarget)) revealActive();
      }}
    >
      {indices.map((index) => {
        const question = questions[index];
        return (
          <button
            type="button"
            key={question.id}
            className={`qn-bar${index === active ? " active" : ""}`}
            aria-label={label(index)}
            aria-current={index === active ? "true" : undefined}
            aria-busy={reading === question.id || undefined}
            data-question={index}
            tabIndex={index === tabbable ? 0 : -1}
            onClick={(event) => jump(event, question.id, onJump)}
          >
            <span className="qn-bar-text">{label(index)}</span>
          </button>
        );
      })}
      {many && (
        <QuestionList
          questions={questions}
          active={active}
          reading={reading}
          onJump={onJump}
        />
      )}
    </nav>
  );
});
