// The file preview's highlighted code block and the image lightbox. Pure and
// SSR only: no browser lays these out, decodes an image or opens a dialog.
import { Children, isValidElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Markdown } from "../../web/src/components/rich/Markdown";
import { gfmSlugHeading } from "../../web/src/components/rich/markdown-anchors";
import { DraftImage } from "../../web/src/components/workspace/ChatImages";
import { hostPath } from "../../web/src/components/workspace/FilesPanel";
import {
  parseProjectRelativeFileHref,
  registerFilePreviewLink,
  resolveDocumentRelativeFileHref,
} from "../../web/src/components/workspace/file-preview-context";
import {
  FilePreview,
  FilePreviewText,
} from "../../web/src/components/workspace/files/FilePreview";
import {
  ImageLightbox,
  ZOOM_MAX,
  ZOOM_MIN,
  zoomStep,
} from "../../web/src/components/workspace/ImageLightbox";
import { RetainedStepResult } from "../../web/src/components/workspace/RetainedStepResult";
import { LocaleProvider } from "../../web/src/i18n/locale";
import {
  assignHeadingIds,
  slugifyHeading,
} from "../../web/src/review/preview-toc";
import { fencedCode } from "../../web/src/rich/code-fence";
import { pngBytes } from "../helpers/images.ts";

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});

it("fences a text with more backticks than it contains, and only names a real language", () => {
  expect(fencedCode("a = 1\n", "python")).toBe("```python\na = 1\n```");
  // No final line break in the text: the closing fence still gets its own line.
  expect(fencedCode("plain")).toBe("```\nplain\n```");
  expect(fencedCode("x", "plaintext")).toBe("```\nx\n```");
  const markdown = "see:\n```sh\nls\n```\nand ````four````\n";
  expect(fencedCode(markdown, "markdown")).toBe(
    `\`\`\`\`\`markdown\n${markdown}\`\`\`\`\``,
  );
  // A language is a plain word; anything else could end the info string.
  expect(fencedCode("x", "py`thon\nevil")).toBe("```\nx\n```");
  expect(fencedCode("")).toBe("```\n\n```");
});

it("previews a file through the bundled highlighter, line by line and verbatim", () => {
  const source = [
    "import os",
    "",
    "def main():",
    '    return "```not a fence```"  # <b>kept as text</b>',
    "",
  ].join("\n");
  const html = renderToStaticMarkup(
    <FilePreviewText path="scripts/train.py" text={source} />,
  );
  expect(html).toContain('<div class="codeblock">');
  expect(html.match(/class="code-line"/g)).toHaveLength(4);
  expect(html).toContain('<span class="hljs-keyword">import</span>');
  expect(html).toContain('<span class="hljs-keyword">def</span>');
  // Backticks and markup inside the file are code, not Markdown or HTML.
  expect(html).toContain("```not a fence```");
  expect(html).toContain("&lt;b&gt;kept as text&lt;/b&gt;");
  expect(html).not.toContain("<b>");
  // An unknown extension is shown as it is, without invented highlighting.
  const plain = renderToStaticMarkup(
    <FilePreviewText
      path="notes.unknown"
      text={"# not a heading\n- [x] row"}
    />,
  );
  expect(plain.match(/class="code-line"/g)).toHaveLength(2);
  expect(plain).not.toContain("hljs-");
  expect(plain).not.toContain("<h1");
  expect(plain).toContain("# not a heading");
});

it.each([false, true])(
  "keeps draft filenames on their own controls, not in card text (locked: %s)",
  (disabled) => {
    const removed = vi.fn<(file: File) => void>();
    for (const name of ["first.png", "second.png"]) {
      const file = new File([pngBytes()], name, { type: "image/png" });
      const open = vi.fn();
      // SSR doesn't run validation effects. Render their successful URL state
      // and capture the callbacks supplied to the thumbnail and remove button.
      vi.mocked(useState)
        .mockReturnValueOnce([`blob:${file.name}`, vi.fn()])
        .mockReturnValueOnce([false, vi.fn()])
        .mockReturnValueOnce([null, open]);
      const actions: { preview?: () => void; remove?: () => void } = {};
      function Card() {
        const card = DraftImage({
          file,
          disabled,
          remove: () => removed(file),
        });
        for (const child of Children.toArray(card.props.children)) {
          if (!isValidElement<{ onOpen?(): void; onClick?(): void }>(child))
            continue;
          if (child.props.onOpen) actions.preview = child.props.onOpen;
          if (child.type === "button" && child.props.onClick)
            actions.remove = child.props.onClick;
        }
        return card;
      }
      const html = renderToStaticMarkup(<Card />);
      expect(html.replace(/<[^>]+>/g, "")).toBe("×");
      expect(html).toContain(`aria-label="Open image: ${file.name}"`);
      expect(html).toContain(`alt="${file.name}"`);
      const removeTag = html
        .match(/<button\b[^>]*>/g)
        ?.find((tag) =>
          tag.includes(`aria-label="Remove image: ${file.name}"`),
        );
      expect(removeTag).toBeDefined();
      expect(removeTag?.includes(" disabled")).toBe(disabled);
      actions.preview?.();
      expect(open.mock.lastCall?.[0]).toBe(file);
      if (!disabled) {
        actions.remove?.();
        expect(removed.mock.lastCall?.[0]).toBe(file);
      }
    }
  },
);

it("steps the lightbox zoom within its bounds", () => {
  expect(zoomStep(1, 1.25)).toBe(1.25);
  expect(zoomStep(1, 1 / 1.25)).toBe(0.8);
  expect(zoomStep(ZOOM_MAX, 1.25)).toBe(ZOOM_MAX);
  expect(zoomStep(ZOOM_MIN, 0.5)).toBe(ZOOM_MIN);
});

it.each([
  ["en", "Zoom in", "Fit to window", "Close"],
  ["zh", "放大", "适应窗口", "关闭"],
] as const)(
  "%s: the lightbox is a labelled dialog whose every control has a name",
  (locale, zoomIn, fit, close) => {
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <ImageLightbox
          blob={new Blob(["png"])}
          label="Attached image"
          onClose={() => {}}
        />
      </LocaleProvider>,
    );
    expect(html).toMatch(
      /^<dialog class="img-lightbox" aria-label="Attached image">/,
    );
    for (const name of [zoomIn, fit, close])
      expect(html).toContain(`aria-label="${name}"`);
    // Nothing is loaded on the server: a placeholder, no image, no size claim.
    expect(html).toContain('data-pending="true"');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("img-lightbox-dims");
    expect(html.match(/<button/g)).toHaveLength(5);
  },
);

it("copies a file's host path with the host's separator style", () => {
  expect(hostPath("/home/u/project", "src/a.ts")).toBe(
    "/home/u/project/src/a.ts",
  );
  expect(hostPath("/home/u/project/", "a.ts")).toBe("/home/u/project/a.ts");
  expect(hostPath("/", "etc")).toBe("/etc");
  expect(hostPath("C:\\work\\project", "src/a.ts")).toBe(
    "C:\\work\\project\\src\\a.ts",
  );
});

it("chunks large FilePreviewText with opt-in highlighting above 4,000 lines and switches Markdown preview to source on targetLine", () => {
  const big = Array.from(
    { length: 4050 },
    (_, i) => `const x${i} = ${i};`,
  ).join("\n");
  const bigHtml = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <FilePreviewText path="src/big.ts" text={big} />
    </LocaleProvider>,
  );
  expect(bigHtml).toContain("Enable syntax highlighting");
  expect(bigHtml).toContain("code-chunk-lazy");
  expect(bigHtml).not.toContain("hljs-keyword");

  const mdText = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join(
    "\n",
  );
  const mdWithLine = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <FilePreview
        path="README.md"
        cwd="/repo"
        targetLine={15}
        loading={false}
        file={{
          path: "README.md",
          absPath: "/repo/README.md",
          name: "README.md",
          kind: "text",
          size: mdText.length,
          text: mdText,
          limited: false,
          editable: true,
        }}
        onClose={() => {}}
      />
    </LocaleProvider>,
  );
  expect(mdWithLine).toContain(
    'class="code-line is-target-line" data-line="15"',
  );
  expect(mdWithLine).not.toContain("file-preview-rendered");
});

it("parses only strictly project-relative Markdown file hrefs and requires opt-in projectLinks", () => {
  expect(parseProjectRelativeFileHref("src/App.tsx")).toEqual({
    path: "src/App.tsx",
  });
  expect(parseProjectRelativeFileHref("./README.md#L15")).toEqual({
    path: "README.md",
    line: 15,
  });
  expect(parseProjectRelativeFileHref("web/src/App.tsx:42:3")).toEqual({
    path: "web/src/App.tsx",
    line: 42,
  });
  for (const bad of [
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "../secret.txt",
    "src/../secret.txt",
    "https://example.com/a.ts",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "cadence-assistant-v1/state.json",
    "auth.json",
    "#heading",
    "bareword",
  ]) {
    expect(parseProjectRelativeFileHref(bad)).toBeNull();
  }

  const open = vi.fn();
  const stop = registerFilePreviewLink({ baseCwd: "/repo", open });
  try {
    // SSR always treats file preview links as unavailable (getServerSnapshot = null).
    const ssrHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <Markdown projectLinks text="See [App](web/src/App.tsx#L10)" />
      </LocaleProvider>,
    );
    expect(ssrHtml).toContain("[link unavailable]");
    expect(ssrHtml).not.toContain("md-file-link");
  } finally {
    stop();
  }
});

it("progressively limits RetainedStepResult output past 400 lines while keeping full copy text", () => {
  const longText = Array.from({ length: 950 }, (_, i) => `row-${i + 1}`).join(
    "\n",
  );
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <RetainedStepResult
        file={{ kind: "file", path: "out.log", text: longText, limited: false }}
      />
    </LocaleProvider>,
  );
  expect(html).toContain("row-400");
  expect(html).not.toContain("row-401");
  expect(html).toContain("Showing the first 400 of 950 lines.");
  expect(html).toContain("Show 400 more lines");
  expect(html).toContain("Show all lines");
});

it("keeps truncated heading anchors URL-safe and deduplicates the complete prefix", () => {
  const prefix = "a".repeat(79);
  const letter = "\u{10400}";
  const ids = assignHeadingIds([
    { level: 2, label: `${prefix} next` },
    { level: 2, label: `${prefix}${letter}next` },
  ]).map(({ id }) => encodeURIComponent(id));
  expect(ids).toEqual([prefix, `${prefix}-2`]);
  const shorter = prefix.slice(1);
  expect(slugifyHeading(`${shorter}-${letter}`)).toBe(shorter);
  expect(slugifyHeading(`${shorter}${letter}next`)).toBe(`${shorter}${letter}`);
});

it("blocks percent-encoded drive, scheme, and control-char bypasses while resolving document-bounded relative links and anchors", () => {
  for (const bypass of [
    "C%3A%5CWindows%5Cwin.ini",
    "C%3A/Windows/win.ini",
    "C:123/foo.ts",
    "foo%00bar.ts",
    "foo%0Abar.ts",
    "%2Fetc%2Fpasswd",
    "javascript%3Aalert(1)",
    "README.md#section-anchor",
  ]) {
    expect(parseProjectRelativeFileHref(bypass), bypass).toBeNull();
  }

  expect(
    resolveDocumentRelativeFileHref("../README.md", "docs/guide.md"),
  ).toEqual({
    path: "README.md",
  });
  expect(
    resolveDocumentRelativeFileHref(
      "./remote-access.md#Explicit%20Personal%20HTTPS%20Access",
      "docs/guide.md",
    ),
  ).toEqual({
    path: "docs/remote-access.md",
    anchor: "Explicit%20Personal%20HTTPS%20Access",
  });
  expect(
    resolveDocumentRelativeFileHref("../src/App.tsx#L12-L20", "docs/guide.md"),
  ).toEqual({
    path: "src/App.tsx",
    line: 12,
  });
  for (const badDocHref of [
    "../../escape.md",
    "../cadence-assistant-v1/state.json",
    "C%3A%5CWindows%5Cwin.ini",
    "foo%00bar.md",
  ]) {
    expect(
      resolveDocumentRelativeFileHref(badDocHref, "docs/guide.md"),
      badDocHref,
    ).toBeNull();
  }
  expect(gfmSlugHeading("Port & Token")).toBe("port--token");
  expect(gfmSlugHeading("Explicit Personal HTTPS Access")).toBe(
    "explicit-personal-https-access",
  );
});

it("exposes header and line-number chat reference controls in FilePreview when onReference is provided", () => {
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <FilePreview
        path="src/app.ts"
        cwd="/repo"
        loading={false}
        file={{
          path: "src/app.ts",
          absPath: "/repo/src/app.ts",
          name: "app.ts",
          kind: "text",
          size: 20,
          text: "const a = 1;\nconst b = 2;\n",
          limited: false,
          editable: true,
        }}
        onReference={() => {}}
        onClose={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain('class="crumb file-preview-ref"');
  expect(html).toContain(
    'tabindex="-1" data-field-chrome="" class="code-num code-num-btn"',
  );
  expect(html).toContain('aria-label="Reference line 2 in the chat"');
});
