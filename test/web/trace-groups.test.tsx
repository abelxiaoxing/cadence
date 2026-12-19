import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ChatStep } from "../../src/service/contracts/workbench";
import type { TurnSource } from "../../web/src/client/conversation-reader";
import { ChatTurnView } from "../../web/src/components/workspace/ChatTurnView";
import { LocaleProvider } from "../../web/src/i18n/locale";

function step(id: string, fields: Partial<ChatStep> = {}): ChatStep {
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
    ...fields,
  };
}
function source(
  steps: ChatStep[],
  status: TurnSource["header"]["status"] = "completed",
  id = "turn",
): TurnSource {
  return {
    header: {
      id,
      status,
      at: 0,
      entry: null,
      steps: steps.length,
      stable: steps.length,
      omitted: { other: false, media: false, thinking: false },
      notice: "",
    },
    steps,
    detail: async () => {
      throw new Error("not requested");
    },
  };
}
const tools = (n: number, prefix = "path") =>
  Array.from({ length: n }, (_, i) => step(`${prefix}-${i}`));
const prose = (text: string) => step(text, { role: "assistant", text });
const render = (steps: ChatStep[], status?: TurnSource["header"]["status"]) =>
  renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <ChatTurnView turn={source(steps, status)} />
    </LocaleProvider>,
  );

it.each([1, 2, 3, 15])(
  "before prose: %i recorded results, no extra layer for a short run",
  (n) => {
    const html = render(tools(n), "running");
    expect(html.match(/class="trace-summary"/g) ?? []).toHaveLength(
      n >= 3 ? 1 : 0,
    );
    expect(html.match(/class="toolcall ok"/g) ?? []).toHaveLength(
      n < 3 ? n : 0,
    );
    if (n >= 3)
      expect(html).toMatch(
        new RegExp(
          `<button type="button"[^>]*aria-expanded="false"[^>]*>.*已完成 ${n} 步 · 展开过程`,
        ),
      );
  },
);

it("restores only the group containing a chosen render identity, not an old read id or ordinal", () => {
  const steps = [
    ...tools(3, "unselected"),
    prose("Separate the groups"),
    ...tools(3, "new-read-id").map((s, i) => ({
      ...s,
      renderId: `capture:${i}`,
    })),
  ];
  const html = renderToStaticMarkup(
    <ChatTurnView
      turn={source(steps)}
      expandedSteps={new Set(["capture:1"])}
    />,
  );
  expect(html.match(/class="trace-summary"/g)).toHaveLength(2);
  expect(html).not.toContain('title="unselected-');
  for (const i of [0, 1, 2]) expect(html).toContain(`title="new-read-id-${i}"`);
  expect(html).not.toContain('class="toolcall-body"');
});

it("prose starts the two-step threshold but always breaks the run; a new turn starts fresh", () => {
  const html = render([
    ...tools(2),
    prose("First paragraph"),
    ...tools(1, "single"),
    prose("Second paragraph"),
    ...tools(2, "pair"),
    prose("Third paragraph"),
    ...tools(3, "trio"),
  ]);
  const positions = [
    'title="path-0"',
    'title="path-1"',
    "First paragraph",
    'title="single-0"',
    "Second paragraph",
    "已完成 2 步 · 展开过程",
    "Third paragraph",
    "已完成 3 步 · 展开过程",
  ].map((text) => html.indexOf(text));
  expect(positions.every((p) => p >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(html).not.toMatch(/title="(?:pair|trio)-/);
  const separate = renderToStaticMarkup(
    <>
      <ChatTurnView turn={source([prose("answer"), ...tools(1)])} />
      <ChatTurnView turn={source(tools(2), "completed", "another")} />
    </>,
  );
  expect(separate).not.toContain("trace-summary");
  expect(
    render([
      prose("Answer"),
      step("first"),
      step("user", { role: "user", text: "Another question" }),
      ...tools(2),
    ]),
  ).not.toContain("trace-summary");
});

it.each(["running", "completed", "failed", "unknown"] as const)(
  "%s turn: later text, stability and parent settlement do not prove tool results",
  (status) => {
    const exceptions = [
      step("unfinished", { state: "running" }),
      step("queued", { state: "pending" }),
      step("failed", { state: "failed" }),
      step("legacy", { state: undefined }),
      step("canceled", { state: "canceled" }),
      step("unknown", { state: "unavailable" }),
      step("error", { state: "completed", error: true }),
    ];
    const html = render(
      [
        ...tools(3),
        ...exceptions.flatMap((exception, i) => [
          exception,
          step(`isolated-${i}`),
        ]),
        prose("Final text"),
      ],
      status,
    );
    expect(html.match(/class="trace-summary"/g)).toHaveLength(1);
    expect(html).toContain("已完成 3 步");
    for (const [i, exception] of exceptions.entries()) {
      expect(html).toContain(`title="${exception.id}"`);
      expect(html).toContain(`title="isolated-${i}"`);
    }
  },
);

const bash = (id: string, failed = false) =>
  step(id, {
    name: "bash",
    state: failed ? "failed" : "completed",
    error: failed,
  });

it("folds intermediate Bash errors with their process without calling the steps successful", () => {
  const steps = [
    prose("Starting work"),
    ...tools(2),
    bash("red-test", true),
    step("edit"),
    bash("first-verify", true),
    bash("final-verify"),
    prose("Final answer"),
  ];
  const folded = render(steps);
  expect(folded.match(/class="trace-summary"/g)).toHaveLength(1);
  expect(folded).toContain("过程记录：6 步 · 展开过程");
  expect(folded).toContain("已记录工具错误: 2");
  expect(folded).not.toMatch(
    /class="toolcall err"|已完成 6 步|red-test|first-verify/,
  );
  expect(folded).toContain("Final answer");

  const expanded = renderToStaticMarkup(
    <ChatTurnView
      turn={source(steps)}
      expandedSteps={new Set(["legacy:red-test"])}
    />,
  );
  expect(expanded).toContain("Process steps: 6 · Hide steps");
  expect(expanded.match(/class="toolcall err"/g)).toHaveLength(2);
  const positions = ["red-test", "edit", "first-verify", "final-verify"].map(
    (id) => expanded.indexOf(`title="${id}"`),
  );
  expect(positions.every((p) => p >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(expanded).not.toContain('class="toolcall-body"');
});

it("keeps the last Bash error visible even when an earlier one can fold", () => {
  const html = render([
    bash("first", true),
    bash("next"),
    bash("blocked", true),
    prose("Cannot finish"),
  ]);
  expect(html).toContain("过程记录：2 步");
  expect(html).not.toContain('title="first"');
  expect(html).toContain('title="blocked"');
  expect(html).toContain("Cannot finish");
});

it("does not fold Bash errors on live, failed, canceled or unconfirmed replies", () => {
  for (const status of ["running", "failed", "canceled", "unknown"] as const) {
    const html = render(
      [bash("error", true), bash("later"), prose("Some text")],
      status,
    );
    expect(html, status).toContain('class="toolcall err"');
    expect(html, status).not.toContain("过程记录");
  }
});

it("requires a later normal Bash result and final readable answer to the same user message", () => {
  for (const tail of [
    [bash("later")],
    [step("read-success"), prose("An answer")],
    [
      step("no-result", { name: "bash", state: "unavailable" }),
      prose("An answer"),
    ],
    [
      bash("later"),
      step("broken-answer", {
        role: "assistant",
        state: "failed",
        error: true,
        text: "Partial",
      }),
    ],
    [bash("later"), prose("   ")],
    [prose("Intermediate text"), bash("later")],
    [
      step("another-user", { role: "user", text: "New request" }),
      bash("later"),
      prose("Another answer"),
    ],
  ]) {
    expect(render([bash("error", true), ...tail])).toContain('title="error"');
  }
  expect(
    render([
      step("edit-error", { name: "edit", state: "failed", error: true }),
      bash("later"),
      prose("Final answer"),
    ]),
  ).toContain('title="edit-error"');
  for (const state of ["canceled", "unavailable", undefined] as const) {
    expect(
      render([
        step("uncertain", { name: "bash", state, error: true }),
        bash("later"),
        prose("Final answer"),
      ]),
    ).toContain('title="uncertain"');
  }
});

it("only readable completed thinking counts; an inactive body-free observation travels with its neighbours without becoming a result", () => {
  const empty = step("body-free", {
    role: "thinking",
    parts: 0,
    state: "unavailable",
  });
  const readable = step("readable", { role: "thinking" });
  const qualified = render([step("one"), empty, step("two"), readable]);
  expect(qualified).toContain("已完成 3 步");
  expect(qualified).not.toContain('class="thinking"');
  const short = render([step("one"), empty, step("two")]);
  expect(short).not.toContain("trace-summary");
  expect(short).toContain("思考内容不可用");
  expect(render([empty])).not.toMatch(/aria-expanded|<button/);
  const live = render(
    [step("one"), { ...empty, state: "streaming" }, step("two"), readable],
    "running",
  );
  expect(live).toContain("思考进行中");
  expect(live).not.toContain("trace-summary");
  const unknown = render([
    step("one"),
    { ...readable, state: undefined },
    step("two"),
  ]);
  expect(unknown).not.toContain("trace-summary");
});

it("counts actual read, search and command calls, and labels coordinator tools without changing raw identity", () => {
  const html = render([
    step("a"),
    step("b"),
    step("c", { name: "grep" }),
    step("d", { name: "bash" }),
    step("e", { name: "reader" }),
  ]);
  for (const label of ["读取 2", "搜索 1", "命令 1"])
    expect(html).toContain(label);
  for (const [name, label] of Object.entries({
    cadence_knowledge: "查阅项目资料",
    cadence_research: "调研",
    cadence_design: "确认选择",
    cadence_plan: "整理方案",
  })) {
    const card = render([step("call", { name })]);
    expect(card).toContain(label);
    expect(card).toContain(name);
    expect(card).not.toContain("toolcall-body");
  }
});

it("offers Expand/Collapse all steps only when a turn has multiple collapsible trace groups", () => {
  const singleGroup = render([prose("Intro"), ...tools(3, "a"), prose("Done")]);
  expect(singleGroup).not.toContain("展开全部步骤");

  const multiGroup = render([
    prose("Step 1"),
    ...tools(3, "a"),
    prose("Step 2"),
    ...tools(3, "b"),
    prose("Done"),
  ]);
  expect(multiGroup).toContain("展开全部步骤");
  expect(multiGroup).not.toContain("toolcall-body");

  const allOpen = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ChatTurnView
        turn={source([
          prose("Step 1"),
          ...tools(3, "a"),
          prose("Step 2"),
          ...tools(3, "b"),
          prose("Done"),
        ])}
        expandedSteps={new Set(["legacy:a-0", "legacy:b-0"])}
      />
    </LocaleProvider>,
  );
  expect(allOpen).toContain("Collapse all steps");
  expect(allOpen).not.toContain("toolcall-body");
});
