/* Adapted from pi-web-ui tests/unit/stream-markdown.test.ts @ e8bab487af208bc9a1ab60a821652323f598127f.
 * MIT (c) 2026 xing-shuyin. Pure tests, not browser/device evidence. */

import { renderToStaticMarkup } from "react-dom/server";
import rehypeRaw from "rehype-raw";
import { unified } from "unified";
import { beforeAll, describe, expect, it } from "vitest";
import { ArtifactPreview } from "../../web/src/components/review/ArtifactPreview";
import { MarkdownBody } from "../../web/src/components/rich/Markdown";
import { StreamMarkdown } from "../../web/src/components/StreamMarkdown";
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
