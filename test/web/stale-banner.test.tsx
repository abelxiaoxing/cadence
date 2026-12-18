// The actual App, footer and child props under controlled observations. SSR and
// retained hook cells exercise transitions and callbacks, not React DOM/layout.
import {
  Children,
  type ComponentProps,
  type EffectCallback,
  isValidElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type {
  ProjectObservation,
  WorkbenchEntry,
} from "../../src/service/contracts/gateway.ts";
import {
  type CadenceConversation,
  type ChatAttempt,
  PROJECT_ASSOCIATION_HEADER,
  type WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { LIMITS, publicError } from "../../src/service-contract.ts";
import { HISTORY_CSRF_HEADER } from "../../src/service-wire.ts";
import { App } from "../../web/src/App";
import {
  LazyProjectPicker,
  LazyWorkflowAgentView,
} from "../../web/src/app/lazy-views";

beforeAll(async () => {
  await Promise.all([
    LazyProjectPicker.preload(),
    LazyWorkflowAgentView.preload(),
  ]);
});

import { browserClient } from "../../web/src/client/browser";
import { SEND_PREPARATION_MS } from "../../web/src/client/conversation-send";
import { LAST_PROJECT_STORAGE_KEY } from "../../web/src/client/last-project";
import {
  ObservationAccess,
  type ViewerState,
} from "../../web/src/client/observer";
import {
  LOGIN_RETURN_AT,
  LOGIN_RETURN_FRESH_MS,
  loginReturnFresh,
  restoreLoginReturn,
} from "../../web/src/client/project-route";
import { recordedTurn } from "../../web/src/client/turn-source";
import type { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import { FolderSetup } from "../../web/src/components/workspace/FolderSetup";
import type { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { currentToasts } from "../../web/src/layout/toasts";
import { Workbench } from "../../web/src/Workbench";
import { plan } from "../helpers/workflow-plan.ts";
import { context, coverage, hash, id } from "./fixtures";

const viewer: ViewerState = {
  readCurrent: false,
  actions: false,
  attached: false,
  transportStatus: "closed",
  attachmentVersion: 0,
};
const execution = {
  value: undefined as ProjectObservation | undefined,
  error: undefined as string | undefined,
  fresh: true,
  association: "unknown" as "associated" | "unassociated" | "unknown",
};
let readProjectHeader = false,
  liveViewer = false,
  liveChat = false,
  readTaskHistory = false;
const reads = {
  project: vi.fn(),
  viewer: vi.fn(),
  reconnect: vi.fn(() => 7),
  whenReady: vi.fn<() => Promise<void>>(),
  prepared: vi.fn(),
  observe: vi.fn(),
};
vi.mock("../../web/src/client/use-project-observation", async (original) => {
  const actual =
    await original<
      typeof import("../../web/src/client/use-project-observation")
    >();
  return {
    ...actual,
    useProjectObservation: (
      ...args: Parameters<typeof actual.useProjectObservation>
    ) => {
      if (readProjectHeader)
        return retain(projectCells, () =>
          actual.useProjectObservation(...args),
        );
      return {
        ...execution,
        readiness: actual.projectReadiness(
          execution.value,
          execution.error,
          execution.fresh,
        ),
        refresh: reads.project,
        prepared: reads.prepared,
      };
    },
  };
});
vi.mock("../../web/src/client/use-workspace", async (original) => {
  const real =
    await original<typeof import("../../web/src/client/use-workspace")>();
  return {
    useWorkspace: (...args: Parameters<typeof real.useWorkspace>) => {
      if (liveViewer)
        return retain(workspaceCells, () => real.useWorkspace(...args));
      reads.observe(...args);
      return {
        ...viewer,
        refresh: reads.viewer,
        reconnect: reads.reconnect,
        whenReady: reads.whenReady,
      };
    },
  };
});

// In the browse-only cases, run the real bootstrap and the actual sidebar /
// transcript page reads. The rest of the child tree is still ordinary SSR.
vi.mock(
  "../../web/src/client/use-retained-task-workspace",
  async (original) => {
    const actual =
      await original<
        typeof import("../../web/src/client/use-retained-task-workspace")
      >();
    return {
      useRetainedTaskWorkspace: (
        ...args: Parameters<typeof actual.useRetainedTaskWorkspace>
      ) =>
        retain(readTaskHistory ? retainedCells : undefined, () =>
          actual.useRetainedTaskWorkspace(...args),
        ),
    };
  },
);
vi.mock("../../web/src/history/use-page", async (original) => {
  const actual =
    await original<typeof import("../../web/src/history/use-page")>();
  return {
    usePage: (...args: Parameters<typeof actual.usePage>) => {
      const reader = args[1]?.reader;
      const cells =
        readTaskHistory &&
        (reader === "tasks" || reader === "messages" || reader === "runs")
          ? pageCells[reader]
          : undefined;
      return retain(cells, () => actual.usePage(...args));
    },
  };
});

// Feed the three actual workflow surfaces one retained run. Capture only
// their rendered HTML button props so we can also invoke a retired handler.
let workflow: WorkflowRun | undefined;
let projectRoster:
  | Extract<WorkbenchResult, { kind: "workflow-active" }>
  | undefined;
type StopSurface = "line" | "sidebar" | "card";
type StopButton = { disabled: boolean; onClick(): void };
const stopButtons = new Map<StopSurface, StopButton>();
const controls = new Map<string, StopButton>();
let submit: (() => void) | undefined;
let typeDraft: ((value: string) => void) | undefined;
let refreshConversation: (() => void) | undefined;
vi.mock("react/jsx-dev-runtime", async (original) => {
  const actual = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof actual.jsxDEV = (...args) => {
    const el = actual.jsxDEV(...args);
    if (
      (readTaskHistory || liveChat || liveViewer) &&
      el.type === "button" &&
      isValidElement<ComponentProps<"button">>(el)
    ) {
      const label =
        el.props["aria-label"] ??
        Children.toArray(el.props.children).find((c) => typeof c === "string");
      // The footer's identically named Refresh button has its own capture.
      if (typeof label === "string" && active !== footerCells)
        controls.set(label, el.props as StopButton);
    }
    if (
      liveChat &&
      el.type === "textarea" &&
      isValidElement<{
        "aria-label": string;
        onInput(event: {
          nativeEvent: { inputType: string; data: string };
          currentTarget: { value: string; selectionStart: number };
        }): void;
      }>(el) &&
      el.props["aria-label"] === "Message"
    )
      typeDraft = (value) =>
        el.props.onInput({
          nativeEvent: { inputType: "insertText", data: value },
          currentTarget: { value, selectionStart: value.length },
        });
    if (
      liveChat &&
      el.type === "form" &&
      isValidElement<{
        className: string;
        onSubmit(event: { preventDefault(): void }): void;
      }>(el) &&
      el.props.className === "chat-composer"
    )
      submit = () => el.props.onSubmit({ preventDefault() {} });
    if (
      workflow &&
      el.type === "button" &&
      isValidElement<ComponentProps<"button">>(el)
    ) {
      const label = "Cancel workflow — request stop";
      const props = el.props;
      const surface =
        props["aria-label"] === label
          ? "line"
          : Children.toArray(props.children).includes(label)
            ? props.className === "danger"
              ? "card"
              : "sidebar"
            : undefined;
      if (surface) stopButtons.set(surface, props as StopButton);
    }
    return el;
  };
  return { ...actual, jsxDEV };
});
vi.mock("../../web/src/client/use-workbench", async (original) => {
  const real =
    await original<typeof import("../../web/src/client/use-workbench")>();
  return {
    ...real,
    useWorkbench: (...args: Parameters<typeof real.useWorkbench>) => {
      const read = real.useWorkbench(...args);
      if (projectRoster && args[1]?.kind === "workflow-active")
        return { ...read, value: projectRoster };
      if (workflow && args[1]?.kind === "workflow-active")
        return {
          ...read,
          value: { kind: "workflow-active", runs: [workflow], links: [] },
        };
      if (
        workflow &&
        args[1]?.kind === "workflow" &&
        args[1].id === workflow.id
      )
        return {
          ...read,
          value: { kind: "workflow", response: { type: "run", run: workflow } },
        };
      return read;
    },
  };
});
vi.mock("../../web/src/client/use-workflow-runs", async (original) => {
  const real =
    await original<typeof import("../../web/src/client/use-workflow-runs")>();
  return {
    ...real,
    useWorkflowRuns: (...args: Parameters<typeof real.useWorkflowRuns>) => {
      const view = real.useWorkflowRuns(...args);
      return workflow && !liveChat
        ? { ...view, runs: new Map([[workflow.id, workflow]]) }
        : view;
    },
  };
});
vi.mock("../../web/src/client/use-conversation", async (original) => {
  const real =
    await original<typeof import("../../web/src/client/use-conversation")>();
  return {
    ...real,
    useConversation: (...args: Parameters<typeof real.useConversation>) => {
      const view = real.useConversation(...args);
      if (liveChat) refreshConversation = view.refresh;
      return workflow
        ? {
            ...view,
            runs: [workflow.id],
            count: 1,
            turns: [
              {
                ordinal: 0,
                ...recordedTurn({
                  id: chat,
                  epoch,
                  status: "completed",
                  notice: "",
                  omitted: { thinking: false, media: false, other: false },
                  items: [],
                }),
              },
            ],
          }
        : view;
    },
  };
});

const epoch = id(),
  task = id(),
  chat = id(),
  workspaceId = id(),
  storeId = id();
const observed = (status: ProjectObservation["status"] = "running") => {
  execution.value = {
    kind: "project-observation",
    epoch: status === "running" ? epoch : null,
    workspaceId,
    status,
  };
  execution.association = "associated";
};
let allocation: AbortController | undefined;
function retireViewer() {
  allocation?.abort();
  allocation = undefined;
  Object.assign(viewer, { attached: false, allocationSignal: undefined });
}
function attachViewer() {
  retireViewer();
  allocation = new AbortController();
  Object.assign(viewer, {
    epoch,
    attached: true,
    allocationSignal: allocation.signal,
    attachmentVersion: viewer.attachmentVersion + 1,
  });
}
function ready() {
  if (!viewer.attached) attachViewer();
  viewer.readCurrent = true;
  viewer.actions = true;
  viewer.transportStatus = "current";
  viewer.workspace = {
    workspaceId,
    epoch,
    storeId,
    committedSeq: "1",
    rootLabel: "fixture",
    models: [],
    context: { status: "available", version: context() },
  };
}
function taskData(committedSeq = "1") {
  const scope = { kind: "task", id: task } as const;
  viewer.observation = {
    connection: "current",
    lastObservedMs: 1,
    snapshot: {
      protocol: 1,
      storeId,
      scope,
      epoch,
      committedSeq,
      runs: [],
      context: { status: "available", version: context() },
      horizon: {
        policy: "active-and-recent",
        historicalRuns: {
          reader: "runs",
          storeId,
          scope,
          snapshotSeq: committedSeq,
          after: null,
          limit: 50,
        },
      },
    },
  };
}

// Retain App's refs/state, its disclosure timer, and (in the header test)
// the real project hook's controlled GET. All other children use ordinary SSR.
let active: unknown[] | undefined,
  index = 0;
const pageCells: Record<"tasks" | "messages" | "runs", unknown[]> = {
  tasks: [],
  messages: [],
  runs: [],
};
const chatCells: unknown[] = [];
// The interleaving cases keep this same visible conversation mounted while
// either source can complete. A fresh SSR ref each frame would miss the event.
let feedbackCells: { ordinary: unknown[] } | undefined;
vi.mock("../../web/src/components/workspace/ChatWelcome", async (original) => {
  const real =
    await original<
      typeof import("../../web/src/components/workspace/ChatWelcome")
    >();
  return {
    ...real,
    OrdinarySendFeedback: (
      props: ComponentProps<typeof real.OrdinarySendFeedback>,
    ) =>
      retain(feedbackCells?.ordinary, () => real.OrdinarySendFeedback(props)),
  };
});
const retainedCells: unknown[] = [];
const appCells: unknown[] = [],
  workbenchCells: unknown[] = [],
  workspaceCells: unknown[] = [],
  projectCells: unknown[] = [],
  footerCells: unknown[] = [];
function retain<T>(cells: unknown[] | undefined, render: () => T): T {
  const parent = active,
    outer = index;
  active = cells;
  index = 0;
  try {
    return render();
  } finally {
    active = parent;
    index = outer;
  }
}
const effects = new Map<object, EffectCallback>(),
  cleanups = new Map<object, () => void>();
function schedule(
  cells: unknown[],
  effect: EffectCallback,
  deps?: readonly unknown[],
) {
  const at = index++;
  const prior = cells[at] as
    | { key: object; deps?: readonly unknown[] }
    | undefined;
  if (!prior || !deps || deps.some((v, i) => prior.deps?.[i] !== v)) {
    const key = prior?.key ?? {};
    effects.set(key, effect);
    cells[at] = { deps, key };
  }
}
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    useSyncExternalStore(
      ...[subscribe, snapshot, server]: Parameters<
        typeof real.useSyncExternalStore
      >
    ) {
      // Render the browser toast stack, not its intentionally empty SSR snapshot.
      return real.useSyncExternalStore(
        subscribe,
        snapshot,
        liveChat && snapshot === currentToasts ? snapshot : server,
      );
    },
    useRef(initial: unknown) {
      const ref = real.useRef(initial);
      if (!active) return ref;
      const at = index++;
      active[at] ??= ref;
      return active[at];
    },
    useState(initial: unknown) {
      const result = real.useState(initial);
      if (!active) return result;
      const cells = active,
        at = index++;
      if (!(at in cells)) cells[at] = result[0];
      return [
        cells[at],
        (value: unknown) => {
          cells[at] = typeof value === "function" ? value(cells[at]) : value;
        },
      ];
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]) {
      const value = real.useMemo(factory, deps);
      if (
        active !== workspaceCells &&
        active !== retainedCells &&
        active !== chatCells &&
        active !== appCells
      )
        return value;
      const at = index++;
      const previous = active[at] as
        | { value: T; deps: readonly unknown[] }
        | undefined;
      if (previous && deps.every((d, i) => Object.is(d, previous.deps[i])))
        return previous.value;
      active[at] = { value, deps };
      return value;
    },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const callback = real.useCallback(fn as () => void, deps);
      if (
        active !== workbenchCells &&
        active !== chatCells &&
        active !== appCells
      )
        return callback;
      const at = index++;
      const prior = active[at] as
        | { fn: unknown; deps: readonly unknown[] }
        | undefined;
      if (prior && deps.every((d, i) => d === prior.deps[i])) return prior.fn;
      active[at] = { fn, deps };
      return fn;
    },
    useLayoutEffect(effect: EffectCallback, deps?: readonly unknown[]) {
      real.useLayoutEffect(effect, deps);
      if (active === appCells || active === chatCells)
        schedule(active, effect, deps);
    },
    useEffect(effect: EffectCallback, deps?: readonly unknown[]) {
      real.useEffect(effect, deps);
      if (
        active !== chatCells &&
        active !== footerCells &&
        active !== projectCells &&
        active !== workspaceCells &&
        active !== workbenchCells &&
        active !== retainedCells &&
        !(active && Object.values(pageCells).includes(active))
      )
        return;
      schedule(active, effect, deps);
    },
  };
});
let chatProps: ComponentProps<typeof ChatWorkspace>,
  sidebar: ComponentProps<typeof TaskSidebar>;
vi.mock(
  "../../web/src/components/workspace/ChatWorkspace",
  async (original) => {
    const real =
      await original<
        typeof import("../../web/src/components/workspace/ChatWorkspace")
      >();
    return {
      ...real,
      ChatWorkspace: (props: typeof chatProps) => {
        chatProps = props;
        return liveChat ? (
          retain(chatCells, () => real.ChatWorkspace(props))
        ) : (
          <real.ChatWorkspace {...props} />
        );
      },
    };
  },
);
vi.mock("../../web/src/components/workspace/TaskSidebar", async (original) => {
  const real =
    await original<
      typeof import("../../web/src/components/workspace/TaskSidebar")
    >();
  return {
    ...real,
    TaskSidebar: (props: typeof sidebar) => {
      sidebar = props;
      return <real.TaskSidebar {...props} />;
    },
  };
});
let connectionAction: () => void;
/** The one footer control, when the connection item has one: a disclosure's
 * read retry or a refused sign-in's way back. */
function connectionButton(node: ReactNode): { onClick(): void } | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; onClick(): void }>(child))
      continue;
    if (child.type === "button") return child.props;
    const inner = connectionButton(child.props.children);
    if (inner) return inner;
  }
  return undefined;
}
vi.mock(
  "../../web/src/components/workspace/WorkspaceNotice",
  async (original) => {
    const real =
      await original<
        typeof import("../../web/src/components/workspace/WorkspaceNotice")
      >();
    return {
      ...real,
      WorkspaceConnection: (
        props: ComponentProps<typeof real.WorkspaceConnection>,
      ) => {
        const connection = retain(footerCells, () =>
          real.WorkspaceConnection(props),
        );
        // A quiet (ready, stopped), pending or automatically returning
        // connection has no control; its caller's read retry still exists.
        connectionAction =
          connectionButton(connection.props.children)?.onClick ??
          props.onRefresh;
        return connection;
      },
    };
  },
);
function RetainedApp(props: ComponentProps<typeof App>) {
  return retain(appCells, () => App(props));
}
const prepare = vi.fn<
  NonNullable<ComponentProps<typeof App>["onPrepareExecution"]>
>(async () => epoch);
function render(
  locale: "en" | "zh" = "en",
  options: {
    project?: boolean;
    selectedEpoch?: string;
    projectId?: string;
    access?: ObservationAccess;
    task?: boolean;
    api?: ReturnType<typeof browserClient>;
    location?: URL;
  } = {},
) {
  // A refused sign-in reloads window.location; a test that reaches it
  // asserts this spy, any other must never see it called.
  const location =
    options.location ??
    new URL(
      `http://127.0.0.1:43210/app#${options.task ? `task=${task}` : `chat=${chat}`}`,
    );
  const page = location as URL & { reload?: ReturnType<typeof vi.fn> };
  page.reload ??= vi.fn();
  // project-route reads the bare `location`; keep it the same page.
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", { location });
  const html = renderToStaticMarkup(
    <LocaleProvider initial={locale}>
      <RetainedApp
        api={options.api}
        projectAccess={options.access}
        onOpenService={() => {}}
        project={
          options.project
            ? {
                id: options.projectId ?? hash,
                path: "/fixture",
                cwd: "/fixture",
                epoch: options.selectedEpoch ?? epoch,
              }
            : undefined
        }
        onPrepareExecution={options.project ? prepare : undefined}
      />
    </LocaleProvider>,
  );
  commitEffects();
  return connectionMarkup(html);
}
function commitEffects() {
  for (const [cells, effect] of effects) {
    cleanups.get(cells)?.();
    cleanups.delete(cells);
    const result = effect();
    if (typeof result === "function") cleanups.set(cells, result);
  }
  effects.clear();
}
function connectionMarkup(html: string) {
  const top = html.slice(
    html.indexOf("</header>"),
    html.indexOf('class="layout"'),
  );
  const footer = html.slice(html.indexOf('<footer class="statusbar">'));
  expect(top).not.toMatch(
    /workspace-notice|workspace-connection|Latest state unavailable|当前无法获取最新状态|Started work may still|已开始的工作可能仍在/,
  );
  expect(html.match(/class="workspace-connection"/g)).toHaveLength(1);
  const transcript = html.split('class="chat-workspace"')[1];
  if (transcript?.includes('class="conversation-header"'))
    expect(transcript.split("</header>")[1]).toMatch(
      /^<div class="chat-messages-wrap">/,
    );
  // Exactly one form: the diagnostic disclosure (a diagnosed problem), the
  // named group of a quiet connection (ready, or the service stopped or not
  // started), or the same slot as a plain statement (pending, browse-only,
  // folder, or a refused sign-in with its inline way back).
  const disclosure = footer.match(
    /<details class="workspace-connection">(.*?)<\/details>/s,
  );
  const plain = disclosure
    ? undefined
    : footer.match(/<div class="workspace-connection"[^>]*>(.*?)<\/div>/s);
  const body = disclosure?.[1] ?? plain?.[1];
  expect(body).toBeDefined();
  const tag = disclosure
    ? `<summary ${disclosure[1].match(/<summary (.*?)>/s)?.[1]}>`
    : plain?.[0].slice(0, plain[0].indexOf(">") + 1);
  const details = disclosure?.[1];
  const summary = details
    ? (details.match(/<summary (.*?)<\/summary>/s)?.[1] ?? "")
    : (body ?? "");
  expect(summary).not.toMatch(
    /Connecting…|Updating state…|Last known state|Latest state unavailable|正在连接…|正在更新状态…|仅有上次读取的状态/,
  );
  expect(html).not.toContain('class="banner-notice recovery-notice"');
  return { html, top, footer, details, summary, tag };
}
/** A quiet connection: ready, or a service stopped or not started. Its dot
 * and the latency figure or its measuring label, nothing stated, nothing to
 * open, nothing to click. `dot` is the ready item's `ok`, or empty for a
 * positive stop, which never claims ok or error. */
function expectReady(
  view: ReturnType<typeof connectionMarkup>,
  placeholder: string,
  ariaLabel: string,
  dot = "ok",
) {
  expect(view.details).toBeUndefined();
  expect(view.tag).toMatch(
    new RegExp(
      `^<div class="workspace-connection" role="group" aria-label="${ariaLabel}">$`,
    ),
  );
  expect(view.summary).toMatch(
    new RegExp(
      `^<span class="status-item status-conn" title="[^"]*"><span class="status-dot ${dot}" aria-hidden="true"></span><span class="bar-item-text" role="status"></span>`,
    ),
  );
  expect(view.summary).toContain(
    `<span class="status-latency">${placeholder}</span>`,
  );
  expect(view.summary).not.toMatch(/<svg|<button/);
}
/** The ready item as the App renders it: no latency sample, so the measuring
 * label fills the figure slot. */
function readyItem(
  locale: "en" | "zh",
  view: ReturnType<typeof connectionMarkup>,
) {
  expectReady(
    view,
    locale === "zh" ? "正在测量延迟" : "Measuring latency",
    locale === "zh" ? "连接状态：已连接" : "Connection status: Connected",
  );
}
/** A connection that only states its phase: the text, no disclosure, no
 * control. A latency figure may follow, as it did inside the summary. */
function expectStatement(
  view: ReturnType<typeof connectionMarkup>,
  text: string,
) {
  expect(view.details).toBeUndefined();
  expect(view.summary).toContain(`role="status">${text}</span>`);
  expect(view.summary).not.toMatch(/<svg|<button/);
}
afterEach(() => {
  workflow = undefined;
  projectRoster = undefined;
  controls.clear();
  typeDraft = submit = refreshConversation = undefined;
  feedbackCells = undefined;
  stopButtons.clear();
  for (const cleanup of cleanups.values()) cleanup();
  effects.clear();
  cleanups.clear();
  workspaceCells.length =
    workbenchCells.length =
    appCells.length =
    footerCells.length =
    projectCells.length =
      0;
  for (const cells of [retainedCells, ...Object.values(pageCells)])
    cells.length = 0;
  chatCells.length = 0;
  liveChat = readTaskHistory = readProjectHeader = liveViewer = false;
  execution.value = undefined;
  execution.error = undefined;
  execution.fresh = true;
  execution.association = "unknown";
  retireViewer();
  Object.assign(viewer, {
    epoch: undefined,
    workspace: undefined,
    error: undefined,
    observation: undefined,
    activeRuns: undefined,
    readCurrent: false,
    actions: false,
    transportStatus: "closed",
    attachmentVersion: 0,
  });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
for (const locale of ["en", "zh"] as const) {
  const zh = locale === "zh";
  const readyView = (view: ReturnType<typeof connectionMarkup>) =>
    readyItem(locale, view);
  it.each([
    ["stopped", "Execution stopped", "执行服务已停止"],
    ["not-started", "Execution not started", "执行服务尚未启动"],
  ] as const)(
    `${locale}: positive %s in the footer is as quiet as ready; folder and model picker remain usable`,
    (status, en, cn) => {
      observed(status);
      const view = render(locale, { project: true });
      const { html, footer, summary } = view;
      // A positive stop is not a problem to open or act on: like a ready
      // connection, the item is its plain dot and the measuring label, named
      // for assistive technology alone (never the ok or error dot).
      expectReady(
        view,
        zh ? "正在测量延迟" : "Measuring latency",
        zh ? `连接状态：${cn}` : `Connection status: ${en}`,
        "",
      );
      expect(summary).not.toMatch(/status-dot (ok|error)/);
      // The footer of a new conversation on this project states no service
      // phase, no reply clock it cannot read, and no context or cache item
      // without a value: no dash stands in for one.
      const bar = footer.slice(0, footer.indexOf("</footer>"));
      // Visible text only: the accessible name is the one place that states
      // the stop.
      const visible = bar.replaceAll(/ aria-label="[^"]*"/g, "");
      for (const text of [
        en,
        cn,
        zh
          ? "当前无法读取会话运行状态。"
          : "Conversation activity unavailable.",
        "—",
      ])
        expect(visible, text).not.toContain(text);
      expect(bar).not.toMatch(/status-ctx|status-cache/);
      expect(bar).not.toContain(
        zh ? "可按需准备执行服务" : "Ready to prepare execution",
      );
      expect(html.match(/class="status-cwd"/g)).toHaveLength(1);
      expect(footer).toMatch(
        /class="statusbar-right".*class="status-cwd" title="\/fixture"/,
      );
      const conversation = html.slice(
        html.indexOf('class="chat-workspace"'),
        html.indexOf("</main>"),
      );
      expect(conversation).toContain('class="conversation-header"');
      expect(conversation).not.toMatch(/conversation-cwd|\/fixture/);
      expect(footer).toContain("<span>fixture</span>");
      expect(footer).toContain(
        zh ? 'aria-label="切换工作目录"' : 'aria-label="Switch working folder"',
      );
      expect(html).toContain(zh ? "选择模型" : "Choose a model");
      expect(reads.observe.mock.lastCall?.[2]).toBe(false);
    },
  );
  it(`${locale}: initial load, healthy viewer, model refresh, failed read and recovery keep the same connection item`, () => {
    const options = { project: true };
    const connection = zh ? "连接" : "Connection";
    expectStatement(render(locale, options), connection);
    observed();
    expectStatement(render(locale, options), connection);
    expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([
      null,
      true,
      epoch,
    ]);
    ready();
    readyView(render(locale, options));
    expect(chatProps.actionsReady).toBe(true);
    // Switching a conversation model stays local to ConversationContexts and
    // must not tear down project/viewer readiness or flash Connection.
    chatProps.onModelChanged?.();
    expect(reads.project).not.toHaveBeenCalled();
    expect(reads.viewer).not.toHaveBeenCalled();
    readyView(render(locale, options));
    expect(chatProps.actionsReady).toBe(true);
    // An explicit refresh still checks both project and viewer observations.
    connectionAction();
    expect(reads.project).toHaveBeenCalledTimes(1);
    expect(reads.viewer).toHaveBeenCalledTimes(1);
    execution.fresh = false;
    expectStatement(render(locale, options), connection);
    expect(chatProps.actionsReady).toBe(false);
    expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([
      null,
      true,
      epoch,
    ]);
    execution.error = "timeout";
    const failed = render(locale, options);
    expect(failed.summary).toContain(connection);
    expect(failed.details).toContain("timeout");
    connectionAction();
    expect(reads.project).toHaveBeenCalledTimes(2);
    expect(reads.viewer).toHaveBeenCalledTimes(2);
    expect(prepare).not.toHaveBeenCalled();
    expect(reads.reconnect).not.toHaveBeenCalled();
    execution.error = undefined;
    expect(render(locale, options).details).toContain("timeout");
    execution.fresh = true;
    viewer.readCurrent = false; // the project has replied; this viewer has not
    // Not ready yet: the retained problem stays disclosed until this viewer is current.
    expect(render(locale, options).details).toContain("timeout");
    expect(chatProps.actionsReady).toBe(false);
    expect(chatProps.modelAvailability.status).not.toBe("ready");
    viewer.readCurrent = true;
    readyView(render(locale, options));
    expect(chatProps.actionsReady).toBe(true);
  });
  it(`${locale}: readonly task resync stays updating after the HTTP snapshot, until live evidence arrives`, () => {
    observed();
    ready();
    taskData();
    const options = { project: true, task: true };
    const updating = zh ? "连接" : "Connection";
    readyView(render(locale, options));

    // A resync frame marks the transport stale, without a socket error.
    viewer.transportStatus = "stale";
    viewer.actions = false;
    const resync = render(locale, options);
    const reason = zh
      ? "当前连接暂不能重命名或归档对话。"
      : "Renaming and archiving are unavailable on this connection.";
    expectStatement(resync, updating);
    // The reason stays with the controls it disables, not in the footer.
    expect(sidebar.actionsUnavailable).toBe(reason);
    expect(resync.footer).not.toContain(reason);

    // A new HTTP snapshot makes the projection current, not the transport.
    taskData("2");
    expectStatement(render(locale, options), updating);
    expect(sidebar.snapshot).toBe("2");
    expect(sidebar.actionsUnavailable).toBeTruthy();

    // Observer accepted a matching live frame for this subscription.
    viewer.transportStatus = "current";
    viewer.actions = true;
    readyView(render(locale, options));
    expect(sidebar.actionsUnavailable).toBe("");
  });
  const signIn = zh ? "需要重新登录" : "Sign-in required";
  const again = zh ? ">重新登录</button>" : ">Sign in again</button>";
  const observe = zh ? ">刷新</button>" : ">Refresh</button>";
  /** A refused sign-in is a statement: no disclosure, no latency, no retry. */
  function expectRefused(view: ReturnType<typeof connectionMarkup>) {
    expect(view.details).toBeUndefined();
    expect(view.summary).toContain(`role="status">${signIn}</span>`);
    expect(view.summary).not.toMatch(/status-latency|<svg/);
    expect(view.footer).not.toContain(observe);
  }
  const reloadOf = (location: URL) =>
    vi.mocked((location as URL & { reload: () => void }).reload);
  it.each(["project", "viewer"] as const)(
    `${locale}: a %s access refusal returns to sign-in instead of retrying a read`,
    async (source) => {
      observed();
      ready();
      const access = new ObservationAccess();
      const location = new URL(`http://127.0.0.1:43210/app#chat=${chat}`);
      const storage = new Map<string, string>();
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      });
      const options = { project: true, access, location };
      render(locale, options);
      const oldRefresh = connectionAction;
      const oldPrepare = chatProps.prepareForSend;
      const code = source === "project" ? "unauthenticated" : "forbidden";
      access.refuse(source, code);
      if (source === "project") execution.error = code;
      const result = render(locale, options);
      expectRefused(result);
      const reload = reloadOf(location);
      if (source === "project") {
        // A missing key needs no choice: the page returns at once, once.
        expect(reload).toHaveBeenCalledTimes(1);
        expect(result.summary).not.toContain("<button");
        render(locale, options); // a later frame does not return again
        expect(reload).toHaveBeenCalledTimes(1);
      } else {
        // A new key cannot repair a forbidden page: the way back is a button.
        expect(reload).not.toHaveBeenCalled();
        expect(result.summary).toContain(again);
        connectionAction();
        expect(reload).toHaveBeenCalledTimes(1);
      }
      // Either way this entry's conversation is kept for the way back.
      expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual(
        ["", `#chat=${chat}`],
      );
      expect(reads.project).not.toHaveBeenCalled();
      expect(reads.viewer).not.toHaveBeenCalled();
      expect(chatProps.actionsReady).toBe(false);
      expect(chatProps.enabled).toBe(false);
      expect(chatProps.prepareForSend).toBeUndefined();
      expect(chatProps.prepareForPlan).toBeUndefined();
      oldRefresh();
      await expect(oldPrepare?.(new AbortController().signal)).rejects.toThrow(
        code,
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(reads.project).not.toHaveBeenCalled();
      expect(reads.viewer).not.toHaveBeenCalled();
      // Even if the project GET then observes a replacement owner, it did
      // not authenticate this page again. No new viewer is permitted.
      viewer.error = execution.error = undefined;
      observed();
      if (execution.value) execution.value.epoch = id();
      expectRefused(render(locale, { ...options, selectedEpoch: id() }));
      expect(reload).toHaveBeenCalledTimes(1);
      expect(reads.observe.mock.lastCall?.[2]).toBe(false);
      expect(result.html).toContain(
        zh ? 'aria-label="Cadence 服务"' : 'aria-label="Cadence service"',
      );
    },
  );
  it.each([1_000, LOGIN_RETURN_FRESH_MS + 1_000])(
    `${locale}: an unauthenticated refusal %sms after a sign-in return offers the button inside the loop window, and returns by itself outside it`,
    (age) => {
      observed();
      ready();
      const access = new ObservationAccess();
      const location = new URL(`http://127.0.0.1:43210/app#chat=${chat}`);
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) =>
          key === LOGIN_RETURN_AT ? String(Date.now() - age) : null,
        setItem: vi.fn(),
        removeItem: vi.fn(),
      });
      const options = { project: true, access, location };
      render(locale, options);
      access.refuse("viewer", "unauthenticated");
      const result = render(locale, options);
      expectRefused(result);
      const reload = reloadOf(location);
      if (age < LOGIN_RETURN_FRESH_MS) {
        expect(reload).not.toHaveBeenCalled();
        expect(result.summary).toContain(again);
        connectionAction();
      } else expect(result.summary).not.toContain("<button");
      expect(reload).toHaveBeenCalledTimes(1);
      expect(reads.project).not.toHaveBeenCalled();
      expect(reads.viewer).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["a project", `http://127.0.0.1:43210/app?project=${hash}`],
    ["no project", "http://127.0.0.1:43210/app"],
  ])(
    `${locale}: a sign-in return to an entry with no conversation selected (%s) is marked too: a refusal right after it keeps the button, and one outside the window returns once keeping only the entry`,
    (_kind, entry) => {
      observed();
      ready();
      const access = new ObservationAccess();
      const location = new URL(entry);
      const storage = new Map<string, string>();
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      });
      vi.stubGlobal("history", { replaceState: vi.fn(), state: null });
      const options = { project: true, access, location };
      const kept = [location.search, null];
      render(locale, options);
      access.refuse("viewer", "unauthenticated");
      // A first refusal returns by itself, keeping the entry alone.
      expectRefused(render(locale, options));
      const reload = reloadOf(location);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual(
        kept,
      );
      // The way back (main.tsx) restores nothing, and still marks it.
      restoreLoginReturn();
      expect(history.replaceState).not.toHaveBeenCalled();
      expect(storage.has("cadence:login-return")).toBe(false);
      expect(loginReturnFresh()).toBe(true);
      const guarded = render(locale, options);
      expectRefused(guarded);
      expect(guarded.summary).toContain(again);
      expect(reload).toHaveBeenCalledTimes(1);
      connectionAction();
      expect(reload).toHaveBeenCalledTimes(2);
      expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual(
        kept,
      );
      // Outside the window the page returns once more, keeping only the
      // entry; there is nothing to click.
      storage.set(LOGIN_RETURN_AT, String(Date.now() - LOGIN_RETURN_FRESH_MS));
      const outside = render(locale, options);
      expectRefused(outside);
      expect(outside.summary).not.toContain("<button");
      expect(reload).toHaveBeenCalledTimes(3);
      expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual(
        kept,
      );
      expect(reads.project).not.toHaveBeenCalled();
      expect(reads.viewer).not.toHaveBeenCalled();
    },
  );
}
it("an independent owner is browse-only until explicit preparation; even a same-epoch handoff waits for the requested new viewer", async () => {
  observed();
  execution.association = "unassociated";
  const options = { project: true };
  expectStatement(render("en", options), "Browsing only");
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, false, null]);
  expect(chatProps.available).toBe(true);
  expect(chatProps.enabled).toBe(true);
  expect(chatProps.actionsReady).toBe(false);
  const oldPrepare = chatProps.prepareForSend;
  connectionAction();
  expect(reads.viewer).not.toHaveBeenCalled();
  await expect(oldPrepare?.(new AbortController().signal)).rejects.toThrow(
    "stale",
  );
  expect(prepare).not.toHaveBeenCalled();
  render("en", options);
  reads.prepared.mockImplementationOnce(() => {
    execution.association = "associated";
  });
  let release!: () => void;
  reads.whenReady.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const signal = new AbortController().signal;
  const pending = chatProps.prepareForSend?.(signal, {
    id: chat,
    cwd: "/fixture",
  });
  await Promise.resolve();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledWith(
    "send",
    signal,
    { id: chat, cwd: "/fixture" },
    undefined,
  );
  expect(reads.whenReady).toHaveBeenCalledWith(epoch, signal, 7);
  ready();
  expect(render("en", options).summary).toContain(">Connection<");
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, true, epoch]);
  expect(chatProps.actionsReady).toBe(false);
  expect(chatProps.canInterrupt).toBe(false);
  expect(sidebar.canCancel).toBe(false);
  release();
  await Promise.resolve();
  render("en", options); // commit the new viewer and claim its ticket
  await pending;
  expectReady(
    render("en", options),
    "Measuring latency",
    "Connection status: Connected",
  );
  expect(chatProps.actionsReady).toBe(true);
  expect(prepare).toHaveBeenCalledTimes(1);
});
it("does not infer association from even a remembered non-null entry epoch", () => {
  observed();
  execution.association = "unknown";
  const result = render("en", { project: true });
  expect(result.details).toContain("Viewer access not confirmed");
  expect(result.summary).not.toContain("Browsing only");
  expect(reads.observe.mock.lastCall?.[2]).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
});
it("a direct viewer reconnecting after a good read does not diagnose a history read failure", () => {
  ready();
  expectReady(render(), "Measuring latency", "Connection status: Connected");
  retireViewer();
  viewer.workspace = undefined;
  viewer.transportStatus = "closed";
  const result = render();
  expect(result.summary).toContain(">Connection<");
  expect(result.html).toContain("Reading conversation history…");
  expect(result.html).not.toContain("Conversation history could not be read");
  expect(chatProps.actionsReady).toBe(false);
});
it("neither a mismatched workspace nor the previous selected epoch supplies action or safety authority", () => {
  observed();
  ready();
  const options = { project: true };
  if (!viewer.workspace) throw new Error("fixture");
  viewer.workspace.workspaceId = id();
  // A wrong workspace is a diagnosed problem, never the ready item.
  expect(render("en", options).details).toContain("stale");
  expect(chatProps.actionsReady).toBe(false);
  expect(chatProps.canInterrupt).toBe(false);
  execution.fresh = false;
  render("en", options);
  expect(sidebar.canCancel).toBe(false);
  execution.fresh = true;
  viewer.workspace.workspaceId = workspaceId;
  expectReady(
    render("en", options),
    "Measuring latency",
    "Connection status: Connected",
  );
  // A new project selection arrives before its own read or effect cleanup.
  execution.fresh = false;
  render("en", { ...options, selectedEpoch: id() });
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, false, null]);
  expect(chatProps.actionsReady).toBe(false);
  expect(chatProps.canInterrupt).toBe(false);
  expect(sidebar.canCancel).toBe(false);
});
it("a task needs a matching snapshot AND live transport; quiet resync is not failure but a persistent wait remains diagnosable", () => {
  vi.useFakeTimers();
  ready();
  taskData();
  const options = { task: true, project: true };
  observed();
  expectReady(
    render("en", options),
    "Measuring latency",
    "Connection status: Connected",
  );
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([
    { kind: "task", id: task },
    true,
    epoch,
  ]);
  if (!viewer.observation) throw new Error("fixture");
  viewer.observation.connection = "resync";
  expect(render("en", options).summary).toContain(">Connection<");
  viewer.observation.connection = "stale";
  expect(render("en", options).summary).toContain(">Connection<");
  viewer.observation.connection = "current";
  viewer.observation.snapshot.scope.id = id();
  expect(render("en", options).summary).toContain(">Connection<");
  viewer.observation.snapshot.scope.id = task;
  viewer.observation.snapshot.epoch = id();
  expect(render("en", options).summary).toContain(">Connection<");
  viewer.observation.snapshot.epoch = epoch;
  viewer.transportStatus = "closed";
  expect(render("en", options).summary).toContain(">Connection<");
  vi.advanceTimersByTime(LIMITS.staleMs);
  // A quiet wait is still only a statement: the chains keep retrying by themselves.
  const delayed = render("en", options);
  expectStatement(delayed, "Connection");
  connectionAction();
  expect(prepare).not.toHaveBeenCalled();
  expect(reads.reconnect).not.toHaveBeenCalled();
  viewer.transportStatus = "stale";
  viewer.error = "socket-timeout";
  expect(render("en", options).details).toContain(
    "Viewer observation: No recent update from the task connection (socket-timeout).",
  );
  viewer.error = undefined;
  viewer.transportStatus = "current";
  expectReady(
    render("en", options),
    "Measuring latency",
    "Connection status: Connected",
  );
});
it.each(["stopped", "not-started", "running"] as const)(
  "retained %s after a failed project read is neither positive stop nor ready",
  (status) => {
    observed(status);
    execution.fresh = false;
    execution.error = "timeout";
    const { summary, details } = render("en", { project: true });
    expect(summary).toContain(">Connection<");
    expect(summary).not.toMatch(
      /status-dot ok|Execution (stopped|not started)|Chat ready/,
    );
    expect(details).not.toContain("Ready to prepare execution");
    expect(chatProps.actionsReady).toBe(false);
    expect(reads.observe.mock.lastCall?.[2]).toBe(false);
  },
);
it("the direct owner's first failure is visible without falsely claiming retained data", () => {
  viewer.error = "stale";
  const { details, summary, html } = render();
  expect(summary).toContain(">Connection<");
  expect(details).toContain(
    "Context changed; refresh before confirming a plan.",
  );
  expect(details).not.toMatch(
    /models\.json|systemctl|restart|Retained history is shown/,
  );
  expect(html).toContain("Conversation history could not be read");
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, true, null]);
});
it("the explicit workflow Cancel refusal stays visible independently of project and viewer diagnostics; recovery does not repeat it", async () => {
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:43210/app") });
  const api = browserClient();
  const command = vi
    .spyOn(api.client, "workbenchCommand")
    .mockResolvedValue({ kind: "error", error: publicError("conflict") });
  observed();
  ready();
  const options = { project: true, api };
  render("en", options);
  await sidebar.onCancelWorkflow?.({
    id: id(),
    epoch,
    goal: "fixture",
    phase: "implementing",
    status: "running",
    steps: [],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  });
  execution.error = "timeout";
  viewer.error = "stale";
  const failed = render("en", options);
  expect(failed.top).toContain('role="alert">conflict</p>');
  expect(failed.details).toContain("Project observation: timeout.");
  expect(failed.details).toContain("Viewer observation: stale.");
  connectionAction();
  execution.error = viewer.error = undefined;
  expectReady(
    render("en", options),
    "Measuring latency",
    "Connection status: Connected",
  );
  expect(command).toHaveBeenCalledTimes(1);
});

function activeWorkflow(): WorkflowRun {
  return {
    id: id(),
    epoch,
    execution: {
      cwd: "/fixture",
      checkoutRoot: "/fixture",
      model: null,
      version: {
        epoch,
        accessGeneration: 1,
        configRev: 1,
        catalogId: id(),
        conversation: { id: chat, cwd: "/fixture" },
      },
    },
    goal: "Retained workflow",
    phase: "implementing",
    status: "running",
    steps: [],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
}
it.each(["sidebar", "line", "card"] as const)(
  "the real %s workflow stop button and dispatch share the exact viewer, not history/WS freshness",
  async (surface) => {
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:43210/app"),
    });
    const api = browserClient(),
      access = new ObservationAccess();
    const command = vi
      .spyOn(api.client, "workbenchCommand")
      .mockResolvedValue({ kind: "error", error: publicError("conflict") });
    const options = { project: true, api, access };
    observed();
    ready();
    workflow = activeWorkflow();
    const draw = () => {
      stopButtons.clear();
      return render("en", options);
    };
    draw();
    sidebar.onWorkflow?.(workflow, null); // open the whole-run AgentView / Card
    const button = () => {
      draw();
      const stop = stopButtons.get(surface);
      if (!stop) throw Error(`missing ${surface} Stop`);
      return stop;
    };
    const original = button();
    expect(original.disabled).toBe(false);
    let finish!: () => void;
    reads.whenReady.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const handoff = chatProps.prepareForSend?.(new AbortController().signal);
    await Promise.resolve();
    original.onClick(); // before render, same epoch
    const waiting = button();
    expect(waiting.disabled).toBe(true);
    waiting.onClick();
    attachViewer();
    finish();
    await Promise.resolve();
    draw();
    await handoff;
    expect(button().disabled).toBe(false);
    original.onClick(); // cannot borrow the replacement
    waiting.onClick();
    workflow = { ...workflow, epoch: id() };
    const previousOwner = button();
    expect(previousOwner.disabled).toBe(true);
    previousOwner.onClick();
    workflow = { ...workflow, epoch };
    if (!viewer.workspace) throw Error("missing viewer workspace");
    viewer.workspace.workspaceId = id();
    const otherProject = button();
    expect(otherProject.disabled).toBe(true);
    otherProject.onClick();
    viewer.workspace.workspaceId = workspaceId;
    const beforeBrowse = button();
    execution.association = "unassociated";
    const browsing = draw();
    expect(browsing.summary).toContain("Browsing only");
    beforeBrowse.onClick();
    // The sidebar roster may depart; retained runs in the chat and detail still render.
    stopButtons.get(surface)?.onClick();
    if (surface !== "sidebar")
      expect(stopButtons.get(surface)?.disabled).toBe(true);
    execution.association = "associated";
    attachViewer();
    viewer.transportStatus = "stale";
    viewer.actions = false;
    viewer.error = "timeout";
    viewer.workspace = undefined;
    viewer.activeRuns = {
      status: "complete",
      runs: [],
      workspaceId,
      storeId,
      epoch,
    };
    const safety = button();
    expect(safety.disabled).toBe(false);
    expect(chatProps.actionsReady).toBe(false);
    expect(command).not.toHaveBeenCalled();
    safety.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(command).toHaveBeenCalledExactlyOnceWith({
      kind: "workflow-cancel",
      epoch,
      runId: workflow.id,
      commandId: expect.any(String),
    });
    connectionAction();
    ready();
    const recovered = button();
    expect(recovered.disabled).toBe(false);
    access.refuse("viewer", "unauthenticated");
    recovered.onClick(); // before render or effect cleanup
    expect(draw().summary).toContain("Sign-in required");
    original.onClick();
    expect(command).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledOnce(); // only the explicit handoff above
  },
);

it("a safety roster arriving before the workspace keeps its controls in navigation without pushing down the transcript", () => {
  attachViewer();
  viewer.activeRuns = {
    status: "complete",
    workspaceId,
    storeId,
    epoch,
    runs: [
      {
        taskId: task,
        operationId: id(),
        runId: id(),
        epoch,
        kind: "start",
        stage: "active",
      },
    ],
  };
  const { html, top } = render();
  expect(top).not.toContain("run-strip");
  expect(html).toContain('class="run-strip"');
  expect(html).toContain("Cancel run — request stop");
});

it("the selected project GET's actual association header reaches App; changing only the header changes viewer admission", async () => {
  vi.useFakeTimers();
  readProjectHeader = true;
  let association = "unassociated";
  const get = vi.fn(async () =>
    Response.json(
      { kind: "project-observation", status: "running", epoch, workspaceId },
      { headers: { [PROJECT_ASSOCIATION_HEADER]: association } },
    ),
  );
  vi.stubGlobal("fetch", get);
  const options = { project: true };
  render("en", options);
  await vi.advanceTimersByTimeAsync(0);
  expect(render("en", options).summary).toContain("Browsing only");
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, false, null]);
  expect(chatProps.available).toBe(true);
  expect(get).toHaveBeenCalledTimes(1);
  association = "associated";
  connectionAction();
  render("en", options);
  await vi.advanceTimersByTimeAsync(0);
  render("en", options);
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, true, epoch]);
  expect(get).toHaveBeenCalledTimes(2);
  expect(prepare).not.toHaveBeenCalled();

  association = "unassociated";
  connectionAction();
  render("en", options);
  await vi.advanceTimersByTimeAsync(0);
  expect(render("en", options).summary).toContain("Browsing only");
  // Authenticated confirmation is also real evidence. No session should be
  // needed to *begin* this preparation, nor a second GET to confirm its reply.
  const signal = new AbortController().signal;
  const handoff = chatProps.prepareForSend?.(signal);
  await flush();
  render("en", options);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(reads.whenReady).toHaveBeenCalledWith(epoch, signal, 7);
  expect(reads.observe.mock.lastCall?.slice(1, 4)).toEqual([null, true, epoch]);
  expect(chatProps.actionsReady).toBe(false); // viewer has not supplied data
  ready();
  render("en", options);
  await handoff;
});

// Retain the real Workbench effects and render its actual setup / selected App.
// Requests, history and clock below are controlled; this is not browser evidence.
const gatewayEntry = (project = true): WorkbenchEntry => ({
  kind: "workbench",
  home: "/home/fixture",
  epoch,
  csrf: id(),
  projects: project
    ? [{ id: hash, cwd: "/fixture", path: "/fixture", epoch }]
    : [],
  recoveries: [],
  build: {
    contractHash: hash,
    assets: { buildId: hash, sourceHash: hash, contractHash: hash },
  },
});
function entryView(searchHash: string, locale: "en" | "zh" = "en") {
  vi.useFakeTimers();
  const location = Object.assign(
    new URL(`http://127.0.0.1:43210/app${searchHash}`),
    { reload: vi.fn() },
  );
  const window = Object.assign(new EventTarget(), { location });
  vi.stubGlobal("window", window);
  vi.stubGlobal("location", location);
  const move = vi.fn((_state: unknown, _title: string, path: string) => {
    location.href = new URL(path, location).href;
  });
  vi.stubGlobal("history", {
    replaceState: move,
    pushState: move,
    state: null,
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === LAST_PROJECT_STORAGE_KEY ? hash : null),
    setItem: vi.fn(),
  });
  const calls: {
    url: string;
    init?: RequestInit;
    resolve: (res: Response) => void;
  }[] = [];
  vi.stubGlobal("sessionStorage", {
    getItem: () => null,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  let activityEpoch: string = epoch;
  let refuseActivity = false,
    activityReads = 0;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url === "/workbench/v1/activity" && !init?.method) {
      activityReads++;
      if (refuseActivity)
        return Promise.resolve(new Response("", { status: 403 }));
      return Promise.resolve(
        Response.json({
          kind: "activity-discovery",
          epoch: activityEpoch,
          observedAt: 1,
          completeness: "complete",
          unavailable: 0,
          projects: [],
        }),
      );
    }
    return new Promise<Response>((resolve) =>
      calls.push({ url, init, resolve }),
    );
  });
  let setup: ComponentProps<typeof FolderSetup> | undefined;
  let app: ComponentProps<typeof App> | undefined;
  function Screen() {
    const result = retain(workbenchCells, Workbench);
    const first =
      result.type === App ? result : Children.toArray(result.props.children)[0];
    setup =
      isValidElement<ComponentProps<typeof FolderSetup>>(first) &&
      first.type === FolderSetup
        ? first.props
        : undefined;
    app =
      isValidElement<ComponentProps<typeof App>>(first) && first.type === App
        ? first.props
        : undefined;
    return result;
  }
  const draw = () => {
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <Screen />
      </LocaleProvider>,
    );
    commitEffects();
    const view = connectionMarkup(html);
    expect(view.top).not.toContain("banner-notice");
    return { ...view, setup, app };
  };
  return {
    draw,
    calls,
    move,
    location,
    window,
    forbidActivity: () => {
      refuseActivity = true;
    },
    activityReads: () => activityReads,
    setActivityEpoch: (next: string) => {
      activityEpoch = next;
    },
  };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
function partialBody(value: unknown) {
  const data = new TextEncoder().encode(JSON.stringify(value));
  let finish!: () => void;
  const response = new Response(
    new ReadableStream({
      start(stream) {
        stream.enqueue(data.subarray(0, -1));
        finish = () => {
          stream.enqueue(data.subarray(-1));
          stream.close();
        };
      },
    }),
  );
  return { response, finish };
}
const browseable = {
  kind: "project-observation",
  workspaceId,
  epoch,
  status: "stopped",
};
for (const locale of ["en", "zh"] as const) {
  const zh = locale === "zh";
  const route = zh ? `task=${task}` : `chat=${chat}`;
  const deepLink = `?project=${hash}#${route}`;
  it(`${locale}: the actual ${zh ? "task" : "chat"} entry retires hung ${zh ? "body" : "headers"}, then recovers in place; opened App also reports an entry failure in its footer`, async () => {
    const page = entryView(deepLink, locale);
    expect(page.draw().summary).toContain(zh ? ">连接<" : ">Connection<");
    const old = partialBody(gatewayEntry(false));
    if (zh) page.calls[0].resolve(old.response);
    await vi.advanceTimersByTimeAsync(10000);
    expect(page.draw().details).toContain("timeout");
    expect(page.calls[0].init?.signal?.aborted).toBe(true);
    expect(page.calls).toHaveLength(1);
    if (zh) await vi.advanceTimersByTimeAsync(5000);
    else {
      page.window.dispatchEvent(new Event("online"));
      page.window.dispatchEvent(new Event("online"));
      expect(page.calls).toHaveLength(2);
    }
    page.calls[1].resolve(Response.json(gatewayEntry()));
    observed();
    ready();
    if (zh) taskData();
    await flush();
    readyItem(locale, page.draw());
    if (zh) old.finish();
    else page.calls[0].resolve(Response.json(gatewayEntry(false)));
    await flush();
    expect(page.draw().app?.project?.id).toBe(hash);
    expect(page.location.search + page.location.hash).toBe(deepLink);
    expect(page.move).not.toHaveBeenCalled();
    connectionAction();
    page.calls[2].resolve(
      Response.json(
        { kind: "error", error: publicError("unavailable") },
        { status: 503 },
      ),
    );
    await flush();
    const stale = page.draw();
    expect(stale.details).toContain(
      zh ? "工作台入口读取：" : "Workbench observation:",
    );
    expect(stale.summary).toContain(zh ? ">连接<" : ">Connection<");
    // Manual read replaces the scheduled retry; even a later completion from
    // a replaced attempt must not navigate or start another chain.
    connectionAction();
    connectionAction();
    expect(page.calls[3].init?.signal?.aborted).toBe(true);
    page.calls[4].resolve(Response.json(gatewayEntry()));
    page.calls[3].resolve(Response.json(gatewayEntry(false)));
    await vi.advanceTimersByTimeAsync(15000);
    readyItem(locale, page.draw());
    expect(page.calls.map((c) => [c.url, c.init?.method ?? "GET"])).toEqual(
      Array(5).fill(["/workbench/v1", "GET"]),
    );
    expect(page.move).not.toHaveBeenCalled();
  });
  it(`${locale}: last-folder restoration retires hung ${zh ? "headers" : "body"} without claiming a missing directory, then retries without Open`, async () => {
    const page = entryView("", locale);
    page.draw();
    page.calls[0].resolve(Response.json(gatewayEntry()));
    await flush();
    const old = partialBody(browseable);
    if (!zh) page.calls[1].resolve(old.response);
    expect(page.draw().html).not.toContain(
      zh
        ? "正在返回上次的文件夹 /fixture"
        : "Returning to your last folder /fixture",
    );
    await vi.advanceTimersByTimeAsync(10000);
    const failed = page.draw();
    expect(failed.details).toContain(
      zh ? "项目观察：" : "Project observation:",
    );
    expect(failed.details).toContain("timeout");
    expect(failed.html).not.toContain(
      zh ? "此文件夹不可用" : "This folder is unavailable",
    );
    await vi.advanceTimersByTimeAsync(5000);
    page.calls[2].resolve(Response.json(gatewayEntry()));
    await flush();
    page.calls[3].resolve(Response.json(browseable));
    await flush();
    expect(page.draw().app?.project?.cwd).toBe("/fixture");
    if (!zh) old.finish();
    else page.calls[1].resolve(Response.json(browseable));
    await vi.advanceTimersByTimeAsync(15000);
    expect(page.move).toHaveBeenCalledExactlyOnceWith(
      null,
      "",
      `/app?project=${hash}`,
    );
    expect(page.calls.map((c) => c.url)).toEqual([
      "/workbench/v1",
      `/workbench/v1/projects/${hash}`,
      "/workbench/v1",
      `/workbench/v1/projects/${hash}`,
    ]);
    expect(page.calls.every((c) => !c.init?.method)).toBe(true);
  });
  it.each(["entry", "restore"])(
    `${locale}: an HTTP ${zh ? 403 : 401} at %s requests sign-in, not automatic retries or direct fallback`,
    async (stage) => {
      const page = entryView(stage === "entry" ? deepLink : "", locale);
      page.draw();
      if (stage === "restore") {
        page.calls[0].resolve(Response.json(gatewayEntry()));
        await flush();
      }
      page.calls
        .at(-1)
        ?.resolve(new Response("not a JSON reply", { status: zh ? 403 : 401 }));
      await vi.advanceTimersByTimeAsync(30000);
      const refused = page.draw();
      expect(refused.setup).toBeDefined();
      expect(refused.details).toBeUndefined();
      expect(refused.summary).toContain(
        zh ? "需要重新登录" : "Sign-in required",
      );
      expect(refused.footer).not.toContain(
        zh ? ">刷新</button>" : ">Refresh</button>",
      );
      expect(page.calls.length).toBe(stage === "entry" ? 1 : 2);
      expect(page.move).not.toHaveBeenCalled();
      // A missing key returns the page by itself, once. A forbidden entry keeps
      // the way back as the footer's one button.
      const reload = vi.mocked(page.location.reload);
      if (zh) {
        expect(reload).not.toHaveBeenCalled();
        expect(refused.summary).toContain(">重新登录</button>");
        connectionAction();
      } else {
        expect(refused.summary).not.toContain("<button");
      }
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );
}

it.each(["draft", "picker", "epoch", "navigation", "hash", "unmount"])(
  "%s wins over a late last-project read",
  async (change) => {
    const page = entryView("");
    page.draw();
    page.calls[0].resolve(Response.json(gatewayEntry()));
    await flush();
    const setup = page.draw().setup;
    const old = page.calls[1];
    const late = partialBody(browseable);
    old.resolve(late.response);
    await flush();
    if (change === "draft")
      setup?.onDraftChange?.({ text: "keep my local draft", model: null });
    if (change === "picker") setup?.onChooseFolder();
    if (change === "epoch") {
      page.setActivityEpoch(id());
      await vi.advanceTimersByTimeAsync(3000);
    }
    if (change === "navigation") {
      page.location.search = `?project=${"b".repeat(64)}`;
      page.window.dispatchEvent(new Event("popstate"));
    }
    if (change === "hash") {
      page.location.hash = `#task=${task}`;
      page.window.dispatchEvent(new Event("hashchange"));
    }
    if (change === "unmount") {
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
    }
    expect(old.init?.signal?.aborted).toBe(true);
    if (change === "epoch" || change === "navigation")
      page.calls[2].resolve(Response.json(gatewayEntry(false)));
    if (change === "hash") page.calls[2].resolve(Response.json(gatewayEntry()));
    late.finish();
    await flush();
    if (change !== "unmount") {
      const view = page.draw();
      expect(view.setup).toBeDefined();
      if (change === "draft")
        expect(view.html).toContain(">keep my local draft</textarea>");
      if (change === "picker") expect(view.html).toContain("Use this folder");
      if (change === "epoch" || change === "navigation")
        expect(view.html).toContain(
          "This folder is unavailable. Choose another folder",
        );
    }
    expect(page.move).not.toHaveBeenCalled();
    expect(page.calls.every((c) => !c.init?.method)).toBe(true);
  },
);
it("a draft written before a chat deep link has loaded stays in setup when both the replacement and retired entry GETs settle", async () => {
  const page = entryView(`?project=${hash}#chat=${chat}`);
  page.draw().setup?.onDraftChange?.({ text: "mine", model: null });
  expect(page.calls[0].init?.signal?.aborted).toBe(true);
  page.calls[1].resolve(Response.json(gatewayEntry()));
  page.calls[0].resolve(Response.json(gatewayEntry()));
  await flush();
  expect(page.draw().html).toContain(">mine</textarea>");
  expect(page.move).not.toHaveBeenCalled();
  expect(page.calls).toHaveLength(2);
});
it("only the recognized 400/invalid refusal selects the direct App; malformed error envelopes stay gateway faults", async () => {
  const page = entryView("");
  page.draw();
  page.calls[0].resolve(
    Response.json(
      { kind: "error", error: { code: "invalid" } },
      { status: 400 },
    ),
  );
  await flush();
  expect(page.draw().setup).toBeDefined();
  connectionAction();
  page.calls[1].resolve(
    Response.json(
      { kind: "error", error: publicError("invalid") },
      { status: 400 },
    ),
  );
  await flush();
  const direct = page.draw();
  expect(direct.app).toBeDefined();
  expect(direct.app?.project).toBeUndefined();
  expect(page.move).not.toHaveBeenCalled();
});

it.each(["selection", "preparation"])(
  "an older entry GET cannot erase a newer explicit %s result or replay its POST",
  async (change) => {
    const page = entryView(`?project=${hash}#chat=${chat}`);
    page.draw();
    const initial = gatewayEntry();
    page.calls[0].resolve(Response.json(initial));
    await flush();
    const app = page.draw().app;
    if (!app) throw new Error("expected a selected App");
    connectionAction();
    const old = page.calls[1];
    const next = { ...initial.projects[0], epoch: id() };
    if (change === "selection")
      Object.assign(next, {
        id: "b".repeat(64),
        cwd: "/other",
        path: "/other",
      });
    const explicit =
      change === "selection"
        ? app.onOpenProject?.(next.cwd)
        : app.onPrepareExecution?.("send", new AbortController().signal);
    page.calls[2].resolve(Response.json(initial));
    await flush();
    expect(page.calls[3].url).toBe(
      `/workbench/v1/${change === "selection" ? "select" : "prepare-send"}`,
    );
    page.calls[3].resolve(Response.json({ kind: "project", project: next }));
    await explicit;
    expect(old.init?.signal?.aborted).toBe(true);
    old.resolve(Response.json(gatewayEntry(false)));
    await vi.advanceTimersByTimeAsync(15000);
    expect(page.draw().app?.project).toEqual(next);
    expect(page.calls.filter((c) => c.init?.method === "POST")).toHaveLength(1);
    expect(page.move).toHaveBeenCalledTimes(change === "selection" ? 1 : 0);
  },
);
it("entry retries leave an explicit activity Open error visible without retrying the selection", async () => {
  const page = entryView(`?project=${hash}`);
  page.draw();
  page.calls[0].resolve(Response.json(gatewayEntry()));
  await flush();
  const app = page.draw().app;
  app?.discovery?.onOpen("/fixture", {
    id: id(),
    source: "turn",
    cwd: "/fixture",
    sessionId: chat,
    leaf: null,
    history: "shared",
    phase: "turn",
    freshness: "current",
    observedAt: 1,
    epoch,
    instance: null,
    executionCwd: null,
  });
  page.calls[1].resolve(Response.json(gatewayEntry()));
  await flush();
  expect(page.calls[2].url).toBe("/workbench/v1/select");
  page.calls[2].resolve(
    Response.json(
      { kind: "error", error: publicError("conflict") },
      { status: 409 },
    ),
  );
  await flush();
  expect(page.draw().top).toContain(
    "Another operation is still in progress (conflict)",
  );
  connectionAction();
  page.calls[3].resolve(
    Response.json(
      { kind: "error", error: publicError("unavailable") },
      { status: 503 },
    ),
  );
  await flush();
  const failed = page.draw();
  expect(failed.top).toContain(
    "Another operation is still in progress (conflict)",
  );
  expect(failed.details).toContain("Workbench observation: unavailable.");
  await vi.advanceTimersByTimeAsync(5000);
  page.calls[4].resolve(Response.json(gatewayEntry()));
  await flush();
  expect(page.draw().top).toContain(
    "Another operation is still in progress (conflict)",
  );
  expect(page.calls.filter((c) => c.init?.method === "POST")).toHaveLength(1);
  expect(page.move).not.toHaveBeenCalled();
});

it("an activity denial retires a simultaneous entry read; late 200, More refresh and epoch navigation cannot reopen the project", async () => {
  const page = entryView(`?project=${hash}#task=${task}`);
  page.draw();
  const entry = gatewayEntry();
  page.calls[0].resolve(Response.json(entry));
  await flush();
  const { app } = page.draw();
  if (!app?.projectAccess) throw new Error("missing selected project lifetime");
  app.entryObservation?.refresh();
  expect(page.calls).toHaveLength(2);
  page.forbidActivity();
  await vi.advanceTimersByTimeAsync(3000);
  expect(app.projectAccess.refusal).toEqual({
    source: "entry",
    code: "forbidden",
  });
  expect(page.calls[1].init?.signal?.aborted).toBe(true);
  page.calls[1].resolve(Response.json({ ...entry, epoch: id() }));
  page.window.dispatchEvent(new Event("popstate"));
  app.entryObservation?.refresh();
  connectionAction(); // even a stale refresh callback cannot reattach
  await vi.advanceTimersByTimeAsync(30000);
  const refused = page.draw();
  expect(refused.summary).toContain("Sign-in required");
  // Forbidden: no automatic return, the footer's one button is the way back.
  expect(refused.details).toBeUndefined();
  expect(refused.summary).toContain(">Sign in again</button>");
  expect(page.location.reload).not.toHaveBeenCalled();
  expect(reads.observe.mock.lastCall?.[2]).toBe(false);
  expect(page.calls.map((c) => [c.url, c.init?.method ?? "GET"])).toEqual(
    Array(2).fill(["/workbench/v1", "GET"]),
  );
  expect(page.activityReads()).toBe(2);
  expect(prepare).not.toHaveBeenCalled();
});

// Both observation hooks, the App that owns their shared lifetime, and the
// HTTP/WS client run here; the clock, network and React commits are controlled.
async function connectedTaskViewer() {
  readProjectHeader = liveViewer = true;
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }
    send = vi.fn();
    close = vi.fn();
    frame(value: unknown) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  ready();
  taskData();
  const ctx = {
    status: "unavailable",
    workspaceId,
    taskId: task,
    error: publicError("unavailable"),
  };
  const snapshot = { ...viewer.observation?.snapshot, context: ctx };
  const active = {
    epoch,
    taskId: task,
    runId: id(),
    operationId: id(),
    kind: "start",
    stage: "active",
  };
  const running = () =>
    Response.json(
      { kind: "project-observation", status: "running", workspaceId, epoch },
      { headers: { [PROJECT_ASSOCIATION_HEADER]: "associated" } },
    );
  const ok = (value: unknown) => Response.json({ kind: "ok", value });
  let hold = false;
  const waiting = new Map<
    string,
    { signal?: AbortSignal | null; reply(response: Response): void }
  >();
  const calls: { path: string; method: string; attachment: string | null }[] =
    [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const path =
      new URL(url, "http://127.0.0.1:43210").pathname.split("/").pop() ?? "";
    const attachment = new Headers(init?.headers).get("x-cadence-attachment");
    calls.push({ path, method: init?.method ?? "GET", attachment });
    if (hold && (path === hash || path === "snapshot"))
      return new Promise<Response>((reply) =>
        waiting.set(path, { reply, signal: init?.signal }),
      );
    if (path === hash) return Promise.resolve(running());
    if (path === "session" && attachment)
      return Promise.resolve(
        Response.json(
          {
            kind: "ok",
            value: {
              protocol: 1,
              storeId,
              epoch,
              accessGeneration: 1,
              authority: "browser",
              csrf: id(),
              capabilities: {
                actions: true,
                manualChecks: false,
                history: true,
              },
            },
          },
          { headers: { "x-cadence-attachment": attachment } },
        ),
      );
    if (path === "active-runs")
      return Promise.resolve(
        ok({ workspaceId, storeId, epoch, status: "complete", runs: [active] }),
      );
    if (path === "workspace")
      return Promise.resolve(
        ok({ ...viewer.workspace, context: { ...ctx, taskId: null } }),
      );
    if (path === "snapshot") return Promise.resolve(ok(snapshot));
    if (path === "detach") return Promise.resolve(ok(null));
    if (path === "cancel")
      return Promise.resolve(
        Response.json({ kind: "error", error: publicError("conflict") }),
      );
    throw new Error(`unexpected request: ${path}`);
  });
  const options = { project: true, task: true };
  render("en", options);
  await flush(); // project observation
  render("en", options);
  await flush(); // serialized viewer acquisition
  expect(sockets).toHaveLength(1);
  const socket = sockets[0];
  socket.dispatchEvent(new Event("open"));
  socket.frame({ kind: "snapshot", snapshot });
  readyItem("en", render("en", options));
  return {
    options,
    snapshot,
    running,
    ok,
    calls,
    waiting,
    sockets,
    socket,
    hold: () => {
      hold = true;
    },
  };
}
it("a successful project refresh cannot settle the viewer's outstanding snapshot", async () => {
  const f = await connectedTaskViewer();
  f.hold();
  connectionAction();
  render("en", f.options);
  await flush();
  f.waiting.get(hash)?.reply(f.running());
  await flush();
  expect(render("en", f.options).summary).toContain(">Connection<");
  expect(sidebar.actionsUnavailable).toBeTruthy();
  f.waiting.get("snapshot")?.reply(f.ok(f.snapshot));
  await flush();
  readyItem("en", render("en", f.options));
  expect(sidebar.actionsUnavailable).toBe("");
});
it.each(["project", "viewer"])(
  "a %s refusal wins the race with the other chain's pending 200 and the old task subscription",
  async (source) => {
    const {
      options,
      snapshot,
      running,
      ok,
      calls,
      waiting,
      sockets,
      socket,
      hold,
    } = await connectedTaskViewer();
    const refresh = connectionAction;
    hold();
    refresh();
    render("en", options);
    await flush();
    expect([...waiting.keys()].sort()).toEqual([hash, "snapshot"].sort());
    socket.frame({ kind: "resync" });
    const project = waiting.get(hash),
      viewerRead = waiting.get("snapshot");
    const denied = source === "project" ? project : viewerRead;
    const late = source === "viewer" ? project : viewerRead;
    denied?.reply(
      Response.json(
        { kind: "error", error: publicError("forbidden") },
        { status: 403 },
      ),
    );
    await flush();
    expect(late?.signal?.aborted).toBe(true);
    expect(socket.close).toHaveBeenCalledOnce();
    late?.reply(source === "viewer" ? running() : ok(snapshot));
    socket.frame({ kind: "snapshot", snapshot });
    socket.dispatchEvent(new Event("close"));
    refresh();
    const refused = render("en", { ...options, selectedEpoch: id() });
    expect(refused.details).toBeUndefined();
    expect(refused.summary).toContain("Sign-in required</span>");
    expect(refused.summary).toContain(">Sign in again</button>");
    await vi.advanceTimersByTimeAsync(2 * LIMITS.reconcileMs);
    expect(calls.filter((c) => c.path === hash)).toHaveLength(2);
    const sessions = calls.filter((c) => c.path === "session");
    expect(sessions).toHaveLength(2);
    expect(sessions[1].attachment).toBe(sessions[0].attachment);
    expect(calls.filter((c) => c.path === "snapshot")).toHaveLength(2);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([
      { path: "detach", method: "POST", attachment: sessions[0].attachment },
    ]);
    expect(sockets).toHaveLength(1);
    expect(
      socket.send.mock.calls.map(([frame]) => JSON.parse(frame).kind),
    ).toEqual(["subscribe"]);
    expect(prepare).not.toHaveBeenCalled();
  },
);

it("a task viewer replaced between React commits cannot lend its new allocation to the previous workflow Stop button", async () => {
  workflow = activeWorkflow();
  const { options, socket, sockets, calls } = await connectedTaskViewer();
  const cancelLabel = "Cancel run — request stop";
  const oldCancel = controls.get(cancelLabel);
  expect(oldCancel?.disabled).toBe(false);
  const old = stopButtons.get("sidebar");
  expect(old?.disabled).toBe(false);
  socket.dispatchEvent(new Event("close"));
  // Let the real observer retire and replace its session at the same epoch,
  // with React still displaying the old button. No click prepared this viewer.
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(2);
  const sessions = calls.filter((c) => c.path === "session");
  expect(sessions).toHaveLength(2);
  expect(sessions[1].attachment).toBeTruthy();
  expect(sessions[1].attachment).not.toBe(sessions[0].attachment);
  old?.onClick();
  oldCancel?.onClick();
  expect(
    calls.filter((c) => c.path === "command" || c.path === "cancel"),
  ).toEqual([]);
  render("en", options); // No new WS frame; safety still uses the exact viewer.
  const currentCancel = controls.get(cancelLabel);
  expect(currentCancel?.disabled).toBe(false);
  currentCancel?.onClick();
  expect(calls.filter((c) => c.path === "cancel")).toEqual([
    { path: "cancel", method: "POST", attachment: sessions[1].attachment },
  ]);
});

it("a completed readiness callback cannot finish preparation after access was denied", async () => {
  observed();
  ready();
  const access = new ObservationAccess();
  const options = { project: true, access };
  render("en", options);
  let finish!: () => void;
  reads.whenReady.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const waiting = chatProps.prepareForSend?.(new AbortController().signal);
  await Promise.resolve();
  expect(reads.reconnect).toHaveBeenCalledOnce();
  access.refuse("viewer", "unauthenticated");
  finish();
  await expect(waiting).rejects.toThrow("unauthenticated");
  expect(render("en", options).summary).toContain("Sign-in required");
  expect(chatProps.actionsReady).toBe(false);
  expect(chatProps.prepareForSend).toBeUndefined();
  expect(prepare).toHaveBeenCalledOnce();
});

function independentHistory(paged = false) {
  readTaskHistory = liveViewer = true;
  vi.useFakeTimers();
  observed();
  execution.association = "unassociated";
  const access = new ObservationAccess();
  const options = { task: true, project: true, access };
  const workspaces: {
    reply: (r: Response) => void;
    signal?: AbortSignal | null;
  }[] = [];
  const paths: string[] = [];
  const socket = vi.fn();
  vi.stubGlobal("WebSocket", socket);
  const message = id(),
    resultCall = id();
  const challenge = id();
  const ok = (value: unknown) =>
    Response.json(
      { kind: "ok", value },
      { headers: { [HISTORY_CSRF_HEADER]: challenge } },
    );
  const bootstrap = (seq: string, changed = {}) =>
    ok({
      workspaceId,
      storeId,
      epoch,
      rootLabel: "retained fixture",
      committedSeq: seq,
      models: [],
      context: {
        status: "unavailable",
        workspaceId,
        taskId: null,
        error: publicError("unavailable"),
      },
      activeRuns: { status: "complete", workspaceId, storeId, epoch, runs: [] },
      ...changed,
    });
  let refusePage = false;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const target = new URL(url);
    paths.push(`${init?.method} ${target.pathname}`);
    expect(new Headers(init?.headers).has("x-cadence-attachment")).toBe(false);
    expect(new Headers(init?.headers).has("x-cadence-csrf")).toBe(false);
    const route = target.pathname.split("/").at(-1);
    if (route === "workspace")
      return new Promise<Response>((reply) =>
        workspaces.push({ reply, signal: init?.signal }),
      );
    const req = JSON.parse(
      String(init?.body ?? target.searchParams.get("request") ?? "null"),
    );
    if (paged && route === "messages") {
      if (init?.method === "GET")
        return Promise.resolve(
          ok({
            kind: "progress",
            request: req,
            coverage,
            next: { ...req, navigation: "fixture-proof" },
          }),
        );
      expect(target.search).toBe("");
      expect(new Headers(init?.headers).get(HISTORY_CSRF_HEADER)).toBe(
        challenge,
      );
      expect(req.navigation).toBe("fixture-proof");
    }
    if (route === "messages" && refusePage)
      return Promise.resolve(new Response("", { status: 401 }));
    expect(req).toMatchObject({
      storeId,
      snapshotSeq: "12",
      after: null,
      scope:
        route === "tasks"
          ? { kind: "workspace", id: workspaceId }
          : { kind: "task", id: task },
    });
    return Promise.resolve(
      ok({
        request: req,
        coverage,
        next: null,
        records:
          route === "tasks"
            ? [
                {
                  kind: "task",
                  version: 1,
                  owner: {
                    taskId: task,
                    runId: null,
                    childRunId: null,
                    entity: { kind: "task", id: task, version: 1 },
                  },
                  goal: "Independent retained task",
                  plan: null,
                },
              ]
            : route === "messages"
              ? [
                  {
                    kind: "message",
                    version: 1,
                    owner: {
                      taskId: task,
                      runId: id(),
                      childRunId: id(),
                      entity: { kind: "message", id: message, version: 1 },
                    },
                    role: "tool-result",
                    resultCallId: resultCall,
                    state: "final",
                    finalBlockCount: 0,
                    finalText: null,
                    source: { disposition: "unavailable", value: null },
                  },
                ]
              : [],
      }),
    );
  });
  return {
    options,
    access,
    bootstrap,
    workspaces,
    paths,
    socket,
    message,
    resultCall,
    refusePage: () => {
      refusePage = true;
    },
  };
}
it.each(["en", "zh"] as const)(
  "%s: #task reads a retained task and its message without a viewer, even after a hung bootstrap",
  async (locale) => {
    const f = independentHistory(true);
    render(locale, f.options);
    const late = partialBody({
      kind: "error",
      error: publicError("forbidden"),
    });
    f.workspaces[0].reply(late.response);
    await vi.advanceTimersByTimeAsync(10000);
    expect(f.workspaces[0].signal?.aborted).toBe(true);
    const failed = render(locale, f.options);
    expect(failed.details).toContain("timeout");
    expect(failed.html).toContain(
      locale === "en" ? "History unavailable:" : "无法读取历史记录：",
    );
    await vi.advanceTimersByTimeAsync(5000);
    f.workspaces[1].reply(f.bootstrap("12"));
    late.finish();
    await flush();
    render(locale, f.options);
    await flush();
    const first = render(locale, f.options);
    expect(first.html).not.toContain(`data-msg-id="${f.message}"`);
    const continuation = controls.get(
      locale === "en" ? "Continue validation" : "继续验证",
    );
    expect(continuation?.disabled).toBe(false);
    continuation?.onClick();
    render(locale, f.options);
    await flush();
    const view = render(locale, f.options);
    expect(view.summary).toContain(
      locale === "en" ? "Browsing only" : "仅浏览",
    );
    expect(view.html).toContain("Independent retained task");
    expect(view.html).toContain(`data-msg-id="${f.message}"`);
    expect(view.html).toContain(f.resultCall);
    expect(sidebar.workspace).toBeUndefined();
    expect(sidebar.activeRuns).toBeUndefined();
    expect(sidebar.canCancel).toBe(false);
    expect(sidebar.actionsUnavailable).toBeTruthy();
    expect(f.paths.sort()).toEqual([
      ...["messages", "runs", "tasks", "workspace", "workspace"].map(
        (route) => `GET /projects/${hash}/api/v1/${route}`,
      ),
      `POST /projects/${hash}/api/v1/messages`,
    ]);
    expect(f.socket).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  },
);
it("an incomplete or mismatched history identity cannot open pages; an authenticated replacement can, but a page's refusal retires the entire read", async () => {
  const f = independentHistory();
  if (!execution.value) throw Error("missing fixture");
  execution.value.workspaceId = null;
  expect(render("en", f.options).details).toContain(
    "History identity not confirmed",
  );
  expect(f.paths).toEqual([]);
  execution.value.workspaceId = workspaceId;
  render("en", f.options);
  f.workspaces[0].reply(
    f.bootstrap("999", { epoch: id(), activeRuns: undefined }),
  );
  await flush();
  expect(render("en", f.options).details).toContain(
    "History workspace does not match the selected project",
  );
  expect(sidebar.retained).toBeUndefined();
  connectionAction();
  render("en", f.options);
  f.workspaces[1].reply(f.bootstrap("12"));
  await flush();
  f.refusePage();
  render("en", f.options);
  await flush();
  expect(render("en", f.options).summary).toContain("Sign-in required");
  expect(f.access.refusal?.code).toBe("unauthenticated");
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.workspaces).toHaveLength(2);
  expect(f.socket).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});
it.each(["task", "owner", "project", "association", "access", "unmount"])(
  "%s retires a delayed independent history read before it can publish or refuse access",
  async (change) => {
    const f = independentHistory();
    render("en", f.options);
    if (change === "owner" && execution.value) execution.value.epoch = id();
    if (change === "project")
      Object.assign(f.options, { projectId: "b".repeat(64) });
    if (change === "task") {
      vi.stubGlobal("location", window.location);
      vi.stubGlobal("history", { replaceState: vi.fn() });
      sidebar.onTask(id());
    }
    if (change === "access") f.access.refuse("entry", "forbidden");
    if (change === "association") execution.association = "unknown";
    if (change === "unmount") {
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
    } else render("en", f.options);
    expect(f.workspaces[0].signal?.aborted).toBe(true);
    f.workspaces[0].reply(new Response("", { status: 401 }));
    await flush();
    expect(f.access.refusal?.code).toBe(
      change === "access" ? "forbidden" : undefined,
    );
    expect(f.paths.every((path) => path.endsWith("/workspace"))).toBe(true);
    expect(f.socket).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Actual ChatWorkspace hooks and controls under the selected App. Only the
 * network, viewer lifecycle, commit clock and DOM measurement are fixtures. */
function openedChat(
  project: boolean,
  {
    running = false,
    leaf,
    pending,
    modelCommand,
    presentation,
  }: {
    running?: boolean;
    leaf?: string;
    pending?: string;
    modelCommand?: string;
    presentation?: { view: string | null; exitRevision?: number };
  } = {},
) {
  liveChat = true;
  vi.useFakeTimers();
  observed();
  ready();
  const cwd = "/fixture";
  const location = new URL(
    `http://127.0.0.1:43210/app#chat=${chat}${leaf ? `&leaf=${leaf}` : ""}`,
  );
  vi.stubGlobal("window", { location });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", {
    state: { cadenceConversationId: chat, cadenceCwd: cwd },
    replaceState: vi.fn(
      (_state: unknown, _title: string, url?: string | URL | null) => {
        if (url) location.href = new URL(url, location).href;
      },
    ),
  });
  const key = `cadence:draft:${project ? "checkout:/fixture" : workspaceId}:${chat}`;
  const storage = new Map([[key, "my draft"]]);
  if (pending) storage.set(`${key}:pending`, pending);
  if (modelCommand) storage.set(`${key}:model-command`, modelCommand);
  if (presentation)
    storage.set(
      `${key}:send-presentation`,
      JSON.stringify({
        commandId: pending,
        source: "send",
        follow: true,
        ...presentation,
      }),
    );
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, value: string) => storage.set(k, value),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const calls: string[] = [];
  const failures = new Set<string>();
  const turnId = id(),
    inputId = id();
  const mode: CadenceConversation = {
    id: chat,
    enabled: false,
    revision: 0,
    head: null,
    proposal: null,
    runs: [],
  };
  const latest: ReturnType<typeof recordedTurn>[] = [];
  const readback = { attempt: null as ChatAttempt | null };
  const headReads: (string | null)[] = [];
  const commands: string[] = [];
  const live: { commandId: string | null } = {
    commandId: running ? turnId : null,
  };
  let headGate: { leaf: string | null; wait: Promise<void> } | undefined;
  function holdHead(leaf: string | null) {
    const gate = deferred<void>();
    headGate = { leaf, wait: gate.promise };
    return () => {
      headGate = undefined;
      gate.resolve();
    };
  }
  function message(
    commandId: string,
    text: string,
    status: "completed" | "running" = "completed",
  ) {
    return recordedTurn({
      id: commandId,
      epoch,
      status,
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      items: [
        {
          id: `${commandId}:user`,
          renderId: `command:${commandId}:user`,
          role: "user",
          text,
          args: "",
          name: "",
          error: false,
        },
      ],
    });
  }
  const pinned = leaf ? [message(leaf, "Pinned message")] : [];
  function stageMessage(...args: Parameters<typeof message>) {
    latest.push(message(...args));
  }
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const target = new URL(url);
    expect(target.pathname).toBe(
      `${project ? `/projects/${hash}` : ""}/api/v1/workbench/read`,
    );
    expect(init?.method).toBe("GET");
    const {
      kind,
      leaf: requested,
      ordinal,
    } = JSON.parse(target.searchParams.get("request") ?? "null");
    calls.push(kind);
    if (kind === "conversation") {
      headReads.push(requested);
      if (headGate && headGate.leaf === requested) await headGate.wait;
    }
    const records = leaf && requested === leaf ? pinned : latest;
    const end = records.at(-1)?.header.id ?? null;
    const ok = (value: unknown) =>
      Promise.resolve(Response.json({ kind: "ok", value }));
    if (failures.has(kind))
      return Promise.resolve(
        Response.json(
          { kind: "error", error: publicError("unavailable") },
          { status: 503 },
        ),
      );
    if (kind === "workflow" && workflow)
      return ok({
        kind,
        commandId: null,
        response: { type: "run", run: workflow },
      });
    if (kind === "conversation-context")
      return ok({ kind, context: { id: chat, cwd, revision: 0, model: null } });
    if (kind === "cadence-conversation") return ok({ kind, state: mode });
    if (kind === "conversation-turn" && records[ordinal])
      return ok({
        kind,
        conversationId: chat,
        ordinal,
        leaf: end,
        turn: records[ordinal].header,
        steps: records[ordinal].steps,
        start: 0,
      });
    if (kind === "conversation")
      return ok({
        kind,
        summary:
          end || live.commandId
            ? {
                id: chat,
                title: live.commandId ? "Active reply" : "Observed transcript",
                origin: "webui",
                updatedAt: 1,
                status: live.commandId ? "running" : "completed",
                leaf: latest.at(-1)?.header.id ?? null,
                ...(live.commandId
                  ? { live: { epoch, commandId: live.commandId } }
                  : {}),
              }
            : null,
        leaf: end,
        continues: true,
        turns: records.length,
        branches: leaf ? 2 : end ? 1 : 0,
        commands,
        runs: [],
        attempt: readback.attempt,
        pending: running
          ? [{ commandId: inputId, mode: "queue", text: "waiting" }]
          : [],
      });
    if (kind === "conversation-tree")
      return ok({ kind, conversationId: chat, nodes: [], truncated: false });
    return Promise.resolve(
      Response.json({ kind: "error", error: publicError("unavailable") }),
    );
  });
  const api = browserClient(project ? hash : undefined);
  const draw = (locale: "en" | "zh" = "en") =>
    render(locale, { project, api, location });
  // Advance only ready microtasks/commits, never an idle poll or retry timer.
  const settle = async (locale: "en" | "zh" = "en") => {
    for (let i = 0; i < 4; i++) {
      draw(locale);
      await flush();
    }
    return draw(locale);
  };
  return {
    api,
    draw,
    settle,
    failures,
    calls,
    turnId,
    inputId,
    stageMessage,
    latest,
    readback,
    mode,
    live,
    commands,
    headReads,
    holdHead,
  };
}
for (const locale of ["en", "zh"] as const) {
  it.each([true, false])(
    `${locale}: project=%s chat read faults and recovery stay in the fixed disclosure; retry reads each failed source`,
    async (project) => {
      const f = openedChat(project);
      const sources = [
        "conversation-context",
        "conversation",
        "cadence-conversation",
      ];
      for (const kind of sources) f.failures.add(kind);
      const failed = await f.settle(locale);
      expect(failed.summary).toContain(
        locale === "en" ? ">Connection<" : ">连接<",
      );
      for (const label of locale === "en"
        ? [
            "Conversation context:",
            "Conversation read:",
            "Workflow observation:",
          ]
        : ["对话上下文：", "对话读取：", "工作流观察："])
        expect(failed.details).toContain(label);
      const transcript = failed.html
        .split('class="chat-workspace"')[1]
        .split("</form>")[0];
      expect(transcript).not.toContain('class="banner-notice"');
      f.failures.clear();
      const before = f.calls.length;
      connectionAction();
      const recovered = await f.settle(locale);
      for (const kind of sources) expect(f.calls.slice(before)).toContain(kind);
      readyItem(locale, recovered);
      expect(recovered.details).toBeUndefined();
      expect(prepare).not.toHaveBeenCalled();
    },
  );
}
it.each([false, true])(
  "repeat history selection retains the settled reader, branch and draft (pinned=%s)",
  async (pinned) => {
    const leaf = pinned ? id() : undefined;
    const f = openedChat(true, { leaf });
    f.stageMessage(id(), "Latest message");
    const text = pinned ? "Pinned message" : "Latest message";
    expect((await f.settle()).html).toContain(text);
    typeDraft?.("still editing");
    await f.settle();
    const reader = refreshConversation;
    const selected = chatProps.readSelected;
    const start = f.calls.length;
    let gaps = 0;
    for (let i = 0; i < 3; i++) {
      sidebar.onConversation?.(chat);
      if (!f.draw().html.includes(text)) gaps++;
      const visible = await f.settle();
      expect(visible.html).toContain("still editing");
      expect(visible.html).toContain(text);
    }
    const extra = f.calls.slice(start);
    const work = {
      heads: extra.filter((kind) => kind === "conversation").length,
      bodies: extra.filter((kind) => kind === "conversation-turn").length,
      gaps,
      sameReader: reader === refreshConversation,
      current: selected?.(),
    };
    console.info("three repeated history selections", {
      pinned,
      ...work,
      extra,
    });
    expect(chatProps.initialLeaf).toBe(leaf ?? null);
    expect(f.headReads.at(-1)).toBe(leaf ?? null);
    // Refresh still reads; a failed head is not a healthy duplicate selection.
    f.failures.add("conversation");
    refreshConversation?.();
    await flush();
    expect((await f.settle()).details).toContain("Conversation read:");
    f.failures.clear();
    const before = f.headReads.length;
    sidebar.onConversation?.(chat);
    expect((await f.settle()).details).toBeUndefined();
    expect(f.headReads.length).toBeGreaterThan(before);
    const current = chatProps.readSelected;
    sidebar.onConversation?.(id());
    expect(current?.()).toBe(false);
    await f.settle();
    expect(f.headReads.at(-1)).toBeNull();
    expect(work).toEqual({
      heads: 0,
      bodies: 0,
      gaps: 0,
      sameReader: true,
      current: true,
    });
    expect(extra).toEqual([]);
  },
);

it("a duplicate history click does not retire a valid in-flight refresh", async () => {
  const f = openedChat(false);
  f.stageMessage(id(), "Still visible");
  await f.settle();
  const read = vi.spyOn(f.api.client, "workbenchRead");
  const release = f.holdHead(null);
  refreshConversation?.();
  await flush();
  const heads = () =>
    read.mock.calls.filter(([r]) => r.kind === "conversation");
  expect(heads()).toHaveLength(1);
  sidebar.onConversation?.(chat);
  await f.settle();
  const work = {
    heads: heads().length,
    cancellations: heads().filter(([, signal]) => signal?.aborted).length,
  };
  console.info("refresh with duplicate selection", work);
  release();
  await flush();
  expect((await f.settle()).html).toContain("Still visible");
  expect(work).toEqual({ heads: 1, cancellations: 0 });
});

it("the project roster stays global but the dock follows only the open Pi session, including after a late poll", async () => {
  const f = openedChat(true);
  vi.stubGlobal("location", window.location);
  const other = id();
  const child = (goal: string, session: string | null) => {
    const run = activeWorkflow();
    if (session && run.execution)
      run.execution.version.conversation = { id: session, cwd: "/fixture" };
    else delete run.execution;
    run.goal = goal;
    run.steps = [
      {
        id: goal,
        childRunId: id(),
        kind: "research",
        status: "running",
        text: "",
        exitCode: null,
        truncated: false,
      },
    ];
    return run;
  };
  const a = child("only-A", chat),
    b = child("only-B", other),
    past = child("retained-A", chat),
    unbound = child("no-session", null),
    copied = child("copied-from-B", other);
  past.steps[0].status = past.status = "completed";
  projectRoster = {
    kind: "workflow-active",
    runs: [a, b, unbound],
    links: [
      { runId: a.id, conversationId: chat },
      { runId: b.id, conversationId: other },
    ],
  };
  const read = f.api.client.workbenchRead.bind(f.api.client);
  const details: string[] = [];
  let delay = false,
    release: (() => void) | undefined,
    lateSignal: AbortSignal | undefined;
  vi.spyOn(f.api.client, "workbenchRead").mockImplementation(
    async (request, signal) => {
      if (request.kind === "workflow") {
        details.push(request.id);
        const run = [a, b, past, unbound, copied].find(
          (r) => r.id === request.id,
        );
        if (!run) throw Error("unexpected run");
        if (delay && run === a) {
          lateSignal = signal;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return {
          kind: "ok",
          value: {
            kind: "workflow",
            commandId: null,
            response: { type: "run", run },
          },
        };
      }
      const result = await read(request, signal);
      if (
        request.kind === "conversation" &&
        result.kind === "ok" &&
        result.value.kind === "conversation"
      )
        result.value.runs =
          request.id === chat ? [copied.id, unbound.id, past.id] : [];
      return result;
    },
  );
  const dock = (html: string) =>
    html.match(/<section class="agent-dock(?: collapsed)?">(.*?)<main /s)?.[1];
  // The dock heading names the list only (no count summary); its SVGs are icons.
  const heading = (html: string) =>
    (
      dock(html)?.match(
        /<button[^>]*class="agent-dock-heading"[^>]*>(.*?)<\/button>/s,
      )?.[1] ?? ""
    ).replace(/<svg.*?<\/svg>/gs, "");
  const first = await f.settle();
  expect(sidebar.workflows).toEqual([a, b, unbound]);
  expect(details).not.toContain(b.id); // never read another chat's project-only live ID
  expect(heading(first.html)).toBe("<span>Subagents</span>");
  expect(dock(first.html)).toContain(past.goal);
  expect(dock(first.html)).toContain(a.goal);
  expect(dock(first.html)).not.toMatch(/only-B|copied-from-B|no-session/);
  delay = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(release).toBeDefined();
  expect(details.filter((id) => id === copied.id || id === unbound.id)).toEqual(
    expect.arrayContaining([copied.id, unbound.id]),
  );
  expect(
    details.filter((id) => id === copied.id || id === unbound.id),
  ).toHaveLength(2);
  sidebar.onConversation?.(other);
  const switched = f.draw(); // even before B's first observation
  expect(dock(switched.html)).not.toMatch(/only-A|retained-A/);
  release?.();
  const second = await f.settle();
  expect(lateSignal?.aborted).toBe(true);
  expect(heading(second.html)).toBe("<span>Subagents</span>");
  expect(dock(second.html)).toContain(b.goal);
  expect(dock(second.html)).not.toMatch(/only-A|retained-A|no-session/);
  sidebar.onNewConversation?.();
  expect(dock((await f.settle()).html)).not.toMatch(
    /agent-dock-row|only-A|only-B/,
  );
  expect(prepare).not.toHaveBeenCalled();
});
it("retrying an unreadable live workflow retains its line until a new observation replaces it", async () => {
  workflow = activeWorkflow();
  const f = openedChat(true);
  const line = 'class="workflow-line running"';
  expect((await f.settle()).html).toContain(line);
  f.failures.add("workflow");
  await vi.advanceTimersByTimeAsync(1000);
  const failed = await f.settle();
  expect(failed.details).toContain("Recorded workflows: unavailable.");
  expect(failed.html).toContain(line);
  const attempts = () => f.calls.filter((kind) => kind === "workflow").length;
  const before = attempts();
  connectionAction();
  const stillFailed = await f.settle();
  expect(attempts()).toBe(before + 1);
  expect(stillFailed.details).toContain("Recorded workflows: unavailable.");
  expect(stillFailed.html).toContain(line);
  f.failures.clear();
  connectionAction();
  const recovered = await f.settle();
  expect(attempts()).toBe(before + 2);
  expect(recovered.details).toBeUndefined();
  expect(recovered.html).toContain(line);
  expect(prepare).not.toHaveBeenCalled();
});
it.each([
  ["Stop response", "interrupt"],
  ["Steer this reply", "conversation-input"],
  ["Queue behind this reply", "conversation-input"],
  ["Withdraw", "conversation-input-cancel"],
  ["Cancel run — request stop", "cancel"],
] as const)(
  "%s checks the rendered allocation and exact target at dispatch, not the next same-epoch viewer",
  async (label, kind) => {
    const f = openedChat(true, { running: true });
    const runId = id();
    viewer.activeRuns = {
      epoch,
      workspaceId,
      storeId,
      status: "complete",
      runs: [
        {
          epoch,
          taskId: task,
          runId,
          operationId: id(),
          kind: "start",
          stage: "active",
        },
      ],
    };
    const refusal = { kind: "error" as const, error: publicError("conflict") };
    const command = vi
      .spyOn(f.api.client, "workbenchCommand")
      .mockResolvedValue(refusal);
    const cancel = vi.spyOn(f.api.client, "cancel").mockResolvedValue(refusal);
    await f.settle();
    const old = controls.get(label);
    expect(old).toBeDefined();
    expect(old?.disabled).not.toBe(true);
    attachViewer(); // no React render yet; mutable transport now serves the successor
    old?.onClick();
    expect(command).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    if (kind === "interrupt" || kind === "cancel") {
      viewer.readCurrent = viewer.actions = false;
      viewer.error = "timeout";
    }
    f.draw();
    const current = controls.get(label);
    expect(current).toBeDefined();
    expect(current?.disabled).not.toBe(true);
    current?.onClick();
    if (kind === "cancel")
      expect(cancel).toHaveBeenCalledExactlyOnceWith({
        epoch,
        runId,
        commandId: expect.any(String),
      });
    else
      expect(command).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          kind,
          conversationId: chat,
          epoch,
          turnId: f.turnId,
          ...(kind === "conversation-input-cancel"
            ? { inputId: f.inputId }
            : {}),
        }),
      );
    expect(prepare).not.toHaveBeenCalled();
  },
);

const sendCatalog = () => ({
  kind: "ok" as const,
  value: {
    version: {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: id(),
      conversation: { id: chat, cwd: "/fixture" },
    },
    selected: context().model,
    entries: [
      {
        provider: "fabricated",
        model: "selected",
        api: "openai-completions" as const,
        thinking: [{ level: "off" as const, selectable: true }],
        eligibility: "candidate" as const,
      },
    ],
    status: "complete" as const,
    withheld: 0,
    remembered: null,
  },
});
it.each([true, false])(
  "project=%s: a retained Send cannot use the replacement viewer, including while its model read is outstanding",
  async (project) => {
    const f = openedChat(project);
    const command = vi
      .spyOn(f.api.client, "workbenchCommand")
      .mockResolvedValue({
        kind: "error",
        error: publicError("conflict", "uncertain"),
      });
    await f.settle();
    const old = submit;
    expect(old).toBeDefined();
    attachViewer();
    old?.();
    expect(prepare).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    await f.settle();
    let finish!: () => void;
    const models = vi.spyOn(f.api.client, "models").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(sendCatalog());
        }),
    );
    submit?.();
    await flush();
    if (project) {
      expect(prepare).toHaveBeenCalledOnce();
      expect(models).not.toHaveBeenCalled();
      attachViewer(); // the allocation requested by the explicit Send
      f.draw();
      await flush();
    }
    expect(models).toHaveBeenCalledOnce();
    attachViewer(); // same epoch again, before the outstanding body settles
    finish();
    await flush();
    expect(command).not.toHaveBeenCalled();
    expect(f.draw().html).toContain("my draft");
  },
);
it("a cold prepared Send restores the conversation model before dispatching its one original message", async () => {
  const f = openedChat(true);
  await f.settle();
  const installed = sendCatalog();
  const { sourceSelectionId: _source, ...choice } = installed.value.selected;
  const before = { ...installed.value.version, catalogId: id() };
  let restored = false;
  vi.spyOn(f.api.client, "models").mockImplementation(async () =>
    restored
      ? installed
      : {
          ...installed,
          value: {
            ...installed.value,
            version: before,
            selected: null,
            remembered: choice,
          },
        },
  );
  const command = vi
    .spyOn(f.api.client, "workbenchCommand")
    .mockImplementation(async (request) => {
      if (request.kind === "restore-model") restored = true;
      return {
        kind: "ok",
        value: { kind: "accepted", commandId: request.commandId },
      };
    });
  submit?.();
  await flush();
  expect(command).not.toHaveBeenCalled();
  attachViewer();
  ready(); // a composed workbench, still without an unscoped model
  await f.settle();
  expect(command.mock.calls.map(([request]) => request)).toEqual([
    expect.objectContaining({
      kind: "restore-model",
      expected: before,
      location: { id: chat, cwd: "/fixture" },
      choice,
    }),
    expect.objectContaining({
      kind: "send",
      conversationId: chat,
      model: installed.value.version,
      text: "my draft",
    }),
  ]);
  expect(prepare).toHaveBeenCalledOnce();
});

it("a confirmed preparation that times out waiting for the committed viewer keeps the draft and does not report stale", async () => {
  const f = openedChat(true);
  await f.settle();
  prepare.mockImplementationOnce(
    async (_purpose, _signal, _location, progress) => {
      progress?.("confirmed");
      return epoch;
    },
  );
  const command = vi.spyOn(f.api.client, "workbenchCommand");
  submit?.();
  await flush(); // observer is ready, but no new committed allocation ticket
  await vi.advanceTimersByTimeAsync(SEND_PREPARATION_MS);
  const after = f.draw();
  expect(after.html).toContain(
    "Execution preparation was confirmed, but the message was not sent (timeout).",
  );
  expect(after.html).toContain("my draft");
  expect(command).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledOnce();
});

it("one explicit prepared Send uses only its own newly confirmed viewer, and its uncertain reply remains visible after a read retry", async () => {
  const f = openedChat(true);
  await f.settle();
  const models = vi
    .spyOn(f.api.client, "models")
    .mockResolvedValue(sendCatalog());
  const command = vi.spyOn(f.api.client, "workbenchCommand").mockResolvedValue({
    kind: "error",
    error: publicError("unavailable", "uncertain"),
  });
  submit?.();
  await flush();
  const preparing = f.draw();
  expect(preparing.html).toContain(
    '<span class="visually-hidden" role="status">Preparing execution for this Send…</span>',
  );
  expect(preparing.html).not.toContain('class="composer-status"');
  // The message is already the user's own row, over a reply slot that only spins.
  expect(chatSurface(preparing.html)).toMatch(echoRows("my draft"));
  expect(chatSurface(preparing.html)).toMatch(lockedEmpty);
  expect(preparing.html).not.toContain("Send outcome not yet confirmed");
  expect(command).not.toHaveBeenCalled();
  attachViewer();
  ready();
  await f.settle();
  expect(models).toHaveBeenCalled();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "send",
      conversationId: chat,
      text: "my draft",
    }),
  );
  connectionAction();
  const after = await f.settle();
  expect(after.html).toContain("Send outcome is unknown");
  expect(after.html).toContain("Send outcome not yet confirmed");
  expect(command).toHaveBeenCalledOnce();
  expect(prepare).toHaveBeenCalledOnce();
});

// The footer has its own permanent, unrelated observation control.
const chatSurface = (html: string) =>
  html.split('class="chat-workspace"')[1].split("</form>")[0];
const unknownSend =
  /Send outcome is unknown|Send outcome not yet confirmed|The last Send is not yet confirmed|>Refresh<\/button>/;
const routineReceipt =
  '<span class="ordinary-send-feedback visually-hidden" role="status"><span>Message received</span></span>';
const lockedDraft =
  /<textarea\b[^>]*(?:disabled|readOnly)[^>]*>my draft<\/textarea>/i;
/** The composer while this tab's own message stands in the transcript. */
const lockedEmpty = /<textarea\b[^>]*(?:disabled|readOnly)[^>]*><\/textarea>/i;
/** This tab's own message at once, over a reply slot that only spins. */
const echoRows = (text: string) =>
  new RegExp(
    `<section class="chat-turn chat-turn-echo" aria-label="Conversation turn"><article class="msg msg-user msg-echo"><div class="msg-meta"><span class="msg-role">You</span>(?:<time class="msg-time"[^>]*>[^<]*</time>)?</div><div class="msg-body"><div class="msg-text single"><p class="chat-echo-text">${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</p></div></div></article><article class="msg msg-assistant"><div class="msg-body"><p class="msg-working" role="status"><span class="working-spin" aria-hidden="true"></span><span class="visually-hidden">Working…</span></p></div></article></section>`,
  );
/** What nothing delivered waits as: its reason, then the way back. */
const undeliveredRow = (text: string, status: "failed" | "unknown") =>
  `<article class="chat-attempt chat-undelivered"><p class="chat-attempt-text">${text}</p><p class="inspector-note"><span class="ep-state ${status}">${status}</span> ${status === "failed" ? "Not delivered." : ""}</p>`;
const messageRows = (html: string) =>
  html.match(/<article class="msg msg-user">.*?<\/article>/gs)?.join("\n") ??
  "";
function expectRoutineReceipt(html: string) {
  expect(html).toContain(routineReceipt);
  expect(html.replace(routineReceipt, "")).not.toMatch(
    /Message received|messages received|Conversation updated/,
  );
}

it.each([
  "uncertain",
  "wrong receipt ID",
  "dispatch throws",
  "unrelated record",
] as const)(
  "reader before HTTP (%s): only a matching transcript settles the original Send",
  async (outcome) => {
    const f = openedChat(false);
    feedbackCells = { ordinary: [] };
    await f.settle();
    vi.spyOn(f.api.client, "models").mockResolvedValue(sendCatalog());
    type CommandReply = Awaited<
      ReturnType<typeof f.api.client.workbenchCommand>
    >;
    const { promise, resolve: finish, reject: fail } = deferred<CommandReply>();
    const command = vi
      .spyOn(f.api.client, "workbenchCommand")
      .mockReturnValue(promise);
    submit?.();
    await flush();
    expect(command).toHaveBeenCalledOnce();
    const [cmd] = command.mock.calls[0];
    expect(cmd).toMatchObject({ kind: "send", text: "my draft" });
    const match = outcome !== "unrelated record";
    const recordId = match ? cmd.commandId : id();
    // Identical text is *not* evidence of a match; only the read ID differs.
    const draft = /<textarea\b[^>]*>([^<]*)<\/textarea>/;
    const conversation = () => chatSurface(f.draw().html);
    const sending = conversation();
    // The message stands in the transcript at once; only the reply slot spins.
    expect(sending).toMatch(echoRows("my draft"));
    expect(sending).toMatch(lockedEmpty);
    expect(controls.get("Send")?.disabled).toBe(true);
    expect(sending).not.toMatch(unknownSend);
    expect(sending).not.toMatch(/Message received|composer-status/);
    submit?.();
    const previous = f.calls.length;
    f.stageMessage(recordId, "my draft");
    refreshConversation?.();
    await flush();
    expect(f.calls.slice(previous)).toContain("conversation-turn");
    // First render publishes the real reader's result; the committed effect
    // reconciles the pending ID. Neither phase can know the HTTP response.
    expect(conversation()).not.toMatch(unknownSend);
    const assertRecord = (html: string) => {
      expect(html).toContain(`data-lazy-id="${recordId}"`);
      expect(
        html.match(/<article class="msg msg-user">.*?<\/article>/s)?.[0],
      ).toContain(">my draft<");
      expect(html.match(draft)?.[1]).toBe("");
      // An unrelated record leaves this tab's own row in place (first as an
      // active echo, then as an undelivered row once the HTTP outcome settles).
      if (!match)
        expect(html).toMatch(
          /<p class="chat-(?:echo|attempt)-text">my draft<\/p>/,
        );
      if (match) expect(html).toContain(routineReceipt);
      expect(match ? html.replace(routineReceipt, "") : html).not.toMatch(
        /Message received|messages received/,
      );
    };
    const reconciled = conversation();
    assertRecord(reconciled);
    expect(reconciled).not.toMatch(unknownSend);
    if (match) expect(reconciled).not.toContain("Conversation updated");

    if (outcome === "dispatch throws") fail(new Error("unavailable"));
    else if (outcome === "wrong receipt ID")
      finish({ kind: "ok", value: { kind: "accepted", commandId: id() } });
    else
      finish({ kind: "error", error: publicError("unavailable", "uncertain") });
    await flush();
    const after = conversation();
    assertRecord(after);
    if (match) {
      expect(after).not.toMatch(unknownSend);
      expect(after).not.toContain("Conversation updated");
      expect(after.match(/<textarea\b[^>]*>/)?.[0]).not.toMatch(
        /disabled|readOnly/i,
      );
    } else {
      expect(after).toMatch(lockedEmpty);
      expect(after).toContain(undeliveredRow("my draft", "unknown"));
      expect(after).toContain(">Put back in the message box</button>");
      expect(after).toContain("Send outcome is unknown");
      expect(after).toContain("The last Send is not yet confirmed");
      expect(after).toContain(`<code>${cmd.commandId}</code>`);
      expect(after).toContain(">Refresh</button>");
      expect(controls.get("Send")?.disabled).toBe(true);
      const beforeObserve = f.calls.length;
      submit?.();
      controls.get("Refresh")?.onClick();
      const observed = await f.settle();
      expect(f.calls.slice(beforeObserve)).toContain("conversation");
      expect(observed.html).toContain(`<code>${cmd.commandId}</code>`);
      assertRecord(observed.html);
    }
    expect(command).toHaveBeenCalledOnce();
  },
);

it.each(["none", "accepted", "uncertain"] as const)(
  "show latest while a pinned Send is still in HTTP: %s settles the original ID on the selected branch",
  async (outcome) => {
    const leaf = id();
    const f = openedChat(false, { leaf });
    feedbackCells = { ordinary: [] };
    f.stageMessage(id(), "Latest branch");
    expect(messageRows((await f.settle()).html)).toContain(">Pinned message<");
    vi.spyOn(f.api.client, "models").mockResolvedValue(sendCatalog());
    const reply =
      deferred<Awaited<ReturnType<typeof f.api.client.workbenchCommand>>>();
    const command = vi
      .spyOn(f.api.client, "workbenchCommand")
      .mockReturnValue(reply.promise);
    submit?.();
    await flush();
    expect(command).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "send", head: leaf, text: "my draft" }),
    );
    const [{ commandId }] = command.mock.calls[0];
    expect(f.draw().html).toContain(">Show the latest</button>");
    // On the branch it was written on, the message already stands in the
    // transcript; the draft is only hidden behind it.
    expect(chatSurface(f.draw().html)).toMatch(echoRows("my draft"));
    const beforeSwitch = f.headReads.length;
    controls.get("Show the latest")?.onClick();
    const waiting = chatSurface((await f.settle()).html);
    expect(f.headReads.slice(beforeSwitch)).toEqual([null]);
    expect(messageRows(waiting)).toContain(">Latest branch<");
    expect(waiting).toMatch(lockedDraft);
    expect(waiting).toContain(
      '<span class="visually-hidden" role="status">Sending…</span>',
    );
    expect(waiting).not.toMatch(unknownSend);
    expect(waiting).not.toMatch(/composer-status|Message received/);
    expect(controls.get("Send")?.disabled).toBe(true);
    submit?.(); // Even the new branch's handler cannot resubmit this draft.

    reply.resolve(
      outcome === "accepted"
        ? { kind: "ok", value: { kind: "accepted", commandId } }
        : { kind: "error", error: publicError("conflict", outcome) },
    );
    await flush();
    const after = (await f.settle()).html;
    const surface = chatSurface(after);
    expect(messageRows(surface)).toContain(">Latest branch<");
    expect(messageRows(surface)).not.toMatch(/my draft|Pinned message/);
    if (outcome === "uncertain") {
      expect(surface).toMatch(lockedDraft);
      expect(surface).toContain("Send outcome is unknown");
      expect(surface).toContain("The last Send is not yet confirmed");
      expect(surface).toContain(`<code>${commandId}</code>`);
      expect(surface).toContain(">Refresh</button>");
      expect(controls.get("Send")?.disabled).toBe(true);
      const reads = f.headReads.length;
      submit?.();
      controls.get("Refresh")?.onClick();
      expect((await f.settle()).html).toContain(`<code>${commandId}</code>`);
      expect(f.headReads.length).toBeGreaterThan(reads);
    } else {
      expect(surface).not.toMatch(unknownSend);
      expect(surface.match(/<textarea\b[^>]*>/)?.[0]).not.toMatch(
        /disabled|readOnly/i,
      );
      if (outcome === "none") {
        expect(surface).toMatch(/>my draft<\/textarea>/);
        expect(controls.get("Send")?.disabled).toBe(false);
        expect(after).toContain(
          '<span class="notice-text">The message was not accepted (conflict). Its draft is kept.</span>',
        );
      } else {
        expect(surface).toMatch(/<textarea\b[^>]*><\/textarea>/);
        expectRoutineReceipt(surface);
      }
    }
    expect(f.headReads.slice(beforeSwitch)).not.toContain(leaf);
    expect(command).toHaveBeenCalledOnce();
  },
);

it.each(["retired attempt", "replaced suffix"])(
  "an accepted message replacing the %s is never a visible update about the conversation",
  async (path) => {
    const f = openedChat(false);
    feedbackCells = { ordinary: [] };
    for (let i = 0; i < 4; i++) f.stageMessage(id(), `Prior ${i}`);
    if (path === "retired attempt")
      f.readback.attempt = {
        commandId: id(),
        text: "Earlier failed attempt",
        status: "failed",
        notice: "not saved",
      };
    await f.settle();
    vi.spyOn(f.api.client, "models").mockResolvedValue(sendCatalog());
    const command = vi
      .spyOn(f.api.client, "workbenchCommand")
      .mockImplementation(async ({ commandId }) => ({
        kind: "ok",
        value: { kind: "accepted", commandId },
      }));
    const release = f.holdHead(null);
    submit?.();
    await flush();
    expect(command).toHaveBeenCalledTimes(1);
    const [{ commandId }] = command.mock.calls[0];
    if (path === "replaced suffix") f.latest.splice(1); // new latest path shares only its first turn
    f.readback.attempt = null;
    f.stageMessage(commandId, "my draft", "running");
    f.live.commandId = commandId;
    release();
    const html = (await f.settle()).html;
    expect(messageRows(html)).toContain(">my draft<");
    expectRoutineReceipt(html);
    f.stageMessage(id(), "Another client", "running");
    refreshConversation?.();
    expect((await f.settle()).html).not.toContain("Conversation updated");
  },
);

it.each([
  "another local Send prepares",
  "another client queues a turn",
] as const)(
  "feedback follows the displayed turn of A when %s",
  async (order) => {
    const f = openedChat(false);
    feedbackCells = { ordinary: [] };
    await f.settle();
    const models = vi
      .spyOn(f.api.client, "models")
      .mockResolvedValue(sendCatalog());
    const command = vi
      .spyOn(f.api.client, "workbenchCommand")
      .mockImplementation(async ({ commandId }) => ({
        kind: "ok",
        value: { kind: "accepted", commandId },
      }));
    const before = f.headReads.length;
    const release = f.holdHead(null);
    submit?.();
    await flush();
    const [{ commandId: a }] = command.mock.calls[0];
    const accepted = (await f.settle()).html;
    expect(f.headReads.length).toBeGreaterThan(before);
    expectRoutineReceipt(accepted);
    expect(messageRows(accepted)).toBe("");

    const second = deferred<ReturnType<typeof sendCatalog>>();
    if (order === "another local Send prepares") {
      typeDraft?.("second local draft");
      expect(f.draw().html).toContain("second local draft</textarea>");
      models.mockReturnValueOnce(second.promise);
      const beforeB = models.mock.calls.length;
      submit?.();
      await flush();
      expect(models.mock.calls.length).toBe(beforeB + 1);
      expect(f.draw().html).toContain(
        '<span class="visually-hidden" role="status">Sending…</span>',
      );
      f.stageMessage(a, "my draft");
    } else {
      f.live.commandId = a;
      f.stageMessage(a, "my draft", "running");
    }
    release();
    const shown = await f.settle();
    expect(messageRows(shown.html)).toContain(">my draft<");
    expectRoutineReceipt(shown.html);
    expect(command).toHaveBeenCalledOnce();
    if (order === "another local Send prepares") {
      second.resolve(sendCatalog());
      await flush();
      expect(
        command.mock.calls.map(([cmd]) => cmd.kind === "send" && cmd.text),
      ).toEqual(["my draft", "second local draft"]);
    } else {
      // The root summary still points at A. This turn has its own identity.
      f.stageMessage(id(), "Another client's queued input", "running");
      refreshConversation?.();
      const queued = (await f.settle()).html;
      expect(messageRows(queued)).toContain(
        "Another client&#x27;s queued input",
      );
      // Another client's turn is not a flash over this conversation either.
      expect(queued).not.toContain("Conversation updated");
      expect(command).toHaveBeenCalledOnce();
    }
  },
);

it("a recovered pending Send offers a read of the original command, never a resend", async () => {
  const commandId = id();
  const f = openedChat(false, { pending: commandId });
  const command = vi.spyOn(f.api.client, "workbenchCommand");
  const before = await f.settle();
  expect(before.html).toContain(`<code>${commandId}</code>`);
  expect(before.html).toContain(
    'class="composer-status" role="status">The last Send is not yet confirmed.',
  );
  expect(controls.get("Send")?.disabled).toBe(true);
  const readsBefore = f.calls.length;
  submit?.();
  controls.get("Refresh")?.onClick();
  const after = await f.settle();
  expect(f.calls.slice(readsBefore)).toContain("conversation");
  expect(after.html).toContain(`<code>${commandId}</code>`);
  expect(after.html).toContain("my draft");
  expect(command).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it.each([
  "resolve by observing",
  "observe after failed first read",
  "already recorded",
  "no model marker",
] as const)(
  "stored command (%s): only a newly observed message announces its receipt",
  async (order) => {
    const commandId = id();
    const f = openedChat(false, {
      pending: commandId,
      modelCommand: order === "no model marker" ? undefined : commandId,
    });
    feedbackCells = { ordinary: [] };
    const command = vi.spyOn(f.api.client, "workbenchCommand");
    const text = "The recorded message";
    const firstReadFailed = order === "observe after failed first read";
    if (firstReadFailed) f.failures.add("conversation");
    if (order === "already recorded") f.stageMessage(commandId, text);
    const initial = await f.settle();
    expect(initial.html).not.toMatch(/Message received|Conversation updated/);
    if (order !== "already recorded") {
      expect(initial.html).toContain(`<code>${commandId}</code>`);
      expect(initial.html).toMatch(lockedDraft);
      expect(chatSurface(initial.html)).toContain(">Refresh</button>");
      if (firstReadFailed) {
        expect(initial.details).toContain("Conversation read: unavailable.");
        expect(f.calls).not.toContain("conversation-turn");
        f.failures.clear();
      }
      expect(controls.get("Send")?.disabled).toBe(true);
      const readsBefore = f.calls.length;
      f.stageMessage(commandId, text); // only the button issues the read
      controls.get("Refresh")?.onClick();
      await flush();
      expect(f.calls.slice(readsBefore)).toContain("conversation-turn");
    }
    const frames = [f.draw().html, f.draw().html, f.draw().html];
    const announce = order === "resolve by observing" || firstReadFailed;
    for (const [i, html] of frames.entries()) {
      expect(
        html.match(/<article class="msg msg-user">.*?<\/article>/s)?.[0],
      ).toContain(`>${text}<`);
      expect(html.includes(routineReceipt)).toBe(announce && i > 0);
      expect(html.replace(routineReceipt, "")).not.toMatch(
        /Message received|messages received/,
      );
      // Without a model marker there is no evidence for silencing an independent turn.
      if (order !== "no model marker")
        expect(html).not.toContain("Conversation updated");
    }
    const composer = frames[2].match(
      /<form class="chat-composer"[^>]*>.*?<\/form>/s,
    )?.[0];
    const textarea = composer?.match(/(<textarea\b[^>]*>)([^<]*)<\/textarea>/);
    expect(textarea).toBeTruthy();
    expect(textarea?.[2]).toBe("my draft");
    expect(textarea?.[1]).not.toMatch(/\s(?:disabled|readonly)\b/i);
    expect(frames[2]).not.toContain(`<code>${commandId}</code>`);
    expect(command).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  },
);

it("a recovered ordinary Send follows a commands-only pinned confirmation by reading latest, not by inserting the message", async () => {
  const pending = id(),
    leaf = id();
  const f = openedChat(false, {
    leaf,
    pending,
    modelCommand: pending,
    presentation: { view: leaf },
  });
  feedbackCells = { ordinary: [] };
  const command = vi.spyOn(f.api.client, "workbenchCommand");
  const release = f.holdHead(null);
  const initial = (await f.settle()).html;
  expect(messageRows(initial)).toContain(">Pinned message<");
  expect(initial).toMatch(lockedDraft);
  expect(initial).toContain(`<code>${pending}</code>`);
  expect(chatSurface(initial)).toContain(">Refresh</button>");
  expect(initial).not.toMatch(/Message received|Conversation updated/);
  expect(f.headReads).toEqual([leaf]);

  f.commands.push(pending); // Session-wide ID in the old head; its branch has no such turn.
  f.stageMessage(pending, "Recorded on latest");
  controls.get("Refresh")?.onClick();
  await flush();
  const pinned = f.draw().html;
  expect(messageRows(pinned)).toContain(">Pinned message<");
  expect(messageRows(pinned)).not.toContain("Recorded on latest");
  const waiting = (await f.settle()).html;
  expect(f.headReads).toEqual([leaf, leaf, null]);
  expectRoutineReceipt(waiting);
  expect(messageRows(waiting)).not.toContain("Recorded on latest");
  expect(chatSurface(waiting)).not.toMatch(unknownSend);
  release();
  const latest = (await f.settle()).html;
  expect(messageRows(latest)).toContain(">Recorded on latest<");
  expect(messageRows(latest)).not.toContain("Pinned message");
  expect(latest).not.toContain(">Show the latest</button>");
  expectRoutineReceipt(latest);
  expect(command).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it("the recovered exitRevision silences only the ordinary Send's own mode exit and proposal withdrawal", async () => {
  const pending = id(),
    exitRevision = 8;
  const f = openedChat(false, {
    pending,
    modelCommand: pending,
    presentation: { view: null, exitRevision },
  });
  feedbackCells = { ordinary: [] };
  const command = vi.spyOn(f.api.client, "workbenchCommand");
  f.stageMessage(id(), "Before exit");
  f.mode.enabled = true;
  f.mode.revision = exitRevision;
  f.mode.proposal = {
    id: id(),
    digest: hash,
    observation: hash,
    epoch,
    cwd: "/fixture",
    model: sendCatalog().value.version,
    plan: plan(),
  };
  const initial = (await f.settle()).html;
  expect(initial).toContain(`<code>${pending}</code>`);
  expect(initial).toContain(">View current plan</button>");
  expect(initial.indexOf("View current plan")).toBeGreaterThan(
    initial.indexOf('class="composer-dock"'),
  );
  expect(initial).not.toContain("current-plan-trigger");
  expect(initial).toContain('class="mode-toggle on"');
  expect(initial).not.toMatch(/Message received|Conversation updated/);
  f.stageMessage(pending, "Sent on exit");
  controls.get("Refresh")?.onClick();
  const confirmed = (await f.settle()).html;
  expectRoutineReceipt(confirmed);
  expect(messageRows(confirmed)).toContain(">Sent on exit<");

  Object.assign(f.mode, {
    head: pending,
    revision: exitRevision + 1,
    enabled: false,
    proposal: null,
  });
  await vi.advanceTimersByTimeAsync(10000); // mode and transcript have independent polling clocks
  const exited = (await f.settle()).html;
  expect(exited).not.toContain(">View current plan</button>");
  expect(exited).toContain('class="mode-toggle off"');
  expectRoutineReceipt(exited);
  Object.assign(f.mode, {
    head: id(),
    revision: exitRevision + 2,
    enabled: true,
  });
  await vi.advanceTimersByTimeAsync(10000);
  const independent = (await f.settle()).html;
  expect(independent).toContain('class="mode-toggle on"');
  expect(independent).not.toContain("Conversation updated");
  expect(command).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it("clicking New conversation enters the centered new view immediately without flashing reading notices, and repeating it on an empty new conversation keeps the same session", async () => {
  const f = openedChat(true);
  vi.stubGlobal("location", window.location);
  await f.settle();
  const initialId = sidebar.conversationId;
  sidebar.onNewConversation?.();
  // Simulates React remounting ChatWorkspace on the new key (empty draft).
  chatCells.length = 0;
  // First render after clicking New conversation (before its reads settle) is
  // already in the centered new-conversation state with no reading flash.
  const firstFrame = f.draw();
  const createdId = sidebar.conversationId;
  expect(createdId).toBeTruthy();
  expect(createdId).not.toBe(initialId);
  expect(chatProps?.freshNew).toBe(true);
  expect(firstFrame.html).toContain('data-entry="new"');
  expect(firstFrame.html).not.toContain('class="conversation-header"');
  expect(firstFrame.html).toContain("chat-welcome");
  expect(firstFrame.html).not.toContain("What would you like to work on?");
  expect(firstFrame.html).not.toContain("Reading this conversation…");
  expect(firstFrame.html).not.toContain(
    "Sending is unavailable until the conversation is read",
  );
  await f.settle();
  const settledReads = f.calls.filter((kind) => kind === "conversation").length;
  const focusBefore = chatProps?.focusRequest ?? 0;
  // Clicking New conversation again while already on this empty new chat keeps
  // the exact same conversation ID without remounting or re-reading, and asks
  // the mounted editor to focus.
  sidebar.onNewConversation?.();
  const repeated = f.draw();
  expect(sidebar.conversationId).toBe(createdId);
  expect(chatProps?.focusRequest).toBe(focusBefore + 1);
  expect(repeated.html).toContain('data-entry="new"');
  expect(f.calls.filter((kind) => kind === "conversation")).toHaveLength(
    settledReads,
  );
  expect(prepare).not.toHaveBeenCalled();
});

/** What a sighted reader sees of the page: every visually hidden span removed. */
function seen(html: string) {
  return html.replace(/<span class="visually-hidden"[^>]*>.*?<\/span>/gs, "");
}
const readFrame = (word: string) =>
  `<div class="chat-reading-shell" role="status"><div class="chat-reading-skeleton" aria-hidden="true"><span class="chat-reading-bar user"></span><span class="chat-reading-bar reply long"></span><span class="chat-reading-bar reply short"></span></div><span class="visually-hidden">${word}</span></div>`;
it("a selected conversation shows only reading silhouettes in the shell's frame before its project is observed", () => {
  const options = { project: true };
  const pending = render("en", options).html;
  expect(pending).not.toContain('class="chat-workspace"');
  expect(pending).toContain(readFrame("Reading this conversation…"));
  expect(seen(pending)).not.toContain("Reading this conversation…");
  expect(seen(pending)).not.toContain(
    'panel-empty" role="status">Reading this conversation…',
  );
  const zhPending = render("zh", options).html;
  expect(zhPending).toContain(readFrame("正在读取对话…"));
  expect(seen(zhPending)).not.toContain("正在读取对话…");
  observed();
  const mounted = render("en", options).html;
  expect(mounted).toContain('class="chat-workspace"');
  expect(mounted).not.toContain('class="chat-reading-shell"');
  expect(prepare).not.toHaveBeenCalled();
});
it("a selected conversation shows only reading silhouettes on a direct owner until its workspace is read", () => {
  const pending = render().html;
  expect(pending).not.toContain('class="chat-workspace"');
  expect(pending).toContain(readFrame("Reading this conversation…"));
  expect(seen(pending)).not.toContain("Reading this conversation…");
  ready();
  const mounted = render().html;
  expect(mounted).toContain('class="chat-workspace"');
  expect(mounted).not.toContain('class="chat-reading-shell"');
});
