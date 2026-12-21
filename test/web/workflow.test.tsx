import { randomUUID } from "node:crypto";
import {
  act,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { newDesign, reviseDesign } from "../../src/service/contracts/design.ts";
import type {
  CadenceConversation,
  ChatSummary,
  WorkbenchCommand,
} from "../../src/service/contracts/workbench.ts";
import type {
  WorkflowRun,
  WorkflowStep,
  WorkflowTiming,
} from "../../src/service/contracts/workflow.ts";
import { decodeDeliveryObservation } from "../../src/service/contracts/workflow.ts";
import { deliveryObservation } from "../../src/service/workflow-delivery.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import type { useConversation } from "../../web/src/client/use-conversation";
import type { ModelCatalogRead } from "../../web/src/client/use-model-catalog";
import {
  approveWorkflow,
  cadenceApproval,
  cadenceExit,
} from "../../web/src/client/workflow-entry";
import {
  AgentDock,
  type WorkflowAgent,
  WorkflowAgentGroup,
} from "../../web/src/components/workspace/AgentDock";
import { useChatWorkflow } from "../../web/src/components/workspace/chat/use-chat-workflow";
import {
  DesignCard,
  DesignLine,
  placeDesign,
} from "../../web/src/components/workspace/DesignCard.tsx";
import { RetainedStepResult } from "../../web/src/components/workspace/RetainedStepResult";
import {
  AssignmentBoard,
  cancelWorkflow,
  DeliveryDetails,
  Deviations,
  nextRunWindow,
  PlanCard,
  placeWorkflows,
  WorkflowAttemptSummary,
  WorkflowLine,
  WorkflowLineProgress,
  WorkflowRunState,
  WorkflowStepSummary,
} from "../../web/src/components/workspace/WorkflowPanel";
import { WorkflowOutcome } from "../../web/src/components/workspace/workflow/WorkflowLine";
import { LocaleProvider } from "../../web/src/i18n/locale";
import {
  assignmentCounts,
  assignmentRows,
  checkSetAside,
  dockGroups,
  workflowAgentLabel,
} from "../../web/src/navigation/workflow-assignments";
import type { RunProjection } from "../../web/src/types";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
import { plan } from "../helpers/workflow-plan.ts";
import { transport } from "./fixtures";

function state(): CadenceConversation {
  return {
    id: randomUUID(),
    revision: 3,
    enabled: true,
    head: randomUUID(),
    runs: [],
    proposal: {
      id: randomUUID(),
      epoch: randomUUID(),
      digest: "a".repeat(64),
      observation: "b".repeat(64),
      cwd: "/fixture/subdir",
      checkoutRoot: "/fixture",
      plan: plan(),
      model: {
        epoch: randomUUID(),
        accessGeneration: 1,
        configRev: 1,
        catalogId: randomUUID(),
      },
    },
  };
}
function client(
  s: CadenceConversation,
  change?: (c: WorkbenchCommand) => void,
) {
  const commands: WorkbenchCommand[] = [];
  const api = new ServiceClient({
    ...transport(),
    workbenchCommand: async (c) => {
      commands.push(c);
      change?.(c);
      return {
        kind: "ok",
        value:
          c.kind === "cadence-prepare"
            ? {
                kind: "cadence-grant",
                commandId: c.commandId,
                revision: s.revision,
                proposal: s.proposal,
                grant: randomUUID(),
                expiresAt: Date.now() + 120000,
              }
            : { kind: "accepted", commandId: c.commandId },
      };
    },
  });
  return { api, commands };
}
it("the agreement shows every purpose independently, including inherited and adjusted thinking levels", () => {
  const proposal = state().proposal!;
  proposal.display = {
    model: "pi/chat · openai-responses · low",
    branch: "main",
  };
  const requested = {
    provider: "pi",
    model: "critic",
    api: "openai-responses",
    thinking: "max",
  } as const;
  proposal.roleModels = {
    review: {
      requested,
      selected: {
        ...requested,
        thinking: "high",
        sourceSelectionId: randomUUID(),
      },
    },
  };
  const html = renderToStaticMarkup(
    <PlanCard proposal={proposal} canApprove onApprove={() => {}} />,
  );
  expect(html).not.toContain("<dt>review</dt>");
  const historical = renderToStaticMarkup(
    <PlanCard
      proposal={{
        ...proposal,
        plan: Object.assign({ ...proposal.plan }, { version: 5 }),
      }}
      canApprove={false}
      onApprove={() => {}}
    />,
  );
  expect(historical).toContain(
    "pi/critic · openai-responses · high (Requested thinking: max)",
  );
  for (const role of ["research", "planning", "implementation"])
    expect(html).toContain(
      `<dt>${role}</dt><dd>Conversation model: pi/chat · openai-responses · low</dd>`,
    );
});

it("one explicit approval prepares and submits the exact displayed revision, persisting identity before submission", async () => {
  const s = state();
  let attempted = "";
  const c = client(s, (request) => {
    if (request.kind === "cadence-approve")
      expect(attempted).toBe(request.commandId);
  });
  await approveWorkflow({
    client: c.api,
    state: s,
    current: () => true,
    submitting: (id) => {
      attempted = id;
    },
  });
  expect(c.commands.map((c) => c.kind)).toEqual([
    "cadence-prepare",
    "cadence-approve",
  ]);
});
it("departure during preparation never starts accepted work", async () => {
  const s = state();
  let current = true;
  const c = client(s, () => {
    current = false;
  });
  await expect(
    approveWorkflow({
      client: c.api,
      state: s,
      current: () => current,
      submitting: () => {
        throw Error("must not submit");
      },
    }),
  ).rejects.toThrow("stale");
  expect(c.commands).toHaveLength(1);
});
it("a different plan returned by preparation is not silently approved", async () => {
  const s = state(),
    other = state(),
    c = client(other);
  await expect(
    approveWorkflow({
      client: c.api,
      state: s,
      current: () => true,
      submitting: () => {},
    }),
  ).rejects.toThrow("stale");
  expect(c.commands).toHaveLength(1);
});
it("only exact unquoted approval/exit inputs are action intents", () => {
  expect(cadenceApproval("按计划实施")).toBe(true);
  expect(cadenceExit("退出 Cadence")).toBe(true);
  for (const text of [
    "好的",
    "他说按计划实施",
    "`按计划实施`",
    "```\nexit cadence\n```",
    "请解释退出 Cadence",
  ]) {
    expect(cadenceApproval(text)).toBe(false);
    expect(cadenceExit(text)).toBe(false);
  }
});
function OpenPlan(props: Parameters<typeof PlanCard>[0]) {
  const [open, setOpen] = useState(false);
  const tree = PlanCard(props);
  function expand(node: ReactNode): boolean {
    for (const child of Children.toArray(node)) {
      if (
        !isValidElement<{
          children?: ReactNode;
          className?: string;
          onClick?(): void;
        }>(child)
      )
        continue;
      if (child.props.className === "plan-technical") {
        child.props.onClick?.();
        return true;
      }
      if (expand(child.props.children)) return true;
    }
    return false;
  }
  if (!open) {
    expect(expand(tree)).toBe(true);
    setOpen(true);
  }
  return tree;
}
it("plan cards expose actual checks and local delivery, not old Save/Start/Review steps", () => {
  const s = state();
  if (!s.proposal) throw Error("fixture proposal");
  s.proposal.plan.testFile = ["python3", "{file}"];
  s.proposal.display = {
    model: "fixture/fixed",
    branch: "main",
    baseCommit: "a".repeat(40),
    runtime:
      "Pi runtime: tools read, bash, edit, write; auto-compaction on; request retries 9.",
  };
  const html = renderToStaticMarkup(
    <OpenPlan
      proposal={s.proposal}
      canApprove={false}
      approvalHint="The latest turn's outcome is unknown."
      onApprove={() => {}}
    />,
  );
  expect(html).toContain("Start implementation");
  expect(html).toContain("<code>/fixture/subdir</code>");
  expect(html).toContain("Declared write paths use the checkout root:");
  expect(html).toContain("Test argv:");
  expect(html).toContain("python3");
  expect(html).toContain("{file}");
  expect(html).toContain("<code>/fixture</code>");
  expect(html).toContain("No push, publication or deployment");
  expect(html).toContain(
    "Pi runtime: tools read, bash, edit, write; auto-compaction on; request retries 9.",
  );
  expect(html).toContain("disabled");
  expect(html).toContain("outcome is unknown");
  expect(html).not.toContain("Confirm start");
});
it.each(["validate", "restore", "approve"] as const)(
  "%s plan action marks only pending validation busy and prevents duplicate decisions",
  (action) => {
    const proposal = state().proposal;
    if (!proposal) throw Error("fixture proposal");
    const draw = (validating: boolean, allowed: boolean) =>
      renderToStaticMarkup(
        <PlanCard
          proposal={proposal}
          action={action}
          canApprove={allowed}
          canValidate={allowed}
          validating={validating}
          onValidate={() => {}}
          onApprove={() => {}}
        />,
      );
    for (const allowed of [true, false]) {
      const busy = draw(true, allowed);
      expect(busy).toMatch(
        /<button[^>]*aria-busy="true"[^>]*disabled=""[^>]*>Validating plan…<\/button>/,
      );
      expect(busy.match(/<button(?![^>]*disabled)/g)).toBeNull();
      const idle = draw(false, allowed);
      expect(idle).not.toContain("aria-busy");
      expect(idle).not.toContain("Validating plan…");
      expect(idle.includes('disabled=""')).toBe(!allowed);
    }
  },
);
it("workflow subagent rows use the readable assignment, not the step's random suffix", () => {
  expect(
    workflowAgentLabel("implement-a-1b4e28ba-2fa1-11d2-883f-0016d3cca427"),
  ).toBe("implement-a");
  // A review assignment carries its own identity before the step's suffix.
  expect(
    workflowAgentLabel(
      "review-6419c395-1dd5-49f0-a1ef-87c6c13a2550-1b4e28ba-2fa1-11d2-883f-0016d3cca427",
    ),
  ).toBe("review");
  expect(workflowAgentLabel("question-1")).toBe("question-1");
});
const step = (
  id: string,
  kind: WorkflowStep["kind"],
  status: WorkflowStep["status"],
  text = "",
): WorkflowStep => ({
  id: `${id}-${randomUUID()}`,
  ...(kind === "git" || kind === "check" ? {} : { childRunId: randomUUID() }),
  kind,
  status,
  text,
  exitCode: null,
  truncated: false,
});
function run(
  over: Partial<WorkflowRun> = {},
  acceptedAt = 1_000_000,
  settledAt: number | null = null,
): WorkflowRun {
  return {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Two independent outputs",
    status: "running",
    phase: "implementing",
    steps: [
      step("worktree-a", "git", "completed"),
      step("a", "implementation", "running", "Writing a.txt"),
      step("b", "implementation", "running"),
    ],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    diagnostics: {
      acceptedAt,
      acquiredAt: null,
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
    ...over,
  };
}
const line = (r: WorkflowRun, locale: "en" | "zh" = "en") =>
  renderToStaticMarkup(
    <LocaleProvider initial={locale}>
      <WorkflowLine
        client={new ServiceClient(transport())}
        run={r}
        onOpen={() => {}}
      />
    </LocaleProvider>,
  );
it("workflow-cancel rechecks the supplied attachment gate at dispatch, not just when drawing Stop", async () => {
  const live = run();
  const { api, commands } = client(state());
  let attached = true;
  const allowed = (r: WorkflowRun) => attached && r.epoch === live.epoch;
  expect(allowed(live)).toBe(true);
  attached = false;
  expect(await cancelWorkflow(api, live, allowed)).toBe("stale");
  attached = true;
  expect(
    await cancelWorkflow(api, { ...live, epoch: randomUUID() }, allowed),
  ).toBe("stale");
  expect(commands).toEqual([]);
  expect(await cancelWorkflow(api, live, allowed)).toBe("");
  expect(commands).toEqual([
    {
      kind: "workflow-cancel",
      epoch: live.epoch,
      runId: live.id,
      commandId: expect.any(String),
    },
  ]);
});
/** What the collapsed line's state pill says: its tooltip, then what it shows.
 * A live pill turns a spinner where the tooltip has only words. */
function pill(html: string): [string, string] {
  const found =
    /<span class="workflow-line-meta ep-state [\w-]+" title="([^"]*)">([\s\S]*?)<\/span>(?=<svg)/.exec(
      html,
    );
  if (!found) throw Error("the line's state pill is missing");
  return [found[1], found[2]];
}
const SPIN = '<span class="working-spin" aria-hidden="true"></span>';
it("a workflow is one line: its phase, a spinner and its age while live, never its step list", () => {
  const live = run();
  const html = line(live);
  expect(html).toContain("Two independent outputs");
  expect(html).toContain('aria-label="Cancel workflow — request stop"');
  // Phase · spinner · age: nothing else, in the pill or in its tooltip.
  const [tip, shown] = pill(html);
  expect(tip).toMatch(/^implementing · \d+h \d+m$/u);
  expect(shown).toBe(
    tip.replace("implementing · ", `implementing · ${SPIN} · `),
  );
  expect(html).not.toContain("a, b");
  expect(html).not.toContain("worktree-a");
  expect(html).not.toContain("Writing a.txt");
  expect(html).not.toContain("Timing and runtime");
  const [zhTip, zhShown] = pill(line(live, "zh"));
  expect(zhTip).toMatch(/^实施中 · \d+ 小时 \d+ 分$/u);
  expect(zhShown).toBe(zhTip.replace("实施中 · ", `实施中 · ${SPIN} · `));
  expect(line(live, "zh")).toContain("停止");
  const research = run({
    phase: "research",
    steps: [step("research-1", "research", "running")],
  });
  const [researchTip, researchShown] = pill(line(research, "zh"));
  expect(researchTip).toMatch(/^调研中 · \d+ 小时 \d+ 分$/u);
  expect(researchShown).toBe(
    researchTip.replace("调研中 · ", `调研中 · ${SPIN} · `),
  );
  expect(line(research, "zh")).not.toContain("research-1");
});
it("a settled line keeps its outcome, owner-clock duration and, when unsuccessful, the reason", () => {
  const merged = run(
    {
      status: "completed",
      phase: "finished",
      mergedCommit: "9a94027ea14a0351c29deb872349614ad9bc7513",
      notice: "Changed files: a.txt, b.txt",
    },
    1_000_000,
    1_072_000,
  );
  expect(line(merged)).toContain("completed · merged 9a94027 · 1m 12s");
  expect(line(merged, "zh")).toContain("已完成 · 合并 9a94027 · 1 分 12 秒");
  expect(line(merged)).not.toContain("Cancel workflow");
  expect(line(merged)).not.toContain("Changed files");
  // Verified work that stayed on its task branch completes, and says where
  // it is: never the line of an ordinary merge.
  const delivery = observed();
  delivery.integration = {
    status: "branch",
    before: "a".repeat(40),
    after: null,
    reason:
      "Completed, not merged into main: refs/heads/main no longer exists.",
  };
  const unmerged = run(
    { status: "completed", phase: "finished", delivery },
    1_000_000,
    1_072_000,
  );
  const task = delivery.taskBranch.replace("refs/heads/", "");
  expect(line(unmerged)).toContain(
    `not merged into main; the result is on ${task} · completed · 1m 12s`,
  );
  expect(line(unmerged)).toContain("refs/heads/main no longer exists");
  expect(progress(unmerged)).toContain("Discuss merging");
  expect(progress(unmerged)).toContain("Copy task branch");
  expect(line(unmerged)).not.toContain("merged 9a94027");
  expect(line(unmerged, "zh")).toContain(
    `未合入 main，结果在 ${task} · 已完成 · 1 分 12 秒`,
  );
  const failed = run(
    {
      status: "failed",
      phase: "finished",
      notice: "\nCheck outputs failed: exit 1\nChanged files so far: a.txt",
    },
    1_000_000,
    1_042_000,
  );
  const html = line(failed);
  expect(html).toContain("failed · 42s");
  expect(html).toContain("Check outputs failed: exit 1");
  expect(html).not.toContain("Changed files so far");
  // A record without owner timing states no duration rather than guessing one.
  expect(line(run({ status: "canceled", diagnostics: undefined }))).toContain(
    "canceled</span>",
  );
});
const task = (
  id: string,
  state: NonNullable<WorkflowRun["tasks"]>[number]["state"],
  after: string[] = [],
) => ({ id, title: `Write ${id}`, after, state });
const observed = () =>
  deliveryObservation(
    {
      target: {
        checkoutRoot: "/fixture",
        repository: "/fixture/.git",
        repositoryIdentity: "a".repeat(64),
        branch: "refs/heads/main",
        head: "a".repeat(40),
      },
    },
    "/worktrees",
    randomUUID(),
    "feature",
  );
const child = (
  id: string,
  applied: string | null,
  state: "preparing" | "ready" | "removed" | "retained",
) => ({
  id,
  path: `/worktrees/run/tasks/${id}`,
  base: "b".repeat(40),
  head: "c".repeat(40),
  applied,
  state,
});
/** Five assignments in mixed states, two of them in their own worktrees. */
function parallel(over: Partial<WorkflowRun> = {}): WorkflowRun {
  const delivery = observed();
  delivery.artifacts = [
    child("api", "d".repeat(40), "removed"),
    child("ui", null, "ready"),
  ];
  return run({
    goal: "Five assignments",
    tasks: [
      task("schema", "completed"),
      task("api", "completed", ["schema"]),
      task("ui", "running", ["schema"]),
      task("cli", "running", ["schema"]),
      task("docs", "queued", ["api", "ui"]),
    ],
    delivery,
    steps: [
      step("schema", "implementation", "completed"),
      step("worktree-api", "git", "completed"),
      step("api", "implementation", "completed"),
      step("ui", "implementation", "running"),
      step("cli", "implementation", "failed"),
      step("repair-1", "implementation", "running"),
      step("cli", "implementation", "running"),
    ],
    ...over,
  });
}
it("assignments are counted from the run for the board and the dock; a live line never counts or names them", () => {
  const current = parallel();
  expect(assignmentCounts(current)).toEqual({
    queued: 1,
    running: 2,
    completed: 2,
    failed: 0,
    superseded: 0,
  });
  // Side by side, serial, verifying or revised: the live line is always the
  // same phase, spinner and age, whatever its assignments are doing.
  const serial = run({
    tasks: [task("a", "running"), task("b", "queued", ["a"])],
    steps: [step("a", "implementation", "running")],
  });
  const verifying = parallel({
    phase: "verifying",
    tasks: [task("a", "completed"), task("b", "completed")],
    steps: [step("unit", "check", "running")],
  });
  const revised = parallel({
    tasks: [
      task("a", "running"),
      task("b", "running"),
      { ...task("c", "superseded", ["a"]), revision: 2 },
      { ...task("d", "queued", ["a"]), revision: 2 },
    ],
  });
  for (const r of [current, serial, verifying, revised]) {
    const [tip, shown] = pill(line(r));
    expect(tip).toMatch(/^(implementing|verifying) · \d+h \d+m$/u);
    expect(shown).toBe(tip.replace(/^(\S+) · /u, `$1 · ${SPIN} · `));
    for (const html of [line(r), line(r, "zh")]) {
      expect(html).not.toMatch(/\d+ (running|queued|done|failed|superseded)/u);
      expect(html).not.toMatch(/\d+ 个/u);
    }
  }
  // Neither a running agent's name nor a repair step's is on the line.
  const html = line(current);
  for (const name of ["repair-1", "ui", "cli"])
    expect(pill(html)[1].indexOf(name)).toBe(-1);
  // An older service lists no assignments: nothing is counted or invented.
  expect(assignmentCounts(run())).toBeNull();
  expect(assignmentRows(run())).toEqual([]);
});
it("the assignment board states each assignment's state in words, its own worktree and its steps", () => {
  const current = parallel();
  const rows = assignmentRows(current);
  expect(rows.map((row) => [row.task.id, row.steps.length])).toEqual([
    ["schema", 1],
    ["api", 1],
    ["ui", 1],
    ["cli", 2],
    ["docs", 0],
  ]);
  // A git step named after an assignment is not one of its attempts.
  expect(rows[1].steps.every((s) => s.kind === "implementation")).toBe(true);
  expect(rows[1].artifact?.applied).toBe("d".repeat(40));
  expect(rows[0].artifact).toBeUndefined();
  const opened: string[] = [];
  const board = (r: WorkflowRun, locale: "en" | "zh" = "en", partial = false) =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <AssignmentBoard
          run={r}
          steps={r.steps}
          partial={partial}
          onOpen={(s) => opened.push(s.id)}
        />
      </LocaleProvider>,
    );
  const html = board(current);
  expect(html).toContain(
    '<span class="workflow-board-counts">2 running · 1 queued · 2 done</span>',
  );
  expect(html.match(/<li class="workflow-task">/g)).toHaveLength(5);
  // Each state is a word beside its icon, never a colour alone.
  expect(html).toMatch(
    /<span class="workflow-task-state completed"><svg[^>]*>.*?<\/svg>completed<\/span>/,
  );
  expect(html).toMatch(
    /<span class="workflow-task-state queued"><svg[^>]*>.*?<\/svg>queued<\/span>/,
  );
  expect(html.match(/workflow-task-state running/g)).toHaveLength(2);
  expect(html).toContain("<span>Write api</span><code>api</code>");
  expect(html).toContain("<span>after api, ui</span>");
  // Only those that ran beside others have a worktree of their own.
  expect(html.match(/own worktree/g)).toHaveLength(2);
  expect(html).toContain(
    '<span class="workflow-task-worktree">own worktree · integrated</span>',
  );
  expect(html).toContain(
    '<span class="workflow-task-worktree">own worktree</span>',
  );
  expect(html).not.toContain("kept for inspection");
  // A plan revision's changes are named on the assignments they touched.
  const revised = board(
    parallel({
      tasks: [
        task("schema", "completed"),
        { ...task("api", "superseded", ["schema"]), revision: 2 },
        { ...task("rest", "queued", ["schema"]), revision: 2 },
      ],
    }),
  );
  expect(revised).toMatch(
    /<span class="workflow-task-state superseded"><svg[^>]*>.*?<\/svg>superseded<\/span>/,
  );
  expect(revised).toContain(
    '<span class="workflow-task-revised">dropped by route revision 2</span>',
  );
  expect(revised).toContain(
    '<span class="workflow-task-revised">added or rewritten by route revision 2</span>',
  );
  expect(
    board(
      parallel({
        tasks: [{ ...task("api", "superseded"), revision: 2 }],
      }),
      "zh",
    ),
  ).toContain("在第 2 次路线修订中取消");
  // Its steps open their subagent; the failed attempt stays listed as failed.
  expect(html).toContain("implementation · failed</button>");
  expect(html.match(/title="Open subagent context"/g)).toHaveLength(5);
  expect(html).not.toContain("Only the steps on this page");
  expect(board(current, "en", true)).toContain(
    "Only the steps on this page are grouped below; other pages hold more.",
  );
  // After a failure unintegrated work stays where it can be inspected.
  const stopped = parallel({ status: "failed", phase: "finished" });
  if (!stopped.delivery?.artifacts || !stopped.tasks) throw Error("fixture");
  stopped.delivery.artifacts[1] = child("ui", null, "retained");
  stopped.tasks[2] = task("ui", "failed", ["schema"]);
  const kept = board(stopped);
  expect(kept).toContain(
    '<span class="workflow-task-worktree">own worktree · kept for inspection</span>',
  );
  expect(kept).toContain(
    '<code class="workflow-task-path">/worktrees/run/tasks/ui</code>',
  );
  expect(kept).toMatch(
    /<span class="workflow-task-state failed"><svg[^>]*>.*?<\/svg>failed<\/span>/,
  );
  const zh = board(current, "zh");
  expect(zh).toContain("独立工作区 · 已合回");
  expect(zh).toContain("排队中</span>");
  // Without recorded assignments there is no board, not an empty one.
  expect(board(run())).toBe("");
});
it("the dock groups subagents per run, live first, and shows each one's assignment state", () => {
  const live = parallel();
  const done = run({
    goal: "Earlier research",
    status: "completed",
    phase: "finished",
    steps: [
      step("question-1", "research", "completed"),
      step("unit", "check", "completed"),
    ],
  });
  const empty = run({ goal: "Checks only", steps: [] });
  const runs = new Map([live, done, empty].map((r) => [r.id, r]));
  // Listed oldest first, as the dock receives them; an unread ID has no rows.
  const groups = dockGroups([live.id, done.id, empty.id, randomUUID()], runs);
  expect(groups.map((g) => g.run.goal)).toEqual([
    "Five assignments",
    "Earlier research",
  ]);
  // Live agents lead; the newest comes first among equals; no git or check row.
  expect(
    groups[0].steps.map((s) => `${workflowAgentLabel(s.id)}:${s.status}`),
  ).toEqual([
    "cli:running",
    "repair-1:running",
    "ui:running",
    "cli:failed",
    "api:completed",
    "schema:completed",
  ]);
  expect(groups[1].steps).toHaveLength(1);
  // A settled run that is newer still follows the one with live agents.
  expect(dockGroups([live.id, done.id], runs).map((g) => g.run.goal)).toEqual([
    "Five assignments",
    "Earlier research",
  ]);
  const selectedStep = {
    runId: live.id,
    stepId: groups[0].steps[2].id,
    label: "ui",
  };
  const group = (
    index: number,
    locale: "en" | "zh" = "en",
    selected: WorkflowAgent | null = selectedStep,
  ) =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <WorkflowAgentGroup
          run={groups[index].run}
          steps={groups[index].steps}
          selected={selected}
        />
      </LocaleProvider>,
    );
  const html = group(0);
  expect(html).toContain(
    '<span class="agent-dock-run-goal">Five assignments</span><span class="agent-dock-run-state">2 running · 1 queued · 2 done</span>',
  );
  expect(html.match(/class="agent-dock-row/g)).toHaveLength(6);
  expect(html.match(/class="agent-dock-row active"/g)).toHaveLength(1);
  const head = group(0, "en", {
    runId: live.id,
    stepId: null,
    label: live.goal,
  });
  const currentButtons = (markup: string) =>
    markup.match(
      /<button\b[^>]*aria-current="true"[^>]*>[\s\S]*?<\/button>/g,
    ) ?? [];
  expect(currentButtons(html)).toHaveLength(1);
  expect(currentButtons(html)[0]).toContain('class="agent-dock-row active"');
  expect(currentButtons(html)[0]).toContain("implementation · ui</strong>");
  expect(currentButtons(head)).toHaveLength(1);
  expect(currentButtons(head)[0]).toContain(
    'class="agent-dock-run-head active"',
  );
  expect(head.match(/ active"/g)).toHaveLength(1);
  for (const none of [
    group(0, "en", null),
    group(1),
    group(0, "en", { ...selectedStep, stepId: "not-listed" }),
  ])
    expect(none).not.toMatch(/aria-current| active"/);
  // The step's own status, and under its name the assignment's state: a
  // finished worker is not an integrated assignment, and the reverse.
  expect(html).toMatch(
    /implementation · cli<\/strong><small>Assignment: running<\/small><\/span><span class="ep-state failed">failed<\/span>/,
  );
  expect(html).toMatch(
    /implementation · api<\/strong><small>Assignment: completed<\/small>/,
  );
  // A repair step is no assignment of the agreement: it claims no state.
  expect(html).toMatch(
    /implementation · repair-1<\/strong><\/span><span class="ep-state running">/,
  );
  expect(group(0, "zh")).toContain("子任务：运行中");
  const research = group(1);
  expect(research).not.toContain("agent-dock-run-state");
  expect(research).not.toContain("Assignment:");
});
/** Every host button in an element tree, for invoking its handler directly. */
function hostButtons(
  node: ReactNode,
  out: ReactElement[] = [],
): ReactElement[] {
  if (isValidElement(node)) {
    if (node.type === "button") out.push(node);
    for (const child of Children.toArray(
      (node.props as { children?: ReactNode }).children,
    ))
      hostButtons(child, out);
  } else if (Array.isArray(node))
    for (const child of node) hostButtons(child, out);
  return out;
}
const timing = (
  startedAt: number,
  settledAt: number | null,
): WorkflowTiming => ({
  createdAt: startedAt,
  preparedAt: null,
  startedAt,
  stopRequestedAt: null,
  closedAt: null,
  settledAt,
  stopReason: null,
});
const progress = (
  r: WorkflowRun,
  now = 1_120_000,
  locale: "en" | "zh" = "en",
  onOpenStep?: (step: WorkflowStep) => void,
) =>
  renderToStaticMarkup(
    <LocaleProvider initial={locale}>
      <WorkflowLineProgress
        run={r}
        now={now}
        onOpen={() => {}}
        onOpenStep={onOpenStep}
      />
    </LocaleProvider>,
  );
it("the line stays collapsed until its chevron opens the progress body in place", async () => {
  const live = run();
  const html = line(live);
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("workflow-line-body");
  expect(html).not.toContain("Recent activity");
  // A real stateful render: the component's own hooks drive the toggle, and
  // the captured tree is inspected statically after each click.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let tree!: ReactElement;
  function Probe() {
    tree = WorkflowLine({
      client: new ServiceClient(transport()),
      run: live,
      onOpen: () => {},
    });
    return null;
  }
  try {
    await act(async () => root.render(<Probe />));
    const open = hostButtons(tree).find(
      (button) =>
        (button.props as { className?: string }).className ===
        "workflow-line-open",
    );
    if (!open) throw new Error("the line's open button is missing");
    const toggle = (open.props as { onClick(): void }).onClick;
    await act(async () => toggle());
    const expanded = renderToStaticMarkup(tree);
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("workflow-line-body");
    expect(expanded).toContain("Current activity");
    expect(expanded).toContain("implementation · a");
    expect(expanded).toContain("Open workflow details");
    await act(async () => toggle());
    expect(renderToStaticMarkup(tree)).not.toContain("workflow-line-body");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
it("keeps the delivery milestone through recovery and a failed settlement", () => {
  const live = run({
    stage: "Finish",
    delivery: observed(),
    phase: "recovering",
  });
  const html = progress(live, 1120000, "en", () => {});
  expect(html).toMatch(
    />Prepare environment<.*>Implement code<.*>Final checks<.*>Local merge</s,
  );
  expect(html.match(/workflow-stage done/g)).toHaveLength(2);
  const failed = progress(
    { ...live, phase: "finished", status: "failed" },
    1120000,
    "en",
    () => {},
  );
  expect(failed.match(/workflow-stage done/g)).toHaveLength(2);
  expect(failed.match(/workflow-stage failed/g)).toHaveLength(1);
});

it("does not invent delivery milestones from retained steps without a stage", () => {
  const history = progress(
    run({
      phase: "finished",
      status: "failed",
      steps: [step("verify", "check", "failed")],
      notice: "check failed",
    }),
  );
  expect(history).not.toContain("workflow-stages");
  expect(history).toContain("check failed");
  const research = progress(
    run({ phase: "research", steps: [step("r", "research", "running")] }),
  );
  expect(research).toContain(">Research<");
  expect(research).not.toContain("workflow-stages");
  expect(
    progress(
      run({ stepsBefore: 1, steps: [step("r", "research", "running")] }),
    ),
  ).not.toContain(">Research<");
  expect(progress(run({ stage: "Finish" }))).not.toContain("workflow-stages");
  expect(
    progress(
      run({
        stage: "Deliver",
        execution: {
          cwd: "/fixture",
          checkoutRoot: "/fixture",
          model: null,
          version: state().proposal!.model,
        },
      }),
    ),
  ).toMatch(
    />Check environment<.*>Implement code<.*>Final checks<.*>Complete delivery</s,
  );
});
it("an expanded live workflow shows its stages, current work and recent activity", () => {
  const started = 1_060_000,
    now = 1_120_000;
  const live = run({
    delivery: observed(),
    stage: "Implement",
    tasks: [task("schema", "completed"), task("a", "running")],
    steps: [
      {
        ...step("schema", "implementation", "completed"),
        timing: timing(1_000_000, 1_040_000),
      },
      {
        ...step("a", "implementation", "running"),
        timing: timing(started, null),
      },
    ],
  });
  const html = progress(live, now, "en", () => {});
  expect(html.match(/workflow-stage done/g)).toHaveLength(1);
  expect(html.match(/workflow-stage current/g)).toHaveLength(1);
  expect(html.match(/workflow-stage pending/g)).toHaveLength(2);
  expect(html).toContain(">Implement code<");
  expect(html).toContain(">Local merge<");
  // The running step says how long it has been going (now - started = 60s).
  expect(html).toContain("Current activity");
  expect(html).toContain("implementation · a");
  expect(html).toContain(">1m 0s</time>");
  expect(html).not.toContain("Recent activity");
  expect(html).toContain("Write schema");
  // A step with a subagent opens its live context from the board.
  expect(html).toContain("Open subagent context");
  const zh = progress(live, now, "zh");
  expect(zh).toContain("当前进行");
  expect(zh).not.toContain("最近动态");
  expect(zh).toContain("本地合并");
});
it("a queued or idle run says plainly that no step is running", () => {
  const queued = run({
    status: "queued",
    delivery: observed(),
    stage: "Prepare",
    phase: "planning",
    steps: [],
  });
  const html = progress(queued);
  expect(html.match(/workflow-stage done/g) ?? []).toHaveLength(0);
  expect(html.match(/workflow-stage pending/g)).toHaveLength(4);
  expect(html).toContain("No step is running right now.");
  expect(html).not.toContain("Recent activity");
  expect(progress(queued, 1_120_000, "zh")).toContain(
    "此刻没有正在运行的步骤。",
  );
});
it("a completed delivery's progress shows its merge evidence and elapsed time", () => {
  const delivery = observed();
  delivery.candidate = "9a94027ea14a0351c29deb872349614ad9bc7513";
  delivery.acceptance = {
    candidate: delivery.candidate,
    tree: "t".repeat(40),
    planDigest: "p".repeat(64),
    contextDigest: "c".repeat(64),
    checks: ["unit-1"],
    baseline: "a".repeat(64),
    caseCount: 1,
  };
  delivery.integration.status = "applied";
  delivery.integration.after = delivery.candidate;
  const done = run(
    {
      status: "completed",
      phase: "finished",
      stage: "Deliver",
      mergedCommit: delivery.candidate,
      delivery,
    },
    1_000_000,
    1_072_000,
  );
  const html = progress(done);
  expect(html.match(/workflow-stage done/g)).toHaveLength(4);
  expect(html).toContain(">Local merge<");
  expect(html).toContain(
    "<code>9a94027ea14a0351c29deb872349614ad9bc7513</code>",
  );
  expect(html).toContain("1 named case(s) and repository checks passed");
  expect(html).toContain("Time elapsed");
  expect(html).toContain(">1m 12s</dd>");
  expect(html).toContain("Open workflow details");
  const zh = progress(done, 1_120_000, "zh");
  expect(zh).toContain("实际本地合并提交：");
  expect(zh).toContain("1 项具名用例和仓库门禁已通过");
  expect(zh).toContain("已用时间");
});
it("a verified branch-only result remains unmerged and a settled failure keeps the actual milestone", async () => {
  const delivery = observed();
  delivery.integration.status = "branch";
  delivery.integration.reason =
    "the target moved and verification could not finish";
  const unmerged = run(
    { status: "completed", phase: "finished", stage: "Deliver", delivery },
    1_000_000,
    1_072_000,
  );
  const html = progress(unmerged);
  expect(html.match(/workflow-stage done/g)).toHaveLength(3);
  expect(html.match(/workflow-stage unmerged/g)).toHaveLength(1);
  expect(html).toContain("Local integration");
  expect(html).toContain(
    "not merged into main; the result is on cadence/feature-",
  );
  // Real settled failed runs carry phase: "finished"; the stage bar must still
  // identify the exact stage where it stopped, never all-green done.
  const failedPlan = run({
    delivery: observed(),
    stage: "Prepare",
    status: "failed",
    phase: "finished",
    tasks: [],
    steps: [step("route-plan", "planning", "failed")],
    notice: "route planning blocked",
  });
  const planHtml = progress(failedPlan);
  expect(planHtml.match(/workflow-stage done/g) ?? []).toHaveLength(0);
  expect(planHtml.match(/workflow-stage failed/g)).toHaveLength(1);
  expect(planHtml.match(/workflow-stage pending/g)).toHaveLength(3);
  expect(planHtml).toContain("workflow-outcome-notice");

  const failedDev = run({
    delivery: observed(),
    stage: "Implement",
    status: "failed",
    phase: "finished",
    tasks: [task("a", "failed")],
    steps: [step("a", "implementation", "failed")],
    notice: "checks failed\nfix required",
  });
  const devHtml = progress(failedDev);
  expect(devHtml.match(/workflow-stage done/g)).toHaveLength(1);
  expect(devHtml.match(/workflow-stage failed/g)).toHaveLength(1);
  expect(devHtml.match(/workflow-stage pending/g)).toHaveLength(2);
  expect(devHtml).toContain("checks failed");
  expect(devHtml).toContain("fix required");
  expect(devHtml).not.toContain("Current activity");

  const failedVerify = run({
    delivery: observed(),
    stage: "Finish",
    status: "canceled",
    phase: "finished",
    tasks: [task("a", "completed")],
    steps: [
      step("a", "implementation", "completed"),
      step("unit", "check", "failed"),
    ],
    notice: "canceled",
  });
  const verifyHtml = progress(failedVerify);
  expect(verifyHtml.match(/workflow-stage done/g)).toHaveLength(2);
  expect(verifyHtml.match(/workflow-stage failed/g)).toHaveLength(1);

  const mergeFailedDelivery = observed();
  mergeFailedDelivery.candidate = "a".repeat(40);
  mergeFailedDelivery.acceptance = {
    candidate: "a".repeat(40),
    tree: "b".repeat(40),
    planDigest: "c".repeat(64),
    contextDigest: "d".repeat(64),
    checks: ["unit"],
    baseline: "e".repeat(64),
    caseCount: 0,
  };
  mergeFailedDelivery.integration.status = "blocked";
  const failedMerge = run({
    stage: "Deliver",
    status: "failed",
    phase: "finished",
    delivery: mergeFailedDelivery,
    tasks: [task("a", "completed")],
    steps: [
      step("a", "implementation", "completed"),
      step("unit", "check", "completed"),
    ],
    notice: "merge blocked",
  });
  const mergeHtml = progress(failedMerge);
  expect(mergeHtml.match(/workflow-stage done/g)).toHaveLength(3);
  expect(mergeHtml.match(/workflow-stage failed/g)).toHaveLength(1);

  // Expanding a failed line hides the collapsed single-line reason so the
  // notice is shown once, full, inside workflow-outcome-notice.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let tree!: ReactElement;
  function Probe() {
    tree = WorkflowLine({
      client: new ServiceClient(transport()),
      run: failedDev,
      onOpen: () => {},
    });
    return null;
  }
  try {
    await act(async () => root.render(<Probe />));
    expect(renderToStaticMarkup(tree)).toContain("workflow-line-reason");
    const open = hostButtons(tree).find(
      (b) =>
        (b.props as { className?: string }).className === "workflow-line-open",
    );
    if (!open) throw new Error("the line's open button is missing");
    await act(async () => (open.props as { onClick(): void }).onClick());
    const expandedHtml = renderToStaticMarkup(tree);
    expect(expandedHtml).not.toContain("workflow-line-reason");
    expect(expandedHtml).toContain("workflow-outcome-notice");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }

  // Paginated runs pass partial to AssignmentBoard; empty completed runs omit
  // <dl class="workflow-outcome">; equal start/settle timestamps put settle first.
  const paginated = run({
    status: "completed",
    phase: "finished",
    stepsBefore: 5,
    tasks: [task("a", "completed")],
    steps: [
      {
        ...step("a", "implementation", "completed"),
        timing: timing(1_000_000, 1_000_000),
      },
    ],
  });
  const pageHtml = progress(paginated);
  expect(pageHtml).toContain(
    "Only the steps on this page are grouped below; other pages hold more.",
  );
  expect(pageHtml).not.toContain('<dl class="workflow-outcome">');
  expect(pageHtml).not.toContain("Recent activity");
  expect(pageHtml).toContain("Write a");
});
it("a completed delivery states its deviations on its line and leads its view with each of them", () => {
  const deviations = [
    {
      revision: 2,
      item: "Acceptance 3: the export finishes in under 2 seconds",
      reason: "The upstream API allows 20 rows per request (step export-9)",
      delivered: "A paged export that finishes in about 6 seconds",
      waives: ["perf-budget"],
    },
    {
      revision: 3,
      item: "Decision: keep the CSV column order",
      reason: "The new parser sorts columns by name",
      delivered: "Columns in name order, documented in the README",
      waives: [],
    },
  ];
  const delivered = run(
    {
      status: "completed",
      phase: "finished",
      revision: 3,
      mergedCommit: "9a94027ea14a0351c29deb872349614ad9bc7513",
      deviations,
    },
    1_000_000,
    1_072_000,
  );
  const html = line(delivered);
  expect(html).toContain(
    'title="completed · delivered with 2 deviations · merged 9a94027 · 1m 12s"',
  );
  expect(html).toMatch(
    /completed · <span class="workflow-line-deviation"><svg[^>]*>.*?<\/svg>delivered with 2 deviations<\/span> · merged 9a94027 · 1m 12s<\/span>/,
  );
  expect(line(delivered, "zh")).toContain("交付时有 2 处偏离");
  expect(line({ ...delivered, deviations: deviations.slice(0, 1) })).toContain(
    "delivered with 1 deviation<",
  );
  // "Delivered" is claimed only by a completed run; a live or failed one
  // keeps its own state on the line and its deviations in its view.
  for (const status of ["running", "failed"] as const) {
    const other = line({ ...delivered, status });
    expect(other).not.toContain("delivered with");
    expect(other).not.toContain("workflow-line-deviation");
  }
  expect(line({ ...delivered, deviations: [] })).toContain(
    "completed · merged 9a94027 · 1m 12s",
  );
  const view = (r: WorkflowRun, locale: "en" | "zh" = "en") =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <Deviations run={r} />
      </LocaleProvider>,
    );
  const list = view(delivered);
  expect(list).toContain("Deviations from the agreement: 2");
  expect(list.match(/<li>/g)).toHaveLength(2);
  for (const d of deviations)
    for (const text of [d.item, d.reason, d.delivered])
      expect(list).toContain(`<dd>${text}</dd>`);
  expect(list).toContain(
    "<dt>Checks set aside</dt><dd><code>perf-budget</code></dd>",
  );
  expect(list).toContain("<dt>Checks set aside</dt><dd>None</dd>");
  expect(list).toContain("<dd>route revision 3</dd>");
  expect(list).toContain(
    "the automatic Agent review, not a person, confirms each one",
  );
  expect(view(delivered, "zh")).toContain("与约定的偏离：2 处");
  expect(view(run())).toBe("");
});
it("shows unknown from the run and the step independently of phase and task state", () => {
  const r = run({ status: "unknown", phase: "verifying" });
  const probe = step("probe", "check", "unknown");
  expect(renderToStaticMarkup(<WorkflowRunState run={r} />)).toContain(
    'verifying · <span class="workflow-status unknown">unknown</span>',
  );
  expect(
    renderToStaticMarkup(<WorkflowStepSummary run={run()} step={probe} />),
  ).toBe(
    'check · probe · <span class="workflow-status unknown">unknown</span>',
  );
});
it("keeps native failure visible and labels only owner-observed baseline failures", () => {
  const check = {
    ...step("case", "check", "failed"),
    exitCode: 1,
    text: "Baseline: red",
  };
  const summary = (s: WorkflowStep) =>
    renderToStaticMarkup(<WorkflowStepSummary run={run()} step={s} />);
  expect(summary(check)).not.toContain("Expected baseline");
  const attempts = renderToStaticMarkup(
    <WorkflowAttemptSummary
      steps={[
        { ...check, expectedRed: true },
        step("pending", "implementation", "blocked"),
      ]}
    />,
  );
  expect(attempts).toContain("0 failed");
  expect(summary({ ...check, expectedRed: true })).toContain(
    "Expected baseline failure observed",
  );
  expect(summary({ ...check, expectedRed: true })).not.toContain(
    "failed (exit 1)",
  );
});

it("a check a deviation set aside reads as set aside and failed, never as passed", () => {
  const perf = step("perf-budget", "check", "failed");
  const unit = step("unit", "check", "completed");
  const earlier = step("perf-budget", "check", "failed");
  const review = step("review", "review", "completed");
  const delivery = observed();
  delivery.candidate = "b".repeat(40);
  delivery.acceptance = {
    candidate: delivery.candidate,
    tree: "c".repeat(40),
    planDigest: "d".repeat(64),
    contextDigest: "e".repeat(64),
    checks: [unit.id, perf.id],
    review: review.id,
    waived: [perf.id],
  };
  const accepted = run({
    status: "completed",
    phase: "finished",
    delivery,
    deviations: [
      {
        revision: 2,
        item: "Acceptance 3",
        reason: "Impossible",
        delivered: "Closest",
        waives: ["perf-budget"],
      },
    ],
    steps: [earlier, unit, perf, review],
  });
  expect(checkSetAside(accepted, perf)).toBe(true);
  expect(checkSetAside(accepted, unit)).toBe(false);
  // The same check's earlier failure, before the deviation, is only a failure.
  expect(checkSetAside(accepted, earlier)).toBe(false);
  expect(checkSetAside(accepted, review)).toBe(false);
  const summary = (
    r: WorkflowRun,
    s: WorkflowStep,
    locale: "en" | "zh" = "en",
  ) =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <WorkflowStepSummary run={r} step={s} />
      </LocaleProvider>,
    );
  expect(summary(accepted, perf)).toBe(
    'check · perf-budget · <span class="workflow-status failed">failed</span><span class="workflow-set-aside">set aside by a recorded deviation</span>',
  );
  expect(summary(accepted, earlier)).toBe(
    'check · perf-budget · <span class="workflow-status failed">failed</span>',
  );
  expect(summary(accepted, unit)).toBe(
    'check · unit · <span class="workflow-status completed">completed</span>',
  );
  expect(summary(accepted, perf, "zh")).toContain("已被记录的偏离搁置");
  // A direct working-copy delivery has no acceptance record: its verification
  // lists the round, and only a failed check a deviation names is set aside.
  const direct = run({
    ...accepted,
    delivery: undefined,
    verification: {
      id: randomUUID(),
      source: "f".repeat(64),
      steps: [unit.id, perf.id, review.id],
    },
  });
  expect(checkSetAside(direct, perf)).toBe(true);
  expect(checkSetAside(direct, earlier)).toBe(false);
  expect(checkSetAside({ ...direct, deviations: [] }, perf)).toBe(false);
  // The acceptance line never says the checks passed when one was set aside.
  const facts = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <DeliveryDetails delivery={delivery} status="completed" />
    </LocaleProvider>,
  );
  expect(facts).toContain(
    "Accepted with 1 of 2 checks set aside by a recorded deviation; the others and the automatic Agent review passed",
  );
  expect(facts).not.toContain("Checks and automatic Agent review passed");
  expect(facts.match(/<dt>/g)).toHaveLength(9);
});
it("each workflow line follows the turn it started in, never the newest message", () => {
  const turn = (id: string, at: number) => ({ header: { id, at } });
  const turns = [turn("t1", 100), turn("t2", 200), turn("t3", 300)];
  const research = run({ goal: "research" }, 150);
  const second = run({ goal: "second" }, 260);
  const first = run({ goal: "first" }, 210);
  const undated = run({ goal: "undated", diagnostics: undefined, steps: [] });
  const older = run({ goal: "older" }, 50);
  const goals = (runs?: WorkflowRun[]) => runs?.map((r) => r.goal);
  const placed = placeWorkflows(
    turns,
    [second, undated, research, older, first],
    true,
  );
  expect(goals(placed.after.get("t1"))).toEqual(["research"]);
  expect(goals(placed.after.get("t2"))).toEqual(["first", "second"]);
  expect(placed.after.get("t3")).toBeUndefined();
  expect(goals(placed.end)).toEqual(["undated"]);
  // Older than every turn shown: it waits while earlier turns remain unread,
  // then heads the transcript.
  expect(goals(placed.start)).toEqual([]);
  expect(
    [...placed.after.values()].flat().some((r) => r.goal === "older"),
  ).toBe(false);
  expect(goals(placeWorkflows(turns, [older], false).start)).toEqual(["older"]);
  // A turn without a recorded start holds nothing.
  expect(goals(placeWorkflows([turn("t0", 0)], [research], false).end)).toEqual(
    ["research"],
  );
  // Before any turn is read (first load, branch switch) nothing gathers at the end.
  const unread = placeWorkflows([], [research, undated], false);
  expect([...unread.start, ...unread.end, ...unread.after.values()]).toEqual(
    [],
  );
});
it("each workflow list is read newest first, older ones only while the turns shown could hold them", () => {
  const ids = Array.from({ length: 20 }, () => randomUUID());
  const at = (index: number) => 1000 + index * 10;
  const observed = (indexes: number[]) =>
    new Map(indexes.map((i) => [ids[i], run({ id: ids[i] }, at(i))]));
  const newest = [12, 13, 14, 15, 16, 17, 18, 19];
  const none = new Set<string>();
  // Still reading the window: no growth yet.
  expect(nextRunWindow(ids, 8, observed([19]), none, at(0), false)).toBe(8);
  // The oldest run read began after the oldest turn shown: read older ones.
  expect(nextRunWindow(ids, 8, observed(newest), none, at(5), false)).toBe(16);
  // It began before the oldest turn shown: the turns shown hold no older run.
  expect(nextRunWindow(ids, 8, observed(newest), none, at(14), false)).toBe(8);
  // Every turn shown: read on to the oldest.
  expect(nextRunWindow(ids, 8, observed(newest), none, at(14), true)).toBe(16);
  expect(nextRunWindow(ids, 24, observed(newest), none, at(0), true)).toBe(24);
  // An ID that cannot be read (a refused terminal attempt) never stalls it.
  const refused = new Set([ids[13]]);
  const readable = observed(newest.filter((i) => i !== 13));
  expect(nextRunWindow(ids, 8, readable, refused, at(5), false)).toBe(16);
});
// The title is the original one on purpose: the registration audit
// (scripts/check-vitest-registrations.mjs) keys registrations by it.
it("the subagent dock count leads with how many listed agents are still active", () => {
  const child = (lifecycle: RunProjection["lifecycle"]) =>
    ({
      childRunId: randomUUID(),
      assignmentId: "research-a",
      lifecycle,
      outcome: lifecycle === "settled" ? "completed" : null,
    }) as unknown as RunProjection;
  const dock = (
    runs: RunProjection[],
    locale: "en" | "zh" = "en",
    status: "loading" | "ready" | "unavailable" = "ready",
  ) =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <AgentDock kind="task" runs={runs} status={status} onOpen={() => {}} />
      </LocaleProvider>,
    );
  // The heading's two react-icons SVGs carry numeric path data: only the
  // text is compared.
  const heading = (html: string) =>
    (
      html.match(
        /<button[^>]*class="agent-dock-heading"[^>]*>(.*?)<\/button>/s,
      )?.[1] ?? ""
    ).replace(/<svg.*?<\/svg>/gs, "");
  // Agents still active: the title alone, never "N active · M total".
  const mixed = [child("queued"), child("running"), child("settled")];
  expect(heading(dock(mixed))).toBe("<span>Subagents</span>");
  expect(heading(dock(mixed, "zh"))).toBe("<span>子代理</span>");
  // No active agent, an empty (collapsed) dock and an unavailable roster all
  // keep the same title: no bare count and no "—".
  const idle = dock([child("settled")]);
  expect(heading(idle)).toBe("<span>Subagents</span>");
  expect(idle).toContain('class="agent-dock"'); // still open by default
  const empty = dock([]);
  expect(empty).toBe("");
  expect(empty).not.toContain('class="agent-dock"');
  // Initial loading stays hidden rather than flashing an error drawer.
  expect(dock([], "en", "loading")).toBe("");
  // An unavailable roster with no listed agents stays compactly collapsed.
  const unavailableEmpty = dock([], "en", "unavailable");
  expect(unavailableEmpty).toContain(
    'class="agent-dock collapsed unavailable"',
  );
  expect(unavailableEmpty).toContain('aria-expanded="false"');
  const unavailable = dock([child("settled")], "en", "unavailable");
  expect(heading(unavailable)).toBe("<span>Subagents</span>");
  expect(unavailable).toContain("Subagent roster unavailable");
});

it("automatic recovery and knowledge progress remain live and do not request another approval", () => {
  for (const [phase, kind, label] of [
    ["recovering", "diagnosis", "自动诊断与恢复"],
    ["learning", "knowledge", "沉淀项目知识"],
  ] as const) {
    const current = run({
      phase,
      revision: 3,
      steps: [step("next", kind, "running")],
    });
    const html = line(current, "zh");
    expect(html).toContain(label);
    expect(html).toContain("停止");
    expect(html).not.toContain("Start implementation");
  }
  const s = state();
  if (!s.proposal) throw new Error("Missing fixture agreement");
  const html = renderToStaticMarkup(
    <OpenPlan proposal={s.proposal} canApprove onApprove={() => {}} />,
  );
  expect(html).toContain("Complete delivery agreement");
  expect(html).toContain("<details");
  // The statement of what one approval covers stands beside the plan.
  expect(html).toContain("fixed tests and executed repository gates");
  expect(html).toContain("Assumptions (confirmed by approval)");
  expect(html).not.toContain("At most 2 repair rounds");
  expect(html).toContain("cannot relax acceptance or waive a declared check");
  expect(html).not.toContain("records deviations");
});
it("delivery UI distinguishes an accepted candidate from an applied merge and names retained workspaces", () => {
  const d = observed();
  const card = (status: WorkflowRun["status"]) =>
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <DeliveryDetails delivery={d} status={status} />
      </LocaleProvider>,
    );
  expect(card("failed")).toContain("Not executed");
  expect(card("failed")).not.toMatch(/pending|Not recorded/);
  expect(card("unknown")).toContain("Not recorded");
  expect(card("unknown")).not.toMatch(/pending|Not executed/);
  expect(card("queued")).toContain("pending");
  d.preparation = "ready";
  expect(card("failed")).toContain("Not recorded");
  d.candidate = "b".repeat(40);
  d.acceptance = {
    candidate: d.candidate,
    tree: "c".repeat(40),
    planDigest: "d".repeat(64),
    contextDigest: "e".repeat(64),
    checks: ["check"],
    review: "review",
  };
  d.integration.status = "blocked";
  d.integration.reason = "Target changed; candidate retained.";
  d.cleanup = { status: "retained", reason: "Ignored user data remains." };
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <DeliveryDetails delivery={d} status="failed" />
    </LocaleProvider>,
  );
  // The shared dl grid expects direct term/value children. Nested row divs
  // become max-content outer columns and clip the remaining delivery facts.
  expect(html).toContain("<dl><dt>");
  expect(html).not.toContain("<dl><div");
  expect(html.match(/<dt>/g)).toHaveLength(9);
  expect(html.match(/<dd>/g)).toHaveLength(9);
  expect(html).toContain(d.taskBranch);
  expect(html).toContain(d.worktreeRoot);
  expect(html).toContain("Checks and automatic Agent review passed");
  expect(html).toContain("blocked");
  expect(html).toContain("Target changed; candidate retained.");
  expect(html).toContain("Ignored user data remains.");
  expect(html).not.toContain("Actual local merge commit");
  const zh = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <DeliveryDetails delivery={d} status="failed" />
    </LocaleProvider>,
  );
  expect(zh).toContain("任务分支");
  expect(zh).toContain("候选验收");
  // A current delivery says how the branch was moved once it was; nothing is
  // checked in the user's checkout, so there is no post-merge row.
  expect(html).not.toContain("Post-merge checks");
  expect(html).not.toContain("Target branch update");
  d.integration = {
    status: "applied",
    before: "a".repeat(40),
    after: d.candidate,
    reason: "",
    sync: { mode: "ref", worktree: null },
  };
  expect(card("completed")).toContain(
    "<dt>Target branch update</dt><dd><code>Branch reference only; no worktree had it checked out</code></dd>",
  );
  d.integration.sync = { mode: "fast-forward", worktree: "/fixture" };
  expect(card("completed")).toContain("Fast-forward in /fixture");
  // Uncommitted changes to the same files were carried over: where they are
  // as they were is part of the delivery's own record.
  const backup = "refs/cadence/wip-backup/0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10";
  const carried = {
    ...d,
    integration: {
      ...d.integration,
      sync: {
        mode: "wip" as const,
        worktree: "/fixture",
        backup: { ref: backup, oid: "c".repeat(40) },
        fused: ["a.txt", "b.txt"],
      },
    },
  };
  expect(decodeDeliveryObservation(carried)).toEqual(carried);
  const saved = progress(run({ delivery: carried, status: "canceled" }));
  expect(saved).toContain(backup);
  expect(saved).toContain("30 days");
  expect(saved).toContain("same object");
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <DeliveryDetails delivery={carried} status="completed" />
      </LocaleProvider>,
    ),
  ).toContain(
    `Fast-forward in /fixture; uncommitted changes to 2 files carried over, as they were in ${backup}`,
  );
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <DeliveryDetails delivery={carried} status="completed" />
      </LocaleProvider>,
    ),
  ).toContain(`2 个文件的未提交改动已带到新提交上，原样保存在 ${backup}`);
  // A backup only ever belongs to that mode, under that private namespace.
  for (const sync of [
    {
      mode: "fast-forward",
      worktree: "/fixture",
      backup: carried.integration.sync.backup,
      fused: [],
    },
    { mode: "wip", worktree: "/fixture" },
    {
      mode: "wip",
      worktree: "/fixture",
      backup: { ref: "refs/heads/main", oid: "c".repeat(40) },
      fused: [],
    },
  ])
    expect(() =>
      decodeDeliveryObservation({
        ...d,
        integration: { ...d.integration, sync },
      }),
    ).toThrow();
  const zhLanded = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <DeliveryDetails delivery={d} status="completed" />
    </LocaleProvider>,
  );
  expect(zhLanded).toContain("目标分支更新");
  expect(zhLanded).toContain("在 /fixture 中快进");
  // A retained run still shows the checks it once reran in the target.
  const retained = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <DeliveryDetails
        delivery={{ ...d, postChecks: "passed" }}
        status="completed"
      />
    </LocaleProvider>,
  );
  expect(retained).toContain(
    "<dt>Post-merge checks</dt><dd><code>passed</code></dd>",
  );
  // Accepted as one of several deliveries landed together: where it was
  // verified is part of the evidence.
  const grouped = {
    ...d,
    acceptance: d.acceptance && {
      ...d.acceptance,
      group: { run: randomUUID(), tip: "e".repeat(40) },
    },
  };
  expect(decodeDeliveryObservation(grouped)).toEqual(grouped);
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <DeliveryDetails delivery={grouped} status="completed" />
      </LocaleProvider>,
    ),
  ).toContain(
    `Checks and automatic Agent review passed · ${d.candidate} · together with other deliveries, as ${"e".repeat(40)}`,
  );
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <DeliveryDetails delivery={grouped} status="completed" />
      </LocaleProvider>,
    ),
  ).toContain(`与其他交付一起验证，链尾提交 ${"e".repeat(40)}`);
  // A verified result that stayed on its task branch, with the reason.
  d.integration = {
    status: "branch",
    before: "a".repeat(40),
    after: null,
    reason:
      "Completed, not merged into main: refs/heads/main no longer exists.",
  };
  expect(card("completed")).toContain(
    "<dt>Local integration</dt><dd><code>Not merged; delivered on the task branch</code></dd>",
  );
  expect(card("completed")).toContain(
    "<p>Completed, not merged into main: refs/heads/main no longer exists.</p>",
  );
  expect(card("completed")).not.toContain("Target branch update");
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <DeliveryDetails delivery={d} status="completed" />
      </LocaleProvider>,
    ),
  ).toContain("未合入；已交付到任务分支");
});
it("approval card displays the owner-bound target and branch/worktree delivery policy", () => {
  const s = state();
  if (!s.proposal) throw new Error("fixture");
  s.proposal.delivery = {
    policy: "task-branch-v1",
    target: {
      checkoutRoot: "/fixture",
      repository: "/fixture/.git",
      repositoryIdentity: "a".repeat(64),
      branch: "refs/heads/release",
      head: "b".repeat(40),
    },
  };
  const html = renderToStaticMarkup(
    <OpenPlan proposal={s.proposal} canApprove={true} onApprove={() => {}} />,
  );
  expect(html).toContain("refs/heads/release");
  expect(html).toContain("b".repeat(40));
  expect(html).toContain("Recorded policy: task-branch-v1");
  // A current agreement binds the branch, not a commit: whatever the branch
  // gains before or during the run is followed, so no head is shown.
  s.proposal.delivery = {
    target: {
      checkoutRoot: "/fixture",
      repository: "/fixture/.git",
      repositoryIdentity: "a".repeat(64),
      branch: "refs/heads/release",
    },
  };
  const current = renderToStaticMarkup(
    <OpenPlan proposal={s.proposal} canApprove={true} onApprove={() => {}} />,
  );
  expect(current).toContain(
    "Target: refs/heads/release (its head when the run is admitted is the baseline)",
  );
  expect(current).not.toContain("refs/heads/release @");
  expect(current).toContain("replayed onto its current head");
  expect(current).toContain("Keep the task branch");
});

it("a plan is a decision card, not an error banner, and unavailable approval explains itself", () => {
  const proposal = state().proposal;
  if (!proposal) throw new Error("fixture proposal missing");
  const html = renderToStaticMarkup(
    <PlanCard proposal={proposal} canApprove={false} onApprove={() => {}} />,
  );
  expect(html).toContain('class="workflow-plan"');
  expect(html).not.toContain("banner-notice");
  expect(html).toContain("Plan approval is currently unavailable.");
  expect(html).toContain("Complete delivery agreement");
  expect(html).toContain("No push, publication or deployment.");
});

it("a changed runtime observation is not approved even when plan ID and digest are unchanged", async () => {
  const displayed = state(),
    changed = structuredClone(displayed);
  if (!changed.proposal) throw Error("proposal");
  changed.proposal.observation = "c".repeat(64);
  const c = client(changed);
  await expect(
    approveWorkflow({
      client: c.api,
      state: displayed,
      current: () => true,
      submitting: () => {},
    }),
  ).rejects.toThrow("stale");
  expect(c.commands).toHaveLength(1);
});

it.each(["en", "zh"] as const)(
  "%s distinguishes incomplete reports from failed attempts without inferring delivery",
  (locale) => {
    const steps: WorkflowStep[] = ["partial", "blocked", "failed"].map(
      (status, i) => ({
        id: `repair-${i}`,
        childRunId: randomUUID(),
        kind: "implementation",
        status: status as WorkflowStep["status"],
        text: "",
        exitCode: status === "failed" ? 1 : 0,
        truncated: false,
      }),
    );
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <WorkflowAttemptSummary steps={steps} />
      </LocaleProvider>,
    );
    expect(html).toContain(locale === "en" ? "1 partial" : "1 项部分完成");
    expect(html).toContain(locale === "en" ? "1 blocked" : "1 项受阻");
    expect(html).toContain(locale === "en" ? "1 failed" : "1 项失败");
    expect(html).toContain(
      locale === "en"
        ? "not process failures or delivery approval"
        : "不代表进程故障",
    );
    const record = run();
    const dock = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <WorkflowAgentGroup run={record} steps={steps} />
      </LocaleProvider>,
    );
    expect(dock).toContain("agent-dot partial");
    expect(dock).toContain("agent-dot blocked");
  },
);

it("shows one inline question with optional trade-offs and anchors submitted choices in history", () => {
  const d = newDesign(
    randomUUID(),
    { questions: designQuestionsFixture },
    undefined,
    1_500,
  );
  const card = (draft: typeof d) =>
    renderToStaticMarkup(
      <DesignCard
        draft={draft}
        disabled={false}
        onReview={() => {}}
        onEdit={async () => ({ kind: "saved", draft })}
      />,
    );
  const legacy = card({
    ...d,
    agreement: {
      ...plan(),
      outcomes: [{ result: "Legacy agreement", conditions: [] }],
    },
    questions: d.questions.map((q) => ({
      ...q,
      options: q.options.map((o) => ({
        ...o,
        outcome: { result: "Legacy outcome", conditions: [] },
      })),
    })),
  });
  expect(legacy).toContain("Frames");
  expect(legacy).not.toMatch(/Legacy agreement|Legacy outcome/);
  const open = card(d);
  expect(open).not.toContain("<dialog");
  expect(open).toContain("Question 1 of 2");
  expect(open).toContain('aria-current="step"');
  expect(open).toMatch(
    /<details><summary>View trade-offs<\/summary>.*Quieter surfaces.*Code contrast.*<\/details>/,
  );
  expect(open).toContain("Other idea");
  expect(open).not.toContain("Which motion?");
  expect(open).not.toContain("How much blur?");
  expect(open).not.toContain("<input");
  const selected = reviseDesign(
    d,
    [{ question: "surface", option: "everywhere" }],
    true,
  );
  const line = renderToStaticMarkup(
    <DesignLine draft={selected} active onOpen={() => {}} />,
  );
  expect(line).toContain("workflow-line design-line");
  expect(line).toContain("Choices saved");
  expect(line).toContain("Review choices");
  expect(line).toContain("Everywhere");
  expect(line).not.toContain("<dialog");
  expect(line).not.toContain("Confirm implementation");
  expect(card(selected)).toContain("Review choices");
  expect(card(selected)).not.toContain("<fieldset");
  const zhLine = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <DesignLine draft={selected} active onOpen={() => {}} />
    </LocaleProvider>,
  );
  expect(zhLine).toContain("设计选项");
  expect(zhLine).toContain("选择已保存");
  expect(zhLine).toContain("查看或修改选择");
  const turns = [
    { header: { id: "t1", at: 1_000 } },
    { header: { id: "t2", at: 2_000 } },
  ];
  expect(placeDesign(turns, d, false)).toEqual({ kind: "none" });
  expect(placeDesign(turns, selected, false)).toEqual({
    kind: "after",
    turnId: "t1",
  });
  expect(placeDesign(turns, { ...selected, at: 500 }, false)).toEqual({
    kind: "start",
  });
  expect(placeDesign(turns, { ...selected, at: 500 }, true)).toEqual({
    kind: "none",
  });
  expect(placeDesign(turns, { ...selected, at: undefined }, false)).toEqual({
    kind: "end",
  });
});

it("labels the displayed bounded file and its copy action in the selected locale", () => {
  const html = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <RetainedStepResult
        file={{
          kind: "file",
          path: "result",
          text: "  bounded result\n",
          limited: true,
        }}
      />
    </LocaleProvider>,
  );
  expect(html).toContain('aria-label="复制输出"');
  expect(html).toContain("步骤结果");
  expect(html).toContain("预览已截断。");
  expect(html).toContain("  bounded result\n</pre>");
});

it("renders planning phase and step kind in English and Chinese", () => {
  const planningRun: WorkflowRun = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Plan route",
    status: "running",
    phase: "planning",
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    steps: [
      {
        id: `plan-route-${randomUUID()}`,
        childRunId: randomUUID(),
        kind: "planning",
        status: "running",
        text: "",
        exitCode: null,
        truncated: false,
      },
    ],
  };
  const en = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <WorkflowRunState run={planningRun} />
      <WorkflowStepSummary run={planningRun} step={planningRun.steps[0]} />
    </LocaleProvider>,
  );
  expect(en).toContain("planning");
  expect(en).toContain("plan-route");
  const zh = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <WorkflowRunState run={planningRun} />
      <WorkflowStepSummary run={planningRun} step={planningRun.steps[0]} />
    </LocaleProvider>,
  );
  expect(zh).toContain("规划中");
});

it("matches native cadenceExit variants and shows unmerged integration reasons on WorkflowLine", () => {
  for (const text of [
    "退出 Cadence 模式。",
    "关闭 cadence！",
    "exit cadence mode.",
    "exit cadence!",
  ])
    expect(cadenceExit(text)).toBe(true);
  const delivery = observed();
  delivery.integration = {
    status: "branch",
    before: "a".repeat(40),
    after: null,
    reason:
      "Completed, not merged into main: dirty files could not be reconciled.",
  };
  const html = progress(
    run(
      { status: "completed", phase: "finished", delivery },
      1_000_000,
      1_072_000,
    ),
  );
  expect(html).toContain("dirty files could not be reconciled.");
});

// Flushes microtask/re-render turns so async reads and their effects settle.
async function settle(times = 20) {
  for (let i = 0; i < times; i++) await act(async () => {});
}

// Mounts useChatWorkflow with a controlled reader/client so the approving
// reconciliation and approve()'s finally can be observed in isolation.
async function mountWorkflowHook(config: {
  reader: ServiceClient["workbenchRead"];
  workbenchCommand?: (command: WorkbenchCommand) => Promise<unknown>;
  approving?: string;
  state?: CadenceConversation;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const store = new Map<string, string>();
  if (config.approving) store.set("draft:approval", config.approving);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => void store.clear(),
  });
  const s = config.state ?? state();
  const proposal = s.proposal;
  if (!proposal) throw Error("fixture proposal");
  const summary: ChatSummary = {
    id: s.id,
    title: "Fixture",
    leaf: "leaf",
    status: "completed",
    updatedAt: 0,
    origin: "terminal",
  };
  const conversation = {
    observation: null,
    summary,
    leaf: "leaf",
    pinned: false,
    branches: 1,
    runs: [],
    attempt: null,
    pending: [],
    undelivered: [],
    commands: [],
    count: 1,
    turns: [],
    earlier: false,
    loadingEarlier: false,
    error: "",
    refresh: () => {},
    loadEarlier: () => {},
    showFrom: () => {},
    choose: () => {},
  } as unknown as ReturnType<typeof useConversation>;
  const modelRead: ModelCatalogRead = {
    catalog: {
      version: proposal.model,
      selected: null,
      status: "complete",
      entries: [],
      withheld: 0,
      remembered: null,
    },
    loading: false,
    isCurrent: () => true,
    reread: () => {},
    accept: () => true,
  };
  const client = new ServiceClient({
    ...transport(),
    ...(config.workbenchCommand
      ? { workbenchCommand: config.workbenchCommand }
      : {}),
  });
  const reader = { workbenchRead: config.reader };
  const sendGeneration = { current: 0 };
  const alive = { current: true };
  const departure = { current: new AbortController() };
  const latestState = { current: s };
  let api!: ReturnType<typeof useChatWorkflow>;
  let busyNow = false;
  let setBusyHandle: (value: boolean) => void = () => {};
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  function Probe() {
    const [busy, setBusy] = useState(false);
    setBusyHandle = setBusy;
    api = useChatWorkflow({
      client,
      reader,
      id: s.id,
      workspaceId: "workspace",
      draftKey: "draft",
      available: true,
      actionsReady: true,
      hidden: false,
      activeWorkflowIds: [],
      conversation,
      observed: true,
      summary,
      running: false,
      contextRefresh: () => {},
      workflowRefresh: () => {},
      state: s,
      latestState,
      setEditedState: () => {},
      cadenceKnown: true,
      modelRead,
      draftModel: null,
      setDraftModel: () => {},
      anchor: null,
      attaching: false,
      busy,
      setBusy,
      setError: () => {},
      clearError: () => {},
      refuse: () => {},
      canSend: true,
      setPendingMode: () => {},

      setModelReads: () => {},
      alive,
      sendGeneration,
      departure,
      renderedBranch: departure.current.signal,
      onChanged: () => {},
    });
    busyNow = busy;
    return null;
  }
  await act(async () => root.render(<Probe />));
  return {
    get api() {
      return api;
    },
    get busy() {
      return busyNow;
    },
    setBusy: (value: boolean) => setBusyHandle(value),
    sendGeneration,
    alive,
    unmount: async () => {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("approving reconciliation keeps a pending approval on a non-absence workflow read error", async () => {
  const s = state();
  const runId = randomUUID();
  const m = await mountWorkflowHook({
    state: s,
    approving: runId,
    reader: (request) => {
      if (request.kind === "cadence-conversation")
        return Promise.resolve({
          kind: "ok",
          value: { kind: "cadence-conversation", state: s },
        });
      // A non-absence error: the run's outcome is unknown, not gone.
      return Promise.resolve({ kind: "error", error: publicError("stale") });
    },
  });
  try {
    await settle();
    expect(m.api.approving).toBe(runId);
  } finally {
    await m.unmount();
  }
});

it("approving reconciliation clears a pending approval on unavailable or explicit absence", async () => {
  const s = state();
  const runId = randomUUID();
  // An "unavailable" read is a definite absence: the approval is cleared.
  let m = await mountWorkflowHook({
    state: s,
    approving: runId,
    reader: (request) => {
      if (request.kind === "cadence-conversation")
        return Promise.resolve({
          kind: "ok",
          value: { kind: "cadence-conversation", state: s },
        });
      return Promise.resolve({
        kind: "error",
        error: publicError("unavailable"),
      });
    },
  });
  await settle();
  expect(m.api.approving).toBe("");
  await m.unmount();
  // An ok read that is not this run is an explicit absence: cleared too.
  m = await mountWorkflowHook({
    state: s,
    approving: runId,
    reader: (request) => {
      if (request.kind === "cadence-conversation")
        return Promise.resolve({
          kind: "ok",
          value: { kind: "cadence-conversation", state: s },
        });
      return Promise.resolve({
        kind: "ok",
        value: {
          kind: "workflow",
          commandId: null,
          response: { type: "run", run: run({ id: randomUUID() }) },
        },
      });
    },
  });
  try {
    await settle();
    expect(m.api.approving).toBe("");
  } finally {
    await m.unmount();
  }
});

it("approving reconciliation keeps a pending approval when the reader rejects", async () => {
  const s = state();
  const runId = randomUUID();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const m = await mountWorkflowHook({
    state: s,
    approving: runId,
    reader: (request) => {
      if (request.kind === "cadence-conversation")
        return Promise.reject(new Error("reader down"));
      return Promise.resolve({
        kind: "ok",
        value: {
          kind: "workflow",
          commandId: null,
          response: { type: "run", run: run({ id: runId }) },
        },
      });
    },
  });
  try {
    // The rejection is observed, not cleared, and leaves no unhandled rejection.
    await settle();
    expect(m.api.approving).toBe(runId);
    expect(unhandled).toEqual([]);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    await m.unmount();
  }
});

it("approve() keeps the newer branch's locks when the generation advances before its finally", async () => {
  const s = state();
  if (!s.proposal) throw Error("fixture proposal");
  let resolveApprove: ((value: unknown) => void) | undefined;
  const m = await mountWorkflowHook({
    state: s,
    reader: (request) => {
      if (request.kind === "cadence-conversation")
        return Promise.resolve({
          kind: "ok",
          value: { kind: "cadence-conversation", state: s },
        });
      return Promise.resolve({
        kind: "error",
        error: publicError("unavailable"),
      });
    },
    workbenchCommand: (c) => {
      if (c.kind === "cadence-prepare")
        return Promise.resolve({
          kind: "ok",
          value: {
            kind: "cadence-grant",
            commandId: c.commandId,
            grant: randomUUID(),
            expiresAt: Date.now() + 120000,
            revision: s.revision,
            proposal: s.proposal,
          },
        });
      if (c.kind === "cadence-approve")
        return new Promise((resolve) => {
          resolveApprove = resolve;
        });
      return Promise.resolve({
        kind: "ok",
        value: { kind: "accepted", commandId: c.commandId },
      });
    },
  });
  try {
    let approveCall!: Promise<void>;
    await act(async () => {
      approveCall = m.api.approve();
    });
    for (let i = 0; i < 30 && !resolveApprove; i++) await act(async () => {});
    expect(resolveApprove).toBeDefined();
    const resolve = resolveApprove;
    if (!resolve) throw Error("approve command not pending");
    // A newer branch advances the generation and holds its own decision locks
    // while this approval is still settling.
    m.sendGeneration.current += 1;
    await act(async () => {
      m.api.decisionBusy.current = true;
      m.api.setApprovalInFlight(true);
      m.setBusy(true);
    });
    await act(async () => {
      resolve({
        kind: "ok",
        value: { kind: "accepted", commandId: "approve" },
      });
      await approveCall;
    });
    // The stale approval's finally must not release the newer branch's locks.
    expect(m.api.decisionBusy.current).toBe(true);
    expect(m.api.approvalInFlight).toBe(true);
    expect(m.busy).toBe(true);
  } finally {
    await m.unmount();
  }
});

it("offers only a draft for retained work, never for uncertain or applied work", () => {
  const delivery = observed();
  delivery.preparation = "ready";
  delivery.workspace = {
    head: delivery.binding.target.head,
    state: "retained",
    mode: "detached",
  };
  delivery.cleanup = { status: "retained", reason: "" };
  const failed = run({
    delivery,
    steps: [],
    status: "failed",
    phase: "finished",
    retained: { digest: "d".repeat(64), files: 7, frozen: 2 },
  });
  const discuss = vi.fn();
  const draw = () =>
    renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <WorkflowOutcome run={failed} onDiscuss={discuss} />
      </LocaleProvider>,
    );
  expect(draw()).toContain("起草接力请求");
  expect(draw()).toContain("保留了 7 个文件");
  expect(discuss).not.toHaveBeenCalled();
  failed.status = "unknown";
  expect(draw()).not.toContain("起草接力请求");
  failed.status = "canceled";
  delivery.integration.status = "applied";
  expect(draw()).not.toContain("起草接力请求");
});
