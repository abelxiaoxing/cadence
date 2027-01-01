// The glass colour tokens of both schemes and the theme choice. Contrast is
// computed from the stylesheet sources; no browser renders them here.
// Adapted from pi-web-ui tests/unit/theme-text-contrast.test.ts and
// tests/helpers/theme-contrast.ts @ b627452c; MIT (c) 2026 xing-shuyin.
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
  expectWorkspaceReadingSizes,
  GRAPHIC,
  over,
  type Rgba,
  ruleColor,
  ruleValue,
  SHEETS,
  selectorKey,
  source,
  TOKENS,
  withoutComments,
} from "./workspace-style-checks";

// StepText's notices sit beside (not inside) its Markdown. ChatTranscript's
// notices share this boundary in the message list.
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

it("keeps design choices on their own row above the capsule, wrapped and scrollable within the visual viewport", () => {
  const dock = ".composer-dock:has(> .design-card[data-choices])";
  expect(declaration(dock, "display")).toBe("grid");
  expect(declaration(dock, "grid-template-columns")).toBe("minmax(0, 1fr)");
  expect(declaration(dock, "box-shadow")).toBe("none");
  expect(declarations.has(`${selectorKey(dock)} { max-height }`)).toBe(false);
  expect(declaration(`${dock}::before`, "grid-row")).toBe("2");
  const card = ".design-card[data-choices]";
  expect(declaration(card, "border")).toMatch(/^1px solid var\(--border/);
  expect(declaration(card, "border-radius")).toMatch(/^1[234]px$/);
  expect(declaration(card, "max-height")).toContain("--app-height");
  expect(declaration(card, "overflow-y")).toBe("auto");
  expect(declaration(".design-title", "font-size")).toBe(
    "var(--workspace-prose-size)",
  );
  expect(declaration(".design-title", "white-space")).toBe("pre-wrap");
  expect(declaration(".design-summary", "white-space")).toBe("nowrap");
  expect(declaration(".design-summary", "text-overflow")).toBe("ellipsis");
  const progress = ".design-progress button[aria-expanded]";
  expect(declaration(progress, "font-size")).toBe("var(--workspace-item-size)");
  expect(declaration(progress, "white-space")).toBe("nowrap");
  const number = ".design-jump button > span:first-child";
  expect(declaration(number, "flex")).toBe("none");
  expect(declaration(number, "white-space")).toBe("nowrap");
  expect(declaration(".design-card button", "overflow-wrap")).toBe("anywhere");
  expect(declaration(".design-options button", "font-size")).toBe(
    "var(--workspace-item-size)",
  );
  expect(declaration(".design-options button", "width")).toBe("100%");
  expect(declaration(".design-options button", "background")).toBe(
    "transparent",
  );
  expect(declaration(".design-options button", "border-color")).toBe(
    "transparent",
  );
  expect(declaration(".design-card :focus-visible", "outline")).toBe(
    "2px solid var(--focus)",
  );
  for (const selector of [
    ".design-custom textarea",
    ".design-card button",
    ".design-card summary",
  ])
    expect(declaration(selector, "min-height")).toBe("44px");
  expect(declaration(".design-toggle", "min-width")).toBe("44px");
  expect(
    declaration(
      "@media (max-width: 640px) / .design-custom textarea",
      "font-size",
    ),
  ).toBe("16px");
});

describe.each(["light", "dark"] as const)("%s scheme", (scheme) => {
  it("distinguishes saved design options from recommendations, including their labels on the selected tint", () => {
    const surface = ruleColor(
      ".design-card[data-choices]",
      "background",
      scheme,
    );
    expect(surface[3]).toBe(1);
    const selected = ruleColor(
      '.design-options button[aria-pressed="true"]',
      "background",
      scheme,
    );
    expect(selected).toEqual(color("--accent-soft", scheme));
    for (const face of [surface, over(selected, surface)]) {
      for (const selector of [
        ".design-options button",
        ".design-options small",
        ".design-options button[aria-keyshortcuts]::before",
      ]) {
        const ink = ruleColor(selector, "color", scheme);
        expect(
          contrast(over(ink, face), face),
          selector,
        ).toBeGreaterThanOrEqual(AA);
      }
      expect(contrast(color("--focus", scheme), face)).toBeGreaterThanOrEqual(
        GRAPHIC,
      );
    }
  });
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
  it.each(['.cwd-footer > button:disabled[aria-busy="true"]'])(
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
  it("keeps New conversation readable on subtle sidebar glass at rest and on hover", () => {
    const panel = over(color("--glass-surface", scheme), color("--bg", scheme));
    for (const [selector, property] of [
      [".new-conversation", "background"],
      [".new-conversation:hover:not(:disabled)", "background-color"],
    ]) {
      const face = over(ruleColor(selector, property, scheme), panel);
      expect(
        contrast(ruleColor(selector, "color", scheme), face),
      ).toBeGreaterThanOrEqual(AA);
      expect(contrast(face, panel)).toBeLessThan(1.5);
    }
  });

  it("keeps agent labels, models and high usage readable across the context fill and hover", () => {
    const base = ".workflow-line [data-tone]";
    const hover = `${base}:is(:hover, :focus-within, [aria-current])`;
    const canvas = color("--bg", scheme);
    const card = over(
      ruleColor(".workflow-line:not(.design-line)", "background", scheme),
      canvas,
    );
    const standalone = ruleColor(".workflow-card", "background", scheme);
    // Context usage is shown via the circular ContextRing gauge, never a
    // full-row background-image fill cutting across text.
    expect(
      declarations.has(
        `${selectorKey(`${base}::before`)} { background-image }`,
      ),
    ).toBe(false);
    expect(declaration(base, "background-color")).toBe(
      "color-mix(in srgb, var(--tone) var(--wash), transparent)",
    );
    expect(declaration(".deck-row-open:hover", "background")).toBe(
      "transparent",
    );
    expect(declaration(hover, "border-color")).toBe("var(--tone)");
    for (const prop of ["background", "background-color", "color"])
      expect(declarations.has(`${selectorKey(hover)} { ${prop} }`)).toBe(false);
    for (const label of [
      ".deck-shortcut[data-tone]",
      ".deck-row-open > svg",
      ".deck-row-info > :first-child",
      ".deck-usage",
      ".deck-reason",
    ])
      expect(declaration(label, "color")).toBe("var(--tone)");
    expect(declaration(`${base} .agent-dot`, "background")).toBe("var(--tone)");
    const high = ruleColor(
      "[data-high-usage] :is(.deck-percent, .deck-usage)",
      "color",
      scheme,
    );
    const name = ruleColor(".deck-row-name strong", "color", scheme);
    for (const state of ["idle", "active", "success", "error", "warning"]) {
      const selector =
        state === "idle" ? base : `.workflow-line [data-tone=${state}]`;
      const tone = ruleColor(selector, "--tone", scheme);
      const [r, g, b] = tone;
      const wash =
        declarations.get(`${selector} { --wash }`) ??
        declaration(base, "--wash");
      for (const [surface, label] of [
        [card, ".deck-percent"],
        [card, ".deck-row-open"],
        [standalone, ".deck-row-open"],
      ] as const) {
        const backing = over([r, g, b, Number.parseFloat(wash) / 100], surface);
        const meta = ruleColor(label, "color", scheme);
        for (const ink of [tone, high, meta, name])
          expect(
            contrast(ink, backing),
            `${state} ${label}`,
          ).toBeGreaterThanOrEqual(AA);
      }
    }
    const liveRow = ruleColor(
      ".workflow-line .wf-agent-row.live",
      "background",
      scheme,
    );
    const liveStrip = ruleColor(".wf-live-strip", "background", scheme);
    expect(
      contrast(ruleColor(".wf-live-target", "color", scheme), liveStrip),
    ).toBeGreaterThanOrEqual(AA);
    expect(
      contrast(ruleColor(".wf-live-tool", "color", scheme), liveStrip),
    ).toBeGreaterThanOrEqual(AA);
    expect(
      contrast(
        ruleColor(".wf-agent-row.live .wf-agent-slug", "color", scheme),
        liveRow,
      ),
    ).toBeGreaterThanOrEqual(AA);
    expect(
      contrast(ruleColor(".wf-ctx-ring .deck-usage", "color", scheme), liveRow),
    ).toBeGreaterThanOrEqual(AA);
  });
  it("keeps sidebar agent states distinct and names stronger than metadata on selected rows", () => {
    const dock = ruleColor(".agent-dock", "background", scheme);
    const selected = ruleColor(".agent-dock-row.active", "background", scheme);
    const name = ruleColor(".agent-dock-label strong", "color", scheme);
    const meta = ruleColor(".agent-dock-label small", "color", scheme);
    for (const face of [dock, over(selected, dock)]) {
      expect(contrast(meta, face)).toBeGreaterThanOrEqual(AA);
      expect(contrast(name, face)).toBeGreaterThan(contrast(meta, face));
      for (const state of [
        "",
        ".running",
        ".completed",
        ".blocked",
        ".failed",
      ]) {
        const dot = ruleColor(`.agent-dot${state}`, "background", scheme);
        expect(contrast(dot, face), state).toBeGreaterThanOrEqual(GRAPHIC);
      }
    }
  });
  it("keeps both Stop glyphs distinct on tinted glass at rest and on hover", () => {
    const canvas = color("--bg", scheme);
    const capsule = over(
      ruleColor(".composer-dock::before", "background", scheme),
      canvas,
    );
    const shell = over(
      ruleColor(".readonly-composer-shell", "background", scheme),
      canvas,
    );
    const agent = over(
      ruleColor(".readonly-composer-box", "background", scheme),
      shell,
    );
    const fallback = ruleColor(
      "@supports not (backdrop-filter: blur(1px)) / .composer-dock::before",
      "background-color",
      scheme,
    );
    for (const [button, surfaces] of [
      [
        ".composer-toolbar > .danger",
        [
          capsule,
          over(color("--grain", scheme), capsule),
          over(
            ruleColor(".composer-dock::before", "background", scheme),
            color("--text", scheme),
          ),
          fallback,
        ],
      ],
      [".readonly-composer-stop", [agent]],
    ] as const) {
      expect(declaration(`${button} > svg`, "fill")).toBe("currentColor");
      const ink = ruleColor(button, "color", scheme);
      const [r, g, b] = color("--stop-glass-tint", scheme);
      const [rest, hover] = [button, `${button}:hover:not(:disabled)`].map(
        (s) => {
          const mix =
            /^color-mix\(in srgb, var\(--stop-glass-tint\) ([\d.]+)%, transparent\)$/.exec(
              declaration(s, "background"),
            );
          return Number(mix?.[1]) / 100;
        },
      );
      expect(hover).toBeGreaterThan(rest);
      for (const surface of surfaces)
        for (const alpha of [rest, hover])
          expect(
            contrast(ink, over([r, g, b, alpha], surface)),
          ).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });
  it("keeps inactive Send and Stop recognizable without an active fill", () => {
    const fill = ruleColor(
      ".composer-toolbar > .primary:enabled",
      "background",
      scheme,
    );
    for (const button of [
      ".composer-toolbar > .primary:disabled",
      ".composer-toolbar > .danger:disabled",
      ".readonly-composer-stop:disabled",
    ]) {
      const face = ruleColor(button, "background", scheme);
      expect(face).not.toEqual(fill);
      expect(declaration(button, "opacity")).toBe("1");
      expect(
        contrast(ruleColor(button, "color", scheme), face),
      ).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });
  it("keeps the enabled Send arrow and its filled target distinct at rest and on hover", () => {
    const idle = ".composer-toolbar > .primary:disabled";
    const send = ".composer-toolbar > .primary:enabled";
    const fill = ruleColor(send, "background", scheme);
    expect(declaration(idle, "box-shadow")).toBe("none");
    const mix =
      /^color-mix\(in srgb, var\(--action-fill\) ([\d.]+)%, black\)$/.exec(
        declaration(`${send}:hover`, "background"),
      );
    const amount = Number(mix?.[1]) / 100;
    expect(amount).toBeLessThan(1);
    const hover = over([fill[0], fill[1], fill[2], amount], [0, 0, 0, 1]);
    // Send is an arrow, not a text label. Measure its glyph on both faces.
    const capsule = over(
      ruleColor(".composer-dock::before", "background", scheme),
      color("--bg", scheme),
    );
    for (const face of [fill, hover]) {
      expect(contrast(face, capsule)).toBeGreaterThanOrEqual(GRAPHIC);
      expect(
        contrast(ruleColor(send, "color", scheme), face),
      ).toBeGreaterThanOrEqual(GRAPHIC);
    }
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
    expect(declaration(".mode-toggle", "border")).toBe("1px solid transparent");
    expect(declaration(".mode-toggle", "border-radius")).toBe("999px");
    for (const surface of [capsule, fallback]) {
      const face = over(
        ruleColor(".mode-toggle.on", "background", scheme),
        surface,
      );
      expect(
        contrast(ruleColor(".mode-toggle.on", "color", scheme), face),
      ).toBeGreaterThanOrEqual(AA);
      expect(
        contrast(ruleColor(".mode-toggle.on:disabled", "color", scheme), face),
      ).toBeGreaterThanOrEqual(AA);
      expect(contrast(color("--focus", scheme), face)).toBeGreaterThanOrEqual(
        GRAPHIC,
      );
    }
    expect(declaration(".mode-toggle.on .mode-toggle-icon", "fill")).toBe(
      "currentColor",
    );
    expect(declaration(".mode-toggle:focus-visible", "outline")).toContain(
      "var(--focus)",
    );
    // Pending states use the same selection as their committed counterparts.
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
      ".design-custom textarea:not(:focus)",
      "border-color",
      scheme,
    );
    const controls = ":where(input, select, textarea)";
    expect(declaration(controls, "border")).toMatch(/^1px solid /);
    const card = over(
      ruleColor(".design-card[data-choices]", "background", scheme),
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
    const unscopedWingOverride =
      /^\.(?:panel-drawer\.drawer-(?:left|right)|drawer-(?:left|right)) \{/;
    for (const key of declarations.keys())
      if (compactWing.test(key) || unscopedWingOverride.test(key))
        expect(key).not.toMatch(
          /\{ (background[^ ]*|backdrop-filter|border[^ ]*|box-shadow) \}$/,
        );
    const desktopLeft = "@media (min-width: 901px) / .panel-drawer.drawer-left";
    expect(declaration(desktopLeft, "border")).toBe("0");
    expect(declaration(desktopLeft, "border-radius")).toBe("10px");
    expect(declaration(desktopLeft, "background-image")).toBe("none");
    expect(declaration(desktopLeft, "box-shadow")).toBe("none");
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
    // Docked labels retain the faint root ink; compact drawers remap it below.
    for (const surface of [over(fill, color("--bg", scheme)), solid]) {
      const grain = over(color("--grain", scheme), surface);
      for (const label of [".lp-section-title", ".panel-empty"])
        expect(
          contrast(ruleColor(label, "color", scheme), grain),
          label,
        ).toBeGreaterThanOrEqual(AA);
    }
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
  it.each([".receipt", ".run-summary", ".scm-file", ".card", ".rtr"])(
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
    for (const card of [
      trace,
      `${trace}.open::before`,
      ".workflow-card",
      ".tools-body .toolcall",
    ]) {
      for (const property of [
        "backdrop-filter",
        "box-shadow",
        "background-image",
      ])
        expect(declarations.has(`${selectorKey(card)} { ${property} }`)).toBe(
          false,
        );
    }
    expect(declaration(".workflow-card", "background")).toBe("var(--bg)");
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
    const rail = ".chat-messages-wrap > nav.qn-rail";
    const mix =
      /^color-mix\(in srgb, var\((--[\w-]+)\) ([\d.]+)%, transparent\)$/.exec(
        declaration(`${rail} / &::before`, "background"),
      );
    if (!mix) throw new Error("Unknown question track tint");
    const [r, g, b] = color(mix[1], scheme);
    const track = over([r, g, b, Number(mix[2]) / 100], bg);
    const opacity = Number(declaration(`${rail} / .qn-bar`, "opacity"));
    for (const selector of [
      ".qn-bar",
      ".qn-bar.active",
      '.qn-bar[aria-busy="true"]',
    ]) {
      const [r, g, b] = ruleColor(selector, "background", scheme);
      const mark = over([r, g, b, opacity], track);
      expect(contrast(mark, track), selector).toBeGreaterThanOrEqual(GRAPHIC);
    }
    expect(
      contrast(ruleColor(link, "color", scheme), bg),
    ).toBeGreaterThanOrEqual(AA);
  });
  it("keeps timeline lanes visible through the pulse and chip text readable", () => {
    const ruler = ruleColor(".rtr-ruler", "background", scheme);
    const track = ruleColor(".rtr-track", "background", scheme);
    const chip = ruleColor(".rtr-chip", "background", scheme);
    const pulse = Number(declaration("@keyframes rtr-blink / 50%", "opacity"));
    const bars = [".rtr-tlbody .vis-item", ".rtr-blk"];
    // vis-timeline and the fallback ruler paint on different tracks. Even
    // running spans must stay visible at the dimmest frame of the pulse.
    const checkBar = (name: string, [r, g, b]: Rgba) => {
      for (const face of [ruler, track])
        expect(
          contrast(over([r, g, b, pulse], face), face),
          name,
        ).toBeGreaterThanOrEqual(GRAPHIC);
    };
    for (const bar of bars) {
      for (const lane of [
        "lane-input",
        "lane-model",
        "lane-tools",
        "st-error",
      ]) {
        const selector = `${bar}.${lane}`;
        checkBar(selector, ruleColor(selector, "background", scheme));
      }
      expect(declaration(`${bar}.rtr-tc`, "background")).toBe("var(--tl-tool)");
    }
    expect(declaration(".rtr-chip.rtr-tc", "color")).toBe("var(--tl-tool)");
    for (const name of TOKENS.keys()) {
      if (!name.startsWith("--tl-")) continue;
      const ink = color(name, scheme);
      checkBar(name, ink);
      expect(contrast(ink, chip), name).toBeGreaterThanOrEqual(AA);
    }
    expect(
      contrast(ruleColor(".rtr-row.err .rtr-chip", "color", scheme), chip),
    ).toBeGreaterThanOrEqual(AA);
    for (const label of [
      ".rtr-tlbody .vis-labelset .vis-label",
      ".rtr-tlbody .vis-time-axis .vis-text",
      ".rtr-lane .ln",
    ])
      expect(
        contrast(ruleColor(label, "color", scheme), ruler),
        label,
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
        "text-faint",
        "link",
        "green",
        "red",
        "amber",
      ])
        expect(contrast(c(name), surface), name).toBeGreaterThanOrEqual(AA);
      expect(contrast(c("focus"), surface)).toBeGreaterThanOrEqual(GRAPHIC);
    }
  },
);

// The same contract over the built bundle's cadence.css lives in
// theme-shipped.test.tsx, which needs web/dist and runs after "web build".
it("workspace sheets: workspace reading sizes reach component, compact and inherited text", () =>
  expectWorkspaceReadingSizes(SHEETS.join("\n")));

it("sizes the shared user and streaming reply Markdown root, plain sends and their bylines", () => {
  for (const selector of [
    ".chat-turn .msg-text-main > .md",
    ".chat-attempt-text",
  ])
    expect(ruleValue(selector, "font-size"), selector).toBe("16px");
  expect(ruleValue(".chat-turn", "max-width")).toBe("1100px");
  expect(ruleValue(".chat-turn > .msg", "max-width")).toBe("840px");
  expect(declaration(".chat-turn > .msg", "margin-inline")).toBe("auto");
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
  expect(TOKENS.get("--reading-leading")).toBe("1.7");
  expect(declaration(".chat-turn:lang(zh)", "--reading-leading")).toBe("1.8");
  expect(declaration(".md :is(p, li, blockquote, td, th)", "line-height")).toBe(
    "var(--reading-leading)",
  );
});

it("sets the rings that stand in for a status word as inline boxes", () => {
  // An inline empty span has no box, so the ring would not be drawn.
  for (const selector of [
    ".chat-workspace > .conversation-header .ep-state > .working-spin",
    ".topbar-title > .conversation-header .ep-state > .working-spin",
    ".model-trigger-text > .working-spin",
  ])
    expect(declaration(selector, "display"), selector).toBe("inline-block");
  for (const selector of [
    ".chat-workspace > .conversation-header .ep-state",
    ".topbar-title > .conversation-header .ep-state",
  ]) {
    expect(declaration(selector, "max-width"), selector).toBe("none");
    expect(declaration(selector, "font-size"), selector).toBe(
      "var(--workspace-meta-size)",
    );
  }
  // The ring itself is the shell's, shared with the reply's placeholder.
  for (const [property, value] of [
    ["width", "8px"],
    ["height", "8px"],
    ["border-radius", "50%"],
  ] as const)
    expect(declaration(".working-spin", property)).toBe(value);
  // The transcript's read states set their ring in a centred flex row instead.
  for (const selector of [".chat-earlier", ".chat-jump-status"])
    expect(declaration(selector, "display"), selector).toBe("flex");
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
  expect(color("--bg", "light")).toEqual([229, 240, 231, 1]);
  expect(color("--bg", "dark")).toEqual([16, 17, 20, 1]);
  expect(color("--glass-surface", "light")).toEqual([235, 245, 237, 0.88]);
  expect(color("--glass-surface", "dark")).toEqual([19, 20, 24, 0.92]);
  const [tokens, ...rest] = SHEETS;
  expect(tokens).toMatch(/:root \{\n {2}color-scheme: dark;/);
  expect(tokens).toMatch(
    /:root\[data-theme="light"\] \{\n {2}color-scheme: light;/,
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
    });
    vi.stubGlobal("document", { documentElement: { dataset } });
    return { storage, dataset };
  };
  it.each([undefined, "system", "midnight", "graphite", "sepia"])(
    "uses Obsidian without rewriting stored preference %s",
    (saved) => {
      const { storage, dataset } = browser(saved);
      applyTheme(preferredTheme());
      expect(dataset.theme).toBe("dark");
      expect(currentTheme()).toBe("dark");
      expect(storage.get(THEME_STORAGE_KEY)).toBe(saved);
    },
  );
  it("toggles and remembers Soft Mint and Obsidian", () => {
    browser();
    for (const expected of ["light", "dark"]) {
      chooseTheme(nextTheme(currentTheme()));
      expect(currentTheme()).toBe(expected);
      expect(preferredTheme()).toBe(expected);
    }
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
    });
    vi.stubGlobal("document", { documentElement: { dataset } });
    expect(preferredTheme()).toBe("dark");
    chooseTheme("light");
    expect(currentTheme()).toBe("light");
    vi.unstubAllGlobals();
    // Server rendering has no document: nothing to apply, nothing thrown.
    expect(currentTheme()).toBe("dark");
    expect(() => applyTheme("light")).not.toThrow();
  });
  it("matches the CSS canvas at launch and when switching themes", () => {
    const html = source("../index.html");
    const canvas = (scheme: "light" | "dark") =>
      `#${color("--bg-canvas", scheme)
        .slice(0, 3)
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("")}`;
    const light = canvas("light");
    const dark = canvas("dark");
    const manifest = JSON.parse(source("pwa/app.webmanifest"));
    expect(manifest.background_color).toBe(dark);
    expect(manifest.theme_color).toBe(dark);
    expect(html).toContain(`name="theme-color" content="${dark}"`);
    const icon = source("pwa/icon.svg");
    expect(icon).toContain(`stop-color="${dark}"`);
    expect(icon).not.toContain("#0b0c0e");
    const authPage = source("../../src/service/auth-page.ts");
    expect(authPage).toContain(`--page: light-dark(${light}, ${dark});`);
    expect(authPage).toContain(
      `media="(prefers-color-scheme: light)" content="${light}"`,
    );
    expect(authPage).toContain(
      `media="(prefers-color-scheme: dark)" content="${dark}"`,
    );
    const meta = { content: dark };
    vi.stubGlobal("document", {
      documentElement: { dataset: {} },
      querySelector: () => meta,
    });
    applyTheme("light");
    expect(meta.content).toBe(light);
    applyTheme("dark");
    expect(meta.content).toBe(dark);
  });
});

it("keeps decision cards scrollable and sizes workflow controls for touch", () => {
  const css = SHEETS.join("");
  expect(css).not.toMatch(
    /current-plan-panel|data-reviewing|\.plan-body|\.workflow-plan/,
  );
  expect(declaration(".design-card[data-choices]", "overflow-y")).toBe("auto");
  expect(declaration(".design-card[data-choices]", "max-height")).toContain(
    "420px",
  );
  for (const key of [
    ".design-card button",
    ".workflow-step-toggle",
    "@media (pointer: coarse) / .workflow-line-pause",
    "@media (pointer: coarse) / .workflow-line-resume",
  ])
    expect(declaration(key, "min-height")).toBe("44px");
});

it("uses distinct settle keyframes when toggling the compact composer island", () => {
  const motion = "@media (prefers-reduced-motion: no-preference) / ";
  const compactAnim = declaration(
    `${motion}.composer-dock:has(.chat-composer[data-compact])`,
    "animation",
  );
  const openAnim = declaration(
    `${motion}.composer-dock:has(.chat-composer:not([data-compact]))`,
    "animation",
  );
  const compactName = compactAnim.split(" ")[0];
  const openName = openAnim.split(" ")[0];
  expect(compactName).toBe("island-settle-compact");
  expect(openName).toBe("island-settle-open");
  expect(compactName).not.toBe(openName);
  expect(declaration(`@keyframes ${compactName} / from`, "opacity")).toBe(
    "0.75",
  );
  expect(declaration(`@keyframes ${openName} / from`, "opacity")).toBe("0.75");
});

it("scopes mobile keyboard-open composer margin to folder setup so the floating island never stacks margins", () => {
  const compact = "@media (max-width: 900px) / ";
  expect(declaration(".composer-island > .composer-dock", "margin")).toBe("0");
  expect(
    declarations.has(`${selectorKey(`${compact}.composer-dock`)} { margin }`),
  ).toBe(false);
  expect(
    declarations.has(
      `${selectorKey(`${compact}.composer-dock`)} { margin-bottom }`,
    ),
  ).toBe(false);
  expect(
    declarations.has(
      `${selectorKey(`${compact}:root[data-keyboard-open="true"] .composer-dock`)} { margin-bottom }`,
    ),
  ).toBe(false);
  expect(
    declaration(`${compact}.folder-setup > .composer-dock`, "margin"),
  ).toBe("0 8px max(6px, env(safe-area-inset-bottom))");
  expect(
    declaration(
      `${compact}:root[data-keyboard-open="true"] .folder-setup > .composer-dock`,
      "margin-bottom",
    ),
  ).toBe("4px");
  expect(
    declaration(
      `${compact}:root[data-keyboard-open="true"] .chat-workspace`,
      "--island-bottom",
    ),
  ).toBe("4px");
});
