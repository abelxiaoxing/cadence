import { describe, expect, it } from "vitest";
import {
  AA,
  color,
  contrast,
  declaration,
  declarationsFor,
  over,
  type Rgba,
  ruleColor,
  ruleValue,
  SHEETS,
  selectorKey,
  source,
  TOKENS,
} from "./workspace-style-checks";

const rules = declarationsFor([
  ...SHEETS,
  source("components/workspace/trace-row.css"),
  source("components/workspace/trace-groups.css"),
]);
const value = (selector: string, property: string) =>
  ruleValue(selector, property, rules);
const head = ".chat-turn :is(.toolcall-head, .thinking-head)";
const group = ".trace-group-head .chead-title";
const output = ".toolcall-output pre";
const args = ".toolcall-args pre";
const command = ".termline code";
const label = ".toolcall-output-label";
const badge = ".toolcall-badge";
const body = ".chat-turn :is(.thinking-body, .toolcall-body)";
const plate = ".chat-turn :is(.toolcall, .thinking).open::before";

// ChatSteps puts the literal `$ …` inside the path, not .toolcall-cmd. Read
// the matching leaf rules from most specific to least, including CSS nesting.
function headRule(leaf: "name" | "path", property: string) {
  const cls = `.toolcall-${leaf}`;
  const candidates = [
    `${head} / ${cls}`,
    `.chat-turn ${cls}`,
    leaf === "name" ? `.chead-title${cls}` : `.toolcall ${cls}`,
    cls,
  ];
  return (
    candidates.find((s) => rules.has(`${selectorKey(s)} { ${property} }`)) ??
    cls
  );
}

it("sizes the disclosure text, expanded command, arguments and output at their text elements", () => {
  for (const s of [
    headRule("name", "font-size"),
    headRule("path", "font-size"),
    group,
    command,
    args,
    output,
    ".file-diff-card",
  ])
    expect(value(s, "font-size"), s).toBe("14px");
  for (const s of [command, args, output]) {
    expect(declaration(s, "font-family", rules)).toBe("var(--mono)");
    expect(value(s, "line-height")).toBe("1.5");
  }
  for (const s of [
    label,
    badge,
    ".toolcall-body > p",
    ".chat-turn .thinking-label",
    ".file-diff-claim",
  ])
    expect(value(s, "font-size"), s).toBe("12px");
});

it("fits a single-line summary, copy action and chevron without constraining the expanded output", () => {
  for (const s of [".chat-turn .chead", ".chat-turn .chead-main"])
    expect(value(s, "min-height")).toBe("32px");
  for (const s of [".chead-title", ".toolcall-path", group]) {
    expect(value(s, "white-space")).toBe("nowrap");
    expect(value(s, "overflow")).toBe("hidden");
    expect(value(s, "text-overflow")).toBe("ellipsis");
  }
  expect(value(`${head} / .toolcall-path`, "min-width")).toBe("0");
  expect(
    declaration(
      `${head} / &:has(> .chead-copy) :is(.toolcall-path, .thinking-label)`,
      "margin-inline-end",
      rules,
    ),
  ).toBe("var(--copy-width)");
  expect(value(command, "white-space")).toBe("pre-wrap");
  expect(value(args, "overflow-wrap")).toBe("anywhere");
  expect(value(output, "max-height")).toBe("320px");
  expect(value(output, "overflow")).toBe("auto");
  expect(value(output, "white-space")).toBe("pre");
  expect(value(label, "flex-wrap")).toBe("wrap");
});

describe.each(["dark", "light"] as const)(
  "%s trace text contrast",
  (scheme) => {
    const ink = (s: string, prop = "color") =>
      ruleColor(s, prop, scheme, rules);
    const canvas = ink(
      '.chat-workspace[data-entry="received"]',
      "--dock-platform",
    );
    const legible = (s: string, bg: Rgba) =>
      expect(contrast(over(ink(s), bg), bg), s).toBeGreaterThanOrEqual(AA);

    it("keeps the folded and grouped summaries legible on flat, glass, fallback and hovered heads", () => {
      expect(declaration(plate, "background-color", rules)).toBe(
        "var(--card-bg, var(--bg-elev))",
      );
      const glass = over(color("--card-bg", scheme), canvas);
      const solid = ink(
        `@supports not (backdrop-filter: blur(1px)) / ${plate}`,
        "background-color",
      );
      expect(
        declaration(
          ".chat-turn .chead:has(button):is(:hover, :focus-within)",
          "background",
          rules,
        ),
      ).toBe("light-dark(var(--accent-soft), var(--glow-03))");
      expect(TOKENS.get("--glow-03")).toBe(
        "color-mix(in srgb, var(--text) 3%, transparent)",
      );
      const [r, g, b] = color("--text", scheme);
      const tint: Rgba =
        scheme === "light" ? color("--accent-soft", scheme) : [r, g, b, 0.03];
      const grain = color("--grain", scheme);
      for (const face of [canvas, over(grain, glass), over(grain, solid)]) {
        for (const bg of [face, over(tint, face)])
          for (const s of [
            headRule("name", "color"),
            headRule("path", "color"),
            group,
            ".chat-turn .thinking-label",
          ])
            legible(s, bg);
      }
    });

    it("checks the actual command, argument, output and status ink, including errors", () => {
      for (const [text, surface] of [
        [command, ".termline"],
        [args, args],
        [output, output],
        [`.toolcall.err ${output}`, output],
        [label, body],
        [".toolcall-body > p:not(.banner-notice)", body],
        [".banner-notice", ".banner-notice"],
        [".file-diff-card", ".file-diff-toolbar"],
        [".file-diff-claim", ".file-diff-toolbar"],
      ] as const)
        legible(text, ink(surface, "background"));
      const codeFace = ink(output, "background");
      expect(contrast(ink(output), codeFace)).toBeGreaterThan(
        contrast(ink(label), codeFace),
      );
      expect(ink(`.toolcall.err ${output}`)).not.toEqual(ink(output));
      const card = over(color("--card-bg", scheme), canvas);
      legible(badge, card);
      legible(`${badge}.pending`, card);
      for (const state of ["ok", "err"]) {
        const s = `${badge}.${state}`;
        legible(s, over(ink(s, "background"), card));
      }
    });
  },
);
