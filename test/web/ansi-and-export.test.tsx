import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatConversationMarkdown } from "../../web/src/client/conversation-export";
import { FileChangeCard } from "../../web/src/components/workspace/FileChangeCard";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { hasAnsiEscape, parseAnsiSegments } from "../../web/src/rich/ansi";
import { highlightCodeLines } from "../../web/src/rich/code-highlight";
import { parseFileMutationArgs } from "../../web/src/rich/file-diff";

describe("Batch 4 reading, ANSI, diff highlighting and Markdown export", () => {
  it("parses safe ANSI SGR color/style codes and strips non-SGR control escapes", () => {
    expect(hasAnsiEscape("plain text")).toBe(false);
    const raw =
      "\x1b[1;31mFAIL\x1b[0m \x1b[2K\x1b]8;;https://evil.example\x07link\x1b]8;;\x07 \x1b[32mPASS\x1b[0m";
    expect(hasAnsiEscape(raw)).toBe(true);
    const segments = parseAnsiSegments(raw);
    expect(segments).toEqual([
      { text: "FAIL", className: "ansi-bold ansi-fg-red" },
      { text: " link " },
      { text: "PASS", className: "ansi-fg-green" },
    ]);
  });

  it("highlights FileChangeCard lines with HAST syntax spans intersected with word-level diff tokens", () => {
    const data = parseFileMutationArgs(
      "edit",
      JSON.stringify({
        path: "src/app.ts",
        oldText: "const count = 1;",
        newText: "const total = 1;",
      }),
    );
    expect(data).not.toBeNull();
    if (!data) throw new Error("expected parsed diff");
    const html = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <FileChangeCard data={data} />
      </LocaleProvider>,
    );
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("char-del");
    expect(html).toContain("char-add");
    expect(html).toContain("count");
    expect(html).toContain("total");

    // Plaintext falls back to null without invented syntax tokens.
    expect(highlightCodeLines("hello", "plaintext")).toBeNull();
  });

  it("formats a conversation branch to clean Markdown and safely fences triple backticks", () => {
    const md = formatConversationMarkdown({
      title: "Fix build",
      turns: [
        {
          ordinal: 0,
          header: {
            id: "t1",
            status: "completed",
            notice: "",
            omitted: { thinking: false, media: false, other: false },
            steps: 3,
            stable: 3,
            entry: "e1",
            parent: null,
            at: 1735000000000,
          },
          steps: [
            {
              id: "u1",
              role: "user",
              text: "Check tests",
              name: "",
              target: "",
              error: false,
              clipped: false,
              parts: 0,
            },
            {
              id: "tc1",
              role: "tool",
              name: "bash",
              target: "echo `date`\n&& bun test",
              text: "ok\n```raw```",
              error: false,
              clipped: false,
              parts: 1,
            },
            {
              id: "a1",
              role: "assistant",
              text: "All tests pass.",
              name: "",
              target: "",
              error: false,
              clipped: false,
              parts: 0,
            },
          ],
        },
      ],
    });
    expect(md).toContain("# Fix build");
    expect(md).toContain("## User");
    expect(md).toContain("Check tests");
    expect(md).toContain("> Tool: ``bash echo `date` && bun test``");
    expect(md).toContain("````\nok\n```raw```\n````");
    expect(md).toContain("All tests pass.");
  });
});
