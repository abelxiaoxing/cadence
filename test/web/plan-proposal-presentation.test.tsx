import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  Children,
  type ComponentProps,
  isValidElement,
  type ReactNode,
  useState,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  readableDelivery,
  readableWorkflowPlan,
  type WorkflowProposal,
} from "../../src/service/contracts/workflow.ts";
import { PlanCard } from "../../web/src/components/workspace/WorkflowPanel";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { plan } from "../helpers/workflow-plan.ts";

function fixture(): WorkflowProposal {
  const epoch = randomUUID();
  return {
    id: randomUUID(),
    epoch,
    digest: "a".repeat(64),
    observation: "b".repeat(64),
    cwd: "/fixture/subfolder",
    checkoutRoot: "/fixture",
    model: {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
    delivery: {
      target: {
        checkoutRoot: "/fixture",
        repository: "/git/common",
        repositoryIdentity: "c".repeat(64),
        branch: "refs/heads/release/reader",
      },
    },
    display: {
      model: "fixture/model · high",
      branch: "release/reader",
      runtime: "Fixture runtime with a different retry policy",
    },
    plan: {
      ...plan(),
      goal: "Deliver a readable export",
      design: "Add a **plain-text** export.",
      decisions: "Keep the existing JSON export.",
      assumptions: "A local viewer is already installed.",
    },
  };
}
const unexpected = () => {
  throw Error("Reading a plan must not dispatch a command");
};
function card(
  proposal: WorkflowProposal,
  props: Partial<Omit<ComponentProps<typeof PlanCard>, "proposal">> = {},
  locale: "en" | "zh" = "en",
) {
  function openDetails(tree: ReactNode): boolean {
    for (const el of Children.toArray(tree)) {
      if (
        !isValidElement<{
          children?: ReactNode;
          className?: string;
          onClick?(): void;
        }>(el)
      )
        continue;
      if (el.props.className === "plan-technical") {
        el.props.onClick?.();
        return true;
      }
      if (openDetails(el.props.children)) return true;
    }
    return false;
  }
  function Probe({ open }: { open: boolean }) {
    const [opened, setOpened] = useState(false);
    const tree = PlanCard({
      proposal,
      canApprove: true,
      onApprove: unexpected,
      ...props,
    });
    if (open && !opened) {
      expect(openDetails(tree)).toBe(true);
      setOpened(true);
    }
    return tree;
  }
  const draw = (open: boolean) =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <Probe open={open} />
      </LocaleProvider>,
    );
  const closed = draw(false);
  expect(closed).not.toContain(proposal.digest);
  expect(closed).not.toContain(readableWorkflowPlan(proposal.plan));
  expect(closed).not.toMatch(/<details\b[^>]*\bopen\b/);
  const html = draw(true);
  const start = html.indexOf("<details"),
    end = html.lastIndexOf("</details>") + "</details>".length;
  expect(start).toBeGreaterThan(0);
  return {
    summary: html.slice(0, start),
    details: html.slice(start, end),
    actions: html.slice(end),
    html,
  };
}

it("shows binding assumptions alongside decisions and keeps technical details in the disclosure", () => {
  const proposal = fixture();
  const { summary, details, actions, html } = card(proposal);
  expect(summary).toMatch(
    /Plan to confirm.*Deliver a readable export.*Keep the existing JSON export.*What approval allows/s,
  );
  expect(summary).not.toContain("plain-text");
  expect(details).toContain("<strong>plain-text</strong>");
  expect(summary).toContain("/fixture/subfolder");
  expect(summary).toContain("/fixture</code> · <code>release/reader");
  expect(summary).toContain("not in a sandbox");
  expect(summary).toContain(
    "Verify and land the candidate on the local target branch.",
  );
  expect(summary).toContain("cannot relax acceptance");
  expect(summary).not.toContain("dependency copying");
  expect(summary).toContain("may edit repository files for this agreement");
  expect(summary).toContain("No dependency installation.");
  expect(summary).toContain(proposal.plan.assumptions);
  expect(details).toContain(proposal.plan.assumptions);
  for (const term of [
    proposal.digest,
    "Fixture runtime",

    "/git/common",
    "Work in the isolated candidate",
  ]) {
    expect(summary).not.toContain(term);
    expect(details).toContain(term);
  }
  // Commands, refs and angle-bracket placeholders are literal text, not Markdown tags.
  for (const text of [
    readableWorkflowPlan(proposal.plan),
    readableDelivery(proposal.delivery),
  ]) {
    const exact = renderToStaticMarkup(<pre>{text}</pre>);
    expect(details).toContain(exact);
    expect(html.split(exact)).toHaveLength(2);
  }
  expect(summary).toContain("refs/heads/release/reader");
  expect(actions).toContain("Start implementation");
});

it.each([
  ["删除审计日志，每天两次", "运维主管", "删除审计日志，每月一次", "审计主管"],
  [
    "Delete weekly on Monday",
    "Monday operator",
    "Delete weekly on Friday",
    "Friday operator",
  ],
  [
    "Daily at noon Europe/Paris",
    "Paris operator",
    "Daily at noon Europe/London",
    "London operator",
  ],
  ["Daily at noon UTC", "Operator", "Monthly at midnight UTC", "Supervisor"],
  [
    "Delete audit logs from archive.db",
    "DBA",
    "Delete audit logs from live.db",
    "Operator",
  ],
  ["Delete Notes from Paris.md", "Editor", "Delete Notes", "DirectoryOwner"],
])(
  "shows only the binding outcome and conditions, independent of agreement layout: %s",
  (a, aLimit, b, bLimit) => {
    const p = fixture();
    for (const [result, limit, other] of [
      [a, aLimit, bLimit],
      [b, bLimit, aLimit],
    ]) {
      p.plan.outcomes = [{ result, conditions: [limit] }];
      for (const prose of [
        `| Operation | Approver |\n|---|---|\n| ${a} | ${aLimit} |\n| ${b} | ${bLimit} |`,
        `1. ${b}: ${bLimit}\n2. ${a}: ${aLimit}`,
      ]) {
        p.plan.design = `Implementation notes:\n${prose}`;
        p.plan.acceptance = `Internal verification:\n${prose}`;
        const { summary, details, actions } = card(
          p,
          { designResult: true, onValidate: unexpected },
          "zh",
        );
        for (const term of [
          result,
          limit,
          p.plan.decisions,
          p.plan.assumptions!,
          "fixture/model · high",
          "release/reader",
        ])
          expect(summary).toContain(term);
        for (const term of [
          other,
          "Implementation notes:",
          "Internal verification:",
          p.plan.checks[0].command,
        ])
          expect(summary).not.toContain(term);
        expect(details).toContain(
          renderToStaticMarkup(<pre>{readableWorkflowPlan(p.plan)}</pre>),
        );
        expect(actions.match(/<button/g)).toHaveLength(1);
        expect(actions).toContain("开始实施");
      }
    }
  },
);

it("keeps each limit with its own selected result and never enables a missing result", () => {
  const p = fixture();
  const render = () => card(p, { designResult: true });
  expect(render().actions).not.toContain("<button");
  p.plan.outcomes = [
    { result: "Write <HTML>", conditions: ["Staff only"] },
    { result: "Send a copy", conditions: ["Audit team only"] },
  ];
  const { summary } = render();
  expect(summary).toMatch(
    /O1 · New behavior · <\/strong>Write &lt;HTML&gt;<ul><li>Staff only<\/li><\/ul><\/li><li><strong>O2 · New behavior · <\/strong>Send a copy<ul><li>Audit team only/,
  );
  expect(render().actions).toContain("Start implementation");
  p.plan.outcomes = [
    {
      result: "Delete Notes  from Paris.md",
      choices: ["File — Notes  from Paris.md"],
      conditions: ["DBA  North"],
    },
  ];
  const spaced = render().summary;
  expect(spaced).toContain('class="plan-outcomes"');
  expect(spaced).toContain("File — Notes  from Paris.md");
  expect(spaced).toContain("DBA  North");
  const style = (path: string) =>
    readFileSync(new URL(path, import.meta.url), "utf8");
  expect(style("../../web/src/styles/workflow.css")).toMatch(
    /\.plan-outcomes\s*\{[^}]*white-space: pre-wrap/,
  );
  expect(style("../../web/src/components/workspace/design.css")).toMatch(
    /\.design-card button\s*\{[^}]*white-space: pre-wrap/,
  );
});

it("shows repository write scope independently of strict acceptance on the design card", () => {
  const p = fixture();
  p.plan.outcomes = [{ result: "Add plain-text export", conditions: [] }];
  p.plan.areas = ["exporter.ts"];
  for (const installs of [false, true]) {
    p.plan.policy = { installs };
    const { summary, details, actions } = card(p, { designResult: true }, "zh");
    expect(summary).toContain("在协议范围内修改仓库文件");
    expect(summary.includes("不能放宽验收条件或豁免任何已声明的检查")).toBe(
      true,
    );
    expect(summary.includes("协议偏差须经审阅并记录")).toBe(false);
    expect(details).toContain(
      renderToStaticMarkup(<pre>{readableWorkflowPlan(p.plan)}</pre>),
    );
    expect(actions.match(/<button/g)).toHaveLength(1);
    expect(actions).toContain("开始实施");
  }
});

it("names where each setup runs on the closed design card, not on ordinary plan summaries", () => {
  const p = fixture();
  p.plan.outcomes = [{ result: "Prepare export", conditions: [] }];
  const summary = () => card(p, { designResult: true }, "zh").summary;
  const command = {
    name: "Prepare fixture",
    command: "install-approved-fixture",
  };
  const locations = {
    candidate: "仅在隔离的候选工作树中运行一次准备命令",
    worktree: "在隔离的候选工作树和每个子工作树中运行准备命令",
  };
  for (const placement of ["candidate", "worktree"] as const) {
    p.plan.setup = [{ ...command, placement }];
    expect(summary()).toContain(`${locations[placement]}：Prepare fixture`);
    for (const [key, value] of Object.entries(locations))
      if (key !== placement) expect(summary()).not.toContain(value);
    expect(summary()).toContain(command.command);
    expect(card(p, {}, "zh").summary).toContain(command.name);
    expect(card(p, {}, "zh").summary).toContain(command.command);
  }
  for (const placement of ["candidate", "worktree"] as const) {
    p.plan.links = [
      { path: "node_modules", source: "web/node_modules", placement },
    ];
    expect(summary()).toContain(
      placement === "candidate"
        ? "node_modules（仅候选工作树，链接到原检出的 web/node_modules）"
        : "node_modules（候选工作树和子工作树，链接到原检出的 web/node_modules）",
    );
  }
  p.plan.links = [];
  p.plan.setup.push({
    ...command,
    name: "Prepare candidate",
    placement: "candidate",
  });
  expect(summary()).toMatch(
    /仅在隔离的候选工作树中运行一次准备命令：Prepare candidate.*每个子工作树中运行准备命令：Prepare fixture/s,
  );
  expect(summary()).not.toContain("在你的原检出中运行准备命令");
  p.plan.delivery = "working-copy";
  delete p.delivery;
  expect(summary()).toContain("列出的准备命令在你的工作副本中运行。");
  expect(summary()).not.toContain("隔离的候选工作树");
});

it("takes delivery and installation rights from this plan, including exact setup-only installs", () => {
  const p = fixture();
  p.plan.delivery = "working-copy";
  delete p.delivery;
  p.plan.decisions = "";
  p.plan.setup = [
    { name: "setup", command: "install-approved-fixture", placement: "target" },
  ];
  const direct = card(p);
  expect(direct.summary).not.toContain("Decisions and non-goals");
  expect(direct.summary).toContain("No commit or merge.");
  expect(direct.summary).toContain("keep edits on failure");
  expect(direct.summary).not.toContain("isolated checkout");
  expect(direct.summary).toContain(
    "Dependency installs are limited to the listed setup commands.",
  );
  expect(direct.summary).toContain("install-approved-fixture");
  expect(direct.details).toContain("install-approved-fixture");
  p.plan.policy = { installs: true };
  expect(card(p).summary).toContain(
    "Dependency installation is authorized under this agreement.",
  );
  Object.assign(p.plan, { version: 2 });
  delete p.plan.policy;
  const retained = card(p, { canApprove: false });
  expect(retained.summary).toContain(
    "This saved agreement is read-only; its declared paths and commands are fixed.",
  );
  expect(retained.summary).not.toContain("adjust the route");
  p.plan.delivery = "local-merge";
  expect(card(p, { canApprove: false }).summary).toContain("no bound target");
});

it("distinguishes a blocked action from an available validation, without calling either decision on render", () => {
  const p = fixture();
  const blocked = card(p, {
    canApprove: false,
    approvalHint: "Reply outcome unknown",
  });
  expect(blocked.summary).toMatch(/role="status">Reply outcome unknown</);
  expect(blocked.summary).not.toContain("Awaiting plan approval");
  expect(blocked.actions).toMatch(/disabled=""[^>]*>Start implementation</);
  for (const action of ["restore", "validate"] as const) {
    const props = {
      action,
      canApprove: false,
      canValidate: true,
      onValidate: unexpected,
    };
    const { summary, actions } = card(p, props);
    expect(summary).toContain(
      action === "restore"
        ? "Restore execution before approval."
        : "Validation required before approval.",
    );
    expect(actions).not.toMatch(
      /disabled|Start implementation|Start implementation/,
    );
    expect(actions).toContain("confirmation comes afterward");
    const unavailable = card(p, { ...props, canValidate: false });
    expect(unavailable.summary).toContain(
      "Plan validation is currently unavailable.",
    );
    expect(unavailable.actions).toContain("disabled");
  }
});

it("compares only the named prior binding, without duplicating its delivery prose or offering stale actions", () => {
  const prior = fixture(),
    current = fixture();
  current.revalidatedFrom = prior.id;
  current.observation = "e".repeat(64);
  if (!prior.delivery || !prior.display) throw Error("fixture");
  prior.display.runtime = "Previous runtime policy";
  prior.delivery.target.branch = "refs/heads/previous";
  const view = card(current, { previous: prior, onValidate: unexpected });
  expect(view.summary).toContain("Nothing was approved");
  expect(view.summary).toContain("evidence changed");
  expect(view.summary).not.toContain("Previous runtime policy");
  expect(view.details).toContain(prior.delivery.target.branch);
  expect(view.details).toContain("Previous runtime policy");
  expect(view.html.split("## Execution route")).toHaveLength(2);
  expect(view.actions).toContain("Start implementation");
  const replacement = card(fixture(), { previous: prior });
  expect(replacement.html).not.toContain(prior.id);
  expect(replacement.html).not.toContain("Previous runtime policy");
  expect(replacement.summary).not.toContain("Nothing was approved");
});

it("keeps recorded prose intact under Chinese controls and the full English delivery agreement out of the summary", () => {
  const p = fixture();
  const { summary, details, actions } = card(p, {}, "zh");
  expect(summary).toContain("待确认方案");
  for (const label of [
    "目标",
    "已确认决定与保留项",
    "批准范围",
    "不推送、发布或部署。",
  ])
    expect(summary).toContain(label);
  expect(details).toContain("技术详情");
  expect(summary).toContain("工具和检查直接在服务主机运行，不是安全沙箱。");
  expect(summary).toContain("Keep the existing JSON export.");
  expect(summary).not.toContain(
    "Acceptance: checks and automatic Agent review",
  );
  expect(details).toContain("完整交付约定");
  expect(details).toContain("Acceptance is based on the fixed tests");
  expect(actions).toContain("开始实施");
  p.plan.links = [{ path: "node_modules", placement: "worktree" }];
  expect(card(p, {}, "en").summary).toContain(
    "Managed dependency links (1): node_modules",
  );
  expect(card(p, {}, "zh").summary).toContain(
    "托管依赖链接（1 项）：node_modules。每个选定的工作树使用独立副本",
  );
});

it("deduplicates identical cwd and checkoutRoot, marks custom role bindings on outer wrappers, and names changed revalidation fields without leaking prior runtime prose", () => {
  const p = fixture();
  p.cwd = "/fixture";
  p.checkoutRoot = "/fixture";
  p.roleModels = {
    planning: {
      requested: {
        provider: "fixture",
        model: "planner",
        api: "openai-responses",
        thinking: "high",
      },
      selected: {
        provider: "fixture",
        model: "planner",
        api: "openai-responses",
        thinking: "high",
        sourceSelectionId: randomUUID(),
      },
    },
  };
  const sameRoot = card(p);
  expect(sameRoot.summary).toContain("Conversation folder and checkout root:");
  expect(sameRoot.summary).not.toContain(
    "Declared write paths use the checkout root:",
  );
  expect(sameRoot.summary).toContain('data-role-binding="custom"');
  expect(sameRoot.summary).toContain('data-role-binding="inherited"');

  const prior = fixture();
  const current = fixture();
  current.revalidatedFrom = prior.id;
  current.observation = "f".repeat(64);
  if (!prior.display || !prior.delivery) throw Error("fixture");
  prior.display.runtime = "Previous runtime policy";
  prior.delivery.target.branch = "refs/heads/old-branch";
  const revalidated = card(current, { previous: prior });
  expect(revalidated.summary).toContain(
    "Changed context: Branch · Runtime policy",
  );
  expect(revalidated.summary).not.toContain("Previous runtime policy");
});

it("ships compact inline styles for PlanCard outcome discuss buttons, footer kbd hints, and auto-sizing DesignCard textareas", () => {
  const planCss = readFileSync(
    new URL(
      "../../web/src/components/workspace/plan-proposal.css",
      import.meta.url,
    ),
    "utf8",
  );
  expect(planCss).toContain("[data-plan-proposal] .plan-outcome-discuss");
  expect(planCss).toContain("min-height: 22px");
  expect(planCss).toContain("[data-plan-proposal] footer kbd");
  const designCss = readFileSync(
    new URL("../../web/src/components/workspace/design.css", import.meta.url),
    "utf8",
  );
  expect(designCss).toContain("field-sizing: content");
});

it("displays bound continuation scope in English and Chinese and flags changed continuation on revalidation", () => {
  const sourceRun = randomUUID();
  const prior = fixture();
  prior.plan.continueFrom = sourceRun;
  prior.continuation = {
    runId: sourceRun,
    base: "d".repeat(40),
    digest: "e".repeat(64),
    agreement: "a".repeat(64),
    baseline: "b".repeat(64),
    frozen: ["tests/test_spawn.sh"],
    deleted: [],
    amendment: {
      kind: "frozen-test-defect",
      reason: "literal",
      evidence: "trace",
      preservation: "coordinates",
      changes: [
        {
          path: "tests/test_spawn.sh",
          oldText: "<before>",
          newText: "<after>",
        },
      ],
    },
    files: ["product.txt", "tests/test_spawn.sh"],
  };
  const en = card(prior, {}, "en");
  expect(en.summary).toContain(
    `Continues from retained worktree of run ${sourceRun} (2 preserved files): product.txt, tests/test_spawn.sh.`,
  );
  expect(en.summary).toContain("Reported evidence: trace");
  expect(en.summary).toContain("- &quot;&lt;before&gt;&quot;");
  expect(en.summary).toContain("+ &quot;&lt;after&gt;&quot;");
  expect(en.summary).toContain(
    "Must fail again before restoring implementation",
  );
  expect(en.details).toContain(`&quot;runId&quot;: &quot;${sourceRun}&quot;`);

  const zh = card(prior, {}, "zh");
  expect(zh.summary).toContain(
    `从运行 ${sourceRun} 保留的工作树继续（共 2 个保留文件）：product.txt, tests/test_spawn.sh。`,
  );

  expect(zh.summary).toContain("批准前请核对以下测试修订");
  const current = structuredClone(prior);
  current.id = randomUUID();
  current.revalidatedFrom = prior.id;
  current.observation = "f".repeat(64);
  const unchanged = structuredClone(prior);
  delete unchanged.continuation!.amendment;
  expect(card(unchanged, {}, "en").summary).toContain(
    "Restore frozen inputs unchanged",
  );
  expect(card(unchanged, {}, "zh").summary).toContain("原样恢复冻结输入");
  current.continuation!.digest = "9".repeat(64);
  const revalidated = card(current, { previous: prior }, "en");
  expect(revalidated.summary).toContain(
    "Changed context: Retained continuation",
  );
});
