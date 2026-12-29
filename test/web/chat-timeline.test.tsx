// Controlled hook lifetimes and deferred reads; not a mounted DOM or browser.
import {
  Children,
  type ComponentProps,
  type EffectCallback,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useSyncExternalStore,
} from "react";
import { afterEach, expect, it, vi } from "vitest";
import { newDesign, reviseDesign } from "../../src/service/contracts/design.ts";
import type { ChoiceVersion } from "../../src/service/contracts/models.ts";
import {
  type CadenceConversation,
  type ChatStep,
  type ChatTreeNode,
  type ChatTurn,
  decodeWorkbenchResult,
  type WorkbenchCommand,
  type WorkbenchRead,
  type WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError, type Reply } from "../../src/service-contract.ts";
import {
  ConversationReader,
  type LoadedTurn,
  type TurnSource,
} from "../../web/src/client/conversation-reader";
import { useConversation } from "../../web/src/client/use-conversation";
import { useWorkbench } from "../../web/src/client/use-workbench";
import { CopyButton } from "../../web/src/components/rich/CopyButton";
import { Markdown, MarkdownBody } from "../../web/src/components/rich/Markdown";
import { StreamMarkdown } from "../../web/src/components/StreamMarkdown";
import { CollapsibleHead } from "../../web/src/components/transcript/CollapsibleHead";
import { LazyMount } from "../../web/src/components/transcript/LazyMount";
import { ChatComposer } from "../../web/src/components/workspace/ChatComposer";
import {
  StepText,
  ToolStep,
} from "../../web/src/components/workspace/ChatSteps";
import { ChatTurnView } from "../../web/src/components/workspace/ChatTurnView";
import { ChatWelcome } from "../../web/src/components/workspace/ChatWelcome";
import {
  ChatWorkspace,
  READING_GRACE_MS,
} from "../../web/src/components/workspace/ChatWorkspace";
import { ChatComposerDock } from "../../web/src/components/workspace/chat/ChatComposerDock";
import { ChatHeader } from "../../web/src/components/workspace/chat/ChatHeader";
import { ChatTranscript } from "../../web/src/components/workspace/chat/ChatTranscript";
import {
  DesignCard,
  DesignLine,
} from "../../web/src/components/workspace/DesignCard";
import { FileChangeCard } from "../../web/src/components/workspace/FileChangeCard";
import { QuestionRail } from "../../web/src/components/workspace/QuestionRail";
import { RetainedStepResult } from "../../web/src/components/workspace/RetainedStepResult";
import { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import { useStepDetail } from "../../web/src/components/workspace/turn-source";
import { WaitingMessages } from "../../web/src/components/workspace/WaitingMessages";
import { WorkflowAgentView } from "../../web/src/components/workspace/WorkflowAgentView";
import {
  WorkflowCard,
  WorkflowLine,
} from "../../web/src/components/workspace/WorkflowPanel";
import { RoleEditor } from "../../web/src/components/workspace/WorkflowRoleModels";
import { RunTimeline } from "../../web/src/components/workspace/workflow/RunTimeline";
import { translate } from "../../web/src/i18n/locale";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
import {
  type IndependentCase,
  type IndependentCheckpoint,
  independentFixtureIds,
  independentRead,
  independentResults,
  independentScenarios,
  independentTimeline,
  type TimelineOrder,
} from "../helpers/runtime-timeline.ts";
import { plan } from "../helpers/workflow-plan.ts";
import { transport } from "./fixtures";
import { useTimelineStore } from "./timeline-store-fixture";

const hooks = vi.hoisted(() => ({
  cursor: 0,
  cells: [] as {
    value: unknown;
    deps?: readonly unknown[];
    cleanup?: () => void;
  }[],
  effects: new Map<number, EffectCallback>(),
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const changed = (old?: readonly unknown[], next?: readonly unknown[]) =>
    !old ||
    !next ||
    old.length !== next.length ||
    next.some((v, i) => !Object.is(v, old[i]));
  const effect = (callback: EffectCallback, deps?: readonly unknown[]) => {
    const index = hooks.cursor++;
    const prior = hooks.cells[index];
    if (!prior || changed(prior.deps, deps)) {
      hooks.cells[index] = { value: undefined, deps, cleanup: prior?.cleanup };
      hooks.effects.set(index, callback);
    }
  };
  const memo = (factory: () => unknown, deps?: readonly unknown[]) => {
    const index = hooks.cursor++;
    const prior = hooks.cells[index];
    if (!prior || changed(prior.deps, deps))
      hooks.cells[index] = { value: factory(), deps };
    return hooks.cells[index].value;
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      hooks.cells[index] ??= {
        value: typeof initial === "function" ? initial() : initial,
      };
      const cell = hooks.cells[index];
      return [
        cell.value,
        (update: unknown) => {
          cell.value =
            typeof update === "function" ? update(cell.value) : update;
        },
      ];
    },
    useReducer: (
      reduce: (state: unknown, action: unknown) => unknown,
      initial: unknown,
    ) => {
      const index = hooks.cursor++;
      hooks.cells[index] ??= { value: initial };
      const cell = hooks.cells[index];
      return [
        cell.value,
        (action: unknown) => {
          cell.value = reduce(cell.value, action);
        },
      ];
    },
    useId: () => "fixture-id",
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      hooks.cells[index] ??= { value: { current: initial } };
      return hooks.cells[index].value;
    },
    useMemo: memo,
    useCallback: (fn: unknown, deps: readonly unknown[]) =>
      memo(() => fn, deps),
    useEffect: effect,
    useLayoutEffect: effect,
    useSyncExternalStore: ((...args) =>
      useTimelineStore(...args)) satisfies typeof actual.useSyncExternalStore,
  };
});
// Only the workspace cases supply observations; the hook lifecycle cases below
// still use the real readers. No service/SDK implementation enters this fixture.
const workspace = vi.hoisted(() => ({
  conversation: undefined as ReturnType<typeof useConversation> | undefined,
  nodes: [] as ChatTreeNode[],
  runs: new Map<string, WorkflowRun>(),
  no: () => {},
  mockWorkbench: false,
  modeActive: false,
  design: undefined as ReturnType<typeof newDesign> | undefined,
  state: undefined as CadenceConversation | undefined,
  version: undefined as ChoiceVersion | undefined,
  refreshMode: vi.fn(),
  modeError: "",
  modelCatalog: vi.fn(),
  t: (key: string) => key,
}));
vi.mock("../../web/src/client/use-conversation", async (original) => {
  const actual =
    await original<typeof import("../../web/src/client/use-conversation")>();
  return {
    ...actual,
    useConversation: (...args: Parameters<typeof useConversation>) =>
      // biome-ignore lint/correctness/useHookAtTopLevel: Each controlled test keeps one fixed observation source.
      workspace.conversation ?? actual.useConversation(...args),
  };
});
vi.mock("../../web/src/client/use-workbench", async (original) => {
  const actual =
    await original<typeof import("../../web/src/client/use-workbench")>();
  return {
    ...actual,
    useWorkbench: (...args: Parameters<typeof useWorkbench>) =>
      workspace.mockWorkbench
        ? {
            refresh:
              args[1]?.kind === "cadence-conversation"
                ? workspace.refreshMode
                : workspace.no,
            error:
              args[1]?.kind === "cadence-conversation"
                ? workspace.modeError
                : undefined,
            value:
              args[1]?.kind === "conversation-context"
                ? {
                    kind: "conversation-context",
                    context: {
                      id: "chat",
                      cwd: "/project",
                      revision: 0,
                      model: null,
                    },
                  }
                : {
                    kind: "cadence-conversation",
                    state: workspace.state ?? {
                      id: "chat",
                      enabled: workspace.modeActive,
                      design: workspace.design,
                      revision: workspace.design?.revision ?? 0,
                      runs: [],
                      head: null,
                      proposal: null,
                    },
                  },
          }
        : // biome-ignore lint/correctness/useHookAtTopLevel: Each controlled test keeps one fixed observation source.
          actual.useWorkbench(...args),
  };
});
vi.mock("../../web/src/client/conversation-tree", async (original) => ({
  ...(await original<
    typeof import("../../web/src/client/conversation-tree")
  >()),
  useConversationTree: () => ({
    tree: { nodes: workspace.nodes, truncated: false, leaf: "leaf" },
    current: true,
    refresh: workspace.no,
  }),
}));
vi.mock("../../web/src/client/use-model-catalog", () => ({
  useModelCatalog: (...args: unknown[]) => {
    workspace.modelCatalog(...args);
    return {
      loading: false,
      catalog: workspace.version && { version: workspace.version, entries: [] },
      reread: workspace.no,
      isCurrent: () => true,
    };
  },
}));
vi.mock("../../web/src/client/use-workflow-runs", () => ({
  useWorkflowRuns: () => ({ runs: workspace.runs, unreadable: new Set() }),
}));
vi.mock("../../web/src/components/workspace/ChatImages", () => ({
  useImageDraft: () => ({
    files: [],
    remove: workspace.no,
    add: workspace.no,
    replace: workspace.no,
    key: workspace.no,
  }),
}));
vi.mock("../../web/src/i18n/locale", async (original) => ({
  ...(await original<typeof import("../../web/src/i18n/locale")>()),
  useT: () => ({ t: workspace.t, tx: workspace.t, locale: "en" }),
}));
function render<T>(hook: () => T): T {
  hooks.cursor = 0;
  return hook();
}
function commit() {
  const effects = [...hooks.effects];
  hooks.effects.clear();
  for (const [index, effect] of effects) {
    hooks.cells[index].cleanup?.();
    const cleanup = effect();
    hooks.cells[index].cleanup =
      typeof cleanup === "function" ? cleanup : undefined;
  }
}
const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
// A child gets its own hook cells, addressed by the ancestor/child keys the
// actual element tree supplies. This is not a React DOM reconciler.
const children = new Map<string, Pick<typeof hooks, "cells" | "effects">>();
function child<T>(key: string, body: () => T): T {
  const parent = {
    cells: hooks.cells,
    effects: hooks.effects,
    cursor: hooks.cursor,
  };
  const scope = children.get(key) ?? { cells: [], effects: new Map() };
  children.set(key, scope);
  Object.assign(hooks, scope);
  try {
    return render(body);
  } finally {
    Object.assign(hooks, parent);
  }
}
afterEach(() => {
  for (const scope of [hooks, ...children.values()])
    for (const cell of scope.cells) cell.cleanup?.();
  hooks.cells = [];
  hooks.cursor = 0;
  hooks.effects.clear();
  children.clear();
  workspace.conversation = undefined;
  workspace.mockWorkbench = false;
  workspace.modeActive = false;
  workspace.design = workspace.state = workspace.version = undefined;
  workspace.refreshMode.mockReset();
  workspace.modeError = "";
  workspace.t = (key: string) => key;
  workspace.nodes = [];
  workspace.runs = new Map();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("observes a mutable external store across draw, commit and subscription cleanup", () => {
  const store = (initial: number) => {
    let value = initial;
    const listeners = new Set<() => void>();
    return {
      listeners,
      getSnapshot: vi.fn(() => value),
      subscribe(notify: () => void) {
        listeners.add(notify);
        return () => listeners.delete(notify);
      },
      write(next: number) {
        value = next;
        for (const notify of listeners) notify();
      },
    };
  };
  const first = store(1);
  const second = store(4);
  const draw = (source: typeof first) =>
    render(() =>
      useSyncExternalStore(source.subscribe, source.getSnapshot, () => -1),
    );
  expect(draw(first)).toBe(1);
  expect(first.listeners.size).toBe(0);
  first.write(2);
  commit();
  expect(first.getSnapshot).toHaveLastReturnedWith(2);
  expect(first.listeners.size).toBe(1);
  first.write(3);
  expect(first.getSnapshot).toHaveLastReturnedWith(3);
  expect(draw(first)).toBe(3);
  expect(draw(second)).toBe(4);
  expect(first.listeners.size).toBe(1);
  expect(second.listeners.size).toBe(0);
  commit();
  expect(first.listeners.size).toBe(0);
  expect(second.listeners.size).toBe(1);
  for (const cell of hooks.cells) {
    cell.cleanup?.();
    cell.cleanup = undefined;
  }
  expect(second.listeners.size).toBe(0);
});

function fixture() {
  const requests: {
    signal: AbortSignal;
    resolve(value: { text: string; args: string }): void;
    reject(error: Error): void;
  }[] = [];
  const detail = vi.fn(
    (_index: number, _parts: number, signal: AbortSignal) =>
      new Promise<{ text: string; args: string }>((resolve, reject) => {
        requests.push({ signal, resolve, reject });
      }),
  );
  const step: ChatStep = {
    id: "preview",
    renderId: "capture:m:2",
    version: "v1",
    state: "running",
    role: "tool",
    parts: 1,
    text: "",
    clipped: false,
    error: false,
    name: "bash",
    target: "",
  };
  const turn: TurnSource = {
    renderId: "command:user",
    header: {
      id: "turn",
      status: "running",
      steps: 1,
      stable: 0,
      entry: null,
      at: 0,
      notice: "",
      omitted: { thinking: false, other: false, media: false },
    },
    steps: [step],
    detail,
  };
  return { step, turn, requests, detail };
}

it.each([
  [59_499, "59s"],
  [59_500, "1m0s"],
  [119_999, "2m0s"],
] as const)("shows the rounded tool duration for %i ms", (ms, expected) => {
  const { turn, step } = fixture();
  step.durationMs = ms;
  const tree = render(() => ToolStep({ turn, index: 0, step }));
  const head = elements<ComponentProps<typeof CollapsibleHead>>(
    tree,
    CollapsibleHead,
  )[0];
  expect(words(head.props.summary).seen).toContain(expected);
});

it("reads only opened details, refreshes equal-part revisions and every reply terminal transition", async () => {
  const { turn, step, requests, detail } = fixture();
  render(() => useStepDetail(turn, 0, step, false));
  commit();
  expect(detail).not.toHaveBeenCalled();
  render(() => useStepDetail(turn, 0, step, true));
  commit();
  requests[0].resolve({ text: "first", args: "{}" });
  await settle();
  expect(render(() => useStepDetail(turn, 0, step, true)).value?.text).toBe(
    "first",
  );
  const changed = { ...step, version: "v2" };
  // Pending update keeps the text already displayed, not a blank loading card.
  expect(render(() => useStepDetail(turn, 0, changed, true)).value?.text).toBe(
    "first",
  );
  commit();
  expect(detail).toHaveBeenCalledTimes(2);
  requests[1].resolve({ text: "changed, still one part", args: "{}" });
  await settle();
  expect(render(() => useStepDetail(turn, 0, changed, true)).value?.text).toBe(
    "changed, still one part",
  );
  let calls = 2;
  for (const status of [
    "completed",
    "failed",
    "canceled",
    "unknown",
  ] as const) {
    const final = { ...turn, header: { ...turn.header, status } };
    render(() => useStepDetail(final, 0, changed, true));
    commit();
    expect(detail).toHaveBeenCalledTimes(++calls);
    requests[calls - 1].resolve({ text: status, args: "{}" });
    await settle();
    expect(
      render(() => useStepDetail(final, 0, changed, true)).value?.text,
    ).toBe(status);
  }
  render(() => useStepDetail(turn, 0, changed, false));
  commit();
  expect(requests[calls - 1].signal.aborted).toBe(true);
  expect(detail).toHaveBeenCalledTimes(calls);
});

it("ignores late success before effect cleanup, after closing, on a newer revision and after navigation", async () => {
  const { turn, step, requests } = fixture();
  render(() => useStepDetail(turn, 0, step, true));
  commit();
  const next = { ...step, version: "v2" };
  render(() => useStepDetail(turn, 0, next, true));
  requests[0].resolve({ text: "obsolete revision", args: "" });
  await settle();
  expect(
    render(() => useStepDetail(turn, 0, next, true)).value,
  ).toBeUndefined();
  commit();
  render(() => useStepDetail(turn, 0, next, false));
  requests[1].resolve({ text: "closed reply", args: "" });
  await settle();
  expect(
    render(() => useStepDetail(turn, 0, next, false)).value,
  ).toBeUndefined();
  commit();
  render(() => useStepDetail(turn, 0, next, true));
  commit();
  const other = {
    ...turn,
    renderId: "another-session-user",
    header: { ...turn.header, id: "other" },
  };
  render(() => useStepDetail(other, 0, next, true));
  requests[2].resolve({ text: "wrong session", args: "" });
  await settle();
  expect(
    render(() => useStepDetail(other, 0, next, true)).value,
  ).toBeUndefined();
  commit();
  requests[3].resolve({ text: "current", args: "" });
  await settle();
  expect(render(() => useStepDetail(other, 0, next, true)).value?.text).toBe(
    "current",
  );
});

it("keeps a readable detail through coordinate/preview handoff and legacy history remains lazy", async () => {
  const { turn, step, requests } = fixture();
  render(() => useStepDetail(turn, 0, step, true));
  commit();
  requests[0].resolve({ text: "visible", args: "" });
  await settle();
  const durable = { ...turn, header: { ...turn.header, id: "pi-user" } };
  const moved = { ...step, id: "pi-entry:2" };
  expect(render(() => useStepDetail(durable, 3, moved, true)).value?.text).toBe(
    "visible",
  );
  commit();
  expect(requests).toHaveLength(2);
  const legacy = {
    ...moved,
    renderId: undefined,
    version: undefined,
    state: undefined,
  };
  expect(
    render(() => useStepDetail(durable, 3, legacy, false)).value,
  ).toBeUndefined();
  commit();
  expect(requests).toHaveLength(2);
});

it("workflow polling reads a final snapshot when the interval stops and retires a pending live read", async () => {
  vi.useFakeTimers();
  const requests: { signal?: AbortSignal; resolve(value: unknown): void }[] =
    [];
  const client = {
    workbenchRead: vi.fn(
      (_request: unknown, signal?: AbortSignal) =>
        new Promise((resolve) => {
          requests.push({ signal, resolve });
        }),
    ),
  } as unknown as Parameters<typeof useWorkbench>[0];
  const request = {
    kind: "workflow-detail" as const,
    id: crypto.randomUUID(),
    stepId: "step",
  };
  render(() => useWorkbench(client, null, 0));
  commit();
  expect(requests).toHaveLength(0);
  render(() => useWorkbench(client, request, 1000));
  commit();
  requests[0].resolve({ kind: "ok", value: { kind: "file", text: "partial" } });
  await settle();
  await vi.advanceTimersByTimeAsync(1000);
  expect(requests).toHaveLength(2);
  render(() => useWorkbench(client, request, 0));
  commit();
  expect(requests[1].signal?.aborted).toBe(true);
  expect(requests).toHaveLength(3);
  requests[2].resolve({ kind: "ok", value: { kind: "file", text: "final" } });
  await settle();
  requests[1].resolve({
    kind: "ok",
    value: { kind: "file", text: "obsolete" },
  });
  await settle();
  expect(render(() => useWorkbench(client, request, 0)).value).toMatchObject({
    text: "final",
  });
  await vi.advanceTimersByTimeAsync(10000);
  expect(requests).toHaveLength(3);
});

it("conversation navigation hides the previous observation and its actions before effects run", async () => {
  vi.useFakeTimers();
  const client: Parameters<typeof useConversation>[0] = {
    workbenchRead: async () => ({
      kind: "ok",
      value: {
        kind: "conversation",
        summary: null,
        leaf: null,
        continues: true,
        turns: 0,
        branches: 0,
        runs: [],
        attempt: null,
      },
    }),
  };
  render(() => useConversation(client, "first", true, null));
  commit();
  render(() => useConversation(client, "first", true, null));
  commit();
  await vi.advanceTimersByTimeAsync(0);
  expect(
    render(() => useConversation(client, "first", true, null)).summary,
  ).toBeNull();
  const next = render(() => useConversation(client, "next", true, null));
  expect(next.summary).toBeUndefined();
  expect(next.turns).toEqual([]);
  next.choose("old-branch"); // No retired reader is exposed before initialization.
  commit();
  expect(render(() => useConversation(client, "next", true, null)).pinned).toBe(
    false,
  );
});

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null)
    throw new Error("Missing fixture element or callback");
  return value;
}
function elements<P = { children?: ReactNode }>(
  node: ReactNode,
  type: unknown,
): ReactElement<P>[] {
  if (Array.isArray(node))
    return node.flatMap((item) => elements<P>(item, type));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  const expanded =
    node.type === ChatHeader ||
    node.type === ChatTranscript ||
    node.type === ChatComposerDock
      ? elements<P>((node.type as (p: unknown) => ReactNode)(node.props), type)
      : elements<P>(node.props.children, type);
  return [
    ...(node.type === type ? [node as ReactElement<P>] : []),
    ...expanded,
  ];
}
/** The words under a node, split into what a sighted reader sees and what
 * only readers of the page get from visually hidden text. */
function words(
  node: ReactNode,
  hidden = false,
): { seen: string[]; hidden: string[] } {
  if (Array.isArray(node))
    return node.reduce(
      (all, item) => {
        const part = words(item, hidden);
        return {
          seen: [...all.seen, ...part.seen],
          hidden: [...all.hidden, ...part.hidden],
        };
      },
      { seen: [], hidden: [] },
    );
  if (typeof node === "string" || typeof node === "number")
    return {
      seen: hidden ? [] : [String(node)],
      hidden: hidden ? [String(node)] : [],
    };
  if (!isValidElement<{ className?: string; children?: ReactNode }>(node))
    return { seen: [], hidden: [] };
  return words(
    node.props.children,
    hidden ||
      (node.props.className ?? "").split(/\s+/).includes("visually-hidden"),
  );
}
function tabStorage() {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  return storage;
}

it("advances only on the save receipt, pauses without filling, and recomputes dependent answers on backtracking", async () => {
  let draft = newDesign(crypto.randomUUID(), {
    questions: designQuestionsFixture,
  });
  let finish!: () => void;
  let refuse = false;
  const edit = vi.fn<ComponentProps<typeof DesignCard>["onEdit"]>(
    async (answers) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      if (refuse) return { kind: "failed", error: "Save refused" };
      draft = reviseDesign(draft, answers, false);
      return { kind: "saved", draft };
    },
  );
  const storage = tabStorage();
  const card = () =>
    DesignCard({
      draft,
      foldKey: "fold",
      disabled: false,
      onReview: () => {},
      onEdit: edit,
    });
  const draw = () => {
    const tree = render(card);
    commit();
    return tree;
  };
  const click = (label: string) =>
    required(
      elements<{ children: ReactNode; "aria-label"?: string; onClick(): void }>(
        draw(),
        "button",
      ).find(
        (el) =>
          words(el.props.children).seen.includes(label) ||
          el.props["aria-label"] === label,
      ),
    ).props.onClick();
  const question = () => elements(draw(), "h3")[0]?.props.children;
  const progress = () => elements(draw(), "nav")[0];
  expect(elements(progress(), "button")).toHaveLength(3);
  expect(question()).toBe("Where should glass appear?");
  click("Continue later");
  expect(question()).toBeUndefined();
  click("Resume choices");
  expect(edit).not.toHaveBeenCalled();
  const key = {
    key: "2",
    target: {},
    nativeEvent: {},
    stopPropagation: vi.fn(),
    preventDefault: vi.fn(),
  };
  draw()?.props.onKeyDown(key);
  expect(key.preventDefault).toHaveBeenCalledOnce();
  expect(edit).toHaveBeenCalledWith([
    { question: "surface", option: "everywhere" },
  ]);
  click("Everywhere");
  expect(edit).toHaveBeenCalledOnce();
  expect(question()).toBe("Where should glass appear?");
  click("Collapse design choices");
  expect(question()).toBe("Saving answer…");
  expect(storage.get("fold")).toBe("surface");
  finish();
  await settle();
  expect(question()).toBe("How much blur?");
  expect(storage.get("fold")).toBe("blur");
  const refreshed = child("refresh", card);
  expect(elements(refreshed, "nav")).toHaveLength(0);
  expect(elements(refreshed, "h3")[0].props.children).toBe("How much blur?");
  click("Expand design choices");
  click("Other idea");
  const input = () =>
    elements<{
      value: string;
      onChange(e: { target: { value: string } }): void;
    }>(draw(), "textarea")[0].props;
  input().onChange({ target: { value: "Custom blur" } });
  click("2 / 3");
  const answered = elements<
    ComponentProps<"button"> & { "data-answered"?: boolean }
  >(draw(), "button").filter((el) => el.props["data-answered"]);
  expect(answered).toHaveLength(1);
  expect(words(answered[0]).seen).toContain("Where should glass appear?");
  click("3");
  expect(question()).toBe("Which motion?");
  expect(elements(progress(), "button")).toHaveLength(3);
  click("3 / 3");
  click("2");
  expect(input().value).toBe("Custom blur");
  refuse = true;
  click("Use this answer");
  finish();
  await settle();
  expect(input().value).toBe("Custom blur");
  expect(words(draw()).seen).toContain("Save refused");
  click("Collapse design choices");
  expect(words(elements(draw(), "header")).seen).toContain("Save refused");
  click("Expand design choices");
  expect(input().value).toBe("Custom blur");
  expect(edit).toHaveBeenCalledTimes(2);
  refuse = false;
  click("Use this answer");
  finish();
  await settle();
  expect(question()).toBe("Which motion?");
  click("Use remaining recommendations");
  finish();
  await settle();
  expect(draft.answers).toEqual([
    { question: "surface", option: "everywhere" },
    { question: "blur", other: "Custom blur" },
    { question: "motion", option: "quiet" },
  ]);
  click("Previous question");
  click("Previous question");
  click("Frames");
  finish();
  await settle();
  expect(draft.answers).toEqual([
    { question: "surface", option: "frames" },
    { question: "motion", option: "quiet" },
  ]);
});

it.each([
  {
    tool: "bash",
    label: "Copy command",
    args: { command: "  specimen\n\tmineral  \n" },
    displayed: "  specimen\n\tmineral  \n",
    tag: "code",
  },
  {
    tool: "bash",
    label: "Copy arguments",
    args: { path: "opal" },
    displayed: '{\n  "path": "opal"\n}',
    tag: "pre",
  },
  {
    tool: "edit",
    label: "Copy arguments",
    args: { path: "a.ts", edits: [{ oldText: "keep" }] },
    displayed: JSON.stringify(
      { path: "a.ts", edits: [{ oldText: "keep" }] },
      null,
      2,
    ),
    tag: "pre",
  },
])(
  "ToolStep keeps the $tool summary, $label and output distinct through lazy expansion",
  async ({ tool, label, args, displayed, tag }) => {
    const { turn, step, detail, requests } = fixture();
    step.name = tool;
    step.target = "summary only";
    const draw = () => {
      const tree = render(() => ToolStep({ turn, index: 0, step }));
      commit();
      const head = elements<ComponentProps<typeof CollapsibleHead>>(
        tree,
        CollapsibleHead,
      )[0].props;
      const buttons = elements<ComponentProps<typeof CopyButton>>(
        [head.after, tree],
        CopyButton,
      );
      return {
        tree,
        head,
        copies: buttons.map((b) => [b.props.label, b.props.text]),
      };
    };
    const summary = ["Copy tool summary", step.target];
    const closed = draw();
    expect(closed.copies).toEqual([summary]);
    expect(detail).not.toHaveBeenCalled();
    closed.head.onToggle();
    expect(draw().copies).toEqual([summary]);
    const text = "recorded output\n";
    requests[0].resolve({ args: JSON.stringify(args), text });
    await settle();
    const open = draw();
    expect(elements(open.tree, tag)[0].props.children).toBe(displayed);
    expect(elements(open.tree, FileChangeCard)).toHaveLength(0);
    const spans = elements<{ className?: string }>(open.tree, "span");
    for (const name of ["file-diff-stat-badge", "add", "del"])
      expect(spans.map((s) => s.props.className)).not.toContain(name);
    expect(open.copies).toEqual([
      summary,
      [label, displayed],
      ["Copy output", text],
    ]);
    open.head.onToggle();
    expect(draw().copies).toEqual([summary]);
    expect(detail).toHaveBeenCalledTimes(1);
  },
);
// The real workflow component owns recordedTurn and the detail closure. Only
// transport replies and hook scheduling are controlled here; no backend import,
// persisted-file claim, or hand-written replacement detail function.
function workflowAgentFixture() {
  vi.useFakeTimers();
  // Clamp like a scrollport, but deliver scroll/resize separately: a scroll
  // event need not arrive in the same layout as the write that caused it.
  let top = 0;
  const root = {
    scrollHeight: 2000,
    clientHeight: 600,
    get scrollTop() {
      return top;
    },
    set scrollTop(y: number) {
      top = Math.min(y, this.scrollHeight - this.clientHeight);
    },
  };
  const bodyElement = {};
  let resized: (() => void) | undefined;
  let scrolled: (() => void) | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(readonly callback: () => void) {}
      observe(el: unknown) {
        expect(el).toBe(bodyElement);
        resized = this.callback;
      }
      disconnect() {
        resized = undefined;
      }
    },
  );
  const runId = crypto.randomUUID(),
    epoch = crypto.randomUUID();
  const childId = crypto.randomUUID(),
    callId = crypto.randomUUID();
  const requests: {
    client: number;
    read: WorkbenchRead;
    signal?: AbortSignal;
    replied: boolean;
    reply(value: WorkbenchResult): void;
  }[] = [];
  let clientSequence = 0;
  const makeClient = () => {
    const id = ++clientSequence;
    return new ServiceClient(
      transport({
        workbenchRead: (read, signal) =>
          new Promise((resolve) => {
            requests.push({
              client: id,
              read,
              signal,
              replied: false,
              reply(value) {
                expect(this.replied).toBe(false);
                this.replied = true;
                resolve({ kind: "ok", value });
              },
            });
          }),
      }),
    );
  };
  const props: ComponentProps<typeof WorkflowAgentView> = {
    client: makeClient(),
    agent: { runId, stepId: "agent", label: "fixture" },
    backLabel: "Back",
    onBack() {},
    onOpenAgent() {},
  };
  const run = (
    status: WorkflowRun["steps"][number]["status"] = "running",
  ): WorkbenchResult => ({
    kind: "workflow",
    commandId: null,
    response: {
      type: "run",
      run: {
        id: props.agent.runId,
        epoch,
        goal: "Fixture workflow",
        status: "running",
        phase: "research",
        notice: "",
        mergedCommit: null,
        humanReviewed: false,
        steps: [
          {
            id: required(props.agent.stepId),
            childRunId: childId,
            kind: "research",
            status,
            text: "",
            exitCode: null,
            truncated: false,
          },
        ],
      },
    },
  });
  const snapshot = (
    text: string,
    status: ChatTurn["status"] = "running",
    state: "running" | "completed" | "failed" = "running",
  ): WorkbenchResult => ({
    kind: "workflow-transcript",
    runId: props.agent.runId,
    stepId: required(props.agent.stepId),
    turn: {
      id: childId,
      epoch,
      status,
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      items: [
        {
          id: callId,
          role: "tool",
          name: "bash",
          args: "{}",
          text,
          state,
          error: state === "failed",
        },
      ],
    },
  });
  const reads = (kind: WorkbenchRead["kind"]) =>
    requests.filter((request) => request.read.kind === kind);
  const pending = (kind: WorkbenchRead["kind"]) =>
    required(
      reads(kind).findLast(
        (request) => !request.replied && !request.signal?.aborted,
      ),
    );
  let activePath = "";
  const draw = () => {
    const wrapper = render(() => WorkflowAgentView(props));
    commit();
    const path = `workflow:${wrapper.key}`;
    if (activePath && path !== activePath) {
      // Retire the child scopes because the real parent supplied a new key.
      // This explicitly models unmount cleanup; it is not DOM reconciliation.
      for (const [key, scope] of children) {
        if (key === activePath || key.startsWith(`${activePath}/`)) {
          for (const cell of scope.cells) cell.cleanup?.();
          children.delete(key);
        }
      }
    }
    activePath = path;
    const tree = child(path, () => {
      const body = (wrapper.type as (p: typeof props) => ReactNode)(
        wrapper.props,
      );
      const messages = required(
        elements<{
          className?: string;
          ref: { current: unknown };
          children: ReactNode;
          onScroll(event: { currentTarget: typeof root }): void;
        }>(body, "div").find((el) => el.props.className === "chat-messages"),
      );
      messages.props.ref.current = root;
      required(
        elements<{ ref: { current: unknown } }>(
          messages.props.children,
          "div",
        )[0],
      ).props.ref.current = bodyElement;
      scrolled = () => messages.props.onScroll({ currentTarget: root });
      commit();
      return body;
    });
    const view = elements<ComponentProps<typeof ChatTurnView>>(
      tree,
      ChatTurnView,
    )[0];
    const result = elements<{
      children?: ReactNode;
      "aria-expanded": boolean;
      onClick(): void;
    }>(tree, "button").find(
      (button) => button.props.children === "Read recorded step result",
    )?.props;
    let tool:
      | {
          path: string;
          step: ChatStep;
          head: ComponentProps<typeof CollapsibleHead>;
          output: ReactNode[];
        }
      | undefined;
    if (view) {
      // Observe calls to the actual projection, without replacing its behavior.
      if (!vi.isMockFunction(view.props.turn.detail))
        vi.spyOn(view.props.turn, "detail");
      const row = child(`${path}/turn:${view.key}`, () => {
        const body = (
          ChatTurnView as unknown as {
            type(p: ComponentProps<typeof ChatTurnView>): ReactNode;
          }
        ).type(view.props);
        commit();
        return body;
      });
      const element = required(
        elements<ComponentProps<typeof ToolStep>>(row, ToolStep)[0],
      );
      const toolPath = `${path}/turn:${view.key}/tool:${element.key}`;
      tool = child(toolPath, () => {
        const body = ToolStep(element.props);
        commit();
        return {
          path: toolPath,
          step: element.props.step,
          head: required(
            elements<ComponentProps<typeof CollapsibleHead>>(
              body,
              CollapsibleHead,
            )[0],
          ).props,
          output: elements<{ children?: ReactNode }>(body, "pre").map(
            (pre) => pre.props.children,
          ),
        };
      });
    }
    return { tree, path, turn: view?.props.turn, tool, result };
  };
  return {
    props,
    makeClient,
    run,
    snapshot,
    requests,
    reads,
    pending,
    draw,
    root,
    resize: () => required(resized)(),
    scroll: () => required(scrolled)(),
    latest: () =>
      elements<{ className?: string; onClick(): void }>(
        draw().tree,
        "button",
      ).find((el) => el.props.className === "scroll-bottom")?.props,
    tool: () => required(draw().tool),
  };
}

// Inspect the shared renderer reached from each real view, including the text
// handed to CopyButton (not a copy of the preview or a separate fetch).
function displayedFiles(tree: ReactNode) {
  return elements<ComponentProps<typeof RetainedStepResult>>(
    tree,
    RetainedStepResult,
  ).map(({ props }) => {
    const body = RetainedStepResult(props);
    const buttons = elements<ComponentProps<typeof CopyButton>>(
      body,
      CopyButton,
    );
    const pre = elements(body, "pre");
    expect(pre).toHaveLength(1);
    expect(elements(pre[0], CopyButton)).toHaveLength(0);
    expect(buttons.map((b) => [b.props.label, b.props.text])).toEqual([
      ["Copy output", pre[0].props.children],
    ]);
    return pre[0].props.children;
  });
}

it("the overview offers the selected step's returned file only, not its preview or a late read", async () => {
  const f = workflowAgentFixture();
  const props = { client: f.props.client, id: f.props.agent.runId };
  const wrapper = WorkflowCard(props);
  const drawCard = () => {
    const tree = render(() =>
      (wrapper.type as (p: typeof props) => ReactNode)(props),
    );
    commit();
    return tree;
  };
  drawCard();
  const reply = f.run();
  if (reply.kind !== "workflow" || reply.response.type !== "run")
    throw Error("run fixture");
  const steps = reply.response.run.steps;
  steps[0].text = "First preview";
  steps.push({ ...steps[0], id: "second", text: "Second preview" });
  f.pending("workflow").reply(reply);
  await settle();
  const draw = () => {
    const cardTree = drawCard();
    const timelineEl = elements<ComponentProps<typeof RunTimeline>>(
      cardTree,
      RunTimeline,
    )[0];
    expect(timelineEl).toBeDefined();
    return child("timeline", () => {
      const tree = (
        RunTimeline as unknown as {
          type: (p: ComponentProps<typeof RunTimeline>) => ReactNode;
        }
      ).type(timelineEl.props);
      commit();
      return tree;
    });
  };
  const read = (tree: ReactNode, index: number) =>
    elements<{ children: ReactNode; onClick(): void }>(tree, "button")
      .filter((b) => b.props.children === "Read recorded step result")
      [index].props.onClick();
  const closed = draw();
  expect(f.reads("workflow-detail")).toHaveLength(0);
  expect(displayedFiles(closed)).toEqual([]);
  const expand = (tree: ReactNode, index: number) =>
    elements<{ className?: string; onClick(): void }>(tree, "button")
      .filter((b) =>
        b.props.className?.split(" ").includes("workflow-step-toggle"),
      )
      [index].props.onClick();
  expand(closed, 0);
  read(draw(), 0);
  const pending = draw();
  const old = f.pending("workflow-detail");
  expect(displayedFiles(pending)).toEqual([]);
  expand(pending, 1);
  read(draw(), 1);
  expect(displayedFiles(draw())).toEqual([]);
  expect(old.signal?.aborted).toBe(true);
  const next = f.pending("workflow-detail");
  expect(next.read).toEqual({
    kind: "workflow-detail",
    id: props.id,
    stepId: "second",
  });
  const text = "  second file\n\tfinal line  \n";
  next.reply({ kind: "file", path: "second.txt", limited: false, text });
  old.reply({ kind: "file", path: "first.txt", limited: false, text: "late" });
  await settle();
  expect(displayedFiles(draw())).toEqual([text]);
  expect(f.reads("workflow-detail")).toHaveLength(2);
});

it("an open subagent result copies the current file including its final refresh; folding removes it", async () => {
  const f = workflowAgentFixture();
  f.draw();
  f.pending("workflow").reply(f.run());
  await settle();
  const closed = f.draw();
  expect(displayedFiles(closed.tree)).toEqual([]);
  required(closed.result).onClick();
  expect(displayedFiles(f.draw().tree)).toEqual([]);
  const file = {
    kind: "file" as const,
    path: "result",
    limited: false,
    text: "  first  \n",
  };
  f.pending("workflow-detail").reply(file);
  await vi.advanceTimersByTimeAsync(1000);
  expect(displayedFiles(f.draw().tree)).toEqual([file.text]);
  const obsolete = f.pending("workflow-detail");
  f.pending("workflow").reply(f.run("failed"));
  await settle();
  f.draw();
  expect(obsolete.signal?.aborted).toBe(true);
  const text = "  failed step\n\tfinal result  \n";
  f.pending("workflow-detail").reply({ ...file, text });
  await settle();
  const final = f.draw();
  expect(displayedFiles(final.tree)).toEqual([text]);
  required(final.result).onClick();
  expect(displayedFiles(f.draw().tree)).toEqual([]);
  expect(f.reads("workflow-detail")).toHaveLength(3);
});

it.each(["completed", "failed", "canceled", "unknown"] as const)(
  "WorkflowAgentView polls equal-part tool snapshots, keeps expanded output until refreshed, and reads a final %s snapshot",
  async (status) => {
    const f = workflowAgentFixture();
    f.draw();
    f.pending("workflow").reply(f.run());
    f.pending("workflow-transcript").reply(f.snapshot("first retained output"));
    await vi.advanceTimersByTimeAsync(0);
    const first = f.draw();
    expect(first.tool?.head.open).toBe(false);
    expect(first.turn?.detail).not.toHaveBeenCalled();
    expect(f.reads("workflow-detail")).toHaveLength(0);
    required(first.tool).head.onToggle();
    expect(f.tool().head.open).toBe(true);
    await settle();
    expect(f.tool().output).toContain("first retained output");
    expect(first.turn?.detail).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(f.reads("workflow-transcript")).toHaveLength(2);
    expect(f.tool().output).toContain("first retained output");
    expect(f.tool().head.open).toBe(true);
    f.pending("workflow").reply(f.run());
    f.pending("workflow-transcript").reply(
      f.snapshot("second retained output"),
    );
    await vi.advanceTimersByTimeAsync(0);
    const second = f.draw();
    expect(second.tool?.path).toBe(first.tool?.path);
    expect(second.tool?.step.id).toBe(first.tool?.step.id);
    expect(second.tool?.step.parts).toBe(1);
    expect(second.tool?.step.parts).toBe(first.tool?.step.parts);
    expect(second.tool?.step.version).toBeUndefined(); // Retained workflow format.
    expect(second.tool?.head.open).toBe(true);
    expect(second.tool?.output).toContain("first retained output");
    await settle();
    expect(f.tool().output).toContain("second retained output");
    expect(f.tool().output).not.toContain("first retained output");
    expect(second.turn?.detail).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    const obsolete = f.pending("workflow-transcript");
    f.pending("workflow").reply(f.run(status));
    await vi.advanceTimersByTimeAsync(0);
    const ending = f.draw(); // live interval -> zero initiates the final read.
    expect(ending.tool?.output).toContain("second retained output");
    expect(ending.tool?.head.open).toBe(true);
    expect(obsolete.signal?.aborted).toBe(true);
    expect(f.reads("workflow-transcript")).toHaveLength(4);
    f.pending("workflow-transcript").reply(
      f.snapshot("final retained output", status, "completed"),
    );
    await vi.advanceTimersByTimeAsync(0);
    const final = f.draw();
    expect(final.tool?.path).toBe(first.tool?.path);
    expect(final.tool?.step).toMatchObject({
      id: first.tool?.step.id,
      parts: 1,
      state: "completed",
    });
    expect(final.turn?.header.status).toBe(status);
    expect(final.tool?.head.open).toBe(true);
    expect(final.tool?.output).toContain("second retained output");
    await settle();
    expect(f.tool().output).toContain("final retained output");
    expect(final.turn?.detail).toHaveBeenCalledTimes(1);
    obsolete.reply(f.snapshot("obsolete live output"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.tool().output).toContain("final retained output");
    expect(f.tool().output).not.toContain("obsolete live output");
    expect(f.reads("workflow-transcript")).toHaveLength(4);
    expect(f.reads("workflow-detail")).toHaveLength(0);
    f.tool().head.onToggle();
    expect(f.tool().head.open).toBe(false);
    expect(final.turn?.detail).toHaveBeenCalledTimes(1);
  },
);

it("workflow transcript polls respect the reading offset; only resizing while following or Latest moves it", async () => {
  const f = workflowAgentFixture();
  f.draw();
  const reply = async (output: string) => {
    f.pending("workflow").reply(f.run());
    f.pending("workflow-transcript").reply(f.snapshot(output));
    await vi.advanceTimersByTimeAsync(0);
    f.draw();
  };
  await reply("first");
  f.resize();
  f.scroll();
  expect(f.root.scrollTop).toBe(1400);
  f.root.scrollTop -= 48;
  f.scroll();
  for (const output of ["second", "third"]) {
    await vi.advanceTimersByTimeAsync(1000);
    await reply(output);
    expect(f.root.scrollTop).toBe(1352);
    expect(f.latest()).toBeUndefined();
  }
  f.root.scrollHeight += 200;
  f.resize();
  expect(f.root.scrollTop).toBe(1600);
  // More layout before the event from the last follow write arrives.
  f.root.scrollHeight += 100;
  f.scroll();
  f.resize();
  f.scroll();
  expect(f.root.scrollTop).toBe(1700);
  f.root.scrollTop -= 80;
  f.scroll();
  f.root.scrollHeight += 100;
  f.resize();
  expect(f.root.scrollTop).toBe(1620);
  // A shrink can put the same reading offset back inside the threshold. A
  // late event there is not a request to jump on the next growth.
  f.root.scrollHeight -= 150;
  f.scroll();
  f.root.scrollHeight += 150;
  f.resize();
  expect(f.root.scrollTop).toBe(1620);
  required(f.latest()).onClick();
  expect(f.root.scrollTop).toBe(1800);
  expect(f.latest()).toBeUndefined();
  f.root.scrollHeight += 100;
  f.resize();
  expect(f.root.scrollTop).toBe(1900);
});

it("closed workflow tool and step-result details remain lazy through updates and settlement", async () => {
  const f = workflowAgentFixture();
  f.draw();
  f.pending("workflow").reply(f.run());
  f.pending("workflow-transcript").reply(f.snapshot("unopened first output"));
  await vi.advanceTimersByTimeAsync(0);
  const first = f.draw();
  expect(first.tool?.head.open).toBe(false);
  expect(first.turn?.detail).not.toHaveBeenCalled();
  required(first.tool).head.onToggle();
  f.draw();
  await settle();
  expect(f.tool().output).toContain("unopened first output");
  f.tool().head.onToggle();
  expect(f.tool().head.open).toBe(false);
  expect(first.turn?.detail).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  f.pending("workflow").reply(f.run());
  f.pending("workflow-transcript").reply(f.snapshot("unopened second output"));
  await vi.advanceTimersByTimeAsync(0);
  const second = f.draw();
  expect(second.tool?.output).toEqual([]);
  expect(second.turn?.detail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  f.pending("workflow").reply(f.run("failed"));
  await vi.advanceTimersByTimeAsync(0);
  f.draw();
  f.pending("workflow-transcript").reply(
    f.snapshot("unopened final output", "failed", "completed"),
  );
  await vi.advanceTimersByTimeAsync(0);
  const final = f.draw();
  expect(final.tool?.head.open).toBe(false);
  expect(final.tool?.output).toEqual([]);
  expect(final.turn?.detail).not.toHaveBeenCalled();
  expect(f.reads("workflow-detail")).toHaveLength(0);
});

it.each(["client", "run", "step"] as const)(
  "workflow %s navigation retires the actual polling and expanded tool/result lifetimes; late reads cannot write back",
  async (change) => {
    const f = workflowAgentFixture();
    f.draw();
    f.pending("workflow").reply(f.run());
    f.pending("workflow-transcript").reply(f.snapshot("old tool output"));
    await vi.advanceTimersByTimeAsync(0);
    const old = f.draw();
    required(old.tool).head.onToggle();
    required(old.result).onClick();
    f.draw();
    await settle();
    expect(f.tool().output).toContain("old tool output");
    f.pending("workflow-detail").reply({
      kind: "file",
      path: "step.txt",
      limited: false,
      text: "old step result",
    });
    await vi.advanceTimersByTimeAsync(1000);
    const obsolete = f.requests.filter((request) => !request.replied);
    expect(obsolete.map((request) => request.read.kind).sort()).toEqual([
      "workflow",
      "workflow-detail",
      "workflow-transcript",
    ]);
    // Capture old response identities before navigating; the call id/child id
    // intentionally collide so only the component lifetime can isolate them.
    const oldRun = f.run("failed"),
      oldTranscript = f.snapshot("late old tool output");
    if (change === "client") f.props.client = f.makeClient();
    else
      f.props.agent = {
        ...f.props.agent,
        ...(change === "run"
          ? { runId: crypto.randomUUID() }
          : { stepId: "other-agent" }),
      };
    const next = f.draw();
    expect(next.path).not.toBe(old.path);
    expect(next.turn).toBeUndefined();
    expect(next.tool).toBeUndefined();
    for (const request of obsolete) expect(request.signal?.aborted).toBe(true);
    expect(f.pending("workflow-transcript").read).toEqual({
      kind: "workflow-transcript",
      id: f.props.agent.runId,
      stepId: f.props.agent.stepId,
    });
    expect(f.pending("workflow-transcript").client).toBe(
      change === "client" ? 2 : 1,
    );
    f.pending("workflow").reply(f.run());
    f.pending("workflow-transcript").reply(f.snapshot("current tool output"));
    await vi.advanceTimersByTimeAsync(0);
    const current = f.draw();
    expect(current.tool?.head.open).toBe(false);
    expect(current.result?.["aria-expanded"]).toBe(false);
    expect(current.turn?.detail).not.toHaveBeenCalled();
    required(current.tool).head.onToggle();
    required(current.result).onClick();
    f.draw();
    f.pending("workflow-detail").reply({
      kind: "file",
      path: "step.txt",
      limited: false,
      text: "current step result",
    });
    await vi.advanceTimersByTimeAsync(0);
    for (const request of obsolete)
      request.reply(
        request.read.kind === "workflow"
          ? oldRun
          : request.read.kind === "workflow-transcript"
            ? oldTranscript
            : {
                kind: "file",
                path: "step.txt",
                limited: false,
                text: "late old step result",
              },
      );
    await vi.advanceTimersByTimeAsync(0);
    const settled = f.draw();
    expect(settled.tool?.output).toContain("current tool output");
    expect(settled.tool?.output).not.toContain("late old tool output");
    expect(settled.turn?.header.status).toBe("running");
    expect(displayedFiles(settled.tree)).toEqual(["current step result"]);
  },
);

function timelineRows(tree: ReactNode) {
  return elements(tree, Fragment).flatMap((outer) => {
    const lazy = elements<ComponentProps<typeof LazyMount>>(
      outer,
      LazyMount,
    )[0];
    const view = elements<ComponentProps<typeof ChatTurnView>>(
      outer,
      ChatTurnView,
    )[0];
    return lazy && view ? [{ outer, lazy, view }] : [];
  });
}
function loaded(
  id: string,
  renderId: string | undefined,
  ordinal: number,
): LoadedTurn {
  const { turn, step } = fixture();
  const steps: ChatStep[] = [
    {
      ...step,
      id: `${id}:user`,
      renderId: `${renderId ?? id}:user`,
      role: "user",
      text: "Same question",
    },
    {
      ...step,
      id: `${id}:text`,
      renderId: `${renderId ?? id}:text`,
      role: "assistant",
      text: "Same answer",
    },
    { ...step, renderId: `${renderId ?? id}:tool` },
  ];
  return {
    ...turn,
    renderId,
    ordinal,
    steps,
    header: {
      ...turn.header,
      id,
      at: 100 + ordinal * 100,
      entry: `${id}-end`,
      parent: `${id}-parent`,
      steps: steps.length,
    },
  };
}
function workspaceFixture(turns: LoadedTurn[]) {
  const storage = tabStorage();
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++sequence, fn);
    return sequence;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const flushFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const fn of pending) fn(0);
  };
  class Observer {
    static all: Observer[] = [];
    targets = new Set<Element>();
    observe = vi.fn((el: Element) => this.targets.add(el));
    unobserve = vi.fn((el: Element) => this.targets.delete(el));
    disconnect = vi.fn(() => this.targets.clear());
    constructor(readonly callback: ResizeObserverCallback) {
      Observer.all.push(this);
    }
    resize(el: Element) {
      expect(this.targets.has(el)).toBe(true);
      this.callback(
        [{ target: el } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
  }
  vi.stubGlobal("ResizeObserver", Observer);
  const conversation: ReturnType<typeof useConversation> = {
    observation: { epoch: "epoch", attachmentVersion: 1 },
    summary: {
      id: "chat",
      title: "Fixture",
      status: "completed",
      leaf: "leaf",
      origin: "webui",
      updatedAt: 1,
    },
    leaf: "leaf",
    turns,
    commands: [],
    pending: [],
    undelivered: [],
    runs: [],
    attempt: null,
    count: Math.max(-1, ...turns.map((turn) => turn.ordinal)) + 1,
    branches: 1,
    pinned: false,
    earlier: false,
    loadingEarlier: false,
    error: "",
    refresh: vi.fn(),
    choose: vi.fn(),
    loadEarlier: vi.fn(),
    showFrom: vi.fn(),
  };
  workspace.mockWorkbench = true;
  workspace.conversation = conversation;
  workspace.nodes = turns.map((turn, i) => ({
    id: turn.header.id,
    parent: turns[i - 1]?.header.id ?? null,
    leaf: "leaf",
    current: true,
    text: "Same question",
    at: turn.header.at,
  }));
  const model = {
    provider: "fixture",
    model: "model",
    api: "openai-completions",
    thinking: "off",
    sourceSelectionId: "source",
  };
  const client = {
    models: vi.fn(async () => ({
      kind: "ok",
      value: {
        version: {
          epoch: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          catalogId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          conversation: { id: "chat", cwd: "/project" },
          configRev: 1,
          accessGeneration: 1,
        },
        selected: model,
        remembered: null,
        status: "complete",
        withheld: 0,
        entries: [],
      },
    })),
    workbenchCommand: vi.fn(
      async (command: WorkbenchCommand): Promise<Reply<WorkbenchResult>> => ({
        kind: "ok",
        value: { kind: "accepted", commandId: command.commandId },
      }),
    ),
  };
  // Controlled dimensions: scrollTop deliberately records the requested value,
  // not browser clamping, anchoring or event dispatch.
  const root = {
    scrollTop: 1400,
    scrollHeight: 2000,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
    querySelectorAll: () => [...mounted.values()].map((row) => row.el),
  };
  const mounted = new Map<
    string,
    {
      el: HTMLDivElement;
      ref: NonNullable<ComponentProps<typeof LazyMount>["lazyRef"]>;
      top: number;
      height: number;
    }
  >();
  const onActivity = vi.fn();
  let tree: ReactNode;
  const draw = (
    hidden = false,
    props: Partial<ComponentProps<typeof ChatWorkspace>> = {},
  ) => {
    tree = render(() =>
      ChatWorkspace({
        client: client as never,
        id: "chat",
        workspaceId: "workspace",
        onActivity,
        initialCwd: "/project",
        enabled: true,
        hidden,
        modelAvailability: {
          status: "ready",
          epoch: "epoch",
          attachmentVersion: 1,
        },
        onModelChanged: workspace.no,
        onChanged: workspace.no,
        onReferenceUsed: workspace.no,
        ...props,
      }),
    );
    const messages = required(
      elements<{
        className?: string;
        ref: { current: unknown };
        onScroll(): void;
      }>(tree, "div").find((el) => el.props.className === "chat-messages"),
    );
    messages.props.ref.current = root;
    const rows = timelineRows(tree);
    const present = new Set(rows.map((row) => String(row.outer.key)));
    for (const [key, row] of mounted)
      if (!present.has(key)) {
        row.ref(null);
        mounted.delete(key);
      }
    for (const { outer, lazy } of rows) {
      const key = String(outer.key);
      let row = mounted.get(key);
      if (!row) {
        row = {
          el: undefined as unknown as HTMLDivElement,
          ref: required(lazy.props.lazyRef),
          top: 0,
          height: 320,
        };
        const geometry = row;
        row.el = {
          dataset: { lazyId: lazy.props.id },
          get offsetHeight() {
            return geometry.height;
          },
          getBoundingClientRect: () => ({
            top: geometry.top,
            bottom: geometry.top + geometry.height,
            height: geometry.height,
          }),
          scrollIntoView: vi.fn(),
          classList: { remove: vi.fn(), add: vi.fn() },
          offsetWidth: 100,
        } as unknown as HTMLDivElement;
        mounted.set(key, row);
      } else if (row.ref !== lazy.props.lazyRef) row.ref(null);
      row.ref = required(lazy.props.lazyRef);
      row.el.dataset.lazyId = lazy.props.id;
      row.ref(row.el);
    }
    commit();
    return {
      tree,
      rows,
      scroll: messages.props.onScroll,
      composer: elements<ComponentProps<typeof ChatComposer>>(
        tree,
        ChatComposer,
      )[0].props,
      rail: elements<ComponentProps<typeof QuestionRail>>(tree, QuestionRail)[0]
        ?.props,
      latest: elements<{ className?: string; onClick(): void }>(
        tree,
        "button",
      ).find((el) => el.props.className === "scroll-bottom")?.props.onClick,
    };
  };
  const rowAt = (id: string) =>
    required([...mounted.values()].find((row) => row.el.dataset.lazyId === id));
  return {
    draw,
    root,
    rowAt,
    conversation,
    client,
    storage,
    onActivity,
    flushFrames,
    frames,
    observers: Observer.all,
  };
}

it("a stale choice refreshes the open design without resubmitting or requiring a page reload", async () => {
  const f = workspaceFixture([]);
  workspace.modeActive = true;
  const original = newDesign(crypto.randomUUID(), {
    questions: designQuestionsFixture,
  });
  workspace.design = original;
  const updated = reviseDesign(
    original,
    [{ question: "surface", option: "everywhere" }],
    false,
  );
  const dialog = () =>
    elements<ComponentProps<typeof DesignCard>>(f.draw().tree, DesignCard)[0]
      .props;
  const displayed = dialog();
  f.client.workbenchCommand.mockResolvedValueOnce({
    kind: "error",
    error: publicError("stale", "none"),
  });
  workspace.refreshMode.mockImplementationOnce(() => {
    workspace.design = updated;
  });
  expect(await displayed.onEdit([])).toMatchObject({ kind: "failed" });
  expect(workspace.refreshMode).toHaveBeenCalledOnce();
  expect(dialog()).toMatchObject({ draft: updated, disabled: false });
  await displayed.onEdit([]); // an event retained from the previous render
  expect(f.client.workbenchCommand).toHaveBeenCalledTimes(1);

  // Success path accepts cadence-design-edited with matching commandId and updates draft immediately.
  const nextDraft = reviseDesign(
    updated,
    [
      { question: "surface", option: "everywhere" },
      { question: "blur", option: "heavy" },
    ],
    false,
  );
  f.client.workbenchCommand.mockImplementationOnce(async (cmd) => ({
    kind: "ok",
    value: {
      kind: "cadence-design-edited",
      commandId: cmd.commandId,
      state: {
        id: "chat",
        revision: nextDraft.revision,
        enabled: true,
        head: null,
        proposal: null,
        runs: [],
        design: nextDraft,
      },
    },
  }));
  await dialog().onEdit(nextDraft.answers);
  expect(dialog()).toMatchObject({ draft: nextDraft, disabled: false });
});

it.each([
  "command",
  "revision",
  "design",
  "session",
  "branch",
  "hidden",
  "answers",
] as const)(
  "a late or mismatched final answer receipt (%s) cannot send a plan request",
  async (mismatch) => {
    const f = workspaceFixture([]);
    workspace.modeActive = true;
    const draft = newDesign(crypto.randomUUID(), {
      questions: [designQuestionsFixture[0]],
    });
    workspace.design = draft;
    const final = reviseDesign(
      draft,
      [{ question: "surface", option: "frames" }],
      false,
    );
    const card = elements<ComponentProps<typeof DesignCard>>(
      f.draw().tree,
      DesignCard,
    )[0].props;
    let release!: () => void;
    f.client.workbenchCommand.mockImplementationOnce(async (cmd) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        kind: "ok",
        value: {
          kind: "cadence-design-edited",
          commandId:
            mismatch === "command" ? crypto.randomUUID() : cmd.commandId,
          state: {
            id: mismatch === "session" ? "elsewhere" : "chat",
            enabled: true,
            revision: final.revision + Number(mismatch === "revision"),
            head: null,
            runs: [],
            proposal: null,
            design: {
              ...final,
              id: mismatch === "design" ? crypto.randomUUID() : final.id,
              answers: mismatch === "answers" ? [] : final.answers,
            },
          },
        },
      };
    });
    const saved = card.onEdit(final.answers);
    if (mismatch === "branch") {
      f.conversation.pinned = true;
      f.draw();
    }
    if (mismatch === "hidden") {
      f.draw(true);
      f.draw(false);
    }
    release();
    expect((await saved).kind).toBe("failed");
    workspace.design = final; // Even polling an all-answered draft cannot submit it.
    f.draw();
    f.draw();
    expect(
      f.client.workbenchCommand.mock.calls.map(([cmd]) => cmd.kind),
    ).toEqual(["cadence-design-edit"]);
  },
);

it("sends design choices automatically on the final answer and transitions straight into workflow without a PlanCard", async () => {
  const f = workspaceFixture([loaded("first", undefined, 0)]);
  const draft = newDesign(crypto.randomUUID(), {
    questions: [designQuestionsFixture[0]],
  });
  const base: CadenceConversation = {
    id: "chat",
    enabled: true,
    head: null,
    design: draft,
    revision: 1,
    runs: [],
  };
  workspace.state = base;
  const { version } = (await f.client.models()).value;
  workspace.version = version;
  const attachment = { epoch: version.epoch, attachmentVersion: 1 };
  f.conversation.observation = attachment;
  const draw = () =>
    f.draw(false, { modelAvailability: { status: "ready", ...attachment } });
  const card = () =>
    elements<ComponentProps<typeof DesignCard>>(draw().tree, DesignCard)[0]
      .props;
  const kinds = () => f.client.workbenchCommand.mock.calls.map(([c]) => c.kind);
  f.storage.set("cadence:draft:workspace:chat", "my draft");
  const final = reviseDesign(
    draft,
    [{ question: "surface", option: "frames" }],
    false,
  );
  f.client.workbenchCommand.mockImplementationOnce(async ({ commandId }) => ({
    kind: "ok",
    value: {
      kind: "cadence-design-edited",
      commandId,
      state: { ...base, revision: 2, design: final },
    },
  }));
  expect((await card().onEdit(final.answers)).kind).toBe("saved");
  draw();
  await vi.waitFor(() =>
    expect(kinds()).toEqual(["cadence-design-edit", "cadence-send"]),
  );
  const request = f.client.workbenchCommand.mock.calls[1][0];
  expect(request).toMatchObject({
    kind: "cadence-send",
    intent: "design",
    revision: 2,
  });
  const run: WorkflowRun = {
    id: crypto.randomUUID(),
    epoch: version.epoch,
    goal: plan().goal,
    status: "running",
    phase: "implementing",
    steps: [],
    mergedCommit: null,
    humanReviewed: false,
    notice: "",
  };
  workspace.state = { ...base, design: undefined, revision: 3, runs: [run.id] };
  workspace.runs = new Map([[run.id, run]]);
  const view = draw();
  expect(view.composer.draft).toBe("my draft");
  expect(elements(view.tree, DesignCard)).toHaveLength(0);
  expect(
    elements<ComponentProps<typeof WorkflowLine>>(view.tree, WorkflowLine)[0]
      .props.run,
  ).toBe(run);
});

it("places pending design above the composer, anchors submitted design in history and clears it after retirement", () => {
  const turn1 = loaded("turn-1", undefined, 0);
  turn1.header.at = 1_000;
  turn1.header.status = "completed";
  const turn2 = loaded("turn-2", undefined, 1);
  turn2.header.at = 2_000;
  turn2.header.status = "completed";
  const f = workspaceFixture([turn1, turn2]);
  workspace.modeActive = true;
  const pending = newDesign(
    crypto.randomUUID(),
    { questions: designQuestionsFixture },
    undefined,
    1_500,
  );
  workspace.design = pending;
  const first = f.draw();
  expect(elements(first.composer.anchor, DesignCard)).toHaveLength(0);
  expect(elements(first.tree, DesignLine)).toHaveLength(0);
  expect(elements(first.tree, DesignCard)).toHaveLength(1);

  workspace.design = reviseDesign(pending, pending.answers, true);
  const second = f.draw();
  expect(elements(second.tree, DesignCard)).toHaveLength(1);
  expect(elements(second.tree, DesignLine)).toHaveLength(1);
  const messages = required(
    elements<{ className?: string; children?: ReactNode }>(
      second.tree,
      "div",
    ).find((el) => el.props.className === "chat-messages"),
  );
  const order: string[] = [];
  const walk = (node: ReactNode) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isValidElement<{ id?: string; children?: ReactNode }>(node)) return;
    if (node.type === LazyMount && node.props.id) order.push(node.props.id);
    else if (node.type === DesignLine) order.push("design-line");
    else walk(node.props.children);
  };
  walk(messages.props.children);
  expect(order).toEqual(["turn-1", "design-line", "turn-2"]);

  workspace.design = undefined;
  const retired = f.draw();
  expect(f.client.workbenchCommand).not.toHaveBeenCalled();
  expect(elements(retired.tree, DesignLine)).toHaveLength(0);
  expect(elements(retired.tree, DesignCard)).toHaveLength(0);
});

it("observing initial, advancing live and settled chat heads never requests an owner refresh", () => {
  const f = workspaceFixture([]);
  const onChanged = vi.fn();
  const draw = () => f.draw(false, { onChanged });
  draw();
  for (const [leaf, status] of [
    ["user-entry", "starting"],
    ["assistant-entry", "running"],
    ["tool-entry", "running"],
    ["final-entry", "completed"],
  ] as const) {
    f.conversation.leaf = leaf;
    f.conversation.summary = {
      ...required(f.conversation.summary),
      leaf,
      status,
    };
    draw();
  }
  expect(onChanged).not.toHaveBeenCalled();
  expect(f.client.workbenchCommand).not.toHaveBeenCalled();
});

it.each(["en", "zh"] as const)(
  "%s: a starting conversation header shows only the ring and keeps the status word for readers",
  (locale) => {
    workspace.t = (key: string) => translate(locale, key);
    const start = loaded("admitted", undefined, 0);
    start.header = { ...start.header, entry: null, status: "starting" };
    const f = workspaceFixture([start]);
    Object.assign(required(f.conversation.summary), { status: "starting" });
    const header = required(
      elements<{ className?: string; children: ReactNode }>(
        f.draw().tree,
        "div",
      ).find((el) => el.props.className === "conversation-header"),
    );
    const badge = required(
      elements<{
        className?: string;
        role?: string;
        children?: ReactNode;
      }>(header, "span").find(
        (el) => el.props.className === "ep-state starting",
      ),
    );
    // The badge is the ring and the hidden word, nothing else on screen.
    expect(badge.props.role).toBe("status");
    expect(badge.props.children).toMatchObject([
      { props: { className: "working-spin", "aria-hidden": "true" } },
      {
        props: {
          className: "visually-hidden",
          children: translate(locale, "starting"),
        },
      },
    ]);
  },
);

it("a starting turn is navigable, accepts only in-reply input, and Stop names that exact run", async () => {
  vi.useFakeTimers();
  const prior = loaded("prior", undefined, 0);
  prior.header.status = "completed";
  const start = loaded("admitted", undefined, 1);
  start.header = {
    ...start.header,
    entry: null,
    status: "starting",
    steps: 1,
    stable: 1,
  };
  start.steps = start.steps.slice(0, 1);
  const f = workspaceFixture([prior, start]);
  // The browser turn exists before Pi lists it in the branch tree.
  workspace.nodes.pop();
  const live = { commandId: start.header.id, epoch: "epoch" };
  Object.assign(required(f.conversation.summary), { status: "starting", live });
  const initial = f.draw();
  expect(initial.rail.questions.map((q) => q.id)).toEqual([
    "prior",
    "admitted",
  ]);
  expect(initial.rows[0].view.props.onContinue).toBeUndefined();
  expect(initial.rows[0].view.props.onEdit).toBeUndefined();
  expect(f.onActivity).toHaveBeenLastCalledWith(
    expect.objectContaining({
      replyClock: start.header.at,
    }),
  );
  for (const mode of ["steer", "queue"] as const) {
    initial.composer.onDraft(mode);
    const props = f.draw().composer;
    expect(props.input?.enabled).toBe(true);
    const tree = child("composer", () => ChatComposer(props));
    const buttons = elements<ComponentProps<"button">>(tree, "button");
    expect(buttons.some((b) => b.props.type === "submit")).toBe(false);
    expect(
      buttons.find((b) => b.props["aria-label"] === "Stop response")?.props
        .disabled,
    ).toBe(false);
    const textarea = elements<{ onKeyDown(event: unknown): void }>(
      tree,
      "textarea",
    )[0];
    textarea.props.onKeyDown({
      key: "Enter",
      ctrlKey: mode === "steer",
      altKey: mode === "queue",
      nativeEvent: {},
      preventDefault() {},
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.client.workbenchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "conversation-input",
        mode,
        text: mode,
        conversationId: "chat",
        turnId: live.commandId,
        epoch: live.epoch,
      }),
    );
  }
  f.draw().composer.onStop();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.client.workbenchCommand).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "interrupt",
      conversationId: "chat",
      turnId: live.commandId,
      epoch: live.epoch,
    }),
  );
  expect(f.client.workbenchCommand).toHaveBeenCalledTimes(3);
});

it.each(["none", "uncertain"] as const)(
  "a Send with effect:%s keeps its message in the transcript; only a definite refusal unlocks the composer",
  async (effect) => {
    vi.useFakeTimers();
    const f = workspaceFixture([]);
    f.conversation.summary = null;
    f.conversation.leaf = null;
    f.client.workbenchCommand.mockResolvedValueOnce({
      kind: "error",
      error: publicError(
        effect === "none" ? "capacity" : "unavailable",
        effect,
      ),
    });
    f.draw().composer.onDraft("original draft");
    f.draw().composer.onSend();
    await vi.advanceTimersByTimeAsync(0);
    const command = required(f.client.workbenchCommand.mock.calls[0]?.[0]);
    expect(command).toMatchObject({ kind: "send", text: "original draft" });
    const view = f.draw();
    expect(view.rows).toHaveLength(0);
    // The message stands in the transcript and hides the draft it was sent
    // from; the draft itself is kept until the Send's own receipt.
    const waiting = () =>
      elements<ComponentProps<typeof ChatTranscript>>(
        f.draw().tree,
        ChatTranscript,
      )[0].props.unsent;
    expect(view.composer.draft).toBe("");
    expect(view.composer.locked).toBe(effect !== "none");
    const pending = "cadence:draft:workspace:chat:pending";
    if (effect === "none") {
      expect(waiting()).toMatchObject([
        {
          commandId: command.commandId,
          text: "original draft",
          view: null,
          undelivered: "failed",
        },
      ]);
      expect(f.storage.has(pending)).toBe(false);
      // The kept draft waits behind its row, not in the composer: the empty
      // composer offers nothing to send, and no image can join that text.
      expect(view.composer.canSend).toBe(false);
      expect(view.composer.imagesLocked).toBe(true);
      view.composer.onSend();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.client.workbenchCommand).toHaveBeenCalledTimes(1);
      view.composer.onDraft("edited after refusal");
      const edited = f.draw();
      expect(edited.composer.draft).toBe("edited after refusal");
      expect(edited.composer.canSend).toBe(true);
      // Writing something else does not discard what was not delivered.
      expect(waiting()).toHaveLength(1);
    } else {
      expect(waiting()).toMatchObject([
        {
          commandId: command.commandId,
          text: "original draft",
          view: null,
          undelivered: "unknown",
        },
      ]);
      expect(f.storage.get(pending)).toBe(command.commandId);
      expect(view.composer.canSend).toBe(false);
      // Another tab's admission is not a receipt for this draft, nor a
      // destination for it. Only observing its own command consumes the draft.
      f.conversation.summary = {
        id: "chat",
        title: "Another reply",
        leaf: null,
        origin: "webui",
        status: "starting",
        updatedAt: 1,
        live: { epoch: "owner", commandId: crypto.randomUUID() },
      };
      expect(f.draw().composer.input?.enabled).toBe(false);
      expect(f.storage.get(pending)).toBe(command.commandId);
      f.conversation.summary = {
        ...required(f.conversation.summary),
        live: { epoch: "owner", commandId: command.commandId },
      };
      f.draw();
      // Its own command observed: the message is on its way again, and the
      // service's row takes it over when that is read.
      expect(waiting()).toEqual([]);
      expect(
        elements<ComponentProps<typeof ChatTranscript>>(
          f.draw().tree,
          ChatTranscript,
        )[0].props.echo,
      ).toMatchObject({ text: "original draft" });
      expect(f.draw().composer.draft).toBe("");
      expect(f.storage.has(pending)).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(10000);
    f.draw();
    expect(f.client.workbenchCommand).toHaveBeenCalledTimes(1);
  },
);

// Only auxiliary workbench reads are stubbed. The workspace consumes the real
// hook/reader; each transport Promise settles on request, even after abort.
it.each([
  { change: "paused history", held: "head" },
  { change: "readable without owner", held: "turn" },
  { change: "attachment version", held: "turn" },
  { change: "epoch", held: "head" },
])(
  "$change fences a late $held before the new complete observation",
  async ({ change, held }) => {
    vi.useFakeTimers();
    const turn = loaded("live", "live:user", 0);
    const f = workspaceFixture([turn]);
    workspace.conversation = undefined;
    const requests: {
      read: WorkbenchRead;
      signal: AbortSignal;
      resolve(value: WorkbenchResult): void;
      reject(error: Error): void;
    }[] = [];
    Object.assign(f.client, {
      workbenchRead: (read: WorkbenchRead, signal: AbortSignal) =>
        new Promise((resolve, reject) =>
          requests.push({
            read,
            signal,
            resolve: (value) => resolve({ kind: "ok", value }),
            reject,
          }),
        ),
    });
    const take = (kind: WorkbenchRead["kind"]) => {
      const pending = required(requests.shift());
      expect(pending.read).toMatchObject({ kind, leaf: "leaf" });
      return pending;
    };
    // No summary.live, so an epoch check on that optional field cannot help.
    const head: WorkbenchResult = {
      kind: "conversation",
      leaf: "leaf",
      continues: true,
      turns: 1,
      branches: 2,
      runs: [],
      attempt: null,
      summary: { ...required(f.conversation.summary), status: "running" },
    };
    const body = (text: string): WorkbenchResult => ({
      kind: "conversation-turn",
      conversationId: "chat",
      leaf: "leaf",
      ordinal: 0,
      start: 0,
      turn: { ...turn.header, activity: { kind: "thinking", sequence: 1 } },
      steps: turn.steps.map((s) =>
        s.role === "assistant" ? { ...s, text } : s,
      ),
    });
    // Flush microtasks at a fixed fake instant; no poll interval is advanced.
    const flush = () => vi.advanceTimersByTimeAsync(0);
    const acceptHead = async () => {
      take("conversation").resolve(head);
      await flush();
    };
    const acceptTurn = async (text: string) => {
      take("conversation-turn").resolve(body(text));
      await flush();
    };
    const onActivity =
      vi.fn<NonNullable<ComponentProps<typeof ChatWorkspace>["onActivity"]>>();
    const prepare = vi.fn(async () => {});
    const props: Partial<ComponentProps<typeof ChatWorkspace>> = {
      initialLeaf: "leaf",
      available: true,
      enabled: false,
      onActivity,
      prepareForSend: prepare,
    };
    const draw = () => f.draw(false, props);
    const check = (flow: boolean, text: string) => {
      const view = draw();
      expect(view.composer.flow).toBe(flow);
      expect(onActivity.mock.lastCall?.[0].replyClock).toBe(
        flow ? turn.header.at : "unavailable",
      );
      expect(view.rows[0].view.props.turn.steps[1].text).toBe(text);
      expect(view.composer.draft).toBe("keep this draft");
      expect(f.root.scrollTop).toBe(1234);
      expect(requests).toHaveLength(0);
      return view.rows[0].view.props.turn;
    };
    draw(); // Mount, then activate the reader.
    draw();
    await acceptHead();
    await acceptTurn("displayed");
    const shown = draw();
    expect(shown.composer.flow).toBe(true); // Send is not observation.
    shown.composer.onDraft("keep this draft");
    f.root.scrollTop = 1234;
    shown.scroll();
    props.observe = 1;
    draw(); // Start a sync which the transport will not finish on abort.
    if (held === "turn") await acceptHead();
    const obsolete = take(
      held === "turn" ? "conversation-turn" : "conversation",
    );
    let retained = "displayed";
    if (change === "paused history") {
      props.available = false;
      check(false, retained);
      props.available = true;
    } else if (change === "readable without owner") {
      props.modelAvailability = { status: "unavailable" };
      expect(draw().composer.flow).toBe(false);
      await acceptHead();
      retained = "readable history";
      await acceptTurn(retained);
      check(false, retained);
      delete props.modelAvailability; // Reattach with exactly the original IDs.
    } else {
      props.modelAvailability = {
        status: "ready",
        epoch: change === "epoch" ? "next" : "epoch",
        attachmentVersion: change === "epoch" ? 1 : 2,
      };
    }
    // This render, not a later render after the effect, already hides live UI.
    expect(draw().composer.flow).toBe(false);
    const current = take("conversation"); // Replacement starts without manual Refresh.
    expect(obsolete.signal.aborted).toBe(true);
    check(false, retained);
    const lateFailure = change === "epoch";
    if (!lateFailure) {
      obsolete.resolve(
        held === "turn"
          ? body("obsolete")
          : { ...head, turns: 0, summary: null },
      );
      await flush();
      check(false, retained);
    }
    current.resolve(head);
    await flush();
    const lastPage = take("conversation-turn");
    check(false, retained);
    lastPage.resolve(body("current"));
    await flush();
    const confirmed = check(true, "current");
    if (lateFailure) {
      obsolete.reject(new Error("obsolete failure"));
      await flush();
      check(true, "current");
    }
    // A current read error, unlike a retired one, does invalidate activity.
    props.observe++;
    draw();
    await acceptHead();
    take("conversation-turn").reject(new Error("read failed"));
    await flush();
    expect(check(false, "current")).toBe(confirmed);
    props.observe++;
    draw();
    await acceptHead();
    await acceptTurn("recovered");
    check(true, "recovered");
    expect(prepare).not.toHaveBeenCalled();
    expect(f.client.workbenchCommand).not.toHaveBeenCalled();
  },
);

it("passes flow only for thinking or tool activity of the last running turn on the observed branch", () => {
  const turn = loaded("live", "live:user", 0);
  const f = workspaceFixture([turn]);
  const view = f.conversation;
  const summary = { ...required(view.summary), status: "running" as const };
  view.summary = summary;
  const flow = () => f.draw().composer.flow;
  for (const kind of ["waiting", "text", "tool", "thinking"] as const) {
    turn.header.activity = { kind, sequence: 2 };
    expect(flow()).toBe(kind === "tool" || kind === "thinking");
  }
  view.summary = {
    ...required(view.summary),
    live: { epoch: "old", commandId: "old" },
  };
  expect(flow()).toBe(false);
  view.summary = { ...required(view.summary), live: undefined, id: "other" };
  expect(flow()).toBe(false);
  view.summary = { ...required(view.summary), id: "chat", status: "completed" };
  expect(flow()).toBe(false);
  view.summary = summary;
  view.count++;
  expect(flow()).toBe(false); // Last displayed turn isn't the branch's last turn.
  view.count--;
  turn.header.status = "completed";
  expect(flow()).toBe(false);
  view.summary = undefined; // Branch change awaiting its first head.
  expect(flow()).toBe(false);
});

it.each(["en", "zh"] as const)(
  "%s: composer hint prioritizes unobserved mode over retained on or next-Send intent",
  (locale) => {
    workspace.t = (key) => translate(locale, key);
    const f = workspaceFixture([loaded("one", undefined, 0)]);
    for (const active of [false, true]) {
      workspace.modeActive = active;
      for (const slash of [false, true]) {
        f.draw().composer.onDraft(
          slash ? "/cadence specimen" : "ordinary message",
        );
        workspace.modeError = "unavailable";
        const unknown = f.draw().composer;
        expect(unknown.hint).toBe("");
        expect(unknown.cadence).toMatchObject({
          known: false,
          active,
          armed: active || slash,
        });
        if (!active && !slash) expect(unknown.canSend).toBe(true);
        workspace.modeError = "";
        const known = f.draw().composer;
        expect(known.hint).toBe("");
        expect(known.cadence).toMatchObject({
          known: true,
          active,
          armed: active || slash,
        });
        expect(f.client.workbenchCommand).not.toHaveBeenCalled();
      }
    }
  },
);

it.each(["failed", "canceled"] as const)(
  "an unsaved first %s attempt shows the transcript instead of the welcome screen",
  (status) => {
    const f = workspaceFixture([]);
    Object.assign(f.conversation, {
      summary: null,
      count: 0,
      leaf: null,
      branches: 0,
    });
    expect(elements(f.draw().tree, ChatWelcome)).toHaveLength(1);
    const attempt = {
      commandId: "first",
      status,
      text: "First specimen",
      notice: "Not saved",
    };
    f.conversation.attempt = attempt;
    const { tree } = f.draw();
    expect(elements(tree, ChatWelcome)).toHaveLength(0);
    expect(
      elements(tree, "p").some((el) => el.props.children === attempt.text),
    ).toBe(true);
    expect(
      elements(tree, "span").some((el) => el.props.children === status),
    ).toBe(true);
    f.conversation.attempt = null;
    f.conversation.undelivered = [attempt];
    const recovery = f.draw().tree;
    expect(elements(recovery, ChatWelcome)).toHaveLength(0);
    const waiting = elements<ComponentProps<typeof WaitingMessages>>(
      recovery,
      WaitingMessages,
    )[0].props;
    expect(waiting.undelivered).toEqual([attempt]);
    expect(waiting.onRestore).toBeTypeOf("function");
    f.conversation.undelivered = [];
    f.conversation.pending = [
      { commandId: "waiting", text: "Next specimen", mode: "queue" },
    ];
    expect(elements(f.draw().tree, ChatWelcome)).toHaveLength(0);
  },
);

it("ChatWorkspace keeps outer row identities through Pi handoff, inserted blocks, settlement, re-observation and earlier pages, without merging equal bodies", () => {
  const preview = loaded("command", "command:user", 1);
  const other = loaded("other-command", "other:user", 2);
  const f = workspaceFixture([preview, other]);
  const initial = f.draw().rows;
  expect(initial.map((row) => row.outer.key)).toEqual([
    "command:user",
    "other:user",
  ]);
  const durable: LoadedTurn = {
    ...preview,
    header: { ...preview.header, id: "pi-user" },
    steps: [
      preview.steps[0],
      preview.steps[1],
      {
        ...preview.steps[2],
        id: "thinking",
        renderId: "capture:thinking:0",
        role: "thinking",
        parts: 0,
      },
      {
        ...preview.steps[2],
        id: "inserted-call",
        renderId: "capture:inserted-tool:0",
      },
      { ...preview.steps[2], id: "pi-tool", state: "completed" },
    ],
  };
  const final = {
    ...durable,
    header: { ...durable.header, status: "completed" as const },
  };
  const sameRow = f.rowAt("command").el;
  for (const turns of [
    [durable, other],
    [final, other],
    [loaded("old-pi", undefined, 0), final, other],
    [
      loaded("old-pi", undefined, 0),
      { ...final, header: { ...final.header } },
      other,
    ],
  ]) {
    f.conversation.turns = turns;
    const rows = f.draw().rows;
    expect(rows.find((row) => row.view.props.turn === other)?.outer.key).toBe(
      initial[1].outer.key,
    );
    expect(rows.find((row) => row.lazy.props.id === "pi-user")?.outer.key).toBe(
      initial[0].outer.key,
    );
    expect(f.rowAt("pi-user").el).toBe(sameRow);
    expect(rows.map((row) => row.view.props.turn.steps[1].text)).toEqual(
      turns.map(() => "Same answer"),
    );
  }
  const rows = f.draw().rows;
  expect(rows[0].outer.key).toBe("old-pi"); // No invented links for legacy history.
  expect(new Set(rows.map((row) => row.outer.key)).size).toBe(3);
  // Window registration/measurement and navigation keep actual read ids.
  expect(rows.map((row) => row.lazy.props.id)).toEqual([
    "old-pi",
    "pi-user",
    "other-command",
  ]);
  const measured = f.rowAt("pi-user");
  measured.height = 777;
  f.observers[0].resize(measured.el);
  f.flushFrames();
  expect(f.draw().rows[1].lazy.props.height).toBe(777);
});

// Inspect the actual memoized segment elements and their inner renderer, not a
// parallel key calculator. These are controlled component trees, NOT mounted
// React DOM continuity or layout evidence.
function markdownSegments(props: ComponentProps<typeof StreamMarkdown>) {
  const body = (
    StreamMarkdown as unknown as {
      type(props: ComponentProps<typeof StreamMarkdown>): ReactElement<{
        children: ReactElement<{ text: string }>[];
      }>;
    }
  ).type(props);
  return body.props.children.map((element) => {
    const renderer = (
      element.type as unknown as {
        type(props: { text: string }): ReactElement<{ text: string }>;
      }
    ).type(element.props);
    return {
      key: element.key,
      type: element.type,
      text: element.props.text,
      renderer: renderer.type,
      renderedText: renderer.props.text,
    };
  });
}

function renderTurn(props: ComponentProps<typeof ChatTurnView>) {
  const tree = (
    ChatTurnView as unknown as {
      type(props: ComponentProps<typeof ChatTurnView>): ReactNode;
    }
  ).type(props);
  commit();
  return tree;
}

it.each(["user", "assistant"] as const)(
  "keeps the %s preview beside the pending and failed detail notice",
  async (role) => {
    const { turn, step, requests, detail } = fixture();
    step.role = role;
    step.text = `${role} preview`;
    step.state = "completed";
    turn.header.status = "completed";
    turn.header.stable = 1;
    const draw = () => {
      const row = child("turn", () => renderTurn({ turn }));
      const message = required(
        elements<ComponentProps<"article">>(row, "article").find(
          (el) => el.props.className === `msg msg-${role}`,
        ),
      );
      const parent = required(
        elements<ComponentProps<"div">>(message, "div").find(
          (el) =>
            el.props.className === (role === "user" ? "msg-body" : "msg-part"),
        ),
      );
      const view = Children.toArray(parent.props.children).find(
        (el) => isValidElement(el) && el.type === StepText,
      );
      if (!isValidElement<ComponentProps<typeof StepText>>(view))
        throw Error("missing message step");
      const content = child(step.id, () => {
        const tree = StepText(view.props);
        commit();
        return tree;
      });
      const [preview, ...notes] = Children.toArray(content.props.children);
      expect(preview).toMatchObject({
        props: { className: "msg-text single" },
      });
      const markdown = role === "user" ? Markdown : StreamMarkdown;
      expect(elements<{ text: string }>(preview, markdown)[0]?.props.text).toBe(
        step.text,
      );
      return notes;
    };
    expect(draw()).toEqual([]);
    expect(detail).not.toHaveBeenCalled();
    step.clipped = true;
    const loadingNotes = draw();
    expect(loadingNotes).toHaveLength(1);
    expect(loadingNotes[0]).toMatchObject({
      props: { className: "quiet-loading" },
    });
    expect(elements(loadingNotes[0], "span")).toMatchObject([
      { props: { className: "working-spin", "aria-hidden": "true" } },
      {
        props: {
          className: "visually-hidden",
          children: "Reading the rest of this message…",
        },
      },
    ]);
    expect(detail).toHaveBeenCalledExactlyOnceWith(
      0,
      1,
      expect.any(AbortSignal),
    );
    const error = `${role} detail unavailable`;
    requests[0].reject(new Error(error));
    await settle();
    expect(draw()).toMatchObject([
      { props: { className: "banner-notice", children: error } },
    ]);
  },
);

it("the real chat path keeps source-position Markdown identities across append, active-to-frozen, durable/terminal handoff, tool insertion and history observations", () => {
  const text = "Header 🚀\r\n\r\n- item\r\n\r\n  continuation\r\n\r\nTail";
  const base = loaded("command", "command:user", 1);
  const preview: LoadedTurn = {
    ...base,
    steps: base.steps.map((step, i) =>
      i === 1 ? { ...step, text, state: "streaming" } : step,
    ),
  };
  const f = workspaceFixture([preview]);
  const draw = () => {
    const { outer, view } = required(
      f
        .draw()
        .rows.find((row) => row.view.props.turn.renderId === preview.renderId),
    );
    const rowPath = `row:${outer.key}`;
    const row = child(rowPath, () => renderTurn(view.props));
    const part = required(
      elements<{ className?: string; children?: ReactNode }>(row, "div").find(
        (element) => element.props.className === "msg-part",
      ),
    );
    const step = required(
      elements<ComponentProps<typeof StepText>>(part, StepText)[0],
    );
    const partPath = `${rowPath}/part:${part.key}`;
    const content = child(partPath, () => {
      const tree = StepText(step.props);
      commit();
      return tree;
    });
    const markdown = required(
      elements<ComponentProps<typeof StreamMarkdown>>(
        content,
        StreamMarkdown,
      )[0],
    );
    return {
      row: outer.key,
      part: part.key,
      type: markdown.type,
      streaming: markdown.props.streaming,
      segments: child(`${partPath}/markdown`, () =>
        markdownSegments(markdown.props),
      ),
    };
  };
  const initial = draw();
  expect(initial.streaming).toBe(true);
  expect(initial.segments.map((segment) => segment.key)).toEqual([
    "stream-offset:0",
    `stream-offset:${text.indexOf("- item")}`,
    `stream-offset:${text.indexOf("Tail")}`,
  ]);
  expect(initial.segments.map((segment) => segment.renderedText).join("")).toBe(
    text,
  );
  expect(
    initial.segments.every((segment) => segment.renderer === MarkdownBody),
  ).toBe(true);

  const appended: LoadedTurn = {
    ...preview,
    steps: preview.steps.map((step, i) =>
      i === 1
        ? { ...step, text: `${text}\r\n\r\n## Next\r\n\r\nnew tail` }
        : step,
    ),
  };
  f.conversation.turns = [appended];
  const next = draw();
  // Complete prefix props and identities do not change. The old active tail
  // gains only its source separator and keeps both component/renderer types.
  expect(next.segments.slice(0, 2)).toEqual(initial.segments.slice(0, 2));
  expect(next.segments[2]).toEqual({
    ...initial.segments[2],
    text: "Tail\r\n\r\n",
    renderedText: "Tail\r\n\r\n",
  });
  expect(next.segments.map((segment) => segment.text).join("")).toBe(
    appended.steps[1].text,
  );

  const durable: LoadedTurn = {
    ...appended,
    header: { ...appended.header, id: "pi-user" },
    steps: [
      appended.steps[0],
      { ...appended.steps[2], id: "new-tool", renderId: "capture:unrelated:0" },
      { ...appended.steps[1], id: "pi-text", state: "completed" },
      appended.steps[2],
    ],
  };
  const terminal: LoadedTurn = {
    ...durable,
    header: {
      ...durable.header,
      status: "completed",
      stable: durable.steps.length,
    },
  };
  for (const turns of [
    [durable],
    [terminal],
    [{ ...terminal, steps: terminal.steps.map((step) => ({ ...step })) }],
    [loaded("older-pi", undefined, 0), terminal],
  ]) {
    f.conversation.turns = turns;
    const observed = draw();
    expect(observed.streaming).toBe(false);
    expect(observed).toEqual({ ...next, streaming: false });
  }
});

it.each([
  {
    before: "Unchanged prefix\n\n\\[\na\n\nb",
    append: "\n\\]\n\nAfter",
  },
  {
    before: "Unchanged prefix\n\n[ref]\n\nMiddle",
    append: "\n\n> [ref]: https://example.com/",
  },
  {
    before: "Unchanged prefix\n\nNote[^n]\n\nMiddle",
    append: "\n\n[^n]: note",
  },
])(
  "new syntax only revises the dependent suffix, without replacing the unaffected prefix ($append)",
  ({ before, append }) => {
    const initial = render(() =>
      markdownSegments({ text: before, streaming: true }),
    );
    const next = render(() =>
      markdownSegments({ text: before + append, streaming: true }),
    );
    expect(next[0]).toEqual(initial[0]);
    expect(next[1].key).toBe(initial[1].key);
    expect(next[1].type).toBe(initial[1].type);
    expect(next[1].renderer).toBe(MarkdownBody);
    expect(next.map((segment) => segment.text).join("")).toBe(before + append);
    for (const streaming of [false, true, false])
      expect(
        render(() => markdownSegments({ text: before + append, streaming })),
      ).toEqual(next);
  },
);

it("the main row's actual ancestor and step keys preserve an opened tool and its read value during handoff and a pending final read", async () => {
  const source = fixture();
  const preview = {
    ...loaded("command", "command:user", 0),
    detail: source.detail,
  };
  const f = workspaceFixture([preview]);
  // Execute only the actual row/tool components, in hook cells addressed by
  // their returned keys. No inner-key-only assertion can hide an outer remount.
  const tool = () => {
    const { outer, view } = required(
      f
        .draw()
        .rows.find((row) => row.view.props.turn.renderId === preview.renderId),
    );
    const rowTree = child(`row:${outer.key}`, () => {
      const body = (
        ChatTurnView as unknown as {
          type(props: ComponentProps<typeof ChatTurnView>): ReactNode;
        }
      ).type(view.props);
      commit();
      return body;
    });
    const element = elements<ComponentProps<typeof ToolStep>>(
      rowTree,
      ToolStep,
    )[0];
    return child(`row:${outer.key}/tool:${element.key}`, () => {
      const body = ToolStep(element.props);
      commit();
      return {
        head: elements<ComponentProps<typeof CollapsibleHead>>(
          body,
          CollapsibleHead,
        )[0].props,
        output: elements<{ children?: ReactNode }>(body, "pre").map(
          (node) => node.props.children,
        ),
      };
    });
  };
  expect(tool().head.open).toBe(false);
  expect(source.detail).not.toHaveBeenCalled();
  tool().head.onToggle();
  expect(tool().head.open).toBe(true);
  source.requests[0].resolve({ text: "already visible output", args: "" });
  await settle();
  expect(tool().output).toContain("already visible output");
  f.conversation.turns = [
    {
      ...preview,
      header: { ...preview.header, id: "pi-user", status: "completed" },
      steps: [
        ...preview.steps.slice(0, 2),
        {
          ...preview.steps[2],
          id: "thinking",
          renderId: "thinking",
          role: "thinking",
          parts: 0,
        },
        {
          ...preview.steps[2],
          id: "pi-call",
          state: "completed",
          version: "final",
        },
      ],
    },
  ];
  const handoff = tool();
  expect(handoff.head.open).toBe(true);
  expect(handoff.output).toContain("already visible output");
  expect(source.detail).toHaveBeenLastCalledWith(3, 1, expect.any(AbortSignal));
  expect(source.requests[0].signal.aborted).toBe(true);
  source.requests[1].resolve({ text: "final output", args: "" });
  await settle();
  expect(tool().output).toContain("final output");
  f.conversation.turns = [
    loaded("earlier-pi", undefined, 0),
    ...f.conversation.turns,
  ];
  expect(tool().head.open).toBe(true);
  expect(tool().output).toContain("final output");
  tool().head.onToggle();
  expect(tool().head.open).toBe(false);
  expect(source.requests[1].signal.aborted).toBe(true);
  expect(source.detail).toHaveBeenCalledTimes(2);
});

it("registered row resize follows without a new observation, respects the 80px intent boundary, and Latest resumes it; observers clean up", () => {
  const f = workspaceFixture([loaded("pi-user", "command:user", 0)]);
  let view = f.draw();
  const observer = f.observers[0];
  const row = f.rowAt("pi-user");
  expect(f.observers).toHaveLength(1);
  expect(observer.targets).toEqual(new Set([f.root, row.el]));
  const summary = f.conversation.summary;
  const turns = f.conversation.turns;
  const grow = (height: number) => {
    f.root.scrollHeight += height;
    row.height += height;
    observer.resize(row.el);
    f.flushFrames();
  };
  grow(400); // Image/detail completion, no parent read or render.
  expect(f.root.scrollTop).toBe(2400);
  f.root.scrollTop = f.root.scrollHeight - f.root.clientHeight - 79;
  view.scroll();
  grow(100);
  expect(f.root.scrollTop).toBe(2500);
  f.root.scrollTop = f.root.scrollHeight - f.root.clientHeight - 80;
  view.scroll();
  const paused = f.root.scrollTop;
  grow(300);
  expect(f.root.scrollTop).toBe(paused);
  view = f.draw();
  expect(view.latest).toBeTypeOf("function");
  f.root.scrollHeight += 100;
  required(view.composer.onResized)();
  expect(f.root.scrollTop).toBe(paused); // Composer keeps the same intent rule.
  required(view.latest)();
  expect(f.root.scrollTop).toBe(2900);
  grow(200); // The original observer reads the current stick ref.
  expect(f.root.scrollTop).toBe(3100);
  view = f.draw();
  expect(view.latest).toBeUndefined();
  f.root.scrollHeight += 100;
  required(view.composer.onResized)();
  expect(f.root.scrollTop).toBe(3200);
  expect(f.conversation.summary).toBe(summary);
  expect(f.conversation.turns).toBe(turns);
  expect(f.observers).toHaveLength(1);
  f.conversation.turns = [];
  f.draw();
  expect(observer.unobserve).toHaveBeenCalledWith(row.el);
  expect(observer.targets).toEqual(new Set([f.root]));
  observer.resize(f.root as unknown as Element);
  expect(f.frames.size).toBeGreaterThan(0);
  for (const cell of hooks.cells) {
    cell.cleanup?.();
    cell.cleanup = undefined;
  }
  expect(observer.disconnect).toHaveBeenCalledTimes(1);
  expect(observer.targets.size).toBe(0);
  expect(f.frames.size).toBe(0);
});

it("a fresh poll with unchanged content leaves the visible near-end control in place; content growth still follows", () => {
  const f = workspaceFixture([loaded("pi-user", "command:user", 0)]);
  const view = f.draw();
  const near = f.root.scrollHeight - f.root.clientHeight - 48;
  f.root.scrollTop = near;
  view.scroll();
  // A new observation with the same settled turn, not reader input or growth.
  f.conversation.turns = [...f.conversation.turns];
  f.draw();
  expect(f.root.scrollTop).toBe(near);
  // The mounted row may be observed again after that render. Its initial
  // resize delivery isn't evidence that the scrollable extent changed.
  f.observers[0].resize(f.rowAt("pi-user").el);
  expect(f.root.scrollTop).toBe(near);
  // Growth outside the measured turn (e.g. a newly displayed queued input).
  f.root.scrollHeight += 120;
  f.draw();
  expect(f.root.scrollTop).toBe(f.root.scrollHeight);
  // A real scrollport resize also changes the end, without a taller row.
  f.root.scrollTop = f.root.scrollHeight - f.root.clientHeight - 48;
  view.scroll();
  f.root.clientHeight -= 32;
  f.observers[0].resize(f.root as unknown as Element);
  expect(f.root.scrollTop).toBe(f.root.scrollHeight);
});

it("does not mistake a queued bottom-follow scroll for reader intent when lazy detail replaces its loading row", () => {
  const f = workspaceFixture([loaded("pi-tool", undefined, 0)]);
  const view = f.draw();
  const row = f.rowAt("pi-tool");
  // Model browser clamping and queued scroll delivery independently of RO.
  let top = f.root.scrollHeight - f.root.clientHeight;
  Object.defineProperty(f.root, "scrollTop", {
    get: () => top,
    set: (y: number) => {
      top = Math.min(y, f.root.scrollHeight - f.root.clientHeight);
    },
  });
  row.height += 48;
  f.root.scrollHeight += 48;
  f.observers[0].resize(row.el);
  expect(top).toBe(1448);
  row.height += 428;
  f.root.scrollHeight += 428;
  view.scroll(); // The event for 1448 arrives after the detail layout.
  f.observers[0].resize(row.el);
  expect(top).toBe(1876);
  f.root.scrollTop -= 144; // A different offset really is the reader's scroll.
  view.scroll();
  f.root.scrollHeight += 300;
  f.observers[0].resize(row.el);
  expect(top).toBe(1732);
  expect(f.draw().latest).toBeTypeOf("function");
});

it("up-scroll survives hiding and earlier-page anchoring, while user return to the bottom restores resize following", () => {
  const recent = loaded("pi-recent", "command:recent", 1);
  const f = workspaceFixture([recent]);
  f.conversation.earlier = true;
  let view = f.draw();
  f.root.scrollTop = 500;
  view.scroll();
  expect(f.conversation.loadEarlier).toHaveBeenCalledTimes(1);
  view = f.draw(true);
  f.root.scrollTop = 0; // display:none loses the browser's scroll offset.
  view.scroll(); // Hidden scroll events must not overwrite lastTop or stick.
  f.root.scrollHeight += 200;
  f.observers[0].resize(f.rowAt("pi-recent").el);
  expect(f.root.scrollTop).toBe(0);
  view = f.draw(false);
  expect(f.root.scrollTop).toBe(500);
  f.root.scrollHeight += 320;
  f.conversation.turns = [loaded("pi-old", undefined, 0), recent];
  view = f.draw();
  expect(f.root.scrollTop).toBe(820); // Non-native anchoring fixture.
  f.root.scrollHeight += 100;
  f.observers[0].resize(f.rowAt("pi-recent").el);
  expect(f.root.scrollTop).toBe(820);
  f.root.scrollTop = f.root.scrollHeight - f.root.clientHeight;
  view.scroll();
  f.root.scrollHeight += 150;
  f.observers[0].resize(f.rowAt("pi-recent").el);
  expect(f.root.scrollTop).toBe(f.root.scrollHeight);
  expect(f.draw().latest).toBeUndefined();
});

it("versions, question tracking/jump pin, workflow placement, edit/continue and Send anchors use Pi read coordinates, not render ids", async () => {
  const first = loaded("pi-first", "command:first", 0);
  const second = loaded("pi-second", "command:second", 1);
  first.header.status = second.header.status = "completed";
  const f = workspaceFixture([first, second]);
  workspace.nodes = [
    ...workspace.nodes,
    {
      ...workspace.nodes[0],
      id: "pi-alternate",
      leaf: "alternate-leaf",
      current: false,
    },
  ];
  const run: WorkflowRun = {
    id: "workflow",
    epoch: "epoch",
    goal: "Work",
    status: "running",
    phase: "implementing",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [],
    diagnostics: {
      acceptedAt: 150,
      acquiredAt: null,
      settledAt: null,
      owner: {
        version: "fixture",
        build: "fixture",
        entry: "fixture",
        pid: 1,
        node: "fixture",
        platform: "fixture",
        startedAt: 1,
      },
    },
  };
  workspace.runs = new Map([[run.id, run]]);
  f.conversation.runs = [run.id];
  let view = f.draw();
  expect(view.rows[0].view.props).toMatchObject({ version: 1, versions: 2 });
  expect(
    elements<ComponentProps<typeof WorkflowLine>>(
      view.rows[0].outer,
      WorkflowLine,
    )[0].props.run,
  ).toBe(run);
  expect(elements(view.rows[1].outer, WorkflowLine)).toHaveLength(0);
  expect(view.rail.questions.map((q) => q.id)).toEqual([
    "pi-first",
    "pi-second",
  ]);
  f.root.scrollTop = 400;
  f.rowAt("pi-first").top = 0;
  f.rowAt("pi-second").top = 500;
  view.scroll();
  f.flushFrames();
  view = f.draw();
  expect(view.rail.active).toBe(0);
  view.rail.onJump("pi-first");
  f.draw();
  view = f.draw();
  f.flushFrames();
  expect(f.rowAt("pi-first").el.scrollIntoView).toHaveBeenCalledWith({
    block: "start",
  });
  // Force it beyond the lazy window and its measured tail budget: only the
  // read-id jump pin can keep this row mounted.
  f.rowAt("pi-first").top = -6000;
  f.rowAt("pi-second").height = 3000;
  f.observers[0].resize(f.rowAt("pi-second").el);
  f.flushFrames();
  f.conversation.turns = [...f.conversation.turns];
  f.draw();
  view = f.draw();
  expect(view.rows[0].lazy.props.show).toBe(true);
  required(view.rows[0].view.props.onContinue)("pi-first");
  f.draw();
  view = f.draw();
  expect(
    JSON.parse(required(f.storage.get("cadence:draft:workspace:chat:anchor"))),
  ).toMatchObject({
    turnId: "pi-first",
    entry: "pi-first-end",
    kind: "continue",
  });
  expect(view.rows.map((row) => row.view.props.off)).toEqual([false, true]);
  expect(
    elements<{ className?: string }>(view.rows[1].outer, "div").some(
      (el) => el.props.className === "chat-anchor-divider",
    ),
  ).toBe(true);
  required(view.rows[0].view.props.onEdit)("pi-first");
  f.draw();
  view = f.draw();
  expect(
    JSON.parse(required(f.storage.get("cadence:draft:workspace:chat:anchor"))),
  ).toMatchObject({
    turnId: "pi-first",
    entry: "pi-first-parent",
    kind: "edit",
  });
  expect(view.rows.map((row) => row.view.props.off)).toEqual([true, true]);
  expect(
    elements<{ className?: string }>(view.rows[0].outer, "div").some(
      (el) => el.props.className === "chat-anchor-divider",
    ),
  ).toBe(true);
  view.composer.onSend();
  for (let i = 0; i < 12; ++i) await Promise.resolve();
  expect(f.client.workbenchCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "send",
      head: "pi-first-parent",
      text: "Same question",
    }),
  );
  required(view.rows[0].view.props.onVersion)("pi-first", 1);
  expect(f.conversation.choose).toHaveBeenCalledWith("alternate-leaf", 0);
});

// This consumes the backend-checked shared contract through the real reader.
// The workspace's observation hook is controlled, but no LoadedTurn or detail
// closure is fabricated: all rows and lazy reads originate in ConversationReader.
async function independentViewFixture(
  kind: IndependentCase,
  order: TimelineOrder,
  terminal: IndependentCheckpoint["status"] = "completed",
) {
  vi.useFakeTimers();
  const ids = independentFixtureIds(),
    points = independentTimeline(order, terminal);
  let snapshot = independentResults(ids, kind, points[0]);
  const requests: {
    read: WorkbenchRead;
    signal?: AbortSignal;
    value: WorkbenchResult;
    replied: boolean;
    reply(): void;
  }[] = [];
  const client = new ServiceClient(
    transport({
      workbenchRead: (read, signal) => {
        const value = decodeWorkbenchResult(independentRead(snapshot, read));
        if (read.kind !== "conversation-step")
          return Promise.resolve({ kind: "ok", value });
        return new Promise((resolve) =>
          requests.push({
            read,
            signal,
            value,
            replied: false,
            reply() {
              expect(this.replied).toBe(false);
              this.replied = true;
              resolve({ kind: "ok", value });
            },
          }),
        );
      },
    }),
  );
  let reader = new ConversationReader(client, ids.conversation, () => {});
  reader.setActive(true);
  await vi.advanceTimersByTimeAsync(0);
  const f = workspaceFixture(reader.view().turns);
  const orderedSteps = (node: ReactNode): ChatStep[] => {
    if (Array.isArray(node)) return node.flatMap(orderedSteps);
    if (!isValidElement<{ children?: ReactNode; step?: ChatStep }>(node))
      return [];
    if (node.type === ToolStep || node.type === StepText)
      return [required(node.props.step)];
    return orderedSteps(node.props.children);
  };
  const draw = () => {
    Object.assign(f.conversation, reader.view());
    const rows = f.draw().rows;
    const { outer, view } = required(
      rows.find(
        (r) => r.view.props.turn.renderId === `command:${ids.command}:user`,
      ),
    );
    const rowPath = `row:${outer.key}/view:${view.key}`;
    const tree = child(rowPath, () => {
      const body = (
        ChatTurnView as unknown as {
          type(p: ComponentProps<typeof ChatTurnView>): ReactNode;
        }
      ).type(view.props);
      commit();
      return body;
    });
    const tools = elements<ComponentProps<typeof ToolStep>>(tree, ToolStep).map(
      (element) => {
        const row = required(
          elements<{ className?: string; onFocusCapture(): void }>(
            tree,
            "div",
          ).find(
            (el) =>
              el.props.className === "trace-entry" && el.key === element.key,
          ),
        );
        const path = `${rowPath}/trace:${row.key}/tool:${element.key}`;
        return child(path, () => {
          const body = ToolStep(element.props);
          commit();
          return {
            path,
            step: element.props.step,
            focus: row.props.onFocusCapture,
            head: required(
              elements<ComponentProps<typeof CollapsibleHead>>(
                body,
                CollapsibleHead,
              )[0],
            ).props,
            output: elements<{ children?: ReactNode }>(body, "pre").map(
              (pre) => pre.props.children,
            ),
          };
        });
      },
    );
    expect(orderedSteps(tree).map((s) => s.renderId)).toEqual(
      snapshot.turn.steps.map((s) => s.renderId),
    );
    return { rowPath, tools, rows, turn: view.props.turn };
  };
  return {
    ids,
    points,
    requests,
    draw,
    tool: () =>
      required(
        draw().tools.find((t) => t.step.renderId === `call:${ids.execution}`),
      ),
    pending: () =>
      required(requests.findLast((r) => !r.replied && !r.signal?.aborted)),
    async observe(point: IndependentCheckpoint) {
      snapshot = independentResults(ids, kind, point);
      if (point.action === "reconnect") {
        reader.close();
        reader = new ConversationReader(client, ids.conversation, () => {});
        reader.setActive(true);
      } else reader.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.view().error).toBe("");
    },
    async earlier() {
      reader.loadEarlier();
      await vi.advanceTimersByTimeAsync(0);
    },
    close() {
      reader.close();
    },
  };
}

it.each(independentScenarios)(
  "$kind/$order/$terminal: actual reader and ChatTurnView/ToolStep keep an opened independent execution across handoff, equal-part updates, final reads, history and cold observation",
  async ({ kind, order, terminal }) => {
    const f = await independentViewFixture(kind, order, terminal);
    let path = "",
      visible = "",
      priorReadCount = 0;
    try {
      const rowPath = f.draw().rowPath;
      expect(f.requests).toHaveLength(0);
      for (const point of f.points.slice(1)) {
        await f.observe(point);
        const drawn = f.draw();
        expect(drawn.rowPath).toBe(rowPath);
        expect(drawn.tools).toHaveLength(
          (kind === "ambiguous" ? 2 : 0) + 1 + (point.repeated ? 1 : 0),
        );
        let tool = f.tool();
        if (point.action === "tool-start") {
          expect(tool.head.open).toBe(false);
          expect(f.requests).toHaveLength(0);
          path = tool.path;
          tool.focus(); // Keyboard focus enters the step before its disclosure.
          tool.head.onToggle();
          tool = f.tool();
        }
        expect(tool.path, point.action).toBe(path);
        expect(tool.head.open, point.action).toBe(true);
        expect(tool.step.parts).toBe(1);
        if (visible) expect(tool.output, point.action).toContain(visible);
        if (
          [
            "tool-first",
            "tool-later",
            "tool-end",
            "result-mark",
            "reply-end",
            "reconnect",
          ].includes(point.action)
        )
          expect(f.requests.length, point.action).toBeGreaterThan(
            priorReadCount,
          );
        // Complete only the currently wanted request, retaining the displayed
        // prior snapshot above while the same-part revision/final read waits.
        const pending = f.requests.findLast(
          (r) => !r.replied && !r.signal?.aborted,
        );
        if (pending) {
          pending.reply();
          await vi.advanceTimersByTimeAsync(0);
        }
        visible = point.output;
        if (visible) expect(f.tool().output).toContain(visible);
        expect(
          f.requests.every(
            (r) =>
              r.value.kind === "conversation-step" &&
              r.value.item.renderId === `call:${f.ids.execution}`,
          ),
        ).toBe(true);
        expect(
          f
            .draw()
            .tools.filter((t) => t.step.renderId !== `call:${f.ids.execution}`)
            .every((t) => !t.head.open),
        ).toBe(true);
        if (point.action === "result-mark") {
          await f.earlier();
          expect(f.draw().rows).toHaveLength(4);
          expect(f.tool().path).toBe(path);
          expect(f.tool().head.open).toBe(true);
          expect(f.tool().output).toContain(visible);
        }
        if (point.repeated) {
          const executions = f
            .draw()
            .tools.filter((t) => t.step.renderId?.startsWith("call:"));
          expect(executions.map((t) => t.step.renderId)).toEqual([
            `call:${f.ids.execution}`,
            `call:${f.ids.repeatExecution}`,
          ]);
          expect(executions[0].step.version).toBe(executions[1].step.version);
        }
        priorReadCount = f.requests.length;
      }
      const repeated = required(
        f
          .draw()
          .tools.find(
            (t) => t.step.renderId === `call:${f.ids.repeatExecution}`,
          ),
      );
      repeated.head.onToggle();
      f.draw();
      expect(f.requests).toHaveLength(priorReadCount + 1);
      const duplicateRead = f.pending();
      expect(duplicateRead.value).toMatchObject({
        kind: "conversation-step",
        item: {
          renderId: `call:${f.ids.repeatExecution}`,
          text: "final output",
        },
      });
      duplicateRead.reply();
      await vi.advanceTimersByTimeAsync(0);
      const executions = f
        .draw()
        .tools.filter((t) => t.step.renderId?.startsWith("call:"));
      expect(executions.map((t) => t.output)).toEqual([
        ["final output"],
        ["final output"],
      ]);
      for (const tool of executions) tool.head.onToggle();
      priorReadCount = f.requests.length;
      expect(f.tool().head.open).toBe(false);
      await f.observe(required(f.points.at(-1)));
      expect(f.tool().head.open).toBe(false);
      expect(f.requests).toHaveLength(priorReadCount);
    } finally {
      f.close();
    }
  },
);

it("an independent tool's late revision and retired-conversation replies cannot replace the currently opened output", async () => {
  const old = await independentViewFixture("ambiguous", "marker-first");
  let current: Awaited<ReturnType<typeof independentViewFixture>> | undefined;
  const point = (action: IndependentCheckpoint["action"]) =>
    required(old.points.find((p) => p.action === action));
  try {
    await old.observe(point("tool-first"));
    old.tool().head.onToggle();
    old.tool();
    const first = old.pending();
    first.reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(old.tool().output).toContain("first output");
    await old.observe(point("tool-later"));
    expect(old.tool().output).toContain("first output");
    const staleRevision = old.pending();
    await old.observe(point("tool-end"));
    expect(old.tool().output).toContain("first output");
    expect(staleRevision.signal?.aborted).toBe(true);
    const final = old.pending();
    final.reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(old.tool().output).toContain("final output");
    staleRevision.reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(old.tool().output).toContain("final output");
    await old.observe(point("result-mark"));
    old.tool();
    const retired = old.pending();
    old.close();
    expect(retired.signal?.aborted).toBe(true);
    current = await independentViewFixture("undeclared", "final-first");
    await current.observe(
      required(current.points.find((p) => p.action === "tool-first")),
    );
    expect(current.tool().head.open).toBe(false);
    expect(current.requests).toHaveLength(0);
    current.tool().head.onToggle();
    current.tool();
    current.pending().reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(current.tool().output).toContain("first output");
    retired.reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(current.tool().output).toContain("first output");
    expect(current.tool().output).not.toContain("final output");
  } finally {
    old.close();
    current?.close();
  }
});

it("expanding a long trace restores keyed steps, not their payloads; a focused summary survives a backward merge and an open detail follows its new coordinate", async () => {
  const { turn, step, detail, requests } = fixture();
  const part = (id: string, fields: Partial<ChatStep> = {}): ChatStep => ({
    ...step,
    id,
    renderId: `block:${id}`,
    state: "completed",
    ...fields,
  });
  const completed = Array.from({ length: 15 }, (_, i) => part(`tool-${i}`));
  completed.splice(
    3,
    0,
    part("empty", { role: "thinking", parts: 0, state: "unavailable" }),
  );
  turn.steps = [
    part("live", { state: "running" }),
    ...completed,
    part("bad", { state: "failed", error: true }),
  ];
  const view = (source = turn) => {
    const tree = child(`turn:${source.renderId}`, () =>
      (
        ChatTurnView as unknown as {
          type(props: ComponentProps<typeof ChatTurnView>): ReactNode;
        }
      ).type({ turn: source }),
    );
    const trace = elements<{ className?: string; onFocusCapture(): void }>(
      tree,
      "div",
    );
    const summary = required(
      trace.find((el) => el.props.className === "trace-summary"),
    );
    const head = elements<ComponentProps<typeof CollapsibleHead>>(
      summary,
      CollapsibleHead,
    )[0].props;
    const rows = trace.filter((el) => el.props.className === "trace-entry");
    // Execute every mounted tool, not just the one that will be opened.
    const tools = rows.flatMap((row) =>
      elements<ComponentProps<typeof ToolStep>>(row, ToolStep).map((el) =>
        child(`${source.renderId}/${row.key}/${el.key}`, () => {
          const card = ToolStep(el.props);
          commit();
          return {
            step: el.props.step,
            index: el.props.index,
            head: elements<ComponentProps<typeof CollapsibleHead>>(
              card,
              CollapsibleHead,
            )[0].props,
          };
        }),
      ),
    );
    return { summary, head, tools, rowKeys: rows.map((r) => r.key) };
  };
  const folded = view();
  expect(folded.rowKeys).toEqual(["block:live", "block:bad"]);
  expect(folded.head.open).toBe(false);
  folded.summary.props.onFocusCapture();
  folded.head.onToggle();
  const unfolded = view();
  expect(unfolded.rowKeys).toEqual(
    turn.steps
      .filter((s) => !(s.role === "thinking" && s.parts === 0))
      .map((s) => s.renderId),
  );
  expect(unfolded.tools.every((tool) => !tool.head.open)).toBe(true);
  expect(detail).not.toHaveBeenCalled();
  const reading = required(
    unfolded.tools.find((tool) => tool.step.id === "tool-3"),
  );
  reading.head.onToggle();
  view();
  expect(detail).toHaveBeenCalledExactlyOnceWith(
    reading.index,
    1,
    expect.any(AbortSignal),
  );
  requests[0].resolve({ text: "visible output", args: "" });
  await settle();
  // New leading record, updated Pi read id, and a formerly running call that
  // now extends the group to its left. Neither the head nor members reparent.
  const updated = {
    ...turn,
    header: { ...turn.header, id: "durable", status: "completed" as const },
    steps: [
      part("new"),
      part("live"),
      ...turn.steps.slice(1).map((s) => ({ ...s, id: `pi-${s.id}` })),
    ],
  };
  const merged = view(updated);
  expect(merged.summary.key).toBe(folded.summary.key);
  expect(merged.head.open).toBe(true);
  expect(merged.rowKeys).toEqual(
    updated.steps
      .filter((s) => !(s.role === "thinking" && s.parts === 0))
      .map((s) => s.renderId),
  );
  expect(
    merged.tools.filter((tool) => tool.head.open).map((tool) => tool.step.id),
  ).toEqual(["pi-tool-3"]);
  expect(detail).toHaveBeenLastCalledWith(
    reading.index + 1,
    1,
    expect.any(AbortSignal),
  );
  expect(detail).toHaveBeenCalledTimes(2);
  expect(
    view({ ...updated, steps: updated.steps.map((s) => ({ ...s })) }).head.open,
  ).toBe(true);
  expect(detail).toHaveBeenCalledTimes(2);
  // A different turn/branch with equal step labels has its own disclosure lifetime.
  expect(view({ ...updated, renderId: "other-user" }).head.open).toBe(false);
  merged.head.onToggle();
  expect(view(updated).rowKeys).toEqual(["block:bad"]);
});

it("useConversation starts the initial head read on the first commit while still fencing pre-commit navigation", async () => {
  vi.useFakeTimers();
  const reads: string[] = [];
  const client: Parameters<typeof useConversation>[0] = {
    workbenchRead: async (request) => {
      reads.push(request.kind);
      return {
        kind: "ok",
        value: {
          kind: "conversation",
          summary: null,
          leaf: null,
          continues: true,
          turns: 0,
          branches: 0,
          runs: [],
          attempt: null,
        },
      };
    },
  };
  const first = render(() => useConversation(client, "fast-chat", true, null));
  first.choose("ignored-before-commit");
  commit();
  expect(reads).toEqual(["conversation"]);
  await vi.advanceTimersByTimeAsync(0);
  const loaded = render(() => useConversation(client, "fast-chat", true, null));
  expect(loaded.summary).toBeNull();
  expect(loaded.pinned).toBe(false);
});

it("a stream drop wakes the sleeping poll but never restarts an in-flight read", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => ({
    kind: "ok" as const,
    value: { kind: "conversations" as const, entries: [] },
  }));
  const client = { workbenchRead: read } as unknown as Parameters<
    typeof useWorkbench
  >[0];
  const poll = (interval: number) => {
    render(() => useWorkbench(client, { kind: "conversations" }, interval));
    commit();
  };
  poll(30000);
  await settle();
  await vi.advanceTimersByTimeAsync(100);
  poll(2000);
  expect(read).toHaveBeenCalledTimes(2);
  poll(1000);
  await settle();
  await vi.advanceTimersByTimeAsync(999);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(3);
});

it("a hidden stream drop cancels the long timer and wakes once on return", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const read = vi.fn(async () => ({
    kind: "error" as const,
    error: publicError("unavailable"),
  }));
  const client = { workbenchRead: read };
  const poll = (interval: number) => {
    render(() => useWorkbench(client, { kind: "conversations" }, interval));
    commit();
  };
  poll(30000);
  await settle();
  doc.hidden = true;
  poll(2000);
  await vi.advanceTimersByTimeAsync(31000);
  expect(read).toHaveBeenCalledTimes(1);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("useWorkbench adjusts a positive poll interval without aborting or restarting the active read", async () => {
  vi.useFakeTimers();
  const requests: {
    signal?: AbortSignal;
    resolve: (reply: Reply<WorkbenchResult>) => void;
  }[] = [];
  const client = {
    workbenchRead: vi.fn(
      (_request: unknown, signal?: AbortSignal) =>
        new Promise((resolve) => {
          requests.push({ signal, resolve });
        }),
    ),
  } as unknown as Parameters<typeof useWorkbench>[0];
  const request = {
    kind: "cadence-conversation" as const,
    id: crypto.randomUUID(),
  };
  render(() => useWorkbench(client, request, 1000));
  commit();
  expect(requests).toHaveLength(1);
  // Switching from 1s to 10s idle backoff keeps the in-flight read alive.
  render(() => useWorkbench(client, request, 10000));
  commit();
  expect(requests).toHaveLength(1);
  expect(requests[0].signal?.aborted).toBe(false);
  requests[0].resolve({
    kind: "ok",
    value: {
      kind: "cadence-conversation",
      state: {
        id: request.id,
        revision: 0,
        enabled: false,
        head: null,
        runs: [],
      },
    },
  });
  await settle();
  await vi.advanceTimersByTimeAsync(9999);
  expect(requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(requests).toHaveLength(2);
});

it("delays passive reading chrome for READING_GRACE_MS and avoids previewModels while a live owner is already ready", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  workspace.modelCatalog.mockClear();
  const pendingReads: {
    kind: string;
    resolve: (reply: Reply<WorkbenchResult>) => void;
  }[] = [];
  const client = new ServiceClient(
    transport({
      workbenchRead: (request) =>
        new Promise((resolve) => {
          pendingReads.push({ kind: request.kind, resolve });
        }),
    }),
  );
  const previewModels = vi.fn();
  const epoch = crypto.randomUUID();
  const draw = (freshNew: boolean) => {
    const tree = render(() =>
      ChatWorkspace({
        client,
        id: "grace-chat",
        workspaceId: "workspace",
        initialCwd: "/fixture",
        freshNew,
        enabled: true,
        actionsReady: true,
        modelAvailability: { status: "ready", epoch, attachmentVersion: 1 },
        previewModels,
        onModelChanged: workspace.no,
        onChanged: workspace.no,
        onReferenceUsed: workspace.no,
      }),
    );
    commit();
    return tree;
  };
  const headerOf = (tree: ReactNode) =>
    elements<ComponentProps<"div">>(tree, "div").find(
      (el) => el.props.className === "conversation-header",
    );
  const messagesWrapOf = (tree: ReactNode) =>
    required(
      elements<ComponentProps<"div">>(tree, "div").find(
        (el) => el.props.className === "chat-messages-wrap",
      ),
    );
  const readingShells = (tree: ReactNode) =>
    elements<ComponentProps<"div">>(tree, "div").filter(
      (el) => el.props.className === "chat-reading-shell",
    );
  const composerOf = (tree: ReactNode) =>
    required(
      elements<ComponentProps<typeof ChatComposer>>(tree, ChatComposer)[0],
    );

  // Existing/URL conversation: before READING_GRACE_MS, no reading bar or status flash,
  // and Cadence button stays visually quiet while disabled until observed.
  const early = draw(false);
  expect(messagesWrapOf(early).props["data-reading" as never]).toBeUndefined();
  expect(readingShells(early)).toHaveLength(0);
  expect(composerOf(early).props.status).toBeUndefined();
  expect(composerOf(early).props.cadence.known).toBe(true);
  expect(composerOf(early).props.cadence.disabled).toBe(true);
  // Live ready owner must not hand previewModels to useModelCatalog during contextRead.
  expect(workspace.modelCatalog.mock.lastCall?.[3]).toBeUndefined();
  // After READING_GRACE_MS while still reading, scanline and reading shell appear.
  await vi.advanceTimersByTimeAsync(READING_GRACE_MS);
  const slow = draw(false);
  expect(messagesWrapOf(slow).props["data-reading" as never]).toBe("");
  expect(readingShells(slow)).toHaveLength(1);
  // On screen the slow read is only its silhouettes: the status word stays
  // hidden for readers of the page.
  const shell = required(readingShells(slow)[0]);
  expect(shell.props.role).toBe("status");
  expect(
    elements<{ className?: string }>(shell, "span").map(
      (span) => span.props.className,
    ),
  ).toEqual([
    "chat-reading-bar user",
    "chat-reading-bar reply long",
    "chat-reading-bar reply short",
    "visually-hidden",
  ]);
  expect(words(shell)).toEqual({
    seen: [],
    hidden: ["Reading this conversation…"],
  });
  expect(composerOf(slow).props.status).toBeUndefined();
  expect(composerOf(slow).props.cadence.known).toBe(false);
  // Resolve all reads: reading chrome clears immediately and the empty welcome drops its header.
  for (const req of pendingReads) {
    if (req.kind === "conversation")
      req.resolve({
        kind: "ok",
        value: {
          kind: "conversation",
          summary: null,
          leaf: null,
          continues: true,
          turns: 0,
          branches: 0,
          runs: [],
          attempt: null,
        },
      });
    else if (req.kind === "conversation-context")
      req.resolve({
        kind: "ok",
        value: {
          kind: "conversation-context",
          context: {
            id: "grace-chat",
            cwd: "/fixture",
            revision: 0,
            model: null,
          },
        },
      });
    else if (req.kind === "cadence-conversation")
      req.resolve({
        kind: "ok",
        value: {
          kind: "cadence-conversation",
          state: {
            id: "grace-chat",
            revision: 0,
            enabled: false,
            head: null,
            runs: [],
          },
        },
      });
  }
  await vi.advanceTimersByTimeAsync(0);
  const settled = draw(false);
  expect(headerOf(settled)).toBeUndefined();
  expect(
    messagesWrapOf(settled).props["data-reading" as never],
  ).toBeUndefined();
  expect(readingShells(settled)).toHaveLength(0);
  expect(composerOf(settled).props.status).toBeUndefined();

  // On a freshNew conversation with a ready owner, models start ready in parallel
  // (refresh key uses revision 0) without waiting on contextRead or calling previewModels.
  // Even past READING_GRACE_MS, a slow initial read never flashes composer-status
  // while keeping Send gated until the conversation is read.
  for (const cell of hooks.cells) cell.cleanup?.();
  hooks.cursor = 0;
  hooks.cells = [];
  hooks.effects.clear();
  workspace.modelCatalog.mockClear();
  const freshEarly = draw(true);
  expect(workspace.modelCatalog.mock.lastCall?.[1]).toEqual({
    status: "ready",
    epoch,
    attachmentVersion: 1,
  });
  expect(workspace.modelCatalog.mock.lastCall?.[2]).toBe("0:0");
  expect(workspace.modelCatalog.mock.lastCall?.[3]).toBeUndefined();
  expect(composerOf(freshEarly).props.status).toBeUndefined();
  expect(composerOf(freshEarly).props.canSend).toBe(false);
  await vi.advanceTimersByTimeAsync(READING_GRACE_MS);
  const freshSlowEmpty = draw(true);
  expect(composerOf(freshSlowEmpty).props.status).toBeUndefined();
  expect(composerOf(freshSlowEmpty).props.canSend).toBe(false);
  composerOf(freshSlowEmpty).props.onDraft("hello");
  const freshSlowDraft = draw(true);
  expect(composerOf(freshSlowDraft).props.status).toBeUndefined();
  expect(composerOf(freshSlowDraft).props.canSend).toBe(false);
});

it("reading an earlier page and a jump to an unread turn show only a ring, keeping their status words for readers of the page", () => {
  const first = loaded("pi-first", undefined, 0);
  const second = loaded("pi-second", undefined, 1);
  first.header.status = second.header.status = "completed";
  const f = workspaceFixture([first, second]);
  type Host = { className?: string; role?: string; children?: ReactNode };
  const find = (tree: ReactNode, type: "div" | "p", className: string) =>
    elements<Host>(tree, type).find((el) => el.props.className === className);
  const earlierRow = (tree: ReactNode) => find(tree, "div", "chat-earlier");
  const jumpStatus = (tree: ReactNode) => find(tree, "p", "chat-jump-status");
  // A read state is a status region holding the ring and its hidden word.
  const ringOnly = (node: ReactElement<Host>, word: string) => {
    expect(node.props.role).toBe("status");
    expect(
      elements<{ className?: string; "aria-hidden"?: string }>(
        node,
        "span",
      ).map((span) => span.props),
    ).toMatchObject([
      { className: "working-spin", "aria-hidden": "true" },
      { className: "visually-hidden" },
    ]);
    expect(words(node)).toEqual({ seen: [], hidden: [word] });
  };

  // No earlier page to read, and no jump in progress: neither is shown.
  let view = f.draw();
  expect(earlierRow(view.tree)).toBeUndefined();
  expect(jumpStatus(view.tree)).toBeUndefined();
  // An earlier page exists but is not being read: the row keeps its place as
  // an empty status region, so the first turn does not jump later.
  f.conversation.earlier = true;
  view = f.draw();
  expect(required(earlierRow(view.tree)).props.role).toBe("status");
  expect(words(earlierRow(view.tree))).toEqual({ seen: [], hidden: [] });
  // While that page is read only the ring shows.
  f.conversation.loadingEarlier = true;
  view = f.draw();
  ringOnly(required(earlierRow(view.tree)), "Reading earlier messages…");
  expect(jumpStatus(view.tree)).toBeUndefined();
  // A jump to a turn not shown yet reads back to it first: the same ring at
  // the top of the transcript, gone once that turn is shown.
  f.conversation.loadingEarlier = false;
  view = f.draw();
  expect(words(earlierRow(view.tree))).toEqual({ seen: [], hidden: [] });
  required(view.rail).onJump("pi-first");
  ringOnly(required(jumpStatus(f.draw().tree)), "Reading earlier messages…");
  expect(jumpStatus(f.draw().tree)).toBeUndefined();
});

it("TaskSidebar collapses Earlier by default, filters running rows and auto-expands Earlier on search, and shows a live pill when collapsed", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  const client = new ServiceClient(transport());
  const runningChat = {
    id: crypto.randomUUID(),
    title: "Refactor optical sidebar",
    leaf: "leaf",
    status: "running" as const,
    updatedAt: new Date(2026, 10, 10, 11, 55).getTime(),
    origin: "webui" as const,
    live: {
      commandId: crypto.randomUUID(),
      epoch: crypto.randomUUID(),
      startedAt: new Date(2026, 10, 10, 11, 55).getTime(),
    },
  };
  const todayChat = {
    id: crypto.randomUUID(),
    title: "Today note",
    leaf: "leaf",
    status: "completed" as const,
    updatedAt: new Date(2026, 10, 10, 9, 5).getTime(),
    origin: "webui" as const,
  };
  const earlierChat = {
    id: crypto.randomUUID(),
    title: "Legacy archive audit",
    leaf: "leaf",
    status: "completed" as const,
    updatedAt: new Date(2026, 10, 1, 9).getTime(),
    origin: "webui" as const,
  };
  const draw = () => {
    const tree = render(() =>
      TaskSidebar({
        client,
        taskId: null,
        scope: null,
        runs: [],
        canCancel: false,
        canceling: new Set(),
        onCancel: workspace.no,
        onTask: workspace.no,
        onScope: workspace.no,
        chats: [runningChat, todayChat, earlierChat],
        activeChats: [runningChat],
        activeRuns: {
          status: "complete",
          runs: [],
          epoch: crypto.randomUUID(),
          workspaceId: crypto.randomUUID(),
          storeId: crypto.randomUUID(),
        },
      }),
    );
    commit();
    return tree;
  };
  const buttons = (tree: ReactNode) =>
    elements<ComponentProps<"button">>(tree, "button");
  const inputs = (tree: ReactNode) =>
    elements<ComponentProps<"input">>(tree, "input");
  const spans = (tree: ReactNode) =>
    elements<ComponentProps<"span">>(tree, "span");
  const rowTitles = (tree: ReactNode) =>
    elements<ComponentProps<"div">>(tree, "div")
      .filter((el) => el.props.className === "history-entry")
      .map((el) => {
        const items = Array.isArray(el.props.children)
          ? el.props.children
          : [el.props.children];
        const row = items[0] as ReactElement<{ chat?: { title?: string } }>;
        return row?.props?.chat?.title ?? "";
      });

  // Initial: running + today shown; Earlier collapsed with toggle count.
  const initial = draw();
  expect(rowTitles(initial)).toEqual([
    "Refactor optical sidebar",
    "Today note",
  ]);
  const earlierToggle = required(
    buttons(initial).find((b) => b.props.className?.includes("lp-time-toggle")),
  );
  expect(earlierToggle.props["aria-expanded"]).toBe(false);
  expect(
    spans(initial).some((s) => s.props.className?.includes("lp-live-pill")),
  ).toBe(false);

  // Expanding Earlier reveals older history rows.
  earlierToggle.props.onClick?.({} as never);
  const expanded = draw();
  expect(
    buttons(expanded).find((b) => b.props.className?.includes("lp-time-toggle"))
      ?.props["aria-expanded"],
  ).toBe(true);
  expect(rowTitles(expanded)).toEqual([
    "Refactor optical sidebar",
    "Today note",
    "Legacy archive audit",
  ]);

  // Collapse Earlier again, then type a filter matching only Earlier:
  // running rows participate in filtering and Earlier auto-expands!
  buttons(expanded)
    .find((b) => b.props.className?.includes("lp-time-toggle"))
    ?.props.onClick?.({} as never);
  const recollapsed = draw();
  expect(rowTitles(recollapsed)).toEqual([
    "Refactor optical sidebar",
    "Today note",
  ]);
  const search = required(
    inputs(recollapsed).find((i) => i.props.type === "search"),
  );
  search.props.onChange?.({ target: { value: "audit" } } as never);
  const filteredEarlier = draw();
  expect(rowTitles(filteredEarlier)).toEqual(["Legacy archive audit"]);
  expect(
    buttons(filteredEarlier).find((b) =>
      b.props.className?.includes("lp-time-toggle"),
    )?.props["aria-expanded"],
  ).toBe(true);

  // Filtering for the running chat matches it cleanly too.
  inputs(filteredEarlier)
    .find((i) => i.props.type === "search")
    ?.props.onChange?.({ target: { value: "optical" } } as never);
  const filteredRunning = draw();
  expect(rowTitles(filteredRunning)).toEqual(["Refactor optical sidebar"]);

  // Collapsing Conversation history shows the compact running pill in the header.
  buttons(filteredRunning)
    .find((b) => b.props.className === "lp-section-heading")
    ?.props.onClick?.({} as never);
  const collapsedSection = draw();
  const pill = spans(collapsedSection).find((s) =>
    s.props.className?.includes("lp-live-pill"),
  );
  expect(pill).toBeDefined();
  expect(pill?.props["aria-label"]).toBe("{count} running");
});

it("reads settled agents from the top without following later layout", async () => {
  const f = workflowAgentFixture();
  f.draw();
  f.pending("workflow").reply(f.run("completed"));
  f.pending("workflow-transcript").reply(
    f.snapshot("completed", "completed", "completed"),
  );
  await vi.advanceTimersByTimeAsync(0);
  f.draw();
  f.resize();
  expect(f.root.scrollTop).toBe(0);
});

it("binds inline model confirmation to the displayed run and role revision", async () => {
  const f = workflowAgentFixture();
  const response = f.run();
  if (response.kind !== "workflow" || response.response.type !== "run")
    throw Error("fixture");
  const run = response.response.run;
  const client = f.props.client;
  const model = {
    provider: "provider",
    model: "old",
    api: "openai-completions",
    thinking: "low",
  } as const;
  const choice = { ...model, model: "new" };
  const version = {
    epoch: run.epoch,
    configRev: 1,
    accessGeneration: 1,
    catalogId: crypto.randomUUID(),
  };
  run.execution = {
    cwd: "/project",
    checkoutRoot: "/project",
    version,
    model: { ...model, sourceSelectionId: crypto.randomUUID() },
  };
  vi.spyOn(client, "models").mockResolvedValue({
    kind: "ok",
    value: {
      version,
      entries: [
        {
          ...choice,
          thinking: [{ level: "low", selectable: true }],
          eligibility: "candidate",
        },
      ],
      status: "complete",
      withheld: 0,
      selected: null,
      remembered: null,
    },
  });
  const command = vi
    .spyOn(client, "workbenchCommand")
    .mockResolvedValue({ kind: "error", error: publicError("stale") });
  const details = () => render(() => RoleEditor({ run, client }));
  workspace.t = (key: string, values?: Record<string, string>) =>
    key.replace(/\{(\w+)\}/g, (token, id) => values?.[id] ?? token);
  const toggle = details().props.onToggle;
  toggle({ currentTarget: { open: true } });
  const form = () => {
    const el = Children.toArray(details().props.children)[1] as ReactElement<
      Record<string, unknown>
    >;
    return child("role", () => {
      const body = (el.type as (props: unknown) => ReactNode)(el.props);
      commit();
      return body;
    });
  };
  form();
  await settle();
  const button = (label: string) =>
    required(
      elements<{ onClick(): void; children: string }>(form(), "button").find(
        (el) => el.props.children === label,
      ),
    ).props;
  elements<{ onChange(e: { target: { value: string } }): void }>(
    form(),
    "select",
  )[1].props.onChange({
    target: { value: `${choice.provider}\0${choice.model}\0${choice.api}` },
  });
  const thinkingSelect = elements<{
    onChange(e: { target: { value: string } }): void;
  }>(form(), "select")[2];
  thinkingSelect?.props.onChange({ target: { value: JSON.stringify(choice) } });
  button("Review change").onClick();
  expect(command).not.toHaveBeenCalled();
  expect(words(form()).seen.join(" ")).toMatch(/provider\/old.*provider\/new/);
  button("Cancel").onClick();
  expect(command).not.toHaveBeenCalled();
  button("Review change").onClick();
  const stale = button("Confirm change");
  run.modelChanges = [
    {
      role: "planning",
      from: model,
      to: choice,
      at: 1,
      inherited: false,
      accessGeneration: 1,
      attachmentId: "a",
      commandId: "c",
    },
  ];
  form();
  stale.onClick();
  expect(command).not.toHaveBeenCalled();
  button("Review change").onClick();
  button("Confirm change").onClick();
  expect(command).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "workflow-role-change",
      role: "implementation",
      revision: 1,
      runId: run.id,
      confirmed: true,
    }),
  );
});

it("RoleEditor localizes thinking options, defaults new model selections to nearestLevel, and offers a filter above 12 models", async () => {
  const client = new ServiceClient(transport());
  const entries = Array.from({ length: 14 }, (_, idx) => ({
    provider: idx < 7 ? "alpha" : "beta",
    model: `model-${idx}`,
    api: "openai-responses" as const,
    eligibility: "candidate" as const,
    thinking: [
      { level: "off" as const, selectable: true },
      { level: "medium" as const, selectable: true },
      { level: "high" as const, selectable: true },
    ],
  }));
  const version = {
    epoch: "ep-filter",
    accessGeneration: 1,
    configRev: 1,
    catalogId: "cat-filter",
  };
  vi.spyOn(client, "models").mockResolvedValue({
    kind: "ok",
    value: {
      version,
      selected: null,
      remembered: null,
      status: "complete",
      withheld: 0,
      entries,
    },
  });
  const run: WorkflowRun = {
    id: "run-filter",
    epoch: "ep-filter",
    goal: "g",
    phase: "implementing",
    status: "running",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [],
    execution: {
      cwd: "/w",
      checkoutRoot: "/w",
      version,
      model: {
        provider: "alpha",
        model: "model-0",
        api: "openai-responses",
        thinking: "high",
        sourceSelectionId: "sel-filter",
      },
    },
  };
  const details = () => render(() => RoleEditor({ run, client }));
  workspace.t = (key: string) =>
    key === "High" ? "高" : key === "Off" ? "关闭" : key;
  details().props.onToggle({ currentTarget: { open: true } });
  const form = () => {
    const el = Children.toArray(details().props.children)[1] as ReactElement<
      Record<string, unknown>
    >;
    return child("role-filter", () => {
      const body = (el.type as (props: unknown) => ReactNode)(el.props);
      commit();
      return body;
    });
  };
  form();
  await settle();
  const filterInputs = elements<{
    type?: string;
    onChange(e: { target: { value: string } }): void;
  }>(form(), "input").filter((el) => el.props.type === "search");
  expect(filterInputs).toHaveLength(1);
  // Picking another model inherits the run's nearest thinking level ("high"), not "off".
  elements<{ onChange(e: { target: { value: string } }): void }>(
    form(),
    "select",
  )[1].props.onChange({
    target: { value: "beta\0model-10\0openai-responses" },
  });
  const thinkingSelect = elements<{ value: string; children: ReactNode }>(
    form(),
    "select",
  )[2];
  expect(JSON.parse(thinkingSelect.props.value).thinking).toBe("high");
  const optionLabels = elements<{ children: string }>(
    thinkingSelect,
    "option",
  ).map((o) => o.props.children);
  expect(optionLabels).toContain("高");
  expect(optionLabels).toContain("关闭");
  // Unmatched model search shows a disabled empty-state option.
  filterInputs[0].props.onChange({ target: { value: "does-not-exist" } });
  const emptyOptions = elements<{ disabled?: boolean; children: string }>(
    elements(form(), "select")[1],
    "option",
  ).filter(
    (o) => o.props.disabled && o.props.children === "No matching models",
  );
  expect(emptyOptions).toHaveLength(1);
});
