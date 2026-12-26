// Zern WebUI upgrade: ExecutionDeck, read-only agent composer, transcript enhancements.
import { randomUUID } from "node:crypto";
import { act, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatStep,
  WorkbenchRead,
  WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import type {
  WorkflowRun,
  WorkflowStep,
} from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import type { TurnSource } from "../../web/src/client/conversation-reader";
import { ThinkingStep } from "../../web/src/components/workspace/ChatSteps";
import { ChatTurnView } from "../../web/src/components/workspace/ChatTurnView";
import {
  ExecutionDeck,
  ReadOnlyAgentComposer,
} from "../../web/src/components/workspace/ExecutionDeck";
import { registerFilePreviewLink } from "../../web/src/components/workspace/file-preview-context";
import { WorkflowLine } from "../../web/src/components/workspace/workflow/WorkflowLine";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { transport } from "./fixtures";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeStep(id: string, over: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id,
    childRunId: randomUUID(),
    kind: "implementation",
    status: "running",
    text: "",
    exitCode: null,
    truncated: false,
    timing: {
      createdAt: 1000,
      preparedAt: 1000,
      startedAt: 1000,
      stopRequestedAt: null,
      closedAt: null,
      settledAt: null,
      stopReason: null,
    },
    model: {
      provider: "anthropic",
      model: "claude-sonnet-4",
      api: "anthropic-messages",
      thinking: "high",
    },
    live: {
      toolCount: 7,
      currentTool: "read",
      currentTarget: "src/index.ts",
      contextTokens: 110_000,
      contextWindow: 1_000_000,
      costUsd: 0.14,
    },
    ...over,
  };
}

function makeRun(over: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Upgrade UI to Zern",
    status: "running",
    phase: "implementing",
    steps: [
      makeStep("worker-a"),
      makeStep("worker-b", {
        live: {
          toolCount: 3,
          currentTarget: "web/src/App.tsx",
          contextTokens: 240_000,
          contextWindow: 1_000_000,
        },
      }),
    ],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    diagnostics: {
      acceptedAt: 1000,
      acquiredAt: null,
      settledAt: null,
      owner: {
        version: "0",
        build: "fixture",
        entry: "service-host.mjs",
        pid: 1,
        node: "v22",
        platform: "linux",
        startedAt: 0,
      },
    },
    ...over,
  };
}

const dummyClient = {
  workbenchRead: vi.fn(async (_request: WorkbenchRead) => ({
    kind: "ok" as const,
    value: {
      kind: "workflow-transcript" as const,
      runId: "r",
      stepId: "s",
      turn: null,
    } satisfies WorkbenchResult,
  })),
};

function chatStep(id: string, over: Partial<ChatStep> = {}): ChatStep {
  return {
    id,
    name: "read",
    role: "tool",
    state: "completed",
    target: id,
    text: "",
    error: false,
    clipped: false,
    parts: 1,
    ...over,
  };
}

function turnSource(
  steps: ChatStep[],
  headerOver: Partial<TurnSource["header"]> = {},
  detail: TurnSource["detail"] = async () => ({
    kind: "conversation-step",
    args: "",
    text: "",
    error: false,
  }),
): TurnSource {
  return {
    header: {
      id: "turn-1",
      status: "completed",
      at: 0,
      entry: null,
      steps: steps.length,
      stable: steps.length,
      omitted: { other: false, media: false, thinking: false },
      notice: "",
      ...headerOver,
    },
    steps,
    detail,
  };
}

describe("ExecutionDeck", () => {
  it("keeps context percentages visible without opening workflow details", () => {
    const idle = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ExecutionDeck client={dummyClient} runs={[]} />
      </LocaleProvider>,
    );
    expect(idle).toBe("");

    const run = makeRun({
      steps: [
        makeStep("worker-1"),
        makeStep("worker-2"),
        makeStep("worker-3"),
        makeStep("worker-4"),
      ],
    });
    const active = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ExecutionDeck
          client={dummyClient}
          runs={[run]}
          context={{
            tokens: 30_000,
            window: 1_000_000,
            provider: "fixture",
            model: "main",
          }}
        />
      </LocaleProvider>,
    );
    expect(active).toContain('class="execution-deck"');
    expect(active).toContain(run.goal);
    expect(active).toContain('aria-expanded="false"');
    expect(active.match(/class="deck-shortcut running"/g)).toHaveLength(4);
    expect(active).toMatch(
      /title="worker-1 · src\/index.ts · claude-sonnet-4 · high · [^"]*11% · 工具 7"/,
    );
    const visible = active.replace(/<[^>]*>/g, "");
    expect(visible).not.toMatch(/claude-sonnet|src\/index.ts|时间线/);
    expect(visible.match(/11%/g)).toHaveLength(4);
    expect(visible).toContain("实施中");
    expect(active).toContain("cadence-pulse working");
    expect(visible).toContain("3%");
    expect(active).toMatch(/<meter [^>]*max="1000000"[^>]*value="30000"/);
    expect(active).not.toContain("deck-details");
  });

  it("distinguishes unknown, zero and over-window context without fabricating percentages", () => {
    const run = makeRun({
      steps: [
        makeStep("none", { live: { toolCount: 2, contextTokens: 80 } }),
        makeStep("empty", {
          live: { toolCount: 1, contextTokens: 0, contextWindow: 100 },
        }),
        makeStep("over", {
          live: { toolCount: 1, contextTokens: 120, contextWindow: 100 },
        }),
      ],
    });
    const render = (tokens: number | null) =>
      renderToStaticMarkup(
        <ExecutionDeck
          client={dummyClient}
          runs={[run]}
          context={{ tokens, window: 100, provider: "fixture", model: "main" }}
        />,
      );
    const unknown = render(null);
    expect(unknown).not.toContain("<meter");
    expect(unknown.match(/--deck-fill:\d+%/g)).toEqual([
      "--deck-fill:0%",
      "--deck-fill:100%",
    ]);
    expect(unknown.match(/class="deck-percent">[^<]+/g)).toEqual([
      'class="deck-percent">0%',
      'class="deck-percent">120%',
    ]);
    expect(render(0)).toContain("<span>0%</span><meter");
    expect(render(120)).toMatch(/<span>120%<\/span><meter [^>]*value="100"/);
  });

  it("marks a re-asked question without changing the original failure or unrelated research", () => {
    const run = makeRun({
      steps: [
        makeStep(`research-1-${randomUUID()}`, {
          kind: "research",
          status: "failed",
        }),
        makeStep(`research-1-${randomUUID()}`, { kind: "research" }),
        makeStep(`research-2-${randomUUID()}`, { kind: "research" }),
      ],
    });
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ExecutionDeck client={dummyClient} runs={[run]} />
      </LocaleProvider>,
    );
    expect(html.match(/data-tone="\w+"/g)).toEqual([
      'data-tone="error"',
      'data-tone="warning"',
      'data-tone="active"',
    ]);
    expect(html).toContain("重试中");
  });

  it("shows the selected agent's own context strip and read-only composer", () => {
    const run = makeRun();
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ExecutionDeck
          client={dummyClient}
          runs={[run]}
          viewingAgent={{ runId: run.id, stepId: "worker-b" }}
          onBackToMain={() => {}}
          onOpenAgent={() => {}}
        />
        <ReadOnlyAgentComposer
          label="worker-b"
          model="claude-sonnet-4 · high"
          folderName="cadence"
          folderTitle="/work/cadence"
          git={{
            client: dummyClient,
            location: { id: randomUUID(), cwd: "/work/cadence" },
            status: {
              kind: "workspace-git",
              upstream: "origin/main",
              available: true,
              branch: "main",
              detached: false,
              dirty: 4,
              untracked: 2,
              ahead: 1,
              behind: 3,
            },
          }}
          costUsd={0.14}
          stop={
            <button type="button" className="danger readonly-composer-stop">
              Stop
            </button>
          }
        />
      </LocaleProvider>,
    );
    expect(html).toContain('class="deck-main-tab"');
    expect(html).toContain("主会话");
    expect(html).toMatch(
      /<button[^>]*title="worker-b · web\/src\/App.tsx · [^"]*24%[^>]*aria-current="true"/,
    );
    expect(html).toMatch(/<span>24%<\/span><meter [^>]*value="240000"/);
    expect(html).toContain("正在查看 worker-b（只读）");
    expect(html).toContain("cadence");
    expect(html).toContain("●4");
    expect(html).toContain("?2");
    expect(html).toContain("↑1");
    expect(html).toContain("↓3");
    expect(html).toContain("已变更 4");
    expect(html).toContain("未跟踪 2");
    expect(html).toContain("领先上游 1");
    expect(html).toContain("落后上游 3");
    expect(html).toContain("origin/main");
    expect(html).toContain("$0.14");
    expect(html).toContain("readonly-composer-stop");
  });

  it("renders read-only composer without cost badge when costUsd is absent or zero", () => {
    const html = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <ReadOnlyAgentComposer label="worker-a" costUsd={0} />
      </LocaleProvider>,
    );
    expect(html).toContain("Viewing worker-a (read-only)");
    expect(html).not.toContain("composer-cost");
  });

  it("uses settled duration rather than wall clock when viewing a historical run", () => {
    const startedAt = Date.now() - 3_600_000;
    const settledAt = startedAt + 12_000;
    const historical = makeRun({
      status: "completed",
      phase: "finished",
      steps: [
        makeStep("worker-a", {
          status: "completed",
          timing: {
            createdAt: startedAt,
            preparedAt: startedAt,
            startedAt,
            stopRequestedAt: null,
            closedAt: settledAt,
            settledAt,
            stopReason: null,
          },
        }),
      ],
      diagnostics: {
        acceptedAt: startedAt,
        acquiredAt: startedAt,
        settledAt,
        owner: {
          version: "0",
          build: "fixture",
          entry: "service-host.mjs",
          pid: 1,
          node: "v22",
          platform: "linux",
          startedAt: 0,
        },
      },
    });
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ExecutionDeck
          client={dummyClient}
          runs={[historical]}
          viewingAgent={{ runId: historical.id, stepId: "worker-a" }}
        />
      </LocaleProvider>,
    );
    expect(html).toContain(">0:12</span>");
    expect(html).not.toContain("60m");
  });

  it("ignores outside pointer/focus and Escape events while a modal dialog (such as ReadingButton) is open", async () => {
    const run = makeRun();
    let openDialog: { closest: (sel: string) => unknown } | null = null;
    const doc = Object.assign(new EventTarget(), {
      documentElement: {},
      title: "",
      querySelector: (selector: string) =>
        selector === "dialog[open]" ? openDialog : null,
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", {
      location: new URL("http://localhost/app"),
      HTMLIFrameElement: class {},
    });
    vi.stubGlobal("document", doc);
    class FakeElement {
      constructor(private readonly inDialog: boolean) {}
      closest(selector: string) {
        return selector === "dialog[open]" && this.inDialog ? this : null;
      }
    }
    vi.stubGlobal("Element", FakeElement);

    const container = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: doc,
    });
    const root = createRoot(container as unknown as HTMLElement);
    let tree!: ReactElement;
    function Probe() {
      const deck = ExecutionDeck({ client: dummyClient, runs: [run] });
      if (!deck) return null;
      const Bar = deck.type as (props: unknown) => ReactElement;
      tree = Bar(deck.props);
      return null;
    }
    const findAll = (
      node: ReactNode,
      pred: (el: ReactElement<Record<string, unknown>>) => boolean,
    ): ReactElement<Record<string, unknown>>[] => {
      if (Array.isArray(node)) return node.flatMap((c) => findAll(c, pred));
      if (!isValidElement<Record<string, unknown>>(node)) return [];
      return [
        ...(pred(node) ? [node] : []),
        ...findAll(node.props.children as ReactNode, pred),
      ];
    };

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe />
          </LocaleProvider>,
        );
      });
      const [shellEl] = findAll(
        tree,
        (el) => el.type === "div" && el.props.className === "deck-shell",
      );
      const insideNode = new FakeElement(false);
      const outsideNode = new FakeElement(false);
      const dialogChild = new FakeElement(true);
      (
        shellEl.props.ref as {
          current: { contains: (node: unknown) => boolean } | null;
        }
      ).current = { contains: (node) => node === insideNode };

      const [toggleBtn] = findAll(
        tree,
        (el) =>
          el.type === "button" && el.props.className === "ghost deck-toggle",
      );
      const triggerFocus = vi.fn();
      await act(async () => {
        (
          toggleBtn.props.onClick as (event: {
            currentTarget: { focus: () => void };
          }) => void
        )({ currentTarget: { focus: triggerFocus } });
      });
      expect(
        findAll(
          tree,
          (el) =>
            el.type === "button" && el.props.className === "ghost deck-toggle",
        )[0].props["aria-expanded"],
      ).toBe(true);

      // Portaled ActionDialog opens: focusin/pointerdown outside shell and Escape must not collapse the deck.
      openDialog = dialogChild;
      const fireOutside = (type: string, target: unknown) => {
        const ev = new Event(type, { cancelable: true });
        Object.defineProperty(ev, "target", { value: target });
        return doc.dispatchEvent(ev);
      };
      await act(async () => {
        fireOutside("focusin", dialogChild);
        fireOutside("pointerdown", dialogChild);
      });
      const escWithDialog = Object.assign(
        new Event("keydown", { cancelable: true }),
        { key: "Escape", isComposing: false },
      );
      Object.defineProperty(escWithDialog, "target", { value: dialogChild });
      let escAllowed = true;
      await act(async () => {
        escAllowed = doc.dispatchEvent(escWithDialog);
      });
      expect(escAllowed).toBe(true);
      expect(
        findAll(
          tree,
          (el) =>
            el.type === "button" && el.props.className === "ghost deck-toggle",
        )[0].props["aria-expanded"],
      ).toBe(true);

      // Even when querySelector returns null, a target inside dialog[open] is still ignored.
      openDialog = null;
      await act(async () => {
        fireOutside("focusin", dialogChild);
      });
      expect(
        findAll(
          tree,
          (el) =>
            el.type === "button" && el.props.className === "ghost deck-toggle",
        )[0].props["aria-expanded"],
      ).toBe(true);

      // Once no dialog is open, Escape collapses the deck and returns focus to the trigger.
      const escNoDialog = Object.assign(
        new Event("keydown", { cancelable: true }),
        { key: "Escape", isComposing: false },
      );
      Object.defineProperty(escNoDialog, "target", { value: outsideNode });
      await act(async () => {
        escAllowed = doc.dispatchEvent(escNoDialog);
      });
      expect(escAllowed).toBe(false);
      expect(triggerFocus).toHaveBeenCalledWith({ preventScroll: true });
      expect(
        findAll(
          tree,
          (el) =>
            el.type === "button" && el.props.className === "ghost deck-toggle",
        )[0].props["aria-expanded"],
      ).toBe(false);

      // Re-open and verify outside pointerdown collapses once no dialog is open.
      await act(async () => {
        (
          toggleBtn.props.onClick as (event: {
            currentTarget: { focus: () => void };
          }) => void
        )({ currentTarget: { focus: triggerFocus } });
      });
      await act(async () => {
        fireOutside("pointerdown", outsideNode);
      });
      expect(
        findAll(
          tree,
          (el) =>
            el.type === "button" && el.props.className === "ghost deck-toggle",
        )[0].props["aria-expanded"],
      ).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("Zern transcript presentation", () => {
  it("renders trace icon clusters, duration, first-token warning, and batched Read pills", () => {
    const readSteps = [
      chatStep("r1", {
        name: "read",
        target: "src/index.ts",
        durationMs: 12,
      }),
      chatStep("r2", {
        name: "read",
        target: "web/src/styles.css",
        durationMs: 18,
      }),
    ];
    const unregister = registerFilePreviewLink({
      baseCwd: "/work",
      open: () => {},
    });
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ChatTurnView
          expandedSteps={new Set(["legacy:r1"])}
          turn={turnSource(
            [
              chatStep("u1", { role: "user", text: "Check files" }),
              ...readSteps,
              chatStep("b1", {
                name: "bash",
                target: "bun test",
                durationMs: 1400,
                exitCode: 0,
              }),
              chatStep("a1", { role: "assistant", text: "Done." }),
            ],
            { firstTokenMs: 72_000 },
          )}
        />
      </LocaleProvider>,
    );
    unregister();
    expect(html).toContain("首字耗时 1m12s");
    expect(html).toContain('class="read-batch"');
    expect(html).toContain("index.ts");
    expect(html).toContain('class="read-pill-name">styles.css</span>');
    expect(html).toContain('title="web/src/styles.css"');
    expect(html).not.toMatch(/>(?:TS|CSS)<\/span>/);
    expect(html).toContain("12ms");
    expect(html).toContain("1.4s");

    // Below 15s threshold: no first-token latency hint.
    const fastHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <ChatTurnView
          turn={turnSource(
            [chatStep("a1", { role: "assistant", text: "Fast." })],
            { firstTokenMs: 15_000 },
          )}
        />
      </LocaleProvider>,
    );
    expect(fastHtml).not.toContain("msg-first-token");
  });

  it("renders trace icon cluster while preserving exact step summary copy", () => {
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ChatTurnView
          turn={turnSource([
            chatStep("th1", { role: "thinking", name: "", target: "" }),
            chatStep("r1", { name: "read", target: "a.ts" }),
            chatStep("g1", { name: "grep", target: "foo" }),
            chatStep("b1", { name: "bash", target: "ls" }),
            chatStep("a1", { role: "assistant", text: "Result." }),
          ])}
        />
      </LocaleProvider>,
    );
    expect(html).toContain('class="trace-icon-cluster"');
    expect(html).toContain("+4");
    expect(html).toContain("已完成 4 步 · 展开过程");
  });

  it("renders inline parallel subagent matrix inside WorkflowLine", () => {
    const client = new ServiceClient(transport());
    const run = makeRun();
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <WorkflowLine
          client={client}
          run={run}
          defaultExpanded
          onOpenStep={() => {}}
        />
      </LocaleProvider>,
    );
    expect(html).toContain('class="workflow-parallel-matrix"');
    expect(html).not.toContain("等待并行子代理完成");
    expect(html).toContain("worker-a");
    expect(html).toContain("worker-b");
    expect(html).toContain("工具 7");
    expect(html).toContain("src/index.ts");
    expect(html).toContain("web/src/App.tsx");
    expect(html).toContain("执行时间线");
  });

  it("loads live thinking preview asynchronously via useStepDetail without exposing it in SSR", async () => {
    const detail = vi.fn(async () => ({
      kind: "conversation-step" as const,
      args: "",
      text: "Inspecting `src/index.ts` next",
      error: false,
    }));
    const liveTurn = turnSource(
      [
        chatStep("t1", {
          role: "thinking",
          name: "",
          target: "",
          state: "streaming",
          parts: 1,
        }),
      ],
      { status: "running", stable: 0 },
      detail,
    );
    // SSR never renders thinking text or thinking-body.
    const ssr = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <ChatTurnView turn={liveTurn} />
      </LocaleProvider>,
    );
    expect(ssr).not.toContain("Inspecting");
    expect(ssr).not.toContain("thinking-body");

    // Client mount loads on-demand via useStepDetail and renders frameless inline preview.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", {
      location: new URL("http://localhost/app"),
      HTMLIFrameElement: class {},
    });
    vi.stubGlobal("document", { documentElement: {}, title: "" });
    const container = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    });
    const root = createRoot(container as unknown as HTMLElement);
    let tree!: ReactNode;
    function Probe() {
      tree = ThinkingStep({
        turn: liveTurn,
        index: 0,
        step: liveTurn.steps[0],
        inlinePreview: true,
      });
      return null;
    }
    try {
      await act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(detail).toHaveBeenCalledTimes(1);
      const rendered = renderToStaticMarkup(
        <LocaleProvider initial="en">{tree}</LocaleProvider>,
      );
      expect(rendered).toContain('class="thinking-inline"');
      expect(rendered).toContain("<code>src/index.ts</code>");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
