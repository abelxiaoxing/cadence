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
  expect(render("en")).toContain("Upstream interrupted; retry 2/6 in 10s");
  expect(render("zh")).toContain("10 秒后进行第 2/6 次重试");
  expect(render("en")).toContain('role="status"');
  expect(render("en")).not.toContain("<button");
  expect(render("en")).not.toContain("The provider said");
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
  expect(said("en")).toContain("The provider said: 429 Too Many Requests");
  expect(said("zh")).toContain("供应商返回：429 Too Many Requests");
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
  expect(render()).toContain("Retrying the model request (2/6)");
  for (const status of [
    "failed",
    "canceled",
    "unknown",
    "completed",
  ] as const) {
    turn.status = status;
    expect(render()).not.toContain("Retrying the model request");
    expect(render()).not.toContain('role="status"');
  }
});
