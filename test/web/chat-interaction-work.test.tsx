// Real React reconciliation, controlled observation inputs and a small host
// like current-plan-entry.test.tsx. No browser timing or native editing claims.
import { act, isValidElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatTreeNode } from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import type { LoadedTurn } from "../../web/src/client/conversation-reader";
import type { useConversation } from "../../web/src/client/use-conversation";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import {
  independentFixtureIds,
  timelineResults,
} from "../helpers/runtime-timeline.ts";
import { transport } from "./fixtures";

const source = vi.hoisted(() => ({
  conversation: undefined as ReturnType<typeof useConversation> | undefined,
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
    },
  },
  no() {},
}));
vi.mock("../../web/src/client/use-conversation", () => ({
  useConversation: () => source.conversation,
}));
vi.mock("../../web/src/client/use-workbench", async (load) => ({
  ...(await load<typeof import("../../web/src/client/use-workbench")>()),
  useWorkbench: (_client: unknown, read: { kind: string } | null) => ({
    refresh: source.no,
    loading: false,
    value: [source.context, source.mode, source.tree].find(
      (result) => result.kind === read?.kind,
    ),
  }),
}));
vi.mock("../../web/src/client/use-model-catalog", () => ({
  useModelCatalog: () => ({
    loading: false,
    reread: source.no,
    isCurrent: () => true,
  }),
}));
vi.mock("../../web/src/client/use-workflow-runs", () => ({
  useWorkflowRuns: () => ({
    runs: source.runs,
    unreadable: new Set(),
    refresh: source.no,
  }),
}));

afterEach(() => vi.unstubAllGlobals());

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
  readonly style = { setProperty: source.no, height: "" };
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
  matches(selector: string) {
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
  natural = 64;
  get scrollHeight() {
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

function workspace(count: number, first = 0) {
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
  const location = new URL("http://localhost/app");
  vi.stubGlobal("location", location);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: doc,
      HTMLIFrameElement: class {},
      location,
      matchMedia: () => ({ matches: false }),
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
  const conversation: ReturnType<typeof useConversation> = {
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
  source.conversation = conversation;
  source.runs = new Map();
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
  const textarea = () => container.one("textarea");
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
  const prior = props.onOpenAgent;
  props.onOpenAgent = vi.fn();
  f.draw();
  f.fire(line.one(".workflow-line-open"), "click");
  f.fire(line.one(".workflow-line-actions").one("button"), "click");
  expect(prior).not.toHaveBeenCalled();
  expect(props.onOpenAgent).toHaveBeenCalledWith({
    runId: run.id,
    stepId: null,
    label: run.goal,
  });
}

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
