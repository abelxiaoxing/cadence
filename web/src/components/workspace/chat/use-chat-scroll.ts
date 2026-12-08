/** Scroll anchoring, lazy transcript windowing, jump-to-turn tracking, and entry dock animation. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
import type { ConversationView } from "../../../client/conversation-reader";
import { useLazyWindow } from "../../../transcript/use-lazy-window";
import { followLatest, followsLatest } from "./types";

const NATIVE_ANCHORING =
  typeof CSS !== "undefined" && CSS.supports("overflow-anchor", "auto");

export function useChatScroll({
  freshNew,
  focusRequest,
  hidden,
  centerEntry,
  received,
  summary,
  conversation,
  approving,
  state,
  error,
  pending,
  echo,
}: {
  freshNew: boolean;
  focusRequest: number;
  hidden: boolean;
  centerEntry: boolean;
  received: string;
  summary: ConversationView["summary"] | undefined;
  conversation: ConversationView & {
    earlier: boolean;
    loadingEarlier: boolean;
    loadEarlier(): void;
  };
  approving: string;
  state?: CadenceConversation;
  error: string;
  pending: string;
  /** This tab's own message standing in the transcript: it grows into an
   * undelivered row and leaves like any row at the end. */
  echo: string;
}) {
  const { turns, earlier, loadEarlier } = conversation;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const lastTop = useRef(0);
  const focusState = useRef({ request: focusRequest, auto: false });

  useEffect(() => {
    const requested = focusRequest !== focusState.current.request;
    focusState.current.request = focusRequest;
    if (hidden) return;
    const initial = freshNew && !focusState.current.auto;
    if (initial) focusState.current.auto = true;
    if (initial || requested) textarea.current?.focus({ preventScroll: true });
  }, [freshNew, focusRequest, hidden]);

  const stick = useRef(true);
  const [away, setAway] = useState(false);
  // A scroll event for our own write can arrive after the row has grown
  // again (opening placeholder → loaded detail), before its resize observer.
  // Match the clamped offset, not the now obsolete distance from the end.
  const followedTop = useRef<number | null>(null);
  // Observing a row again can deliver a resize even if nothing grew. While
  // within the follow boundary, move only for a new end or explicit Latest.
  const previousEnd = useRef<number | null>(null);
  const keepEnd = useCallback((explicit = false) => {
    const el = scroll.current;
    if (!el) return;
    const end = el.scrollHeight - el.clientHeight;
    if (stick.current && (explicit || end !== previousEnd.current)) {
      followLatest(el, true);
      followedTop.current = el.scrollTop;
    }
    previousEnd.current = end;
  }, []);

  // `display: none` drops the scroll offset; restore it when the view returns.
  useLayoutEffect(() => {
    if (!hidden && scroll.current && !stick.current)
      scroll.current.scrollTop = lastTop.current;
  }, [hidden]);

  const [jump, setJump] = useState<{ id: string } | null>(null);
  // The turn at the top of the transcript, for the rail.
  const [activeTurn, setActiveTurn] = useState<string | null>(null);

  // Turns render lazily: those far outside the viewport keep only their height.
  const rows = useMemo(
    () =>
      turns.map((turn) => ({
        // Read/navigation coordinate, shared by LazyMount, measurements and
        // jump pins. The Fragment below has a separate stable render identity.
        id: turn.header.id,
        role: "assistant",
        version: turn.steps.reduce(
          (size, step) => size + step.text.length + 1,
          turn.header.status.length,
        ),
        turn,
      })),
    [turns],
  );

  const lazy = useLazyWindow(
    scroll,
    rows,
    jump?.id ?? null,
    undefined,
    keepEnd,
  );

  // Earlier turns load while the reader is near the top, on scroll and after
  // transcript growth (a short transcript fills itself); no page is ever switched.
  const nearTop = useCallback(() => {
    const el = scroll.current;
    if (el && !hidden && earlier && !conversation.error && el.scrollTop < 1200)
      loadEarlier();
  }, [hidden, earlier, conversation.error, loadEarlier]);

  useEffect(() => {
    void turns.length;
    void conversation.loadingEarlier;
    nearTop();
  }, [nearTop, turns.length, conversation.loadingEarlier]);

  // The question the transcript is at: the last one at its end, else the
  // turn that has reached the top of the view.
  const tracking = useRef(0);
  const trackActive = useCallback(() => {
    if (tracking.current) return;
    tracking.current = requestAnimationFrame(() => {
      tracking.current = 0;
      const el = scroll.current;
      if (!el) return;
      let at: string | null = null;
      if (!stick.current) {
        const line = el.getBoundingClientRect().top + 140;
        for (const row of el.querySelectorAll<HTMLElement>("[data-lazy-id]")) {
          if (at !== null && row.getBoundingClientRect().top > line) break;
          at = row.dataset.lazyId ?? null;
        }
      }
      setActiveTurn(at);
    });
  }, []);

  useEffect(
    () => () => {
      if (tracking.current) cancelAnimationFrame(tracking.current);
    },
    [],
  );

  // Scroll to the row jumped to once it is mounted at its real height.
  useEffect(() => {
    if (!jump) return;
    const frame = requestAnimationFrame(() => {
      const row = [
        ...(scroll.current?.querySelectorAll<HTMLElement>("[data-lazy-id]") ??
          []),
      ].find((el) => el.dataset.lazyId === jump.id);
      if (!row) return;
      stick.current = false;
      row.scrollIntoView({ block: "start" });
      row.classList.remove("msg-flash");
      void row.offsetWidth;
      row.classList.add("msg-flash");
      setActiveTurn(jump.id);
    });
    return () => cancelAnimationFrame(frame);
  }, [jump]);

  // Inserted earlier turns must not move what is being read. Scroll anchoring
  // does this natively; without it the inserted height is skipped here.
  const firstOrdinal = turns[0]?.ordinal;
  const inserted = useRef<{ ordinal?: number; height: number }>({ height: 0 });
  useLayoutEffect(() => {
    void turns;
    void conversation.attempt;
    void conversation.pending;
    void conversation.undelivered;
    void approving;
    void state?.notice;
    void state?.runs;
    void state?.design;
    void error;
    void pending;
    void echo;
    const el = scroll.current;
    if (!el) return;
    const previous = inserted.current;
    if (
      !NATIVE_ANCHORING &&
      !stick.current &&
      previous.ordinal !== undefined &&
      firstOrdinal !== undefined &&
      firstOrdinal < previous.ordinal
    )
      el.scrollTop += el.scrollHeight - previous.height;
    // Include workflow lines, notices and queued inputs outside observed rows.
    if (!hidden) keepEnd();
    inserted.current = { ordinal: firstOrdinal, height: el.scrollHeight };
  }, [
    hidden,
    firstOrdinal,
    turns,
    conversation.attempt,
    conversation.pending,
    conversation.undelivered,
    approving,
    state?.notice,
    state?.runs,
    state?.design,
    error,
    pending,
    echo,
    keepEnd,
  ]);

  // Animate from the editor's actual last position, not a guessed viewport
  // midpoint. Layout itself stays final (including the scroll/follow area).
  const dock = useRef<HTMLDivElement>(null);
  const entryTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = dock.current;
    if (!el || hidden) {
      entryTop.current = null;
      return;
    }
    if (centerEntry) {
      entryTop.current = el.getBoundingClientRect().top;
    } else if (entryTop.current !== null) {
      const from = entryTop.current;
      entryTop.current = null;
      if (
        (received || summary) &&
        window.matchMedia("(prefers-reduced-motion: no-preference)").matches
      ) {
        const delta = from - el.getBoundingClientRect().top;
        if (Math.abs(delta) > 1)
          el.animate?.(
            [{ transform: `translateY(${delta}px)` }, { transform: "none" }],
            { duration: 240, easing: "ease-out" },
          );
      }
    }
  }, [hidden, centerEntry, received, summary]);

  const scheduleSweep = lazy.scheduleSweep;
  const handleScroll = useCallback(() => {
    const el = scroll.current;
    if (el && !hidden) {
      lastTop.current = el.scrollTop;
      if (!stick.current || lastTop.current !== followedTop.current)
        stick.current = followsLatest(el);
      followedTop.current = null;
      setAway(!stick.current);
      scheduleSweep();
      nearTop();
      trackActive();
    }
  }, [hidden, scheduleSweep, nearTop, trackActive]);

  const scrollToLatest = useCallback(() => {
    stick.current = true;
    keepEnd(true);
    setAway(false);
  }, [keepEnd]);

  return {
    textarea,
    scroll,
    dock,
    away,
    keepEnd,
    rows,
    lazy,
    jump,
    setJump,
    activeTurn,
    handleScroll,
    scrollToLatest,
  };
}
