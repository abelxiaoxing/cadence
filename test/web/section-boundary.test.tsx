import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  type FilePanelInteraction,
  fileInteractionReducer,
} from "../../web/src/components/workspace/files/use-file-mutations";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { SectionBoundary } from "../../web/src/layout/SectionBoundary";

class FakeNode extends EventTarget {
  nodeType: number;
  tagName: string;
  nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  attributes = new Map<string, string>();
  nodeValue: string | null = null;
  style: Record<string, string> = {};

  constructor(doc: FakeDocument, nodeType: number, name: string) {
    super();
    this.ownerDocument = doc;
    this.nodeType = nodeType;
    this.tagName = name;
    this.nodeName = name;
  }

  get className() {
    return this.attributes.get("class") ?? "";
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child: FakeNode) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      if (predicate(node)) out.push(node);
      for (const child of node.childNodes) visit(child);
    };
    visit(this);
    return out;
  }
  click() {
    let root: FakeNode = this;
    while (root.parentNode && root.parentNode !== this.ownerDocument.body) {
      root = root.parentNode;
    }
    const event = new Event("click", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: this });
    root.dispatchEvent(event);
  }
}

class FakeDocument extends EventTarget {
  nodeType = 9;
  documentElement: FakeNode;
  body: FakeNode;
  title = "";
  defaultView: unknown;
  constructor() {
    super();
    this.documentElement = new FakeNode(this, 1, "HTML");
    this.body = new FakeNode(this, 1, "BODY");
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new FakeNode(this, 1, tag.toUpperCase());
  }
  createTextNode(text: string) {
    const node = new FakeNode(this, 3, "#text");
    node.nodeValue = text;
    return node;
  }
  createComment(text: string) {
    const node = new FakeNode(this, 8, "#comment");
    node.nodeValue = text;
    return node;
  }
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(node: ReactNode) {
  const doc = new FakeDocument();
  const win = Object.assign(new EventTarget(), {
    document: doc,
    HTMLIFrameElement: class {},
    location: new URL("http://localhost/app"),
  });
  doc.defaultView = win;
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => {
    root.render(<LocaleProvider initial="en">{node}</LocaleProvider>);
  });
  cleanup = () => {
    act(() => root.unmount());
  };
  return {
    host,
    rerender(next: ReactNode) {
      act(() => {
        root.render(<LocaleProvider initial="en">{next}</LocaleProvider>);
      });
    },
  };
}

function Bomb({ fail }: { fail: boolean }) {
  if (fail) throw new Error("boom");
  return <div className="healthy-child">ok</div>;
}

it("SectionBoundary returns children with zero extra wrapper while healthy and supports SSR", () => {
  const html = renderToStaticMarkup(
    <SectionBoundary area="turn" resetKey="a">
      <div className="healthy-child">ok</div>
    </SectionBoundary>,
  );
  expect(html).toBe('<div class="healthy-child">ok</div>');
});

it("SectionBoundary catches errors locally, resets on retry or resetKey, and suppresses fallback when hidden", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = true;
  const view = mount(
    <SectionBoundary area="turn" resetKey="turn-1">
      <Bomb fail={fail} />
    </SectionBoundary>,
  );
  expect(
    view.host.findAll((n) => n.getAttribute("role") === "alert").length,
  ).toBe(1);
  expect(view.host.textContent).toContain(
    "This section could not be displayed.",
  );

  // Hidden sections never leak visible fallback chrome into display:contents containers.
  view.rerender(
    <SectionBoundary area="history" resetKey="turn-1" hidden>
      <Bomb fail={fail} />
    </SectionBoundary>,
  );
  expect(
    view.host.findAll((n) => n.getAttribute("role") === "alert").length,
  ).toBe(0);

  // Retry recovers once the child stops throwing.
  fail = false;
  view.rerender(
    <SectionBoundary area="turn" resetKey="turn-1">
      <Bomb fail={fail} />
    </SectionBoundary>,
  );
  const retry = view.host.findAll(
    (n) => n.tagName === "BUTTON" && n.textContent === "Try again",
  )[0];
  expect(retry).toBeDefined();
  act(() => {
    retry.click();
  });
  expect(
    view.host.findAll((n) => n.className === "healthy-child")[0]?.textContent,
  ).toBe("ok");

  // ResetKey change automatically clears a caught error state.
  view.rerender(
    <SectionBoundary area="turn" resetKey="turn-1">
      <Bomb fail />
    </SectionBoundary>,
  );
  expect(
    view.host.findAll((n) => n.getAttribute("role") === "alert").length,
  ).toBe(1);
  view.rerender(
    <SectionBoundary area="turn" resetKey="turn-2">
      <Bomb fail={false} />
    </SectionBoundary>,
  );
  expect(
    view.host.findAll((n) => n.className === "healthy-child")[0]?.textContent,
  ).toBe("ok");
});

it("SectionBoundary preview area wraps fallback in .file-preview-layer and invokes escape recovery", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const closePreview = vi.fn();
  const view = mount(
    <SectionBoundary
      area="preview"
      resetKey="src/a.ts"
      onEscape={closePreview}
      escapeLabel="Close preview"
    >
      <Bomb fail />
    </SectionBoundary>,
  );
  expect(
    view.host.findAll(
      (n) => n.tagName === "SECTION" && n.className === "file-preview-layer",
    ).length,
  ).toBe(1);
  const close = view.host.findAll(
    (n) => n.tagName === "BUTTON" && n.textContent === "Close preview",
  )[0];
  expect(close).toBeDefined();
  act(() => {
    close.click();
  });
  expect(closePreview).toHaveBeenCalledTimes(1);
});

it("fileInteractionReducer prevents CLOSE_MENU from wiping create/rename/delete and guards async opId", () => {
  const createState = fileInteractionReducer(
    { kind: "idle" },
    {
      type: "START_CREATE",
      opId: 1,
      target: { dir: "", dirLabel: null, kind: "file" },
    },
  );
  expect(fileInteractionReducer(createState, { type: "CLOSE_MENU" })).toBe(
    createState,
  );

  const renameState: FilePanelInteraction = fileInteractionReducer(
    createState,
    {
      type: "START_RENAME",
      opId: 2,
      entry: { name: "a.ts", path: "a.ts", directory: false },
    },
  );
  expect(
    fileInteractionReducer(renameState, {
      type: "FINISH",
      kind: "create",
      opId: 1,
    }),
  ).toBe(renameState);
  expect(
    fileInteractionReducer(renameState, {
      type: "FINISH",
      kind: "rename",
      opId: 1,
    }),
  ).toBe(renameState);
  expect(
    fileInteractionReducer(renameState, {
      type: "FINISH",
      kind: "rename",
      opId: 2,
    }),
  ).toEqual({ kind: "idle" });
});
