/* Adapted from pi-web-ui tests/unit/stream-markdown.test.ts @ e8bab487af208bc9a1ab60a821652323f598127f.
 * MIT (c) 2026 xing-shuyin. Pure tests, not browser/device evidence. */

import { fromMarkdown } from "mdast-util-from-markdown";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import rehypeRaw from "rehype-raw";
import { unified } from "unified";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArtifactPreview } from "../../web/src/components/review/ArtifactPreview";
import { MarkdownBody } from "../../web/src/components/rich/Markdown";
import { remarkFileReferences } from "../../web/src/components/rich/remark-file-references";
import { StreamMarkdown } from "../../web/src/components/StreamMarkdown";
import {
  parseProjectRelativeFileHref,
  registerFilePreviewLink,
  resolveDocumentRelativeFileHref,
} from "../../web/src/components/workspace/file-preview-context";
import { LocaleProvider } from "../../web/src/i18n/locale";
import {
  CORE_LANGUAGES,
  isExtraLanguage,
  loadExtraLanguages,
} from "../../web/src/rich/code-highlight";
import { loadKatex } from "../../web/src/rich/math-katex";
import { segmentStream } from "../../web/src/rich/stream-markdown.ts";

beforeAll(async () => {
  await loadKatex();
});

describe("segmentStream", () => {
  it("empty text produces no segments", () => {
    expect(segmentStream("").segments).toEqual([]);
  });

  it("single paragraph stays in one segment", () => {
    expect(
      segmentStream("这是第一行\n第二行还在写").segments.map((s) => s.text),
    ).toEqual(["这是第一行\n第二行还在写"]);
  });

  it("blank-line-separated paragraphs split into independent segments", () => {
    const text = "第一段。\n\n第二段完整了。\n\n第三段写到一半";
    expect(segmentStream(text).segments.map((s) => s.text)).toEqual([
      "第一段。\n\n",
      "第二段完整了。\n\n",
      "第三段写到一半",
    ]);
  });

  it("prefix segments stay identical as trailing blocks arrive", () => {
    const before = segmentStream("段落一。\n\n段落二。").segments;
    const after = segmentStream("段落一。\n\n段落二。\n\n段落三。").segments;
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual({ start: before[1].start, text: "段落二。\n\n" });
  });

  it("unclosed and closed fenced code blocks stay whole", () => {
    const open = "看这个：\n\n```python\ndef foo():\n    return 1";
    expect(segmentStream(open).segments.map((s) => s.text)).toEqual([
      "看这个：\n\n",
      "```python\ndef foo():\n    return 1",
    ]);
    const closed = "说明。\n\n```js\nconsole.log(1);\n```\n\n下一段";
    expect(segmentStream(closed).segments.map((s) => s.text)).toEqual([
      "说明。\n\n",
      "```js\nconsole.log(1);\n```\n\n",
      "下一段",
    ]);
  });

  it("tilde fences and interior backticks never split a code block", () => {
    expect(
      segmentStream('```bash\necho "```"\nmore\n```\n\n后文').segments.map(
        (s) => s.text,
      ),
    ).toEqual(['```bash\necho "```"\nmore\n```\n\n', "后文"]);
    expect(
      segmentStream("~~~js\nx = 1;\n~~~\n\n后文").segments.map((s) => s.text),
    ).toEqual(["~~~js\nx = 1;\n~~~\n\n", "后文"]);
  });

  it("loose lists stay in one segment while following paragraphs split", () => {
    const ordered = "1. 第一项\n\n2. 第二项\n\n3. 第三项";
    expect(segmentStream(ordered).segments.map((s) => s.text)).toEqual([
      ordered,
    ]);
    const unordered = "- a\n\n- b";
    expect(segmentStream(unordered).segments.map((s) => s.text)).toEqual([
      unordered,
    ]);
    const text = "1. a\n\n2. b\n\n总结：完了。\n\n新的开头";
    expect(segmentStream(text).segments.map((s) => s.text)).toEqual([
      "1. a\n\n2. b\n\n",
      "总结：完了。\n\n",
      "新的开头",
    ]);
  });

  it.each(["\n", "\r\n", "\r"])(
    "preserves real source offsets, blank separators and indentation (%j)",
    (newline) => {
      const text = [
        "",
        "  Heading 🚀",
        "",
        "",
        "    code",
        "",
        "    more code",
        "",
        "  - item",
        "",
        "    continuation",
        "",
        "last",
        "",
      ].join(newline);
      const { segments } = segmentStream(text);
      expect(segments.map((part) => part.start)).toEqual([
        0,
        text.indexOf("    code"),
        text.indexOf("  - item"),
        text.indexOf("last"),
      ]);
      expect(segments.map((part) => part.text).join("")).toBe(text);
      let offset = 0;
      for (const part of segments) {
        expect(part.start).toBe(offset);
        expect(part.text).toBe(text.slice(offset, offset + part.text.length));
        offset += part.text.length;
      }
    },
  );
});

// SSR proves the received snapshot is rendered immediately, not DOM continuity.
it("ordinary live snapshots render all observed characters on the first render and after handoff", () => {
  for (const text of [
    "Already visible 🚀",
    "Already visible 🚀\n\nNew observed content",
    "A".repeat(1800),
  ]) {
    for (const streaming of [true, false]) {
      const html = renderToStaticMarkup(
        <StreamMarkdown text={text} streaming={streaming} />,
      );
      for (const part of text.split("\n\n")) expect(html).toContain(part);
    }
  }
});

it("ordinary markdown keeps its prefix and open-code renderer unchanged on settlement", () => {
  const text = "Frozen paragraph\n\n```js\nconst n = 1";
  const live = renderToStaticMarkup(<StreamMarkdown text={text} streaming />);
  expect(live).toContain("<p>Frozen paragraph</p>");
  expect(live).toContain("hljs");
  expect(live).not.toContain("<code>```js");
  const ended = renderToStaticMarkup(<StreamMarkdown text={text} />);
  expect(ended).toBe(live);
});

it("uses the theme error ink for both KaTeX failure shapes without replacing the formula", () => {
  const formula = (tex: string) =>
    renderToStaticMarkup(<MarkdownBody text={`$${tex}$`} />);
  const missing = formula("\\frac");
  expect(missing).toContain('class="katex-error"');
  expect(missing).toMatch(/title="[^"]*KaTeX parse error:[^"]+"/);
  expect(missing).toMatch(
    /style="color:var\(--err-text\)"[^>]*>\\frac<\/span>/,
  );

  const unknown = formula("\\faceted");
  expect(unknown).toMatch(
    /class="katex-html"[\s\S]*<span[^>]*style="color:var\(--err-text\)"[^>]*>\\faceted<\/span>/,
  );
  const valid = formula("\\frac{1}{2}");
  expect(valid).toContain("<mfrac>");
  expect(valid).not.toMatch(/katex-error|--err-text/);
});

it("retains document-wide Markdown references without a terminal-state renderer swap", () => {
  const text =
    "See [reference][r].\n\nAnother paragraph.\n\n[r]: https://example.com/";
  const live = renderToStaticMarkup(<StreamMarkdown text={text} streaming />);
  const done = renderToStaticMarkup(<StreamMarkdown text={text} />);
  expect(live).toContain('href="https://example.com/"');
  expect(done).toBe(live);
});

// Parse the emitted HTML with the already-declared rehype parser. Compare the
// complete element/attribute/text tree, ignoring only source locations and the
// insignificant newlines BETWEEN document roots that ReactMarkdown emits.
// Whitespace inside lists, code, math, links and footnotes remains significant.
const htmlParser = unified().use(rehypeRaw);
function semanticHtml(html: string): unknown {
  const tree = htmlParser.runSync({
    type: "root",
    children: [{ type: "raw", value: html }],
  });
  return JSON.parse(
    JSON.stringify(
      tree.children.filter(
        (node) => node.type !== "text" || node.value.trim() !== "",
      ),
      (key, value) => (key === "position" ? undefined : value),
    ),
  );
}
function ordinaryHtml(text: string, streaming: boolean): string {
  return renderToStaticMarkup(
    <StreamMarkdown text={text} streaming={streaming} />,
  ).slice('<div class="md">'.length, -"</div>".length);
}

const semanticCases = [
  {
    name: "loose list item continuation, nested list, quote and code",
    text: "Intro\n\n1. first\n\n   continuation *inside* the first item\n\n   - nested\n\n     nested continuation\n\n   > quoted\n   >\n   > continuation\n\n       literal <tag>\n\n2. second\n\nAfter",
  },
  {
    name: "blockquote container and its loose list",
    text: "Intro\n\n> first\n>\n> - item\n>\n>   continuation\n>\n> last\n\nAfter",
  },
  {
    name: "indented code across blank lines, including tab indentation",
    text: "Intro\n\n    const a = 1;\n\n    <script>literal()</script>\n\n\tlast line\n\nAfter",
  },
  {
    name: "dollar display math across blank lines",
    text: "Intro\n\n$$\na^2\n\nb^2 = c^2\n$$\n\nAfter",
  },
  {
    name: "backslash display math across blank lines",
    text: String.raw`Intro

\[
a^2

b^2 = c^2
\]

After`,
  },
  {
    name: "nested backslash and dollar math in list/quote containers",
    text: String.raw`Intro

- formula

  \[
  x

  + y
  \]

> $$
> a
>
> + b
> $$

After`,
  },
  {
    name: "document references whose definitions are inside containers",
    text: 'Intro\n\n[link][r] and ![image][r].\n\nMiddle\n\n> [r]: https://example.com/ "title"\n\nAfter',
  },
  {
    name: "multiline, escaped and duplicate reference definitions",
    text: 'Intro\n\n[one][a\\]b] and [shortcut].\n\n[a\\]b]:\n  https://example.com/first\n  "First title"\n\n[shortcut]: https://example.com/short\n\n[a\\]b]: javascript:alert(1)\n\nAfter',
  },
  {
    name: "footnotes share numbering, repeated references and one final footer",
    text: "Intro\n\nFirst[^b], then[^a].\n\nAgain[^b].\n\n[^a]: Alpha\n\n    second paragraph\n\n[^b]: Beta with [link][r]\n\n[r]: https://example.com/\n\nAfter",
  },
  {
    name: "footnotes with definitions inside containers",
    text: "Intro\n\nNote[^n].\n\n> [^n]: quoted note\n>\n>     continuation\n\nAfter",
  },
  {
    name: "long fences, short false closers, and trailing junk on false closers",
    text: "Intro\n\n````js\nconst a = 1;\n```\n\n```` not a closer\n\nstill code\n````\n\nAfter",
  },
  {
    name: "tilde fences, invalid backtick info and adjacent top-level blocks",
    text: "Intro\n\n~~~txt\nliteral\n\n~~~\n# Heading\n\n```bad`info\nnot fenced\n\nAfter",
  },
  {
    name: "GFM table, tasks, strikethrough, autolinks and setext heading",
    text: "Title\n=====\n\n| A | B |\n| - | - |\n| ~~old~~ | https://example.com |\n\n- [x] done\n\n  continuation\n\nAfter",
  },
  {
    name: "safe output for raw HTML, images, links and literal code",
    text: "Intro\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) ![remote](https://example.com/image)\n\n    <img src=x onerror=alert(1)>\n\n    & literal\n\n[secret][s]\n\n> [s]: https://example.com/?token=secret\n\nAfter",
  },
];

describe("semantic segmentation matches the authoritative MarkdownBody", () => {
  it.each(semanticCases)("$name", ({ text }) => {
    const whole = semanticHtml(
      renderToStaticMarkup(<MarkdownBody text={text} />),
    );
    for (const streaming of [true, false]) {
      const html = ordinaryHtml(text, streaming);
      expect(semanticHtml(html)).toEqual(whole);
      expect(html).not.toMatch(/<(?:script|iframe|img)\b/);
      expect(html).not.toMatch(/href="(?:javascript:|[^"\s]*\?token=)/);
    }
  });

  it("revises only syntax affected by arriving math closers or definitions, never by terminal status", () => {
    const snapshots = [
      "Unrelated prefix\n\n\\[\na",
      "Unrelated prefix\n\n\\[\na\n\nb",
      "Unrelated prefix\n\n\\[\na\n\nb\n\\]\n\nTail",
      "Unrelated prefix\n\n[ref]\n\nTail",
      "Unrelated prefix\n\n[ref]\n\nTail\n\n> [ref]: https://example.com/",
      "Unrelated prefix\n\n```js\nconst n = 1",
    ];
    for (const text of snapshots) {
      const expected = semanticHtml(
        renderToStaticMarkup(<MarkdownBody text={text} />),
      );
      const live = ordinaryHtml(text, true);
      expect(semanticHtml(live)).toEqual(expected);
      expect(ordinaryHtml(text, false)).toBe(live);
    }
  });
});

it("exposes the recorded fence language and separate keyboard fold/copy actions outside the scroller", () => {
  const html = renderToStaticMarkup(
    <MarkdownBody text={"```python\nx = 1\nx\n```"} />,
  );
  expect(html).toMatch(
    /data-field-chrome="" class="code-caption"><button type="button" aria-expanded="true">.*?python<\/button><button[^>]*aria-label="Copy displayed text"/,
  );
  expect(html.match(/data-field-chrome="" class="code-num"/g)).toHaveLength(2);
  expect(html).not.toMatch(/<(pre|code)[^>]*data-field-chrome/);
  expect(html.indexOf("code-caption")).toBeLessThan(html.indexOf("<pre"));
  expect(html).toContain('aria-label="Line numbers"');
  expect(html).toContain('aria-label="Expand for reading"');
});

it("folds long fences while retaining the tail for in-field search", () => {
  const text = `\`\`\`diff\n${"+added\n".repeat(40)}-last\n\`\`\``;
  const html = ordinaryHtml(text, true);
  expect(html).toContain('data-folded="true"');
  expect(html).toContain("Show all 41 lines");
  expect(html).toContain("-last");
  expect(ordinaryHtml(text, false)).toBe(html);
});

it("only promotes complete project file tokens outside links and code blocks", () => {
  const text = [
    "见：src/a.ts:23，`lib/b.js#L7` and main.py:4:2.",
    "`web/src/app/use-app-shortcuts.ts:31-70` src/b.ts:10-2",
    "../src/a.ts:4 /repo/src/a.ts:5 https://example.org/x.ts:1 auth.json:1 src/a.ts:0",
    "`run src/a.ts:4` [lib/b.js:5](https://example.org)",
    "```txt\nsrc/a.ts:8\n```",
  ].join("\n\n");
  const tree = unified().use(remarkFileReferences).runSync(fromMarkdown(text));
  const refs = tree.children.flatMap((node) =>
    node.type === "paragraph"
      ? node.children.flatMap((child) =>
          child.type === "link" && !child.url ? [child.data?.hProperties] : [],
        )
      : [],
  );
  expect(refs).toEqual([
    { dataFileReference: "src/a.ts:23" },
    { dataFileReference: "lib/b.js#L7" },
    { dataFileReference: "main.py:4:2" },
    { dataFileReference: "web/src/app/use-app-shortcuts.ts:31-70" },
  ]);
  // No preview provider: keep the original text, not a dead action or URL.
  expect(renderToStaticMarkup(<MarkdownBody text={text} projectLinks />)).toBe(
    renderToStaticMarkup(<MarkdownBody text={text} />),
  );
});

it("highlights core languages synchronously and loads secondary languages on demand", async () => {
  expect(CORE_LANGUAGES).toContain("typescript");
  expect(CORE_LANGUAGES).toContain("python");
  expect(CORE_LANGUAGES).not.toContain("arduino");
  expect(CORE_LANGUAGES).not.toContain("vbnet");
  expect(isExtraLanguage("swift")).toBe(true);
  expect(isExtraLanguage("rb")).toBe(true);
  expect(isExtraLanguage("sql")).toBe(true);
  expect(isExtraLanguage("arduino")).toBe(false);

  // Core languages highlight synchronously on first render, including sublanguage classes.
  const coreHtml = renderToStaticMarkup(
    <MarkdownBody text={"```ts\nconst answer: number = 42;\n```"} />,
  );
  expect(coreHtml).toContain('<span class="hljs-keyword">const</span>');
  const xmlSubHtml = renderToStaticMarkup(
    <MarkdownBody text={"```html\n<script>const x = 1;</script>\n```"} />,
  );
  expect(xmlSubHtml).toContain('<span class="language-javascript">');

  // Secondary languages degrade cleanly as plain code before lazy registration,
  // then highlight after loadExtraLanguages() resolves.
  const sqlSample = "```sql\nSELECT id FROM runs;\n```";
  const before = renderToStaticMarkup(<MarkdownBody text={sqlSample} />);
  expect(before).toContain("SELECT id FROM runs;");
  expect(before).not.toContain("hljs-keyword");

  await expect(loadExtraLanguages()).resolves.toBe(true);
  const after = renderToStaticMarkup(<MarkdownBody text={sqlSample} />);
  expect(after).toContain('<span class="hljs-keyword">SELECT</span>');

  // Every canonical name and highlight.js alias in highlight-extra stays in sync with isExtraLanguage.
  const [{ default: hljsCore }, { extraLanguages }] = await Promise.all([
    import("highlight.js/lib/core"),
    import("../../web/src/rich/highlight-extra"),
  ]);
  const probe = hljsCore.newInstance();
  for (const [name, grammar] of Object.entries(extraLanguages)) {
    probe.registerLanguage(name, grammar);
    expect(isExtraLanguage(name), `missing extra language ${name}`).toBe(true);
    for (const alias of probe.getLanguage(name)?.aliases ?? [])
      expect(isExtraLanguage(alias), `missing extra alias ${alias}`).toBe(true);
  }

  // Unknown and opted-out languages never throw or invent tokens.
  const unknown = renderToStaticMarkup(
    <MarkdownBody text={"```not-a-real-lang\nplain text\n```"} />,
  );
  expect(unknown).toContain("plain text");
  expect(unknown).not.toContain("hljs-keyword");
});

// Markup ownership only. The CDP probe searches the mounted Inspector and
// inspects actual Highlight ranges, including after a view or page change.
it.each(["raw", "markdown", "diff"] as const)(
  "marks the artifact %s body separately from preview chrome",
  (view) => {
    const html = renderToStaticMarkup(
      <ArtifactPreview
        text={"# Facet\n\n[facet 7](relative) ![quartz](#image)"}
        view={view}
        setView={() => {}}
      />,
    );
    expect(html).not.toMatch(
      /<(button|select|option|footer|nav)[^>]*data-retained-field/,
    );
    if (view === "markdown") {
      expect(html).toMatch(
        /class="fp-markdown-zoom" data-retained-field="true"><div class="md">/,
      );
      expect(html).toContain(
        'facet 7<span data-field-chrome=""> [link unavailable]</span>',
      );
      expect(html).toContain(
        '<span data-field-chrome="">[Image omitted: </span>quartz<span data-field-chrome="">]</span>',
      );
    } else {
      expect(html.match(/data-retained-field="true"/g)).toHaveLength(2);
      expect(html).toMatch(
        view === "raw"
          ? /class="fp-code-text" data-retained-field="true"># Facet/
          : /class="scm-diff-line " data-retained-field="true"># Facet/,
      );
    }
  },
);

class FakeDomNode extends EventTarget {
  nodeType: number;
  tagName: string;
  nodeName: string;
  ownerDocument: FakeDomDocument;
  parentNode: FakeDomNode | null = null;
  childNodes: FakeDomNode[] = [];
  attributes = new Map<string, string>();
  nodeValue: string | null = null;
  style: Record<string, string> = {};
  open = false;
  showModalCalls = 0;
  closeCalls = 0;

  constructor(doc: FakeDomDocument, nodeType: number, name: string) {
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
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: FakeDomNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  setAttributeNS(_ns: string | null, name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild(child: FakeDomNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeDomNode, before: FakeDomNode | null) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child: FakeDomNode) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  showModal() {
    this.open = true;
    this.showModalCalls += 1;
    this.attributes.set("open", "");
  }
  close() {
    this.open = false;
    this.closeCalls += 1;
    this.attributes.delete("open");
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  hasClass(cls: string): boolean {
    return this.className.split(/\s+/).includes(cls);
  }
  findAll(predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    const visit = (node: FakeDomNode) => {
      if (predicate(node)) out.push(node);
      for (const child of node.childNodes) visit(child);
    };
    visit(this);
    return out;
  }
  click() {
    let top: FakeDomNode = this;
    while (top.parentNode && top.parentNode !== this.ownerDocument.body) {
      top = top.parentNode;
    }
    const dispatcher =
      top.parentNode === this.ownerDocument.body &&
      top !== this.ownerDocument.host
        ? this.ownerDocument.body
        : top;
    const event = new Event("click", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: this });
    dispatcher.dispatchEvent(event);
  }
}

class FakeDomDocument extends EventTarget {
  nodeType = 9;
  documentElement: FakeDomNode;
  body: FakeDomNode;
  host: FakeDomNode;
  activeElement: FakeDomNode | null = null;
  title = "";
  defaultView: unknown;
  constructor() {
    super();
    this.documentElement = new FakeDomNode(this, 1, "HTML");
    this.body = new FakeDomNode(this, 1, "BODY");
    this.documentElement.appendChild(this.body);
    this.host = this.createElement("div");
    this.body.appendChild(this.host);
  }
  createElement(tag: string) {
    return new FakeDomNode(this, 1, tag.toUpperCase());
  }
  createElementNS(_ns: string, tag: string) {
    return new FakeDomNode(this, 1, tag.toUpperCase());
  }
  createTextNode(text: string) {
    const node = new FakeDomNode(this, 3, "#text");
    node.nodeValue = text;
    return node;
  }
  createComment(text: string) {
    const node = new FakeDomNode(this, 8, "#comment");
    node.nodeValue = text;
    return node;
  }
}

let unmountDom: (() => void) | undefined;
afterEach(() => {
  unmountDom?.();
  unmountDom = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountMarkdown(node: ReactNode) {
  const doc = new FakeDomDocument();
  const win = Object.assign(new EventTarget(), {
    document: doc,
    HTMLIFrameElement: class {},
    location: new URL("http://localhost/app"),
  });
  doc.defaultView = win;
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("HTMLElement", FakeDomNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(doc.host as unknown as HTMLElement);
  act(() => {
    root.render(<LocaleProvider initial="en">{node}</LocaleProvider>);
  });
  const unmount = () => {
    act(() => root.unmount());
    if (unmountDom === unmount) unmountDom = undefined;
  };
  unmountDom = unmount;
  return { doc, host: doc.host, unmount };
}

describe("file reference validation and line bounds", () => {
  it("rejects IP:port, host:port, numeric versions, and container image refs while preserving real files", () => {
    const falsePositives = [
      "127.0.0.1:8080",
      "0.0.0.0:3000",
      "example.com:8080",
      "api.openai.com:443",
      "site.org:80",
      "cdn.net:443",
      "registry.io:5000",
      "preview.dev:5173",
      "portal.app:3000",
      "printer.local:631",
      "db.internal:5432",
      "v1.2.3:80",
      "ghcr.io/org/repo:1",
      "docker.io/library/node:22",
      "localhost/org/repo:1",
    ];
    for (const bad of falsePositives) {
      expect(parseProjectRelativeFileHref(bad), bad).toBeNull();
    }

    const prose = `Listen on ${falsePositives.join(" ")} and org/repo:1.`;
    const tree = unified()
      .use(remarkFileReferences)
      .runSync(fromMarkdown(prose));
    const refs = tree.children.flatMap((node) =>
      node.type === "paragraph"
        ? node.children.flatMap((child) =>
            child.type === "link" && !child.url
              ? [child.data?.hProperties]
              : [],
          )
        : [],
    );
    expect(refs).toEqual([]);

    // Valid files still auto-link across extensions, dotfiles, and extensionless build files.
    const validTokens = [
      "src/app.ts:42",
      "App.tsx:10-20",
      "Makefile:5",
      "Dockerfile:12",
      ".env.example:3",
      ".env.local:3",
      "web/src/styles/layout.css#L10-L20",
      "src/types.d.ts:1",
      "src/main.c:4",
      "include/app.h:8",
      "scripts/run.mjs:2",
      "package.json:1",
      "README.md:3",
      "ci/pipeline.yml:9",
      "docker/Dockerfile:12",
    ];
    const validTree = unified()
      .use(remarkFileReferences)
      .runSync(fromMarkdown(validTokens.join(" ")));
    const validRefs = validTree.children.flatMap((node) =>
      node.type === "paragraph"
        ? node.children.flatMap((child) =>
            child.type === "link" && !child.url
              ? [
                  (child.data?.hProperties as { dataFileReference?: string })
                    ?.dataFileReference,
                ]
              : [],
          )
        : [],
    );
    expect(validRefs).toEqual(validTokens);

    // Explicit Markdown links keep supporting extensionless paths under directories.
    expect(parseProjectRelativeFileHref("scripts/build")).toEqual({
      path: "scripts/build",
    });
  });

  it("rejects reversed #L ranges, zero lines/columns, and safe-integer overflows without fallthrough", () => {
    for (const invalid of [
      "src/a.ts#L30-L23",
      "src/a.ts#L30-23",
      "src/a.ts:30-23",
      "src/a.ts:0",
      "src/a.ts#L0",
      "src/a.ts:0-5",
      "src/a.ts#L0-L5",
      "src/a.ts:10:0",
      "src/a.ts#L10C0",
      "src/a.ts#L10C5-L10C3",
      "src/a.ts:99999999999999999999",
      "src/a.ts#L99999999999999999999",
      "src/a.ts:1-99999999999999999999",
      "src/a.ts#L1-L99999999999999999999",
      "src/a.ts:1:99999999999999999999",
      "src/a.ts#L1C99999999999999999999",
      "src/a.ts:10:20:30",
      "src/a.ts:10-",
      "src/a.ts:10#L20",
    ]) {
      expect(parseProjectRelativeFileHref(invalid), invalid).toBeNull();
      expect(
        resolveDocumentRelativeFileHref(`../${invalid}`, "docs/guide.md"),
        `doc:${invalid}`,
      ).toBeNull();
    }

    expect(parseProjectRelativeFileHref("src/a.ts#L10-L20")).toEqual({
      path: "src/a.ts",
      line: 10,
    });
    expect(parseProjectRelativeFileHref("src/a.ts#L10-10")).toEqual({
      path: "src/a.ts",
      line: 10,
    });
    expect(parseProjectRelativeFileHref("src/a.ts#L10C5-L12C2")).toEqual({
      path: "src/a.ts",
      line: 10,
    });
    expect(
      resolveDocumentRelativeFileHref("../src/a.ts#L10-L20", "docs/guide.md"),
    ).toEqual({
      path: "src/a.ts",
      line: 10,
    });
  });

  it("renders explicit and auto-linked .md-file-link pills without doubled or dropped line ranges and dispatches clicks", () => {
    const open = vi.fn();
    const stop = registerFilePreviewLink({ baseCwd: "/repo", open });
    let unmount: (() => void) | undefined;
    try {
      const md = [
        "[src/a.ts:10-20](src/a.ts:10-20)",
        "[src/a.ts:10:5](src/a.ts:10:5)",
        "[src/a.ts#L10](src/a.ts#L10)",
        "[src/a.ts#L10-L20](src/a.ts#L10-L20)",
        "[src/a.ts#L10C5](src/a.ts#L10C5)",
        "[src/a.ts#L10C5-L20C8](src/a.ts#L10C5-L20C8)",
        "[foo](src/a.ts:10-20)",
        "[bar](src/a.ts:10:5)",
        "[baz](src/a.ts#L10-L20)",
        "Check src/app.ts:42, `App.tsx:10-20`, Makefile:5, Dockerfile:12, .env.example:3, web/src/styles/layout.css#L10-L20 and ghcr.io/org/repo:1 and 127.0.0.1:8080 and example.com:8080 and api.openai.com:443 and v1.2.3:80.",
        "[bad](src/a.ts:0) [rev](src/a.ts#L30-L23) [big](src/a.ts:99999999999999999999)",
      ].join("\n\n");

      const mounted = mountMarkdown(
        <MarkdownBody text={md} projectLinks turnCwd="/repo/sub" />,
      );
      unmount = mounted.unmount;
      const { host } = mounted;

      // Container image refs, IP:port, host:port and version strings stay verbatim in prose.
      expect(host.textContent).toContain("ghcr.io/org/repo:1");
      expect(host.textContent).toContain("127.0.0.1:8080");
      expect(host.textContent).toContain("example.com:8080");
      expect(host.textContent).toContain("api.openai.com:443");
      expect(host.textContent).toContain("v1.2.3:80");
      // Invalid explicit links stay unavailable instead of turning into buttons.
      expect(host.textContent).toContain("bad [link unavailable]");
      expect(host.textContent).toContain("rev [link unavailable]");
      expect(host.textContent).toContain("big [link unavailable]");

      const buttons = host.findAll(
        (node) => node.tagName === "BUTTON" && node.hasClass("md-file-link"),
      );
      expect(buttons.map((btn) => btn.textContent)).toEqual([
        "src/a.ts:10-20",
        "src/a.ts:10:5",
        "src/a.ts#L10",
        "src/a.ts#L10-L20",
        "src/a.ts#L10C5",
        "src/a.ts#L10C5-L20C8",
        "foo:10-20",
        "bar:10:5",
        "baz:10-20",
        "app.ts:42",
        "App.tsx:10-20",
        "Makefile:5",
        "Dockerfile:12",
        ".env.example:3",
        "layout.css:10-20",
      ]);

      // Explicit link title preserves full range.
      expect(buttons[6].getAttribute("title")).toBe(
        "src/a.ts:10-20 · Open file",
      );

      // Clicking both explicit and auto-linked .md-file-link buttons invokes previewLink.open.
      act(() => {
        buttons[0].click();
        buttons[6].click();
        buttons[9].click();
        buttons[14].click();
      });
      expect(open).toHaveBeenCalledTimes(4);
      expect(open).toHaveBeenNthCalledWith(
        1,
        "src/a.ts",
        "/repo/sub",
        10,
        undefined,
      );
      expect(open).toHaveBeenNthCalledWith(
        2,
        "src/a.ts",
        "/repo/sub",
        10,
        undefined,
      );
      expect(open).toHaveBeenNthCalledWith(
        3,
        "src/app.ts",
        "/repo/sub",
        42,
        undefined,
      );
      expect(open).toHaveBeenNthCalledWith(
        4,
        "web/src/styles/layout.css",
        "/repo/sub",
        10,
        undefined,
      );
    } finally {
      unmount?.();
      stop();
    }
  });

  it("opens and closes the .technical-reader dialog via ReadingButton on fenced code blocks", () => {
    const { doc, host } = mountMarkdown(
      <MarkdownBody text={"```ts\nconst answer = 42;\n```"} />,
    );
    const expandBtn = host.findAll(
      (node) => node.tagName === "BUTTON" && node.hasClass("reading-expand"),
    )[0];
    expect(expandBtn).toBeDefined();
    expandBtn.focus();

    expect(
      doc.body.findAll((node) => node.hasClass("technical-reader")),
    ).toHaveLength(0);

    act(() => {
      expandBtn.click();
    });

    const dialog = doc.body.findAll(
      (node) => node.tagName === "DIALOG" && node.hasClass("action-dialog"),
    )[0];
    expect(dialog).toBeDefined();
    expect(dialog.showModalCalls).toBe(1);
    const reader = dialog.findAll((node) =>
      node.hasClass("technical-reader"),
    )[0];
    expect(reader).toBeDefined();
    expect(reader.textContent).toContain("const answer = 42;");

    const closeBtn = dialog.findAll(
      (node) => node.tagName === "BUTTON" && node.hasClass("dialog-close"),
    )[0];
    expect(closeBtn).toBeDefined();

    act(() => {
      closeBtn.click();
    });

    expect(dialog.closeCalls).toBe(1);
    expect(
      doc.body.findAll((node) => node.hasClass("technical-reader")),
    ).toHaveLength(0);
    expect(doc.activeElement).toBe(expandBtn);
  });
});
