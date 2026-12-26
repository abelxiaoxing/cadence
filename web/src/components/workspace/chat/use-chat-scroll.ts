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
import type { HeightEntry } from "../../../transcript/lazy-window";
import {
  useActiveScrollRelease,
  useLazyWindow,
} from "../../../transcript/use-lazy-window";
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
  state,
  error,
  pending,
  echo,
  initialScroll,
  onSaveScroll,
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
  state?: CadenceConversation;
  error: string;
  pending: string;
  /** This tab's own message standing in the transcript: it grows into an
   * undelivered row and leaves like any row at the end. */
  echo: string;
  initialScroll?: {
    scrollTop: number;
    stick: boolean;
    measuredHeights: ReadonlyMap<string, HeightEntry>;
  };
  onSaveScroll?(
    scrollTop: number,
    stick: boolean,
    measuredHeights: ReadonlyMap<string, HeightEntry>,
  ): void;
}) {
  const { turns, earlier, loadEarlier } = conversation;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const lastTop = useRef(initialScroll?.scrollTop ?? 0);
  const lastScrollHeight = useRef(0);
  const focusState = useRef({ request: focusRequest, auto: false });

  useEffect(() => {
    const requested = focusRequest !== focusState.current.request;
    focusState.current.request = focusRequest;
    if (hidden) return;
    const initial = freshNew && !focusState.current.auto;
    if (initial) focusState.current.auto = true;
    if (initial || requested) textarea.current?.focus({ preventScroll: true });
  }, [freshNew, focusRequest, hidden]);

  const stick = useRef(initialScroll ? initialScroll.stick : true);
  const [away, setAway] = useState(
    initialScroll ? !initialScroll.stick : false,
  );
  const [hasNewWhileAway, setHasNewWhileAway] = useState(false);
  const lastTurn = turns[turns.length - 1];
  const lastStep = lastTurn?.steps[lastTurn.steps.length - 1];
  const tailSnap = useMemo(
    () => ({
      count: conversation.count,
      turnId: lastTurn?.header.id ?? "",
      status: lastTurn?.header.status ?? "",
      steps: lastTurn?.steps.length ?? 0,
      tailLen: lastStep?.text.length ?? 0,
      pinned: conversation.pinned,
    }),
    [
      conversation.count,
      conversation.pinned,
      lastTurn?.header.id,
      lastTurn?.header.status,
      lastTurn?.steps.length,
      lastStep?.text.length,
    ],
  );
  const seenTailRef = useRef(tailSnap);
  useEffect(() => {
    const prev = seenTailRef.current;
    seenTailRef.current = tailSnap;
    if (!away || tailSnap.count === 0 || prev.pinned !== tailSnap.pinned) {
      setHasNewWhileAway(false);
      return;
    }
    const grew =
      tailSnap.count > prev.count ||
      (tailSnap.turnId !== "" &&
        tailSnap.turnId === prev.turnId &&
        (tailSnap.steps > prev.steps ||
          tailSnap.tailLen > prev.tailLen ||
          (prev.status !== tailSnap.status &&
            (prev.status === "running" || prev.status === "starting"))));
    if (grew) setHasNewWhileAway(true);
  }, [away, tailSnap]);
  const restored = useRef(false);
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
      lastTop.current = el.scrollTop;
    }
    lastScrollHeight.current = el.scrollHeight;
    previousEnd.current = end;
  }, []);

  // Restore cached scroll offset synchronously before first paint when returning
  // to a cached conversation that was not following the bottom.
  useLayoutEffect(() => {
    if (restored.current || !initialScroll || initialScroll.stick) return;
    const el = scroll.current;
    if (!el || turns.length === 0) return;
    restored.current = true;
    el.scrollTop = initialScroll.scrollTop;
    lastTop.current = el.scrollTop;
    lastScrollHeight.current = el.scrollHeight;
  }, [initialScroll, turns.length]);

  // `display: none` drops the scroll offset; restore it when the view returns.
  useLayoutEffect(() => {
    if (!hidden && scroll.current && !stick.current) {
      scroll.current.scrollTop = lastTop.current;
      lastScrollHeight.current = scroll.current.scrollHeight;
    }
  }, [hidden]);

  const [jump, setJump] = useState<{ id: string } | null>(null);
  // The turn at the top of the transcript, for the rail.
  const [activeTurn, setActiveTurn] = useState<string | null>(null);

  // Turns render lazily: those far outside the viewport keep only their height.
  const rows = useMemo(
    () =>
      turns.map((turn) => ({
        // Read/navigation coordinate, shared by LazyMount, measurements and
        // jump pins. ChatTranscript keys the Fragment by stable render identity.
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

  // Inserted earlier turns must not move what is being read. Scroll anchoring
  // does this natively; without it the inserted height is skipped here.
  const firstOrdinal = turns[0]?.ordinal;
  const inserted = useRef<{ ordinal?: number; height: number }>({ height: 0 });
  useLayoutEffect(() => {
    void turns;
    void conversation.attempt;
    void conversation.pending;
    void conversation.undelivered;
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
    state?.notice,
    state?.runs,
    state?.design,
    error,
    pending,
    echo,
    keepEnd,
  ]);

  // Sample after any earlier-page compensation. While following, null lets
  // the rail select the last question even as new turns arrive.
  const lazy = useLazyWindow(scroll, rows, {
    pinned: jump?.id,
    initialHeights: initialScroll?.measuredHeights,
    onContentResize: keepEnd,
    tracking: hidden
      ? undefined
      : {
          offset: 140,
          onSample: (id) => setActiveTurn(stick.current ? null : id),
        },
  });
  const saveScrollRef = useRef(onSaveScroll);
  saveScrollRef.current = onSaveScroll;
  const snapshotHeights = lazy.snapshotHeights;
  useEffect(
    () => () => {
      saveScrollRef.current?.(
        lastTop.current,
        stick.current,
        snapshotHeights(),
      );
    },
    [snapshotHeights],
  );

  // Pin first, then resolve the current node in the scroll frame: mounting
  // the full row can replace the placeholder under the same read id.
  const { getElement } = lazy;
  useLayoutEffect(() => {
    if (!jump) return;
    const frame = requestAnimationFrame(() => {
      const row = getElement(jump.id);
      if (!row || !scroll.current) return;
      stick.current = false;
      followedTop.current = null;
      setAway(true);
      row.scrollIntoView({ block: "start" });
      row.classList.remove("msg-flash");
      void row.offsetWidth;
      row.classList.add("msg-flash");
      setActiveTurn(jump.id);
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, getElement]);

  const dock = useRef<HTMLDivElement>(null);
  // The island overlays the scrollport. Only the transcript tail needs clearance.
  useLayoutEffect(() => {
    const island = dock.current;
    const pane = island?.parentElement;
    if (!pane || !island || hidden || centerEntry) return;
    const measure = () => {
      pane.style.setProperty("--island-height", island.offsetHeight + "px");
      keepEnd();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(island);
    return () => {
      observer.disconnect();
      pane.style.removeProperty("--island-height");
    };
  }, [hidden, centerEntry, keepEnd]);
  // Preserve the mounted prism through its short fade, never a hidden view.
  const [stage, setStage] = useState(false);
  useLayoutEffect(() => {
    if (!dock.current || hidden || centerEntry) {
      setStage(
        !!dock.current &&
          !hidden &&
          centerEntry &&
          window.matchMedia(
            "(min-width: 901px) and (prefers-reduced-motion: no-preference)",
          ).matches,
      );
      return;
    }
    if (!stage) return;
    const timer = setTimeout(() => setStage(false), 420);
    return () => clearTimeout(timer);
  }, [hidden, centerEntry, stage]);
  // Animate from the editor's actual last position, not a guessed viewport
  // midpoint. Layout itself stays final (including the scroll/follow area).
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
            { duration: 360, easing: "cubic-bezier(.2,.8,.2,1)" },
          );
      }
    }
  }, [hidden, centerEntry, received, summary]);

  // Active upward wheel or downward touch-drag (scrolling toward older turns)
  // immediately releases follow mode so 25fps streaming never fights the user.
  // Combined with downward-only re-engagement hysteresis in handleScroll, a
  // small upward scroll inside the 80px bottom zone stays unlocked.
  useActiveScrollRelease(scroll, hidden, () => {
    if (!stick.current) return;
    stick.current = false;
    followedTop.current = null;
    setAway(true);
  });

  const scheduleSweep = lazy.scheduleSweep;
  const handleScroll = useCallback(() => {
    const el = scroll.current;
    if (el && !hidden) {
      const top = el.scrollTop;
      const grewOrSame = el.scrollHeight >= lastScrollHeight.current;
      if (stick.current) {
        if (top !== followedTop.current && grewOrSame)
          stick.current = followsLatest(el);
      } else if (top > lastTop.current && followsLatest(el)) {
        // Re-engage follow only when actively scrolling down into the bottom zone.
        stick.current = true;
      }
      lastTop.current = top;
      lastScrollHeight.current = el.scrollHeight;
      followedTop.current = null;
      setAway(!stick.current);
      scheduleSweep();
      nearTop();
    }
  }, [hidden, scheduleSweep, nearTop]);

  const scrollToLatest = useCallback(() => {
    stick.current = true;
    keepEnd(true);
    setActiveTurn(null);
    setAway(false);
    setHasNewWhileAway(false);
  }, [keepEnd]);

  return {
    textarea,
    scroll,
    dock,
    leaving: stage && !centerEntry,
    away,
    hasNewWhileAway,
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
