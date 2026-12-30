import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ChatTurn } from "../../src/service/contracts/workbench.ts";
import { recordedTurn } from "../../web/src/client/turn-source";
import { turnParts } from "../../web/src/components/workspace/ChatSteps";
import { ChatTurnView } from "../../web/src/components/workspace/ChatTurnView";
import { LocaleProvider } from "../../web/src/i18n/locale";

function fixture(): ChatTurn {
  return {
    id: "fixture",
    epoch: "fixture",
    status: "running",
    items: [],
    notice: "",
    omitted: { thinking: false, media: false, other: false },
    retry: { phase: "waiting", attempt: 2, maxAttempts: 6, delayMs: 10000 },
  };
}
it("restored owner progress is visible in both locales without a client retry action", () => {
  const turn = recordedTurn(fixture());
  const render = (locale: "en" | "zh") =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <ChatTurnView turn={turn} />
      </LocaleProvider>,
    );
  expect(render("en")).toContain(
    "Connection interrupted; retrying in 10s (2/6)",
  );
  expect(render("zh")).toContain("连接中断，10 秒后重试（2/6）");
  expect(render("en")).toContain('role="status"');
  expect(render("en")).not.toContain("<button");
  expect(render("en")).not.toContain("429 Too Many Requests");
  // The provider's own words, as the worker kept them, explain the wait.
  const explained = recordedTurn({
    ...fixture(),
    retry: {
      phase: "waiting",
      attempt: 2,
      maxAttempts: 12,
      delayMs: 4000,
      reason: "429 Too Many Requests",
    },
  });
  const said = (locale: "en" | "zh") =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <ChatTurnView turn={explained} />
      </LocaleProvider>,
    );
  expect(said("en")).toContain("· 429 Too Many Requests");
  expect(said("zh")).toContain("· 429 Too Many Requests");
});
it("shows observed generation, not a failure or retry, only while running", () => {
  const value = fixture();
  delete value.retry;
  value.request = {
    sequence: 3,
    phase: "tool-input",
    startedAt: 10,
    lastEventAt: 20,
    lastDeltaAt: 20,
    providerEvents: 4,
    textBytes: 0,
    toolInputBytes: 12,
    repetition: null,
  };
  const render = (locale: "en" | "zh") =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <ChatTurnView turn={recordedTurn(value)} />
      </LocaleProvider>,
    );
  expect(render("en")).toContain("Generating tool arguments");
  expect(render("zh")).toContain("正在生成工具参数");
  // Normal generation phases keep the visual transcript quiet (ring + sr-only text),
  // never rendering visible phase boilerplate under the reply.
  expect(render("zh")).toContain(
    '<span class="visually-hidden">正在生成工具参数</span>',
  );
  expect(render("zh")).not.toContain("chat-turn-retry");
  value.request.repetition = {
    block: "tool-input",
    periodBytes: 5,
    spanBytes: 5120,
  };
  // A saved hit from before continuation tracking is not current activity.
  expect(render("en")).not.toContain("Repeating output");
  Object.assign(value.request.repetition, { detectedAt: 18, continuing: true });
  expect(render("en")).toContain("Repeating output");
  expect(render("en")).toContain("Generating tool arguments");
  expect(render("zh")).toContain("重复输出");
  expect(render("zh")).toContain("chat-turn-retry");
  value.request.repetition.continuing = false;
  value.request.phase = "thinking";
  expect(render("zh")).toContain("模型正在思考");
  expect(render("zh")).not.toContain("重复输出");
  expect(render("zh")).not.toContain("chat-turn-retry");
  value.status = "completed";
  expect(render("en")).not.toContain("Repeating output");
});

function diagnosticsFixture() {
  const value = fixture();
  delete value.retry;
  value.request = {
    sequence: 7,
    phase: "waiting",
    startedAt: 100,
    lastEventAt: null,
    lastDeltaAt: null,
    providerEvents: 0,
    textBytes: 0,
    toolInputBytes: 0,
    repetition: null,
  };
  const render = (locale: "en" | "zh") =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <ChatTurnView turn={recordedTurn(value)} />
      </LocaleProvider>,
    );
  return { value, request: value.request, render };
}

it("keeps per-request diagnostics folded, distinct from session totals and absent for old snapshots", () => {
  const { value, request, render } = diagnosticsFixture();
  expect(render("en")).not.toContain("Request diagnostics");
  request.metrics = {
    messages: 12,
    contextWindow: 2000,
    estimatedTokens: 1100,
    toolCalls: 2,
    toolTextBytes: 512,
    toolImages: 1,
    imageLimit: 2,
    imageBytes: 9400,
    historyImages: 42,
    omittedImages: 3,
    contextMs: 20,
    imageMs: 12,
    firstEventMs: 100,
    retry: 1,
    compactions: 1,
    beforeTokens: 1800,
    afterTokens: 800,
  };
  const waiting = render("en");
  expect(waiting).toContain(
    '<details class="request-diagnostics msg-context"><summary>Request diagnostics · #7</summary>',
  );
  expect(waiting).toContain("Estimated input / window");
  expect(waiting).toContain("1100 / 2000 · 55%");
  expect(waiting).toContain("first provider event 100ms · first text —");
  expect(waiting).toContain("1 / 2 · 42 historical, 3 current omitted");
  expect(waiting).not.toContain("Provider bill");
  expect(waiting).not.toContain("Cache hit");
  expect(waiting).not.toContain("Input budget");
  expect(waiting).not.toContain("Context changes");
  expect(waiting).not.toContain("Retry-After");
  expect(render("zh")).toContain("最近一次：1800 → 800");
  request.phase = "ended";
  value.status = "completed";
  Object.assign(request.metrics, {
    httpStatus: 200,
    firstTextMs: 280,
    responseMs: 1500,
    input: 200,
    cacheRead: 700,
    cacheWrite: 100,
    output: 100,
    billedUsd: 0.0012,
  });
  const completed = render("en");
  expect(completed).toContain("1000 / 2000 · 50% · Pi estimate: 1100");
  expect(completed).toContain("Cache hit 70.0%");
  expect(completed).toContain("USD 0.0012");
  expect(completed).toContain("1.5s · HTTP 200 · Retries: 1");
  expect(render("zh")).toContain("首段文字 280ms");
});

it("distinguishes network and quota failures from a scheduled retry in both locales", () => {
  const { value, request, render } = diagnosticsFixture();
  request.phase = "ended";
  value.status = "failed";
  request.metrics = { failure: "network" };
  expect(render("en")).toContain("Network error");
  expect(render("zh")).toContain("网络错误");
  request.metrics = { failure: "quota", httpStatus: 429, retryAfterMs: 4125 };
  const en = render("en");
  expect(en).toContain("Quota exhausted");
  expect(en).toContain("HTTP 429 · Retry-After: at least 4.125s");
  expect(en).not.toContain("Retrying");
  const zh = render("zh");
  expect(zh).toContain("配额已耗尽");
  expect(zh).toContain("Retry-After：至少 4.125 秒");
  request.metrics.retryAfterMs = 0;
  expect(render("en")).toContain("Retry-After: at least 0s");
});

it("uses the pre-deduplication estimate and usable input budget for pressure, not reported usage", () => {
  const { request, render } = diagnosticsFixture();
  request.metrics = {
    contextWindow: 2000,
    inputBudget: 1000,
    beforeProjectionTokens: 850,
    estimatedTokens: 400,
    input: 100,
    cacheRead: 200,
    cacheWrite: 0,
    foldedResults: 2,
    restoredEntries: 3,
  };
  const en = render("en");
  expect(en).toContain("300 / 2000 · 15% · Pi estimate: 400");
  expect(en).toContain(
    "Before deduplication: 850 / 1000 estimated tokens · 85% · Critical pressure",
  );
  expect(en).toContain(
    "Duplicate tool results folded: 2 · Estimated savings: 450 tokens · Facts restored after compaction: 3",
  );
  const zh = render("zh");
  expect(zh).toContain("去重前：850 / 1000（估算 token） · 85% · 压力临界");
  expect(zh).toContain(
    "折叠重复工具结果 2 条 · 预计节省 450 个 token · 压缩后恢复事实 3 条",
  );
  request.metrics.beforeProjectionTokens = 849;
  expect(render("en")).toContain("84% · Elevated pressure");
  request.metrics.beforeProjectionTokens = 500;
  expect(render("zh")).toContain("50% · 压力较高");
  request.metrics.beforeProjectionTokens = 499;
  expect(render("en")).toContain("49% · Normal pressure");
});

it("distinguishes missing observations from zero budget and zero results", () => {
  const { request, render } = diagnosticsFixture();
  request.metrics = { inputBudget: 1000, estimatedTokens: 900 };
  expect(render("en")).toContain(
    "— / 1000 estimated tokens · Pressure unknown",
  );
  request.metrics = { beforeProjectionTokens: 800, restoredEntries: 1 };
  const partial = render("zh");
  expect(partial).toContain("800 / —（估算 token） · 压力未知");
  expect(partial).toContain("压缩后恢复事实 1 条");
  expect(partial).not.toContain("预计节省");
  request.metrics = {
    inputBudget: 0,
    beforeProjectionTokens: 0,
    foldedResults: 0,
  };
  const empty = render("en");
  expect(empty).toContain("0 / 0 estimated tokens · Critical pressure");
  expect(empty).toContain("Duplicate tool results folded: 0");
  expect(empty).not.toContain("Estimated savings");
});

it("partial failed replies are labeled as their own message, never concatenated into the final answer", () => {
  const value = fixture();
  value.status = "completed";
  delete value.retry;
  value.items = [
    {
      id: "failed",
      role: "assistant",
      text: "Partial",
      error: true,
      name: "",
      args: "",
    },
    {
      id: "final",
      role: "assistant",
      text: "Complete",
      error: false,
      name: "",
      args: "",
    },
  ];
  const source = recordedTurn(value);
  const parts = turnParts(source.steps);
  expect(parts.replies.map((i) => [i.step.text, i.step.error])).toEqual([
    ["Partial", true],
    ["Complete", false],
  ]);
  const html = renderToStaticMarkup(<ChatTurnView turn={source} />);
  // The label heads the failed attempt's own block; the answer has none.
  expect(html.match(/Incomplete model response/g)).toHaveLength(1);
  expect(html).toMatch(
    /<div class="msg-part"><span class="ep-state failed">Incomplete model response<\/span>.*?Partial.*?<div class="msg-part"><div class="msg-text single">.*?Complete/,
  );
});

it("requesting progress is not a countdown and stale settled progress is never shown", () => {
  const turn = fixture();
  turn.retry = { phase: "requesting", attempt: 2, maxAttempts: 6, delayMs: 0 };
  const render = () =>
    renderToStaticMarkup(<ChatTurnView turn={recordedTurn(turn)} />);
  expect(render()).toContain("Retrying (2/6)…");
  for (const status of [
    "failed",
    "canceled",
    "unknown",
    "completed",
  ] as const) {
    turn.status = status;
    expect(render()).not.toContain("Retrying");
    expect(render()).not.toContain('role="status"');
  }
});
