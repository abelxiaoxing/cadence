// Source checks for known workspace selectors, not a browser cascade or a
// substitute for checking the shipped stylesheet. Contrast helpers adapted
// from pi-web-ui tests/helpers/theme-contrast.ts @ b627452c; MIT (c) 2026 xing-shuyin.
import { readFileSync } from "node:fs";
import { type Container, parse } from "postcss";
import { expect } from "vitest";

export type Scheme = "light" | "dark";
export type Rgba = readonly [number, number, number, number];

export const source = (name: string) =>
  readFileSync(new URL(`../../web/src/${name}`, import.meta.url), "utf8");
function expandImports(name: string, seen = new Set<string>()): string[] {
  if (seen.has(name)) return [];
  seen.add(name);
  const css = source(name);
  const sheets: string[] = [];
  for (const match of css.matchAll(/^@import\s+"\.\/([^"]+)";/gm)) {
    sheets.push(...expandImports(match[1], seen));
  }
  sheets.push(css);
  return sheets;
}
export const SHEETS = [
  ...expandImports("styles.css"),
  // Direct module imports are not reachable through the CSS manifest.
  source("timeline/timeline.css"),
  source("optics/prism-stage.css"),
  source("components/rich/reading.css"),
  source("components/workspace/trace-row.css"),
  source("components/workspace/trace-groups.css"),
  source("components/workspace/question-track.css"),
  source("components/workspace/history-activity.css"),
  source("components/workspace/conversation-entry.css"),
];
export const withoutComments = (css: string) =>
  css.replace(/\/\*[\s\S]*?\*\//g, "");

/** The :root declarations in source order, later ones winning. */
function rootTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const css of SHEETS.map(withoutComments))
    for (const block of css.matchAll(/^:root \{\n([\s\S]*?)\n\}/gm))
      for (const declaration of block[1].matchAll(
        /^ {2}(--[a-z0-9-]+):\s*([^;]+);/gm,
      ))
        tokens.set(declaration[1], declaration[2].replace(/\s+/g, " ").trim());
  return tokens;
}
export const TOKENS = rootTokens();

export const selectorKey = (s: string) =>
  s
    .trim()
    .replace(/\s+/g, " ")
    .replace(/="([a-z-]+)"\]/g, "=$1]")
    .replace(/\( | \)/g, (s) => s.trim())
    .replace(/\s*([,>])\s*/g, "$1");

/** Pass the ordered sheets the component loads. Query media/supports by
 * prefix and literal CSS nesting by path: `@media … / .parent / & > child`. */
export function declarationsFor(sheets: readonly string[]) {
  const result = new Map<string, string>();
  function collect(sheet: Container, scope: string, parents: string[]) {
    for (const node of sheet.nodes ?? []) {
      if (node.type === "atrule")
        collect(node, `${scope}@${node.name} ${node.params} / `, parents);
      else if (node.type === "rule") {
        const selectors = new Set([node.selector, ...node.selectors]);
        const paths = parents.flatMap((parent) =>
          [...selectors].map((child) =>
            parent ? `${parent} / ${child}` : child,
          ),
        );
        collect(node, scope, paths);
      } else if (node.type === "decl") {
        for (const parent of parents)
          result.set(
            `${selectorKey(scope + parent)} { ${node.prop} }`,
            node.value.replace(/\s+/g, " ").trim(),
          );
      }
    }
  }
  for (const css of sheets) collect(parse(css), "", [""]);
  return result;
}
export const declarations = declarationsFor(SHEETS);
export function declaration(
  selector: string,
  property: string,
  rules = declarations,
): string {
  const key = `${selectorKey(selector)} { ${property} }`;
  const value = rules.get(key);
  if (value === undefined) throw new Error(`Missing ${key}`);
  return value;
}
function resolveToken(token: string): string {
  const value = TOKENS.get(token);
  if (value === undefined) throw new Error(`${token} is not defined on :root`);
  return resolveValue(value);
}
/** Resolve a role's root aliases, leaving units intact (16px is not 16em). */
function resolveValue(value: string): string {
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  return alias ? resolveToken(alias[1]) : value;
}
export function ruleValue(
  selector: string,
  property: string,
  rules = declarations,
): string {
  return resolveValue(declaration(selector, property, rules));
}
function parseColor(value: string): Rgba | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba =
    /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(value) ??
    /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value);
  return rgba
    ? [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4] ?? 1)]
    : null;
}
/** A token's colour in one scheme; a single value serves both. */
export function color(token: string, scheme: Scheme): Rgba {
  const value = resolveToken(token);
  const pair = /^light-dark\( ?(.+?), (#[0-9a-f]{6}|rgba?\([^)]*\)) ?\)$/i.exec(
    value,
  );
  const parsed = parseColor(
    pair ? (scheme === "light" ? pair[1] : pair[2]) : value,
  );
  if (!parsed) throw new Error(`${token}: unreadable colour ${value}`);
  return parsed;
}
export function ruleColor(
  selector: string,
  property: string,
  scheme: Scheme,
  rules = declarations,
): Rgba {
  const value = declaration(selector, property, rules);
  const token = /^var\((--[\w-]+)\)$/.exec(value);
  if (!token) throw new Error(`${selector} { ${property}: ${value} }`);
  return color(token[1], scheme);
}
/** Composite one translucent layer over an opaque backing. */
export const over = (top: Rgba, under: Rgba): Rgba => [
  top[0] * top[3] + under[0] * (1 - top[3]),
  top[1] * top[3] + under[1] * (1 - top[3]),
  top[2] * top[3] + under[2] * (1 - top[3]),
  1,
];
function luminance([r, g, b]: Rgba): number {
  const [x, y, z] = [r, g, b]
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * x + 0.7152 * y + 0.0722 * z;
}
export function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export const AA = 4.5;
/** Glyphs, borders and bold headings: WCAG 1.4.11's 3:1. */
export const GRAPHIC = 3;

// StepText's notices sit beside (not inside) its Markdown. ChatTranscript's
// notices share this boundary in both the message list and current-plan panel.
export const readingHint = ".chat-messages-wrap .inspector-note";
export const readingAlert = ".chat-messages-wrap .banner-notice";
export const transcriptNote = ".chat-messages-wrap .transcript-note";
function alertRule(property: string, rules = declarations) {
  // The two-class selector wins where it declares a property; otherwise
  // the banner keeps the shell's error ink and backing.
  return rules.has(`${readingAlert} { ${property} }`)
    ? readingAlert
    : ".banner-notice";
}

/** The reading-size contract of one stylesheet text: the workspace sources
 * joined (theme.test.tsx) or the built bundle's cadence.css
 * (theme-shipped.test.tsx). */
export function expectWorkspaceReadingSizes(css: string) {
  const sheet = parse(css);
  // Index font resets in the same slot and source order as font-size. A later
  // `font: 11px var(--mono)` on a caption must not pass as a 12px label.
  sheet.walkDecls("font", (d) => {
    d.prop = "font-size";
    d.value =
      d.value.match(
        /(?:^|\s)(\d*\.?\d+px|var\(--workspace-[\w-]+-size\))(?=[/\s]|$)/,
      )?.[1] ?? d.value;
  });
  sheet.walkAtRules("media", (at) => {
    if (/^\((?:max-width:\s*900px|width\s*<=\s*900px)\)$/.test(at.params))
      at.params = "(max-width: 900px)";
  });
  const rules = declarationsFor([sheet.toString()]);
  const compact = "@media (max-width: 900px) / ";
  const prose = ".chat-turn .msg-text-main > .md"; // StepText, for both roles
  const editor = ".chat-composer textarea";
  const placeholder = `${editor}::placeholder`;
  const group = ".trace-group-head .chead-title";
  const required = {
    prose: [
      prose,
      ".chat-attempt-text",
      editor,
      `${compact}.chat-composer > textarea`,
    ],
    item: [
      ".toolcall-name",
      ".toolcall-path",
      group,
      ".termline code",
      ".toolcall-args pre",
      ".toolcall-output pre",
      ".session-item",
      ".file-item",
      ".file-upload-name",
      ".branch-row",
      ".agent-dock-label strong",
    ],
    control: [".model-option", ".rtr"],
    meta: [
      ".qn-list-idx",
      ".scm-files-count",
      ".ctx-menu-shortcut",
      ".gs-item-meta",
      ".chat-turn .msg-time",
      ".chat-turn .msg-role",
      ".msg-model",
      ".msg-context",
      ".session-time",
      ".session-sub",
      ".panel-hint",
      readingHint,
      readingAlert,
      transcriptNote,
      ".file-upload-state",
      ".branch-meta time",
      ".lp-live-pill",
      ".conversation-meta",
      ".chat-workspace > .conversation-header .ep-state",
      ".workbench-right-body .inspector-note",
      ".model-thinking button",
      ".model-trigger",
      ".model-trigger-level",
      ".model-popover-lead",
      ".model-group-label",
      ".model-option-note",
      ".model-empty",
      ".model-thinking-label",
      ".model-group-auth",
      ".model-scope-hint",
      ".deck-percent",
      ".deck-hairline",
      ".deck-row-open",
      ".deck-peek-row",
      ".deck-peek-target",
      ".agent-dock-label small",
      ".agent-dock-run-head",
      ".workflow-task-meta",
      ".workflow-task-path",
      ".workflow-task-steps",
      ".conversation-info",
      ".msg-state",
      ".msg-ident",
      ".message-field .field-details",
      ".page-controls.compact",
      ".scope-kind",
      ".model-popover-notes p",
      ".composer-hint",
      ".composer-status",
      ".mode-toggle",
      ".toolcall-output-label",
      ".statusbar",
      ".status-item",
      ".status-cwd",
      `${compact}.chat-composer > .composer-status`,
      `${compact}.chat-composer .composer-toolbar .model-trigger`,
      `${compact}.chat-composer .composer-toolbar .model-trigger-level`,
    ],
  };
  for (const [role, px] of [
    ["prose", 16],
    ["item", 14],
    ["control", 13],
    ["meta", 12],
  ] as const) {
    const token = `--workspace-${role}-size`;
    expect(declaration(":root", token, rules)).toBe(`${px}px`);
    for (const s of required[role])
      expect(declaration(s, "font-size", rules), s).toBe(`var(${token})`);
  }
  // Keep the intermediate file button and the text children at their parent's size.
  for (const s of [
    ".file-main",
    ".msg-context code",
    ".transcript-note > code",
    ".transcript-note > button",
    placeholder,
  ])
    expect(declaration(s, "font-size", rules), s).toBe("inherit");
  for (const [s, role] of [
    [prose, "prose"],
    [".chat-turn .msg-text-main a[href]", "link"],
    [editor, "prose"],
    [placeholder, "meta"],
    [group, "item"],
    [".file-upload-name", "item"],
    [".file-upload-state", "meta"],
    [".panel-hint", "meta"],
    [".workbench-right-body .inspector-note", "meta"],
    ['.model-thinking button[aria-pressed="true"]', "item"],
    [readingHint, "meta"],
    [transcriptNote, "meta"],
    [".model-trigger-level", "meta"],
    [".status-cwd", "meta"],
  ] as const)
    expect(declaration(s, "color", rules), s).toBe(
      `var(--workspace-${role}-fg)`,
    );

  // Only the scoped banner must be 12px. The shell's ordinary control-size
  // banner cannot override it (including by making its reset important).
  sheet.walkRules((rule) => {
    if (rule.selectors.includes(".banner-notice"))
      rule.walkDecls("font-size", (d) => {
        expect(d.important).not.toBe(true);
      });
  });
  for (const [property, value] of [
    ["color", "var(--err-text)"],
    ["background", "var(--notice-err-bg)"],
  ])
    expect(declaration(alertRule(property, rules), property, rules)).toBe(
      value,
    );

  // ActivityList's unavailable button still names the work. Its local
  // disabled cue and the inks measured on glass/fallback in workspace-layout
  // must ship without fading either the row or generic disabled text.
  const row = ".session-item";
  const disabled = `.lp-panel ${row}:disabled`;
  expect(declaration(disabled, "opacity", rules)).toBe("1");
  expect(declaration(disabled, "border-style", rules)).toBe("dashed");
  expect(declaration(disabled, "border-color", rules)).toBe(
    declaration(disabled, "border-color"),
  );
  const genericDisabled = ":where(button:disabled)";
  expect(rules.get(`${genericDisabled} { opacity }`) ?? "1").toBe("1");
  expect(declaration(genericDisabled, "color", rules)).toBe(
    "var(--text-faint)",
  );
  expect(
    rules.get(`${disabled} { cursor }`) ??
      rules.get(`${row} { cursor }`) ??
      declaration(genericDisabled, "cursor", rules),
  ).toBe("not-allowed");
  for (const [leaf, ink] of [
    [".session-title", "var(--workspace-item-fg)"],
    [".session-sub", "var(--workspace-meta-fg)"],
  ]) {
    const foreground = [
      [`${disabled} ${leaf}`, leaf],
      [`${disabled} .session-info`, ".session-info"],
      [disabled, row],
    ]
      .map(
        ([specific, base]) =>
          rules.get(`${specific} { color }`) ?? rules.get(`${base} { color }`),
      )
      .find((value) => value && value !== "inherit");
    expect(foreground, leaf).toBe(ink);
  }

  // The scoped link override keeps the shared underline; the build must
  // include the same two ink colours measured against the canvas and bubble.
  expect(
    declaration(":is(.msg-text, .md) a[href]", "text-decoration", rules),
  ).toBe("underline");
  const pair = declaration(":root", "--workspace-link-fg").replaceAll(" ", "");
  const shippedPair = declaration(":root", "--workspace-link-fg", rules)
    .replaceAll(" ", "")
    .replace(
      /^var\(--lightningcss-light,(#[\da-f]+)\)var\(--lightningcss-dark,(#[\da-f]+)\)$/i,
      "light-dark($1,$2)",
    );
  expect(shippedPair).toBe(pair);

  // Guard the text leaves too: the group's title is not the tool name, the
  // folded `$ …` is .toolcall-path, and the folder is a *button* with a span.
  // Check size declarations targeting those leaves even inside a nested
  // component or media rule, not just the earlier unqualified declarations.
  const inheriting = {
    prose: [
      ".msg-text p",
      ".msg-text-main p",
      ".msg-user p",
      ".msg-assistant p",
      placeholder,
    ],
    item: [
      ".session-info",
      ".session-title",
      ".file-main",
      ".file-name",
      ".branch-text",
    ],
    meta: [
      ".model-trigger-text",
      ".transcript-note",
      ".msg-context code",
      ".status-cwd>span",
      ".status-latency",
      ".bar-item-duration",
      ".bar-item-text",
      ".ctx-val",
      ".ctx-max",
      ".cache-pct",
    ],
  };
  for (const [key, size] of rules) {
    if (!key.endsWith(" { font-size }")) continue;
    // Native nesting is indexed as `parent / child`; the minifier may flatten it.
    const s = key
      .slice(0, -" { font-size }".length)
      .replaceAll(" / ", " ")
      .replace(
        /(?:\.(?:active|running|selected|muted)|:(?:disabled|focus-visible|hover))+$/,
        "",
      );
    // The phone Details sheet mounts a separate WorkingFolderButton, outside the footer.
    if (s.includes(".mobile-details-folder")) continue;
    for (const role of ["prose", "item", "meta"] as const) {
      // Both transcript roles render paragraphs under .md, but e.g. a
      // .dialog-body .md paragraph belongs to a different reading surface.
      const paragraph =
        role === "prose" &&
        /\.md[ >]+p$/.test(s) &&
        (/\.msg-(?:text|user|assistant)|\.chat-turn/.test(s) ||
          /^\.md[ >]+p$/.test(s));
      const inherits =
        paragraph || inheriting[role].some((tail) => s.endsWith(tail));
      const toolTitle =
        role === "item" &&
        /\.toolcall-head\b/.test(s) &&
        s.endsWith(".chead-title");
      if (
        !inherits &&
        !toolTitle &&
        !required[role].some((tail) => s.endsWith(selectorKey(tail)))
      )
        continue;
      if (inherits && size === "inherit") continue;
      const alias = /^var\((--[\w-]+)\)$/.exec(size);
      const value = alias ? declaration(":root", alias[1], rules) : size;
      expect(value, s).toBe(
        declaration(":root", `--workspace-${role}-size`, rules),
      );
    }
  }
}
