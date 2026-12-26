import { act, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  observeQuestionTrack,
  observeReplyOutline,
  QuestionRail,
  type RailQuestion,
} from "../../web/src/components/workspace/QuestionRail";
import { LocaleProvider } from "../../web/src/i18n/locale";

afterEach(() => vi.unstubAllGlobals());

// Controlled dimensions, not a claim about a particular platform scrollbar.
it("tracks the gutter and available rail height without moving the transcript", () => {
  let resize = () => {};
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  const transcript = { offsetWidth: 600, clientWidth: 600, scrollTop: 180 };
  const rail = {
    parentElement: {
      querySelector: (selector: string) =>
        selector === ".chat-messages" ? transcript : null,
    },
    clientHeight: 410,
    style: { setProperty: vi.fn() },
  };
  const height = vi.fn();
  const stop = observeQuestionTrack(rail as unknown as HTMLElement, height);
  expect(observe).toHaveBeenCalledWith(rail);
  expect(observe).toHaveBeenCalledWith(transcript);
  expect(height).toHaveBeenLastCalledWith(410);
  expect(rail.style.setProperty).toHaveBeenLastCalledWith(
    "--qn-scrollbar",
    "0px",
  );

  // A classic scrollbar appears after more pages load. A later resize can
  // change both sampling capacity and the width reserved for the thumb.
  transcript.clientWidth = 592;
  resize();
  expect(rail.style.setProperty).toHaveBeenLastCalledWith(
    "--qn-scrollbar",
    "8px",
  );
  transcript.clientWidth = 580;
  rail.clientHeight = 260;
  resize();
  expect(rail.style.setProperty).toHaveBeenLastCalledWith(
    "--qn-scrollbar",
    "20px",
  );
  expect(height).toHaveBeenLastCalledWith(260);
  expect(transcript.scrollTop).toBe(180);
  stop?.();
  expect(disconnect).toHaveBeenCalledOnce();
});

it("keeps duplicate chapters distinct through streaming and lazy replacement", () => {
  class Section {
    constructor(
      readonly tagName: string,
      public textContent: string,
    ) {}
    matches(tags: string) {
      return tags.split(",").includes(this.tagName.toLowerCase());
    }
    closest(tags: string) {
      return this.matches(tags) ? this : null;
    }
  }
  vi.stubGlobal("Element", Section);
  let notify = (_records: object[]) => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const first = new Section("H2", "Install");
  const second = new Section("H3", "In");
  let headings: Section[] = [];
  const row = { querySelectorAll: vi.fn(() => headings) };
  const update = vi.fn();
  const stop = observeReplyOutline(row as unknown as HTMLElement, update);
  expect(update).toHaveBeenLastCalledWith([]);
  headings = [first, second];
  notify([{ target: row, addedNodes: headings, removedNodes: [] }]);
  const mounted = update.mock.lastCall?.[0];
  expect(mounted[0].key).not.toBe(mounted[1].key);
  second.textContent = "Install";
  notify([{ target: { parentElement: second } }]);
  expect(update).toHaveBeenLastCalledWith([
    { ...mounted[0], title: "Install", level: 2, heading: first },
    { ...mounted[1], title: "Install", level: 3, heading: second },
  ]);
  row.querySelectorAll.mockClear();
  notify([
    { target: new Section("P", "streaming"), addedNodes: [], removedNodes: [] },
  ]);
  expect(row.querySelectorAll).not.toHaveBeenCalled();
  headings = [];
  notify([{ target: row, addedNodes: [], removedNodes: [first, second] }]);
  expect(update).toHaveBeenLastCalledWith([]);
  stop();
  expect(disconnect).toHaveBeenCalledOnce();
});

function elementsWhere<P extends Record<string, unknown>>(
  node: ReactNode,
  match: (element: ReactElement<P>) => boolean,
): ReactElement<P>[] {
  if (Array.isArray(node))
    return node.flatMap((child) => elementsWhere(child, match));
  if (!isValidElement<P>(node)) return [];
  return [
    ...(match(node) ? [node] : []),
    ...elementsWhere(node.props.children as ReactNode, match),
  ];
}

it("keeps tabbable in question-index space with chapters and resets open when visibility turns false", async () => {
  const doc = Object.assign(new EventTarget(), {
    documentElement: {},
    title: "",
    activeElement: null,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", doc);
  class HeadingEl {
    constructor(
      readonly tagName: string,
      public textContent: string,
    ) {}
    matches(tags: string) {
      return tags.split(",").includes(this.tagName.toLowerCase());
    }
    closest(tags: string) {
      return this.matches(tags) ? this : null;
    }
    scrollIntoView = vi.fn();
  }
  vi.stubGlobal("Element", HeadingEl);
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  let onResize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        onResize = cb;
      }
      observe() {}
      disconnect() {}
    },
  );

  const headings = [new HeadingEl("H2", "Intro"), new HeadingEl("H2", "Usage")];
  const rowEl = { querySelectorAll: () => headings } as unknown as HTMLElement;
  const scrollRef: { current: HTMLElement | null } = {
    current: {} as HTMLElement,
  };
  const railEl = Object.assign(new EventTarget(), {
    parentElement: null,
    clientHeight: 240,
    style: { setProperty: vi.fn() },
    contains: () => false,
    querySelector: () => null,
  }) as unknown as HTMLElement;

  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: doc,
  });
  const root = createRoot(container as unknown as HTMLElement);
  const RailImpl = (
    QuestionRail as unknown as {
      type: (props: Parameters<typeof QuestionRail>[0]) => ReactNode;
    }
  ).type;

  const getElement = (id: string) => (id === "q0" ? rowEl : undefined);
  let tree: ReactNode = null;
  function Probe(props: {
    questions: readonly RailQuestion[];
    active: number;
  }) {
    tree = RailImpl({
      questions: props.questions,
      active: props.active,
      reading: null,
      onJump: () => {},
      scrollRef,
      getElement,
    });
    if (isValidElement<{ ref?: { current: HTMLElement | null } }>(tree)) {
      if (tree.props.ref) tree.props.ref.current = railEl;
    }
    return null;
  }

  const twoQuestions: RailQuestion[] = [
    { id: "q0", text: "First" },
    { id: "q1", text: "Second" },
  ];
  const oneQuestion: RailQuestion[] = [{ id: "q0", text: "First" }];

  try {
    // 1. Mount with 2 questions and active=0 (which yields 2 chapters -> 4 slots).
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe questions={twoQuestions} active={0} />
        </LocaleProvider>,
      );
    });
    // Trigger measurement so indices populate.
    await act(async () => {
      onResize();
    });
    const initialBars = elementsWhere(
      tree,
      (el) =>
        el.type === "button" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("qn-bar"),
    );
    expect(initialBars).toHaveLength(4);
    expect(
      initialBars
        .filter((b) => b.props.tabIndex === 0)
        .map((b) => b.props["data-question"]),
    ).toEqual([0]);

    // 2. Detach scrollRef so existing chapters remain populated while active=-1 (not in indices).
    // tabbable must resolve in question-index space (question 1), NOT slot index 3.
    scrollRef.current = null;
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe questions={twoQuestions} active={-1} />
        </LocaleProvider>,
      );
    });
    const fallbackBars = elementsWhere(
      tree,
      (el) =>
        el.type === "button" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("qn-bar"),
    );
    expect(fallbackBars).toHaveLength(4);
    expect(
      fallbackBars
        .filter((b) => b.props.tabIndex === 0)
        .map((b) => b.props["data-question"]),
    ).toEqual([1]);
    expect(
      fallbackBars
        .filter((b) => b.props["data-chapter"] !== undefined)
        .every((b) => b.props.tabIndex === -1),
    ).toBe(true);

    // 3. Reattach scrollRef, clear chapters, open panel, transition visible -> false -> true:
    // open must reset to false.
    scrollRef.current = {} as HTMLElement;
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe questions={twoQuestions} active={1} />
        </LocaleProvider>,
      );
    });
    const [toggle] = elementsWhere(
      tree,
      (el) => el.type === "button" && el.props.className === "qn-toggle",
    );
    await act(async () => {
      (toggle.props.onClick as () => void)();
    });
    const [openedPanel] = elementsWhere(
      tree,
      (el) => el.type === "div" && el.props.className === "qn-panel",
    );
    expect(openedPanel.props.hidden).toBe(false);

    // Transition visible -> false (only 1 question with no chapters).
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe questions={[{ id: "q1", text: "Only" }]} active={0} />
        </LocaleProvider>,
      );
    });
    expect(tree).toBeNull();

    // Transition visible -> true again: panel must be closed, not stranded open.
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe
            questions={[...oneQuestion, { id: "q2", text: "Third" }]}
            active={1}
          />
        </LocaleProvider>,
      );
    });
    const [reopenedPanel] = elementsWhere(
      tree,
      (el) => el.type === "div" && el.props.className === "qn-panel",
    );
    const [reopenedToggle] = elementsWhere(
      tree,
      (el) => el.type === "button" && el.props.className === "qn-toggle",
    );
    expect(reopenedPanel.props.hidden).toBe(true);
    expect(reopenedToggle.props["aria-expanded"]).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
