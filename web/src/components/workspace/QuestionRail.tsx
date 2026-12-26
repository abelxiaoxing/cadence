/* Adapted from pi-web-ui web/src/components/MessageList.tsx @ b627452c: the
 * question navigation rail (`qn-rail`) beside the transcript, one numbered bar
 * per user message. MIT (c) 2026 xing-shuyin.
 * Cadence: the questions come from the session tree read, so the rail also
 * names turns that are not loaded yet; a jump only reads and scrolls. The rail
 * also includes the current reply's rendered Markdown sections. */
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FiList } from "react-icons/fi";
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

interface TranscriptSource {
  scrollRef?: RefObject<HTMLElement | null>;
  getElement?(id: string): HTMLElement | undefined;
}

const headingTags = "h1,h2,h3,h4,h5,h6";
const replyHeading = `.msg-assistant .msg-text-main > .md > :is(${headingTags})`;

interface Chapter {
  heading: HTMLElement;
  title: string;
  level: number;
  key: number;
}

// Read the rendered Markdown, not a second parser: fences, quoted examples,
// footnotes and tool cards aren't chapters. A lazy placeholder can become a
// mounted reply (and vice versa) without changing the registered row itself.
export function observeReplyOutline(
  row: HTMLElement,
  update: (chapters: Chapter[]) => void,
) {
  const keys = new WeakMap<HTMLElement, number>();
  let nextKey = 0;
  const read = () => {
    const chapters: Chapter[] = [];
    for (const heading of row.querySelectorAll<HTMLElement>(replyHeading)) {
      const title = heading.textContent.trim();
      if (!title) continue;
      const key = keys.get(heading) ?? nextKey++;
      keys.set(heading, key);
      chapters.push({ heading, title, level: Number(heading.tagName[1]), key });
    }
    update(chapters);
  };
  read();
  const includesHeading = (nodes: NodeList) => {
    for (const node of nodes) {
      if (
        node instanceof Element &&
        (node.matches(headingTags) || node.querySelector(headingTags))
      )
        return true;
    }
    return false;
  };
  const observer = new MutationObserver((records) => {
    // Most streamed tokens only update paragraph text. Don't revisit the
    // frozen prefix unless a heading changed or a subtree containing one moved.
    for (const { target, addedNodes, removedNodes } of records) {
      const parent = target instanceof Element ? target : target.parentElement;
      if (
        parent?.closest(headingTags) ||
        includesHeading(addedNodes) ||
        includesHeading(removedNodes)
      ) {
        read();
        break;
      }
    }
  });
  observer.observe(row, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  return () => observer.disconnect();
}

function useReplyOutline(
  id: string | undefined,
  scrollRef: TranscriptSource["scrollRef"],
  getElement: TranscriptSource["getElement"],
) {
  const [chapters, setChapters] = useState<Chapter[]>([]);
  useLayoutEffect(() => {
    const pane = scrollRef?.current;
    if (!pane || !getElement || typeof MutationObserver === "undefined") return;
    let row: HTMLElement | undefined;
    let stop: (() => void) | undefined;
    const bind = () => {
      const next = id === undefined ? undefined : getElement(id);
      if (row === next && stop) return;
      stop?.();
      row = next;
      if (row) stop = observeReplyOutline(row, setChapters);
      else setChapters((old) => (old.length ? [] : old));
    };
    bind();
    // A read can replace the wrapper, e.g. when paging or switching branches.
    const observer = new MutationObserver(bind);
    observer.observe(pane, { childList: true });
    return () => {
      observer.disconnect();
      stop?.();
    };
  }, [id, scrollRef, getElement]);
  return chapters;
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
            onClick={() => jumpRef.current(question.id)}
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
  scrollRef,
  getElement,
}: RailProps & TranscriptSource) {
  const { t } = useT();
  const chapters = useReplyOutline(
    questions[active]?.id,
    scrollRef,
    getElement,
  );
  const visible = questions.length > 1 || chapters.length > 0;
  const rail = useRef<HTMLElement>(null);
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const pendingFocus = useRef<HTMLButtonElement | null>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const nav = rail.current;
    if (!visible || !nav) return;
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
        (event.target instanceof Element && event.target.closest(".qn-panel"))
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
  }, [visible]);
  const { indices, gap, many } = useMemo(
    () => questionNavLayout(questions.length + chapters.length, height, active),
    [questions.length, chapters.length, height, active],
  );
  useLayoutEffect(() => {
    if (!visible) {
      if (open) setOpen(false);
      pendingFocus.current = null;
      return;
    }
    const nav = rail.current;
    if (!open || !nav) return;
    if (pendingFocus.current) {
      pendingFocus.current.focus();
      pendingFocus.current = null;
    } else {
      nav
        .querySelector(".qn-list-item.active")
        ?.scrollIntoView({ block: "nearest" });
    }
    const outside = (event: PointerEvent) => {
      if (!nav.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, visible]);
  if (!visible) return null;

  const slotQuestion = (slot: number) => {
    if (chapters[slot - active - 1]) return -1;
    const index = slot > active ? slot - chapters.length : slot;
    return index >= 0 && index < questions.length ? index : -1;
  };
  let tabbable = -1;
  for (const slot of indices) {
    const index = slotQuestion(slot);
    if (index < 0) continue;
    if (index === active) {
      tabbable = active;
      break;
    }
    tabbable = index;
  }
  const walk = (event: KeyboardEvent<HTMLElement>) => {
    const nav = event.currentTarget;
    const focused = document.activeElement as HTMLElement | null;
    if (open && event.key === "Escape") {
      event.stopPropagation();
      const mobile = nav.querySelector<HTMLButtonElement>(".qn-toggle");
      const trigger = mobile?.offsetWidth
        ? mobile
        : nav.querySelector<HTMLButtonElement>('.qn-bar[tabindex="0"]');
      trigger?.focus();
      setOpen(false);
      return;
    }
    const step =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    setOpen(true);
    const buttons = nav.querySelectorAll<HTMLButtonElement>(
      ".qn-chapter, .qn-list-item",
    );
    const index = focused?.dataset.question;
    const at =
      index === undefined
        ? Number(focused?.dataset.chapter ?? -1)
        : chapters.length + Number(index);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : Math.min(buttons.length - 1, Math.max(0, at + step));
    if (open) buttons[next]?.focus();
    else pendingFocus.current = buttons[next];
  };
  return (
    <nav
      className={`qn-rail${many ? " many" : ""}`}
      ref={rail}
      aria-label={
        chapters.length
          ? t("Conversation outline")
          : t("Questions in this conversation")
      }
      style={{ "--rail-gap": `${gap}px` } as CSSProperties}
      onKeyDown={walk}
      onPointerEnter={(event) => {
        if (
          event.pointerType === "mouse" &&
          event.target instanceof Element &&
          !event.target.closest(".qn-toggle")
        )
          setOpen(true);
      }}
      onPointerLeave={(event) => {
        if (
          event.pointerType === "mouse" &&
          !event.currentTarget.contains(document.activeElement)
        )
          setOpen(false);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onClick={(event) => {
        if (event.detail > 0) {
          const button = (event.target as Element).closest("button");
          if (!button || button.matches(".qn-toggle")) return;
          button.blur();
          setOpen(false);
        }
      }}
    >
      <button
        className="qn-toggle"
        type="button"
        aria-label={t("Conversation outline")}
        aria-controls={panelId}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <FiList aria-hidden="true" />
      </button>
      {indices.map((slot) => {
        // Only the current turn has expanded submarks. Keep the tree's
        // question ordinals independent of heading insertions and sampling.
        const chapter = chapters[slot - active - 1];
        if (chapter) {
          return (
            <button
              type="button"
              key={`chapter:${chapter.key}`}
              className="qn-bar qn-submark"
              aria-label={chapter.title}
              data-chapter={slot - active - 1}
              tabIndex={-1}
              onFocus={() => setOpen(true)}
              onClick={() => chapter.heading.scrollIntoView({ block: "start" })}
            />
          );
        }
        const index = slotQuestion(slot);
        const question = questions[index];
        if (!question) return null;
        return (
          <button
            type="button"
            key={question.id}
            className={`qn-bar${index === active ? " active" : ""}`}
            aria-label={`${index + 1}. ${question.text}`}
            aria-current={index === active ? "true" : undefined}
            aria-busy={reading === question.id || undefined}
            aria-controls={panelId}
            aria-expanded={open}
            data-question={index}
            tabIndex={index === tabbable ? 0 : -1}
            onFocus={() => setOpen(true)}
            onClick={() => onJump(question.id)}
          />
        );
      })}
      <div id={panelId} className="qn-panel" hidden={!open}>
        {chapters.length > 0 && (
          <div className="qn-chapters">
            <div className="qn-heading">{t("In this reply")}</div>
            {chapters.map(({ heading, title, level, key }, index) => (
              <button
                type="button"
                key={key}
                className="qn-chapter"
                data-chapter={index}
                style={{ "--level": level } as CSSProperties}
                tabIndex={-1}
                title={title}
                onClick={() => heading.scrollIntoView({ block: "start" })}
              >
                <span className="qn-list-text">{title}</span>
              </button>
            ))}
          </div>
        )}
        <div className="qn-heading">{t("Questions in this conversation")}</div>
        <QuestionList
          questions={questions}
          active={active}
          reading={reading}
          onJump={onJump}
        />
      </div>
    </nav>
  );
});
