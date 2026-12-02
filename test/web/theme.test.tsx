// The glass colour tokens of both schemes and the theme choice. Contrast is
// computed from the stylesheet sources; no browser renders them here.
// Adapted from pi-web-ui tests/unit/theme-text-contrast.test.ts and
// tests/helpers/theme-contrast.ts @ b627452c; MIT (c) 2026 xing-shuyin.
import { readFileSync } from "node:fs";
import { parse } from "postcss";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyTheme,
  chooseTheme,
  currentTheme,
  nextTheme,
  preferredTheme,
  THEME_STORAGE_KEY,
} from "../../web/src/layout/theme";

import {
  AA,
  color,
  contrast,
  declaration,
  declarations,
  declarationsFor,
  GRAPHIC,
  over,
  ruleColor,
  ruleValue,
  SHEETS,
  selectorKey,
  source,
  TOKENS,
  withoutComments,
} from "./workspace-style-checks";

// StepText's notices sit beside (not inside) its Markdown. ChatTranscript's
// notices share this boundary in both the message list and current-plan panel.
const readingHint = ".chat-messages-wrap .inspector-note";
const readingAlert = ".chat-messages-wrap .banner-notice";
const transcriptNote = ".chat-messages-wrap .transcript-note";
function alertRule(property: string, rules = declarations) {
  // The two-class selector wins where it declares a property; otherwise
  // the banner keeps the shell's error ink and backing.
  return rules.has(`${readingAlert} { ${property} }`)
    ? readingAlert
    : ".banner-notice";
}

const PAGE = ["--bg", "--bg-elev", "--bg-elev2"];
/** Text tokens on the opaque surfaces they are written on. */
const ON_SURFACES: Readonly<
  Record<string, { min: number; surfaces: string[] }>
> = {
  "--text": { min: AA, surfaces: [...PAGE, "--code-bg", "--notice-info-bg"] },
  "--text-dim": { min: AA, surfaces: PAGE },
  "--text-faint": { min: AA, surfaces: [...PAGE, "--code-bg"] },
  "--accent-text": { min: AA, surfaces: PAGE },
  "--link": { min: AA, surfaces: PAGE },
  "--link-hover": { min: AA, surfaces: PAGE },
  "--link-soft": { min: AA, surfaces: PAGE },
  "--md-strong": { min: AA, surfaces: PAGE },
  "--green": { min: AA, surfaces: PAGE },
  "--red-text": { min: AA, surfaces: [...PAGE, "--notice-err-bg"] },
  "--err-text": { min: AA, surfaces: [...PAGE, "--notice-err-bg"] },
  "--amber-text": { min: AA, surfaces: [...PAGE, "--notice-warn-bg"] },
  "--code-text": { min: AA, surfaces: ["--code-bg"] },
  "--on-accent": {
    min: AA,
    surfaces: ["--accent-strong", "--brand-grad-a", "--brand-grad-b"],
  },
  "--hl-keyword": { min: AA, surfaces: ["--code-bg"] },
  "--hl-title": { min: AA, surfaces: ["--code-bg"] },
  "--hl-constant": { min: AA, surfaces: ["--code-bg"] },
  "--hl-string": { min: AA, surfaces: ["--code-bg"] },
  "--hl-builtin": { min: AA, surfaces: ["--code-bg"] },
  "--hl-comment": { min: AA, surfaces: ["--code-bg"] },
  "--hl-tag": { min: AA, surfaces: ["--code-bg"] },
  "--hl-bullet": { min: AA, surfaces: ["--code-bg"] },
  "--hl-addition": { min: AA, surfaces: ["--hl-addition-bg"] },
  "--hl-deletion": { min: AA, surfaces: ["--hl-deletion-bg"] },
  "--hl-section": { min: GRAPHIC, surfaces: ["--code-bg"] },
  "--accent": { min: GRAPHIC, surfaces: PAGE },
  "--red": { min: GRAPHIC, surfaces: PAGE },
  "--amber": { min: GRAPHIC, surfaces: PAGE },
  "--info-blue": { min: GRAPHIC, surfaces: PAGE },
};
/** Text on a translucent tint, itself laid over a page surface. */
const ON_TINTS: Readonly<Record<string, { tint: string; text: string[] }>> = {
  accent: {
    tint: "--accent-soft",
    text: ["--text", "--text-dim", "--text-faint", "--accent-text"],
  },
  red: { tint: "--red-soft", text: ["--red-text"] },
  green: { tint: "--green-soft", text: ["--green"] },
};

describe.each(["light", "dark"] as const)("%s scheme", (scheme) => {
  it("keeps every text token readable on the surfaces it is written on", () => {
    const failures: string[] = [];
    for (const [token, { min, surfaces }] of Object.entries(ON_SURFACES))
      for (const surface of surfaces) {
        const ratio = contrast(color(token, scheme), color(surface, scheme));
        if (ratio < min)
          failures.push(`${token} on ${surface}: ${ratio.toFixed(2)} < ${min}`);
      }
    expect(failures).toEqual([]);
  });
  it("keeps conversation prose stronger than its byline on the reading canvas, bubble and waiting row", () => {
    const workspace = '.chat-workspace[data-entry="received"]';
    expect(declaration(workspace, "background-color")).toBe(
      "var(--dock-platform)",
    );
    const canvas = ruleColor(workspace, "--dock-platform", scheme);
    const bubble = over(
      ruleColor(".msg-user .msg-body", "background", scheme),
      canvas,
    );
    const waiting = over(
      ruleColor(".chat-waiting", "background", scheme),
      canvas,
    );
    const prose = ".chat-turn .msg-text-main > .md";
    for (const [selector, faces] of [
      [prose, [canvas, bubble]],
      [".chat-turn .msg-text-main a[href]", [canvas, bubble]],
      [".chat-turn .msg-text-main blockquote", [canvas, bubble]],
      [".chat-attempt-text", [canvas, waiting]],
    ] as const) {
      const ink = ruleColor(selector, "color", scheme);
      for (const face of faces)
        expect(
          contrast(over(ink, face), face),
          selector,
        ).toBeGreaterThanOrEqual(7);
    }
    for (const selector of [
      ".chat-turn .msg-time",
      ".chat-turn .msg-role",
      ".msg-model",
      ".msg-context",
      ".msg-omitted",
      ".msg-versions",
      transcriptNote,
    ]) {
      const ink = ruleColor(selector, "color", scheme);
      const ratio = contrast(over(ink, canvas), canvas);
      expect(ratio, selector).toBeGreaterThanOrEqual(AA);
      expect(ratio, selector).toBeLessThan(
        contrast(ruleColor(prose, "color", scheme), canvas),
      );
    }
    const hintInk = ruleColor(readingHint, "color", scheme);
    const alertInk = ruleColor(alertRule("color"), "color", scheme);
    const alertFill = ruleColor(alertRule("background"), "background", scheme);
    for (const face of [canvas, bubble]) {
      expect(contrast(over(hintInk, face), face)).toBeGreaterThanOrEqual(AA);
      const errorFace = over(alertFill, face);
      expect(
        contrast(over(alertInk, errorFace), errorFace),
      ).toBeGreaterThanOrEqual(AA);
    }
    const expanded = '.msg-model[aria-expanded="true"]';
    const chip = over(ruleColor(expanded, "background", scheme), canvas);
    expect(
      contrast(ruleColor(expanded, "color", scheme), chip),
    ).toBeGreaterThanOrEqual(AA);
    for (const selector of [".chat-waiting-tag", ".chat-waiting-tag.queue"])
      expect(
        contrast(ruleColor(selector, "color", scheme), waiting),
      ).toBeGreaterThanOrEqual(AA);
  });
  it("paints a solid sash and two inset split-button focus indicators", () => {
    const sash = ".resize-handle:focus-visible";
    expect(declaration(sash, "border-left")).toBe("2px solid var(--text)");
    expect(declaration(".resize-handle", "background")).toBe("transparent");
    expect(
      declaration(".composer-split > button:focus-visible", "outline"),
    ).toBe("2px solid currentColor");
    expect(
      declaration(".composer-split > button:focus-visible", "outline-offset"),
    ).toBe("-4px");
    const canvas = ruleColor("body", "background", scheme);
    const composer = over(
      ruleColor(".composer-dock::before", "background", scheme),
      canvas,
    );
    const wing = over(color("--glass-surface", scheme), canvas);
    for (const surface of [
      canvas,
      composer,
      wing,
      color("--scroll-thumb", scheme),
      color("--scroll-thumb-hover", scheme),
    ]) {
      expect(contrast(color("--text", scheme), surface)).toBeGreaterThanOrEqual(
        GRAPHIC,
      );
    }
    for (const [selector, surface] of [
      [".composer-split > button", composer],
      [
        ".composer-split > .composer-steer",
        ruleColor(".composer-split > .composer-steer", "background", scheme),
      ],
    ] as const)
      expect(
        contrast(ruleColor(selector, "color", scheme), surface),
      ).toBeGreaterThanOrEqual(GRAPHIC);
  });
  it("marks selected sessions, files, workflow items and the current recent folder independently of keyboard focus", () => {
    const current = '.cwd-recent-list > button[aria-current="true"]';
    const row = `:is(.session-item.active, .file-item.selected, .agent-dock-run > .active, ${current})`;
    const marker = `${row}::before`;
    expect(declaration(row, "position")).toBe("relative");
    expect(declaration(marker, "content")).toBe('""');
    expect(declaration(marker, "inset-block")).toBe("6px");
    expect(declaration(marker, "inset-inline-start")).toBe("2px");
    expect(declaration(marker, "position")).toBe("absolute");
    expect(declaration(marker, "border-inline-start")).toBe(
      "3px solid var(--accent)",
    );
    const historyMark = ".lp-panel .session-item.active::before";
    expect(declaration(historyMark, "border-inline-start-width")).toBe("2px");
    expect(declaration(historyMark, "border-radius")).toBe("999px");
    const wing = over(color("--glass-surface", scheme), color("--bg", scheme));
    for (const surface of [wing, over(color("--accent-soft", scheme), wing)])
      expect(
        contrast(color("--accent", scheme), surface),
      ).toBeGreaterThanOrEqual(GRAPHIC);
    expect(
      declaration(".cwd-recent-list > button:focus-visible", "outline-offset"),
    ).toBe("-2px");
    const dialog = over(
      ruleColor(".action-dialog", "background", scheme),
      over(color("--scrim", scheme), color("--bg", scheme)),
    );
    expect(declaration(".action-dialog > section", "background")).toBe(
      "var(--card-bg, var(--bg-elev))",
    );
    for (const panel of [dialog, over(color("--grain", scheme), dialog)]) {
      const backing = over(color("--card-bg", scheme), panel);
      const selected = over(ruleColor(current, "background", scheme), backing);
      for (const face of [panel, backing, selected])
        expect(
          contrast(color("--accent", scheme), face),
        ).toBeGreaterThanOrEqual(GRAPHIC);
      expect(
        contrast(ruleColor(current, "color", scheme), selected),
      ).toBeGreaterThanOrEqual(AA);
      expect(
        contrast(ruleColor(":where(button)", "color", scheme), backing),
      ).toBeGreaterThanOrEqual(AA);
    }
  });
  it.each([
    '.cwd-footer > button:disabled[aria-busy="true"]',
    '.workflow-plan > .primary:disabled[aria-busy="true"]',
  ])(
    "keeps busy action %s readable without the primary gradient or disabled group fade",
    (busy) => {
      expect(declaration(busy, "opacity")).toBe("1");
      const face = ruleColor(busy, "background", scheme);
      expect(face[3]).toBe(1); // The button itself backs its state text.
      const ink = ruleColor(busy, "color", scheme);
      expect(contrast(over(ink, face), face)).toBeGreaterThanOrEqual(AA);
      for (const stop of ["--prism-a", "--prism-b"])
        expect(contrast(face, color(stop, scheme))).toBeGreaterThanOrEqual(
          GRAPHIC,
        );
    },
  );
  it("distinguishes the current panel pill independently of hover and focus", () => {
    const current = '.rp-tab:is([aria-pressed="true"], [aria-current="true"])';
    expect(declaration(".rp-tab", "border")).toBe("0");
    expect(declaration(".rp-tab", "border-radius")).toBe("999px");
    expect(declaration(current, "background")).not.toBe(
      declaration(".rp-tab:where(:hover:not(:disabled))", "background"),
    );
    expect(declaration(`${current}::after`, "border-bottom")).toBe(
      "2px solid var(--accent)",
    );
    expect(declaration(`${current}::after`, "position")).toBe("absolute");
    expect(declaration(".rp-tab:focus-visible", "outline-offset")).toBe("-2px");
    const selected = ruleColor(current, "background", scheme);
    const wing = over(color("--glass-surface", scheme), color("--bg", scheme));
    for (const surface of [
      selected,
      wing,
      ruleColor(
        "@media (min-width: 901px) / .drawer-right .rp-tabs",
        "background",
        scheme,
      ),
    ])
      expect(
        contrast(color("--accent", scheme), surface),
      ).toBeGreaterThanOrEqual(GRAPHIC);
  });
  it("reserves the cobalt Send face for an enabled action", () => {
    const idle = ".composer-toolbar > .primary:disabled";
    const send = ".composer-toolbar > .primary:enabled";
    const fill = ruleColor(send, "background", scheme);
    expect(ruleColor(idle, "background", scheme)).not.toEqual(fill);
    expect(declaration(idle, "box-shadow")).toBe("none");
    expect(
      contrast(ruleColor(send, "color", scheme), fill),
    ).toBeGreaterThanOrEqual(GRAPHIC);
  });
  it("separates folder and file strokes while keeping both visible on glass", () => {
    const wing = over(color("--glass-surface", scheme), color("--bg", scheme));
    const folder = ruleColor(".file-item.dir .file-icon", "color", scheme);
    const file = ruleColor(".file-icon", "color", scheme);
    expect(folder).not.toEqual(file);
    for (const ink of [folder, file])
      expect(contrast(ink, wing)).toBeGreaterThanOrEqual(GRAPHIC);
  });
  it("keeps the disabled mode label, model and placeholder readable on the input capsule", () => {
    const disabled = ".mode-toggle:disabled";
    expect(declaration(disabled, "opacity")).toBe("1");
    expect(declaration(".mode-toggle", "background")).toBe("transparent");
    expect(declaration(".model-trigger", "transition")).toBe("none");
    const dock = ".composer-dock";
    const plate = `${dock}::before`;
    expect(declaration(dock, "position")).toBe("relative");
    expect(declaration(plate, "position")).toBe("absolute");
    expect(declaration(plate, "inset")).toBe("0");
    expect(declaration(plate, "clip-path")).toBe(
      `inset(0 round ${declaration(dock, "border-radius")})`,
    );
    expect(declaration(plate, "pointer-events")).toBe("none");
    expect(declaration(plate, "backdrop-filter")).toBe("var(--glass-filter)");
    expect(declaration(dock, "z-index")).toBe("1");
    expect(declaration(plate, "z-index")).toBe("-1");
    for (const selector of [dock, ".chat-composer"]) {
      for (const property of ["clip-path", "overflow", "backdrop-filter"])
        expect(declarations.has(`${selector} { ${property} }`)).toBe(false);
    }
    expect(declaration(dock, "box-shadow")).toContain("var(--glass-shadow)");
    expect(declaration(plate, "background-image")).toBe("var(--grain-image)");
    const capsule = over(
      ruleColor(plate, "background", scheme),
      ruleColor("body", "background", scheme),
    );
    const fallback = ruleColor(
      `@supports not (backdrop-filter: blur(1px)) / ${plate}`,
      "background-color",
      scheme,
    );
    expect(fallback[3]).toBe(1);
    for (const surface of [capsule, fallback].flatMap((base) => [
      base,
      over(color("--grain", scheme), base),
    ])) {
      for (const selector of [
        disabled,
        ".model-trigger",
        ".model-trigger.empty",
        "input::placeholder,textarea::placeholder",
      ])
        expect(
          contrast(ruleColor(selector, "color", scheme), surface),
        ).toBeGreaterThanOrEqual(AA);
    }
    expect(declaration(disabled, "box-shadow")).toBe("none");
    expect(
      contrast(ruleColor(".mode-toggle.off", "color", scheme), capsule),
    ).toBeGreaterThanOrEqual(AA);
    const litFace = ruleColor(".mode-toggle.on", "background", scheme);
    expect(
      contrast(ruleColor(".mode-toggle.on", "color", scheme), litFace),
    ).toBeGreaterThanOrEqual(AA);
    expect(contrast(litFace, capsule)).toBeGreaterThanOrEqual(GRAPHIC);
    expect(declaration(".mode-toggle.on .mode-toggle-icon", "fill")).toBe(
      "currentColor",
    );
    expect(
      declaration(".mode-toggle.on .mode-switch::after", "background"),
    ).toBe("var(--on-accent)");
    expect(
      declaration(".mode-toggle.on .mode-switch::after", "transform"),
    ).toBe("translateX(10px)");
    // Binary lit/dim presentation: pending states inherit .on / .off cleanly without dashed overrides.
    for (const obsolete of [
      ".mode-toggle.on.armed { border }",
      ".mode-toggle.on.armed { background }",
      ".mode-toggle.off.leaving { border }",
      ".mode-toggle.off.leaving { color }",
    ])
      expect(declarations.has(obsolete)).toBe(false);
    expect(
      declaration("@media (max-width: 900px) / .composer-hint", "display"),
    ).toBe("none");
  });
  it.each([
    ["touch at rest", "@media (hover: none) / .composer-resize"],
    [
      "only the form hovered",
      ":where(.chat-composer:hover) > .composer-resize",
    ],
    [
      "direct interaction",
      ".composer-resize:hover, .composer-resize:focus-visible, .composer-resize:active",
    ],
  ])(
    "distinguishes the short composer grip on both sides: %s",
    (_, selector) => {
      expect(declaration(".composer-resize", "color")).toBe("transparent");
      const ink = ruleColor(selector, "color", scheme);
      // The centered mark straddles the top edge: shadow on reading canvas
      // above, translucent capsule (possibly a grain fleck) below.
      const canvas = ruleColor("body", "background", scheme);
      const capsule = over(
        ruleColor(".composer-dock::before", "background", scheme),
        canvas,
      );
      for (const surface of [
        canvas,
        over(
          color("--glass-shadow", scheme),
          over(color("--primary-glow", scheme), canvas),
        ),
        capsule,
        over(color("--grain", scheme), capsule),
      ])
        expect(contrast(over(ink, surface), surface)).toBeGreaterThanOrEqual(
          GRAPHIC,
        );
    },
  );
  it("distinguishes an empty Other idea from both its card and its fill before focus", () => {
    const ink = ruleColor(
      ".design-custom input:not(:focus)",
      "border-color",
      scheme,
    );
    const controls = ":where(input, select, textarea)";
    expect(declaration(controls, "border")).toMatch(/^1px solid /);
    const card = over(
      ruleColor(".workflow-plan", "background", scheme),
      ruleColor("body", "background", scheme),
    );
    for (const outside of [card, over(color("--grain", scheme), card)]) {
      const fill = over(ruleColor(controls, "background", scheme), outside);
      for (const side of [outside, fill])
        expect(contrast(ink, side)).toBeGreaterThanOrEqual(GRAPHIC);
    }
    expect(declaration("input:focus-visible", "outline")).toBe(
      "2px solid var(--accent)",
    );
  });
  it("keeps the wing material when either drawer slides over the scrim", () => {
    const wing = ".panel-drawer";
    const fill = ruleColor(wing, "background-color", scheme);
    expect(fill).toEqual(color("--glass-surface", scheme));
    expect(fill[3]).toBeLessThan(1);
    expect(declaration(wing, "border")).toBe("1px solid var(--glass-border)");
    expect(declaration(wing, "border-top-color")).toBe(
      "var(--glass-border-top)",
    );
    expect(declaration(wing, "background-image")).toBe("var(--grain-image)");
    expect(declaration(wing, "background-size")).toBe("var(--grain-size)");
    expect(declaration(wing, "backdrop-filter")).toBe("var(--glass-filter)");
    expect(declaration(wing, "box-shadow")).toContain("var(--shadow-1)");
    // The imported 768px rules include more specific compound selectors. A
    // later shorthand in either compact sheet can erase just part of the tier.
    const compactWing =
      /^@media \(max-width: (?:768|900)px\) \/ \.(?:panel-drawer|drawer-left|drawer-right)\S* \{/;
    for (const key of declarations.keys())
      if (compactWing.test(key))
        expect(key).not.toMatch(
          /\{ (background[^ ]*|backdrop-filter|border[^ ]*|box-shadow) \}$/,
        );
    // Compact drawers stay flex containers (never reverted to display: block).
    expect(declaration(wing, "display")).toBe("flex");
    expect(
      declarations.get(`@media (max-width: 768px) / ${wing} { display }`),
    ).toBeUndefined();
    expect(
      declarations.get(`@media (max-width: 900px) / ${wing} { display }`),
    ).toBeUndefined();
    // Desktop sidebar toggles must stay visible (panel-toggle comes before navigation/inspector-toggle).
    const orderedKeys = [...declarations.keys()];
    expect(
      orderedKeys.lastIndexOf(".navigation-toggle { display }"),
    ).toBeGreaterThan(orderedKeys.lastIndexOf(".panel-toggle { display }"));
    expect(declaration(".navigation-toggle", "display")).toBe("inline-flex");
    expect(declaration(".inspector-toggle", "display")).toBe("inline-flex");
    // Compact Markdown TOC stacks above content instead of being hidden.
    expect(
      declarations.get("@media (max-width: 900px) / .fp-toc { display }"),
    ).toBeUndefined();
    // Global search and sidebar filter inputs must not suppress base input:focus-visible outline.
    expect(declarations.get(".gs-input-row input { outline }")).toBeUndefined();
    expect(declarations.get(".lp-filter input { outline }")).toBeUndefined();
    const fallback = `@supports not (backdrop-filter: blur(1px)) / ${wing}`;
    const solid = ruleColor(fallback, "background-color", scheme);
    expect(solid[3]).toBe(1);
    for (const prop of ["background", "background-image", "background-size"])
      expect(declarations.has(`${fallback} { ${prop} }`)).toBe(false);
    const compact = `@media (max-width: 900px) / ${wing}`;
    for (const role of ["--text-dim", "--text-faint", "--control-fg"])
      expect(declaration(compact, role)).toBe("var(--text-secondary)");
    const ink = ruleColor(compact, "--text-secondary", scheme);
    const scrim = color("--scrim", scheme);
    for (const base of [
      solid,
      ...[0, 255].map((c) => over(fill, over(scrim, [c, c, c, 1]))),
    ]) {
      const face = over(color("--grain", scheme), base);
      expect(contrast(ink, face)).toBeGreaterThanOrEqual(AA);
      expect(contrast(color("--accent", scheme), face)).toBeGreaterThanOrEqual(
        GRAPHIC,
      );
    }
  });
  it("gives the no-project welcome a soft brand glow and a glass card", () => {
    const glow = color("--welcome-glow", scheme);
    expect(glow[3]).toBeLessThan(0.2);
    expect(declaration(".folder-setup .chat-messages", "background")).toBe(
      "radial-gradient( ellipse 620px 420px at 50% 40%, var(--welcome-glow), transparent 72% )",
    );
    const card = ".folder-setup .chat-welcome";
    expect(declaration(card, "background-color")).toBe("var(--glass-surface)");
    expect(declaration(card, "backdrop-filter")).toBe("var(--glass-filter)");
    expect(declaration(card, "border")).toBe("1px solid var(--glass-border)");
    expect(declaration(card, "border-top-color")).toBe(
      "var(--glass-border-top)",
    );
    expect(
      declaration(
        `@supports not (backdrop-filter: blur(1px)) / ${card}`,
        "background-color",
      ),
    ).toBe("var(--bg-elev)");
    // The card is the translucent glass over the page canvas; its hint text
    // must stay readable on that composite.
    const surface = over(
      color("--glass-surface", scheme),
      color("--bg", scheme),
    );
    expect(
      contrast(color("--text-dim", scheme), surface),
    ).toBeGreaterThanOrEqual(AA);
  });
  it.each([
    ".receipt",
    ".run-summary",
    ".scm-file",
    ".card",
    ".rtr",
    ".workflow-card",
    ".tools-body .toolcall",
    ".chat-turn :is(.toolcall, .thinking).open::before",
  ])(
    "%s keeps its lit top, quieter edges and static grain on a card backing",
    (card) => {
      const edge = card === ".rtr" ? "--glass-border" : "--glass-card-border";
      expect(declaration(card, "border-radius")).toMatch(/^1[4-6]px$/);
      expect(declaration(card, "border")).toBe(`1px solid var(${edge})`);
      expect(declaration(card, "border-top-color")).toBe(
        "var(--glass-border-top)",
      );
      expect(color("--glass-border-top", scheme)[3]).toBeGreaterThan(
        color(edge, scheme)[3],
      );
      expect(declaration(card, "background-image")).toBe("var(--grain-image)");
      expect(declaration(card, "background-size")).toBe("var(--grain-size)");
      expect(declaration(card, "backdrop-filter")).toBe("var(--card-filter)");
      expect(declaration(card, "box-shadow")).toContain(
        card === ".rtr" ? "var(--glass-shadow)" : "var(--glass-card-shadow)",
      );
      expect(declaration(card, "background-color")).toBe(
        "var(--card-bg, var(--bg-elev))",
      );
      const fallback = `@supports not (backdrop-filter: blur(1px)) / ${card}`;
      expect(ruleColor(fallback, "background-color", scheme)[3]).toBe(1);
      for (const prop of ["background", "background-image", "background-size"])
        expect(declarations.has(`${fallback} { ${prop} }`)).toBe(false);
      if (card === ".receipt")
        expect(declaration(card, "border-left")).toBe(
          "3px solid var(--accent)",
        );
    },
  );
  it("leaves the keyboard target above its card's filter plate without resetting the fill or grain", () => {
    const trace = ".chat-turn :is(.toolcall, .thinking)";
    expect(declaration(`${trace}.open`, "isolation")).toBe("isolate");
    expect(declaration(trace, "position")).toBe("relative");
    for (const base of [trace, ".toolcall", ".thinking"])
      expect(declarations.has(`${selectorKey(base)} { backdrop-filter }`)).toBe(
        false,
      );
    const plate = `${trace}.open::before`;
    expect(declaration(plate, "inset")).toBe("0");
    expect(declaration(plate, "z-index")).toBe("-1");
    expect(declaration(plate, "pointer-events")).toBe("none");
    expect(declaration(plate, "backdrop-filter")).toBe("var(--card-filter)");
  });
  it.each([".scm-file:hover", ".scm-file.active"])(
    "%s changes only the fill and preserves the file selection marker",
    (state) => {
      for (const prop of ["background", "background-image", "background-size"])
        expect(declarations.has(`${state} { ${prop} }`)).toBe(false);
      const fill = ruleColor(state, "background-color", scheme);
      expect(fill[3]).toBe(1);
      expect(fill).not.toEqual(
        ruleColor(
          "@supports not (backdrop-filter: blur(1px)) / .scm-file",
          "background-color",
          scheme,
        ),
      );
      const marker = ruleColor(".scm-file.active", "border-left-color", scheme);
      for (const surface of [fill, over(color("--grain", scheme), fill)]) {
        expect(contrast(marker, surface)).toBeGreaterThanOrEqual(GRAPHIC);
        expect(
          contrast(color("--text-dim", scheme), surface),
        ).toBeGreaterThanOrEqual(AA);
      }
    },
  );
  it.each([
    ".model-popover",
    ".mention-menu",
    ".view-menu-items",
    ".more-menu-items",
    ".img-lightbox-panel",
  ])("%s uses the raised menu material with an opaque fallback", (panel) => {
    const plate = [".model-popover", ".mention-menu"].includes(panel)
      ? `${panel}::before`
      : panel;
    expect(declaration(panel, "border")).toBe("1px solid var(--glass-border)");
    expect(declaration(panel, "border-top-color")).toBe(
      "var(--glass-border-top)",
    );
    expect(declaration(panel, "box-shadow")).toContain("var(--shadow-3)");
    expect(declaration(plate, "backdrop-filter")).toBe("var(--glass-filter)");
    expect(declaration(plate, "background-image")).toBe("var(--grain-image)");
    expect(declaration(plate, "background-size")).toBe("var(--grain-size)");
    expect(ruleColor(plate, "background", scheme)[3]).toBeGreaterThanOrEqual(
      0.95,
    );
    expect(
      ruleColor(
        `@supports not (backdrop-filter: blur(1px)) / ${plate}`,
        "background",
        scheme,
      )[3],
    ).toBe(1);
  });
  it("keeps the selected view legible and marked without interpolating when focus moves", () => {
    expect(
      declaration(".view-menu-items > button[aria-pressed]", "transition"),
    ).toBe("none");
    const selected = '.view-menu-items button[aria-pressed="true"]';
    expect(declaration(selected, "box-shadow")).toBe(
      "inset 2px 0 var(--accent)",
    );
    const menu = over(
      ruleColor(".view-menu-items", "background", scheme),
      color("--bg", scheme),
    );
    for (const face of [menu, over(color("--grain", scheme), menu)]) {
      const row = over(ruleColor(selected, "background", scheme), face);
      expect(
        contrast(ruleColor(selected, "color", scheme), row),
      ).toBeGreaterThanOrEqual(AA);
      for (const surface of [face, row])
        expect(
          contrast(color("--accent", scheme), surface),
        ).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });
  it("keeps the mention hint, names and selection rule distinct on the raised plate", () => {
    const plate = ".mention-menu::before";
    expect(declaration(plate, "pointer-events")).toBe("none");
    expect(declaration(".mention-list", "overflow-y")).toBe("auto");
    const menu = over(
      ruleColor(plate, "background", scheme),
      color("--bg", scheme),
    );
    const hint = ruleColor(".mention-menu-hint", "color", scheme);
    const name = ruleColor(".mention-name", "color", scheme);
    const selected = ".mention-item.active";
    const stroke = ruleColor(selected, "border-left-color", scheme);
    for (const backing of [menu, over(color("--grain", scheme), menu)]) {
      expect(contrast(hint, backing)).toBeGreaterThanOrEqual(AA);
      const row = over(ruleColor(selected, "background", scheme), backing);
      for (const side of [row, backing]) {
        expect(contrast(name, side)).toBeGreaterThanOrEqual(AA);
        expect(contrast(stroke, side)).toBeGreaterThanOrEqual(GRAPHIC);
      }
    }
  });
  it("does not fade the disabled model's label and reason as a group", () => {
    expect(declaration(".model-option:disabled", "opacity")).toBe("1");
    const menu = over(
      ruleColor(".model-popover::before", "background", scheme),
      color("--bg", scheme),
    );
    for (const selector of [".model-option", ".model-option-note"])
      expect(
        contrast(ruleColor(selector, "color", scheme), menu),
      ).toBeGreaterThanOrEqual(AA);
    const currentCard = over(
      ruleColor(".model-item.current", "background", scheme),
      menu,
    );
    expect(
      contrast(
        ruleColor('.model-option[aria-selected="true"]', "color", scheme),
        currentCard,
      ),
    ).toBeGreaterThanOrEqual(AA);
    const expandedCard = over(
      ruleColor(".model-item.expanded:not(.current)", "background", scheme),
      menu,
    );
    expect(
      contrast(ruleColor(".model-option", "color", scheme), expandedCard),
    ).toBeGreaterThanOrEqual(AA);
  });
  it("keeps every locked thinking level readable and outlines the pressed level on its menu", () => {
    const pressed = '.model-thinking button[aria-pressed="true"]';
    expect(declaration(".model-thinking button:disabled", "opacity")).toBe("1");
    expect(declaration(":where(button)", "background")).toBe(
      "var(--chip-bg, var(--bg-elev2))",
    );
    const menu = over(
      ruleColor(".model-popover::before", "background", scheme),
      color("--bg", scheme),
    );
    const solid = ruleColor(
      "@supports not (backdrop-filter: blur(1px)) / .model-popover::before",
      "background",
      scheme,
    );
    for (const plate of [solid, menu, over(color("--grain", scheme), menu)]) {
      const backing = over(
        ruleColor(".model-item.current", "background", scheme),
        plate,
      );
      const face = over(ruleColor(pressed, "background", scheme), backing);
      expect(
        contrast(ruleColor(pressed, "color", scheme), face),
      ).toBeGreaterThanOrEqual(AA);
      expect(
        contrast(
          ruleColor(":where(button)", "color", scheme),
          over(color("--chip-bg", scheme), backing),
        ),
      ).toBeGreaterThanOrEqual(AA);
      for (const side of [backing, face])
        expect(
          contrast(ruleColor(pressed, "border-color", scheme), side),
        ).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });
  it("marks the active search option with a solid stroke against the dialog and row", () => {
    expect(declaration(".gs-item", "border-inline-start")).toBe(
      "3px solid transparent",
    );
    const active = '.gs-item[aria-selected="true"]';
    const ink = ruleColor(active, "border-inline-start-color", scheme);
    const menu = over(color("--menu-bg", scheme), color("--bg", scheme));
    for (const surface of [
      menu,
      over(ruleColor(active, "background", scheme), menu),
    ])
      expect(contrast(ink, surface)).toBeGreaterThanOrEqual(GRAPHIC);
  });
  it("keeps the selected artifact number readable after pointer departure", () => {
    const code = ruleColor(".fp-code", "background", scheme);
    const selected = over(
      ruleColor(".fp-line.sel", "background", scheme),
      code,
    );
    const gutter = over(
      ruleColor(".fp-line.sel .fp-num", "background", scheme),
      selected,
    );
    expect(
      contrast(ruleColor(".fp-num", "color", scheme), gutter),
    ).toBeGreaterThanOrEqual(AA);
  });
  it("distinguishes resting question marks and underlined prose links on the reading canvas", () => {
    const link = ":is(.msg-text, .md) a[href]";
    expect(declaration(link, "overflow-wrap")).toBe("anywhere");
    expect(declaration(link, "text-decoration")).toBe("underline");
    const bg = ruleColor("body", "background", scheme);
    const mark = over(ruleColor(".qn-bar", "background", scheme), bg);
    expect(contrast(mark, bg)).toBeGreaterThanOrEqual(GRAPHIC);
    expect(
      contrast(ruleColor(link, "color", scheme), bg),
    ).toBeGreaterThanOrEqual(AA);
  });
  it("keeps the shared Markdown link readable on plan and preview materials", () => {
    const link = ruleColor(":is(.msg-text, .md) a[href]", "color", scheme);
    const canvas = ruleColor("body", "background", scheme);
    const wing = over(color("--glass-surface", scheme), canvas);
    for (const surface of [wing, over(color("--card-bg", scheme), canvas)])
      expect(contrast(link, surface)).toBeGreaterThanOrEqual(AA);
  });
  it("reveals legible neutral trace and part-copy controls on hover or keyboard focus", () => {
    const mouse =
      "@media (hover: hover) and (pointer: fine) and (forced-colors: none) / ";
    for (const [row, button] of [
      [".chead", ".chead-copy"],
      [".msg-text", ".msg-text-copy"],
    ]) {
      expect(
        declaration(
          `${mouse}.chat-turn ${row}:not(:hover, :focus-within) ${button}:not(.copied)`,
          "opacity",
        ),
      ).toBe("0");
      const ink = ruleColor(`.chat-turn ${button}`, "color", scheme);
      const page = color("--bg", scheme);
      for (const surface of [page, over(color("--card-bg", scheme), page)])
        expect(contrast(ink, surface)).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });
  it("keeps the requested edit readable from the diff body through each tinted row and changed word", () => {
    for (const [ink, tint, mark] of [
      ["--green", "--green-soft", "--word-add-bg"],
      ["--red-text", "--red-soft", "--word-del-bg"],
    ]) {
      const row = over(color(tint, scheme), color("--bg", scheme));
      const word = over(color(mark, scheme), row);
      expect(word).not.toEqual(row);
      for (const surface of [row, word])
        expect(
          contrast(color(ink, scheme), surface),
          mark,
        ).toBeGreaterThanOrEqual(AA);
    }
  });
  it("keeps text readable on tinted rows, chips and bubbles", () => {
    const failures: string[] = [];
    // A tinted row, chip or bubble lies on the page or on a panel.
    for (const { tint, text } of Object.values(ON_TINTS))
      for (const surface of ["--bg", "--bg-elev"]) {
        const under = over(color(tint, scheme), color(surface, scheme));
        for (const token of text) {
          const ratio = contrast(color(token, scheme), under);
          if (ratio < AA)
            failures.push(
              `${token} on ${tint} over ${surface}: ${ratio.toFixed(2)}`,
            );
        }
      }
    expect(failures).toEqual([]);
  });
});

it.each(["dark", "light"] as const)(
  "%s: nested wing, card, menu, selected options, trace chips and focus",
  (scheme) => {
    const c = (key: string) => color(`--${key}`, scheme);
    const base = c("bg");
    const wing = over(c("glass-surface"), base);
    const card = over(c("glass-card-bg"), wing);
    const menu = over(c("menu-solid-bg"), card);
    for (const surface of [
      base,
      wing,
      card,
      menu,
      over(c("accent-soft"), menu),
    ]) {
      for (const name of [
        "text",
        "text-secondary",
        "link",
        "green",
        "red",
        "amber",
      ])
        expect(contrast(c(name), surface), name).toBeGreaterThanOrEqual(AA);
      expect(contrast(c("focus"), surface)).toBeGreaterThanOrEqual(GRAPHIC);
    }
    for (const [name] of TOKENS)
      if (name.startsWith("--tl-"))
        expect(
          contrast(color(name, scheme), c("bg-elev2")),
          name,
        ).toBeGreaterThanOrEqual(AA);
  },
);

const browserStylesheet = () =>
  readFileSync(
    new URL("../../web/dist/assets/cadence.css", import.meta.url),
    "utf8",
  );

it("ships the design input's resting border in the canonical browser stylesheet", () => {
  const selector = ".design-custom input:not(:focus)";
  const css = browserStylesheet();
  const borders: string[] = [];
  parse(css).walkRules((rule) => {
    if (rule.selectors.includes(selector))
      rule.walkDecls("border-color", (decl) => {
        borders.push(decl.value);
      });
  });
  expect(borders).toContain(declaration(selector, "border-color"));
  expect(css).not.toContain("--tw-");
  expect(css).toContain(".sr-only");
  expect(css).toContain("@layer base");
});

it.each([
  [
    "workspace sheets",
    () =>
      [
        ...SHEETS,
        ...[
          "trace-row",
          "trace-groups",
          "history-activity",
          "conversation-entry",
        ].map((name) => source(`components/workspace/${name}.css`)),
      ].join("\n"),
  ],
  ["canonical browser stylesheet", browserStylesheet],
] as const)(
  "%s: workspace reading sizes reach component, compact and inherited text",
  (_, css) => {
    const sheet = parse(css());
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
      ],
      meta: [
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
        ".conversation-feedback:not(:empty)",
        ".workbench-right-body .inspector-note",
        ".model-thinking button",
        ".model-trigger",
        ".model-trigger-level",
        ".model-popover-lead",
        ".model-group-label",
        ".model-option-note",
        ".model-empty",
        ".model-thinking-label",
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

    // Only the scoped banner must be 12px. The shell's ordinary 12.5px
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
    // must ship without changing the generic disabled button.
    const row = ".session-item";
    const disabled = `.lp-panel ${row}:disabled`;
    expect(declaration(disabled, "opacity", rules)).toBe("1");
    expect(declaration(disabled, "border-style", rules)).toBe("dashed");
    expect(declaration(disabled, "border-color", rules)).toBe(
      declaration(disabled, "border-color"),
    );
    const genericDisabled = ":where(button:disabled)";
    expect(Number(declaration(genericDisabled, "opacity", rules))).toBe(0.45);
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
            rules.get(`${specific} { color }`) ??
            rules.get(`${base} { color }`),
        )
        .find((value) => value && value !== "inherit");
      expect(foreground, leaf).toBe(ink);
    }

    // The scoped link override keeps the shared underline; the build must
    // include the same two ink colours measured against the canvas and bubble.
    expect(
      declaration(":is(.msg-text, .md) a[href]", "text-decoration", rules),
    ).toBe("underline");
    const pair = declaration(":root", "--workspace-link-fg").replaceAll(
      " ",
      "",
    );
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
  },
);

it("sizes the shared user and streaming reply Markdown root, plain sends and their bylines", () => {
  for (const selector of [
    ".chat-turn .msg-text-main > .md",
    ".chat-attempt-text",
  ])
    expect(ruleValue(selector, "font-size"), selector).toBe("16px");
  expect(ruleValue(".chat-turn", "max-width")).toBe("800px");
  for (const selector of [
    ".chat-turn .msg-time",
    ".chat-turn .msg-role",
    ".msg-model",
    ".msg-context",
    ".msg-working",
    ".msg-omitted",
    ".msg-versions",
    ".chat-turn .ep-state",
    ".chat-attempt .ep-state",
    ".chat-waiting-tag",
  ])
    expect(ruleValue(selector, "font-size"), selector).toBe("12px");
  expect(declaration(".msg-context code", "font-size")).toBe("inherit");
  expect(declaration(".msg-meta", "flex-wrap")).toBe("wrap");
  expect(declaration(".msg-model", "min-height")).toBe("22px");
  expect(declaration(".msg-model", "line-height")).toBe("1.5");
  for (const selector of [
    ".chat-turn",
    ".chat-turn.off-branch",
    ".chat-turn .msg-meta",
    ".msg-model",
  ]) {
    expect(declarations.get(`${selector} { opacity }`) ?? "1", selector).toBe(
      "1",
    );
  }
});

it("applies the reading budget to shared Markdown prose, not all controls", () => {
  expect(TOKENS.get("--reading-leading")).toBe("1.65");
  expect(declaration(".md :is(p, li, blockquote, td, th)", "line-height")).toBe(
    "var(--reading-leading)",
  );
});

it.each([".chat-attempt-text", ".thinking-body"])(
  "applies the same reading budget to plain %s text",
  (selector) => {
    expect(declaration(selector, "line-height")).toBe("var(--reading-leading)");
    expect(declaration(selector, "white-space")).toBe("pre-wrap");
  },
);

it("defines each scheme-dependent colour once, as a light-dark() pair", () => {
  // A parser that silently matched nothing would pass every check above.
  expect(TOKENS.size).toBeGreaterThan(100);
  expect(color("--bg", "light")).toEqual([247, 249, 252, 1]);
  expect(color("--bg", "dark")).toEqual([8, 10, 15, 1]);
  expect(color("--glass-surface", "light")).toEqual([255, 255, 255, 0.8]);
  expect(color("--glass-surface", "dark")).toEqual([16, 19, 26, 0.78]);
  const [tokens, ...rest] = SHEETS;
  expect(tokens).toContain("color-scheme: light dark;");
  expect(tokens).toMatch(
    /:root\[data-theme="light"\] \{\n {2}color-scheme: light;/,
  );
  expect(tokens).toMatch(
    /:root\[data-theme="dark"\] \{\n {2}color-scheme: dark;/,
  );
  for (const sheet of rest) expect(sheet).not.toContain("color-scheme");
});

it("writes rules against tokens, never a colour of one scheme", () => {
  for (const [index, css] of SHEETS.entries()) {
    const rules =
      index === 0
        ? withoutComments(css).replace(/^:root \{\n[\s\S]*?\n\}/gm, "")
        : withoutComments(css);
    expect(rules.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi) ?? []).toEqual([]);
  }
});

describe("theme choice", () => {
  afterEach(() => vi.unstubAllGlobals());
  const browser = (saved?: string) => {
    const storage = new Map(saved ? [[THEME_STORAGE_KEY, saved]] : []);
    const dataset: Record<string, string> = {};
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("document", { documentElement: { dataset } });
    return { storage, dataset };
  };
  it("follows the system until a scheme is explicitly chosen", () => {
    const { storage, dataset } = browser();
    expect(preferredTheme()).toBe("system");
    applyTheme(preferredTheme());
    // No attribute: the stylesheet's own light-dark() follows the system.
    expect(dataset).toEqual({});
    expect(currentTheme()).toBe("system");
    expect(storage.size).toBe(0);
    chooseTheme("light");
    expect(dataset.theme).toBe("light");
    expect(storage.get(THEME_STORAGE_KEY)).toBe("light");
    expect(preferredTheme()).toBe("light");
    expect(currentTheme()).toBe("light");
    chooseTheme("system");
    expect(dataset).toEqual({});
    expect(storage.size).toBe(0);
  });
  it("ignores an unknown saved value and steps system, light, dark", () => {
    browser("sepia");
    expect(preferredTheme()).toBe("system");
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
  });
  it("keeps an applied choice when storage is blocked or absent", () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    vi.stubGlobal("document", { documentElement: { dataset } });
    expect(preferredTheme()).toBe("system");
    chooseTheme("dark");
    expect(currentTheme()).toBe("dark");
    vi.unstubAllGlobals();
    // Server rendering has no document: nothing to apply, nothing thrown.
    expect(currentTheme()).toBe("system");
    expect(() => applyTheme("light")).not.toThrow();
  });
  it("syncs theme-color meta tags when switching between system, light and dark", () => {
    const lightMeta = {
      media: "(prefers-color-scheme: light)",
      content: "#f7f9fc",
      dataset: {} as Record<string, string>,
      removeAttribute(name: string) {
        if (name === "media") this.media = "";
      },
    };
    const darkMeta = {
      media: "(prefers-color-scheme: dark)",
      content: "#080a0f",
      dataset: {} as Record<string, string>,
      removeAttribute(name: string) {
        if (name === "media") this.media = "";
      },
    };
    const dataset: Record<string, string> = {};
    vi.stubGlobal("document", {
      documentElement: { dataset },
      querySelectorAll: () => [lightMeta, darkMeta],
    });
    applyTheme("dark");
    expect(lightMeta.media).toBe("");
    expect(lightMeta.content).toBe("#080a0f");
    expect(darkMeta.content).toBe("#080a0f");
    applyTheme("light");
    expect(lightMeta.content).toBe("#f7f9fc");
    expect(darkMeta.content).toBe("#f7f9fc");
    applyTheme("system");
    expect(lightMeta.media).toBe("(prefers-color-scheme: light)");
    expect(darkMeta.media).toBe("(prefers-color-scheme: dark)");
    expect(lightMeta.content).toBe("#f7f9fc");
    expect(darkMeta.content).toBe("#080a0f");
  });
});
