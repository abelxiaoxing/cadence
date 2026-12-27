// Composer helpers, SSR and reading styles: prompt recall, the caret's visual
// line, the `@` path token and the remembered height. No DOM, layout or owner.
// Adapted from pi-web-ui tests/unit/{prompt-history,caret-visual-line,
// at-mention}.test.ts @ b627452c; MIT (c) 2026 xing-shuyin.
import { createRef, type KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newDesign } from "../../src/service/contracts/design.ts";
import type { FileEntry } from "../../src/service/contracts/workbench.ts";
import { ServiceClient } from "../../src/service-client.ts";
import {
  ChatComposer,
  type ChatComposerProps,
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  COMPOSER_MOBILE_MAX_HEIGHT,
  COMPOSER_MOBILE_MIN_HEIGHT,
  composerHeightCap,
  composerMinHeight,
  composerMobileHeightCap,
  readComposerHeight,
} from "../../web/src/components/workspace/ChatComposer";
import { ChatComposerDock } from "../../web/src/components/workspace/chat/ChatComposerDock";
import {
  DesignCard,
  designKeys,
} from "../../web/src/components/workspace/DesignCard";
import { resolvePreviewTarget } from "../../web/src/components/workspace/file-preview-context";
import {
  applyMention,
  isProjectRelativePath,
  matchAtToken,
  matchSlashToken,
  mentionEntries,
  mentionQuery,
  mentionReadable,
} from "../../web/src/composer/at-mention";
import {
  caretRowFlags,
  caretVisualLineFlags,
  logicalLineFlags,
} from "../../web/src/composer/caret-visual-line";
import {
  appendHistory,
  HISTORY_IDLE,
  loadPromptHistory,
  normalizeHistory,
  PROMPT_HISTORY_MAX,
  pushPromptHistory,
  stepHistory,
} from "../../web/src/composer/prompt-history";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
import { transport } from "./fixtures";
import {
  AA,
  color,
  contrast,
  declaration,
  over,
  ruleColor,
  ruleValue,
} from "./workspace-style-checks";

afterEach(() => vi.unstubAllGlobals());

describe("prompt history", () => {
  it("keeps only non-empty strings, trimmed", () => {
    for (const raw of [null, undefined, "x", { a: 1 }])
      expect(normalizeHistory(raw)).toEqual([]);
    expect(
      normalizeHistory(["  hello  ", "   ", 42, null, "world", ""]),
    ).toEqual(["hello", "world"]);
  });
  it("appends without mutating, skips blanks and an immediate repeat, and drops the oldest past the bound", () => {
    const h = ["a", "b"];
    expect(appendHistory(h, "   ")).toBe(h);
    expect(appendHistory(h, "")).toBe(h);
    expect(appendHistory(h, "b")).toBe(h);
    expect(appendHistory(h, " b ")).toBe(h);
    expect(appendHistory(h, "c")).toEqual(["a", "b", "c"]);
    expect(h).toEqual(["a", "b"]);
    expect(appendHistory(["1", "2", "3"], "4", 3)).toEqual(["2", "3", "4"]);
    let cur: string[] = [];
    for (let i = 0; i < PROMPT_HISTORY_MAX + 5; i++)
      cur = appendHistory(cur, `m${i}`);
    expect(cur).toHaveLength(PROMPT_HISTORY_MAX);
    expect(cur[0]).toBe("m5");
    expect(cur.at(-1)).toBe(`m${PROMPT_HISTORY_MAX + 4}`);
  });
  it("walks older and newer, keeps the draft it left and brings it back", () => {
    const history = ["first", "second", "third"];
    // Down from the draft goes nowhere; Up keeps the draft and shows the newest.
    expect(stepHistory(history, HISTORY_IDLE, "newer", "draft")).toBeNull();
    const up1 = stepHistory(history, HISTORY_IDLE, "older", "my draft");
    expect(up1).toEqual({
      cursor: { index: 2, draft: "my draft" },
      text: "third",
    });
    const up2 = stepHistory(history, up1?.cursor ?? HISTORY_IDLE, "older", "");
    const up3 = stepHistory(history, up2?.cursor ?? HISTORY_IDLE, "older", "");
    expect([up2?.text, up3?.text]).toEqual(["second", "first"]);
    // The oldest entry is the end of the way up.
    expect(
      stepHistory(history, up3?.cursor ?? HISTORY_IDLE, "older", ""),
    ).toBeNull();
    const down1 = stepHistory(
      history,
      up2?.cursor ?? HISTORY_IDLE,
      "newer",
      "",
    );
    expect(down1?.text).toBe("third");
    // Past the newest entry the draft that was left comes back.
    expect(
      stepHistory(history, down1?.cursor ?? HISTORY_IDLE, "newer", "third"),
    ).toEqual({ cursor: HISTORY_IDLE, text: "my draft" });
    expect(stepHistory([], HISTORY_IDLE, "older", "draft")).toBeNull();
  });
  it("is kept per checkout in the tab's storage and survives blocked or corrupt storage", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    pushPromptHistory("checkout:/a", "  first prompt ");
    pushPromptHistory("checkout:/a", "first prompt");
    pushPromptHistory("checkout:/a", "second");
    pushPromptHistory("checkout:/b", "elsewhere");
    expect(loadPromptHistory("checkout:/a")).toEqual([
      "first prompt",
      "second",
    ]);
    expect(loadPromptHistory("checkout:/b")).toEqual(["elsewhere"]);
    expect([...values.keys()]).toEqual([
      "cadence:prompt-history:checkout:/a",
      "cadence:prompt-history:checkout:/b",
    ]);
    values.set("cadence:prompt-history:checkout:/a", "{not json");
    expect(loadPromptHistory("checkout:/a")).toEqual([]);
    vi.stubGlobal("sessionStorage", {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    });
    expect(loadPromptHistory("checkout:/a")).toEqual([]);
    expect(() =>
      pushPromptHistory("checkout:/a", "kept in no store"),
    ).not.toThrow();
  });
});

describe("the caret's visual line", () => {
  it("names the first and last visual row from the measured offsets", () => {
    expect(caretRowFlags(0, 46)).toEqual({ first: true, last: false });
    expect(caretRowFlags(46, 46)).toEqual({ first: false, last: true });
    expect(caretRowFlags(0, 0)).toEqual({ first: true, last: true });
    expect(caretRowFlags(23, 69)).toEqual({ first: false, last: false });
    // One pixel of rounding is the same row; a whole row is not.
    expect(caretRowFlags(0, 1).last).toBe(true);
    expect(caretRowFlags(0, 23).last).toBe(false);
  });
  it("falls back to logical lines", () => {
    expect(logicalLineFlags("no newline at all", 5)).toEqual({
      first: true,
      last: true,
    });
    expect(logicalLineFlags("aaa\nbbb", 1)).toEqual({
      first: true,
      last: false,
    });
    expect(logicalLineFlags("aaa\nbbb", 5)).toEqual({
      first: false,
      last: true,
    });
    expect(logicalLineFlags("aaa\nbbb\nccc", 5)).toEqual({
      first: false,
      last: false,
    });
    expect(logicalLineFlags("", 0)).toEqual({ first: true, last: true });
  });
  it("without layout it never allows more than the logical line does, and a selection allows nothing", () => {
    const area = (value: string, start = value.length, end = start) =>
      ({
        value,
        selectionStart: start,
        selectionEnd: end,
      }) as HTMLTextAreaElement;
    // No document here: a wrapped long line is one logical line.
    expect(caretVisualLineFlags(area("long ".repeat(200)))).toEqual({
      first: true,
      last: true,
    });
    expect(caretVisualLineFlags(area("a\nb\nc", 2))).toEqual({
      first: false,
      last: false,
    });
    expect(caretVisualLineFlags(area("a\nb", 0, 2))).toEqual({
      first: false,
      last: false,
    });
    expect(caretVisualLineFlags(area(""))).toEqual({ first: true, last: true });
  });
});

const entry = (path: string, directory = false): FileEntry => ({
  name: path.split(/[\\/]/).at(-1) ?? path,
  path,
  directory,
});

describe("the @ path token", () => {
  it("is an @ that starts a word, up to the caret, without whitespace", () => {
    expect(matchAtToken("@", 1)).toEqual({ start: 0, query: "" });
    expect(matchAtToken("see @src/co", 11)).toEqual({
      start: 4,
      query: "src/co",
    });
    // Only what is before the caret counts.
    expect(matchAtToken("see @src/co and more", 8)).toEqual({
      start: 4,
      query: "src",
    });
    expect(matchAtToken("（@文件", 4)).toEqual({ start: 1, query: "文件" });
    // An address, a finished reference and a second @ are not tokens.
    expect(matchAtToken("mail a@b.c", 10)).toBeNull();
    expect(matchAtToken("@src/a.ts then", 14)).toBeNull();
    expect(matchAtToken("@@x", 3)).toBeNull();
    expect(matchAtToken("no token", 8)).toBeNull();
    // A caret outside the text is clamped, never read past either end.
    expect(matchAtToken("@a", 99)).toEqual({ start: 0, query: "a" });
    expect(matchAtToken("@a", -5)).toBeNull();
    expect(matchAtToken("@a", Number.NaN)).toBeNull();
  });
  it("splits into the folder to list and the name typed in it", () => {
    expect(mentionQuery("")).toEqual({ folder: "", name: "" });
    expect(mentionQuery("rea")).toEqual({ folder: "", name: "rea" });
    expect(mentionQuery("src/")).toEqual({ folder: "src", name: "" });
    expect(mentionQuery("src/web/Ap")).toEqual({
      folder: "src/web",
      name: "Ap",
    });
    expect(mentionQuery("src\\web\\Ap")).toEqual({
      folder: "src\\web",
      name: "Ap",
    });
    // A folder the read's request could not carry is not asked for.
    expect(mentionReadable("")).toBe(true);
    expect(mentionReadable("src/web")).toBe(true);
    expect(mentionReadable("x".repeat(1025))).toBe(false);
    expect(mentionReadable("a\0b")).toBe(false);
    expect(mentionReadable("a\ud800b")).toBe(false);
    expect(mentionReadable("文件夹/😀")).toBe(true);
  });
  it("narrows the listed entries: prefix matches first, case ignored, bounded", () => {
    const listed = [
      entry("docs", true),
      entry("README.md"),
      entry("src", true),
      entry("thread.ts"),
    ];
    expect(mentionEntries(listed, "")).toEqual(listed);
    expect(mentionEntries(listed, "re").map((e) => e.name)).toEqual([
      "README.md",
      "thread.ts",
    ]);
    expect(mentionEntries(listed, "zzz")).toEqual([]);
    expect(mentionEntries(listed, "", 2)).toHaveLength(2);
  });
  it("inserts a path, never contents: a file ends the reference, a folder keeps completing", () => {
    const text = "see @sr and more";
    const token = matchAtToken(text, 7);
    if (!token) throw new Error("token");
    expect(applyMention(text, token, 7, entry("src", true))).toEqual({
      text: "see @src/ and more",
      cursor: 9,
    });
    // The same text the Files pane's reference action inserts, then a space
    // (not doubled when one already follows).
    expect(applyMention(text, token, 7, entry("src/App.tsx"))).toEqual({
      text: "see @src/App.tsx and more",
      cursor: 17,
    });
    const end = "@src/A";
    const last = matchAtToken(end, 6);
    if (!last) throw new Error("token");
    expect(applyMention(end, last, 6, entry("src/App.tsx"))).toEqual({
      text: "@src/App.tsx ",
      cursor: 13,
    });
    // The listing's own separator is kept.
    expect(applyMention(end, last, 6, entry("src\\web", true)).text).toBe(
      "@src\\web\\",
    );
  });
});

it("a remembered height is a bounded manual height, anything else is automatic", () => {
  expect(readComposerHeight(null)).toBeNull();
  expect(readComposerHeight("")).toBeNull();
  expect(readComposerHeight("tall")).toBeNull();
  expect(readComposerHeight(String(COMPOSER_MIN_HEIGHT))).toBeNull();
  expect(readComposerHeight("180.4")).toBe(180);
  expect(readComposerHeight("9000")).toBe(COMPOSER_MAX_HEIGHT);
  // Never more than about two fifths of a short window, nor less than a few lines.
  expect(composerHeightCap(0)).toBe(COMPOSER_MAX_HEIGHT);
  expect(composerHeightCap(2000)).toBe(COMPOSER_MAX_HEIGHT);
  expect(composerHeightCap(600)).toBe(252);
  expect(composerHeightCap(200)).toBe(160);
  // Mobile uses a compact single-line floor and a tighter cap for soft keyboards.
  expect(composerMinHeight(390)).toBe(COMPOSER_MOBILE_MIN_HEIGHT);
  expect(composerMinHeight(900)).toBe(COMPOSER_MOBILE_MIN_HEIGHT);
  expect(composerMinHeight(901)).toBe(COMPOSER_MIN_HEIGHT);
  expect(composerMinHeight(0)).toBe(COMPOSER_MIN_HEIGHT);
  expect(composerMobileHeightCap(0)).toBe(COMPOSER_MOBILE_MAX_HEIGHT);
  expect(composerMobileHeightCap(900)).toBe(COMPOSER_MOBILE_MAX_HEIGHT);
  expect(composerMobileHeightCap(400)).toBe(112);
  expect(composerMobileHeightCap(200)).toBe(88);
});

const compact = "@media (max-width: 900px) / ";
const editor = ".chat-composer textarea";

it("fits a full 16px input line inside each automatic floor without changing the height caps", () => {
  for (const [selector, floor, cap] of [
    [editor, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT],
    [
      `${compact}.chat-composer > textarea`,
      COMPOSER_MOBILE_MIN_HEIGHT,
      COMPOSER_MOBILE_MAX_HEIGHT,
    ],
  ] as const) {
    expect(ruleValue(selector, "font-size")).toBe("16px");
    expect(declaration(selector, "min-height")).toBe(`${floor}px`);
    expect(declaration(selector, "max-height")).toBe(`${cap}px`);
    const leading = Number(ruleValue(selector, "line-height"));
    const [top = Number.NaN, , bottom = top] = declaration(selector, "padding")
      .split(" ")
      .map(Number.parseFloat);
    expect(leading).toBeGreaterThanOrEqual(1.5);
    expect(16 * leading + top + bottom).toBeLessThanOrEqual(floor);
  }
  expect(declaration(`${editor}::placeholder`, "font-size")).toBe("inherit");
});

it("uses 12px captions on the closed controls, including compact status and reasoning labels", () => {
  for (const selector of [
    ".model-trigger",
    ".model-trigger-level",
    ".mode-toggle",
    ".composer-hint",
    ".composer-status",
    ".composer-anchor",
    ".mention-menu-hint",
    ".mention-menu-note",
    ".mention-path",
    `${compact}.chat-composer > .composer-status`,
    `${compact}.chat-composer .composer-toolbar .model-trigger`,
    `${compact}.chat-composer .composer-toolbar .model-trigger-level`,
  ])
    expect(ruleValue(selector, "font-size"), selector).toBe("12px");
  expect(ruleValue(".mention-name", "font-size")).toBe("14px");
  expect(declaration(".composer-toolbar", "flex-wrap")).toBe("wrap");
  expect(declaration(".composer-toolbar .model-trigger", "flex-wrap")).toBe(
    "wrap",
  );
  expect(
    declaration(
      `${compact}.chat-composer .composer-toolbar .model-trigger-text`,
      "text-overflow",
    ),
  ).toBe("ellipsis");
});

it.each(["dark", "light"] as const)(
  "keeps the draft prominent and its hints readable on %s glass and the opaque fallback",
  (scheme) => {
    const plate = ".composer-dock::before";
    const glass = over(
      ruleColor(plate, "background", scheme),
      ruleColor("body", "background", scheme),
    );
    const solid = ruleColor(
      `@supports not (backdrop-filter: blur(1px)) / ${plate}`,
      "background-color",
      scheme,
    );
    const grain = color("--grain", scheme);
    expect(declaration(editor, "background")).toBe("transparent");
    expect(declaration("textarea::placeholder", "opacity")).toBe("1");
    for (const base of [glass, solid]) {
      for (const surface of [base, over(grain, over(grain, base))]) {
        const ratio = (selector: string) =>
          contrast(
            over(ruleColor(selector, "color", scheme), surface),
            surface,
          );
        expect(ratio(editor)).toBeGreaterThanOrEqual(7);
        expect(ratio(editor)).toBeGreaterThan(ratio(`${editor}::placeholder`));
        for (const selector of [
          `${editor}::placeholder`,
          ".composer-hint",
          ".composer-status",
          ".mode-toggle.off",
          ".model-trigger",
          ".model-trigger.empty",
          ".model-trigger.remembered .model-trigger-text",
          ".model-trigger-level",
        ])
          expect(ratio(selector), selector).toBeGreaterThanOrEqual(AA);
      }
    }
  },
);

const props = (fields: Partial<ChatComposerProps> = {}): ChatComposerProps => ({
  inputRef: createRef<HTMLTextAreaElement>(),
  draft: "",
  onDraft() {},
  locked: false,
  images: [],
  imageKey: () => undefined,
  imagesLocked: false,
  onAddImages() {},
  onRemoveImage() {},
  cadence: {
    active: false,
    armed: false,
    known: true,
    disabled: false,
    onClick() {},
  },
  model: {
    availability: { status: "unavailable" },
    read: {
      loading: false,
      isCurrent: () => true,
      reread() {},
      accept: () => false,
    },
    locked: false,
    open: false,
    onOpenChange() {},
    onChanged() {},
  } as unknown as ChatComposerProps["model"],
  hint: "",
  running: false,
  canStop: false,
  onStop() {},
  canSend: false,
  onSend() {},
  historyScope: "checkout",
  files: { client: new ServiceClient(transport()) },
  ...fields,
});
it("keeps Latest and Stop reachable while reading and expands for unfinished work", () => {
  const draw = (fields: Partial<ChatComposerProps>) =>
    renderToStaticMarkup(
      <ChatComposer
        {...props({
          reading: { latest: vi.fn(), unread: true, focusRequest: 0 },
          running: true,
          canStop: true,
          ...fields,
        })}
      />,
    );
  const mini = draw({});
  expect(mini).toContain('aria-label="Latest messages · Replying"');
  expect(mini).toContain('aria-label="Stop response"');
  expect(draw({ running: false })).toContain(
    'aria-label="Latest messages · New reply"',
  );
  for (const fields of [
    { draft: "draft" },
    { images: [new File(["a"], "a.png", { type: "image/png" })] },
    { anchor: <span>Editing</span> },
    { status: "Reconnect" },
    { locked: true },
  ]) {
    expect(draw(fields)).not.toContain("island-latest");
  }
});

it.each([true, false])(
  "keeps design choices outside the chat form (mobile=%s)",
  (mobile) => {
    const draft = newDesign(crypto.randomUUID(), {
      questions: designQuestionsFixture,
    });
    const html = renderToStaticMarkup(
      <ChatComposerDock
        t={(k) => k}
        centerEntry={false}
        mobile={mobile}
        hidden={false}
        nextCadence
        dockRef={createRef()}
        anchor={null}
        pinned={false}
        running={false}
        attaching={false}
        busy={false}
        pending=""
        onReleaseAnchor={() => {}}
        designCard={
          <DesignCard
            draft={draft}
            disabled={false}
            onReview={() => {}}
            onEdit={async () => ({ kind: "saved", draft })}
          />
        }
        composerProps={props()}
      />,
    );
    const card = html.indexOf('<section class="design-card"');
    expect(card).toBeGreaterThan(html.indexOf('class="composer-dock"'));
    const end = html.indexOf("</section>", card);
    expect(html.indexOf("<form")).toBeGreaterThan(end);
    for (const button of html.slice(card, end).matchAll(/<button\b[^>]*>/gu))
      expect(button[0]).toContain('type="button"');
  },
);

it("blocks held Enter on choices but leaves IME composition in the custom field to the browser", () => {
  class Button {}
  vi.stubGlobal("HTMLButtonElement", Button);
  const key = (isComposing: boolean, target: object) => {
    const e = {
      key: "Enter",
      repeat: true,
      target,
      nativeEvent: { isComposing },
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    };
    designKeys(e as unknown as KeyboardEvent<HTMLElement>);
    expect(e.stopPropagation).toHaveBeenCalledOnce();
    return e.preventDefault;
  };
  expect(key(false, new Button())).toHaveBeenCalledOnce();
  expect(key(true, {})).not.toHaveBeenCalled();
});

const composer = (fields?: Partial<ChatComposerProps>) =>
  renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ChatComposer {...props(fields)} />
    </LocaleProvider>,
  );

it("the composer is one form: a height handle, the draft, and Send or Stop as the last control", () => {
  const html = composer({ draft: "a draft", canSend: true });
  expect(html).toMatch(/^<form class="chat-composer">/);
  expect(html).toMatch(/<textarea[^>]*aria-label="Message"[^>]*>a draft</);
  expect(html).toContain(
    'class="model-trigger-text">Execution state unavailable</span>',
  );
  expect(html).toContain(
    'class="model-trigger-level" title="Thinking">Thinking · —</span>',
  );
  // The handle is a range input, so the keyboard can use it.
  expect(html).toMatch(
    /<input type="range" class="composer-resize"[^>]*aria-valuetext="Automatic"/,
  );
  expect(html).toMatch(/type="submit" class="primary"><svg/);
  expect(html).not.toContain("Stop response");
  // Nothing is listed before an `@` is typed in a focused text area.
  expect(html).not.toContain('role="listbox"');
  expect(html).not.toContain("aria-controls");
  const locked = composer({ draft: "sent", locked: true, canSend: false });
  expect(locked).toMatch(/<textarea disabled=""/);
  expect(locked).toMatch(/type="submit" class="primary" disabled=""/);
  // A live reply: Stop takes Send's place and never submits the form.
  const live = composer({ running: true, canStop: true });
  expect(live).toMatch(
    /<button type="button" class="danger"[^>]*aria-label="Stop response"/,
  );
  expect(live).not.toContain('type="submit"');
  expect(live).not.toContain("composer-split");
  // Text typed while it runs can go into that reply: queue behind it or
  // steer it, beside Stop, which stays.
  const offered = composer({
    running: true,
    canStop: true,
    draft: "use the cursor API",
    input: { enabled: true, onInput() {} },
  });
  expect(offered).toMatch(
    /<span class="composer-split"><button type="button" class="composer-queue" aria-label="Queue behind this reply"[^>]*>.*?<\/button><button type="button" class="composer-steer" aria-label="Steer this reply"/,
  );
  expect(offered).toContain("Alt+Enter");
  expect(offered).toContain("Ctrl+Enter");
  expect(offered).toMatch(/class="danger"[^>]*aria-label="Stop response"/);
  expect(offered).not.toContain('type="submit"');
  // Offered by the service but not for this text (empty, images, a mode change).
  expect(
    composer({
      running: true,
      canStop: true,
      input: { enabled: false, onInput() {} },
    }),
  ).not.toContain("composer-split");
  // Never beside Send: a settled conversation has only Send.
  expect(
    composer({
      draft: "next",
      canSend: true,
      input: { enabled: true, onInput() {} },
    }),
  ).not.toContain("composer-split");
});

it("shows the rewrite anchor and actionable Send blocker above the draft", () => {
  const html = composer({
    anchor: <div className="composer-anchor">Rewriting a message</div>,
    status: "Choose a model",
  });
  expect(html).toMatch(
    /class="composer-anchor">Rewriting a message<\/div>.*<p class="composer-status" role="status">Choose a model<\/p>.*<textarea[^>]*aria-description="Choose a model"/,
  );
  expect(html).toContain('class="ghost icon composer-attach"');
  expect(html).toMatch(
    /aria-label="Send"[^>]*aria-description="Choose a model"/,
  );
  const busy = composer({
    running: true,
    stopBlocked: "Cannot stop yet",
    cadence: {
      ...props().cadence,
      disabled: true,
      disabledReason: "Wait for reply",
    },
  });
  expect(busy).toMatch(
    /aria-label="Stop response"[^>]*aria-description="Cannot stop yet"/,
  );
  expect(busy).toMatch(
    /aria-label="Cadence"[^>]*aria-description="Wait for reply"/,
  );
});

it("keeps a live region ready while idle and announces progress without a visible row", () => {
  const idle = composer();
  expect(idle).toContain('<span class="visually-hidden" role="status"></span>');
  expect(idle).not.toContain("composer-status");

  const sending = composer({ locked: true, announcement: "Sending…" });
  expect(sending).toContain(
    '<span class="visually-hidden" role="status">Sending…</span>',
  );
  expect(sending).toMatch(/<textarea[^>]*aria-description="Sending…"/);
  expect(sending).not.toContain("composer-status");
});

it("touch-only mobile keyboards insert newlines on Enter instead of submitting", () => {
  const onSend = vi.fn();
  const onInput = vi.fn();
  const captureKeyDown = (fields: Partial<ChatComposerProps>) => {
    let handler: ((e: unknown) => void) | undefined;
    function Probe() {
      const form = ChatComposer(props(fields));
      const field = (
        form.props.children as readonly {
          type?: unknown;
          props?: { onKeyDown?(e: unknown): void };
        }[]
      ).find((el) => el && typeof el === "object" && el.type === "textarea");
      handler = field?.props?.onKeyDown;
      return form;
    }
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <Probe />
      </LocaleProvider>,
    );
    if (!handler) throw new Error("missing textarea");
    return handler;
  };
  const key = (extra: Record<string, unknown> = {}) => ({
    key: "Enter",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
    ...extra,
  });

  // Plain Enter inserts a newline on touch and desktop keyboards alike.
  vi.stubGlobal("window", {
    matchMedia: (query: string) => ({
      matches: query === "(pointer: coarse) and (hover: none)",
    }),
  });
  const idleKeyDown = captureKeyDown({
    draft: "line 1",
    canSend: true,
    onSend,
  });
  const touchEnter = key();
  idleKeyDown(touchEnter);
  expect(touchEnter.preventDefault).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();

  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
  });
  for (const extra of [
    {},
    { shiftKey: true },
    { altKey: true },
    { ctrlKey: true, shiftKey: true },
    { ctrlKey: true, altKey: true },
  ]) {
    const e = key(extra);
    idleKeyDown(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
  }
  expect(onSend).not.toHaveBeenCalled();

  // Ctrl+Enter and Cmd+Enter submit.
  const ctrlEnter = key({ ctrlKey: true });
  idleKeyDown(ctrlEnter);
  expect(ctrlEnter.preventDefault).toHaveBeenCalledOnce();
  expect(onSend).toHaveBeenCalledTimes(1);

  const cmdEnter = key({ metaKey: true });
  idleKeyDown(cmdEnter);
  expect(cmdEnter.preventDefault).toHaveBeenCalledOnce();
  expect(onSend).toHaveBeenCalledTimes(2);

  // While a reply runs: plain Enter inserts a newline, Ctrl/Cmd+Enter steers, Alt+Enter queues.
  const liveKeyDown = captureKeyDown({
    draft: "follow up",
    running: true,
    canStop: true,
    input: { enabled: true, onInput },
  });
  const livePlainEnter = key();
  liveKeyDown(livePlainEnter);
  expect(livePlainEnter.preventDefault).not.toHaveBeenCalled();
  expect(onInput).not.toHaveBeenCalled();

  const liveCtrlEnter = key({ ctrlKey: true });
  liveKeyDown(liveCtrlEnter);
  expect(liveCtrlEnter.preventDefault).toHaveBeenCalledOnce();
  expect(onInput).toHaveBeenLastCalledWith("steer");

  const liveCmdEnter = key({ metaKey: true });
  liveKeyDown(liveCmdEnter);
  expect(liveCmdEnter.preventDefault).toHaveBeenCalledOnce();
  expect(onInput).toHaveBeenLastCalledWith("steer");

  const liveAltEnter = key({ altKey: true });
  liveKeyDown(liveAltEnter);
  expect(liveAltEnter.preventDefault).toHaveBeenCalledOnce();
  expect(onInput).toHaveBeenLastCalledWith("queue");
});

it("matches leading slash tokens, rejects out-of-project mention paths, and maps worktree preview paths onto baseCwd", () => {
  expect(matchSlashToken("/cad", 4)).toEqual({ start: 0, query: "cad" });
  expect(matchSlashToken("  /c", 4)).toEqual({ start: 2, query: "c" });
  expect(matchSlashToken("/cadence go", 11)).toBeNull();
  expect(matchSlashToken("hi /cad", 7)).toBeNull();

  expect(isProjectRelativePath("web/src/App.tsx")).toBe(true);
  expect(isProjectRelativePath("/etc/passwd")).toBe(false);
  expect(isProjectRelativePath("../outside.ts")).toBe(false);
  expect(isProjectRelativePath("~/.ssh/id_rsa")).toBe(false);

  // Isolated worktree paths map cleanly back onto the checkout root:
  // 1) Explicit turnCwd match
  expect(
    resolvePreviewTarget(
      "/home/user/.local/state/cadence-worktrees-v1/abc/run1/integration/src/index.ts",
      "/home/user/repo",
      "/home/user/.local/state/cadence-worktrees-v1/abc/run1/integration",
    ),
  ).toBe("src/index.ts");
  expect(
    resolvePreviewTarget(
      "src/index.ts",
      "/home/user/repo",
      "/home/user/.local/state/cadence-worktrees-v1/abc/run1/integration",
    ),
  ).toBe("src/index.ts");
  // 2) Fallback regex without turnCwd (Subagent WorkflowAgentView turns):
  //    real 3-layer integration/merge and 4-layer tasks/<id> layouts
  expect(
    resolvePreviewTarget(
      "/home/user/.local/state/cadence-worktrees-v1/projHash/run1/integration/src/service/http.ts",
      "/home/user/repo",
    ),
  ).toBe("src/service/http.ts");
  expect(
    resolvePreviewTarget(
      "/home/user/.local/state/cadence-worktrees-v1/projHash/run1/merge-1234/web/src/App.tsx",
      "/home/user/repo",
    ),
  ).toBe("web/src/App.tsx");
  expect(
    resolvePreviewTarget(
      "/home/user/.local/state/cadence-worktrees-v1/projHash/run1/tasks/t1/src/index.ts",
      "/home/user/repo",
    ),
  ).toBe("src/index.ts");
  // Private service state and credential paths are refused up front.
  expect(
    resolvePreviewTarget(
      "/home/user/.local/state/cadence-assistant-v1/state.json",
      "/home/user/repo",
    ),
  ).toBeNull();
  expect(
    resolvePreviewTarget("/home/user/.pi/agent/auth.json", "/home/user/repo"),
  ).toBeNull();
});

it("ignores Enter when keyCode 229 signals an IME commit frame", () => {
  const onSend = vi.fn();
  const preventDefault = vi.fn();
  let onKeyDown: ((e: unknown) => void) | undefined;
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
  });
  function Probe() {
    const form = ChatComposer(props({ draft: "你好", canSend: true, onSend }));
    const field = (
      form.props.children as readonly {
        type?: unknown;
        props?: { onKeyDown?(e: unknown): void };
      }[]
    ).find((el) => el && typeof el === "object" && el.type === "textarea");
    onKeyDown = field?.props?.onKeyDown;
    return form;
  }
  renderToStaticMarkup(
    <LocaleProvider initial="en">
      <Probe />
    </LocaleProvider>,
  );
  if (!onKeyDown) throw new Error("missing textarea");
  onKeyDown({
    key: "Enter",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    nativeEvent: { isComposing: false, keyCode: 229 },
    preventDefault,
  });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
});
