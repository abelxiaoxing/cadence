// Zern WebUI upgrade: ExecutionDeck, read-only agent composer, transcript enhancements.
import { randomUUID } from "node:crypto";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatStep } from "../../src/service/contracts/workbench.ts";
import type {
  WorkflowRun,
  WorkflowStep,
} from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import type { TurnSource } from "../../web/src/client/conversation-reader";
import { ThinkingStep } from "../../web/src/components/workspace/ChatSteps";
import { ChatTurnView } from "../../web/src/components/workspace/ChatTurnView";
import { registerFilePreviewLink } from "../../web/src/components/workspace/file-preview-context";
import { ReadOnlyAgentComposer } from "../../web/src/components/workspace/ReadOnlyAgentComposer";
import { WorkflowLine } from "../../web/src/components/workspace/workflow/WorkflowLine";
import { workflowProgress } from "../../web/src/components/workspace/workflow/workflow-telemetry";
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

const dummyClient = new ServiceClient(transport());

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

describe("Inline workflow telemetry", () => {
  it("keeps context percentages visible on WorkflowLine header shortcuts without opening details", () => {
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
        <WorkflowLine client={dummyClient} run={run} onOpenStep={() => {}} />
      </LocaleProvider>,
    );
    expect(active).toContain('class="workflow-line running"');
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
    expect(active).toContain("workflow-progress-bar");
    expect(active).not.toContain("workflow-line-body");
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
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <WorkflowLine client={dummyClient} run={run} onOpenStep={() => {}} />
      </LocaleProvider>,
    );
    expect(html.match(/--deck-fill:\d+%/g)).toEqual([
      "--deck-fill:0%",
      "--deck-fill:100%",
    ]);
    expect(html.match(/class="deck-percent">[^<]+/g)).toEqual([
      'class="deck-percent">0%',
      'class="deck-percent">120%',
    ]);
    expect(html).toContain('data-high-usage="true"');

    const renderMeter = (tokens: number | null) =>
      renderToStaticMarkup(
        <LocaleProvider initial="zh">
          <ReadOnlyAgentComposer
            label="worker-a"
            context={{ tokens, window: 100 }}
          />
        </LocaleProvider>,
      );
    expect(renderMeter(null)).not.toContain("<meter");
    expect(renderMeter(0)).toContain("<span>0%</span><meter");
    expect(renderMeter(120)).toMatch(
      /<span>120%<\/span><meter [^>]*value="100"/,
    );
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
    const collapsed = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <WorkflowLine client={dummyClient} run={run} onOpenStep={() => {}} />
      </LocaleProvider>,
    );
    const shortcutTones = [
      ...collapsed.matchAll(
        /class="deck-shortcut [^"]*"[^>]*data-tone="(\w+)"/g,
      ),
    ].map((m) => m[1]);
    expect(shortcutTones).toEqual(["error", "warning", "active"]);

    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <WorkflowLine
          client={dummyClient}
          run={run}
          defaultExpanded
          onOpenStep={() => {}}
        />
      </LocaleProvider>,
    );
    const rowTones = [
      ...html.matchAll(/class="deck-row"[^>]*data-tone="(\w+)"/g),
    ].map((m) => m[1]);
    expect(rowTones).toEqual(["error", "warning", "active"]);
    expect(html).toContain("重试中");
  });

  it("shows the selected agent's own context strip inside read-only composer", () => {
    const html = renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <ReadOnlyAgentComposer
          label="worker-b"
          model="claude-sonnet-4 · high"
          folderName="cadence"
          folderTitle="/work/cadence"
          context={{ tokens: 240_000, window: 1_000_000 }}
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
    expect(html).not.toContain("execution-deck");
    expect(html).toContain('class="readonly-composer"');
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

  it("uses settled duration rather than wall clock on historical workflow cards", () => {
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
        <WorkflowLine client={dummyClient} run={historical} defaultExpanded />
      </LocaleProvider>,
    );
    expect(html).toContain("12 秒");
    expect(html).not.toContain("60 分");
  });

  it("derives hairline workflow progress truthfully from stages, DAG tasks and steps", () => {
    const prepare = workflowProgress(
      makeRun({
        stage: "Prepare",
        execution: {
          cwd: "/work",
          checkoutRoot: "/work",
          model: null,
          version: {
            epoch: "e",
            accessGeneration: 0,
            configRev: 0,
            catalogId: "c",
          },
        },
      }),
    );
    expect(prepare).toEqual({
      percent: 14,
      tone: "active",
      completed: 0,
      total: 4,
    });
    const completed = workflowProgress(
      makeRun({
        status: "completed",
        phase: "finished",
        stage: "Deliver",
        execution: {
          cwd: "/work",
          checkoutRoot: "/work",
          model: null,
          version: {
            epoch: "e",
            accessGeneration: 0,
            configRev: 0,
            catalogId: "c",
          },
        },
      }),
    );
    expect(completed).toEqual({
      percent: 100,
      tone: "success",
      completed: 4,
      total: 4,
    });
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

  it("renders context-filled subagent rows directly inside the unified WorkflowLine timeline", () => {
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
    expect(html).not.toContain('class="workflow-parallel-matrix"');
    expect(html).not.toContain("当前进行");
    expect(html).not.toContain("等待并行子代理完成");
    expect(html).toContain('class="deck-row"');
    expect(html).toContain("--deck-fill:11%");
    expect(html).toContain("--deck-fill:24%");
    expect(html).toContain("worker-a");
    expect(html).toContain("worker-b");
    expect(html).toContain("工具 7");
    expect(html).toContain("src/index.ts");
    expect(html).toContain("web/src/App.tsx");
    expect(html).toContain("执行时间线");
    expect(html).toContain("预览子代理动态");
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
