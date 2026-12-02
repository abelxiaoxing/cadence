import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  followLatest,
  followsLatest,
} from "../../web/src/components/workspace/ChatWorkspace";
import { FolderSetup } from "../../web/src/components/workspace/FolderSetup";
import { ResizeHandle } from "../../web/src/layout/ResizeHandle";
import { swipeShouldOpen } from "../../web/src/layout/swipe-drawer";
import { mobileViewportMetrics } from "../../web/src/layout/use-mobile-viewport";
import {
  CHAT_MIN,
  DEFAULT_LAYOUT,
  LAYOUT_STORAGE_KEY,
  panelWidth,
  readPanelPreferences,
  workspaceLayout,
} from "../../web/src/layout/workspace-layout";

import {
  AA,
  color,
  contrast,
  declaration,
  declarations,
  declarationsFor,
  GRAPHIC,
  over,
  type Rgba,
  ruleColor,
  ruleValue,
  type Scheme,
  source,
} from "./workspace-style-checks";

const sidebarRules = new Map([
  ...declarations,
  ...declarationsFor([source("components/workspace/history-activity.css")]),
]);

afterEach(() => vi.unstubAllGlobals());

it("defaults to conversation navigation without a permanent empty inspector", () => {
  expect(readPanelPreferences(null)).toEqual(DEFAULT_LAYOUT);
  expect(DEFAULT_LAYOUT.inspector).toBe(false);
  const write = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: write });
  const html = renderToStaticMarkup(
    <FolderSetup ready onChooseFolder={() => {}} onRefresh={() => {}} />,
  );
  expect(html).toContain("app inspector-hidden");
  expect(html).toContain(
    'aria-label="Toggle conversation navigation" aria-expanded="true"',
  );
  expect(html).toContain(
    'aria-label="Toggle workspace panels" aria-expanded="false"',
  );
  expect(write).not.toHaveBeenCalled();
});

it("validates display-only preferences, without repairing malformed storage", () => {
  for (const value of [null, "{", "null", "[]", "false"])
    expect(readPanelPreferences(value)).toEqual(DEFAULT_LAYOUT);
  expect(
    readPanelPreferences(
      '{"left":9999,"right":1,"inspector":true,"navigation":"false"}',
    ),
  ).toEqual({
    left: 600,
    right: 220,
    inspector: true,
    navigation: true,
  });
  expect(readPanelPreferences('{"left":"300","right":null}')).toEqual(
    DEFAULT_LAYOUT,
  );
  const read = vi.fn(() => '{"navigation":false,"inspector":true}');
  vi.stubGlobal("localStorage", { getItem: read });
  const html = renderToStaticMarkup(
    <FolderSetup ready onChooseFolder={() => {}} onRefresh={() => {}} />,
  );
  expect(read).toHaveBeenCalledWith(LAYOUT_STORAGE_KEY);
  expect(html).toContain("navigation-hidden");
});

it.each([901, 1000, 1050, 1180, 1280, 1440])(
  "%ipx keeps a readable center and overlays an inspector that cannot fit",
  (width) => {
    const preference = { ...DEFAULT_LAYOUT, inspector: true };
    const layout = workspaceLayout(width, preference);
    const center =
      width - layout.left - (layout.rightOverlay ? 0 : layout.right);
    expect(center).toBeGreaterThanOrEqual(CHAT_MIN);
    expect(layout.rightOverlay).toBe(width < 1180);
    expect(preference).toEqual({ ...DEFAULT_LAYOUT, inspector: true });
  },
);

it.each([
  [320, 275.2, 294.4],
  [390, 300, 358.8],
  [900, 300, 380],
])(
  "%ipx gives each compact drawer its own width regardless of docked preferences",
  (width, left, right) => {
    const layout = workspaceLayout(width, {
      ...DEFAULT_LAYOUT,
      left: 560,
      right: 220,
    });
    expect(layout.mobile).toBe(true);
    expect(layout.left).toBeCloseTo(left);
    expect(layout.right).toBeCloseTo(right);
  },
);

it("a 138px slow pull at 390px opens navigation but not the wider inspector", () => {
  const layout = workspaceLayout(390, DEFAULT_LAYOUT);
  const slow = { wasOpen: false, pull: 138, durationMs: 500 };
  expect(swipeShouldOpen({ ...slow, width: layout.left })).toBe(true);
  expect(swipeShouldOpen({ ...slow, width: layout.right })).toBe(false);
});

it("resize constraints include the other docked pane for pointer and keyboard changes", () => {
  const layout = workspaceLayout(1280, { ...DEFAULT_LAYOUT, inspector: true });
  expect(layout.rightOverlay).toBe(false);
  expect(panelWidth(9999, layout.leftMaximum)).toBe(
    1280 - CHAT_MIN - layout.right,
  );
  expect(panelWidth(9999, layout.rightMaximum)).toBe(
    1280 - CHAT_MIN - layout.left,
  );
  const html = renderToStaticMarkup(
    <ResizeHandle
      side="left"
      width={layout.left}
      maximum={layout.leftMaximum}
      onResize={() => {}}
    />,
  );
  expect(html).toContain(`max="${layout.leftMaximum}"`);
  expect(html).toContain(`aria-valuemax="${layout.leftMaximum}"`);
  expect(html).toContain('aria-orientation="horizontal"');
});

it("narrow windows clamp effective navigation without overwriting wide-window preferences", () => {
  const preference = {
    ...DEFAULT_LAYOUT,
    left: 600,
    right: 600,
    inspector: true,
  };
  const narrow = workspaceLayout(901, preference);
  expect(narrow.left).toBe(901 - CHAT_MIN);
  expect(narrow.rightOverlay).toBe(true);
  expect(workspaceLayout(1920, preference).left).toBe(600);
  expect(workspaceLayout(1920, preference).rightOverlay).toBe(false);
  expect(preference.left).toBe(600);
  expect(workspaceLayout(390, preference).mobile).toBe(true);
  expect(workspaceLayout(900, preference).mobile).toBe(true);
  expect(workspaceLayout(901, preference).mobile).toBe(false);
  expect(
    workspaceLayout(1050, {
      ...DEFAULT_LAYOUT,
      navigation: false,
      inspector: true,
    }).rightOverlay,
  ).toBe(false);
});

it("fits 14px names and 12px metadata inside the existing sidebar budget", () => {
  for (const row of [".session-item", ".file-item", ".branch-row"]) {
    expect(ruleValue(row, "font-size")).toBe("14px");
    expect(Number(declaration(row, "line-height"))).toBeGreaterThanOrEqual(
      1.45,
    );
    expect(
      Number.parseFloat(declaration(row, "min-height")),
    ).toBeGreaterThanOrEqual(32);
  }
  // Directory-up is itself a .file-item button; ordinary files have a
  // .file-main button between the row and the name. Generic buttons are smaller.
  expect(declaration(".file-main", "font")).toBe("inherit");
  expect(declaration(".file-main", "color")).toBe("inherit");
  expect(declaration(".file-main", "min-height")).toBe("inherit");
  for (const label of [".session-title", ".file-name", ".branch-text"]) {
    expect(sidebarRules.get(`${label} { font-size }`) ?? "inherit").toBe(
      "inherit",
    );
  }
  expect(declaration(".file-upload-name", "flex")).toBe("1");
  expect(declaration(".file-upload-name", "min-width")).toBe("0");
  for (const label of [".session-title", ".file-name", ".file-upload-name"]) {
    expect(declaration(label, "white-space")).toBe("nowrap");
    expect(declaration(label, "text-overflow")).toBe("ellipsis");
    expect(declaration(label, "overflow")).toBe("hidden");
  }
  expect(declaration(".branch-text", "-webkit-line-clamp")).toBe("2");
  expect(declaration(".branch-text", "overflow")).toBe("hidden");
  for (const small of [
    ".session-time",
    ".session-sub",
    ".lp-time-label",
    ".lp-count",
    ".lp-live-pill",
    ".file-symlink-tag",
    ".branch-meta time",
    ".branch-here",
    ".branch-fold",
    ":where(.session-item) > .ep-state",
  ]) {
    expect(ruleValue(small, "font-size", sidebarRules), small).toBe("12px");
  }
  for (const [selector, minimum] of [
    [".session-item", 32],
    [".branch-row", 36],
    [".branch-act", 32],
  ] as const) {
    expect(
      Number.parseFloat(
        declaration(`@media (pointer: coarse) / ${selector}`, "min-height"),
      ),
    ).toBeGreaterThanOrEqual(minimum);
  }
  for (const selector of [
    ".branch-item.off-path",
    ".branch-item.off-path .branch-row",
    ".file-item.cut",
    ".file-item.hidden-entry .file-name",
    ".file-name.muted",
    ".lp-time-count",
  ]) {
    expect(sidebarRules.get(`${selector} { opacity }`) ?? "1").toBe("1");
  }
});

// activity.test.tsx renders .lp-panel's disabled button.session-item and its
// enabled sibling. Follow just those row / inherited leaf rules, including
// the generic disabled button's opacity when the sidebar does not set one.
function checkDisabledActivityRow(scheme: Scheme, backing: Rgba) {
  const disabled = ".lp-panel .session-item:disabled";
  const owner = (property: string, ...leaves: string[]) => {
    for (const selector of [
      ...leaves.flatMap((leaf) => [`${disabled} ${leaf}`, leaf]),
      disabled,
      ".session-item",
      ":where(button:disabled)",
      ":where(button)",
    ]) {
      const value = sidebarRules.get(`${selector} { ${property} }`);
      if (value && value !== "inherit") return selector;
    }
    throw new Error(`Missing activity row ${property}`);
  };
  const ink = (leaf: string) =>
    ruleColor(
      owner("color", leaf, ".session-info"),
      "color",
      scheme,
      sidebarRules,
    );
  const opacity = Number(
    declaration(owner("opacity"), "opacity", sidebarRules),
  );
  const bg = owner("background");
  const fullFace =
    declaration(bg, "background", sidebarRules) === "transparent"
      ? backing
      : over(ruleColor(bg, "background", scheme, sidebarRules), backing);
  // Opacity fades the painted group (including its face) toward the same
  // backing, not just the foreground toward an unchanged opaque row.
  const paint = ([r, g, b]: Rgba) => over([r, g, b, opacity], backing);
  const face = paint(fullFace);
  const ratio = (fg: Rgba) => contrast(paint(over(fg, fullFace)), face);
  const title = ratio(ink(".session-title"));
  const status = ratio(ink(".session-sub"));
  expect(title).toBeGreaterThanOrEqual(AA);
  expect(status).toBeGreaterThanOrEqual(AA);
  expect(title).toBeGreaterThan(status);
  expect(opacity).toBe(1);
  expect(declaration(owner("cursor"), "cursor", sidebarRules)).toBe(
    "not-allowed",
  );
  expect(declaration(".session-item", "border")).toBe("1px solid transparent");
  expect(declaration(disabled, "border-style")).toBe("dashed");
  expect(
    ratio(ruleColor(disabled, "border-color", scheme)),
  ).toBeGreaterThanOrEqual(GRAPHIC);
}

it.each(["light", "dark"] as const)(
  "keeps sidebar names above metadata contrast on %s row surfaces",
  (scheme) => {
    const ink = (selector: string) =>
      ruleColor(selector, "color", scheme, sidebarRules);
    const bg = (selector: string) =>
      ruleColor(selector, "background", scheme, sidebarRules);
    const readable = (selector: string, face: Rgba) => {
      const ratio = contrast(over(ink(selector), face), face);
      expect(ratio, selector).toBeGreaterThanOrEqual(AA);
      return ratio;
    };
    // Solid tokens mixed with transparency in the running/branch row rules
    // (or the leading stop of the selected running gradient).
    const tint = (selector: string, base: Rgba, prop = "background") => {
      const value = declaration(selector, prop, sidebarRules);
      const match =
        /color-mix\(in srgb, var\((--[\w-]+)\) ([\d.]+)%, (transparent|var\((--[\w-]+)\))\)/.exec(
          value,
        );
      if (!match) throw new Error(`Unexpected ${selector} tint: ${value}`);
      const [r, g, b] = color(match[1], scheme);
      return over(
        [r, g, b, Number(match[2]) / 100],
        match[4] ? color(match[4], scheme) : base,
      );
    };
    const glass = ruleColor(".panel-drawer", "background-color", scheme);
    const fallback = ruleColor(
      "@supports not (backdrop-filter: blur(1px)) / .panel-drawer",
      "background-color",
      scheme,
    );
    const right = ".workbench-right-body::before";
    const rightGlass = over(
      bg(`@media (min-width: 901px) / ${right}`),
      bg("body"),
    );
    const rightSolid = bg(
      `@supports not (backdrop-filter: blur(1px)) / ${right}`,
    );
    for (const surface of [
      rightGlass,
      over(color("--grain", scheme), rightGlass),
      rightSolid,
    ]) {
      readable(".workbench-right-body .inspector-note", surface);
      readable('.workbench-right-body .inspector-note[role="alert"]', surface);
    }
    readable(".panel-hint", bg("body"));
    readable(
      ".panel-hint",
      ruleColor(
        '.chat-workspace[data-entry="received"]',
        "--dock-platform",
        scheme,
      ),
    );
    const running = ".history-entry .session-item";
    const current = ".branch-rows.is-forked > .branch-item.current";
    for (const base of [
      over(glass, bg("body")),
      over(glass, over(color("--scrim", scheme), bg("body"))),
      fallback,
    ]) {
      const wing = over(color("--grain", scheme), base);
      checkDisabledActivityRow(scheme, base);
      checkDisabledActivityRow(scheme, wing);
      readable(".panel-hint", base);
      readable(".panel-hint", wing);
      const uploads = over(bg(".file-uploads"), wing);
      expect(readable(".file-upload-name", uploads)).toBeGreaterThan(
        readable(".file-upload-state", uploads),
      );
      const selected = over(bg(".session-item.active"), wing);
      for (const face of [
        wing,
        selected,
        bg(".session-item:hover:not(:disabled)"),
        ...["running", "stale-running"].flatMap((state) => [
          tint(`${running}.${state}`, wing),
          tint(`${running}.${state}:hover:not(:disabled)`, wing),
          tint(`${running}.active.${state}`, wing),
        ]),
      ]) {
        const time = readable(".session-time", face);
        for (const title of [
          ".session-item",
          ".session-item.active",
          ".session-item:hover:not(:disabled)",
          `${running}.running`,
          `${running}.active.running`,
        ]) {
          expect(readable(title, face)).toBeGreaterThan(time);
        }
        for (const state of [
          ".session-sub",
          ".session-state.running",
          ".session-state.failed",
          ".session-state.unknown",
        ])
          readable(state, face);
      }
      for (const pill of [".lp-live-pill", ".lp-live-pill.stale"])
        readable(pill, tint(pill, wing));
      for (const face of [
        wing,
        over(bg(".file-item.selected"), wing),
        bg(".file-item:hover"),
      ]) {
        expect(readable(".file-item", face)).toBeGreaterThan(
          readable(".file-symlink-tag", face),
        );
        readable(".file-item.selected", face);
        readable(".file-name.muted", face);
      }
      for (const face of [
        wing,
        ruleColor(".branches-panel", "--tree-row-hover", scheme),
        tint(`${current}.current-end`, wing),
        tint(`${current}:hover`, wing, "--tree-row-hover"),
      ]) {
        const time = readable(".branch-meta time", face);
        for (const title of [
          ".branch-row",
          ".branch-row:hover:not(:disabled)",
          ".branch-rows.is-forked .branch-item.current .branch-row",
        ])
          expect(readable(title, face)).toBeGreaterThan(time);
        readable(".branch-here", tint(".branch-here", face));
      }
    }
  },
);

// Geometry fixtures exercise the actual intent/write helpers, not DOM scroll.
it("keeps the 80px follow boundary, pauses on up-scroll, and follows growth only after returning", () => {
  const viewport = { scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 };
  expect(followsLatest(viewport)).toBe(true);
  viewport.scrollTop = 1321;
  expect(followsLatest(viewport)).toBe(true);
  viewport.scrollTop = 1320;
  expect(followsLatest(viewport)).toBe(false);
  viewport.scrollTop = 500;
  let following = followsLatest(viewport);
  for (const growth of [30, 240, 600]) {
    // Text, images and expanded detail can all grow while reading earlier.
    viewport.scrollHeight += growth;
    followLatest(viewport, following);
    expect(viewport.scrollTop).toBe(500);
  }
  viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
  following = followsLatest(viewport);
  expect(following).toBe(true);
  viewport.scrollHeight += 200;
  followLatest(viewport, following);
  expect(viewport.scrollTop).toBe(viewport.scrollHeight);
  // Explicit Latest also resumes following, but missing/unmounted views do nothing.
  viewport.scrollTop = 200;
  followLatest(viewport, true);
  expect(viewport.scrollTop).toBe(viewport.scrollHeight);
  expect(() => followLatest(null, true)).not.toThrow();
});

it("mobile shell moves statusbar and folder controls into the topbar detail sheet and tracks soft keyboards", () => {
  expect(mobileViewportMetrics(844, 844, 0)).toEqual({
    height: 844,
    offsetTop: 0,
    keyboardOpen: false,
  });
  expect(mobileViewportMetrics(844, 780, 0)).toEqual({
    height: 780,
    offsetTop: 0,
    keyboardOpen: false,
  });
  expect(mobileViewportMetrics(844, 520, 12)).toEqual({
    height: 520,
    offsetTop: 12,
    keyboardOpen: true,
  });

  vi.stubGlobal("window", { innerWidth: 390 });
  const html = renderToStaticMarkup(
    <FolderSetup ready onChooseFolder={() => {}} onRefresh={() => {}} />,
  );
  expect(html).toContain("is-mobile");
  expect(html).toContain('class="topbar mobile-topbar"');
  expect(html).toContain('class="mobile-title-trigger"');
  expect(html).toContain('class="mobile-details-sheet"');
  expect(html).toContain('class="mobile-details-folder"');
  expect(html).toContain('class="mobile-details-status"');
  expect(html).toContain('aria-label="Switch working folder"');
  expect(html).not.toContain('<footer class="statusbar">');
});
