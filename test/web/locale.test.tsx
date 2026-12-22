// Pure locale catalog/selection and SSR. The built-browser switch is in assets-browser.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { newDesign } from "../../src/service/contracts/design.ts";
import { ServiceClient } from "../../src/service-client.ts";
import type { HistoryRecord } from "../../src/service-contract.ts";
import { ReceiptPanel } from "../../web/src/components/actions/ReceiptPanel";
import { Coverage } from "../../web/src/components/history/Coverage";
import { DesignCard } from "../../web/src/components/workspace/DesignCard";
import {
  LOCALE_STORAGE_KEY,
  LocaleProvider,
  preferredLocale,
  translate,
} from "../../web/src/i18n/locale";
import { zh } from "../../web/src/i18n/zh";
import { timelineBridge } from "../../web/src/timeline/timeline-adapter";
import type { TimelineData } from "../../web/src/timeline/timeline-client.ts";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
import { coverage, id, receipt, transport } from "./fixtures";

afterEach(() => vi.unstubAllGlobals());
const marks = (text: string) => [...text.matchAll(/\{\w+\}/g)].sort().join();
it("every Chinese entry keeps exactly its English key's interpolation marks", () => {
  for (const [key, value] of Object.entries(zh)) {
    expect(value.trim(), key).not.toBe("");
    expect(marks(value), key).toBe(marks(key));
  }
});
it("English is the source text; unknown text and codes pass through unchanged", () => {
  expect(translate("en", "Tasks")).toBe("Tasks");
  expect(translate("zh", "Tasks")).toBe("任务");
  expect(translate("zh", "{count} active runs", { count: 2 })).toBe(
    "2 个活动运行",
  );
  expect(translate("en", "{count} active runs", { count: 2 })).toBe(
    "2 active runs",
  );
  expect(translate("zh", "receipt-inconclusive")).toBe("receipt-inconclusive");
  expect(translate("zh", "constructor")).toBe("constructor");
  expect(translate("zh", "{count} active runs", {})).toBe("{count} 个活动运行");
});
it("every Chinese catalog key is referenced by current production sources", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const generated = new Set([
    "src/service-host.mjs",
    "src/service-cli.mjs",
    "src/model-preview.mjs",
    "src/operator-cli.mjs",
    "src/sdk-worker.mjs",
    "src/session-rename.mjs",
  ]);
  const remaining = new Set(Object.keys(zh));
  const files: [string, string][] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "dist" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx|mjs)$/.test(entry.name) || entry.name.endsWith(".d.mts"))
        continue;
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (rel === "web/src/i18n/zh.ts" || generated.has(rel)) continue;
      files.push([rel, full]);
    }
  };
  walk(path.join(root, "web/src"));
  walk(path.join(root, "src"));
  const parse = (rel: string, text: string) => {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false);
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        remaining.delete(node.text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  };
  // Pass 1: parse only files containing a quoted remaining key verbatim.
  // Pass 2: if anything remains (escaped literals or real orphans), parse all
  // skipped files so AST verification semantics stay 100% identical.
  const skipped: [string, string][] = [];
  for (const [rel, full] of files) {
    if (remaining.size === 0) break;
    const text = readFileSync(full, "utf8");
    let hit = false;
    for (const key of remaining) {
      if (
        text.includes(`"${key}"`) ||
        text.includes(`'${key}'`) ||
        text.includes(`\`${key}\``)
      ) {
        hit = true;
        break;
      }
    }
    if (hit) parse(rel, text);
    else skipped.push([rel, text]);
  }
  if (remaining.size > 0) {
    for (const [rel, text] of skipped) {
      if (remaining.size === 0) break;
      parse(rel, text);
    }
  }
  expect([...remaining]).toEqual([]);
});
it.each(["zh", "en"] as const)(
  "a single design choice in %s has a named disclosure, not navigation or implied consent",
  (locale) => {
    const chinese = locale === "zh";
    const question = (
      chinese ? "在哪些位置使用玻璃效果？" : "Where should glass appear? "
    )
      .repeat(15)
      .trim();
    const draft = newDesign(crypto.randomUUID(), {
      questions: [{ ...designQuestionsFixture[0], question }],
    });
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <DesignCard
          draft={draft}
          disabled={false}
          onReview={() => {}}
          onEdit={async () => ({ kind: "saved", draft })}
        />
      </LocaleProvider>,
    );
    expect(html).toContain(
      `aria-label="${chinese ? "收起设计选项" : "Collapse design choices"}"`,
    );
    expect(translate(locale, "Expand design choices")).toBe(
      chinese ? "展开设计选项" : "Expand design choices",
    );
    expect(html).toContain(`>${question}</h3>`);
    expect(html).toContain(chinese ? "推荐" : "Recommended");
    expect(html).toContain(
      chinese
        ? "选完最后一项后将直接开始实施。"
        : "starts implementation directly",
    );
    const discussDraft = newDesign(crypto.randomUUID(), {
      next: "discuss",
      questions: [{ ...designQuestionsFixture[0], question }],
    });
    const discussHtml = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <DesignCard
          draft={discussDraft}
          disabled={false}
          onReview={() => {}}
          onEdit={async () => ({ kind: "saved", draft: discussDraft })}
        />
      </LocaleProvider>,
    );
    expect(discussHtml).toContain(
      chinese ? "不会立即实施" : "continues the discussion",
    );
    expect(html).not.toMatch(
      /<nav|Question 1 of 1|第 1 \/ 1 题|aria-pressed="true"|<input|<dialog/,
    );
  },
);

it("review rejection is distinct from execution failure in both languages", () => {
  expect(translate("en", "rejected")).toBe("rejected");
  expect(translate("zh", "rejected")).toBe("已拒绝");
  expect(translate("en", "failed")).toBe("failed");
  expect(translate("zh", "failed")).toBe("失败");
});
it("a saved explicit choice wins over the browser's first preferred language", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
  });
  vi.stubGlobal("navigator", { languages: ["zh-CN", "en-US"] });
  expect(preferredLocale()).toBe("zh");
  vi.stubGlobal("navigator", { languages: ["en-US", "zh-CN"] });
  expect(preferredLocale()).toBe("en");
  storage.set(LOCALE_STORAGE_KEY, "zh");
  expect(preferredLocale()).toBe("zh");
  storage.set(LOCALE_STORAGE_KEY, "fr");
  expect(preferredLocale()).toBe("en");
  vi.stubGlobal("localStorage", {
    getItem() {
      throw new Error("blocked");
    },
  });
  vi.stubGlobal("navigator", { language: "zh-TW" });
  expect(preferredLocale()).toBe("zh");
});
it("components default to English and render Chinese only under a Chinese provider", () => {
  const client = new ServiceClient(transport());
  const panel = (
    <>
      <ReceiptPanel
        client={client}
        value={{ commandId: id(), receipt: receipt() }}
        onChange={() => {}}
      />
      <Coverage value={{ ...coverage, source: "limited" }} />
    </>
  );
  const english = renderToStaticMarkup(panel);
  expect(english).toContain("Command receipt");
  expect(english).toContain("not settled");
  expect(english).toContain("source: limited");
  const chinese = renderToStaticMarkup(
    <LocaleProvider initial="zh">{panel}</LocaleProvider>,
  );
  expect(chinese).toContain("命令回执");
  expect(chinese).toContain("未结束");
  expect(chinese).toContain("已接受");
  expect(chinese).toContain("来源：受限");
  expect(chinese).not.toContain("Command receipt");
});
it("the timeline bridge carries the chosen language and its own labels", () => {
  const scope = id();
  const records: HistoryRecord[] = [
    {
      kind: "capture-fact",
      recordId: id(),
      committedSeq: "1",
      link: { epoch: id(), taskId: scope, runId: id(), childRunId: id() },
      capture: {
        source: { first: 1, last: 1, firstObservedMs: 9, lastObservedMs: 9 },
        event: { kind: "ready", requestProtocol: 2 },
      },
    },
  ];
  const bridge = timelineBridge(
    scope,
    records,
    () => {},
    () => {},
    "zh",
  );
  expect(bridge.lang).toBe("zh");
  const received: TimelineData[] = [];
  bridge.onData((value) => received.push(value));
  bridge.readSegments(scope);
  const value = received.find((data) => data.kind === "segs");
  if (value?.kind !== "segs") throw new Error("missing-segments");
  expect(value.segs[0].status).toBe("已记录事实");
  expect(value.segs[0].clock).toContain("9–9 毫秒");
  expect(value.segs[0].title).toBe("#1 ready");
  expect(
    timelineBridge(
      scope,
      records,
      () => {},
      () => {},
    ).lang,
  ).toBe("en");
});

it("pre-dispatch, unknown preparation, confirmed preparation and unknown Send have distinct localized guidance", async () => {
  const { unsentMessage, sendFailureMessage } = await import(
    "../../web/src/client/conversation-send"
  );
  const before = translate("zh", unsentMessage("not-dispatched"), {
    code: "unsupported-context",
  });
  expect(before).toContain("草稿已保留");
  expect(before).not.toContain("可能已启动");
  const unknown = translate("zh", unsentMessage("dispatched"), {
    code: "unavailable",
  });
  expect(unknown).toContain("准备结果未知");
  expect(unknown).toContain("消息尚未发送");
  expect(
    translate("zh", unsentMessage("confirmed"), { code: "TimeoutError" }),
  ).toContain("准备已确认");
  expect(
    translate("zh", sendFailureMessage(), { code: "unavailable" }),
  ).toContain("原命令");
  expect(
    translate("zh", sendFailureMessage("none"), { code: "stale" }),
  ).toContain("消息未被接受");
  expect(translate("zh", "Connection")).toBe("连接");
  expect(translate("en", "Connection")).toBe("Connection");
  expect(translate("zh", "Ready to prepare execution")).toBe(
    "可按需准备执行服务",
  );
  expect(translate("zh", "Preparing execution for this Send…")).toBe(
    "正在为本次发送准备执行服务…",
  );
  expect(
    translate(
      "zh",
      "Conversation state is not current. Previously read content may be shown; this does not mean work has stopped.",
    ),
  ).toContain("不表示工作已停止");
});
it("the connection item names a stopped or not-started service truthfully in both languages", () => {
  // The quiet stopped item composes its accessible name from these keys; no
  // visible text states the phase any more.
  for (const [state, en, cn] of [
    [
      "Execution stopped",
      "Connection status: Execution stopped",
      "连接状态：执行服务已停止",
    ],
    [
      "Execution not started",
      "Connection status: Execution not started",
      "连接状态：执行服务尚未启动",
    ],
  ] as const) {
    expect(translate("en", "Connection status: {state}", { state })).toBe(en);
    expect(
      translate("zh", "Connection status: {state}", {
        state: translate("zh", state),
      }),
    ).toBe(cn);
  }
});
