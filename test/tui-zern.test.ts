/** Pi native TUI Zern upgrades: theme schema/activation, multi-column deck,
 * cadence-mode SessionNavigator, compact footer, and self-rendered tools. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  stripTerminalSequences,
  type TUI,
  TUI_KEYBINDINGS,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { validateThemeJson } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js";
import { labeledRule } from "../src/agent-browser/labeled-rule.ts";
import { SessionNavigator } from "../src/agent-browser/session-navigator.ts";
import {
  type BrowserSource,
  cadenceBrowserSource,
} from "../src/agent-browser/source.ts";
import {
  FEED_TIMING,
  registerCadenceAgentFeed,
} from "../src/agent-panel-cadence.ts";
import {
  deckLines,
  SUBAGENT_EVENTS as E,
  type Paint,
  SubagentStore,
} from "../src/agent-panel-model.ts";
import { observeWorkspaceGit } from "../src/service/workspace-git.ts";
import {
  createCadenceFooter,
  createCadenceFooterController,
} from "../src/tui-footer.ts";
import {
  activateCadenceTheme,
  CADENCE_THEME_NAME,
  isCadenceTheme,
} from "../src/tui-theme.ts";
import { resolveCadenceToolRenderer } from "../src/tui-tool-renderers.ts";

initTheme("dark");
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const plain = (lines: readonly string[]) =>
  lines.map(stripTerminalSequences).join("\n");
const paint: Paint = (_role, text) => text;
const mockCadenceTheme = {
  name: CADENCE_THEME_NAME,
  fg: (_role: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  inverse: (text: string) => `[${text}]`,
  getThinkingBorderColor: () => (text: string) => text,
};

describe("cadence TUI theme and in-memory activation", () => {
  it("ships a valid Pi 1.11 dark theme JSON loadable as cadence", () => {
    const themePath = path.resolve(
      import.meta.dirname,
      "../themes/cadence.json",
    );
    const json = JSON.parse(readFileSync(themePath, "utf8"));
    const validated = validateThemeJson("cadence", json);
    expect(validated.name).toBe("cadence");
    expect(validated.appearance).toBe("dark");
    const loaded = loadThemeFromPath(themePath);
    expect(loaded.name).toBe("cadence");
    expect(loaded.appearance).toBe("dark");
    expect(isCadenceTheme(loaded)).toBe(true);
  });

  it("activates cadence theme by Theme instance in memory without writing settings", () => {
    const themeObj = { name: "cadence" };
    let current: { name?: string } = { name: "dark" };
    const setTheme = vi.fn((arg: unknown) => {
      if (typeof arg === "object" && arg !== null)
        current = arg as { name?: string };
      return { success: true };
    });
    const getTheme = vi.fn((name: string) =>
      name === "cadence" ? themeObj : undefined,
    );
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        get theme() {
          return current;
        },
        getTheme,
        setTheme,
      },
    };
    expect(activateCadenceTheme(ctx as never)).toBe(true);
    expect(getTheme).toHaveBeenCalledWith("cadence");
    // Must pass Theme instance, never a string name that could persist settings.
    expect(setTheme).toHaveBeenCalledWith(themeObj);
    expect(typeof setTheme.mock.calls[0][0]).toBe("object");

    // Non-TUI mode or missing theme skips cleanly.
    expect(
      activateCadenceTheme({ mode: "rpc", hasUI: true, ui: {} } as never),
    ).toBe(false);
    expect(
      activateCadenceTheme({
        mode: "tui",
        hasUI: true,
        ui: {
          theme: { name: "dark" },
          getTheme: () => undefined,
          setTheme: vi.fn(),
        },
      } as never),
    ).toBe(false);
  });
});

describe("aboveEditor multi-column command deck", () => {
  it("adapts 3/2/1 columns, shows live telemetry and timeline, and fits every terminal width", () => {
    const store = new SubagentStore(() => 10_000);
    for (const [id, target, tools, ctx] of [
      ["a", "src/index.ts", 7, 110_000],
      ["b", "web/src/App.tsx", 3, 240_000],
      ["c", "themes/cadence.json", 5, 500_000],
    ] as const) {
      store.apply(E.start, {
        id,
        label: `agent-${id}`,
        kind: "Implementation",
      });
      store.apply(E.stats, {
        id,
        model: "claude-sonnet-4 · high",
        toolCount: tools,
        currentTarget: target,
        contextTokens: ctx,
        contextWindow: 1_000_000,
        costUsd: 0.08,
      });
    }
    const agents = store.batch();
    const wide = deckLines(
      { agents, now: 92_000, frame: 1, hint: true },
      120,
      paint,
    );
    const wideText = plain(wide);
    expect(wideText).toContain("agent-a");
    expect(wideText).toContain("agent-b");
    expect(wideText).toContain("agent-c");
    expect(wideText).toContain("7⚙");
    expect(wideText).toContain("src/index.ts");
    expect(wideText).toContain("11%");
    expect(wideText).toContain("3 timeline");
    expect(wideText).toContain("↓ to view");
    // 3 columns: all 3 card top borders sit on the same row.
    expect((wide[1].match(/╭/g) ?? []).length).toBe(3);

    // 2 columns at width 80.
    const medium = deckLines(
      { agents, now: 92_000, frame: 1, hint: true },
      80,
      paint,
    );
    expect((medium[1].match(/╭/g) ?? []).length).toBe(2);

    // 1 column at width 50.
    const narrow = deckLines(
      { agents, now: 92_000, frame: 1, hint: true },
      50,
      paint,
    );
    expect((narrow[1].match(/╭/g) ?? []).length).toBe(1);

    // Width invariant across 1..130 including reduced motion.
    vi.stubEnv("CADENCE_REDUCED_MOTION", "1");
    for (const w of [1, 10, 25, 35, 50, 70, 99, 100, 120]) {
      for (const line of deckLines(
        { agents, now: 92_000, frame: 2, hint: true },
        w,
        paint,
      )) {
        expect(visibleWidth(line), `width=${w}`).toBeLessThanOrEqual(w);
      }
    }
  });

  it("forwards WorkflowStep.live telemetry from cadence agent feed into SubagentStore", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const store = new SubagentStore(() => 10_000);
    const bus = new Map<string, ((data: unknown) => void)[]>();
    const handlers = new Map<string, ((...args: any[]) => unknown)[]>();
    const pi = {
      events: {
        on: (ch: string, fn: (data: unknown) => void) =>
          bus.set(ch, [...(bus.get(ch) ?? []), fn]),
        emit: (ch: string, data: unknown) => {
          store.apply(ch, data);
          for (const fn of bus.get(ch) ?? []) fn(data);
        },
      },
      on: (name: string, fn: (...args: any[]) => unknown) =>
        handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    };
    const runId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const run = {
      id: runId,
      status: "running",
      phase: "implementing",
      execution: { version: { conversation: { id: sessionId } } },
      steps: [
        {
          id: "impl-a",
          childRunId: childId,
          kind: "implementation",
          status: "running",
          model: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            api: "anthropic-messages",
            thinking: "high",
          },
          live: {
            toolCount: 9,
            currentTool: "read",
            currentTarget: "src/tui-footer.ts",
            contextTokens: 150_000,
            contextWindow: 1_000_000,
            costUsd: 0.25,
          },
        },
      ],
    };
    registerCadenceAgentFeed(pi as never, {
      now: () => 10_000,
      connection: () => ({
        attach: async () => ({
          workbenchRead: async (req) => {
            if (req.kind === "workflow-active")
              return {
                kind: "ok",
                value: { kind: "workflow-active", runs: [run] },
              } as never;
            if (req.kind === "workflow")
              return {
                kind: "ok",
                value: { kind: "workflow", response: { type: "run", run } },
              } as never;
            return {
              kind: "ok",
              value: {
                kind: "workflow-transcript",
                runId,
                stepId: "impl-a",
                turn: null,
              },
            } as never;
          },
        }),
        refresh: async () => ({}),
        detach: async () => {},
      }),
    });
    const ctx = {
      cwd: "/work",
      mode: "tui",
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId },
    };
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
    await vi.advanceTimersByTimeAsync(FEED_TIMING.firstMs);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    const agent = store.get(childId);
    expect(agent?.toolCount).toBe(9);
    expect(agent?.currentTool).toBe("read");
    expect(agent?.currentTarget).toBe("src/tui-footer.ts");
    expect(agent?.contextTokens).toBe(150_000);
    expect(agent?.contextWindow).toBe(1_000_000);
    expect(agent?.costUsd).toBe(0.25);
    expect(agent?.model).toBe("claude-sonnet-4 · high");
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    vi.useRealTimers();
  });
});

it("fits a painted rule even when the lead and trailer cannot fit", () => {
  const paint = (text: string) => `\x1b[34m${text}\x1b[0m`;
  for (const width of [-1, 0, 1, 2, 3, 4, 5, 6, 8, 12]) {
    const rule = labeledRule(width, paint, ["任务"], ["状态"]);
    if (width <= 0) expect(rule).toBe("");
    else expect(visibleWidth(rule)).toBe(width);
  }
});

describe("cadence-mode SessionNavigator", () => {
  it("keeps a middle active tab clickable as controls and wide labels stop fitting", () => {
    const store = new SubagentStore(() => 1000);
    store.apply(E.start, { id: "a", label: "First" });
    store.apply(E.start, { id: "main", label: "界面分析器" });
    store.apply(E.stats, { id: "main", toolCount: 12345 });
    store.apply(E.start, { id: "c", label: "Last" });
    const tui = {
      terminal: { rows: 24, columns: 100 },
      requestRender: vi.fn(),
    };
    const viewed = vi.fn();
    const done = vi.fn();
    const nav = new SessionNavigator(
      tui as unknown as TUI,
      mockCadenceTheme as never,
      new KeybindingsManager(TUI_KEYBINDINGS),
      cadenceBrowserSource(store, viewed, () => 12_000),
      "/work",
      new Map(),
      done,
    );
    try {
      nav.handleInput("\t");
      const exact = visibleWidth("[ ◀ Main ] 👁 界面分析器");
      for (const width of [100, exact, 18, 12, 10, 6, 5, 3, 2, 1]) {
        const lines = nav.render(width);
        for (const line of lines)
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        const y = width < 6 ? 0 : lines.length - 2;
        const bar = stripTerminalSequences(lines[y]);
        if (width >= 2) expect(bar).toContain("界");
        if (width === exact) expect(bar).toContain("Main");
        const x =
          width === 1 ? 0 : visibleWidth(bar.slice(0, bar.indexOf("界"))) + 1;
        viewed.mockClear();
        expect(
          nav.handleMouse({
            type: "click",
            button: "left",
            x,
            y,
            width,
            height: lines.length,
          } as never),
        ).toEqual({ handled: true });
        expect(viewed).toHaveBeenLastCalledWith("main");
        expect(done).not.toHaveBeenCalled();
      }
      expect(nav.render(0)).toEqual([]);
      expect(
        nav.handleMouse({ type: "click", button: "left", x: 0, y: 0 } as never),
      ).toBeUndefined();
      for (const rows of [1, 2, 3, 4]) {
        tui.terminal.rows = rows;
        const lines = nav.render(80);
        expect(lines.length).toBeLessThanOrEqual(
          Math.max(1, Math.floor(rows * 0.7)),
        );
        expect(plain(lines)).toContain("Working");
        if (rows >= 3) expect(plain(lines)).toContain("界面分析器");
      }
    } finally {
      nav.dispose();
    }
  });

  it("opens directly into transcript with bottom tab bar, switches tabs via arrows/Tab/mouse, and exits on Esc or Main click", () => {
    const store = new SubagentStore(() => 1000);
    store.apply(E.start, { id: "a", label: "Worker A", kind: "Research" });
    store.apply(E.stats, { id: "a", toolCount: 4, currentTarget: "a.ts" });
    store.apply(E.message, {
      id: "a",
      message: { role: "user", content: "Transcript A body" },
    });
    store.apply(E.start, {
      id: "b",
      label: "Worker B",
      kind: "Implementation",
    });
    store.apply(E.message, {
      id: "b",
      message: { role: "user", content: "Transcript B body" },
    });

    const tui = {
      terminal: { rows: 24, columns: 100 },
      requestRender: vi.fn(),
    } as unknown as TUI;
    const viewed: (string | null)[] = [];
    const done = vi.fn();
    const nav = new SessionNavigator(
      tui,
      mockCadenceTheme as never,
      new KeybindingsManager(TUI_KEYBINDINGS),
      cadenceBrowserSource(
        store,
        (id) => viewed.push(id),
        () => 12_000,
      ),
      "/work",
      new Map(),
      done,
    );

    // Enters first subagent transcript immediately without intermediate list.
    expect(nav.viewing).toBe("a");
    expect(viewed).toEqual(["a"]);
    const first = nav.render(100);
    for (const line of first)
      expect(visibleWidth(line)).toBeLessThanOrEqual(100);
    const firstText = plain(first);
    expect(firstText).toContain("Transcript A body");
    expect(firstText).toContain("Main");
    expect(firstText).toContain("👁");
    expect(firstText).toContain("Worker A");
    expect(firstText).toContain("Worker B");

    // Tab switches directly to Worker B.
    nav.handleInput("\t");
    expect(nav.viewing).toBe("b");
    expect(plain(nav.render(100))).toContain("Transcript B body");

    // Left arrow switches back to Worker A.
    nav.handleInput("\x1b[D");
    expect(nav.viewing).toBe("a");

    // Mouse click on the leftmost Main tab calls done().
    const rendered = nav.render(100);
    const tabY = rendered.length - 2;
    nav.handleMouse({
      type: "click",
      button: "left",
      x: 2,
      y: tabY,
      width: 100,
      height: rendered.length,
    } as never);
    expect(done).toHaveBeenCalledTimes(1);

    // Esc also returns straight to main session.
    nav.handleInput("\x1b");
    expect(done).toHaveBeenCalledTimes(2);
    nav.dispose();
  });

  it("keeps the active tab bar within width when a ZWJ/combining label straddles truncation", () => {
    const label =
      "\u{1F3F3}\uFE0F\u200D\u{1F308}\u001b[0m\u0301longagentnameextra";
    const transcriptSource = {
      getMessages: () => [],
      inFlight: () => undefined,
      subscribe: () => () => {},
      streaming: () => undefined,
      notice: () => undefined,
      getToolDefinition: () => undefined,
      sessionModel: () => ({ model: undefined, thinkingLevel: undefined }),
    };
    const source: BrowserSource = {
      entries: () => [
        {
          id: "a",
          label,
          heading: { name: label, modeLabel: undefined, description: "" },
          card: { name: label, status: "running", elapsed: "11s" },
          source: transcriptSource,
        },
      ],
      subscribe: () => () => {},
      view: () => {},
    };
    const tui = {
      terminal: { rows: 24, columns: 100 },
      requestRender: vi.fn(),
    } as unknown as TUI;
    const nav = new SessionNavigator(
      tui,
      mockCadenceTheme as never,
      new KeybindingsManager(TUI_KEYBINDINGS),
      source,
      "/work",
      new Map(),
      vi.fn(),
    );
    try {
      for (const width of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
        const lines = nav.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(visibleWidth(line), `width=${width}`).toBeLessThanOrEqual(
            width,
          );
        }
      }
    } finally {
      nav.dispose();
    }
  });
});

describe("Zern compact footer", () => {
  it("renders model, thinking, folder, git counters, context, cost and third-party statuses", async () => {
    const tui = { requestRender: vi.fn() };
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: "/work/cadence",
      model: {
        provider: "anthropic",
        id: "claude-sonnet-4",
        reasoning: true,
        contextWindow: 1_000_000,
      },
      getContextUsage: () => ({
        tokens: 110_000,
        contextWindow: 1_000_000,
        percent: 11,
      }),
      sessionManager: {
        getSessionId: () => "s1",
        getLeafId: () => "l1",
        getEntryCount: () => 2,
        getEntries: () => [
          {
            type: "message",
            message: { role: "assistant", usage: { cost: { total: 0.12 } } },
          },
        ],
      },
    };
    const footerData = {
      getGitBranch: () => "main",
      getExtensionStatuses: () =>
        new Map([
          ["lsp", "LSP ready"],
          ["cadence", "Cadence"],
        ]),
      getAvailableProviderCount: () => 2,
      onBranchChange: () => () => {},
    };
    const footer = createCadenceFooter(
      { getThinkingLevel: () => "high" },
      ctx as never,
      tui,
      mockCadenceTheme as never,
      footerData,
      {
        observeGit: async () => ({
          available: true,
          branch: "main",
          detached: false,
          dirty: 3,
          untracked: 2,
          ahead: 1,
          behind: 4,
        }),
      },
    );
    await Promise.resolve();
    const wide = footer.render(160);
    expect(wide).toHaveLength(1);
    expect(visibleWidth(wide[0])).toBeLessThanOrEqual(160);
    const text = plain(wide);
    expect(text).toContain("anthropic/claude-sonnet-4 · high");
    expect(text).toContain("📁 cadence");
    expect(text).toContain("⎇ main ●3 ?2 ↑1 ↓4");
    expect(text).toContain("ctx 11%/1M");
    expect(text).toContain("$0.12");
    expect(text).toContain("Cadence");
    expect(text).toContain("LSP ready");

    // Narrow width splits into 2 clean lines within width.
    const narrow = footer.render(60);
    expect(narrow).toHaveLength(2);
    for (const line of narrow)
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    footer.dispose();
  });

  it("restores Pi default footer via setFooter(undefined) when leaving cadence theme", () => {
    const setFooter = vi.fn();
    const controller = createCadenceFooterController(
      { getThinkingLevel: () => "off" },
      {
        observeGit: async () => ({
          available: false,
          branch: null,
          detached: false,
          dirty: 0,
          untracked: 0,
          ahead: 0,
          behind: 0,
        }),
      },
    );
    let activeTheme = { name: "cadence" };
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: "/work/cadence",
      ui: {
        get theme() {
          return activeTheme;
        },
        setFooter,
      },
    };
    expect(controller.sync(ctx as never)).toBe(true);
    expect(setFooter).toHaveBeenCalledTimes(1);
    expect(typeof setFooter.mock.calls[0][0]).toBe("function");

    activeTheme = { name: "dark" };
    expect(controller.sync(ctx as never)).toBe(false);
    expect(setFooter).toHaveBeenCalledTimes(2);
    expect(setFooter).toHaveBeenLastCalledWith(undefined);
  });
});

describe("Zern self-rendered tool renderers", () => {
  const baseContext = (over: Record<string, unknown> = {}) =>
    ({
      args: {},
      toolCallId: "tc-1",
      invalidate: () => {},
      lastComponent: undefined,
      state: {},
      cwd: "/work",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      durationMs: 12,
      outputPad: 1,
      keyText: () => "",
      keyHint: () => "",
      ...over,
    }) as never;

  it("delegates when inactive and keeps edit/write on Pi native renderers", () => {
    const fallback = { renderShell: "default" as const };
    expect(resolveCadenceToolRenderer("read", false, () => fallback)).toBe(
      fallback,
    );
    expect(resolveCadenceToolRenderer("edit", true, () => fallback)).toBe(
      fallback,
    );
    expect(resolveCadenceToolRenderer("write", true, () => fallback)).toBe(
      fallback,
    );
  });

  it("renders read/grep/find/ls framelessly in one line with duration", () => {
    const r = resolveCadenceToolRenderer("read", true, () => undefined);
    expect(r?.renderShell).toBe("self");
    const callLines = r
      ?.renderCall?.(
        { path: "src/index.ts", offset: 1, limit: 20 },
        mockCadenceTheme as never,
        baseContext({ durationMs: 12 }),
      )
      .render(100);
    expect(callLines).toHaveLength(1);
    expect(plain(callLines ?? [])).toContain("Read src/index.ts:1-20 12ms");
    const collapsedResult = r
      ?.renderResult?.(
        { content: [{ type: "text", text: "line 1\nline 2" }], details: {} },
        { expanded: false, isPartial: false },
        mockCadenceTheme as never,
        baseContext(),
      )
      .render(100);
    expect(collapsedResult).toEqual([]);
  });

  it.each([
    [59_499, "59s"],
    [59_500, "1m0s"],
    [119_499, "1m59s"],
    [119_500, "2m0s"],
  ] as const)(
    "carries rounded tool durations at %i ms",
    (durationMs, label) => {
      const renderer = resolveCadenceToolRenderer(
        "bash",
        true,
        () => undefined,
      );
      const lines = renderer
        ?.renderCall?.(
          { command: "build" },
          mockCadenceTheme as never,
          baseContext({ durationMs }),
        )
        .render(80);
      expect(plain(lines ?? [])).toContain(`│ $ build  ${label}`);
    },
  );

  it("renders bash with semantic rail, duration and exit code", () => {
    const r = resolveCadenceToolRenderer("bash", true, () => undefined);
    expect(r?.renderShell).toBe("self");
    const callLines = r
      ?.renderCall?.(
        { command: "bun run check" },
        mockCadenceTheme as never,
        baseContext({ durationMs: 1500 }),
      )
      .render(100);
    expect(plain(callLines ?? [])).toContain("│ $ bun run check  1.5s");
    const emptyOk = r
      ?.renderResult?.(
        { content: [], details: { exitCode: 0 } },
        { expanded: true, isPartial: false },
        mockCadenceTheme as never,
        baseContext(),
      )
      .render(100);
    expect(plain(emptyOk ?? [])).toContain("│ (no output, exit code 0)");
    const failed = r
      ?.renderResult?.(
        {
          content: [{ type: "text", text: "boom\nCommand exited with code 2" }],
          details: {},
        },
        { expanded: true, isPartial: false },
        mockCadenceTheme as never,
        baseContext({ isError: true }),
      )
      .render(100);
    expect(plain(failed ?? [])).toContain("│ boom");
    expect(plain(failed ?? [])).toContain("│ exit code 2");

    // Successful stdout mentioning "exit code 42" must not report failure exit 42.
    const okMention = r
      ?.renderResult?.(
        {
          content: [{ type: "text", text: "test log: exit code 42" }],
          details: {},
        },
        { expanded: true, isPartial: false },
        mockCadenceTheme as never,
        baseContext({ isError: false }),
      )
      .render(100);
    expect(plain(okMention ?? [])).toContain("│ exit code 0");
    expect(plain(okMention ?? [])).not.toContain("│ exit code 42");
  });

  it("renders cadence_* tools with concise structured summaries", () => {
    const r = resolveCadenceToolRenderer(
      "cadence_deliver",
      true,
      () => undefined,
    );
    expect(r?.renderShell).toBe("self");
    const callLines = r
      ?.renderCall?.(
        { goal: "Ship Zern theme" },
        mockCadenceTheme as never,
        baseContext({ durationMs: 42 }),
      )
      .render(100);
    expect(plain(callLines ?? [])).toContain("Deliver Ship Zern theme 42ms");
  });
});

describe("observeWorkspaceGit", () => {
  it("reads real branch, dirty and untracked counts without failing on --no-optional-locks", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "cadence-workspace-git-"));
    try {
      const git = (args: string[]) => {
        const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      };
      git(["init", "-b", "main"]);
      git(["config", "user.name", "Test"]);
      git(["config", "user.email", "test@example.com"]);
      writeFileSync(path.join(repo, "a.txt"), "one\n");
      git(["add", "a.txt"]);
      git(["commit", "-m", "init"]);
      writeFileSync(path.join(repo, "a.txt"), "two\n");
      writeFileSync(path.join(repo, "b.txt"), "untracked\n");

      const observed = await observeWorkspaceGit(repo);
      expect(observed).toEqual({
        available: true,
        branch: "main",
        detached: false,
        dirty: 1,
        untracked: 1,
        ahead: 0,
        behind: 0,
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
