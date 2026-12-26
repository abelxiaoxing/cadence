// Statusbar observations, rendered items and their workspace reading styles.
import {
  act,
  Children,
  type ComponentProps,
  isValidElement,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChatCache,
  WorkbenchRead,
  WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import { AppStatusBar } from "../../web/src/app/AppStatusBar";
import { cacheMetrics } from "../../web/src/client/cache-usage";
import { ConversationReader } from "../../web/src/client/conversation-reader";
import {
  LATENCY_WINDOW_MS,
  latencyOf,
  latencySample,
} from "../../web/src/client/latency";
import {
  LOGIN_RETURN_AT,
  LOGIN_RETURN_FRESH_MS,
  loginReturnFresh,
  restoreLoginReturn,
} from "../../web/src/client/project-route";
import { observedReplyClock } from "../../web/src/components/workspace/ChatWorkspace";
import { WorkingFolderButton } from "../../web/src/components/workspace/WorkingFolderButton";
import { WorkspaceConnection } from "../../web/src/components/workspace/WorkspaceNotice";
import { LocaleProvider, translate } from "../../web/src/i18n/locale";
import { CacheStatus } from "../../web/src/layout/CacheStatus";
import { ConnectionStatus, ReplyStatus } from "../../web/src/layout/StatusItem";
import {
  shortestUniqueFolderLabel,
  splitParentAndName,
} from "../../web/src/navigation/folder-labels";

import { runtimeTimeline, timelineResults } from "../helpers/runtime-timeline";
import {
  AA,
  color,
  contrast,
  declaration,
  declarations,
  over,
  ruleColor,
  ruleValue,
  selectorKey,
  TOKENS,
} from "./workspace-style-checks";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const ORIGIN = "https://cadence.example";
const PROJECT = "a".repeat(64);
const timing = (
  name: string,
  requestStart: number,
  responseStart: number,
  initiatorType = "fetch",
) => ({ name, initiatorType, requestStart, responseStart });

it("uses 12px footer labels and wraps groups without clipping the folder button", () => {
  const folder = renderToStaticMarkup(
    <WorkingFolderButton path="/项目/开发目录" onClick={() => {}} />,
  );
  expect(folder).toContain('class="status-cwd" title="/项目/开发目录"');
  expect(folder).toContain("<span>开发目录</span></button>");
  for (const item of [".statusbar", ".status-item", ".status-cwd"]) {
    expect(ruleValue(item, "font-size")).toBe("12px");
    expect(Number(declaration(item, "line-height"))).toBeGreaterThanOrEqual(
      1.4,
    );
  }
  expect(declaration(".statusbar", "font-family")).toBe("var(--mono)");
  // Text inside these items inherits the role (including the latency figure,
  // which previously had its own smaller size).
  for (const child of [
    ".bar-item-text",
    ".status-latency",
    ".bar-item-duration",
    ".ctx-val",
    ".ctx-max",
    ".cache-pct",
    ".status-cwd > span",
  ]) {
    for (const prop of ["font", "font-size"]) {
      expect(
        declarations.get(`${selectorKey(child)} { ${prop} }`) ?? "inherit",
      ).toBe("inherit");
    }
  }
  for (const group of [".statusbar", ".statusbar-left", ".statusbar-right"]) {
    expect(declaration(group, "flex-wrap")).toBe("wrap");
  }
  expect(declaration(".bar-item-text", "overflow-wrap")).toBe("anywhere");
  expect(declarations.get(".status-cwd { height }") ?? "auto").toBe("auto");
  expect(declaration(".status-cwd", "min-height")).toBe("22px");
  expect(declaration(".status-cwd", "padding")).toBe("1px 7px");
  expect(declaration(".status-cwd", "max-width")).toBe("min(45vw, 320px)");
  expect(declaration(".status-cwd > span", "text-overflow")).toBe("ellipsis");
  const mobile =
    "@media (max-width: 900px) / .mobile-details-folder .status-cwd";
  expect(parseFloat(declaration(mobile, "min-height"))).toBeGreaterThanOrEqual(
    40,
  );
});

it.each(["dark", "light"] as const)(
  "%s: status tones stay readable on glass, its opaque fallback and hover",
  (scheme) => {
    const hover = ".status-item:where([title]:hover)";
    expect(declaration(".statusbar", "background")).toBe(
      "var(--statusbar-bg, var(--bg-elev))",
    );
    expect(declaration(hover, "background")).toBe("var(--glow-05)");
    expect(TOKENS.get("--glow-05")).toBe(
      "color-mix(in srgb, var(--text) 5%, transparent)",
    );
    const [r, g, b] = color("--text", scheme);
    for (const base of [
      over(color("--statusbar-bg", scheme), color("--bg-canvas", scheme)),
      ruleColor(
        "@supports not (backdrop-filter: blur(1px)) / .statusbar",
        "background",
        scheme,
      ),
    ]) {
      for (const bg of [base, over([r, g, b, 0.05], base)]) {
        for (const item of [
          ".status-item",
          hover,
          ".status-item.faint",
          ".status-item.working",
          ".status-item.warn",
          ".status-ctx .ctx-val",
          ".status-ctx .ctx-max",
          ".status-sep",
          ".status-latency",
          ".status-latency.mid",
          ".status-latency.warn",
          ".cache-pct.ok",
          ".cache-pct.mid",
          ".cache-pct.warn",
        ]) {
          expect(
            contrast(ruleColor(item, "color", scheme), bg),
            item,
          ).toBeGreaterThanOrEqual(AA);
        }
      }
    }
    for (const item of [
      ".status-item",
      ".status-sep",
      "button.status-cwd:disabled",
    ]) {
      expect(declarations.get(`${item} { opacity }`) ?? "1").toBe("1");
    }
    for (const item of [
      ".status-cwd",
      ".status-cwd:hover:not(:disabled)",
      "button.status-cwd:disabled",
    ]) {
      const bg = ruleColor(
        item.endsWith(":disabled") ? ".status-cwd" : item,
        "background",
        scheme,
      );
      expect(
        contrast(ruleColor(item, "color", scheme), bg),
        item,
      ).toBeGreaterThanOrEqual(AA);
    }
  },
);

it("a latency sample is a fetch of this origin's service API, from the request leaving to the reply's first byte", () => {
  expect(
    latencySample(timing(`${ORIGIN}/api/v1/active-runs`, 1000, 1042.4), ORIGIN),
  ).toEqual({ at: 1042.4, ms: 42.400000000000091 });
  expect(
    latencySample(
      timing(
        `${ORIGIN}/projects/${PROJECT}/api/v1/workbench/read?request=%7B%7D`,
        10,
        25,
      ),
      ORIGIN,
    ),
  ).toEqual({ at: 25, ms: 15 });
  for (const entry of [
    // Assets, another origin, a non-fetch load and an untimed entry say nothing.
    timing(`${ORIGIN}/assets/cadence.js`, 10, 25),
    timing(`${ORIGIN}/projects/short/api/v1/session`, 10, 25),
    timing("https://elsewhere.example/api/v1/session", 10, 25),
    timing(`${ORIGIN}/api/v1/session`, 10, 25, "script"),
    timing(`${ORIGIN}/api/v1/session`, 0, 25),
    timing(`${ORIGIN}/api/v1/session`, 30, 25),
    timing("not a url", 10, 25),
  ])
    expect(latencySample(entry, ORIGIN), entry.name).toBeNull();
});

it("the latency is the fastest recent sample and nothing once every sample is old", () => {
  const samples = [
    { at: 1000, ms: 180.2 },
    { at: 2000, ms: 23.6 },
    { at: 3000, ms: 61 },
  ];
  expect(latencyOf(samples, 3000)).toBe(24);
  // The fastest one ages out before the slower one after it.
  expect(latencyOf(samples, 2000 + LATENCY_WINDOW_MS + 1)).toBe(61);
  expect(latencyOf(samples, 3000 + LATENCY_WINDOW_MS + 1)).toBeNull();
  expect(latencyOf([], 0)).toBeNull();
});

it.each(["en", "zh"] as const)(
  "%s: the connection item appends the latency with pi's tones and says how it was measured",
  (locale) => {
    const placeholder = translate(locale, "Measuring latency");
    // Models WorkspaceConnection's stable-phase wiring: the measuring label
    // fills the figure slot until the first sample arrives.
    const render = (
      latency: number | null,
      dot = "ok",
      withPlaceholder = true,
    ) =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <ConnectionStatus
            dot={dot}
            latency={latency}
            latencyPlaceholder={withPlaceholder ? placeholder : undefined}
          >
            Chat ready
          </ConnectionStatus>
        </LocaleProvider>,
      );
    const fast = render(23);
    expect(fast).toContain('<span class="status-dot ok" aria-hidden="true">');
    // The statement is the live region; a new latency figure is not announced.
    expect(fast).toContain(
      '<span class="bar-item-text" role="status">Chat ready</span>',
    );
    // The first real sample replaces the measuring label without a refresh.
    expect(fast).toContain('<span class="status-latency ok">23ms</span>');
    expect(fast).not.toContain(placeholder);
    expect(fast).toContain(
      locale === "zh" ? "网络延迟：23ms" : "Network latency: 23ms",
    );
    expect(render(99)).toContain("status-latency ok");
    expect(render(100)).toContain("status-latency mid");
    expect(render(299)).toContain("status-latency mid");
    expect(render(300)).toContain("status-latency warn");
    // Without a sample the measuring label takes the figure's slot, plain.
    const unknown = render(null, "busy");
    expect(unknown).toContain(
      `<span class="status-latency visually-hidden">${placeholder}</span>`,
    );
    expect(unknown).not.toContain("title=");
    // No placeholder (pending or unavailable): the item is its statement alone.
    const bare = render(null, "busy", false);
    expect(bare).not.toContain("status-latency");
    expect(bare).not.toContain("title=");
  },
);

it.each(["en", "zh"] as const)(
  "%s: the workspace connection offers the measuring label only in a stable phase without a sample",
  (locale) => {
    const placeholder = translate(locale, "Measuring latency");
    const render = (
      phase: "chat" | "connecting" | "updating",
      options: { entryError?: string; withPlaceholder?: boolean } = {},
    ) =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <WorkspaceConnection
            phase={phase}
            entryError={options.entryError}
            retained
            latency={null}
            latencyPlaceholder={
              options.withPlaceholder === false ? undefined : placeholder
            }
            onRefresh={() => {}}
          />
        </LocaleProvider>,
      );
    // Stable phase, no sample: the measuring label fills the figure slot.
    expect(render("chat")).toContain(
      `<span class="status-latency visually-hidden">${placeholder}</span>`,
    );
    // While connecting or updating the figure slot stays empty.
    for (const phase of ["connecting", "updating"] as const)
      expect(render(phase)).not.toContain("status-latency");
    // A diagnosed problem keeps the figure slot empty until it clears.
    expect(render("chat", { entryError: "socket-closed" })).not.toContain(
      "status-latency",
    );
    // No label passed: the item is its statement alone.
    expect(render("chat", { withPlaceholder: false })).not.toContain(
      "status-latency",
    );
  },
);

it.each(["en", "zh"] as const)(
  "%s: the status bar's connection item shows the measuring label until the first sample",
  (locale) => {
    const placeholder = translate(locale, "Measuring latency");
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <AppStatusBar
          chatKey="k"
          taskId={null}
          chatId={null}
          projectReadiness="not-started"
          projectObserved
          executionStopped={false}
          independent={false}
          observationFresh={true}
          connecting={false}
          conversationAvailable
          historyActionsUnavailable=""
          retained
          latency={null}
          onRefresh={() => {}}
          draftNamespace={null}
          activeRuns={[]}
        />
      </LocaleProvider>,
    );
    expect(html).toContain(
      `<span class="status-latency visually-hidden">${placeholder}</span>`,
    );
  },
);

it.each(["en", "zh"] as const)(
  "%s: a new conversation on a stopped project has a quiet footer; a running one still states what it cannot read",
  (locale) => {
    const zh = locale === "zh";
    const render = (
      executionStopped: boolean,
      workflowClock = false,
      replyClock: number | "unavailable" = "unavailable",
    ) =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <AppStatusBar
            chatKey="k"
            taskId={null}
            chatId="chat"
            projectReadiness="stopped"
            projectObserved
            executionStopped={executionStopped}
            independent={false}
            observationFresh={false}
            connecting={false}
            conversationAvailable
            historyActionsUnavailable=""
            retained
            latency={null}
            onRefresh={() => {}}
            activity={{
              id: "chat",
              turns: 0,
              replyClock,
              workflowClock,
              context: undefined,
              cache: undefined,
            }}
            draftNamespace={null}
            activeRuns={[]}
          />
        </LocaleProvider>,
      );
    const stopped = render(true);
    // Nothing about the stopped service, no reply clock it cannot read, and
    // no context or cache item without a value: no dash stands in for one.
    // Only the accessible name states the stop; no visible text does.
    const visible = stopped.replaceAll(/ aria-label="[^"]*"/g, "");
    expect(visible).not.toMatch(
      /Execution stopped|Execution not started|Conversation activity unavailable\.|执行服务已停止|执行服务尚未启动|当前无法读取会话运行状态|status-ctx|status-cache|—/,
    );
    // The connection item keeps its dot and measuring label; its accessible
    // name alone states the stop.
    expect(stopped).toMatch(
      new RegExp(
        `^<div class="workspace-connection" role="group" aria-label="${zh ? "连接状态：执行服务已停止" : "Connection status: Execution stopped"}"><span class="status-item status-conn"><span class="status-dot " aria-hidden="true"></span><span class="bar-item-text" role="status"></span><span class="status-latency visually-hidden">${zh ? "正在测量延迟" : "Measuring latency"}</span></span></div>`,
      ),
    );
    // A running service that observes no reply states that problem.
    const running = render(false);
    expect(running).toContain(
      zh ? "当前无法读取会话运行状态。" : "Conversation activity unavailable.",
    );
    expect(running).not.toMatch(/status-ctx|status-cache|—/);
    const start = Date.now() - 5000;
    expect(render(false, false, start)).toContain("bar-item-duration");
    expect(render(false, true, start)).not.toContain("bar-item-duration");
    expect(render(false, true)).toContain(
      zh ? "当前无法读取会话运行状态。" : "Conversation activity unavailable.",
    );
  },
);

it("cache metrics are shares of every input token the session's usage states", () => {
  expect(cacheMetrics({ input: 300, read: 10_000, write: 1200 })).toEqual({
    totalInput: 11_500,
    miss: 300,
    read: 10_000,
    write: 1200,
    hitRate: 10_000 / 11_500,
  });
  expect(cacheMetrics({ input: 0, read: 0, write: 0 }).hitRate).toBe(0);
});

it.each(["en", "zh"] as const)(
  "%s: the cache item states the hit share with pi's tones, and is nothing without input tokens",
  (locale) => {
    const render = (cache?: ChatCache) =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <CacheStatus cache={cache} />
        </LocaleProvider>,
      );
    const hit = render({ input: 300, read: 10_000, write: 1200 });
    expect(hit).toContain('<b class="cache-pct ok">87.0%</b>');
    expect(hit).toContain(
      locale === "zh"
        ? "缓存命中：87.0% · 缓存读取 10K · 缓存写入 1.2K · 未命中 300（共 11.5K 输入 token） 按本会话全部用量记录累计，包含所有对话路线。"
        : "Cache hit: 87.0% · read 10K · write 1.2K · miss 300 (of 11.5K input tokens) Summed over every usage record of this session, across every path.",
    );
    expect(render({ input: 30, read: 70, write: 0 })).toContain("cache-pct ok");
    expect(render({ input: 31, read: 69, write: 0 })).toContain(
      "cache-pct mid",
    );
    expect(render({ input: 60, read: 40, write: 0 })).toContain(
      "cache-pct mid",
    );
    expect(render({ input: 61, read: 39, write: 0 })).toContain(
      "cache-pct warn",
    );
    // No records, or totals of nothing: no item at all, never 0% or a dash.
    for (const empty of [render(), render({ input: 0, read: 0, write: 0 })])
      expect(empty).toBe("");
  },
);

it("the reader carries the head read's cache totals across branches of the session and drops them when the head states none", async () => {
  vi.useFakeTimers();
  const id = crypto.randomUUID();
  let cache: ChatCache | undefined = { input: 1, read: 2, write: 3 };
  const client = {
    workbenchRead: async (request: WorkbenchRead) => {
      if (request.kind !== "conversation") throw Error(request.kind);
      const value: WorkbenchResult = {
        kind: "conversation",
        summary: null,
        leaf: null,
        continues: true,
        turns: 0,
        branches: 0,
        runs: [],
        attempt: null,
        ...(cache ? { cache } : {}),
      };
      return { kind: "ok" as const, value };
    },
  };
  const reader = new ConversationReader(client, id, () => {});
  expect(reader.view()).not.toHaveProperty("cache");
  reader.setActive(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reader.view().cache).toEqual({ input: 1, read: 2, write: 3 });
  // The totals are the session's: choosing a branch keeps them until read again.
  reader.choose("11111111-1111-4111-8111-111111111111");
  expect(reader.view().cache).toEqual({ input: 1, read: 2, write: 3 });
  // An older service states none.
  cache = undefined;
  reader.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(reader.view()).not.toHaveProperty("cache");
  reader.close();
});

it("the footer times an observed reply, not the transcript retained after a failed turn read", async () => {
  vi.useFakeTimers({ now: 70_001 });
  const id = crypto.randomUUID(),
    epoch = crypto.randomUUID();
  const ids = {
    conversation: id,
    epoch,
    command: "command",
    user: "user",
    call: "call",
    captureMessage: "message",
    sourceLeaf: "leaf",
    assistant: "assistant",
    terminal: "terminal",
  };
  const checkpoints = runtimeTimeline("final-first");
  let point = checkpoints[1]; // Live text, without a thinking or tool effect.
  const reader = new ConversationReader(
    {
      workbenchRead: async (q) => {
        const { head, turn } = timelineResults(ids, point);
        if (q.kind === "conversation") return { kind: "ok", value: head };
        if (q.kind !== "conversation-turn" || point.failed)
          throw Error("unavailable");
        return { kind: "ok", value: turn };
      },
    },
    id,
    () => {},
  );
  const item = (clock = observedReplyClock(reader.view(), id)) =>
    renderToStaticMarkup(<ReplyStatus clock={clock} />);
  try {
    reader.setActive(true, { epoch, attachmentVersion: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(item()).toContain('class="bar-item-duration">1:10');
    const live = reader.view();
    const body = live.turns[0].steps[1].text;
    expect(body).toBeTruthy();
    for (const clock of [
      observedReplyClock({ ...live, observation: null }, id),
      observedReplyClock(live, "other"),
    ])
      expect(item(clock)).toContain("Conversation activity unavailable.");
    if (!live.summary) throw Error("Missing live summary");
    const queued = {
      ...live,
      summary: { ...live.summary, status: "queued" as const },
      turns: [],
    };
    const noStart = item(observedReplyClock(queued, id));
    expect(noStart).toContain(">Working<");
    expect(noStart).not.toContain("bar-item-duration");
    expect(item(observedReplyClock({ ...live, summary: null }, id))).toBe("");
    point = { ...point, failed: true };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reader.view().summary).toBe(live.summary);
    expect(reader.view().turns[0].steps[1].text).toBe(body);
    expect(item()).toContain("Conversation activity unavailable.");
    expect(item()).not.toMatch(/Working|duration|completed/i);
    point = checkpoints[1];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(item()).toContain('class="bar-item-duration">1:12');
    expect(reader.view().turns[0].steps[1].text).toBe(body);
    point = checkpoints[checkpoints.length - 1];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reader.view().summary?.status).toBe("completed");
    expect(item()).toBe("");
  } finally {
    reader.close();
  }
});

/** The footer's button, wherever the connection item keeps it. */
function findButton(node: ReactNode): (() => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; onClick(): void }>(child))
      continue;
    if (child.type === "button") return child.props.onClick;
    const inner = findButton(child.props.children);
    if (inner) return inner;
  }
  return undefined;
}
type ConnectionProps = ComponentProps<typeof WorkspaceConnection>;
/** The connection item under a real root, so its one effect commits, rendered
 * in a page language. `frames` re-renders the same item. */
async function commitConnection(
  props: ConnectionProps,
  locale: "en" | "zh",
  frames = 1,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // react-dom reads `window` while committing and unmounting a root, and the
  // locale provider writes the page language to `document`; a refused
  // sign-in reloads this page.
  const reload = vi.fn();
  vi.stubGlobal("window", {
    location: { reload },
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", { documentElement: {}, title: "" });
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  let tree!: ReactNode;
  const Probe = () => {
    tree = WorkspaceConnection(props);
    return null;
  };
  try {
    for (let i = 0; i < frames; i++)
      await act(async () =>
        root.render(
          <LocaleProvider initial={locale}>
            <Probe />
          </LocaleProvider>,
        ),
      );
  } finally {
    await act(async () => root.unmount());
  }
  return {
    html: renderToStaticMarkup(
      <LocaleProvider initial={locale}>{tree}</LocaleProvider>,
    ),
    button: findButton(tree),
    reload,
  };
}

it.each(["en", "zh"] as const)(
  "%s: the connection item is a dot and its latency when ready, a bare statement in between, a disclosure for a diagnosed problem, and a return to sign-in when refused",
  async (locale) => {
    const zh = locale === "zh";
    const t = (en: string, cn: string) => (zh ? cn : en);
    const placeholder = translate(locale, "Measuring latency");
    const statement = (value: string) =>
      `<span class="bar-item-text" role="status">${value}</span>`;
    const dot = (state: string) =>
      `<span class="status-dot ${state}" aria-hidden="true"></span>`;
    const refresh = vi.fn();
    const base: Pick<
      ConnectionProps,
      "retained" | "latency" | "latencyPlaceholder" | "onRefresh"
    > = {
      retained: true,
      latency: null,
      latencyPlaceholder: placeholder,
      onRefresh: refresh,
    };
    const item = (
      props: Partial<Omit<ConnectionProps, "phase">> &
        Pick<ConnectionProps, "phase">,
      frames?: number,
    ) => commitConnection({ ...base, ...props }, locale, frames);

    // Quiet: ready (a chat or a task), or a positive stop (the service
    // stopped or not started). The dot and the figure, or its measuring label.
    // Nothing stated, nothing to open; the name keeps it findable, and for a
    // stopped service the name alone says so (never a visible statement, and
    // never the ok or error dot).
    for (const [phase, name, dotState] of [
      ["chat", t("Connected", "已连接"), "ok"],
      ["task", t("Connected", "已连接"), "ok"],
      ["stopped", t("Execution stopped", "执行服务已停止"), ""],
      ["not-started", t("Execution not started", "执行服务尚未启动"), ""],
    ] as const) {
      const quiet = (await item({ phase })).html;
      expect(quiet).toContain(
        `<div class="workspace-connection" role="group" aria-label="${t("Connection status: ", "连接状态：")}${name}"><span class="status-item status-conn">`,
      );
      expect(quiet).toContain(
        `${dot(dotState)}${statement("")}<span class="status-latency visually-hidden">${placeholder}</span></span></div>`,
      );
      const sampled = (await item({ phase, latency: 23 })).html;
      expect(sampled).toContain('<span class="status-latency ok">23ms</span>');
      expect(sampled).not.toContain(placeholder);
      expect(sampled).not.toMatch(/<details|<summary|<svg|<button/);
    }
    // Connecting, updating, browse-only and folder selection: the statement
    // alone, with no disclosure to open.
    for (const [phase, label] of [
      ["connecting", t("Connection", "连接")],
      ["updating", t("Connection", "连接")],
      ["independent", t("Browsing only", "仅浏览")],
      ["folder", t("Choose a working folder", "选择工作目录")],
    ] as const) {
      const html = (await item({ phase })).html;
      expect(html).toMatch(
        /^<div class="workspace-connection"><span class="status-item status-conn"/,
      );
      if (phase === "connecting" || phase === "updating") {
        expect(html).toContain(
          `${dot("busy")}${statement(`<span class="visually-hidden">${label}</span>`)}`,
        );
        expect(html).not.toContain("status-latency");
      } else {
        expect(html).toContain(`${dot("")}${statement(label)}`);
        expect(html).toContain(
          `<span class="status-latency visually-hidden">${placeholder}</span>`,
        );
      }
      expect(html).not.toMatch(
        /<details|<summary|<svg|<button|aria-label|status-dot ok/,
      );
    }
    // A read error or a stale observation: the same statement, opening the
    // diagnostic disclosure whose one action reads the current state again.
    for (const problem of [
      { entryError: "socket-closed" },
      { viewerError: "stale" },
    ]) {
      const open = await item({ phase: "chat", ...problem });
      expect(open.html).toMatch(
        /^<details class="workspace-connection"><summary aria-label="[^"]*">/,
      );
      expect(open.html).toContain(statement(t("Connection", "连接")));
      expect(open.html).toContain('class="connection-details"');
      expect(open.html).not.toContain("status-latency");
      expect(open.html.match(/<button/g)).toHaveLength(1);
      expect(open.html).toContain(`>${t("Refresh", "刷新")}</button>`);
      expect(refresh).not.toHaveBeenCalled();
      open.button?.();
      expect(refresh).toHaveBeenCalledTimes(1);
      refresh.mockClear();
    }
    // A stopped service whose project read failed is a diagnosed problem, not
    // a quiet stop: the disclosure states the cause, says Send can prepare the
    // service, and offers the one read retry.
    const failedStop = await item({
      phase: "stopped",
      projectError: "timeout",
    });
    expect(failedStop.html).toMatch(
      /^<details class="workspace-connection"><summary aria-label="[^"]*">/,
    );
    expect(failedStop.html).toContain(statement(t("Connection", "连接")));
    expect(failedStop.html).toContain(
      `<p>${t("Ready to prepare execution", "可按需准备执行服务")}</p>`,
    );
    expect(failedStop.html).toContain(t("Project observation: ", "项目观察："));
    expect(failedStop.html).toContain("timeout");
    expect(failedStop.html).not.toMatch(/status-latency|status-dot ok/);
    expect(failedStop.html.match(/<button/g)).toHaveLength(1);
    expect(failedStop.html).toContain(`>${t("Refresh", "刷新")}</button>`);
    expect(refresh).not.toHaveBeenCalled();
    failedStop.button?.();
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockClear();

    // Refused: no disclosure and no latency, whichever way back.
    const storage = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    });
    vi.stubGlobal(
      "location",
      new URL(`http://127.0.0.1:43210/app?project=${PROJECT}#chat=session-A`),
    );
    const refused = `${dot("error")}${statement(t("Sign-in required", "需要重新登录"))}`;
    // Forbidden: a new key cannot repair it, so the way back is the button.
    const forbidden = await item({
      phase: "chat",
      viewerError: "forbidden",
    });
    expect(forbidden.html).toMatch(
      /^<div class="workspace-connection"><span class="status-item status-conn"/,
    );
    expect(forbidden.html).toContain(`${refused}</span>`);
    expect(forbidden.html).not.toMatch(/status-latency|<details|<svg/);
    expect(forbidden.html.match(/<button/g)).toHaveLength(1);
    expect(forbidden.html).toContain(
      `>${t("Sign in again", "重新登录")}</button>`,
    );
    expect(forbidden.reload).not.toHaveBeenCalled();
    forbidden.button?.();
    expect(forbidden.reload).toHaveBeenCalledTimes(1);
    // Unauthenticated: the page returns by itself, once per refusal, keeping
    // this conversation for the way back. There is nothing to click.
    const denied = await item(
      { phase: "chat", viewerError: "unauthenticated" },
      2,
    );
    expect(denied.html).toContain(`${refused}</span></div>`);
    expect(denied.html).not.toMatch(/status-latency|<details|<svg|<button/);
    expect(denied.button).toBeUndefined();
    expect(denied.reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual([
      `?project=${PROJECT}`,
      "#chat=session-A",
    ]);
    // Right after a sign-in returned here, the button returns instead.
    storage.set(LOGIN_RETURN_AT, String(Date.now() - 1000));
    const guarded = await item({
      phase: "chat",
      viewerError: "unauthenticated",
    });
    expect(guarded.reload).not.toHaveBeenCalled();
    expect(guarded.html).toContain(
      `>${t("Sign in again", "重新登录")}</button>`,
    );
    guarded.button?.();
    expect(guarded.reload).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    // A stale marker no longer guards.
    storage.set(LOGIN_RETURN_AT, String(Date.now() - LOGIN_RETURN_FRESH_MS));
    const unguarded = await item({
      phase: "chat",
      viewerError: "unauthenticated",
    });
    expect(unguarded.reload).toHaveBeenCalledTimes(1);
    // With no conversation selected the entry alone is kept, and the entry's
    // restore marks the return just the same: the button stays then.
    vi.stubGlobal(
      "location",
      new URL(`http://127.0.0.1:43210/app?project=${PROJECT}`),
    );
    storage.delete("cadence:login-return");
    const entry = await item({
      phase: "chat",
      viewerError: "unauthenticated",
    });
    expect(entry.reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual([
      `?project=${PROJECT}`,
      null,
    ]);
    restoreLoginReturn();
    expect(loginReturnFresh()).toBe(true);
    const marked = await item({
      phase: "chat",
      viewerError: "unauthenticated",
    });
    expect(marked.reload).not.toHaveBeenCalled();
    expect(marked.html).toContain(
      `>${t("Sign in again", "重新登录")}</button>`,
    );
  },
);

it("disambiguates colliding project folder names by shortest unique suffix across POSIX and Windows paths", () => {
  expect(
    shortestUniqueFolderLabel("/work/cadence", [
      "/work/cadence",
      "/work/other",
    ]),
  ).toEqual({ prefix: "", name: "cadence", separator: "/" });
  expect(
    shortestUniqueFolderLabel("/work/a/foo/app", [
      "/work/a/foo/app",
      "/work/b/foo/app",
    ]),
  ).toEqual({ prefix: "a/foo", name: "app", separator: "/" });
  expect(
    shortestUniqueFolderLabel("C:\\work\\alpha\\web", [
      "C:\\work\\alpha\\web",
      "c:\\work\\beta\\WEB",
    ]),
  ).toEqual({ prefix: "alpha", name: "web", separator: "\\" });
  expect(shortestUniqueFolderLabel("C:\\Work\\App", ["c:\\work\\app"])).toEqual(
    { prefix: "", name: "App", separator: "\\" },
  );
  expect(splitParentAndName("C:\\app")).toEqual({
    parent: "C:\\",
    name: "app",
    separator: "\\",
  });
  expect(splitParentAndName("/home/abel/cadence")).toEqual({
    parent: "/home/abel",
    name: "cadence",
    separator: "/",
  });

  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <WorkingFolderButton
        path="/work/a/web"
        knownPaths={["/work/a/web", "/work/b/web"]}
        onClick={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain('<span class="status-cwd-prefix">a/</span>');
  expect(html).toContain("<span>web</span></button>");
});
