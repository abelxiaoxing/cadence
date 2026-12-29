import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { registerSessionAutoTitle } from "../src/session-auto-title.ts";
import {
  cleanTitleText,
  createConversationAutoTitle,
  extractGeneratedTitle,
  formatTitleConversationContext,
  generateSessionTitle,
  isAttachmentOnlyTitleInput,
  isLowSignalTitleInput,
  normalizeGeneratedTitle,
  preprocessTitleInput,
  resolveTitleReasoning,
  truncateTitleInput,
} from "../src/session-title.ts";

function fakeModel(
  overrides: Partial<Model<Api>> & {
    thinkingLevels?: Record<string, string | null>;
  } = {},
): Model<Api> {
  return {
    id: "test-model",
    name: "Test Model",
    api: "openai-completions",
    provider: "test",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    ...overrides,
  } as Model<Api>;
}

function reply(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "test",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

it("filters low-signal greetings in English and Chinese while keeping real tasks", () => {
  for (const filler of [
    "",
    "   ",
    "hi",
    "Hello!",
    "ok thanks",
    "12345",
    "你好",
    "在吗？",
    "好的，谢谢",
    "测试一下",
    "嗯嗯",
  ]) {
    expect(isLowSignalTitleInput(filler), filler).toBe(true);
  }
  for (const task of [
    "Fix retry queue dropping jobs",
    "你好，帮我优化 WebUI 左侧栏多仓库展示",
    "排查 OAuth 刷新超时问题",
    "test why vitest hangs on windows",
  ]) {
    expect(isLowSignalTitleInput(task), task).toBe(false);
  }
});

it("detects attachment-only prompts in English and Chinese", () => {
  expect(isAttachmentOnlyTitleInput("fix [Image #1, 640x480]")).toBe(true);
  expect(isAttachmentOnlyTitleInput("帮我看看这张图", true)).toBe(true);
  expect(isAttachmentOnlyTitleInput("这个报错怎么回事", true)).toBe(true);
  expect(isAttachmentOnlyTitleInput("", true)).toBe(true);
  expect(
    isAttachmentOnlyTitleInput("WebUI 左侧栏太丑了，帮我优化排版", true),
  ).toBe(false);
  expect(isAttachmentOnlyTitleInput("帮我看看这张图", false)).toBe(false);
});

it("strips fenced code blocks, ANSI escapes, XML envelopes, long hashes, and middle-truncates", () => {
  const input = [
    "\u001b[31mFix\u001b[0m regression from 1234567890abcdef1234567890",
    "<tool_output>noisy payload</tool_output>",
    "```ts\nconst giantNoise = 'Welcome to Example App';\n```",
    "in sidebar layout",
  ].join("\n");
  const cleaned = preprocessTitleInput(input);
  expect(cleaned).toContain("Fix regression from 1234567");
  expect(cleaned).toContain("in sidebar layout");
  expect(cleaned).not.toContain("Welcome to Example App");
  expect(cleaned).not.toContain("noisy payload");
  expect(cleaned).not.toContain("\u001b");

  // Pure code fallback keeps the snippet instead of producing empty text.
  const codeOnly = "```ts\nexport function parseAuthHeader() {}\n```";
  expect(preprocessTitleInput(codeOnly)).toContain("parseAuthHeader");

  const huge = `${"A".repeat(1800)} MIDDLE ${"Z".repeat(1800)}`;
  const truncated = preprocessTitleInput(huge);
  expect(truncated.length).toBeLessThanOrEqual(2000);
  expect(truncated.startsWith("AAA")).toBe(true);
  expect(truncated.endsWith("ZZZ")).toBe(true);
  expect(truncated).toContain("chars omitted");
});

it("keeps both title windows on code point boundaries before and after cleanup", () => {
  const wide = "\u{20000}";
  const padding = " ".repeat(262_144 - 5);
  expect(cleanTitleText(`head${padding}${wide}skip${wide}${padding}tail`)).toBe(
    "head \n…\n tail",
  );
  const edge = "x".repeat(16_384 - 1);
  expect(cleanTitleText(`${edge}${wide}skip${wide}${edge}`)).toBe(
    `${edge}\n…\n${edge}`,
  );
});

it("counts the complete omitted pairs and keeps the title within its unit budget", () => {
  const wide = "\u{20000}";
  const marker = "\n[… 104 chars omitted …]\n";
  const input = `head${wide}${"x".repeat(100)}${wide}z`;
  expect(truncateTitleInput(input, marker.length + 7)).toBe(`head${marker}z`);
  expect(truncateTitleInput(`a${wide}b`, 2)).toBe("a");
  expect(truncateTitleInput(`a${wide}b`, 3)).toBe(`a${wide}`);
});

it("prefers thinking disabled on the same model, or the lowest supported thinking level", () => {
  expect(
    resolveTitleReasoning(fakeModel({ reasoning: false })),
  ).toBeUndefined();
  expect(resolveTitleReasoning(fakeModel({ reasoning: true }))).toBeUndefined();
  expect(
    resolveTitleReasoning(
      fakeModel({
        reasoning: true,
        thinkingLevels: { off: "none", minimal: "minimal", low: "low" },
      }),
    ),
  ).toBeUndefined();
  expect(
    resolveTitleReasoning(
      fakeModel({
        reasoning: true,
        thinkingLevels: { off: null, minimal: "minimal", low: "low" },
      }),
    ),
  ).toBe("minimal");
  expect(
    resolveTitleReasoning(
      fakeModel({
        reasoning: true,
        thinkingLevels: { off: null, minimal: null, low: "low", high: "high" },
      }),
    ),
  ).toBe("low");
});

it("extracts marked titles cleanly, rejects leaked thinking, prompt copies, and unmarked prose", () => {
  expect(
    extractGeneratedTitle(
      reply(
        "<think>drafting <title>wrong</title></think>\n<title>优化多仓库侧边栏</title>",
      ).content,
    ),
  ).toBe("优化多仓库侧边栏");
  expect(
    extractGeneratedTitle(reply('{"title": "Fix OAuth refresh"}').content),
  ).toBe("Fix OAuth refresh");
  expect(extractGeneratedTitle(reply("<title/>").content)).toBeNull();
  expect(
    extractGeneratedTitle(reply("<title>none</title>").content),
  ).toBeNull();
  // Unmarked prose (such as a stub server returning "Done") is rejected.
  expect(extractGeneratedTitle(reply("Done").content)).toBeNull();
  expect(
    extractGeneratedTitle(
      reply("<think>still thinking without closing").content,
    ),
  ).toBeNull();

  // Prompt examples are rejected so small models cannot echo examples verbatim.
  expect(
    normalizeGeneratedTitle("Fix retry queue dropping jobs", "some other task"),
  ).toBeNull();
  expect(
    normalizeGeneratedTitle("优化左侧栏多仓库任务排版", "some other task"),
  ).toBeNull();

  // Strips quotes and trailing punctuation.
  expect(
    normalizeGeneratedTitle("“优化左侧栏多仓库展示。”", "优化左侧栏"),
  ).toBe("优化左侧栏多仓库展示");
  // Rejects overlong replies.
  expect(normalizeGeneratedTitle("x".repeat(80), "long")).toBeNull();
});

it("calls the session model with temperature 0 when thinking is off, and omits temperature when thinking is forced", async () => {
  const seen: SimpleStreamOptions[] = [];
  const complete = vi.fn(
    async (_model: Model<Api>, _ctx: unknown, opts?: SimpleStreamOptions) => {
      if (opts) seen.push(opts);
      return reply("<title>优化活动栏布局</title>");
    },
  );
  const title1 = await generateSessionTitle(
    "优化多仓库活动栏布局",
    fakeModel({ reasoning: true }),
    complete,
  );
  expect(title1).toBe("优化活动栏布局");
  expect(seen[0]).toMatchObject({ temperature: 0 });
  expect(seen[0].reasoning).toBeUndefined();

  const title2 = await generateSessionTitle(
    "优化多仓库活动栏布局",
    fakeModel({
      reasoning: true,
      thinkingLevels: { off: null, minimal: null, low: "low" },
    }),
    complete,
  );
  expect(title2).toBe("优化活动栏布局");
  expect(seen[1].reasoning).toBe("low");
  expect(seen[1].temperature).toBeUndefined();
});

it("auto-titles TUI sessions on first meaningful turn, defers attachment-only turns, and never overwrites user names", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let sessionId = "session-1";
  let sessionName: string | undefined;
  let branch: any[] = [];
  const pi = {
    on: (event: string, fn: (...args: any[]) => unknown) => {
      handlers.set(event, fn);
      return () => {};
    },
    setSessionName: vi.fn((name: string) => {
      sessionName = name;
    }),
  } as unknown as ExtensionAPI;

  const titles: [string, string][] = [];
  const complete = vi.fn(async (_m: Model<Api>, ctx: Context) => {
    const content = ctx.messages[0]?.content;
    const prompt = typeof content === "string" ? content : "";
    if (prompt.includes("<chat>"))
      return reply("<title>修复截图中的样式错位</title>");
    return reply("<title>优化多仓库活动栏布局</title>");
  });
  registerSessionAutoTitle(pi, {
    complete,
    onTitle: (id, title) => titles.push([id, title]),
  });

  const makeCtx = () => ({
    mode: "tui" as const,
    hasUI: true,
    model: fakeModel(),
    modelRegistry: {},
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionName: () => sessionName,
      getBranch: () => branch,
    },
  });

  // 1. Greeting is skipped without calling the model.
  handlers.get("input")?.({ text: "你好", images: [] }, makeCtx());
  handlers.get("agent_start")?.({}, makeCtx());
  await Promise.resolve();
  expect(complete).not.toHaveBeenCalled();
  expect(sessionName).toBeUndefined();

  // 2. Meaningful next turn generates and applies the title immediately.
  handlers.get("input")?.(
    { text: "优化多仓库活动栏布局", images: [] },
    makeCtx(),
  );
  handlers.get("agent_start")?.({}, makeCtx());
  await vi.waitFor(() => expect(sessionName).toBe("优化多仓库活动栏布局"));
  expect(titles).toEqual([["session-1", "优化多仓库活动栏布局"]]);

  // 3. Already-named session is never overwritten.
  complete.mockClear();
  handlers.get("input")?.(
    { text: "再改一下另一处样式", images: [] },
    makeCtx(),
  );
  handlers.get("agent_start")?.({}, makeCtx());
  await Promise.resolve();
  expect(complete).not.toHaveBeenCalled();

  // 4. New session with image-only prompt defers until agent_settled.
  sessionId = "session-2";
  sessionName = undefined;
  branch = [
    {
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "帮我看看这张图" },
          { type: "image", data: "x", mimeType: "image/png" },
        ],
      },
    },
  ];
  handlers.get("session_start")?.({ reason: "new" }, makeCtx());
  handlers.get("input")?.(
    { text: "帮我看看这张图", images: [{ type: "image" }] },
    makeCtx(),
  );
  handlers.get("agent_start")?.({}, makeCtx());
  await Promise.resolve();
  expect(complete).not.toHaveBeenCalled();

  branch.push({
    type: "message",
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "截图中显示的是左侧栏多仓库卡片的垂直间距和路径重复导致的样式错位问题，我来帮你整理一下优化方案。",
        },
      ],
    },
  });
  handlers.get("agent_settled")?.({}, makeCtx());
  await vi.waitFor(() => expect(sessionName).toBe("修复截图中的样式错位"));
  expect(titles.at(-1)).toEqual(["session-2", "修复截图中的样式错位"]);
});

it("formats multi-turn conversation context for deferred titling", () => {
  const ctx = formatTitleConversationContext([
    { role: "user", text: "帮我看这张图" },
    { role: "assistant", text: "截图里是 OAuth 回调端口冲突导致的登录失败。" },
  ]);
  expect(ctx).toContain("<chat>");
  expect(ctx).toContain("<user>");
  expect(ctx).toContain("<assistant>");
  expect(ctx).toContain("OAuth 回调端口冲突");
});

it("strips leading /cadence command prefix and supports Pi 1.11 thinkingLevelMap", () => {
  expect(isLowSignalTitleInput("/cadence")).toBe(true);
  expect(isLowSignalTitleInput("  /cadence   ")).toBe(true);
  expect(isLowSignalTitleInput("/cadence 帮我分析 WebUI 设计问题")).toBe(false);
  expect(preprocessTitleInput("/cadence 帮我分析 WebUI 设计问题")).toBe(
    "帮我分析 WebUI 设计问题",
  );
  expect(
    resolveTitleReasoning(
      fakeModel({
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low" },
      } as Partial<Model<Api>>),
    ),
  ).toBe("low");
});

it("WebUI conversation auto-title commits outside message_end, defers attachments/empty replies, protects secrets, and aborts cleanly", async () => {
  const deferredPromise = () => {
    let resolve!: (value: AssistantMessage) => void;
    const promise = new Promise<AssistantMessage>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  // 1. Parallel launch holds commit while inside message_end, then writes on endMessageEnd.
  let sessionName: string | undefined;
  const appended: string[] = [];
  const pending1 = deferredPromise();
  const complete1 = vi.fn(() => pending1.promise);
  const auto1 = createConversationAutoTitle({
    model: fakeModel(),
    complete: complete1,
    session: {
      getSessionName: () => sessionName,
      appendSessionInfo: (name) => {
        sessionName = name;
        appended.push(name);
      },
      getBranch: () => [],
    },
  });
  auto1.beginMessageEnd();
  auto1.markUserPersisted();
  auto1.endMessageEnd();
  auto1.startTurn("帮我分析当前项目 WebUI 的设计问题", false);
  expect(complete1).toHaveBeenCalledTimes(1);

  // Enter another message_end while the title resolves: must not append yet.
  auto1.beginMessageEnd();
  pending1.resolve(reply("<title>分析WebUI设计问题</title>"));
  await Promise.resolve();
  await Promise.resolve();
  expect(appended).toEqual([]);

  // Leaving message_end commits immediately.
  auto1.endMessageEnd();
  expect(appended).toEqual(["分析WebUI设计问题"]);
  await auto1.settle();
  expect(complete1).toHaveBeenCalledTimes(1);

  // Subsequent meaningful turn never overwrites an existing name.
  auto1.startTurn("再帮我看一下登录模块", false);
  expect(complete1).toHaveBeenCalledTimes(1);

  // 2. Low-signal greeting skipped; later meaningful turn titles; secret-bearing candidate rejected.
  sessionName = undefined;
  const appended2: string[] = [];
  const complete2 = vi
    .fn()
    .mockResolvedValueOnce(reply("<title>修复 leaked-secret 报错</title>"));
  const auto2 = createConversationAutoTitle({
    model: fakeModel(),
    complete: complete2,
    session: {
      getSessionName: () => sessionName,
      appendSessionInfo: (name) => {
        sessionName = name;
        appended2.push(name);
      },
      getBranch: () => [],
    },
    sanitize: (title) => (title.includes("leaked-secret") ? null : title),
  });
  auto2.markUserPersisted();
  auto2.startTurn("/cadence", false);
  auto2.startTurn("你好", false);
  expect(complete2).not.toHaveBeenCalled();
  auto2.startTurn("帮我修复登录报错", false);
  await auto2.settle();
  expect(complete2).toHaveBeenCalledTimes(1);
  expect(appended2).toEqual([]);

  // 3. Attachment-only prompt defers until settle() and uses <chat> exchange.
  sessionName = undefined;
  const appended3: string[] = [];
  const complete3 = vi.fn(async (_m: Model<Api>, ctx: Context) => {
    const prompt =
      typeof ctx.messages[0]?.content === "string"
        ? ctx.messages[0].content
        : "";
    expect(prompt).toContain("<chat>");
    expect(prompt).toContain("OAuth 回调端口冲突");
    return reply("<title>排查OAuth回调冲突</title>");
  });
  const auto3 = createConversationAutoTitle({
    model: fakeModel(),
    complete: complete3,
    session: {
      getSessionName: () => sessionName,
      appendSessionInfo: (name) => {
        sessionName = name;
        appended3.push(name);
      },
      getBranch: () => [
        {
          type: "message",
          message: {
            role: "user",
            content: [
              { type: "text", text: "帮我看看这张图" },
              { type: "image", data: "x", mimeType: "image/png" },
            ],
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "这张截图显示服务启动时 OAuth 回调端口冲突导致登录流程失败，我来帮你定位配置并修复。",
              },
            ],
          },
        },
      ],
    },
  });
  auto3.markUserPersisted();
  auto3.startTurn("帮我看看这张图", true);
  expect(complete3).not.toHaveBeenCalled();
  await auto3.settle();
  expect(complete3).toHaveBeenCalledTimes(1);
  expect(appended3).toEqual(["排查OAuth回调冲突"]);

  // 4. Empty immediate response falls back once during settle() using assistant reply.
  sessionName = undefined;
  const appended4: string[] = [];
  const complete4 = vi
    .fn()
    .mockResolvedValueOnce(reply("<title>none</title>"))
    .mockResolvedValueOnce(reply("<title>优化左侧栏多仓库排版</title>"));
  const auto4 = createConversationAutoTitle({
    model: fakeModel(),
    complete: complete4,
    session: {
      getSessionName: () => sessionName,
      appendSessionInfo: (name) => {
        sessionName = name;
        appended4.push(name);
      },
      getBranch: () => [
        {
          type: "message",
          message: { role: "user", content: "看看这个布局怎么调整" },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content:
              "当前左侧栏多仓库列表卡片高度和垂直间距不一致，我会统一行高、收紧分组标题边距并修复窄屏截断问题。",
          },
        },
      ],
    },
  });
  auto4.markUserPersisted();
  auto4.startTurn("看看这个布局怎么调整", false);
  await auto4.settle();
  expect(complete4).toHaveBeenCalledTimes(2);
  expect(appended4).toEqual(["优化左侧栏多仓库排版"]);

  // 5. Abort cancels an in-flight title request immediately and prevents any write.
  sessionName = undefined;
  const appended5: string[] = [];
  let aborted = false;
  const complete5 = vi.fn(
    (_m: Model<Api>, _ctx: Context, opts?: SimpleStreamOptions) =>
      new Promise<AssistantMessage>((resolve) => {
        opts?.signal?.addEventListener("abort", () => {
          aborted = true;
          resolve(reply("<title>已取消不应写入</title>", "aborted"));
        });
      }),
  );
  const auto5 = createConversationAutoTitle({
    model: fakeModel(),
    complete: complete5,
    session: {
      getSessionName: () => sessionName,
      appendSessionInfo: (name) => {
        sessionName = name;
        appended5.push(name);
      },
      getBranch: () => [],
    },
  });
  auto5.markUserPersisted();
  auto5.startTurn("排查生产环境内存泄漏", false);
  await auto5.abort();
  expect(aborted).toBe(true);
  expect(appended5).toEqual([]);
});
