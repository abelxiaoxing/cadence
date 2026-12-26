// Real React reconciliation, controlled observation inputs and a small host
// like current-plan-entry.test.tsx. No browser timing or native editing claims.
import { act, isValidElement, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { newDesign, reviseDesign } from "../../src/service/contracts/design.ts";
import type {
  CadenceConversation,
  ChatTreeNode,
} from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract";
import * as messages from "../../src/worker-public.ts";
import { App } from "../../web/src/App";
import * as lazyViews from "../../web/src/app/lazy-views";
import { browserClient } from "../../web/src/client/browser";
import {
  ConversationViewCache,
  toCachedTurns,
} from "../../web/src/client/conversation-cache";
import {
  LIVE_MS,
  type LoadedTurn,
} from "../../web/src/client/conversation-reader";
import * as latency from "../../web/src/client/latency";
import * as conversations from "../../web/src/client/use-conversation";
import * as projects from "../../web/src/client/use-project-observation";
import * as workflows from "../../web/src/client/use-workflow-runs";
import * as viewers from "../../web/src/client/use-workspace";
import { createUserFilesClient } from "../../web/src/client/user-files";
import type { ConversationAgents } from "../../web/src/components/workspace/AgentDock";
import { COMPOSER_MIN_HEIGHT } from "../../web/src/components/workspace/ChatComposer";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import * as transcript from "../../web/src/components/workspace/chat/ChatTranscript";
import * as decks from "../../web/src/components/workspace/ExecutionDeck";
import { FilesPanel } from "../../web/src/components/workspace/FilesPanel";
import { QuestionRail } from "../../web/src/components/workspace/QuestionRail";
import { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import { WorkflowLine } from "../../web/src/components/workspace/WorkflowPanel";
import { WorkflowRecord } from "../../web/src/components/workspace/workflow/WorkflowRecord";
import * as shell from "../../web/src/layout/AppShell";
import * as calendar from "../../web/src/navigation/time-groups";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
import {
  independentFixtureIds,
  timelineResults,
} from "../helpers/runtime-timeline.ts";
import { transport } from "./fixtures";

const source = vi.hoisted(() => ({
  tree: {
    kind: "conversation-tree",
    nodes: [] as ChatTreeNode[],
    truncated: false,
  },
  runs: new Map<string, WorkflowRun>(),
  context: {
    kind: "conversation-context",
    context: { id: "chat", cwd: "/project", revision: 0, model: null },
  },
  mode: {
    kind: "cadence-conversation",
    state: {
      id: "chat",
      enabled: false,
      revision: 0,
      runs: [],
      head: null,
      proposal: null,
    } as CadenceConversation,
  },
  no() {},
}));
// Count actual JSX construction, including work React later discards.
const built = vi.hoisted(() => ({
  questions: 0,
  files: 0,
  timelines: 0,
  progress: 0,
  boards: 0,
  markdown: 0,
}));
vi.mock("react/jsx-dev-runtime", async (load) => {
  const real = await load<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof real.jsxDEV = (...args) => {
    const el = real.jsxDEV(...args);
    if (isValidElement<{ className?: string }>(el)) {
      if (el.props.className === "workflow-timeline") built.timelines++;
      if (el.props.className === "workflow-line-body") built.progress++;
      if (el.props.className === "workflow-board") built.boards++;
      if (el.props.className === "md") built.markdown++;
      if (
        el.type === "button" &&
        el.props.className?.startsWith("qn-list-item")
      )
        built.questions++;
      if (el.type === "div" && el.props.className?.startsWith("file-item "))
        built.files++;
    }
    return el;
  };
  return { ...real, jsxDEV };
});
vi.mock("../../web/src/client/use-workbench", async (load) => {
  const real =
    await load<typeof import("../../web/src/client/use-workbench")>();
  return {
    ...real,
    useWorkbench: (
      ...args: Parameters<
        typeof import("../../web/src/client/use-workbench").useWorkbench
      >
    ) => {
      const workflow = args[1]?.kind.startsWith("workflow");
      const state = real.useWorkbench(
        args[0],
        workflow ? args[1] : null,
        args[2],
      );
      return workflow
        ? state
        : {
            refresh: source.no,
            loading: false,
            value: [source.context, source.mode, source.tree].find(
              (result) => result.kind === args[1]?.kind,
            ),
          };
    },
  };
});
vi.mock("../../web/src/client/use-model-catalog", () => ({
  useModelCatalog: () => ({
    loading: false,
    reread: source.no,
    isCurrent: () => true,
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sample = timelineResults(independentFixtureIds(), {
  action: "text",
  phase: "text",
  activity: "text",
  workflow: "running",
}).turn;
const readId = (i: number) => `pi:${i}`;
function loaded(ordinal: number, answer?: string): LoadedTurn {
  const id = readId(ordinal);
  const steps = [
    {
      ...sample.steps[0],
      id,
      renderId: `command:${ordinal}:user`,
      text: `Question ${ordinal}`,
    },
  ];
  if (answer)
    steps.push({
      ...sample.steps[1],
      id: `${id}:reply`,
      renderId: `capture:${ordinal}:reply`,
      text: answer,
      state: "completed",
    });
  return {
    ordinal,
    renderId: steps[0].renderId,
    header: {
      id,
      at: 100 * (ordinal + 1),
      entry: `end:${ordinal}`,
      parent: ordinal ? `end:${ordinal - 1}` : null,
      status: "completed",
      stable: steps.length,
      steps: steps.length,
      omitted: { thinking: false, media: false, other: false },
      notice: "",
    },
    steps,
    detail: async () => ({ text: "", args: "" }),
  };
}

class HostDocument extends EventTarget {
  activeElement: HostNode | null = null;
  readonly documentElement = this.createElement("html");
  readonly reads = new Map<string, number>();
  readonly heights = new Map<string, number>();
  queries = 0;
  first = 0;
  extent = 0;
  createElement(tag: string) {
    return new HostNode(this, tag.toUpperCase());
  }
  createElementNS(ns: string, tag: string) {
    return new HostNode(this, tag, ns);
  }
  createTextNode(text: string) {
    const node = new HostNode(this, "#text");
    node.nodeValue = text;
    return node;
  }
}

class HostNode extends EventTarget {
  constructor(
    readonly ownerDocument: HostDocument,
    readonly tagName: string,
    readonly namespaceURI = "http://www.w3.org/1999/xhtml",
  ) {
    super();
  }
  get nodeType() {
    return this.tagName === "#text" ? 3 : 1;
  }
  get nodeName() {
    return this.tagName;
  }
  readonly style = { setProperty: source.no, height: "", overflowY: "" };
  readonly attrs = new Map<string, string>();
  readonly children: HostNode[] = [];
  nodeValue = "";
  parentNode: HostNode | null = null;
  get parentElement() {
    return this.parentNode;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get lastChild(): HostNode | null {
    return this.children.at(-1) ?? null;
  }
  get textContent(): string {
    return this.nodeValue + this.children.map((n) => n.textContent).join("");
  }
  set textContent(text: string) {
    while (this.firstChild) this.removeChild(this.firstChild);
    if (text) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  insertBefore(node: HostNode, sibling: HostNode | null) {
    node.parentNode?.removeChild(node);
    const at = sibling ? this.children.indexOf(sibling) : this.children.length;
    if (at < 0) throw Error("missing sibling");
    this.children.splice(at, 0, node);
    node.parentNode = this;
  }
  appendChild(node: HostNode) {
    this.insertBefore(node, null);
  }
  removeChild(node: HostNode) {
    const at = this.children.indexOf(node);
    if (at < 0) throw Error("missing child");
    this.children.splice(at, 1);
    node.parentNode = null;
  }
  setAttribute(key: string, value: string) {
    this.attrs.set(key, String(value));
  }
  getAttribute(key: string) {
    return this.attrs.get(key) ?? null;
  }
  removeAttribute(key: string) {
    this.attrs.delete(key);
  }
  get dataset() {
    return {
      lazyId: this.attrs.get("data-lazy-id"),
      question: this.attrs.get("data-question"),
    };
  }
  flashes = 0;
  readonly classList = {
    add: (name: string) => {
      if (name === "msg-flash") this.flashes++;
      this.attrs.set("class", `${this.attrs.get("class") ?? ""} ${name}`);
    },
    remove: (name: string) => {
      const current = this.attrs.get("class") ?? "";
      this.attrs.set("class", current.replace(name, ""));
    },
  };
  matches(selector: string): boolean {
    if (selector.includes(","))
      return selector.split(",").some((s) => this.matches(s.trim()));
    if (selector === "[data-lazy-id]") return this.attrs.has("data-lazy-id");
    return selector.startsWith(".")
      ? selector
          .slice(1)
          .split(".")
          .every((name) => this.attrs.get("class")?.split(" ").includes(name))
      : this.tagName.toLowerCase() === selector;
  }
  contains(node: HostNode | null): boolean {
    return !!node && (node === this || this.contains(node.parentNode));
  }
  closest(selector: string): HostNode | null {
    return this.matches(selector)
      ? this
      : (this.parentNode?.closest(selector) ?? null);
  }
  // Test inspections use all(), never the production DOM query counter.
  all(selector: string): HostNode[] {
    return this.children.flatMap((node) => [
      ...(node.matches(selector) ? [node] : []),
      ...node.all(selector),
    ]);
  }
  one(selector: string) {
    const nodes = this.all(selector);
    if (nodes.length !== 1) throw Error(`${selector}: found ${nodes.length}`);
    return nodes[0];
  }
  querySelectorAll(selector: string) {
    if (this.matches(".chat-messages")) this.ownerDocument.queries++;
    return this.all(selector);
  }
  querySelector(selector: string) {
    return this.all(selector)[0] ?? null;
  }
  get type() {
    return (
      this.getAttribute("type") ?? (this.tagName === "INPUT" ? "text" : "")
    );
  }
  set type(value: string) {
    this.setAttribute("type", value);
  }
  // A pristine textarea takes its initial value from defaultValue.
  defaultValue = "";
  private edited?: string;
  get value() {
    return this.edited ?? this.defaultValue;
  }
  set value(text: string) {
    this.edited = text;
  }
  selectionStart = 0;
  selectionEnd = 0;
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  // React DOM loads without a document in Node and uses its input fallback.
  attachEvent(name: string, listener: EventListener) {
    if (name !== "onpropertychange") throw Error(`unexpected event ${name}`);
    this.addEventListener("propertychange", listener);
  }
  detachEvent(name: string, listener: EventListener) {
    if (name !== "onpropertychange") throw Error(`unexpected event ${name}`);
    this.removeEventListener("propertychange", listener);
  }
  showModal() {
    this.setAttribute("open", "");
  }
  close() {
    this.removeAttribute("open");
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this)
      this.ownerDocument.activeElement = null;
  }
  readonly clientHeight = 600;
  readonly clientWidth = 780;
  readonly offsetWidth = 800;
  natural = COMPOSER_MIN_HEIGHT;
  get scrollHeight() {
    if (this.tagName === "TEXTAREA")
      return Math.max(this.natural, parseInt(this.style.height, 10) || 0);
    return this.matches(".chat-messages")
      ? this.ownerDocument.extent
      : this.natural;
  }
  private top?: number;
  get scrollTop() {
    return this.top ?? Math.max(0, this.scrollHeight - this.clientHeight);
  }
  set scrollTop(y: number) {
    this.top = Math.max(0, Math.min(y, this.scrollHeight - this.clientHeight));
  }
  get offsetHeight() {
    const id = this.dataset.lazyId ?? this.parentNode?.dataset.lazyId;
    return id ? (this.ownerDocument.heights.get(id) ?? 200) : this.clientHeight;
  }
  getBoundingClientRect() {
    const id = this.dataset.lazyId;
    const height = this.offsetHeight;
    let top = 0;
    if (id) {
      const { first, reads } = this.ownerDocument;
      reads.set(id, (reads.get(id) ?? 0) + 1);
      const y = (Number(id.slice(3)) - first) * 200;
      top = y - (this.parentNode?.scrollTop ?? 0);
    }
    return { top, bottom: top + height, height };
  }
  readonly scrolls: ScrollIntoViewOptions[] = [];
  scrollIntoView(options: ScrollIntoViewOptions) {
    this.scrolls.push(options);
  }
}

function workspace(count: number, first = 0, live = false) {
  const doc = new HostDocument();
  const container = doc.createElement("div");
  doc.documentElement.appendChild(container);
  doc.first = first;
  doc.extent = (count - first) * 200;
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, text: string) => storage.set(key, text),
    removeItem: (key: string) => storage.delete(key),
  });
  const frames = new Map<number, FrameRequestCallback>();
  let ticket = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++ticket, callback);
    return ticket;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const observers = new Set<Observer>();
  class Observer {
    readonly targets = new Set<HostNode>();
    constructor(readonly callback: () => void) {
      observers.add(this);
    }
    observe(target: HostNode) {
      this.targets.add(target);
    }
    unobserve(target: HostNode) {
      this.targets.delete(target);
    }
    disconnect() {
      observers.delete(this);
      this.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("document", doc);
  const location = new URL("http://127.0.0.1:17424/app");
  vi.stubGlobal("location", location);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: doc,
      HTMLIFrameElement: class {},
      location,
      matchMedia: () => ({ matches: false }),
      getSelection: () => ({ anchorNode: null, focusNode: null }),
      innerWidth: 1280,
      innerHeight: 800,
    }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as HTMLElement);
  const all = Array.from({ length: count }, (_, i) =>
    loaded(i, i === count - 1 ? "Initial reply" : undefined),
  );
  const showFrom = vi.fn();
  const conversation: ReturnType<typeof conversations.useConversation> = {
    observation: { epoch: "epoch", attachmentVersion: 1 },
    summary: {
      id: "chat",
      title: "Fixture",
      status: "completed",
      leaf: "leaf",
      origin: "webui",
      updatedAt: 1,
    },
    leaf: "leaf",
    turns: all.slice(first),
    commands: [],
    pending: [],
    undelivered: [],
    runs: [],
    attempt: null,
    count,
    branches: 1,
    pinned: false,
    earlier: first > 0,
    loadingEarlier: false,
    error: "",
    refresh: source.no,
    choose: source.no,
    loadEarlier: vi.fn(),
    showFrom,
  };
  source.runs = new Map();
  if (!live) {
    vi.spyOn(conversations, "useConversation").mockReturnValue(conversation);
    vi.spyOn(workflows, "useWorkflowRuns").mockImplementation(() => ({
      runs: source.runs,
      unreadable: new Set(),
      failed: new Set(),
      incomplete: false,
      error: undefined,
      refresh: source.no,
    }));
  }
  source.tree = {
    ...source.tree,
    nodes: all.map((turn, i) => ({
      id: turn.header.id,
      parent: all[i - 1]?.header.id ?? null,
      leaf: "leaf",
      current: true,
      text: turn.steps[0].text,
      at: turn.header.at,
    })),
  };
  const command = vi.fn();
  const client = new ServiceClient(transport({ workbenchCommand: command }));
  const ready = {
    status: "ready" as const,
    epoch: "epoch",
    attachmentVersion: 1,
  };
  const props = {
    mobile: false,
    canCancelWorkflow: (_run: WorkflowRun) => false,
    onOpenAgent: vi.fn(),
  };
  const draw = (id = "chat") => {
    source.mode.state.id = id;
    source.context.context.id = id;
    if (conversation.summary && conversation.summary.id !== id)
      conversation.summary = { ...conversation.summary, id };
    act(() => {
      root.render(
        <ChatWorkspace
          key={id}
          id={id}
          client={client}
          enabled
          workspaceId="workspace"
          initialCwd="/project"
          modelAvailability={ready}
          onModelChanged={source.no}
          onChanged={source.no}
          onReferenceUsed={source.no}
          {...props}
        />,
      );
    });
  };
  const pane = () => container.one(".chat-messages");
  const textarea = () => container.one(".chat-composer").one("textarea");
  const row = (ordinal: number) => {
    const id = readId(ordinal);
    const node = pane().children.find((n) => n.dataset.lazyId === id);
    if (!node) throw Error(`missing row ${ordinal}`);
    return node;
  };
  const frame = () => {
    const pending = [...frames.values()];
    frames.clear();
    act(() => {
      for (const callback of pending) callback(0);
    });
    return pending.length;
  };
  const resize = (target: HostNode) => {
    const watching = [...observers].filter((o) => o.targets.has(target));
    expect(watching.length).toBeGreaterThan(0);
    act(() => {
      for (const observer of watching) observer.callback();
    });
    frame();
  };
  const prepend = (start: number) => {
    doc.first = start;
    doc.extent = (count - start) * 200;
    conversation.earlier = start > 0;
    conversation.turns = all.slice(start);
    draw();
  };
  // React delegates input/click to the root; scroll listens on the pane.
  const fire = (target: HostNode, type: string, data = {}) => {
    const event = Object.assign(
      new Event(type, { bubbles: true, cancelable: true }),
      data,
    );
    Object.defineProperty(event, "target", { value: target });
    act(() => {
      (type === "scroll" ? target : container).dispatchEvent(event);
    });
    return event;
  };
  const scroll = (top: number) => {
    const element = pane();
    element.scrollTop = top;
    fire(element, "scroll");
  };
  function edit(text: string, inputType = "insertText", cursor = text.length) {
    const field = textarea();
    field.value = text;
    field.setSelectionRange(cursor, cursor);
    fire(field, "input", {
      inputType,
      data: inputType.startsWith("history") ? null : text.slice(-1),
      isComposing: inputType === "insertCompositionText",
    });
    expect(field.value).toBe(text);
    expect(field.defaultValue).toBe(text);
    expect(storage.get("cadence:draft:workspace:chat")).toBe(text);
  }
  return {
    root,
    client,
    ready,
    doc,
    container,
    command,
    conversation,
    props,
    showFrom,
    draw,
    frame,
    resize,
    row,
    pane,
    textarea,
    prepend,
    fire,
    scroll,
    edit,
    clear: () => act(() => root.render(null)),
    close: () => act(() => root.unmount()),
  };
}

it("folds the second design choice without disturbing the saved row, editors, reading position or chat focus", () => {
  const previous = source.mode.state;
  const design = reviseDesign(
    newDesign(crypto.randomUUID(), {
      questions: designQuestionsFixture.map((q) => ({
        ...q,
        question: `${q.question} ${"阅读时如何比较这些选项？".repeat(12)}`,
        options: q.options.map((o) => ({
          ...o,
          label: `${o.label} ${"unbroken".repeat(24)}`,
        })),
      })),
    }),
    [{ question: "motion", option: "strong" }],
    true,
  );
  source.mode.state = { ...previous, enabled: true, design };
  const f = workspace(15);
  try {
    f.draw();
    const card = f.container.one(".design-card");
    const button = (name: string) => {
      const found = card
        .all("button")
        .filter((b) =>
          [b.getAttribute("aria-label"), b.textContent].includes(name),
        );
      expect(found, name).toHaveLength(1);
      return found[0];
    };
    const click = (name: string) => f.fire(button(name), "click");
    click("Review choices");
    const toggle = button("Collapse design choices");
    const body = card.one(".design-body");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(body.getAttribute("id"));
    expect(body.getAttribute("id")).toBeTruthy();
    expect(card.closest("form")).toBeNull();
    expect(card.parentNode === f.textarea().closest("form")?.parentNode).toBe(
      true,
    );
    expect(f.pane().closest(".chat-workspace")?.attrs.has("inert")).toBe(false);
    const header = card.one("header");
    expect(header.contains(toggle)).toBe(true);
    expect(header.one("nav").all("button")).toHaveLength(3);
    click("Next question");
    expect(header.one("h3").textContent).toBe(design.questions[2].question);
    expect(header.one("nav").textContent).toContain("2 / 2");
    expect(button("Next question").attrs.has("disabled")).toBe(true);
    expect(card.all("nav")).toHaveLength(1);
    const [recommended, chosen] = card.one(".design-options").all("button");
    recommended.focus();
    expect(recommended.textContent).toContain("Recommended");
    expect(recommended.textContent).toContain(
      design.questions[2].options[0].label,
    );
    expect(recommended.getAttribute("aria-pressed")).toBe("false");
    expect(recommended.all(".design-check")).toHaveLength(0);
    expect(chosen.getAttribute("aria-pressed")).toBe("true");
    expect(chosen.one(".design-check").getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(
      f.fire(recommended, "keydown", { key: "1", isComposing: true })
        .defaultPrevented,
    ).toBe(false);
    expect(
      f.fire(recommended, "keydown", { key: "1", keyCode: 229 })
        .defaultPrevented,
    ).toBe(false);
    click("Other idea");
    const input = card.one("textarea");
    input.focus();
    f.fire(input, "focusin");
    const note = "保留我的输入";
    // Simulate a browser edit, not an assignment through React's value tracker.
    Object.getOwnPropertyDescriptor(HostNode.prototype, "value")?.set?.call(
      input,
      note,
    );
    f.fire(input, "input");
    f.fire(input, "keyup", { key: "a" });
    expect(input.defaultValue).toBe(note);
    for (const key of ["1", "ArrowLeft", "Escape"])
      expect(f.fire(input, "keydown", { key }).defaultPrevented).toBe(false);
    f.fire(input, "focusout");
    // Native details opens without React; its state belongs to this question.
    card.one("details").setAttribute("open", "");
    f.scroll(800);
    f.fire(toggle, "click");
    expect(f.doc.activeElement === toggle).toBe(true);
    expect(button("Expand design choices") === toggle).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body.attrs.has("hidden")).toBe(true);
    expect(card.all("button").filter((b) => !body.contains(b))).toHaveLength(1);
    expect(header.textContent).toContain(design.questions[2].question);
    expect(header.textContent).toContain("2 / 2");
    expect(f.fire(toggle, "keydown", { key: "1" }).defaultPrevented).toBe(
      false,
    );
    const chat = f.textarea();
    chat.focus();
    f.edit("separate draft");
    f.conversation.turns = [
      ...f.conversation.turns.slice(0, -1),
      loaded(14, "New reply"),
    ];
    source.mode.state = structuredClone(source.mode.state);
    f.draw();
    f.resize(f.pane());
    expect(f.pane().scrollTop).toBe(800);
    expect(body.attrs.has("hidden")).toBe(true);
    click("Expand design choices");
    f.resize(f.pane());
    expect(f.pane().scrollTop).toBe(800);
    expect(f.doc.activeElement === chat).toBe(true);
    expect(body.attrs.has("hidden")).toBe(false);
    expect(card.one("textarea").value).toBe(note);
    expect(card.one("details").attrs.has("open")).toBe(true);
    expect(
      card.one(".design-options").all("button")[1].getAttribute("aria-pressed"),
    ).toBe("true");
    expect(f.textarea().value).toBe("separate draft");
    f.edit("still chatting");
    f.scroll(f.doc.extent);
    click("Collapse design choices");
    Object.assign(f.pane(), { clientHeight: 760 });
    f.resize(f.pane());
    expect(f.pane().scrollTop).toBe(f.doc.extent - 760);
    click("Expand design choices");
    Object.assign(f.pane(), { clientHeight: 600 });
    f.resize(f.pane());
    expect(f.pane().scrollTop).toBe(f.doc.extent - 600);
    click("Close choices");
    expect(card.all("textarea")).toHaveLength(0);
    expect(f.textarea().value).toBe("still chatting");
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
    source.mode.state = previous;
  }
});

it("keeps folding local to a conversation and batch, including a remount; keyboard navigation never submits", () => {
  const previous = source.mode.state;
  const draft = newDesign(crypto.randomUUID(), {
    questions: designQuestionsFixture,
  });
  source.mode.state = { ...previous, enabled: true, design: draft };
  const f = workspace(4);
  try {
    f.draw();
    const card = () => f.container.one(".design-card");
    const toggle = () => card().one(".design-toggle");
    const key = (key: string) =>
      f.fire(card().one(".design-options").all("button")[0], "keydown", {
        key,
      });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(key("ArrowRight").defaultPrevented).toBe(true);
    expect(card().one("h3").textContent).toBe("Which motion?");
    key("ArrowLeft");
    expect(card().one("h3").textContent).toBe("Where should glass appear?");
    key("Escape");
    expect(card().textContent).toContain("Resume choices");
    f.fire(card().one("button"), "click");
    expect(card().one("h3").textContent).toBe("Where should glass appear?");
    f.fire(toggle(), "click");
    f.clear();
    f.draw();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    f.draw("different");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    f.fire(toggle(), "click");
    source.mode.state = {
      ...source.mode.state,
      design: { ...draft, id: crypto.randomUUID() },
    };
    f.draw("different");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
    source.mode.state = previous;
  }
});

it("submission retires the draft fold; explicitly reopening a folded review reveals the same editor", () => {
  const previous = source.mode.state;
  const draft = newDesign(crypto.randomUUID(), {
    questions: designQuestionsFixture,
  });
  const foldKey = `cadence:draft:workspace:chat:design:${draft.id}`;
  source.mode.state = { ...previous, enabled: true, design: draft };
  const f = workspace(4);
  const card = () => f.container.one(".design-card");
  const review = () =>
    f.fire(f.container.one(".design-line").one("button"), "click");
  const fold = () => f.fire(card().one(".design-toggle"), "click");
  try {
    f.draw();
    fold();
    expect(sessionStorage.getItem(foldKey)).toBe("surface");
    // The submission can arrive from another client, without a local save.
    source.mode.state = {
      ...source.mode.state,
      revision: 1,
      design: reviseDesign(draft, [], true),
    };
    f.draw();
    expect(sessionStorage.getItem(foldKey)).toBeNull();
    review();
    const body = card().one(".design-body");
    expect(body.attrs.has("hidden")).toBe(false);
    f.fire(card().one("nav").all("button")[2], "click");
    f.fire(body.one(".design-tools").all("button")[0], "click");
    const editor = body.one("textarea");
    fold();
    source.mode.state = structuredClone(source.mode.state);
    f.draw();
    expect(body.attrs.has("hidden")).toBe(true);
    review();
    expect(body.attrs.has("hidden")).toBe(false);
    expect(card().one("textarea") === editor).toBe(true);
    expect(card().one("h3").textContent).toBe("Which motion?");
    fold();
    expect(sessionStorage.getItem(foldKey)).toBeNull();
    f.clear();
    // A tab may still have a fold from before it observed the submission.
    sessionStorage.setItem(foldKey, "motion");
    f.draw();
    expect(sessionStorage.getItem(foldKey)).toBeNull();
    f.fire(card().one("button"), "click");
    expect(card().one(".design-body").attrs.has("hidden")).toBe(false);
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
    source.mode.state = previous;
  }
});

it.each([false, true])(
  "Escape dismisses the question list before leaving the choices (review: %s)",
  (reviewing) => {
    const previous = source.mode.state;
    const draft = newDesign(crypto.randomUUID(), {
      questions: designQuestionsFixture,
    });
    source.mode.state = {
      ...previous,
      enabled: true,
      design: reviewing ? reviseDesign(draft, [], true) : draft,
    };
    const f = workspace(4);
    try {
      f.draw();
      const card = f.container.one(".design-card");
      if (reviewing) f.fire(card.one("button"), "click");
      const progress = card.one("nav").all("button")[1];
      f.fire(progress, "click");
      expect(progress.getAttribute("aria-expanded")).toBe("true");
      const row = card.one(".design-jump").all("button")[1];
      row.focus();
      const pressEscape = (target: HostNode) =>
        f.fire(target, "keydown", { key: "Escape" });
      expect(pressEscape(row).defaultPrevented).toBe(true);
      expect(card.all(".design-jump")).toHaveLength(0);
      expect(progress.getAttribute("aria-expanded")).toBe("false");
      expect(f.doc.activeElement === progress).toBe(true);
      expect(card.one("h3").textContent).toBe("Where should glass appear?");
      pressEscape(progress);
      expect(card.textContent).toContain(
        reviewing ? "Review choices" : "Resume choices",
      );
      expect(f.command).not.toHaveBeenCalled();
    } finally {
      f.close();
      source.mode.state = previous;
    }
  },
);

it("narrowing an open question list to one question retires it so Escape leaves immediately", () => {
  const previous = source.mode.state;
  const base = newDesign(crypto.randomUUID(), {
    questions: designQuestionsFixture.slice(0, 2),
  });
  const expanded = reviseDesign(
    base,
    [{ question: "surface", option: "everywhere" }],
    false,
  );
  const narrowed = reviseDesign(
    expanded,
    [{ question: "surface", option: "frames" }],
    false,
  );
  source.mode.state = { ...previous, enabled: true, design: expanded };
  const f = workspace(4);
  try {
    f.draw();
    const card = f.container.one(".design-card");
    f.fire(card.one("nav").all("button")[1], "click");
    expect(card.all(".design-jump")).toHaveLength(1);
    source.mode.state = {
      ...source.mode.state,
      revision: 1,
      design: narrowed,
    };
    f.draw();
    expect(card.all("nav")).toHaveLength(0);
    expect(card.all(".design-jump")).toHaveLength(0);
    // Re-expanding later does not pop the retired jump list back open.
    const reopened = reviseDesign(
      narrowed,
      [{ question: "surface", option: "everywhere" }],
      false,
    );
    source.mode.state = {
      ...source.mode.state,
      revision: 2,
      design: reopened,
    };
    f.draw();
    expect(card.all(".design-jump")).toHaveLength(0);
    expect(card.one("nav").all("button")[1].getAttribute("aria-expanded")).toBe(
      "false",
    );
    // Open again, narrow to one question, and confirm Escape pauses on the first press.
    f.fire(card.one("nav").all("button")[1], "click");
    expect(card.all(".design-jump")).toHaveLength(1);
    source.mode.state = {
      ...source.mode.state,
      revision: 3,
      design: reviseDesign(
        reopened,
        [{ question: "surface", option: "frames" }],
        false,
      ),
    };
    f.draw();
    const option = card.one(".design-options").all("button")[0];
    option.focus();
    expect(f.fire(option, "keydown", { key: "Escape" }).defaultPrevented).toBe(
      true,
    );
    expect(card.textContent).toContain("Resume choices");
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
    source.mode.state = previous;
  }
});

// Count completed row/rail projections, not ChatTurnView renders (those are
// already memoized). Recognize the full set of numbered buttons in either
// rail layout. Count actual version entries inserted for these exact rows.
function projections(turns: LoadedTurn[]) {
  const size = turns.length;
  const versions = new Map(
    turns.map((turn) => [
      turn.header.id,
      turn.steps.reduce(
        (n, step) => n + step.text.length + 1,
        turn.header.status.length,
      ),
    ]),
  );
  let messages = 0;
  let questions = 0;
  let entries = 0;
  const map = Array.prototype.map;
  const set = Map.prototype.set;
  Array.prototype.map = new Proxy(map, {
    apply(method, items, args) {
      const result = Reflect.apply(method, items, args);
      if (result.length !== size) return result;
      const first = result[0];
      if (!isValidElement<{ className?: string }>(first)) return result;
      if (items[0]?.turn === turns[0]) messages++;
      if (first.props.className?.startsWith("qn-")) questions++;
      return result;
    },
  });
  Map.prototype.set = new Proxy(set, {
    apply(method, target, args) {
      const [key, value] = args;
      if (typeof value === "number" && versions.get(key) === value) entries++;
      return Reflect.apply(method, target, args);
    },
  });
  return {
    take() {
      const counts = { size, messages, questions, indexes: entries / size };
      messages = 0;
      questions = 0;
      entries = 0;
      return counts;
    },
    stop() {
      Array.prototype.map = map;
      Map.prototype.set = set;
    },
  };
}

function verifyUpdates(f: ReturnType<typeof workspace>, size: number) {
  const last = size - 1;
  const { conversation, props, container } = f;
  expect(f.row(last).textContent).toContain("Initial reply");
  conversation.turns = [
    ...conversation.turns.slice(0, last),
    loaded(last, "Updated reply"),
  ];
  f.draw();
  expect(f.row(last).textContent).toContain("Updated reply");
  source.tree = {
    ...source.tree,
    nodes: source.tree.nodes.map((node, i) =>
      i === 1 ? { ...node, text: "New question" } : node,
    ),
  };
  f.draw();
  const buttons = container.all(size === 10 ? ".qn-bar" : ".qn-list-item");
  expect(buttons[1].getAttribute("aria-label")).toBe("2. New question");
  const run: WorkflowRun = {
    id: "run",
    epoch: "epoch",
    goal: "Inserted workflow",
    phase: "implementing",
    status: "running",
    notice: "",
    steps: [],
    mergedCommit: null,
    humanReviewed: false,
    diagnostics: {
      acceptedAt: 150,
      acquiredAt: null,
      settledAt: null,
      owner: {
        version: "fixture",
        build: "fixture",
        entry: "fixture",
        pid: 1,
        node: "fixture",
        platform: "fixture",
        startedAt: 1,
      },
    },
  };
  source.runs = new Map([[run.id, run]]);
  conversation.runs = [run.id];
  f.draw();
  const line = container.one(".workflow-line");
  expect(line.one(".workflow-line-goal").textContent).toBe(run.goal);
  const children = f.pane().children;
  expect(children[children.indexOf(f.row(0)) + 1] === line).toBe(true);
  expect(line.one(".workflow-line-stop").attrs.has("disabled")).toBe(true);
  props.canCancelWorkflow = (current) => current === run;
  f.draw();
  expect(line.one(".workflow-line-stop").attrs.has("disabled")).toBe(false);
  f.fire(line.one(".workflow-line-open"), "click");
  expect(line.one(".workflow-line-body").textContent).toContain(
    "Current activity",
  );
  expect(
    line.one(".workflow-record-toggle").getAttribute("aria-expanded"),
  ).toBe("false");
  expect(props.onOpenAgent).not.toHaveBeenCalled();
}

it("keeps running research in the deck once, with exact-run actions and a settled history row", async () => {
  const f = workspace(10);
  const run: WorkflowRun = {
    id: crypto.randomUUID(),
    epoch: crypto.randomUUID(),
    goal: "分析当前 Cadence 项目是否存在 bug 或严重设计问题",
    phase: "research",
    status: "running",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [1, 2, 3, 4].map((n) => ({
      id: `research-${n}`,
      childRunId: crypto.randomUUID(),
      kind: "research",
      status: "running",
      text: "",
      exitCode: null,
      truncated: false,
    })),
  };
  const show = (...runs: WorkflowRun[]) => {
    source.runs = new Map(runs.map((r) => [r.id, r]));
    f.conversation.runs = runs.map((r) => r.id);
    f.draw();
  };
  try {
    show(run);
    const deck = f.container.one(".execution-deck");
    expect(f.pane().all(".workflow-line")).toHaveLength(0);
    expect(deck.one(".deck-goal").textContent).toBe(run.goal);
    expect(deck.textContent).not.toContain("Waiting for parallel steps");
    expect(deck.all(".deck-shortcut").map((el) => el.textContent)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(deck.all(".deck-details")).toHaveLength(0);
    const goal = deck.one(".deck-goal");
    const originalPane = f.pane();
    f.edit("Keep this draft");
    f.scroll(120);
    f.fire(goal, "click");
    const details = deck.one(".deck-details");
    expect(details.textContent).toContain(run.goal);
    expect(details.textContent).toContain("researching");
    expect(details.all(".deck-row-open")).toHaveLength(4);
    expect(details.all(".workflow-timeline")).toHaveLength(0);
    expect(goal.getAttribute("aria-controls")).toBe(details.getAttribute("id"));
    expect(deck.one(".deck-toggle").getAttribute("aria-expanded")).toBe("true");
    f.fire(goal, "click");
    expect(deck.all(".deck-details")).toHaveLength(0);
    expect(f.pane()).toBe(originalPane);
    expect(f.pane().scrollTop).toBe(120);
    expect(f.textarea().value).toBe("Keep this draft");
    expect(f.props.onOpenAgent).not.toHaveBeenCalled();
    f.fire(deck.all(".deck-shortcut")[1], "click");
    expect(f.props.onOpenAgent).toHaveBeenLastCalledWith({
      runId: run.id,
      stepId: "research-2",
      label: "Research 02",
    });
    expect(deck.one(".workflow-line-stop").attrs.has("disabled")).toBe(true);

    const failed = {
      ...run.steps[0],
      id: "research-5",
      status: "failed" as const,
      text: "Provider unavailable",
    };
    show({ ...run, steps: [...run.steps, failed] });
    const toggle = deck.one(".deck-toggle");
    expect(toggle.textContent).toContain("+1");
    expect(toggle.one(".deck-issues").textContent).toBe("1");
    expect(deck.textContent).not.toContain(failed.text);
    f.fire(toggle, "click");
    expect(deck.one(".deck-details").textContent).toContain(failed.text);
    expect(deck.all(".deck-row-open")).toHaveLength(5);
    expect(deck.all(".deck-peek")).toHaveLength(0);
    expect(deck.all(".deck-row-name")[1].textContent).toBe("Research 02");
    f.fire(deck.all(".deck-row-open")[4], "click");
    expect(f.props.onOpenAgent).toHaveBeenLastCalledWith({
      runId: run.id,
      stepId: failed.id,
      label: "Research 05",
    });
    expect(deck.all(".deck-details")).toHaveLength(0);
    f.fire(toggle, "click");
    act(() => {
      f.doc.dispatchEvent(
        Object.assign(new Event("keydown"), { key: "Escape" }),
      );
    });
    expect(deck.all(".deck-details")).toHaveLength(0);
    expect(f.doc.activeElement).toBe(toggle);
    f.fire(toggle, "click");
    act(() => {
      f.doc.dispatchEvent(new Event("pointerdown"));
    });
    expect(deck.all(".deck-details")).toHaveLength(0);

    const other = { ...run, id: crypto.randomUUID(), goal: "Another question" };
    show(run, other);
    f.fire(deck.one(".deck-goal"), "click");
    expect(
      deck.all(".deck-run-header").map((el) => el.one("strong").textContent),
    ).toEqual([run.goal, other.goal]);
    f.fire(deck.one(".deck-goal"), "click");
    expect(f.props.onOpenAgent).toHaveBeenCalledTimes(2);
    expect(
      f
        .pane()
        .all(".workflow-line-goal")
        .map((el) => el.textContent),
    ).toEqual([run.goal, other.goal]);
    expect(f.pane().all(".workflow-line-stop")).toHaveLength(2);

    const last: WorkflowRun = {
      ...run,
      steps: run.steps.map((step, i) =>
        i === 0 ? step : { ...step, status: "completed" },
      ),
    };
    f.props.canCancelWorkflow = (target) => target === last;
    show(last);
    expect(deck.one(".deck-goal").textContent).toBe(last.goal);
    expect(deck.all(".deck-shortcut")[1].getAttribute("title")).toContain(
      "Research 02 · completed",
    );
    const command = vi.spyOn(f.client, "workbenchCommand").mockResolvedValue({
      kind: "error",
      error: publicError("conflict"),
    });
    f.fire(deck.one(".workflow-line-stop"), "click");
    expect(deck.textContent).toContain("Stopping…");
    await act(async () => {
      await command.mock.results[0].value;
    });
    expect(command).toHaveBeenCalledExactlyOnceWith({
      kind: "workflow-cancel",
      runId: run.id,
      epoch: run.epoch,
      commandId: expect.any(String),
    });
    expect(deck.one(".workflow-line-reason").textContent).toBe(
      "Another operation is in progress.",
    );
    expect(deck.one(".workflow-line-stop").attrs.has("disabled")).toBe(false);

    const settling: WorkflowRun = {
      ...last,
      steps: last.steps.map((step) => ({ ...step, status: "completed" })),
    };
    show(settling);
    f.fire(deck.one(".deck-goal"), "click");
    expect(deck.one(".deck-counts").textContent).toContain("4 / 4 completed");
    expect(deck.one(".deck-heading").textContent).not.toContain(
      "Workflow completed",
    );
    show({ ...settling, status: "completed", phase: "finished" });
    expect(deck.one(".deck-heading").textContent).toContain(
      "Workflow completed",
    );
    // Roster retirement precedes a fresh conversation observation. Never show
    // old data during the gap, but recover the explicit disclosure afterwards.
    const flows = vi.mocked(workflows.useWorkflowRuns);
    const gap = {
      ...flows.mock.results.at(-1)?.value,
      runs: new Map(),
      incomplete: true,
    };
    show();
    expect(flows.mock.calls.at(-1)?.[2]).toContain(run.id);
    expect(f.container.all(".execution-deck")).toHaveLength(0);
    flows.mockReturnValueOnce(gap);
    f.draw();
    expect(f.container.all(".execution-deck")).toHaveLength(0);
    show({ ...settling, status: "completed", phase: "finished" });
    expect(f.container.one(".deck-heading").textContent).toContain(
      "Workflow completed",
    );
    f.fire(f.container.one(".deck-toggle"), "click");
    expect(f.container.all(".execution-deck")).toHaveLength(0);
    show();
    expect(flows.mock.calls.at(-1)?.[2]).not.toContain(run.id);
    show({ ...settling, status: "completed", phase: "finished" });
    expect(f.container.all(".execution-deck")).toHaveLength(0);
    const line = f.pane().one(".workflow-line.completed");
    expect(line.one(".workflow-line-goal").textContent).toBe(run.goal);
    f.fire(line.one(".workflow-line-open"), "click");
    expect(line.all(".workflow-parallel-card")).toHaveLength(4);
    show(run);
    f.fire(f.container.one(".deck-toggle"), "click");
    flows.mockReturnValueOnce(gap);
    f.draw();
    show({ ...run, epoch: crypto.randomUUID() });
    expect(f.container.all(".deck-details")).toHaveLength(0);
    show(run);
    f.fire(f.container.one(".deck-toggle"), "click");
    flows.mockReturnValueOnce({ ...gap, unreadable: new Set([run.id]) });
    show();
    show(run);
    expect(f.container.all(".deck-details")).toHaveLength(0);
  } finally {
    f.close();
  }
});

it("keeps the phone's workflow and Stop in the conversation across layout switches", async () => {
  const f = workspace(10);
  const run: WorkflowRun = {
    id: crypto.randomUUID(),
    epoch: crypto.randomUUID(),
    goal: "Inspect the mobile workspace",
    phase: "research",
    status: "running",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [1, 2].map((n) => ({
      id: `research-${n}`,
      childRunId: crypto.randomUUID(),
      kind: "research",
      status: "running",
      text: "",
      exitCode: null,
      truncated: false,
      live: { toolCount: 1, contextTokens: 32, contextWindow: 100 },
    })),
  };
  try {
    source.runs = new Map([[run.id, run]]);
    f.conversation.runs = [run.id];
    f.props.canCancelWorkflow = (target) => target === run;
    f.draw();
    f.edit("Keep my draft");
    f.fire(f.container.one(".deck-goal"), "click");
    expect(f.container.all(".deck-details")).toHaveLength(1);
    f.props.mobile = true;
    f.draw();
    expect(f.container.all(".execution-deck")).toHaveLength(0);
    const line = f.pane().one(".workflow-line");
    expect(line.one(".workflow-line-goal").textContent).toBe(run.goal);
    expect(line.all(".workflow-line-body")).toHaveLength(0);
    expect(line.all(".workflow-parallel-card")).toHaveLength(0);
    f.fire(line.one(".workflow-line-open"), "click");
    expect(line.all(".workflow-parallel-card")).toHaveLength(2);
    expect(f.props.onOpenAgent).not.toHaveBeenCalled();
    f.fire(line.one(".workflow-line-open"), "click");
    const command = vi
      .spyOn(f.client, "workbenchCommand")
      .mockResolvedValue({ kind: "error", error: publicError("conflict") });
    f.fire(line.one(".workflow-line-stop"), "click");
    await act(async () => {
      await command.mock.results[0].value;
    });
    expect(command).toHaveBeenCalledExactlyOnceWith({
      kind: "workflow-cancel",
      runId: run.id,
      epoch: run.epoch,
      commandId: expect.any(String),
    });
    expect(line.one(".workflow-line-reason").textContent).toBe(
      "Another operation is in progress.",
    );
    f.props.mobile = false;
    f.draw();
    expect(f.container.one(".deck-goal").textContent).toBe(run.goal);
    expect(
      f.container.all(".deck-percent").map((el) => el.textContent),
    ).toEqual(["32%", "32%"]);
    expect(f.pane().all(".workflow-line")).toHaveLength(0);
    expect(f.textarea().value).toBe("Keep my draft");
  } finally {
    f.close();
  }
});

it("recovers transcript and workflow rendering independently without replacing the draft editor", () => {
  vi.spyOn(console, "error").mockImplementation(source.no);
  const f = workspace(2);
  const run = longRun();
  f.conversation.runs = [run.id];
  source.runs = new Map([[run.id, run]]);
  try {
    f.draw();
    f.edit("unfinished draft");
    const editor = f.textarea();
    const pane = f.pane();
    let broken = true;
    const Deck = decks.ExecutionDeck;
    vi.spyOn(decks, "ExecutionDeck").mockImplementation((props) => {
      if (broken) throw Error("broken workflow");
      return <Deck {...props} />;
    });
    f.draw();
    expect(f.pane()).toBe(pane);
    expect(f.textarea()).toBe(editor);
    const workflowError = f.container.one(".section-boundary-workflow");
    broken = false;
    f.fire(workflowError.one("button"), "click");
    expect(f.container.all(".section-boundary-workflow")).toHaveLength(0);
    broken = true;
    const Transcript = transcript.ChatTranscript;
    vi.spyOn(transcript, "ChatTranscript").mockImplementation((props) => {
      if (broken) throw Error("broken messages");
      return <Transcript {...props} />;
    });
    f.draw();
    const listError = f.container.one(".section-boundary-transcript");
    expect(f.textarea()).toBe(editor);
    expect(editor.value).toBe("unfinished draft");
    f.edit("still editing");
    broken = false;
    f.fire(listError.one("button"), "click");
    expect(f.pane().textContent).toContain("Initial reply");
    expect(f.textarea()).toBe(editor);
    expect(editor.value).toBe("still editing");
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("announces observed reply settlement once, never historical or streamed text", () => {
  const f = workspace(2);
  const summary = f.conversation.summary!;
  const show = (status: typeof summary.status) => {
    f.conversation.summary = { ...summary, status };
    f.draw();
  };
  try {
    f.draw();
    const region = f.container.one(".reply-announcement");
    expect(region.getAttribute("role")).toBe("status");
    expect(region.textContent).toBe("");
    show("running");
    for (const body of ["Draft", "Draft reply"]) {
      f.conversation.turns = [loaded(0), loaded(1, body)];
      f.draw();
      expect(f.pane().textContent).toContain(body);
      expect(region.textContent).toBe("");
    }
    show("completed");
    expect(region.textContent).toBe("Reply completed.");
    const announcement = region.firstChild;
    show("completed");
    expect(region.firstChild).toBe(announcement);
    show("starting");
    expect(region.textContent).toBe("");
    show("failed");
    expect(region.textContent).toBe("Reply failed.");
    show("running");
    f.conversation.cached = true;
    show("completed");
    f.conversation.cached = false;
    show("completed");
    expect(region.textContent).toBe("");
  } finally {
    f.close();
  }
});

it("retires cached history and transcript together when App observes a replacement workspace", async () => {
  vi.useFakeTimers();
  const f = workspace(1, 0, true);
  vi.stubGlobal("history", { replaceState: vi.fn() });
  const id = crypto.randomUUID();
  location.hash = `#chat=${id}`;
  const project = { id: "a".repeat(64), path: "/p", cwd: "/p", epoch: null };
  const chat = {
    ...f.conversation.summary!,
    id,
    updatedAt: Date.now(),
    title: "Previous workspace",
  };
  const cache = new ConversationViewCache();
  cache.put(id, null, {
    summary: chat,
    leaf: chat.leaf,
    pinned: false,
    branches: 1,
    runs: [],
    count: 1,
    first: 0,
    turns: toCachedTurns(f.conversation.turns),
    scrollTop: 0,
    stick: true,
    measuredHeights: new Map(),
  });
  const api = { ...browserClient(), client: f.client };
  vi.spyOn(f.client, "workbenchRead").mockResolvedValue({
    kind: "error",
    error: publicError("unavailable"),
  });
  vi.spyOn(shell, "AppShell").mockImplementation(
    ({ navigation, content, status }) => (
      <>
        {navigation}
        {content}
        {status}
      </>
    ),
  );
  let workspaceId: string | undefined;
  const useObservation = projects.useProjectObservation;
  vi.spyOn(projects, "useProjectObservation").mockImplementation(
    function useObservedProject(_id, _epoch, access) {
      const initial = useObservation(undefined, null, access);
      return workspaceId === undefined
        ? initial
        : {
            ...initial,
            readiness: "stopped",
            value: {
              kind: "project-observation",
              status: "stopped",
              epoch: null,
              workspaceId,
            },
          };
    },
  );
  const draw = () =>
    act(async () => {
      f.root.render(
        <App
          api={api}
          project={project}
          projectCache={cache}
          projectSnapshot={{
            observedWorkspace: true,
            workspaceId: "original",
            chatsHead: [chat],
          }}
        />,
      );
    });
  try {
    await draw();
    const editor = f.textarea();
    expect(f.container.one(".lp-panel").textContent).toContain(chat.title);
    expect(f.pane().textContent).toContain("Initial reply");
    vi.spyOn(console, "error").mockImplementation(source.no);
    const groups = vi.spyOn(calendar, "groupByTime").mockImplementation(() => {
      throw Error("broken history");
    });
    const sample = vi.spyOn(latency, "useLatency").mockImplementation(() => {
      throw Error("broken status");
    });
    await draw();
    expect(f.pane().textContent).toContain("Initial reply");
    groups.mockRestore();
    sample.mockRestore();
    f.fire(f.container.one(".section-boundary-sidebar").one("button"), "click");
    expect(f.container.one(".lp-panel").textContent).toContain(chat.title);
    f.fire(f.container.one(".section-boundary-status").one("button"), "click");
    expect(f.container.all(".section-boundary")).toHaveLength(0);
    expect(f.textarea()).toBe(editor);
    workspaceId = "replacement";
    await draw();
    expect(f.container.one(".lp-panel").textContent).not.toContain(chat.title);
    expect(f.pane().textContent).not.toContain("Initial reply");
    expect(f.textarea()).toBe(editor);
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("keeps an expanded App sidebar memoized across shell updates and a failed palette", async () => {
  vi.useFakeTimers();
  const f = workspace(1);
  vi.stubGlobal("history", { replaceState: vi.fn() });
  vi.stubGlobal("HTMLElement", HostNode);
  const api = { ...browserClient(), client: f.client };
  const run = longRun();
  const allocationSignal = new AbortController().signal;
  const useWorkspace = viewers.useWorkspace;
  vi.spyOn(viewers, "useWorkspace").mockImplementation(
    function useRosterViewer(client, scope, _enabled, epoch, access) {
      return {
        ...useWorkspace(client, scope, false, epoch, access),
        attached: true,
        epoch: run.epoch,
        allocationSignal,
      };
    },
  );
  vi.spyOn(f.client, "workbenchRead").mockImplementation(async (request) => {
    if (request.kind === "workflow-active")
      return { kind: "ok", value: { kind: request.kind, runs: [run] } };
    throw Error(request.kind);
  });
  // Exercise App's real navigation slot and memo props without mounting the
  // unrelated inspector or starting a live viewer.
  vi.spyOn(shell, "AppShell").mockImplementation(
    ({ navigation, notices, modalOpen }) => (
      <main inert={modalOpen || undefined}>
        {notices}
        {navigation}
      </main>
    ),
  );
  const grouped = vi.spyOn(calendar, "groupByTime");
  const draw = (notice: string) =>
    act(async () => f.root.render(<App api={api} notices={notice} />));
  try {
    await lazyViews.LazyWorkflowCard.preload();
    await draw("before");
    const row = f.container.one(".history-run").one(".session-item");
    await act(async () => {
      f.fire(row, "click");
    });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(grouped).toHaveBeenCalled();
    grouped.mockClear();
    await draw("updated notice");
    expect(f.container.textContent).toContain("updated notice");
    expect(grouped).not.toHaveBeenCalled();
    vi.spyOn(console, "error").mockImplementation(source.no);
    vi.spyOn(lazyViews, "LazyCommandPalette").mockImplementation(() => {
      throw Error("broken palette");
    });
    const search = f.container
      .all("button")
      .find(
        (button) => button.getAttribute("aria-label") === "Search all messages",
      );
    if (!search) throw Error("missing history search");
    f.fire(search, "click");
    expect(f.container.one("main").attrs.has("inert")).toBe(true);
    f.fire(f.container.one("dialog").one(".dialog-close"), "click");
    expect(f.container.one("main").attrs.has("inert")).toBe(false);
    expect(grouped).not.toHaveBeenCalled();
    f.fire(row, "click");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(grouped).toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("twenty independent draft edits leave ten and five hundred loaded chat projections untouched", () => {
  const deltas = [10, 500].map((size) => {
    const f = workspace(size);
    const probe = projections(f.conversation.turns);
    try {
      f.draw();
      f.frame();
      f.frame();
      const rail = f.container.one(".qn-rail");
      expect(rail.matches(".many")).toBe(size === 500);
      const buttons = rail.all(size === 10 ? ".qn-bar" : ".qn-list-item");
      expect(buttons).toHaveLength(size);
      expect(f.pane().all("[data-lazy-id]")).toHaveLength(size);
      const start = probe.take();
      expect(start.messages).toBeGreaterThan(0);
      expect(start.questions).toBeGreaterThan(0);
      expect(start.indexes).toBeGreaterThanOrEqual(1);
      for (let i = 1; i <= 20; i++) f.edit("a".repeat(i));
      const extra = probe.take();
      probe.stop();
      verifyUpdates(f, size);
      return extra;
    } finally {
      probe.stop();
      f.close();
    }
  });
  expect(deltas, "draft-only full projection counts").toEqual([
    { size: 10, messages: 0, questions: 0, indexes: 0 },
    { size: 500, messages: 0, questions: 0, indexes: 0 },
  ]);
});

it("twenty edits at fixed and minimum height avoid resets without delaying fit, shrink or viewport changes", () => {
  vi.stubGlobal("localStorage", { getItem: () => "240", removeItem: vi.fn() });
  const f = workspace(2);
  try {
    f.draw();
    const field = f.textarea();
    f.resize(f.container.one(".chat-composer"));
    let height = field.style.height;
    let writes = 0;
    Object.defineProperty(field.style, "height", {
      get: () => height,
      set(next: string) {
        writes++;
        height = next;
      },
    });
    const reads = vi.spyOn(field, "scrollHeight", "get");
    const burst = (letter: string, expected: string) => {
      writes = 0;
      reads.mockClear();
      for (let i = 1; i <= 20; i++) {
        f.edit(letter.repeat(i));
        expect(height).toBe(expected);
      }
      return { reads: reads.mock.calls.length, writes };
    };
    const viewport = (width: number, height: number) =>
      act(() => {
        Object.assign(window, { innerWidth: width, innerHeight: height });
        window.dispatchEvent(new Event("resize"));
      });
    expect(height).toBe("240px");
    const fixed = burst("a", "240px");
    field.natural = 400;
    f.edit("long paste", "insertFromPaste");
    expect(field.style.overflowY).toBe("auto");
    viewport(1200, 400);
    expect(height).toBe("168px");
    viewport(360, 400);
    expect(height).toBe("112px");
    field.natural = 32;
    f.edit("b", "deleteContentBackward");
    expect(height).toBe("34px");
    expect(field.style.overflowY).toBe("hidden");
    viewport(1280, 800);
    expect(height).toBe("240px");
    const handle = f.container.one(".composer-resize");
    handle.focus();
    f.fire(handle, "focusin");
    f.fire(handle, "keydown", { key: "Home" });
    handle.blur();
    f.fire(handle, "focusout");
    const floor = `${COMPOSER_MIN_HEIGHT}px`;
    expect(height).toBe(floor);
    const automatic = burst("c", floor);
    field.natural = 93;
    f.edit("c".repeat(21));
    expect(height).toBe("93px");
    field.natural = 440;
    f.edit("pasted\ntext", "insertFromPaste");
    expect(height).toBe("320px");
    expect(field.style.overflowY).toBe("auto");
    field.natural = COMPOSER_MIN_HEIGHT;
    f.edit("c", "deleteContentBackward");
    expect(height).toBe(floor);
    expect(field.style.overflowY).toBe("hidden");
    console.info("textarea layout per twenty edits", { fixed, automatic });
    expect({ fixed, automatic }).toMatchObject({
      fixed: { reads: 0, writes: 0 },
      automatic: { writes: 0 },
    });
  } finally {
    f.close();
  }
});

it("folded character counts follow their bodies across twenty outside edits, moves and revisions", () => {
  const f = workspace(2);
  const count = vi.spyOn(messages, "messageCharacters");
  const body = "文🙂".repeat(50000);
  const scans = () => count.mock.calls.filter(([text]) => text === body).length;
  try {
    f.draw();
    const field = f.textarea();
    const paste = (text: string) =>
      f.fire(field, "paste", {
        clipboardData: { files: [], getData: () => text },
      });
    const labels = () =>
      f.container
        .one(".composer-pastes")
        .all("button")
        .filter((_, i) => i % 2 === 0);
    expect(paste(body).defaultPrevented).toBe(true);
    expect(field.value).toBe("①");
    expect(labels()[0].textContent).toContain("100000");
    expect(scans()).toBeGreaterThan(0);
    count.mockClear();
    for (let i = 0; i < 20; i++) {
      field.value = `a${field.value}`;
      field.setSelectionRange(1, 1);
      f.fire(field, "input", { inputType: "insertText", data: "a" });
      expect(sessionStorage.getItem("cadence:draft:workspace:chat")).toBe(
        "a".repeat(i + 1) + body,
      );
    }
    const extra = scans();
    field.setSelectionRange(0, 0);
    paste("中".repeat(1002));
    expect(labels()[0].textContent).toContain("1002");
    expect(labels()[1].textContent).toContain("100000");
    f.fire(labels()[1], "click");
    const editor = f.container.one(".composer-pastes").one("textarea");
    editor.value = "文🙂🙂";
    f.fire(editor, "input", { inputType: "insertText", data: "🙂" });
    f.fire(labels()[1], "click");
    expect(labels()[1].textContent).toContain("3");
    expect(labels()[0].textContent).toContain("1002");
    expect(sessionStorage.getItem("cadence:draft:workspace:chat")).toBe(
      "中".repeat(1002) + "a".repeat(20) + "文🙂🙂",
    );
    console.info("unchanged folded body counts", extra);
    expect(extra).toBe(0);
  } finally {
    f.close();
  }
});

it("long pastes fold at the caret, preserve typed labels, expand, copy, remove and restore as plain text", () => {
  const f = workspace(10);
  try {
    f.draw();
    const field = f.textarea();
    f.edit("①ab", "insertText", 2);
    const paste = (text: string) =>
      f.fire(field, "paste", {
        clipboardData: { files: [], getData: () => text },
      });
    expect(paste("🙂".repeat(1000)).defaultPrevented).toBe(false);
    const a = "🙂".repeat(1001),
      b = "文".repeat(6000);
    expect(paste(a).defaultPrevented).toBe(true);
    expect(field.value).toBe("①a②b");
    field.setSelectionRange(3, 3);
    expect(paste(b).defaultPrevented).toBe(true);
    expect(field.value).toBe("①a②③b");
    const controls = f.container.one(".composer-pastes").all("button");
    f.fire(controls[0], "click");
    const opened = f.container.one(".composer-pastes").one("textarea");
    expect(opened.value).toBe(a);
    opened.value = "modified";
    f.fire(opened, "input", { inputType: "insertText", data: "modified" });
    const setData = vi.fn();
    field.setSelectionRange(1, 4);
    f.fire(field, "copy", { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", `amodified${b}`);
    f.fire(controls[1], "click");
    expect(field.value).toBe("①a③b");
    field.value = "①a③b!";
    field.setSelectionRange(5, 5);
    f.fire(field, "input", { inputType: "insertText", data: "!" });
    f.clear();
    f.draw();
    expect(f.textarea().value).toBe(`①a${b}b!`);
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("chat composition Enter and plain text paste preserve immediate editing and draft restoration", () => {
  const f = workspace(10);
  try {
    f.draw();
    const field = f.textarea();
    const text = "粘贴的文字\n第二行";
    field.focus();
    try {
      f.fire(field, "focusin");
      field.natural = 87;
      f.edit("你好", "insertCompositionText");
      expect(field.style.height).toBe("87px");
      const enter = f.fire(field, "keydown", {
        key: "Enter",
        isComposing: true,
      });
      expect(enter.defaultPrevented).toBe(false);
      expect(f.command).not.toHaveBeenCalled();
      expect(field.value).toBe("你好");
      // A repeated Enter proves the handler ran without submitting the draft.
      const repeated = f.fire(field, "keydown", {
        key: "Enter",
        isComposing: false,
        repeat: true,
      });
      expect(repeated.defaultPrevented).toBe(true);
      expect(f.command).not.toHaveBeenCalled();
      const paste = f.fire(field, "paste", {
        clipboardData: {
          files: [],
          types: ["text/plain"],
          getData: () => text,
        },
      });
      expect(paste.defaultPrevented).toBe(false);
      field.natural = 153;
      // The browser inserts plain text and then dispatches input. The composer
      // uses onInput so the native inputType survives (including historyUndo).
      f.edit(`你好${text}`, "insertFromPaste");
      f.fire(field, "change");
      expect(field.value).toBe(`你好${text}`);
      expect(field.style.height).toBe("153px");
      expect(field.selectionStart).toBe(2 + text.length);
      f.edit("你好", "historyUndo", 1);
      expect([field.selectionStart, field.selectionEnd]).toEqual([1, 1]);
      f.edit(`你好${text}`, "historyRedo");
      expect(f.doc.activeElement === field).toBe(true);
    } finally {
      field.blur();
      f.fire(field, "focusout");
    }
    f.clear();
    f.draw();
    expect(f.textarea() === field).toBe(false);
    expect(f.textarea().value).toBe(`你好${text}`);
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("workspace scroll samples each row once and tracks questions in displayed order after prepend", () => {
  const f = workspace(330, 30);
  const { container, doc } = f;
  const active = () => container.one(".qn-list-item.active").dataset.question;
  try {
    f.draw();
    f.scroll(72 * 200);
    f.frame();
    expect(active()).toBe("102");
    const anchor = f.row(102);
    f.prepend(0);
    expect(f.pane().scrollTop).toBe(102 * 200);
    expect(f.row(102) === anchor).toBe(true);
    f.resize(anchor);
    f.frame();
    expect(f.row(12).matches(".msg-lazy-ph")).toBe(true);
    doc.reads.clear();
    // The first thirty nodes entered the registry last, but are first on
    // screen. A registry-order walk will stop at the wrong question.
    for (const ordinal of [90, 70, 22, 12]) f.scroll(ordinal * 200);
    expect(doc.reads.size).toBe(0);
    const callbacks = f.frame();
    expect(active()).toBe("12");
    expect(f.row(12).matches(".msg-lazy-ph")).toBe(false);
    expect(f.row(102).matches(".msg-lazy-ph")).toBe(true);
    const next = f.frame();
    const reads = [...doc.reads.values()];
    const sample = {
      callbacks,
      next,
      registered: doc.reads.size,
      maximum: Math.max(...reads),
      total: reads.reduce((n, count) => n + count, 0),
    };
    expect(sample.registered).toBe(330);
    doc.reads.clear();
    doc.heights.set(readId(12), 253);
    doc.extent += 53;
    f.resize(f.row(12));
    expect(doc.reads.has(readId(12))).toBe(true);
    expect(f.pane().scrollTop).toBe(12 * 200);
    f.scroll(60 * 200);
    f.frame();
    expect(f.row(12).style.height).toBe("253px");
    f.fire(container.one(".scroll-bottom"), "click");
    expect(f.pane().scrollTop).toBe(doc.extent - 600);
    doc.extent += 50;
    f.resize(f.row(329));
    expect(f.pane().scrollTop).toBe(doc.extent - 600);
    f.scroll(12000);
    f.frame();
    f.scroll(doc.extent - 600);
    f.frame();
    expect(active()).toBe("329");
    doc.extent += 70;
    f.resize(f.row(329));
    expect(f.pane().scrollTop).toBe(doc.extent - 600);
    console.info("workspace scroll frame", sample);
    expect(sample, "workspace frame repeated row measurements").toMatchObject({
      maximum: 1,
      total: 330,
      next: 0,
    });
  } finally {
    f.close();
  }
});

it("crossing questions updates only the changed full-list items and the sampled track", () => {
  const f = workspace(330);
  const probe = projections(f.conversation.turns);
  try {
    built.questions = 0;
    f.draw();
    f.frame();
    const list = f.container.one(".qn-list");
    const buttons = list.all(".qn-list-item");
    expect(buttons).toHaveLength(330);
    expect(built.questions).toBeGreaterThanOrEqual(330);
    expect(probe.take().questions).toBeGreaterThan(0);
    buttons[7].focus();
    built.questions = 0;
    const path = [300, 285, 250, 240, 220, 202, 180, 132, 99, 80];
    for (const index of path) {
      f.scroll(index * 200);
      f.frame();
      expect(list.one(".qn-list-item.active").dataset.question).toBe(
        String(index),
      );
      expect(
        list
          .all(".qn-list-item")
          .filter((b) => b.getAttribute("aria-current") === "true")
          .map((b) => b.dataset.question),
      ).toEqual([String(index)]);
      expect(f.container.one(".qn-bar.active").dataset.question).toBe(
        String(index),
      );
    }
    const work = { lists: probe.take().questions, buttons: built.questions };
    console.info("330 questions, ten crossings", work);
    expect(
      list.all(".qn-list-item").every((button, i) => button === buttons[i]),
    ).toBe(true);
    expect(f.doc.activeElement === buttons[7]).toBe(true);
    f.fire(buttons[7], "keydown", { key: "ArrowDown" });
    expect(f.doc.activeElement === buttons[8]).toBe(true);
    const last = source.tree.nodes[329];
    source.tree = {
      ...source.tree,
      nodes: [
        ...source.tree.nodes,
        { ...last, id: readId(330), parent: last.id, text: "Added" },
      ],
    };
    f.draw();
    expect(list.all(".qn-list-item")[330].getAttribute("aria-label")).toBe(
      "331. Added",
    );
    expect(work.lists).toBe(0);
    expect(work.buttons).toBeLessThanOrEqual(2 * path.length);
  } finally {
    probe.stop();
    f.close();
  }
});

it("question clicks reach the pinned live row without a transcript query or a stale session jump", () => {
  const f = workspace(100, 20);
  const { container, doc } = f;
  const button = (index: number) => container.all(".qn-list-item")[index];
  try {
    f.draw();
    f.frame();
    const target = f.row(25);
    expect(target.matches(".msg-lazy-ph")).toBe(true);
    const key = button(25);
    key.focus();
    doc.queries = 0;
    f.fire(key, "click", { detail: 0 });
    expect(f.row(25).one(".chat-turn").textContent).toContain("Question 25");
    f.frame();
    expect(f.row(25).dataset.lazyId).toBe("pi:25");
    expect(f.row(25).scrolls).toEqual([{ block: "start" }]);
    expect(f.row(25).matches(".msg-flash")).toBe(true);
    expect(button(25).getAttribute("aria-current")).toBe("true");
    expect(doc.activeElement === key).toBe(true);
    f.fire(key, "click", { detail: 1 });
    f.frame();
    expect(doc.activeElement).toBeNull();
    expect(f.row(25).flashes).toBe(2);
    const queries = doc.queries;
    expect(f.showFrom).not.toHaveBeenCalled();
    f.fire(button(5), "click");
    expect(f.showFrom).toHaveBeenCalledWith(5);
    expect(button(5).getAttribute("aria-busy")).toBe("true");
    expect(container.all(".chat-jump-status")).toHaveLength(1);
    f.prepend(5);
    f.frame();
    expect(f.row(5).scrolls).toEqual([{ block: "start" }]);
    expect(f.row(5).matches(".msg-flash")).toBe(true);
    expect(container.all(".chat-jump-status")).toHaveLength(0);
    const old = f.row(30);
    f.fire(button(30), "click");
    f.draw("another");
    f.frame();
    expect(f.row(30) === old).toBe(false);
    expect(old.scrolls).toEqual([]);
    expect(f.row(30).scrolls).toEqual([]);
    expect(queries, "workspace jump enumerated transcript nodes").toBe(0);
  } finally {
    f.close();
  }
});

it.each([false, true])(
  "body-only live reads leave the mounted history, agent report and file rows alone (workflow=%s)",
  async (withRun) => {
    vi.useFakeTimers();
    // Use the real conversation and workflow readers here. Each read gets new
    // objects, including the head's run ids and the polled workflow detail.
    const f = workspace(1, 0, true);
    const run: WorkflowRun = {
      id: "run",
      epoch: "epoch",
      goal: "Progress",
      phase: "implementing",
      status: "running",
      steps: [
        {
          id: "step",
          childRunId: "child",
          kind: "research",
          status: "running",
          text: "",
          exitCode: null,
          truncated: false,
        },
      ],
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
      execution: {
        cwd: "/project",
        checkoutRoot: "/project",
        model: null,
        version: {
          epoch: "epoch",
          accessGeneration: 1,
          configRev: 1,
          catalogId: "catalog",
          conversation: { id: "chat", cwd: "/project" },
        },
      },
    };
    const chat = {
      ...f.conversation.summary!,
      status: "running" as const,
      updatedAt: Date.now(),
    };
    let body = "Streaming";
    let heads = 0;
    vi.spyOn(f.client, "workbenchRead").mockImplementation(async (request) => {
      if (request.kind === "conversation") {
        heads++;
        return {
          kind: "ok",
          value: {
            kind: request.kind,
            summary: { ...chat },
            leaf: chat.leaf,
            continues: true,
            turns: 1,
            branches: 1,
            runs: withRun ? [run.id] : [],
            attempt: null,
          },
        };
      }
      if (request.kind === "conversation-turn") {
        const tail = loaded(0, body);
        return {
          kind: "ok",
          value: {
            kind: request.kind,
            conversationId: chat.id,
            leaf: chat.leaf,
            ordinal: 0,
            start: 0,
            turn: { ...tail.header, status: "running", stable: 1 },
            steps: [tail.steps[0], { ...tail.steps[1], state: "streaming" }],
          },
        };
      }
      if (request.kind === "workflow")
        return {
          kind: "ok",
          value: {
            kind: request.kind,
            commandId: null,
            response: { type: "run", run: structuredClone(run) },
          },
        };
      throw Error(request.kind);
    });
    const files = createUserFilesClient(() => undefined);
    let names = ["alpha", "beta", "gamma"];
    vi.spyOn(files, "list").mockImplementation(async () => ({
      path: "",
      absPath: "/project",
      parent: null,
      limited: false,
      entries: names.map((name) => ({ path: name, name, directory: false })),
    }));
    const grouped = vi.spyOn(calendar, "groupByTime");
    const reports = vi.fn<(report: ConversationAgents) => void>();
    // As in App, child publications update parent state. The test never
    // renders the parent itself during the measured interval.
    function Shell() {
      const [, setAgents] = useState<ConversationAgents>();
      const [, setActivity] = useState<unknown>();
      const [, setBranches] = useState<unknown>();
      const onAgents = useCallback((report: ConversationAgents) => {
        reports(report);
        setAgents(report);
      }, []);
      return (
        <>
          <TaskSidebar
            client={f.client}
            taskId={null}
            scope={null}
            runs={[]}
            canCancel={false}
            canceling={new Set()}
            onCancel={source.no}
            onTask={source.no}
            onScope={source.no}
            chats={[chat]}
          />
          <ChatWorkspace
            client={f.client}
            id={chat.id}
            enabled
            workspaceId="workspace"
            initialCwd="/project"
            modelAvailability={f.ready}
            onModelChanged={source.no}
            onChanged={source.no}
            onReferenceUsed={source.no}
            onAgents={onAgents}
            onActivity={setActivity}
            onBranches={setBranches}
          />
          <FilesPanel
            cwd="/project"
            home="/project"
            filesClient={files}
            onReference={source.no}
          />
        </>
      );
    }
    const tick = async () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(LIVE_MS);
      });
    try {
      built.files = 0;
      await act(async () => f.root.render(<Shell />));
      f.frame();
      expect(f.pane().textContent).toContain(body);
      expect(reports.mock.lastCall?.[0].groups).toHaveLength(Number(withRun));
      expect(grouped).toHaveBeenCalled();
      expect(built.files).toBeGreaterThanOrEqual(names.length);
      expect(f.container.all(".file-main")).toHaveLength(names.length);
      grouped.mockClear();
      reports.mockClear();
      built.files = 0;
      const initial = heads;
      for (let i = 0; i < 5; i++) {
        body += String(i);
        await tick();
        expect(f.pane().textContent).toContain(body);
      }
      const work = {
        reports: reports.mock.calls.length,
        groupings: grouped.mock.calls.length,
        fileRows: built.files,
      };
      console.info("five body updates", { withRun, ...work });
      expect(heads - initial).toBe(5);
      if (withRun) {
        run.steps[0].status = "completed";
        await tick();
        expect(reports.mock.lastCall?.[0].groups[0].steps[0].status).toBe(
          "completed",
        );
      }
      names = ["delta"];
      const refresh = f.container
        .one(".files-panel")
        .all("button")
        .find((button) => button.getAttribute("title")?.includes("Refresh"));
      if (!refresh) throw Error("missing files refresh");
      await act(async () => {
        f.fire(refresh, "click");
      });
      expect(f.container.one(".file-main").textContent).toContain("delta");
      expect(work).toEqual({ reports: 0, groupings: 0, fileRows: 0 });
    } finally {
      f.close();
    }
  },
);

it("a pending receipt only scans history on new observations, never on a draft edit", () => {
  const f = workspace(10);
  const key = "cadence:draft:workspace:chat";
  const id = crypto.randomUUID();
  sessionStorage.setItem(`${key}:pending`, id);
  sessionStorage.setItem(`${key}:model-command`, id);
  const turns = f.conversation.turns;
  const middle = turns[5];
  let visits = 0;
  Object.defineProperty(turns, 5, {
    get() {
      visits++;
      return middle;
    },
  });
  try {
    f.draw();
    f.frame();
    expect(visits).toBeGreaterThan(0);
    visits = 0;
    f.edit("another thought");
    expect(visits).toBe(0);
    expect(sessionStorage.getItem(`${key}:pending`)).toBe(id);
    f.conversation.commands = [id];
    f.draw();
    expect(sessionStorage.getItem(`${key}:pending`)).toBeNull();
    expect(f.textarea().value).toBe("another thought");
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("changing QuestionRail onJump keeps current active/busy markers and uses the new handler", () => {
  const f = workspace(1);
  const questions = Array.from({ length: 30 }, (_, index) => ({
    id: `q-${index}`,
    text: `Question ${index + 1}`,
  }));
  const firstJump = vi.fn();
  const secondJump = vi.fn();
  try {
    act(() => {
      f.root.render(
        <QuestionRail
          questions={questions}
          active={2}
          reading="q-1"
          onJump={firstJump}
        />,
      );
    });
    act(() => {
      f.root.render(
        <QuestionRail
          questions={questions}
          active={10}
          reading="q-8"
          onJump={firstJump}
        />,
      );
    });
    built.questions = 0;
    act(() => {
      f.root.render(
        <QuestionRail
          questions={questions}
          active={10}
          reading="q-8"
          onJump={secondJump}
        />,
      );
    });
    const list = f.container.one(".qn-list");
    const items = list.all(".qn-list-item");
    expect(built.questions).toBe(0);
    expect(
      list.all(".qn-list-item.active").map((b) => b.dataset.question),
    ).toEqual(["10"]);
    expect(
      items
        .filter((b) => b.getAttribute("aria-current") === "true")
        .map((b) => b.dataset.question),
    ).toEqual(["10"]);
    expect(
      items
        .filter((b) => b.getAttribute("aria-busy") === "true")
        .map((b) => b.dataset.question),
    ).toEqual(["8"]);
    f.fire(items[4], "click", { detail: 1 });
    expect(firstJump).not.toHaveBeenCalled();
    expect(secondJump).toHaveBeenCalledWith("q-4");
  } finally {
    f.close();
  }
});

function longRun(): WorkflowRun {
  const epoch = crypto.randomUUID();
  return {
    id: crypto.randomUUID(),
    epoch,
    goal: "Publish library",
    phase: "implementing",
    status: "running",
    stage: "Implement",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    diagnostics: {
      acceptedAt: Date.now() - 1200,
      settledAt: null,
      acquiredAt: null,
      owner: {
        version: "0",
        build: "demo",
        entry: "owner",
        pid: 2,
        node: "node",
        platform: "linux",
        startedAt: 1,
      },
    },
    execution: {
      cwd: "/project",
      checkoutRoot: "/project",
      model: null,
      version: {
        epoch,
        accessGeneration: 1,
        configRev: 1,
        catalogId: crypto.randomUUID(),
        conversation: { id: "chat", cwd: "/project" },
      },
    },
    tasks: [{ id: "task", title: "Compile", state: "running", after: [] }],
    steps: Array.from({ length: 128 }, (_, i) => ({
      id: `check-${i}`,
      kind: "check",
      status: "completed",
      text: `Body number ${i}`,
      exitCode: 0,
      truncated: false,
    })),
  };
}

it("shares chat, execution and viewer latest reads; folds 128 bodies and isolates elapsed ticks from the timeline and task grouping", async () => {
  vi.useFakeTimers();
  const f = workspace(10, 0, true);
  const run = longRun();
  let release!: () => void;
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const reads = vi
    .spyOn(f.client, "workbenchRead")
    .mockImplementation(async (request) => {
      if (request.kind !== "workflow") throw Error(request.kind);
      await waiting;
      return {
        kind: "ok",
        value: {
          kind: "workflow",
          commandId: null,
          response: { type: "run", run: structuredClone(run) },
        },
      };
    });
  const publications: WorkflowRun[] = [];
  function Chat() {
    const list = workflows.useWorkflowRuns(f.client, "chat", [run.id]);
    const current = list.runs.get(run.id);
    if (!current) return null;
    publications.push(current);
    return (
      <WorkflowLine
        client={f.client}
        run={current}
        record={<WorkflowRecord client={f.client} id={run.id} />}
      />
    );
  }
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  built.markdown = 0;
  try {
    await lazyViews.LazyWorkflowCard.preload();
    await act(async () =>
      f.root.render(
        <div className="chat-messages">
          <Chat />
        </div>,
      ),
    );
    await advance(3000);
    expect(reads).toHaveBeenCalledTimes(1);
    await act(async () => release());
    f.frame();
    const pane = f.pane();
    pane.scrollTop = 121;
    f.fire(pane.one(".workflow-line-open"), "click");
    expect(pane.all(".workflow-step-toggle")).toHaveLength(0);
    f.fire(pane.one(".workflow-record-toggle"), "click");
    expect(pane.scrollTop).toBe(121);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(pane.all(".workflow-step-toggle")).toHaveLength(128);
    expect(built.markdown).toBe(0);
    expect(pane.textContent).not.toContain("Body number");
    f.fire(pane.all(".workflow-step-toggle")[0], "click");
    expect(built.markdown).toBe(1);
    expect(pane.textContent).toContain("Body number 0");
    const counts = () => [
      built.timelines,
      built.progress,
      built.boards,
      built.markdown,
      publications.length,
    ];
    const initial = counts();
    expect(initial.every((n) => n > 0)).toBe(true);
    const clock = f.container.one(".workflow-line-meta");
    const previous = clock.textContent;
    await advance(2000);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(clock.textContent).not.toBe(previous);
    expect(counts()).toEqual(initial);
    run.steps[0].text = "New! number 0";
    await advance(1000);
    expect(pane.scrollTop).toBe(121);
    expect(pane.textContent).toContain("New! number 0");
    expect(built.markdown).toBe(2);
    expect(publications.at(-1)?.steps[1]).toBe(publications[0].steps[1]);
    expect(publications.at(-1)?.steps[0]).not.toBe(publications[0].steps[0]);
    run.status = "completed";
    run.phase = "finished";
    await advance(2000);
    const stopped = reads.mock.calls.length;
    await advance(5000);
    expect(reads).toHaveBeenCalledTimes(stopped);
    expect(
      reads.mock.calls.every(
        ([r]) => r.kind === "workflow" && r.before === undefined,
      ),
    ).toBe(true);
  } finally {
    release();
    f.close();
  }
  const released = reads.mock.calls.length;
  await advance(5000);
  expect(reads).toHaveBeenCalledTimes(released);
});

it("retains a readable live run on transient failure but purges it on access refusal", async () => {
  vi.useFakeTimers();
  const f = workspace(1, 0, true);
  const run = longRun();
  let failure: "unavailable" | "forbidden" | undefined;
  vi.spyOn(f.client, "workbenchRead").mockImplementation(async () =>
    failure
      ? { kind: "error", error: publicError(failure) }
      : {
          kind: "ok",
          value: {
            kind: "workflow",
            commandId: null,
            response: { type: "run", run },
          },
        },
  );
  function Reader() {
    const { runs, error } = workflows.useWorkflowRuns(f.client, "chat", [
      run.id,
    ]);
    return (
      <p>
        {runs.get(run.id)?.goal} {error}
      </p>
    );
  }
  try {
    await act(async () => f.root.render(<Reader />));
    expect(f.container.textContent).toContain(run.goal);
    failure = "unavailable";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(f.container.textContent).toContain(`${run.goal} unavailable`);
    failure = "forbidden";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(f.container.textContent).not.toContain(run.goal);
  } finally {
    f.close();
  }
});

function focusWorkspace() {
  const f = workspace(2);
  class FocusNode extends HostNode {
    get isConnected() {
      return f.doc.documentElement.contains(this);
    }
    select() {
      this.setSelectionRange(0, this.value.length);
    }
    showModal() {
      // Native opening focuses the first button, overriding earlier focus.
      this.all("button")[0].focus();
    }
    close() {
      this.blur();
    }
  }
  vi.stubGlobal("HTMLElement", HostNode);
  vi.stubGlobal("Node", HostNode);
  vi.spyOn(f.doc, "createElement").mockImplementation(
    (tag) => new FocusNode(f.doc, tag.toUpperCase()),
  );
  return f;
}

it("returns chat search to its original opener across repeated shortcuts and IME Escape", () => {
  const f = focusWorkspace();
  try {
    f.draw();
    const composer = f.textarea();
    composer.focus();
    Object.assign(f.props, { searchRequest: 1 });
    f.draw();
    const bar = f.container.one(".chat-search-bar");
    const [query, tools] = bar.all("input");
    expect(f.doc.activeElement).toBe(query);
    f.fire(query, "focusin");
    f.fire(query, "keydown", { key: "Escape", isComposing: true });
    f.fire(query, "focusout");
    expect(f.container.one(".chat-search-bar")).toBe(bar);
    tools.focus();
    Object.assign(f.props, { searchRequest: 2 });
    f.draw();
    expect(f.doc.activeElement).toBe(query);
    tools.focus();
    f.fire(tools, "keydown", { key: "Escape" });
    expect(f.doc.activeElement).toBe(composer);
    expect(f.container.all(".chat-search-bar")).toHaveLength(0);

    const trigger = f.container.one(".conversation-actions").all("button")[0];
    trigger.focus();
    f.fire(trigger, "click");
    const close = f.container.one(".chat-search-bar").lastChild;
    if (!close) throw Error("missing close button");
    close.focus();
    f.fire(close, "click");
    expect(f.doc.activeElement).toBe(trigger);
  } finally {
    f.close();
  }
});

it("restores file menu focus only on keyboard dismissal and focuses Cancel after native delete opening", async () => {
  const f = focusWorkspace();
  const body = f.doc.createElement("body");
  f.doc.documentElement.appendChild(body);
  Object.assign(f.doc, { body });
  const files = createUserFilesClient(() => undefined);
  vi.spyOn(files, "list").mockResolvedValue({
    path: "",
    absPath: "/project",
    parent: null,
    limited: false,
    entries: ["alpha", "beta"].map((name) => ({
      name,
      path: name,
      directory: false,
    })),
  });
  const key = (key: string) => {
    act(() => {
      f.doc.dispatchEvent(Object.assign(new Event("keydown"), { key }));
    });
  };
  try {
    await act(async () => {
      f.root.render(
        <FilesPanel
          cwd="/project"
          home="/project"
          filesClient={files}
          onReference={source.no}
        />,
      );
    });
    const [trigger, other] = f.container.all(".file-attach.more");
    f.fire(trigger, "click");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(other.getAttribute("aria-expanded")).toBe("false");
    expect(f.doc.activeElement).toBe(body.one(".ctx-menu"));
    key("Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(f.doc.activeElement).toBe(trigger);

    f.fire(trigger, "click");
    other.focus();
    act(() => {
      f.doc.dispatchEvent(new Event("mousedown"));
    });
    expect(body.all(".ctx-menu")).toHaveLength(0);
    expect(f.doc.activeElement).toBe(other);

    f.fire(trigger, "click");
    key("End");
    key("Enter");
    const cancel = f.container.one("dialog").one("footer").all("button")[0];
    expect(cancel.textContent).toBe("Cancel");
    expect(f.doc.activeElement).toBe(cancel);
    f.fire(cancel, "click");
    expect(f.doc.activeElement).toBe(trigger);
  } finally {
    f.close();
  }
});
